import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { resolveCosignProposal, serializeCosignProposal } from '../src/core/board/acceptance-gate/cosign-proposal';
import { createCosignRequest } from '../src/core/review/cosign';
import { renderCosignInput } from '../src/core/review/cosign-packet';
import {
  BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError, checkPlanSupersedes, checkPostBody, decodePostFields, renderPostBody, BOARD_POST_KINDS,
} from '../src/core/board/attention-inbox/post';
import { decodePlanBlock, PLAN_COMMENT_HEADER } from '../src/core/board/plan-block';
import { isAutopilotParkReleased, MERGE_HOLD_HEADER, MERGE_HOLD_RELEASED_HEADER, parseHoldDurationMs, parseMergeHoldRelease, readMergeHold, renderMergeHoldComment } from '../src/core/board/merge-hold';
import { RELEASE_SET_GO_HEADER } from '../src/core/board/attention-inbox/owner-inbox';
import { issueClaim, parseAcceptanceRecord, protocolComments } from '../src/core/board/protocol-comments';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  BOUNDARY_QUESTION_HEADER,
  DECISION_HEADER,
  openQuestions,
  parseAcceptanceDisposition,
  parseDecisionComment,
  type BoardCommentPageV1,
} from '../src/core/board/source';
import * as collectModule from '../src/effects/board/collect';
import { BoardCollectError } from '../src/effects/board/collect-gh';
import type { BoardV1 } from '../src/core/board/board-contract';
import { readCosignTarget, runBoardPost, type BoardPostPorts } from '../src/effects/board/attention-inbox/post';
import { TRIAGE_MANIFEST_SCHEMA_VERSION } from '../src/core/board/attention-inbox/triage-apply';
import type { TriageApplyPorts } from '../src/effects/board/attention-inbox/triage-apply';
import { buildBoardCommand } from '../src/cli/commands/board';
import { attentionHostPorts, boardHostPorts } from '../src/effects/terminal/herdr-board-ports';

const SHA = 'a'.repeat(40);
const COORDINATOR = 'https://github.com/o/r/issues/100#issuecomment-1';
const PLAN_URL = 'https://github.com/o/r/issues/100#issuecomment-2';
const RECORD = 'https://github.com/o/r/pull/9#issuecomment-3';
const COSIGN_FIELDS = {
  head_sha: SHA, kind: 'scope_growth', decision: 'Include the files.\nKeep the same review requirements.',
  scope: ['src/z.ts', 'src/a.ts'], evidence: [RECORD],
} as const;
const evidence = {
  url: RECORD, created_at: '2026-12-20T00:00:00Z', author_association: 'MEMBER', author_login: 'owner',
  performed_via_github_app: null, body: 'Joint decision (orchestrator + gatekeeper): The change needs both files.',
};
const cosignTarget = {
  repository: 'o/r', repository_id: '101', pr: 9, head_sha: SHA, page: { truncated: false, comments: [evidence] }, writer: () => true,
};
const DECISION = 'https://github.com/o/r/issues/100#issuecomment-4';
const BLOCK = { protocol: 3, kind: 'repo-harness.plan', merge_order: [[2862, 2863], 2864], holds: [{ issue: 2863, reason: 'owner first' }], seat_limits: { worker: 3 } } as const;
const PLAN_FIELDS = { coordinator: COORDINATOR, baseline: 'main@abc1234', block: BLOCK };
const HOLD_FIELDS = { issues: [2864, 2865], reason: 'owner said stop' };
const DISPOSITION_FIELDS = { record: RECORD, subject: SHA, findings: ['r1-01', 'r1-02'], decision: DECISION };
const QUESTION_URL = 'https://github.com/o/r/issues/100#issuecomment-5';
const QUESTION_FIELDS = { to: 'coordinator', claim: COORDINATOR, blocker: 'the contract file belongs to #2866', evidence: 'src/core/x.ts:12', options: 'A extend here | B wait for #2866', holding: 'no code outside the boundary' } as const;
const DECISION_FIELDS = {
  re: QUESTION_URL,
  decision: 'Wait for #2866 before modifying source.ts',
  why: 'keeps single writer ownership per file',
  applies_to: [2864, 2865],
} as const;

const page = (comments: readonly { url: string; body: string; created_at?: string }[]): BoardCommentPageV1 => ({
  truncated: false,
  comments: comments.map(({ url, body, created_at }) => ({ url, created_at: created_at ?? '2026-11-16T10:00:00Z', author_association: 'OWNER', body })),
});
const planBody = () => renderPostBody(decodePostFields('plan', PLAN_FIELDS));

describe('each kind renders one comment that its own parser reads back with the same values', () => {
  test('the board parses each supported post kind', () => {
    expect([...BOARD_POST_KINDS]).toEqual(['plan', 'hold', 'release', 'disposition', 'question', 'decision', 'release-set-go', 'cosign-proposal']);
  });

  test('plan: the block decodes to the same merge order, holds and seat limit', () => {
    const body = planBody();
    expect(body.split('\n')[0]).toBe(PLAN_COMMENT_HEADER);
    expect(body).toContain(`Coordinator: ${COORDINATOR}`);
    expect(body).toContain('Baseline: main@abc1234');
    expect(body).not.toContain('Supersedes:');
    expect(decodePlanBlock(body)).toEqual(BLOCK);
  });

  test('plan: supersedes renders above the block and roundtrips via checkPostBody', () => {
    const post = decodePostFields('plan', { ...PLAN_FIELDS, supersedes: PLAN_URL });
    const body = renderPostBody(post);
    expect(body.split('\n').slice(0, 4)).toEqual([PLAN_COMMENT_HEADER, `Coordinator: ${COORDINATOR}`, 'Baseline: main@abc1234', `Supersedes: ${PLAN_URL}`]);
    expect(() => checkPostBody(post, body)).not.toThrow();
    // A plan comment of an earlier release has an `Adopts:` line; the block still reads.
    expect(decodePlanBlock(body.replace(`Supersedes: ${PLAN_URL}`, `Supersedes: ${PLAN_URL}\nAdopts: ${DECISION}`))).toEqual(BLOCK);
  });

  test('hold and release: the merge hold reader sees the hold, the Issues: scope and the release', () => {
    const hold = renderPostBody(decodePostFields('hold', HOLD_FIELDS));
    expect(hold).toBe(`${MERGE_HOLD_HEADER}\nIssues: #2864 #2865\nReason: owner said stop`);
    expect(readMergeHold(page([{ url: PLAN_URL, body: hold }]), true)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: [{ repository: null, number: 2864 }, { repository: null, number: 2865 }] }],
    });
    const qualifiedPost = decodePostFields('hold', { issues: ['aimpact-inc/gen-ui#2', 'astrozi-ai/mingli-ui#2'], reason: 'hold cross-repo children' });
    const qualifiedHold = renderPostBody(qualifiedPost);
    expect(qualifiedHold).toBe(`${MERGE_HOLD_HEADER}\nIssues: aimpact-inc/gen-ui#2 astrozi-ai/mingli-ui#2\nReason: hold cross-repo children`);
    expect(() => checkPostBody(qualifiedPost, qualifiedHold)).not.toThrow();
    expect(() => checkPostBody(qualifiedPost, qualifiedHold.replace('aimpact-inc/gen-ui#2', 'aimpact-inc/byok-sdk#2')))
      .toThrow(/`Issues:` line reads back with another value/);
    expect(readMergeHold(page([{ url: PLAN_URL, body: qualifiedHold }]), true)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: [{ repository: 'aimpact-inc/gen-ui', number: 2 }, { repository: 'astrozi-ai/mingli-ui', number: 2 }] }],
    });
    // Without the line the hold covers every item of the thread, which the parser reads as null.
    const all = renderPostBody(decodePostFields('hold', { reason: 'owner said stop' }));
    expect(readMergeHold(page([{ url: PLAN_URL, body: all }]), true)).toEqual({ status: 'held', holds: [{ comment_url: PLAN_URL, issues: null }] });
    const release = renderPostBody(decodePostFields('release', { reason: 'joint decision: go' }));
    expect(release).toBe(`${MERGE_HOLD_RELEASED_HEADER}\nReason: joint decision: go`);
    expect(parseMergeHoldRelease(release)).toEqual({ category: null, subject: null, reason: 'joint decision: go' });
    expect(readMergeHold(page([{ url: PLAN_URL, body: all, created_at: '2026-11-16T09:00:00Z' }, { url: DECISION, body: release }]), true)).toEqual({ status: 'none' });
  });

  test('release with category and subject renders normalized SHA and clears only the matching park', () => {
    const post = decodePostFields('release', { category: 'high_security_uncertain', subject: SHA.toUpperCase(), reason: 'owner approved head' });
    const body = renderPostBody(post);
    expect(body).toBe(`${MERGE_HOLD_RELEASED_HEADER}\nCategory: high_security_uncertain\nSubject: ${SHA}\nReason: owner approved head`);
    expect(parseMergeHoldRelease(body)).toEqual({ category: 'high_security_uncertain', subject: SHA, reason: 'owner approved head' });
    const sha256 = 'e'.repeat(64);
    expect(parseMergeHoldRelease(body.replace(`Subject: ${SHA}`, `Subject: ${sha256.toUpperCase()}`)))
      .toEqual({ category: 'high_security_uncertain', subject: sha256, reason: 'owner approved head' });
    expect(() => checkPostBody(post, body)).not.toThrow();
    expect(() => checkPostBody(post, body.replace(`Subject: ${SHA}`, `Subject: ${'b'.repeat(40)}`)))
      .toThrow(/the release reads back with another value/);
    const park = renderPostBody(decodePostFields('hold', { park: 'high_security_uncertain', reason: 'confirm I1' }));
    const stop = renderPostBody(decodePostFields('hold', { reason: 'independent stop' }));
    const parkThread = page([
      { url: PLAN_URL, body: park, created_at: '2026-11-16T09:00:00Z' },
      { url: DECISION, body, created_at: '2026-11-16T10:00:00Z' },
    ]);
    expect(isAutopilotParkReleased(parkThread, 'high_security_uncertain', SHA)).toBe(true);
    expect(readMergeHold(parkThread, false, SHA)).toEqual({ status: 'none' });
    expect(readMergeHold(parkThread, true, SHA).status).toBe('held');
    expect(readMergeHold(page([{ url: PLAN_URL, body: stop, created_at: '2026-11-16T09:00:00Z' }, { url: DECISION, body, created_at: '2026-11-16T10:00:00Z' }]), false, SHA).status).toBe('held');
  });

  test('a Claude Cloud park release does not clear an owner park', () => {
    const park = renderPostBody(decodePostFields('hold', { park: 'high_security_uncertain', reason: 'confirm I1' }));
    const release = renderPostBody(decodePostFields('release', { category: 'high_security_uncertain', subject: SHA, reason: 'go' }));
    const thread = page([{ url: PLAN_URL, body: park, created_at: '2026-11-16T09:00:00Z' }, { url: DECISION, body: release }]);
    const [hold, reply] = thread.comments;
    const cloudThread = { ...thread, comments: [hold!, { ...reply!, performed_via_github_app: { slug: 'claude' } }] };
    expect(isAutopilotParkReleased(cloudThread, 'high_security_uncertain', SHA)).toBe(false);
    expect(readMergeHold(cloudThread, false, SHA).status).toBe('held');
  });

  test('a Claude Cloud release does not clear a merge hold', () => {
    const hold = renderPostBody(decodePostFields('hold', { reason: 'owner said stop' }));
    const release = renderPostBody(decodePostFields('release', { reason: 'go' }));
    const thread = page([{ url: PLAN_URL, body: hold }, { url: DECISION, body: release, created_at: '2026-11-16T10:05:00Z' }]);
    const [record, reply] = thread.comments;
    expect(readMergeHold({ ...thread, comments: [record!, { ...reply!, performed_via_github_app: { slug: 'claude' } }] }, false).status).toBe('held');
  });

  test('a Claude Cloud release-set-go comment supplies no local protocol entry', () => {
    const body = renderPostBody(decodePostFields('release-set-go', { reason: 'Ship the release' }));
    const thread = page([{ url: PLAN_URL, body }]);
    const cloud = { ...thread.comments[0]!, performed_via_github_app: { slug: 'claude' } };
    expect(protocolComments({ ...thread, comments: [cloud] }, RELEASE_SET_GO_HEADER)).toEqual([]);
  });

  test('disposition: the parser returns the record, subject and findings of the fields', () => {
    const body = renderPostBody(decodePostFields('disposition', DISPOSITION_FIELDS));
    expect(body.split('\n')[0]).toBe(ACCEPTANCE_DISPOSITION_HEADER);
    expect(parseAcceptanceDisposition({ url: DECISION, created_at: '2026-11-16T10:00:00Z', author_association: 'OWNER', body }))
      .toEqual({ record: '3', subject_sha: SHA, findings: ['r1-01', 'r1-02'] });
    const sha256 = 'e'.repeat(64);
    const sha256Body = renderPostBody(decodePostFields('disposition', { ...DISPOSITION_FIELDS, subject: sha256 }));
    expect(parseAcceptanceDisposition({ url: DECISION, created_at: '2026-11-16T10:00:00Z', author_association: 'OWNER', body: sha256Body })?.subject_sha)
      .toBe(sha256);
  });

  test('question: the open question reader finds it, so the board counts it as unanswered', () => {
    const body = renderPostBody(decodePostFields('question', QUESTION_FIELDS));
    expect(body.split('\n')[0]).toBe(BOUNDARY_QUESTION_HEADER);
    expect(openQuestions(page([{ url: PLAN_URL, body }]))).toEqual({ status: 'observed', questions: [{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z' }] });
  });

  test('an unanswered Claude Cloud boundary question appears in openQuestions', () => {
    const body = renderPostBody(decodePostFields('question', QUESTION_FIELDS));
    const thread = page([{ url: QUESTION_URL, body }]);
    const cloud = { ...thread.comments[0]!, performed_via_github_app: { slug: 'claude' } };
    expect(openQuestions({ ...thread, comments: [cloud] })).toEqual({
      status: 'observed', questions: [{ url: cloud.url, created_at: cloud.created_at }],
    });
  });

  test('decision: round-trips through parseDecisionComment and closes the referenced boundary question', () => {
    const questionBody = renderPostBody(decodePostFields('question', QUESTION_FIELDS));
    const decisionBody = renderPostBody(decodePostFields('decision', DECISION_FIELDS));
    expect(decisionBody.split('\n')).toEqual([
      DECISION_HEADER,
      `Re: ${QUESTION_URL}`,
      'Decision: Wait for #2866 before modifying source.ts',
      'Why: keeps single writer ownership per file',
      'Applies to: #2864, #2865',
    ]);
    expect(parseDecisionComment({ url: DECISION, created_at: '2026-11-16T10:05:00Z', author_association: 'OWNER', body: decisionBody }))
      .toEqual({
        url: DECISION,
        created_at: '2026-11-16T10:05:00Z',
        re: '5',
        decision: 'Wait for #2866 before modifying source.ts',
        why: 'keeps single writer ownership per file',
        applies_to: [2864, 2865],
      });
    expect(openQuestions(page([
      { url: QUESTION_URL, body: questionBody, created_at: '2026-11-16T10:00:00Z' },
      { url: DECISION, body: decisionBody, created_at: '2026-11-16T10:05:00Z' },
    ]))).toEqual({ status: 'observed', questions: [] });
  });

  test('every kind passes the roundtrip check of the posting path', () => {
    const cases = [
      ['plan', PLAN_FIELDS],
      ['hold', HOLD_FIELDS],
      ['hold', {
        park: 'owner_question',
        reason: 'Keep morning/evening digest at 09:00 and 18:00?',
        recommendation: 'Keep 09:00 and 18:00.',
        deadline: '2026-12-05T12:00:00Z',
      }],
      ['hold', { park: 'owner_question', reason: 'Confirm default timeout?', default_action: 'keep_held', after: '24h' }],
      ['release', { reason: 'go' }],
      ['disposition', DISPOSITION_FIELDS],
      ['question', QUESTION_FIELDS],
      ['decision', { ...DECISION_FIELDS, re: 'parent' }],
      ['release-set-go', { reason: 'Give GO for v0.39.0 release set.', recommendation: 'Ship after daily CI.', deadline: '2026-12-06T10:00:00Z' }],
    ] as const;
    for (const [kind, fields] of cases) {
      const post = decodePostFields(kind, fields);
      expect(() => checkPostBody(post, renderPostBody(post))).not.toThrow();
    }
  });
});

describe('a field that the template does not name, a missing field and a wrong type are refused before anything is posted', () => {
  const refusal = (kind: string, fields: Record<string, unknown>): string => {
    try {
      decodePostFields(kind, fields);
    } catch (error) {
      expect(error).toBeInstanceOf(BoardPostFieldsError);
      return `${(error as BoardPostFieldsError).code}: ${(error as Error).message}`;
    }
    throw new Error(`${kind} accepted ${JSON.stringify(fields)}`);
  };

  test('an unknown key, a missing required field and a wrong type each name the key and the reason', () => {
    expect(refusal('hold', { reason: 'stop', priority: 'high' })).toBe('board_post_fields_invalid: priority: not a field of this kind');
    expect(refusal('release', {})).toBe('board_post_fields_invalid: reason: required');
    expect(refusal('release', { reason: 'go', category: 'high_security_uncertain' })).toBe('board_post_fields_invalid: subject: category and subject must be provided together');
    expect(refusal('release', { reason: 'go', subject: SHA })).toBe('board_post_fields_invalid: category: category and subject must be provided together');
    expect(refusal('release', { reason: 'go', category: 'invalid_park', subject: SHA })).toBe('board_post_fields_invalid: category: expected one of high_security_uncertain, deployment_request, owner_question');
    expect(refusal('release', { reason: 'go', category: 'deployment_request', subject: 'none' })).toBe('board_post_fields_invalid: subject: not a full subject sha');
    expect(refusal('release', { reason: 'go', category: 'deployment_request', subject: 'abc1234' })).toBe('board_post_fields_invalid: subject: not a full subject sha');
    expect(refusal('hold', { reason: 7 })).toBe('board_post_fields_invalid: reason: not a string');
    expect(refusal('hold', { reason: 'two\nlines' })).toBe('board_post_fields_invalid: reason: holds a line break; each field is one line');
    expect(refusal('hold', { reason: 'stop', issues: [0] })).toBe('board_post_fields_invalid: issues: not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)');
    expect(refusal('hold', { reason: 'stop', issues: [] })).toBe('board_post_fields_invalid: issues: not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)');
    expect(refusal('hold', { reason: 'stop', issues: ['#2'] })).toBe('board_post_fields_invalid: issues: not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)');
    expect(refusal('hold', { reason: 'stop', issues: ['gen-ui#2'] })).toBe('board_post_fields_invalid: issues: not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)');
    expect(refusal('hold', { reason: 'stop', issues: ['aimpact-inc/gen-ui#2', 'Aimpact-Inc/gen-ui#2'] })).toBe('board_post_fields_invalid: issues: contains duplicate issue refs');
    expect(refusal('disposition', { ...DISPOSITION_FIELDS, subject: 'abc' })).toBe('board_post_fields_invalid: subject: not a full subject sha');
    expect(refusal('disposition', { ...DISPOSITION_FIELDS, findings: [] })).toBe('board_post_fields_invalid: findings: not a non-empty list of finding ids, none with a comma');
    // The parser splits the line on commas, so a comma inside one id would become two findings.
    expect(refusal('disposition', { ...DISPOSITION_FIELDS, findings: ['r1-01,r1-02'] }))
      .toBe('board_post_fields_invalid: findings: not a non-empty list of finding ids, none with a comma');
    expect(refusal('question', { ...QUESTION_FIELDS, to: 'owner' })).toBe('board_post_fields_invalid: to: not coordinator');
    expect(refusal('plan', { ...PLAN_FIELDS, coordinator: 'not a url' })).toBe('board_post_fields_invalid: coordinator: not a comment URL');
    expect(refusal('plan', { ...PLAN_FIELDS, baseline: 'abc1234' })).toBe('board_post_fields_invalid: baseline: not <branch>@<sha>');
    expect(refusal('decision', { ...DECISION_FIELDS, re: 'not-url' })).toBe("board_post_fields_invalid: re: not 'parent' or a comment URL");
    expect(refusal('decision', { ...DECISION_FIELDS, applies_to: [] })).toBe('board_post_fields_invalid: applies_to: empty');
    expect(refusal('decision', { ...DECISION_FIELDS, applies_to: [1, 1] })).toBe('board_post_fields_invalid: applies_to: contains duplicate issue numbers');
    expect(refusal('plan', { ...PLAN_FIELDS, adopts: PLAN_URL })).toBe('board_post_fields_invalid: adopts: not a field of this kind');
    expect(refusal('hold', { park: 'high_security_uncertain', reason: 'confirm I1', default_action: 'proceed', after: '24h' })).toBe('board_post_fields_invalid: default_action: allowed only with park=owner_question');
    expect(refusal('hold', { park: 'deployment_request', reason: 'release v0.39.0', deadline: '2026-12-05T12:00:00Z' })).toBe('board_post_fields_invalid: deadline: allowed only with park=owner_question');
    expect(refusal('hold', { park: 'owner_question', reason: 'decide', default_action: 'proceed', deadline: '2026-12-05T12:00:00Z', after: '24h' })).toBe('board_post_fields_invalid: after: cannot combine deadline and after');
    expect(refusal('release-set-go', { reason: 'ship v0.39.0', default: 'auto-ship' })).toBe('board_post_fields_invalid: default: not a field of this kind');
    for (const kind of ['nope', 'advisor-plan']) expect(refusal(kind, {})).toBe('board_post_fields_invalid: kind: not one of plan, hold, release, disposition, question, decision, release-set-go, cosign-proposal');
  });

  test('a plan block with an unknown key is refused with the block decoder reason', () => {
    const message = refusal('plan', { ...PLAN_FIELDS, block: { ...BLOCK, merge_order_extra: [] } });
    expect(message).toStartWith('board_post_fields_invalid: block: plan block invalid: ');
    expect(message).toContain('merge_order_extra');
  });

  test('text that its parser does not read back identically is a roundtrip failure', () => {
    const post = decodePostFields('disposition', DISPOSITION_FIELDS);
    const body = renderPostBody(post);
    expect(() => checkPostBody(post, body.replace('Findings: r1-01, r1-02', 'Findings: r1-01')))
      .toThrow(/the disposition reads back with another value/);
    expect(() => checkPostBody(post, body.replace(ACCEPTANCE_DISPOSITION_HEADER, MERGE_HOLD_HEADER)))
      .toThrow(/the first line is "repo-harness merge hold"/);
    expect(() => checkPostBody(post, body)).not.toThrow();
  });
});

describe('the supersedes rule of a plan', () => {
  const fields = (supersedes: string | null) => {
    const post = decodePostFields('plan', { ...PLAN_FIELDS, supersedes });
    if (post.kind !== 'plan') throw new Error('plan');
    return post.fields;
  };
  const thread = () => page([{ url: PLAN_URL, body: planBody() }]);

  test('the first plan of a thread needs no supersedes, and a URL there is refused', () => {
    expect(() => checkPlanSupersedes(fields(null), page([]))).not.toThrow();
    expect(() => checkPlanSupersedes(fields(PLAN_URL), page([]))).toThrow('the thread holds no plan comment to supersede');
  });

  test('a second plan needs the URL of an existing plan comment of the same thread', () => {
    expect(() => checkPlanSupersedes(fields(null), thread())).toThrow(BoardPostSupersedesError);
    expect(() => checkPlanSupersedes(fields(null), thread())).toThrow(`the plan ${PLAN_URL}`);
    expect(() => checkPlanSupersedes(fields(PLAN_URL), thread())).not.toThrow();
    expect(() => checkPlanSupersedes(fields(DECISION), thread())).toThrow(`not a plan comment URL of this thread: ${PLAN_URL}`);
  });

  test('a truncated comment read fails closed, with and without a supersedes URL', () => {
    expect(() => checkPlanSupersedes(fields(PLAN_URL), { truncated: true, comments: thread().comments }))
      .toThrow('the comment read was truncated');
    // The read can hide an older plan, so an absent plan under a truncated read needs the URL too.
    expect(() => checkPlanSupersedes(fields(null), { truncated: true, comments: [] }))
      .toThrow('the comment read was truncated');
  });
});


describe('runBoardPost posts through the port, and a dry run writes nothing', () => {
  const ports = (comments: readonly { url: string; body: string }[] = [], isPullRequest = true) => {
    const calls: string[] = [];
    const base: BoardPostPorts = {
      comments: target => { calls.push(`comments ${target}`); return page(comments); },
      is_pull_request: target => { calls.push(`is_pull_request ${target}`); return isPullRequest; },
      comment: (target, body) => { calls.push(`comment ${target}: ${body.split('\n')[0]}`); return 'https://github.com/o/r/issues/100#issuecomment-99'; },
    };
    return { calls, base };
  };

  test('a dry run returns the exact text and calls no port', () => {
    const run = ports();
    expect(runBoardPost({ target: 100, kind: 'hold', fields: HOLD_FIELDS, dry_run: true }, run.base, {}))
      .toEqual({ kind: 'hold', body: `${MERGE_HOLD_HEADER}\nIssues: #2864 #2865\nReason: owner said stop`, url: null });
    expect(run.calls).toEqual([]);
  });

  test('a post writes exactly one comment and returns its URL', () => {
    const run = ports();
    const result = runBoardPost({ target: 100, kind: 'hold', fields: HOLD_FIELDS, dry_run: false }, run.base, {});
    expect(result.url).toBe('https://github.com/o/r/issues/100#issuecomment-99');
    expect(run.calls).toEqual(['comment 100: repo-harness merge hold']);
  });

  test('a refused field and a plan without supersedes post nothing', () => {
    const run = ports([{ url: PLAN_URL, body: planBody() }]);
    expect(() => runBoardPost({ target: 100, kind: 'hold', fields: { reason: 'stop', extra: 1 }, dry_run: false }, run.base, {})).toThrow(BoardPostFieldsError);
    expect(() => runBoardPost({ target: 100, kind: 'plan', fields: PLAN_FIELDS, dry_run: false }, run.base, {})).toThrow(BoardPostSupersedesError);
    expect(run.calls).toEqual(['comments 100']);
  });

  test('an acceptance disposition is refused on an issue', () => {
    const run = ports([], false);
    expect(() => runBoardPost({ target: 100, kind: 'disposition', fields: DISPOSITION_FIELDS, dry_run: false }, run.base, {})).toThrow(BoardCollectError);
    expect(run.calls).toEqual(['is_pull_request 100']);
  });

  test('proposal preflight binds the selected repository and requires a ready PR with a complete thread', () => {
    const repo = { id: 101, full_name: 'o/r', default_branch: 'main' };
    const pull = {
      number: 9, html_url: 'https://github.com/o/r/pull/9', state: 'open', merged: false, draft: false, body: null,
      base: { repo, ref: 'main', sha: 'b'.repeat(40) }, head: { repo, ref: 'topic', sha: SHA },
      comments: 1, changed_files: 2, mergeable: null,
    };
    const read = (change: object | null) => readCosignTarget({
      repo_root: '.', gh_runner: args => {
        const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
        switch (args[3]) {
          case 'repos/{owner}/{repo}': return ok(repo);
          case 'repos/o/r/issues/9/comments?per_page=20&page=1': return ok([{ ...evidence, html_url: RECORD, user: { login: 'owner' } }]);
          case 'repos/o/r/pulls/9': return change === null ? { status: 1, stdout: '', stderr: 'HTTP 404' } : ok({ ...pull, ...change });
          default: throw new Error('unexpected read');
        }
      },
    }, 9);
    expect({ ...read({}), writer: cosignTarget.writer }).toEqual(cosignTarget);
    for (const change of [null, { state: 'closed' }, { draft: true }, { comments: 2 }, { base: { ...pull.base, repo: { ...repo, id: 102 } } }]) {
      expect(() => read(change)).toThrow(BoardCollectError);
    }
  });

  test('a proposal posts only the checked JSON to the observed repository, without a seat footer', () => {
    const writes: unknown[] = [];
    const input = { kind: 'cosign-proposal', target: 9, fields: COSIGN_FIELDS, dry_run: false };
    const url = 'https://github.com/o/r/pull/9#issuecomment-11';
    const result = runBoardPost(input, {
      ...ports().base, cosign_target: () => cosignTarget,
      comment: (...args) => { writes.push(args); return url; },
    }, { REPO_HARNESS_SEAT: 'orchestrator', HC_TERMINAL_ID: 'private-terminal' });
    const body = serializeCosignProposal(COSIGN_FIELDS);
    expect(writes).toEqual([[9, body, 'o/r']]);
    expect(result).toEqual({ kind: input.kind, body, url });
    const post = decodePostFields(input.kind, COSIGN_FIELDS, cosignTarget);
    for (const changed of [body + '\n', body.replace('scope_growth', 'review_row_skip')]) {
      expect(() => checkPostBody(post, changed)).toThrow(BoardPostRoundtripError);
    }
  });

  test('proposal authoring refuses invalid fields, private data and unbound evidence before any write', () => {
    const run = ports();
    const input = { kind: 'cosign-proposal', target: 9, fields: COSIGN_FIELDS, dry_run: false };
    const base = { ...run.base, cosign_target: () => cosignTarget };
    for (const change of [
      { session_id: 'local' }, { kind: 'COSIGNED' }, { head_sha: 'b'.repeat(40) }, { decision: ' padded' },
      { decision: 'token=synthetic-secret' }, { scope: ['password=synthetic'] }, { decision: 'Read /home/example/private' },
      { scope: ['C:\\Users\\example\\private'] }, { scope: ['a', 'a'] }, { evidence: [RECORD, RECORD] },
      { evidence: [RECORD.replace('/o/r/', '/o/other/')] }, { evidence: [RECORD.replace('/9#', '/10#')] },
      { evidence: [RECORD.replace('/pull/', '/issues/')] }, { evidence: [RECORD + '0'] },
    ]) {
      expect(() => runBoardPost({ ...input, fields: { ...COSIGN_FIELDS, ...change } }, base, {})).toThrow(BoardPostFieldsError);
    }
    const existing = { ...evidence, url: RECORD + '1', body: serializeCosignProposal(COSIGN_FIELDS) };
    for (const thread of [
      { truncated: true, comments: [evidence] }, { truncated: false, comments: [evidence, existing] },
      { truncated: false, comments: [{ ...evidence, author_association: 'CONTRIBUTOR' }] },
      { truncated: false, comments: [{ ...evidence, performed_via_github_app: { slug: 'claude' } }] },
    ]) {
      expect(() => runBoardPost(input, { ...base, cosign_target: () => ({ ...cosignTarget, page: thread }) }, {}))
        .toThrow(BoardPostFieldsError);
    }
    expect(() => runBoardPost(input, run.base, {})).toThrow(BoardCollectError);
    expect(() => runBoardPost({ ...input, target: 10 }, base, {})).toThrow(BoardCollectError);
    expect(run.calls).toEqual([]);
  });

  test('a post and a dry run refuse private or missing joint evidence without returning its text', () => {
    const run = ports();
    for (const [body, reason] of [
      ['Checks passed.', 'joint_decision_required'],
      [evidence.body + '\n\n{"demo_secret_token":"TEST_PLACEHOLDER"}', 'proposal contains private text'],
    ] as const) {
      const cosign_target = () => ({ ...cosignTarget, page: { truncated: false, comments: [{ ...evidence, body }] } });
      for (const dry_run of [false, true]) {
        const input = { kind: 'cosign-proposal', target: 9, fields: COSIGN_FIELDS, dry_run };
        expect(() => runBoardPost(input, { ...run.base, cosign_target }, {})).toThrow(new BoardPostFieldsError(input.kind, reason));
      }
    }
    expect(run.calls).toEqual([]);
  });

  test('preflight budgets the escaped signer document with the longest future comment id', () => {
    const run = ports();
    const input = { kind: 'cosign-proposal', target: 9, fields: COSIGN_FIELDS, dry_run: false };
    const target = (body: string) => ({ ...cosignTarget, page: { truncated: false, comments: [{ ...evidence, body }] } });
    const render = (body: string) => {
      const decision = { ...evidence, url: RECORD + '0'.repeat(19), body: serializeCosignProposal(COSIGN_FIELDS) };
      const proposal = resolveCosignProposal({ ...cosignTarget, decision_url: decision.url,
        page: { truncated: false, comments: [decision, ...target(body).page.comments] } });
      return renderCosignInput(createCosignRequest({
        request_id: 'fixture', subject: proposal.subject, review: { mode: 'standalone' },
        initiator: { session_id: 'orch', harness: 'codex', actual_model: 'gpt-6' },
      }), proposal);
    };
    const sample = evidence.body + '\n' + '證\u2028`'.repeat(4000);
    const exact = sample + 'x'.repeat(64 * 1024 - Buffer.byteLength(render(sample)));
    expect(Buffer.byteLength(render(exact))).toBe(64 * 1024);
    const post = (body: string, dry_run: boolean) => runBoardPost({ ...input, dry_run }, { ...run.base, cosign_target: () => target(body) }, {});
    expect(post(exact, true).body).toBe(serializeCosignProposal(COSIGN_FIELDS));
    for (const dry of [true, false]) expect(() => post(exact + 'x', dry)).toThrow(BoardPostFieldsError);
    expect(run.calls).toEqual([]);
  });

  test('the seat trace line is added and the posted text still parses', () => {
    const bodies: string[] = [];
    const run = ports();
    runBoardPost({ target: 100, kind: 'hold', fields: HOLD_FIELDS, dry_run: false },
      { ...run.base, comment: (_target, body) => { bodies.push(body); return 'u'; } }, { REPO_HARNESS_SEAT: 'orchestrator', HC_TERMINAL_ID: 't2' });
    expect(bodies).toEqual([`${MERGE_HOLD_HEADER}\nIssues: #2864 #2865\nReason: owner said stop\nSeat: orchestrator t2`]);
  });
});

describe('rh board post', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const fieldsFile = (fields: unknown): string => {
    const root = mkdtempSync(join(tmpdir(), 'rh-board-post-'));
    roots.push(root);
    const path = join(root, 'fields.json');
    writeFileSync(path, JSON.stringify(fields));
    return path;
  };
  const fakePorts = (comments: readonly { url: string; body: string }[] = [], isPullRequest = true) => {
    const writes: string[] = [];
    const ports: BoardPostPorts = {
      comments: () => page(comments),
      is_pull_request: () => isPullRequest,
      comment: (_target, body) => { writes.push(body); return 'https://github.com/o/r/issues/100#issuecomment-99'; },
    };
    return { writes, ports };
  };
  /** One `rh board post` run with its streams and its exit code captured. */
  const run = async (args: readonly string[], ports: BoardPostPorts) => {
    const stdout: string[] = [], stderr: string[] = [];
    const program = new Command().name('rh');
    program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), () => ports));
    const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
    const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
    const previous = process.exitCode;
    process.exitCode = 0;
    try {
      await program.parseAsync([...args], { from: 'user' });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const exitCode = process.exitCode;
    process.exitCode = previous;
    return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode };
  };

  test('a hold dry run prints the comment and performs no GitHub write', async () => {
    const fake = fakePorts();
    const result = await run(['board', 'post', 'hold', '--target', '100', '--fields-file', fieldsFile({ reason: 'owner said stop' }), '--dry-run'], fake.ports);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${MERGE_HOLD_HEADER}\nReason: owner said stop\n`);
    const qualified = await run([
      'board', 'post', 'hold', '--target', '2968',
      '--fields-file', fieldsFile({ issues: ['aimpact-inc/gen-ui#2'], reason: 'hold gen-ui only' }),
      '--dry-run',
    ], fake.ports);
    expect(qualified.exitCode).toBe(0);
    expect(qualified.stdout).toBe(`${MERGE_HOLD_HEADER}\nIssues: aimpact-inc/gen-ui#2\nReason: hold gen-ui only\n`);
    expect(fake.writes).toEqual([]);
  });

  test('cosign-proposal dry run produces inert data the live reader can bind to a separate evidence comment', async () => {
    const fake = fakePorts();
    const result = await run([
      'board', 'post', 'cosign-proposal', '--target', '9', '--fields-file', fieldsFile(COSIGN_FIELDS), '--dry-run',
    ], { ...fake.ports, cosign_target: () => cosignTarget });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(fake.writes).toEqual([]);
    const proposal = { ...evidence, url: RECORD + '1', body: result.stdout.slice(0, -1) };
    const thread = { truncated: false, comments: [evidence, proposal] };
    const resolved = resolveCosignProposal({ ...cosignTarget, decision_url: proposal.url, page: thread });
    expect(resolved.decision_text).toBe(COSIGN_FIELDS.decision);
    expect(resolved.evidence_text).toEqual([{ url: RECORD, body: evidence.body }]);
    expect(parseDecisionComment(proposal)).toBeNull();
    expect(parseAcceptanceRecord(proposal)).toBeNull();
    expect(issueClaim(thread, 9)).toEqual({ status: 'none' });
  });

  test('park flags write one typed hold for the target', async () => {
    const fake = fakePorts();
    const result = await run(['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--reason', 'Approve the next step?'], fake.ports);
    expect(result.exitCode).toBe(0);
    const read = readMergeHold(page([{ url: 'https://github.com/o/r/issues/100#issuecomment-99', body: fake.writes[0]! }]), false);
    expect(read).toMatchObject({ status: 'held', holds: [{ issues: null, park: { category: 'owner_question', reason: 'Approve the next step?' } }] });
  });

  test('owner_question supports --default/--after roundtrip and fails closed on non-owner_question or invalid durations (#3820)', async () => {
    expect([parseHoldDurationMs('30m'), parseHoldDurationMs('24h'), parseHoldDurationMs('7d')]).toEqual([1_800_000, 86_400_000, 604_800_000]);
    expect([parseHoldDurationMs('0h'), parseHoldDurationMs('-5m'), parseHoldDurationMs('2w'), parseHoldDurationMs('24h\n'), parseHoldDurationMs('')])
      .toEqual([null, null, null, null, null]);

    const fake = fakePorts();
    const ok = await run([
      'board', 'post', 'hold', '--target', '100', '--park', 'owner_question',
      '--default', 'proceed', '--after', '24h', '--reason', 'Pick option A or B? Default proceeds with option A.',
    ], fake.ports);
    expect(ok.exitCode).toBe(0);
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]).toContain('Default: proceed\nAfter: 24h\nReason: Pick option A or B? Default proceeds with option A.');
    const parsed = readMergeHold(page([{ url: 'https://github.com/o/r/issues/100#issuecomment-99', created_at: '2026-11-16T10:00:00Z', body: fake.writes[0]! }]), false);
    expect(parsed).toEqual({
      status: 'held',
      holds: [{
        comment_url: 'https://github.com/o/r/issues/100#issuecomment-99',
        issues: null,
        created_at: '2026-11-16T10:00:00Z',
        park: { category: 'owner_question', reason: 'Pick option A or B? Default proceeds with option A.', default_action: 'proceed', after: '24h' },
      }],
    });
    const post = decodePostFields('hold', { park: 'owner_question', default_action: 'keep_held', after: '24h', reason: 'Keep held until owner approves?' });
    expect(() => checkPostBody(post, renderPostBody(post).replace('After: 24h', 'After: 12h'))).toThrow(/the park reads back with another value/);

    // Negative: high_security_uncertain, deployment_request, non-parked hold, half-paired, bad duration, and non-canonical/ambiguous prose defaults fail closed with exit 2 and zero writes.
    const refusals: readonly (readonly string[])[] = [
      ['board', 'post', 'hold', '--target', '100', '--park', 'high_security_uncertain', '--default', 'proceed', '--after', '24h', '--reason', 'Confirm I1'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'deployment_request', '--default', 'proceed', '--after', '24h', '--reason', 'Confirm SQL'],
      ['board', 'post', 'hold', '--target', '100', '--default', 'proceed', '--after', '24h', '--reason', 'Unparked hold'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'proceed', '--reason', 'Missing after'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--after', '24h', '--reason', 'Missing default'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'proceed', '--after', '0h', '--reason', 'Bad duration'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'continue waiting for approval', '--after', '1m', '--reason', 'Approve the wording?'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'resume only after approval', '--after', '1m', '--reason', 'Approve the wording?'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'proceed with option A', '--after', '24h', '--reason', 'Free-form prose'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'keep waiting', '--after', '30m', '--reason', 'Keep waiting'],
      ['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--default', 'rm -rf /', '--after', '30m', '--reason', 'Unsafe'],
    ];
    for (const args of refusals) {
      const denied = fakePorts();
      const res = await run(args, denied.ports);
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stderr).error).toBe('board_post_fields_invalid');
      expect(denied.writes).toEqual([]);
    }
    expect(() => renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', default_action: 'proceed', after: '24h', reason: 'I1' })).toThrow(/owner_question/);
    expect(() => renderMergeHoldComment({ issues: null, default_action: 'proceed', after: '24h', reason: 'stop' })).toThrow(/owner_question/);
    expect(() => renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'continue waiting for approval', after: '1m', reason: 'Approve?' })).toThrow(/proceed, release, defer, shelve, keep_held/);
    // Forged or invalid Default:/After: lines strip timeout metadata while preserving the park record (never dropping park protection).
    const forgedSecurity = `${MERGE_HOLD_HEADER}\nCategory: high_security_uncertain\nNon-blocking: true\nDefault: proceed\nAfter: 24h\nReason: I1`;
    expect(readMergeHold(page([{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z', body: forgedSecurity }]), false)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: null, created_at: '2026-11-16T10:00:00Z', park: { category: 'high_security_uncertain', reason: 'I1' } }],
    });
    const malformedDeploy = `${MERGE_HOLD_HEADER}\nCategory: deployment_request\nNon-blocking: true\nAfter: 0h\nReason: SQL deploy`;
    expect(readMergeHold(page([{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z', body: malformedDeploy }]), false)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: null, created_at: '2026-11-16T10:00:00Z', park: { category: 'deployment_request', reason: 'SQL deploy' } }],
    });
    const malformedQuestion = `${MERGE_HOLD_HEADER}\nCategory: owner_question\nNon-blocking: true\nDefault: proceed\nAfter: 0h\nReason: Pick A or B?`;
    expect(readMergeHold(page([{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z', body: malformedQuestion }]), false)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: null, created_at: '2026-11-16T10:00:00Z', park: { category: 'owner_question', reason: 'Pick A or B?' } }],
    });
    const ambiguousQuestion = `${MERGE_HOLD_HEADER}\nCategory: owner_question\nNon-blocking: true\nDefault: continue waiting for approval\nAfter: 1m\nReason: Approve the wording?`;
    expect(readMergeHold(page([{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z', body: ambiguousQuestion }]), false)).toEqual({
      status: 'held',
      holds: [{ comment_url: PLAN_URL, issues: null, created_at: '2026-11-16T10:00:00Z', park: { category: 'owner_question', reason: 'Approve the wording?' } }],
    });
  });

  test('a post prints the comment URL, and --json prints the document', async () => {
    const fake = fakePorts();
    const file = fieldsFile({ reason: 'owner said stop' });
    expect((await run(['board', 'post', 'hold', '--target', '100', '--fields-file', file], fake.ports)).stdout)
      .toBe('https://github.com/o/r/issues/100#issuecomment-99\n');
    const json = await run(['board', 'post', 'hold', '--target', '100', '--fields-file', file, '--json'], fake.ports);
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, kind: 'hold', url: 'https://github.com/o/r/issues/100#issuecomment-99' });
    expect(fake.writes).toHaveLength(2);
  });

  test('a refused field exits 2 with the code and the key, and posts nothing', async () => {
    const fake = fakePorts();
    const result = await run(['board', 'post', 'hold', '--target', '100', '--fields-file', fieldsFile({ reason: 'stop', priority: 'high' })], fake.ports);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toEqual({
      ok: false, error: 'board_post_fields_invalid', message: 'board_post_fields_invalid: priority: not a field of this kind',
    });
    expect(fake.writes).toEqual([]);
  });

  test('a second plan without supersedes exits 2 and posts nothing', async () => {
    const fake = fakePorts([{ url: PLAN_URL, body: planBody() }]);
    const result = await run(['board', 'post', 'plan', '--target', '100', '--fields-file', fieldsFile(PLAN_FIELDS)], fake.ports);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr).error).toBe('board_post_supersedes_required');
    expect(fake.writes).toEqual([]);
  });

  test('release --fields-file supports category+subject and refuses half-bound fields', async () => {
    const fake = fakePorts();
    const ok = await run(['board', 'post', 'release', '--target', '100', '--fields-file',
      fieldsFile({ category: 'deployment_request', subject: SHA, reason: 'owner approved SQL' }), '--dry-run'], fake.ports);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe(`${MERGE_HOLD_RELEASED_HEADER}\nCategory: deployment_request\nSubject: ${SHA}\nReason: owner approved SQL\n`);
    const bad = await run(['board', 'post', 'release', '--target', '100', '--fields-file',
      fieldsFile({ category: 'deployment_request', reason: 'missing subject' })], fake.ports);
    expect(bad.exitCode).toBe(2);
    expect(JSON.parse(bad.stderr)).toEqual({
      ok: false, error: 'board_post_fields_invalid', message: 'board_post_fields_invalid: subject: category and subject must be provided together',
    });
    expect(fake.writes).toEqual([]);
  });

  test('release-set-go shorthand refuses --park and --default and allows reason, recommendation, and after', async () => {
    const fake = fakePorts();
    const withPark = await run(['board', 'post', 'release-set-go', '--target', '100', '--reason', 'Ship v0.39.0', '--park', 'owner_question'], fake.ports);
    expect(withPark.exitCode).toBe(2);
    expect(JSON.parse(withPark.stderr)).toEqual({
      ok: false, error: 'board_post_fields_invalid', message: 'board_post_fields_invalid: park: not a field of release-set-go',
    });
    const withDefault = await run(['board', 'post', 'release-set-go', '--target', '100', '--reason', 'Ship v0.39.0', '--default', 'Hold'], fake.ports);
    expect(withDefault.exitCode).toBe(2);
    expect(JSON.parse(withDefault.stderr)).toEqual({
      ok: false, error: 'board_post_fields_invalid', message: 'board_post_fields_invalid: default: not a field of release-set-go',
    });
    expect(fake.writes).toEqual([]);
    const ok = await run(['board', 'post', 'release-set-go', '--target', '100', '--reason', 'Ship v0.39.0', '--recommendation', 'Go after CI', '--after', '24h', '--dry-run'], fake.ports);
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(ok.stdout).toBe('repo-harness release set go\nReason: Ship v0.39.0\nRecommendation: Go after CI\nAfter: 24h\n');
  });

  test('an unknown kind and an unreadable fields file exit 2', async () => {
    expect((await run(['board', 'post', 'nope', '--target', '100', '--fields-file', fieldsFile({})], fakePorts().ports)).exitCode).toBe(2);
    const missing = await run(['board', 'post', 'hold', '--target', '100', '--fields-file', join(tmpdir(), 'rh-board-post-absent.json')], fakePorts().ports);
    expect(missing.exitCode).toBe(2);
    expect(JSON.parse(missing.stderr).message).toContain('cannot be read');
  });

  test('rh board triage-check validates a manifest and makes no GitHub call', async () => {
    const runWithTriage = async (args: readonly string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const triageCalls: string[] = [];
      const triagePorts: TriageApplyPorts = {
        comments: () => { triageCalls.push('comments'); return { truncated: false, comments: [] }; },
        read_issue_metadata: () => { triageCalls.push('read_issue_metadata'); return new Map(); },
        set_labels: () => { triageCalls.push('set_labels'); },
        add_sub_issue: () => { triageCalls.push('add_sub_issue'); },
        close_duplicate: () => { triageCalls.push('close_duplicate'); },
        post_plan: () => { triageCalls.push('post_plan'); return PLAN_URL; },
      };
      const program = new Command().name('rh');
      program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), () => fakePorts().ports, () => triagePorts));
      const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
      const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
      const prevExit = process.exitCode;
      process.exitCode = 0;
      try {
        await program.parseAsync([...args], { from: 'user' });
        return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join(''), triageCalls };
      } finally {
        out.mockRestore();
        err.mockRestore();
        process.exitCode = prevExit;
      }
    };

    const manifestPath = fieldsFile({
      schemaVersion: TRIAGE_MANIFEST_SCHEMA_VERSION,
      repository: 'o/r',
      parent: 3799,
      coordinator: COORDINATOR,
      baseline: 'main@abc1234',
      supersedes: null,
      issues: [{ number: 3797, module: 'organization/board', tier: 'high', route: 'important_deep', target_files: ['src/cli/commands/board.ts'], attach_to_parent: true }],
      duplicates: [],
      merge_order: [3797],
      max_parallel_writers: 5,
    });

    const triageOk = await runWithTriage(['board', 'triage-check', '--manifest', manifestPath, '--json']);
    expect(triageOk.exitCode, triageOk.stderr).toBe(0);
    expect(JSON.parse(triageOk.stdout)).toMatchObject({ dry_run: true, plan_comment_url: null });
    expect(triageOk.triageCalls).toEqual([]);

    const badManifest = fieldsFile({ schemaVersion: TRIAGE_MANIFEST_SCHEMA_VERSION, repository: 'o/r', parent: 3799, coordinator: COORDINATOR, baseline: 'main@abc1234', supersedes: null, issues: [], duplicates: [], merge_order: [101], max_parallel_writers: 5 });
    const triageBad = await runWithTriage(['board', 'triage-check', '--manifest', badManifest, '--json']);
    expect(triageBad.exitCode).toBe(2);
    expect(JSON.parse(triageBad.stderr)).toMatchObject({ ok: false, error: 'triage_apply_validation_failed' });
  });

  test('rh board read accepts --parent <n> with or without --json, renders decisions, and requires --parent', async () => {
    const baseBoard = {
      protocol: 15,
      kind: 'repo-harness.board',
      observed_at: '2026-12-02T10:00:00Z',
      repository: 'o/r',
      default_branch: 'main',
      acceptance_merge: 'on',
      parent: { number: 3799, title: 'Lifecycle parent', url: 'https://github.com/o/r/issues/3799', state: 'open', labels: [], milestone: null },
      plan: { status: 'observed', comment_url: PLAN_URL, created_at: '2026-12-02T09:00:00Z', revision: 1, block: BLOCK },
      merge_hold: { status: 'clear' },
      items: [],
      pull_requests: [],
      path_owners: { status: 'observed', owners: [] },
      execution: { status: 'observed', terminals: [] },
      seat_liveness: { status: 'observed', probes: [] },
      daily_run: { status: 'unavailable', reason: 'not_checked' },
      tooling: { hc: { status: 'observed', version: '0.1.17', min_version: '0.1.17' }, herdr_app: { status: 'not_pinned' } },
    } as unknown as BoardV1;

    let currentBoard: BoardV1 = baseBoard;
    const collectSpy = spyOn(collectModule, 'collectBoardAsync').mockImplementation(async () => currentBoard);
    try {
      const runRead = async (args: readonly string[]) => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const program = new Command().name('rh');
        program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts()));
        const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
        const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
        const prev = process.exitCode;
        process.exitCode = 0;
        try {
          await program.parseAsync([...args], { from: 'user' });
          return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
        } finally {
          out.mockRestore();
          err.mockRestore();
          process.exitCode = prev;
        }
      };

      const jsonRes = await runRead(['board', 'read', '--parent', '3799', '--json']);
      expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({ kind: 'repo-harness.board', parent: { number: 3799 } });

      const textRes = await runRead(['board', 'read', '--parent', '3799']);
      expect(textRes.exitCode, textRes.stderr).toBe(0);
      expect(textRes.stdout).toContain('Parent #3799 [open]: Lifecycle parent');
      expect(textRes.stdout).toContain(`Plan: observed (r1): ${PLAN_URL}`);
      expect(textRes.stdout).toContain('Decisions: none');

      const decisionUrl = 'https://github.com/o/r/issues/3799#issuecomment-11';
      currentBoard = {
        ...baseBoard,
        decisions: [{ url: decisionUrl, created_at: '2026-12-02T09:15:00Z', re: '5', decision: DECISION_FIELDS.decision, why: DECISION_FIELDS.why, applies_to: DECISION_FIELDS.applies_to }],
      } as unknown as BoardV1;
      const populatedJson = await runRead(['board', 'read', '--parent', '3799', '--json']);
      expect(populatedJson.exitCode, populatedJson.stderr).toBe(0);
      expect(JSON.parse(populatedJson.stdout)).toMatchObject({
        decisions: [{ url: decisionUrl, applies_to: [2864, 2865], decision: DECISION_FIELDS.decision }],
      });
      const populatedText = await runRead(['board', 'read', '--parent', '3799']);
      expect(populatedText.exitCode, populatedText.stderr).toBe(0);
      expect(populatedText.stdout).toContain('Decisions (1):');
      expect(populatedText.stdout).toContain(`- ${decisionUrl} (#2864, #2865): ${DECISION_FIELDS.decision}`);

      const missingParent = await runRead(['board', 'read', '--json']);
      expect(missingParent.exitCode).toBe(1);
      expect(JSON.parse(missingParent.stderr)).toMatchObject({ ok: false, error: 'BoardCollectError' });
    } finally {
      collectSpy.mockRestore();
    }
  });
});
