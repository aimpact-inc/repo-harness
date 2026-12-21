import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { resolveCosignProposal, serializeCosignProposal } from '../src/core/board/acceptance-gate/cosign-proposal';
import { createCosignRequest } from '../src/core/review/cosign';
import { renderCosignInput } from '../src/core/review/cosign-packet';
import {
  BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError, advisorPlanCommentUrls, checkPlanAdopts, checkPlanSupersedes, checkPostBody, decodePostFields, renderPostBody, BOARD_POST_KINDS,
} from '../src/core/board/attention-inbox/post';
import { decodePlanBlock, PLAN_COMMENT_HEADER } from '../src/core/board/plan-block';
import { isAutopilotParkReleased, MERGE_HOLD_HEADER, MERGE_HOLD_RELEASED_HEADER, parseHoldDurationMs, parseMergeHoldRelease, readMergeHold, renderMergeHoldComment } from '../src/core/board/merge-hold';
import { RELEASE_SET_GO_HEADER } from '../src/core/board/attention-inbox/owner-inbox';
import { issueClaim, parseAcceptanceRecord, protocolComments } from '../src/core/board/protocol-comments';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  ADVISOR_PLAN_HEADER,
  BOUNDARY_QUESTION_HEADER,
  BoardSourceError,
  DECISION_HEADER,
  openQuestions,
  parseAcceptanceDisposition,
  parseAdvisorPlanComment,
  parseDecisionComment,
  type BoardCommentPageV1,
  type BoardParentReadV1,
} from '../src/core/board/source';
import * as collectModule from '../src/effects/board/collect';
import { BoardCollectError } from '../src/effects/board/collect-gh';
import type { BoardV1 } from '../src/core/board/board-contract';
import { BOARD_PARENTS_KIND, BOARD_PARENTS_PROTOCOL } from '../src/core/board/board-snapshot/parents';
import { gitHubPostPorts, readCosignTarget, runBoardPost, type BoardPostPorts } from '../src/effects/board/attention-inbox/post';
import { TRIAGE_MANIFEST_SCHEMA_VERSION } from '../src/core/board/attention-inbox/triage-apply';
import type { TriageApplyPorts } from '../src/effects/board/attention-inbox/triage-apply';
import { assertBoardPostSeat, assertBoardWriteSeat, BoardWriteSeatError, buildAdvisorPlanPostContext, buildBoardCommand } from '../src/cli/commands/board';
import { DEFAULT_SEATS_CONFIG } from '../src/core/board/seats-settings';
import { buildQuotaReport, decodeClaudeQuotaCapture, decodeCodexRateLimitsResult } from '../src/core/board/seats-dispatch/quota';
import { advisorTimerHostPorts, attentionHostPorts, boardHostPorts } from '../src/effects/terminal/herdr-board-ports';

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
  performed_via_github_app: null, body: 'Joint decision (orchestrator + advisor): The change needs both files.',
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
const ADVISOR_PLAN_BLOCK = {
  protocol: 1,
  kind: 'repo-harness.advisor-plan',
  ready_to_dispatch: ['[#2862, #2863]'],
  blocked: ['#2864 on #2863'],
  ready_to_review_or_merge: ['#19'],
  needs_owner: [],
} as const;
const ADVISOR_PLAN_FIELDS = {
  baseline: 'main@abc1234',
  summary: 'Batch #2862 and #2863; hold #2864',
  bundle_audit: '[[#2862, #2863]] share post.ts with non-overlapping tests',
  merge_strategy: 'batch/* integration PR once #2862+#2863 and #19 pass',
  source_verified: 'checked src/core/board/post.ts and src/core/board/source.ts',
  block: ADVISOR_PLAN_BLOCK,
} as const;

const page = (comments: readonly { url: string; body: string; created_at?: string }[]): BoardCommentPageV1 => ({
  truncated: false,
  comments: comments.map(({ url, body, created_at }) => ({ url, created_at: created_at ?? '2026-11-16T10:00:00Z', author_association: 'OWNER', body })),
});
const planBody = () => renderPostBody(decodePostFields('plan', PLAN_FIELDS));

describe('each kind renders one comment that its own parser reads back with the same values', () => {
  test('the board parses each supported post kind', () => {
    expect([...BOARD_POST_KINDS]).toEqual(['plan', 'hold', 'release', 'disposition', 'question', 'decision', 'advisor-plan', 'release-set-go', 'cosign-proposal']);
  });

  test('plan: the block decodes to the same merge order, holds and seat limit', () => {
    const body = planBody();
    expect(body.split('\n')[0]).toBe(PLAN_COMMENT_HEADER);
    expect(body).toContain(`Coordinator: ${COORDINATOR}`);
    expect(body).toContain('Baseline: main@abc1234');
    expect(body).not.toContain('Supersedes:');
    expect(decodePlanBlock(body)).toEqual(BLOCK);
  });

  test('plan: supersedes and optional adopts render cleanly above the block and roundtrip via checkPostBody', () => {
    const postWithAdopts = decodePostFields('plan', { ...PLAN_FIELDS, supersedes: PLAN_URL, adopts: DECISION });
    const body = renderPostBody(postWithAdopts);
    expect(body.split('\n').slice(0, 5)).toEqual([
      PLAN_COMMENT_HEADER,
      `Coordinator: ${COORDINATOR}`,
      'Baseline: main@abc1234',
      `Supersedes: ${PLAN_URL}`,
      `Adopts: ${DECISION}`,
    ]);
    expect(() => checkPostBody(postWithAdopts, body)).not.toThrow();
    expect(() => checkPostBody(postWithAdopts, body.replace(`Adopts: ${DECISION}`, `Adopts: ${PLAN_URL}`)))
      .toThrow(/`Adopts:` line reads back with another value/);
    expect(decodePlanBlock(body)).toEqual(BLOCK);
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

  test('advisor-plan: renders mandatory audit lines and fenced block cleanly with optional supersedes', () => {
    const body = renderPostBody(decodePostFields('advisor-plan', { ...ADVISOR_PLAN_FIELDS, supersedes: PLAN_URL }));
    expect(body.split('\n').slice(0, 7)).toEqual([
      ADVISOR_PLAN_HEADER,
      'Baseline: main@abc1234',
      'Summary: Batch #2862 and #2863; hold #2864',
      'Bundle audit: [[#2862, #2863]] share post.ts with non-overlapping tests',
      'Merge strategy: batch/* integration PR once #2862+#2863 and #19 pass',
      'Source verified: checked src/core/board/post.ts and src/core/board/source.ts',
      `Supersedes: ${PLAN_URL}`,
    ]);
    expect(parseAdvisorPlanComment({ url: DECISION, created_at: '2026-11-16T10:10:00Z', author_association: 'OWNER', body })).toEqual({
      url: DECISION,
      created_at: '2026-11-16T10:10:00Z',
      baseline: 'main@abc1234',
      summary: 'Batch #2862 and #2863; hold #2864',
      bundle_audit: '[[#2862, #2863]] share post.ts with non-overlapping tests',
      merge_strategy: 'batch/* integration PR once #2862+#2863 and #19 pass',
      source_verified: 'checked src/core/board/post.ts and src/core/board/source.ts',
      supersedes: '2',
      block: ADVISOR_PLAN_BLOCK,
    });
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
      ['advisor-plan', ADVISOR_PLAN_FIELDS],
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
    expect(refusal('advisor-plan', { ...ADVISOR_PLAN_FIELDS, bundle_audit: '   ' })).toBe('board_post_fields_invalid: bundle_audit: empty');
    const withoutMergeStrategy = { baseline: ADVISOR_PLAN_FIELDS.baseline, summary: ADVISOR_PLAN_FIELDS.summary, bundle_audit: ADVISOR_PLAN_FIELDS.bundle_audit, source_verified: ADVISOR_PLAN_FIELDS.source_verified, block: ADVISOR_PLAN_BLOCK };
    expect(refusal('advisor-plan', withoutMergeStrategy)).toBe('board_post_fields_invalid: merge_strategy: required');
    expect(refusal('advisor-plan', { ...ADVISOR_PLAN_FIELDS, source_verified: '' })).toBe('board_post_fields_invalid: source_verified: empty');
    expect(refusal('advisor-plan', { ...ADVISOR_PLAN_FIELDS, block: { ...ADVISOR_PLAN_BLOCK, protocol: 2 } })).toStartWith('board_post_fields_invalid: block: advisor-plan block invalid: ');
    expect(refusal('hold', { park: 'high_security_uncertain', reason: 'confirm I1', default_action: 'proceed', after: '24h' })).toBe('board_post_fields_invalid: default_action: allowed only with park=owner_question');
    expect(refusal('hold', { park: 'deployment_request', reason: 'release v0.39.0', deadline: '2026-12-05T12:00:00Z' })).toBe('board_post_fields_invalid: deadline: allowed only with park=owner_question');
    expect(refusal('hold', { park: 'owner_question', reason: 'decide', default_action: 'proceed', deadline: '2026-12-05T12:00:00Z', after: '24h' })).toBe('board_post_fields_invalid: after: cannot combine deadline and after');
    expect(refusal('release-set-go', { reason: 'ship v0.39.0', default: 'auto-ship' })).toBe('board_post_fields_invalid: default: not a field of this kind');
    expect(refusal('nope', {})).toBe('board_post_fields_invalid: kind: not one of plan, hold, release, disposition, question, decision, advisor-plan, release-set-go, cosign-proposal');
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

describe('the adopts rule of a plan', () => {
  const advisorUrl = 'https://github.com/o/r/issues/100#issuecomment-77';
  const advisorBody = renderPostBody(decodePostFields('advisor-plan', ADVISOR_PLAN_FIELDS));
  const fields = (adopts?: string | null) => {
    const post = decodePostFields('plan', { ...PLAN_FIELDS, ...(adopts === undefined ? {} : { adopts }) });
    if (post.kind !== 'plan') throw new Error('plan');
    return post.fields;
  };

  test('absent or null adopts requires no advisor-plan on the thread; present adopts requires a matching write-access advisor-plan URL and non-truncated thread', () => {
    expect(() => checkPlanAdopts(fields(), page([]))).not.toThrow();
    expect(() => checkPlanAdopts(fields(null), { truncated: true, comments: [] })).not.toThrow();

    const validThread: BoardCommentPageV1 = {
      truncated: false,
      comments: [
        { url: advisorUrl, created_at: '2026-11-16T10:00:00Z', author_association: 'OWNER', body: advisorBody },
        { url: 'https://github.com/o/r/issues/100#issuecomment-88', created_at: '2026-11-16T10:01:00Z', author_association: 'NONE', body: advisorBody },
      ],
    };
    expect(advisorPlanCommentUrls(validThread)).toEqual([advisorUrl]);
    expect(() => checkPlanAdopts(fields(advisorUrl), validThread)).not.toThrow();
    expect(() => checkPlanAdopts(fields(PLAN_URL), validThread)).toThrow(`not an advisor-plan comment URL of this thread: ${advisorUrl}`);
    expect(() => checkPlanAdopts(fields('https://github.com/o/r/issues/100#issuecomment-88'), validThread))
      .toThrow(`not an advisor-plan comment URL of this thread: ${advisorUrl}`);
    expect(() => checkPlanAdopts(fields(advisorUrl), { truncated: true, comments: validThread.comments }))
      .toThrow('the comment read was truncated, so advisor-plan comments on this thread are unknown');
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
    program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts(), () => ports));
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
    expect(() => assertBoardPostSeat('cosign-proposal', { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_TOOLS: 'gh' }))
      .toThrow(BoardWriteSeatError);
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

  test('assertBoardWriteSeat and assertBoardPostSeat refuse advisor mutations and require gh grant for decision, advisor-plan, and hold while allowing triage-check', async () => {
    expect(() => assertBoardWriteSeat({ REPO_HARNESS_SEAT: 'advisor' }, 'board merge')).toThrow(BoardWriteSeatError);
    expect(() => assertBoardWriteSeat({ REPO_HARNESS_SEAT: 'orchestrator' }, 'board merge')).not.toThrow();
    expect(() => assertBoardPostSeat('question', { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_TOOLS: 'edit,gh,mcp,net,read,shell' })).toThrow(BoardWriteSeatError);
    expect(() => assertBoardPostSeat('decision', { REPO_HARNESS_SEAT: 'advisor' })).toThrow(BoardWriteSeatError);
    expect(() => assertBoardPostSeat('decision', { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_TOOLS: 'edit,mcp,net,read,shell' })).toThrow(BoardWriteSeatError);
    expect(() => assertBoardPostSeat('decision', { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_TOOLS: 'edit,gh,mcp,net,read,shell' })).not.toThrow();

    const runWithTriage = async (args: readonly string[], seat: string | undefined, post = fakePorts().ports, tools?: string) => {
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
      program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts(), () => post, () => triagePorts));
      const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
      const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
      const prevExit = process.exitCode;
      const prevSeat = process.env.REPO_HARNESS_SEAT;
      const prevTools = process.env.REPO_HARNESS_SEAT_TOOLS;
      process.exitCode = 0;
      if (seat === undefined) delete process.env.REPO_HARNESS_SEAT;
      else process.env.REPO_HARNESS_SEAT = seat;
      if (tools === undefined) delete process.env.REPO_HARNESS_SEAT_TOOLS;
      else process.env.REPO_HARNESS_SEAT_TOOLS = tools;
      try {
        await program.parseAsync([...args], { from: 'user' });
        return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join(''), triageCalls };
      } finally {
        out.mockRestore();
        err.mockRestore();
        process.exitCode = prevExit;
        if (prevSeat === undefined) delete process.env.REPO_HARNESS_SEAT;
        else process.env.REPO_HARNESS_SEAT = prevSeat;
        if (prevTools === undefined) delete process.env.REPO_HARNESS_SEAT_TOOLS;
        else process.env.REPO_HARNESS_SEAT_TOOLS = prevTools;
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

    const advisorWithGh = 'edit,gh,mcp,net,read,shell';
    const advisorWithoutGh = 'edit,mcp,net,read,shell';

    for (const mutatingArgs of [
      ['board', '--parent', '3799', 'dispatch', '--dry-run'],
      ['board', '--parent', '3799', 'merge', '--dry-run'],
      ['board', '--parent', '1474', 'attention', 'start'],
      ['board', 'closeout', '--pr', '100'],
      ['board', 'reap'],
      ['board', 'triage-apply', '--manifest', manifestPath, '--dry-run'],
      ['board', 'post', 'plan', '--target', '3799', '--fields-file', fieldsFile(PLAN_FIELDS)],
      ['board', 'post', 'release', '--target', '3799', '--fields-file', fieldsFile({ reason: 'go' })],
      ['board', 'post', 'disposition', '--target', '9', '--fields-file', fieldsFile(DISPOSITION_FIELDS)],
      ['board', 'post', 'question', '--target', '3799', '--fields-file', fieldsFile(QUESTION_FIELDS)],
    ] as const) {
      const fake = fakePorts();
      const refused = await runWithTriage(mutatingArgs, 'advisor', fake.ports, advisorWithGh);
      expect(refused.exitCode, mutatingArgs.join(' ')).toBe(1);
      expect(JSON.parse(refused.stderr)).toMatchObject({ ok: false, error: 'board_write_seat_refused' });
      expect(fake.writes).toEqual([]);
      expect(refused.triageCalls).toEqual([]);
    }

    for (const tools of [undefined, advisorWithoutGh] as const) {
      for (const postArgs of [
        ['board', 'post', 'decision', '--target', '3799', '--fields-file', fieldsFile(DECISION_FIELDS), '--json'],
        ['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(ADVISOR_PLAN_FIELDS), '--json'],
        ['board', 'post', 'hold', '--target', '3799', '--park', 'deployment_request', '--reason', 'needs owner approval', '--json'],
        ['board', 'post', 'release-set-go', '--target', '3799', '--reason', 'ship v0.39.0', '--json'],
        ['board', 'post', 'question', '--target', '3799', '--fields-file', fieldsFile(QUESTION_FIELDS), '--json'],
      ] as const) {
        const fake = fakePorts();
        const refused = await runWithTriage(postArgs, 'advisor', fake.ports, tools);
        expect(refused.exitCode, `${String(tools)} ${postArgs.join(' ')}`).toBe(1);
        expect(JSON.parse(refused.stderr)).toMatchObject({ ok: false, error: 'board_write_seat_refused' });
        expect(fake.writes).toEqual([]);
      }
    }

    const triageOk = await runWithTriage(['board', 'triage-check', '--manifest', manifestPath, '--json'], 'advisor');
    expect(triageOk.exitCode, triageOk.stderr).toBe(0);
    expect(JSON.parse(triageOk.stdout)).toMatchObject({ dry_run: true, plan_comment_url: null });
    expect(triageOk.triageCalls).toEqual([]);

    const badManifest = fieldsFile({ schemaVersion: TRIAGE_MANIFEST_SCHEMA_VERSION, repository: 'o/r', parent: 3799, coordinator: COORDINATOR, baseline: 'main@abc1234', supersedes: null, issues: [], duplicates: [], merge_order: [101], max_parallel_writers: 5 });
    const triageBad = await runWithTriage(['board', 'triage-check', '--manifest', badManifest, '--json'], 'advisor');
    expect(triageBad.exitCode).toBe(2);
    expect(JSON.parse(triageBad.stderr)).toMatchObject({ ok: false, error: 'triage_apply_validation_failed' });

    const allowedFake = fakePorts();
    const postedDecision = await runWithTriage(['board', 'post', 'decision', '--target', '3799', '--fields-file', fieldsFile(DECISION_FIELDS), '--json'], 'advisor', allowedFake.ports, advisorWithGh);
    expect(postedDecision.exitCode, postedDecision.stderr).toBe(0);
    expect(JSON.parse(postedDecision.stdout)).toMatchObject({ ok: true, kind: 'decision' });

    const postedAdvisorPlan = await runWithTriage(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(ADVISOR_PLAN_FIELDS), '--json'], 'advisor', allowedFake.ports, advisorWithGh);
    expect(postedAdvisorPlan.exitCode, postedAdvisorPlan.stderr).toBe(0);
    expect(JSON.parse(postedAdvisorPlan.stdout)).toMatchObject({ ok: true, kind: 'advisor-plan' });

    const postedHold = await runWithTriage(['board', 'post', 'hold', '--target', '3799', '--park', 'owner_question', '--reason', 'Keep digest times?', '--recommendation', 'Keep 09:00 and 18:00.', '--default', 'keep_held', '--after', '24h', '--json'], 'advisor', allowedFake.ports, advisorWithGh);
    expect(postedHold.exitCode, postedHold.stderr).toBe(0);
    expect(JSON.parse(postedHold.stdout)).toMatchObject({ ok: true, kind: 'hold' });

    const postedReleaseSetGo = await runWithTriage(['board', 'post', 'release-set-go', '--target', '3799', '--reason', 'Give GO for v0.39.0.', '--recommendation', 'Ship after CI.', '--json'], 'advisor', allowedFake.ports, advisorWithGh);
    expect(postedReleaseSetGo.exitCode, postedReleaseSetGo.stderr).toBe(0);
    expect(JSON.parse(postedReleaseSetGo.stdout)).toMatchObject({ ok: true, kind: 'release-set-go' });
    expect(allowedFake.writes).toHaveLength(4);
    expect(allowedFake.writes[2]!).toContain('Default: keep_held\nAfter: 24h\nReason: Keep digest times?\nRecommendation: Keep 09:00 and 18:00.');
    expect(allowedFake.writes[3]!).toContain('repo-harness release set go\nReason: Give GO for v0.39.0.\nRecommendation: Ship after CI.');
  });

  test('rh board read accepts --parent <n> with or without --json, renders advisor_plan and decisions, and requires --parent', async () => {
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
        program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts()));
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
      expect(textRes.stdout).toContain('Advisor plan: absent');
      expect(textRes.stdout).toContain('Decisions: none');

      const advisorPlanUrl = 'https://github.com/o/r/issues/3799#issuecomment-10';
      const decisionUrl = 'https://github.com/o/r/issues/3799#issuecomment-11';
      currentBoard = {
        ...baseBoard,
        advisor_plan: { status: 'observed', comment_url: advisorPlanUrl, created_at: '2026-12-02T09:10:00Z', supersedes: null, ...ADVISOR_PLAN_FIELDS },
        decisions: [{ url: decisionUrl, created_at: '2026-12-02T09:15:00Z', re: '5', decision: DECISION_FIELDS.decision, why: DECISION_FIELDS.why, applies_to: DECISION_FIELDS.applies_to }],
      } as unknown as BoardV1;
      const populatedJson = await runRead(['board', 'read', '--parent', '3799', '--json']);
      expect(populatedJson.exitCode, populatedJson.stderr).toBe(0);
      expect(JSON.parse(populatedJson.stdout)).toMatchObject({
        advisor_plan: { status: 'observed', comment_url: advisorPlanUrl, baseline: 'main@abc1234' },
        decisions: [{ url: decisionUrl, applies_to: [2864, 2865], decision: DECISION_FIELDS.decision }],
      });
      const populatedText = await runRead(['board', 'read', '--parent', '3799']);
      expect(populatedText.exitCode, populatedText.stderr).toBe(0);
      expect(populatedText.stdout).toContain(`Advisor plan: observed (main@abc1234): ${advisorPlanUrl}`);
      expect(populatedText.stdout).toContain('Decisions (1):');
      expect(populatedText.stdout).toContain(`- ${decisionUrl} (#2864, #2865): ${DECISION_FIELDS.decision}`);

      currentBoard = {
        ...baseBoard,
        advisor_plan: { status: 'unavailable', comment_url: advisorPlanUrl, reason: 'invalid advisor-plan comment' },
      } as unknown as BoardV1;
      const invalidText = await runRead(['board', 'read', '--parent', '3799']);
      expect(invalidText.exitCode, invalidText.stderr).toBe(0);
      expect(invalidText.stdout).toContain(`Advisor plan: unavailable: ${advisorPlanUrl}`);

      const missingParent = await runRead(['board', 'read', '--json']);
      expect(missingParent.exitCode).toBe(1);
      expect(JSON.parse(missingParent.stderr)).toMatchObject({ ok: false, error: 'BoardCollectError' });
    } finally {
      collectSpy.mockRestore();
    }
  });

  test('advisor-plan enforces validateAdvisorPlan via advisor_plan_context in runBoardPost and rh board post CLI', async () => {
    const contextFake = fakePorts();
    contextFake.ports = {
      ...contextFake.ports,
      advisor_plan_context: () => ({
        open_issues: [100, 101],
        open_issue_numbers: [100, 101, 102],
        dispatchable_issues: [100],
        busy: 1,
        target: 5,
      }),
    };

    // Unexplained dispatchable issue with empty Ready is rejected as status-only; explained Blocked passes.
    const statusOnly = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['none'], blocked: ['#101 blocked'] },
    };
    expect(() => runBoardPost({ target: 3799, kind: 'advisor-plan', fields: statusOnly, dry_run: false }, contextFake.ports, {})).toThrow(BoardPostFieldsError);

    const statusOnlyCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(statusOnly), '--json'], contextFake.ports);
    expect(statusOnlyCli.exitCode).toBe(2);
    expect(JSON.parse(statusOnlyCli.stderr)).toMatchObject({ ok: false, error: 'board_post_fields_invalid' });

    const proseReady = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['see parent thread'] },
    };
    const proseCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(proseReady), '--json'], contextFake.ports);
    expect(proseCli.exitCode).toBe(2);

    const mixedProseSubject = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#100 — dispatchable', 'wait on review'] },
    };
    const mixedProseCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(mixedProseSubject), '--json'], contextFake.ports);
    expect(mixedProseCli.exitCode).toBe(2);

    // Closed/non-open #110 referenced in Ready to dispatch is rejected even when non-empty #N syntax is used.
    const nonOpenReady = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#110 — closed stale issue'] },
    };
    const nonOpenCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(nonOpenReady), '--json'], contextFake.ports);
    expect(nonOpenCli.exitCode).toBe(2);
    expect(JSON.parse(nonOpenCli.stderr).message).toContain('#110');

    // Valid #N dispatch order not yet in projected dispatchable_issues (e.g., seat_limits capped projection) is allowed when open.
    const cappedDispatchOrder = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#102 — route:codex'], blocked: ['#100 — file overlap'] },
    };
    const cappedDispatchCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(cappedDispatchOrder), '--json'], contextFake.ports);
    expect(cappedDispatchCli.exitCode, cappedDispatchCli.stderr).toBe(0);

    // Empty Ready with explicit reasons covering both dispatchable (#100) and open issues (#100, #101) is allowed.
    const explainedAllBlocked = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['none'], blocked: ['#100 — cross-parent file overlap', '#101 blocked'] },
    };
    const explainedCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(explainedAllBlocked), '--json'], contextFake.ports);
    expect(explainedCli.exitCode, explainedCli.stderr).toBe(0);
    expect(contextFake.writes).toHaveLength(2);

    // --dry-run builds and enforces the same advisor_plan_context as apply, writing nothing while failing closed on invalid Ready units.
    const validReady = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#100 — next ready unit'] },
    };
    const writesBeforeDry = contextFake.writes.length;
    const dryOk = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(validReady), '--dry-run', '--json'], contextFake.ports);
    expect(dryOk.exitCode, dryOk.stderr).toBe(0);
    expect(JSON.parse(dryOk.stdout)).toEqual({ ok: true, kind: 'advisor-plan', url: null });
    expect(contextFake.writes).toHaveLength(writesBeforeDry);

    const dryNonOpen = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(nonOpenReady), '--dry-run', '--json'], contextFake.ports);
    expect(dryNonOpen.exitCode).toBe(2);
    expect(JSON.parse(dryNonOpen.stderr)).toMatchObject({ ok: false, error: 'board_post_fields_invalid' });
    expect(contextFake.writes).toHaveLength(writesBeforeDry);

    // Default gitHubPostPorts branch runs decodePostFields before advisorPlanContext (fast schema fail) and forwards advisor_plan_fields on --dry-run cleanly.
    let dryContextCalls = 0;
    let seenForwardedSummary: string | undefined;
    const dryProgram = new Command().name('rh');
    dryProgram.addCommand(buildBoardCommand(
      boardHostPorts(),
      attentionHostPorts(),
      advisorTimerHostPorts(),
      gitHubPostPorts,
      undefined,
      async (args) => {
        dryContextCalls += 1;
        seenForwardedSummary = args.advisor_plan_fields?.summary;
        return {
          open_issues: [100, 101],
          open_issue_numbers: [3799, 100, 101, 102],
          parent_issue_numbers: [3799],
          approved_units: [[100, 101], [102]],
          dispatchable_issues: [100, 101],
          busy: 1,
          target: 5,
        };
      },
    ));
    const runDefaultDry = async (file: string) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
      const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
      const prevDryExit = process.exitCode;
      process.exitCode = 0;
      try {
        await dryProgram.parseAsync(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', file, '--dry-run', '--json'], { from: 'user' });
        return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
      } finally {
        out.mockRestore();
        err.mockRestore();
        process.exitCode = prevDryExit;
      }
    };
    const badSchemaBeforeContext = await runDefaultDry(fieldsFile({
      ...ADVISOR_PLAN_FIELDS,
      bundle_audit: '',
    }));
    expect(badSchemaBeforeContext.exitCode).toBe(2);
    expect(dryContextCalls).toBe(0);
    const defaultDryOk = await runDefaultDry(fieldsFile({
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['[[#100, #101]] — approved unit'] },
    }));
    expect(defaultDryOk.exitCode, defaultDryOk.stderr).toBe(0);
    expect(JSON.parse(defaultDryOk.stdout)).toEqual({ ok: true, kind: 'advisor-plan', url: null });
    expect(seenForwardedSummary).toBe(ADVISOR_PLAN_FIELDS.summary);
    const defaultDrySplit = await runDefaultDry(fieldsFile({
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#100 — unapproved split'] },
    }));
    expect(defaultDrySplit.exitCode).toBe(2);
    expect(JSON.parse(defaultDrySplit.stderr)).toMatchObject({ ok: false, error: 'board_post_fields_invalid' });
    expect(dryContextCalls).toBe(2);

    const missingSubjectFake = fakePorts();
    missingSubjectFake.ports = {
      ...missingSubjectFake.ports,
      advisor_plan_context: () => ({
        open_issues: [100, 101],
        dispatchable_issues: [],
        busy: 1,
        target: 5,
      }),
    };
    const missingOwnBlocker = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['none'], blocked: ['#101 blocked by #100'] },
    };
    const missingSubjectCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(missingOwnBlocker), '--json'], missingSubjectFake.ports);
    expect(missingSubjectCli.exitCode).toBe(2);
    expect(JSON.parse(missingSubjectCli.stderr).message).toContain('#100');
    expect(contextFake.writes).toHaveLength(2);
    expect(missingSubjectFake.writes).toEqual([]);

    const bundledBlocker = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['none'], blocked: ['[[#100, #101]]: shared lock held on #99'] },
    };
    const validCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(bundledBlocker), '--json'], missingSubjectFake.ports);
    expect(validCli.exitCode, validCli.stderr).toBe(0);
    expect(missingSubjectFake.writes).toHaveLength(1);
  });

  test('buildAdvisorPlanPostContext combines parent planDispatch and standalone readiness while excluding batch parents from open_issues', async () => {
    const nowMs = Date.parse('2026-12-03T10:00:00Z');
    const observedAt = new Date(nowMs - 60_000).toISOString();
    const reset5h = Math.floor((nowMs + 4 * 3_600_000) / 1000);
    const reset7d = Math.floor((nowMs + 5 * 86_400_000) / 1000);
    const quota = buildQuotaReport([
      decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: { five_hour: { used_percentage: 20, resets_at: reset5h }, seven_day: { used_percentage: 25, resets_at: reset7d } } }),
      decodeCodexRateLimitsResult({ rateLimits: { primary: { windowDurationMins: 300, usedPercent: 15, resetsAt: reset5h }, secondary: { windowDurationMins: 10080, usedPercent: 20, resetsAt: reset7d }, credits: null, planType: 'pro', rateLimitReachedType: null } }, observedAt),
    ], nowMs);
    const plannedComment = renderPostBody(decodePostFields('plan', {
      coordinator: COORDINATOR,
      baseline: 'main@abc1234',
      block: { protocol: 3, kind: 'repo-harness.plan', merge_order: [3801], holds: [], seat_limits: { worker: 3 } },
    }));
    const parentBoards: Record<number, BoardParentReadV1> = {
      3798: {
        repository: { database_id: 42, name_with_owner: 'o/r', default_branch: 'main' },
        parent: {
          number: 3798,
          title: 'Unplanned parent',
          url: 'https://github.com/o/r/issues/3798',
          state: 'open',
          labels: [],
          milestone: null,
          comments: page([]),
        },
        sub_issues: [],
        repair_candidates: [],
      },
      3799: {
        repository: { database_id: 42, name_with_owner: 'o/r', default_branch: 'main' },
        parent: {
          number: 3799,
          title: 'Batch parent',
          url: 'https://github.com/o/r/issues/3799',
          state: 'open',
          labels: [],
          milestone: null,
          comments: page([{ url: PLAN_URL, body: plannedComment }]),
        },
        sub_issues: [{
          number: 3801,
          title: 'Child #3801',
          url: 'https://github.com/o/r/issues/3801',
          state: 'open',
          labels: ['tier:low', 'route:simple_fast'],
          milestone: null,
          comments: page([]),
          blocked_by: [],
          pull_request_candidates: [],
        }],
        repair_candidates: [],
      },
    };
    const context = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: {
        ...boardHostPorts(),
        seatTerminals: () => ({
          status: 'observed',
          terminals: [{
            address: 'tw-1',
            name: 'rh-w1',
            agent: 'claude',
            state: 'live',
            status: 'working',
            status_kind: null,
            status_msg: null,
            status_ms: null,
            turn: 1,
            cwd: '/tmp/unused',
            where: null,
            agent_pid: 10,
            labels: { seat: 'worker', issue: '3900' },
          }],
        }),
      },
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [
            { number: 3798, title: 'Unplanned parent', url: 'https://github.com/o/r/issues/3798', updated_at: observedAt, sub_issues: { total: 1, completed: 0 } },
            { number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
          ],
        },
        open_issues: [
          { number: 3798, title: 'Unplanned parent', url: 'https://github.com/o/r/issues/3798', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 1, completed: 0 } },
          { number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
          { number: 3850, title: 'Standalone #3850', url: 'https://github.com/o/r/issues/3850', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => ({ parent: parentBoards[parent]! }),
      read_issue_comments: () => page([]),
      read_seats: () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} }),
      read_quota: async () => quota,
      read_state: () => null,
      scan_standalone_intake: () => ({
        candidates: [{
          number: 3850,
          labels: ['tier:low', 'route:simple_fast'],
          open_local_blockers: [],
          has_external_open_blocker: false,
        }],
        unavailable_issue_numbers: [],
      }),
    });
    expect(context).toEqual({
      open_issues: [3801, 3850],
      open_issue_numbers: [3798, 3799, 3801, 3850],
      parent_issue_numbers: [3798, 3799],
      parent_sub_issue_numbers: [3801],
      approved_units: [[3801]],
      standalone_intake_candidates: [{ number: 3850, open_local_blockers: [], has_external_open_blocker: false }],
      dispatchable_issues: [3801, 3850],
      capacity_observed: true,
      busy: 1,
      target: 5,
    });

    // Unrelated parent #3798 throwing BoardSourceError (e.g. >100 timeline cross-refs) captures #11 (parent_number=3798) in unavailable_parent_sub_issue_numbers.
    const observedEmptyHost = {
      ...boardHostPorts(),
      seatTerminals: () => ({ status: 'observed' as const, terminals: [] }),
    };
    const partialContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: observedEmptyHost,
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [
            { number: 3798, title: 'Truncated unrelated parent', url: 'https://github.com/o/r/issues/3798', updated_at: observedAt, sub_issues: { total: 5, completed: 0 } },
            { number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
          ],
        },
        open_issues: [
          { number: 11, title: 'Unread parent #3798 child #11', url: 'https://github.com/o/r/issues/11', created_at: observedAt, updated_at: observedAt, parent_number: 3798, sub_issues: { total: 0, completed: 0 } },
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, parent_number: 3799, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => {
        if (parent === 3798) throw new BoardSourceError('timelineItems has more pages than one read returns');
        return { parent: parentBoards[parent]! };
      },
      read_issue_comments: () => page([]),
      read_seats: () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} }),
      read_quota: async () => quota,
      read_state: () => null,
      scan_standalone_intake: () => ({ candidates: [], unavailable_issue_numbers: [] }),
    });
    expect(partialContext).toEqual({
      open_issues: [11, 3801],
      open_issue_numbers: [11, 3801],
      parent_issue_numbers: [3798, 3799],
      parent_sub_issue_numbers: [3801],
      unavailable_parent_sub_issue_numbers: [11],
      approved_units: [[3801]],
      standalone_intake_candidates: [],
      dispatchable_issues: [3801],
      unavailable_scopes: ['parent #3798'],
      capacity_observed: true,
      busy: 0,
      target: 5,
    });
    // t6hg P2: child #11 of unreadable parent #3798 is NOT misclassified as non_dispatchable_standalone_issue.
    const unreadChildPorts = fakePorts();
    unreadChildPorts.ports = { ...unreadChildPorts.ports, advisor_plan_context: () => partialContext };
    const unreadChildPost = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#11 — child of unread parent #3798'] },
    };
    expect(runBoardPost({ target: 3799, kind: 'advisor-plan', fields: unreadChildPost, dry_run: true }, unreadChildPorts.ports, {}).unavailable_scopes).toEqual(['parent #3798']);

    // Target parent #3799 auxiliary read failure (e.g. truncated timelineItems) preserves standalone/other scopes without aborting.
    const targetFailedContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: observedEmptyHost,
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [{ number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } }],
        },
        open_issues: [
          { number: 3850, title: 'Standalone #3850', url: 'https://github.com/o/r/issues/3850', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: () => { throw new BoardSourceError('timelineItems has more pages than one read returns'); },
      read_issue_comments: () => page([]),
      read_seats: () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} }),
      read_quota: async () => quota,
      read_state: () => null,
      scan_standalone_intake: () => ({
        candidates: [{
          number: 3850,
          labels: ['tier:low', 'route:simple_fast'],
          open_local_blockers: [],
          has_external_open_blocker: false,
        }],
        unavailable_issue_numbers: [3851],
      }),
    });
    expect(targetFailedContext).toEqual({
      open_issues: [3850],
      open_issue_numbers: [3850],
      parent_issue_numbers: [3799],
      parent_sub_issue_numbers: [],
      approved_units: [],
      standalone_intake_candidates: [{ number: 3850, open_local_blockers: [], has_external_open_blocker: false }],
      unavailable_standalone_issue_numbers: [3851],
      dispatchable_issues: [3850],
      unavailable_scopes: ['parent #3799', 'standalone #3851'],
      capacity_observed: true,
      busy: 0,
      target: 5,
    });
    const unavailableStandalonePorts = fakePorts();
    unavailableStandalonePorts.ports = { ...unavailableStandalonePorts.ports, advisor_plan_context: () => ({
      ...targetFailedContext,
      open_issue_numbers: [3850, 3851, 3852],
    }) };
    expect(runBoardPost({
      target: 3799,
      kind: 'advisor-plan',
      fields: { ...ADVISOR_PLAN_FIELDS, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#3851 — degraded candidate allowed cleanly'] } },
      dry_run: true,
    }, unavailableStandalonePorts.ports, {}).unavailable_scopes).toEqual(['parent #3799', 'standalone #3851']);
    expect(() => runBoardPost({
      target: 3799,
      kind: 'advisor-plan',
      fields: { ...ADVISOR_PLAN_FIELDS, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#3852 — observed ineligible standalone still fails'] } },
      dry_run: true,
    }, unavailableStandalonePorts.ports, {})).toThrow(BoardPostFieldsError);

    // Standalone scan failure degrades cleanly too, and open standalone --target remains in open_issues.
    const standaloneFailedContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3850,
      host: observedEmptyHost,
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [{ number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } }],
        },
        open_issues: [
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
          { number: 3850, title: 'Standalone #3850', url: 'https://github.com/o/r/issues/3850', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => ({ parent: parentBoards[parent]! }),
      read_issue_comments: () => page([]),
      read_seats: () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} }),
      read_quota: async () => quota,
      read_state: () => null,
      scan_standalone_intake: () => { throw new BoardCollectError('standalone GraphQL HTTP 502'); },
    });
    expect(standaloneFailedContext).toEqual({
      open_issues: [3801, 3850],
      open_issue_numbers: [3801, 3850],
      parent_issue_numbers: [3799],
      parent_sub_issue_numbers: [3801],
      approved_units: [[3801]],
      dispatchable_issues: [3801],
      unavailable_scopes: ['standalone'],
      capacity_observed: true,
      busy: 0,
      target: 5,
    });

    // Degraded terminals (hc unavailable) records 'terminals', sets capacity_observed=false, omits capacity/dispatchable readiness, and preserves approved_units.
    const terminalsFailedContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: {
        ...boardHostPorts(),
        seatTerminals: () => ({ status: 'unavailable', reason: 'hc_failed' }),
      },
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [{ number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } }],
        },
        open_issues: [
          { number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => ({ parent: parentBoards[parent]! }),
      read_quota: async () => quota,
      read_state: () => null,
      scan_standalone_intake: () => { throw new Error('must not read standalone when terminals are unavailable'); },
    });
    expect(terminalsFailedContext).toEqual({
      open_issues: [3801],
      open_issue_numbers: [3799, 3801],
      parent_issue_numbers: [3799],
      parent_sub_issue_numbers: [3801],
      approved_units: [[3801]],
      unavailable_scopes: ['terminals'],
      capacity_observed: false,
      busy: 0,
      target: 5,
    });

    // Degraded or exhausted quota still runs structural scan_standalone_intake so ready standalone intake entries can post (#3833 t6hh P2).
    const quotaFailedContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: observedEmptyHost,
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [{ number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } }],
        },
        open_issues: [
          { number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
          { number: 3850, title: 'Standalone #3850', url: 'https://github.com/o/r/issues/3850', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => ({ parent: parentBoards[parent]! }),
      read_quota: async () => { throw new Error('quota unavailable'); },
      read_state: () => null,
      scan_standalone_intake: () => ({
        candidates: [{
          number: 3850,
          labels: ['tier:low', 'route:simple_fast'],
          open_local_blockers: [],
          has_external_open_blocker: false,
        }],
        unavailable_issue_numbers: [],
      }),
    });
    expect(quotaFailedContext).toEqual({
      open_issues: [3801, 3850],
      open_issue_numbers: [3799, 3801, 3850],
      parent_issue_numbers: [3799],
      parent_sub_issue_numbers: [3801],
      approved_units: [[3801]],
      standalone_intake_candidates: [{ number: 3850, open_local_blockers: [], has_external_open_blocker: false }],
      unavailable_scopes: ['quota'],
      capacity_observed: true,
      busy: 0,
      target: 5,
    });
    const quotaDegradedPorts = fakePorts();
    quotaDegradedPorts.ports = { ...quotaDegradedPorts.ports, advisor_plan_context: () => quotaFailedContext };
    const quotaDegradedStandalonePost = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#3850 — structurally ready standalone during quota unavailability'] },
    };
    expect(runBoardPost({ target: 3799, kind: 'advisor-plan', fields: quotaDegradedStandalonePost, dry_run: true }, quotaDegradedPorts.ports, {}).unavailable_scopes).toEqual(['quota']);

    const exhaustedQuota = buildQuotaReport([
      decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: { five_hour: { used_percentage: 100, resets_at: reset5h }, seven_day: { used_percentage: 100, resets_at: reset7d } } }),
      decodeCodexRateLimitsResult({ rateLimits: { primary: { windowDurationMins: 300, usedPercent: 100, resetsAt: reset5h }, secondary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: reset7d }, credits: null, planType: 'pro', rateLimitReachedType: null } }, observedAt),
    ], nowMs);
    const exhaustedQuotaContext = await buildAdvisorPlanPostContext({
      repo_root: '/tmp/unused',
      target: 3799,
      host: observedEmptyHost,
      read_parents: () => ({
        repository_id: 42,
        parents: {
          protocol: BOARD_PARENTS_PROTOCOL,
          kind: BOARD_PARENTS_KIND,
          observed_at: observedAt,
          repository: 'o/r',
          parents: [{ number: 3799, title: 'Batch parent', url: 'https://github.com/o/r/issues/3799', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } }],
        },
        open_issues: [
          { number: 3801, title: 'Child #3801', url: 'https://github.com/o/r/issues/3801', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
          { number: 3850, title: 'Standalone #3850', url: 'https://github.com/o/r/issues/3850', created_at: observedAt, updated_at: observedAt, sub_issues: { total: 0, completed: 0 } },
        ],
      }),
      read_parent_board: ({ parent }) => ({ parent: parentBoards[parent]! }),
      read_issue_comments: () => page([]),
      read_seats: () => ({
        seats: {
          ...DEFAULT_SEATS_CONFIG,
          routing: { ...DEFAULT_SEATS_CONFIG.routing, simple_fast: ['worker', 'worker-opus'] },
        },
        overrides: {},
      }),
      read_quota: async () => exhaustedQuota,
      read_state: () => null,
      scan_standalone_intake: () => ({
        candidates: [{
          number: 3850,
          labels: ['tier:low', 'route:simple_fast'],
          open_local_blockers: [],
          has_external_open_blocker: false,
        }],
        unavailable_issue_numbers: [],
      }),
    });
    expect(exhaustedQuotaContext).toEqual({
      open_issues: [3801, 3850],
      open_issue_numbers: [3801, 3850],
      parent_issue_numbers: [3799],
      parent_sub_issue_numbers: [3801],
      approved_units: [[3801]],
      standalone_intake_candidates: [{ number: 3850, open_local_blockers: [], has_external_open_blocker: false }],
      dispatchable_issues: [],
      capacity_observed: true,
      busy: 0,
      target: 5,
    });
    const exhaustedQuotaPorts = fakePorts();
    exhaustedQuotaPorts.ports = { ...exhaustedQuotaPorts.ports, advisor_plan_context: () => exhaustedQuotaContext };
    const exhaustedPost = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#3850 — structurally ready despite exhausted quota'] },
    };
    expect(runBoardPost({ target: 3799, kind: 'advisor-plan', fields: exhaustedPost, dry_run: true }, exhaustedQuotaPorts.ports, {}).unavailable_scopes).toBeUndefined();

    // runBoardPost & CLI --json carry unavailable_scopes into both comment text (Unavailable scopes:) and receipt JSON while skipping free>0 checks on capacity_observed=false.
    const degradedFake = fakePorts();
    degradedFake.ports = {
      ...degradedFake.ports,
      advisor_plan_context: () => terminalsFailedContext,
    };
    const degradedPlan = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['none'], blocked: [] },
    };
    const degradedRes = runBoardPost({ target: 3799, kind: 'advisor-plan', fields: degradedPlan, dry_run: false }, degradedFake.ports, {});
    expect(degradedRes.unavailable_scopes).toEqual(['terminals']);
    expect(degradedRes.body).toContain('Unavailable scopes: terminals');
    expect(parseAdvisorPlanComment({ url: DECISION, created_at: observedAt, author_association: 'OWNER', body: degradedRes.body })?.unavailable_scopes).toEqual(['terminals']);
    const degradedCli = await run(['board', 'post', 'advisor-plan', '--target', '3799', '--fields-file', fieldsFile(degradedPlan), '--json'], degradedFake.ports);
    expect(degradedCli.exitCode, degradedCli.stderr).toBe(0);
    expect(JSON.parse(degradedCli.stdout)).toEqual({
      ok: true,
      kind: 'advisor-plan',
      url: expect.any(String),
      unavailable_scopes: ['terminals'],
    });

    // Enforce approved_units, parent_issue_numbers, and standalone_intake_candidates (allowing intra-bundle blockers, refusing external blockers).
    const strictFake = fakePorts();
    strictFake.ports = {
      ...strictFake.ports,
      advisor_plan_context: () => ({
        open_issues: [100, 101, 102, 200, 201, 21, 22, 23],
        open_issue_numbers: [3799, 100, 101, 102, 200, 201, 21, 22, 23],
        parent_issue_numbers: [3799],
        parent_sub_issue_numbers: [100, 101, 102, 103],
        approved_units: [[100, 101], [102]],
        standalone_intake_candidates: [
          { number: 200, open_local_blockers: [], has_external_open_blocker: false },
          { number: 21, open_local_blockers: [], has_external_open_blocker: false },
          { number: 22, open_local_blockers: [21], has_external_open_blocker: false },
          { number: 23, open_local_blockers: [], has_external_open_blocker: true },
        ],
        dispatchable_issues: [100, 101, 200, 21],
        capacity_observed: true,
        busy: 1,
        target: 5,
      }),
    };
    for (const invalidReady of [
      ['#3799 — open parent directly'],
      ['#100 — splits declared [100, 101] bundle'],
      ['[[#100, #102]] — mixes approved units'],
      ['[[#100, #200]] — crosses parent and standalone'],
      ['#201 — structurally ineligible standalone'],
      ['#22 — singleton blocked by #21'],
      ['[[#21, #23]] — external blocker #99 rejects bundle'],
    ]) {
      const badPost = { ...ADVISOR_PLAN_FIELDS, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: invalidReady } };
      expect(() => runBoardPost({ target: 3799, kind: 'advisor-plan', fields: badPost, dry_run: false }, strictFake.ports, {})).toThrow(BoardPostFieldsError);
    }
    const validApproved = {
      ...ADVISOR_PLAN_FIELDS,
      block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['#102 — approved unit capped out of dispatchable_issues', '[[#100, #101]] — full bundle', '#200 — ready standalone', '[[#21, #22]] — standalone bundle with internal dep'] },
    };
    const validStrictRes = runBoardPost({ target: 3799, kind: 'advisor-plan', fields: validApproved, dry_run: true }, strictFake.ports, {});
    expect(validStrictRes.unavailable_scopes).toBeUndefined();
    expect(validStrictRes.body).not.toContain('Unavailable scopes:');

    // Triage manifest overlay in buildAdvisorPlanPostContext: regroup [[101, 102]], mix child+standalone [[101, 103]], preserve other parent #200, reject stale singletons & duplicates, and fail closed on bad manifests.
    const triageDir = realpathSync(mkdtempSync(join(tmpdir(), 'rh-post-manifest-')));
    try {
      const validManifestPath = join(triageDir, 'o-r-100.json');
      const otherManifestPath = join(triageDir, 'o-r-100-second.json');
      const validManifest = {
        schemaVersion: TRIAGE_MANIFEST_SCHEMA_VERSION,
        repository: 'o/r',
        parent: 100,
        coordinator: COORDINATOR,
        baseline: 'main@abc1234',
        issues: [
          { number: 101, module: 'board', tier: 'medium', route: 'important_deep', target_files: ['src/core/a.ts'] },
          { number: 102, module: 'board', tier: 'medium', route: 'important_deep', target_files: ['src/core/b.ts'] },
          { number: 103, module: 'board', tier: 'medium', route: 'important_deep', attach_to_parent: true, target_files: ['src/core/c.ts'] },
        ],
        duplicates: [{ number: 104, canonical: 103, reason: 'duplicate of 103' }],
        merge_order: [[101, 103], 102],
      };
      writeFileSync(validManifestPath, JSON.stringify(validManifest));
      writeFileSync(otherManifestPath, JSON.stringify({ ...validManifest, merge_order: [[101, 102], 103] }));

      const twoParentBoards: Record<number, BoardParentReadV1> = {
        100: {
          repository: { database_id: 42, name_with_owner: 'o/r', default_branch: 'main' },
          parent: {
            number: 100,
            title: 'Parent 100',
            url: 'https://github.com/o/r/issues/100',
            state: 'open',
            labels: [],
            milestone: null,
            comments: page([{
              url: 'https://github.com/o/r/issues/100#issuecomment-10',
              body: renderPostBody(decodePostFields('plan', {
                coordinator: COORDINATOR,
                baseline: 'main@abc1234',
                block: { protocol: 3, kind: 'repo-harness.plan', merge_order: [101, 102], holds: [], seat_limits: { worker: 3 } },
              })),
            }]),
          },
          sub_issues: [101, 102].map(num => ({
            number: num,
            title: `Child #${num}`,
            url: `https://github.com/o/r/issues/${num}`,
            state: 'open' as const,
            labels: ['tier:medium', 'route:important_deep'],
            milestone: null,
            comments: page([]),
            blocked_by: [],
            pull_request_candidates: [],
          })),
          repair_candidates: [],
        },
        200: {
          repository: { database_id: 42, name_with_owner: 'o/r', default_branch: 'main' },
          parent: {
            number: 200,
            title: 'Parent 200',
            url: 'https://github.com/o/r/issues/200',
            state: 'open',
            labels: [],
            milestone: null,
            comments: page([{
              url: 'https://github.com/o/r/issues/200#issuecomment-10',
              body: renderPostBody(decodePostFields('plan', {
                coordinator: COORDINATOR,
                baseline: 'main@abc1234',
                block: { protocol: 3, kind: 'repo-harness.plan', merge_order: [201], holds: [], seat_limits: { worker: 3 } },
              })),
            }]),
          },
          sub_issues: [{
            number: 201,
            title: 'Child #201',
            url: 'https://github.com/o/r/issues/201',
            state: 'open',
            labels: ['tier:medium', 'route:important_deep'],
            milestone: null,
            comments: page([]),
            blocked_by: [],
            pull_request_candidates: [],
          }],
          repair_candidates: [],
        },
      };

      const makeManifestContext = async (
        fields: Readonly<Record<string, unknown>>,
        readManifest?: (manifestPath: string) => unknown,
        overrides?: {
          readonly extra_open_issues?: readonly number[];
          readonly candidates?: readonly {
            readonly number: number;
            readonly labels: readonly string[];
            readonly open_local_blockers: readonly number[];
            readonly has_external_open_blocker: boolean;
          }[];
        },
      ) =>
        buildAdvisorPlanPostContext({
          repo_root: '/tmp/unused',
          target: 100,
          host: observedEmptyHost,
          advisor_plan_fields: decodePostFields('advisor-plan', fields).fields as Extract<ReturnType<typeof decodePostFields>, { readonly kind: 'advisor-plan' }>['fields'],
          ...(readManifest === undefined ? {} : { read_triage_manifest: readManifest }),
          read_parents: () => ({
            repository_id: 42,
            parents: {
              protocol: BOARD_PARENTS_PROTOCOL,
              kind: BOARD_PARENTS_KIND,
              observed_at: observedAt,
              repository: 'o/r',
              parents: [
                { number: 100, title: 'Parent 100', url: 'https://github.com/o/r/issues/100', updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
                { number: 200, title: 'Parent 200', url: 'https://github.com/o/r/issues/200', updated_at: observedAt, sub_issues: { total: 1, completed: 0 } },
              ],
            },
            open_issues: [100, 101, 102, 103, 104, 200, 201, ...(overrides?.extra_open_issues ?? [])].map(num => ({
              number: num,
              title: `Issue #${num}`,
              url: `https://github.com/o/r/issues/${num}`,
              created_at: observedAt,
              updated_at: observedAt,
              sub_issues: { total: num === 100 ? 2 : num === 200 ? 1 : 0, completed: 0 },
            })),
          }),
          read_parent_board: ({ parent }) => ({ parent: twoParentBoards[parent]! }),
          read_issue_comments: () => page([]),
          read_seats: () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} }),
          read_quota: async () => quota,
          read_state: () => null,
          scan_standalone_intake: () => ({
            candidates: overrides?.candidates ?? [103, 104].map(num => ({
              number: num,
              labels: ['tier:medium', 'route:important_deep'],
              open_local_blockers: [],
              has_external_open_blocker: false,
            })),
            unavailable_issue_numbers: [],
          }),
        });

      const manifestFields = {
        ...ADVISOR_PLAN_FIELDS,
        summary: `Bundle #101+#103 per ${validManifestPath}`,
        bundle_audit: `Verified split in ${validManifestPath} (placeholder /tmp/rh-triage/<repo>-<parent>.json ignored)`,
      };
      const manifestContext = await makeManifestContext(manifestFields);
      expect(manifestContext.approved_units).toEqual([[101, 103], [102], [201]]);
      expect(manifestContext.parent_sub_issue_numbers).toEqual([101, 102, 201]);
      expect(manifestContext.proposed_parent_sub_issue_numbers).toEqual([103, 104]);

      const manifestPorts = fakePorts();
      manifestPorts.ports = { ...manifestPorts.ports, advisor_plan_context: () => manifestContext };
      // Mixed child+standalone [[#101, #103]], regrouped child #102, and untouched #201 on parent #200 all pass.
      const mixedValidRes = runBoardPost({
        target: 100,
        kind: 'advisor-plan',
        fields: {
          ...manifestFields,
          block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['[[#101, #103]] — mixed child+standalone', '#102 — child singleton', '#201 — unchanged parent #200'] },
        },
        dry_run: true,
      }, manifestPorts.ports, {});
      expect(mixedValidRes.unavailable_scopes).toBeUndefined();

      // Regrouping [[#101, #102]] + newly added child #103 also validates via read_triage_manifest.
      const regroupFields = {
        ...ADVISOR_PLAN_FIELDS,
        summary: `Regroup [[#101, #102]] + new #103 via ${otherManifestPath}`,
        bundle_audit: otherManifestPath,
      };
      const regroupCtx = await makeManifestContext(regroupFields);
      const regroupPorts = fakePorts();
      regroupPorts.ports = { ...regroupPorts.ports, advisor_plan_context: () => regroupCtx };
      expect(() => runBoardPost({
        target: 100,
        kind: 'advisor-plan',
        fields: {
          ...regroupFields,
          block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['[[#101, #102]] — regrouped children', '#103 — newly added child'] },
        },
        dry_run: true,
      }, regroupPorts.ports, {})).not.toThrow();

      // Rejects stale pre-regrouping singleton #101 and duplicate #104 closed by manifest.duplicates.
      for (const staleReady of [
        ['#101 — stale pre-regrouping singleton'],
        ['#104 — closed duplicate in manifest.duplicates'],
      ]) {
        expect(() => runBoardPost({
          target: 100,
          kind: 'advisor-plan',
          fields: { ...manifestFields, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: staleReady } },
          dry_run: true,
        }, manifestPorts.ports, {})).toThrow(BoardPostFieldsError);
      }

      // #3850 R1 P2: manifest proposals (#202) cannot bypass standalone readiness, whether proposed as a singleton or bundled with child #101.
      for (const { ready, mergeOrder } of [
        { ready: ['#202 — ineligible manifest singleton'], mergeOrder: [[101, 103], 102, 202] as const },
        { ready: ['[[#101, #202]] — child + ineligible manifest standalone'], mergeOrder: [[101, 202], 102, 103] as const },
      ]) {
        const ineligibleCtx = await makeManifestContext(
          manifestFields,
          () => ({
            ...validManifest,
            issues: [
              ...validManifest.issues,
              { number: 202, module: 'board', tier: 'medium', route: 'important_deep', attach_to_parent: true, target_files: ['src/core/d.ts'] },
            ],
            merge_order: mergeOrder,
          }),
          { extra_open_issues: [202] },
        );
        expect(ineligibleCtx.parent_sub_issue_numbers).toEqual([101, 102, 201]);
        expect(ineligibleCtx.proposed_parent_sub_issue_numbers).toEqual([103, 104, 202]);
        const ineligiblePorts = fakePorts();
        ineligiblePorts.ports = { ...ineligiblePorts.ports, advisor_plan_context: () => ineligibleCtx };
        expect(() => runBoardPost({
          target: 100,
          kind: 'advisor-plan',
          fields: { ...manifestFields, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ready } },
          dry_run: true,
        }, ineligiblePorts.ports, {})).toThrow(/not structurally eligible/);
      }
      // Intra-bundle blocker [101] on #103 still passes when bundled as [[#101, #103]].
      const intraBlockedCtx = await makeManifestContext(
        manifestFields,
        undefined,
        {
          candidates: [
            { number: 103, labels: ['tier:medium', 'route:important_deep'], open_local_blockers: [101], has_external_open_blocker: false },
            { number: 104, labels: ['tier:medium', 'route:important_deep'], open_local_blockers: [], has_external_open_blocker: false },
          ],
        },
      );
      const intraBlockedPorts = fakePorts();
      intraBlockedPorts.ports = { ...intraBlockedPorts.ports, advisor_plan_context: () => intraBlockedCtx };
      expect(() => runBoardPost({
        target: 100,
        kind: 'advisor-plan',
        fields: { ...manifestFields, block: { ...ADVISOR_PLAN_BLOCK, ready_to_dispatch: ['[[#101, #103]] — intra-bundle blocker satisfied'] } },
        dry_run: true,
      }, intraBlockedPorts.ports, {})).not.toThrow();

      // Fails closed with BoardPostFieldsError on unreadable, invalid JSON/schema, wrong repo, or duplicate-parent manifests.
      await expect(makeManifestContext({
        ...ADVISOR_PLAN_FIELDS,
        summary: `Missing ${join(triageDir, 'missing.json')}`,
        bundle_audit: 'none',
      })).rejects.toThrow(BoardPostFieldsError);
      await expect(makeManifestContext(manifestFields, () => ({ schemaVersion: 'bad' }))).rejects.toThrow(BoardPostFieldsError);
      await expect(makeManifestContext(manifestFields, () => ({ ...validManifest, repository: 'other/repo' }))).rejects.toThrow(BoardPostFieldsError);
      await expect(makeManifestContext({
        ...ADVISOR_PLAN_FIELDS,
        summary: `First ${validManifestPath}`,
        bundle_audit: `Second ${otherManifestPath}`,
      })).rejects.toThrow(BoardPostFieldsError);
    } finally {
      rmSync(triageDir, { recursive: true, force: true });
    }
  });
});
