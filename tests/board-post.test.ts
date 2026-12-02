import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import {
  BoardPostFieldsError, BoardPostSupersedesError, checkPlanSupersedes, checkPostBody, decodePostFields, renderPostBody, BOARD_POST_KINDS,
} from '../src/core/board/post';
import { decodePlanBlock, PLAN_COMMENT_HEADER } from '../src/core/board/plan-block';
import { isAutopilotParkReleased, MERGE_HOLD_HEADER, MERGE_HOLD_RELEASED_HEADER, parseMergeHoldRelease, readMergeHold } from '../src/core/board/merge';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  ADVISOR_PLAN_HEADER,
  BOUNDARY_QUESTION_HEADER,
  DECISION_HEADER,
  openQuestions,
  parseAcceptanceDisposition,
  parseAdvisorPlanComment,
  parseDecisionComment,
  type BoardCommentPageV1,
} from '../src/core/board/source';
import * as collectModule from '../src/effects/board/collect';
import { BoardCollectError } from '../src/effects/board/collect';
import type { BoardV1 } from '../src/core/board/board';
import { runBoardPost, type BoardPostPorts } from '../src/effects/board/post';
import { TRIAGE_MANIFEST_SCHEMA_VERSION } from '../src/core/board/triage-apply';
import type { TriageApplyPorts } from '../src/effects/board/triage-apply';
import { assertBoardPostSeat, assertBoardWriteSeat, BoardWriteSeatError, buildBoardCommand } from '../src/cli/commands/board';
import { advisorTimerHostPorts, attentionHostPorts, boardHostPorts } from '../src/effects/terminal/herdr-core';

const SHA = 'a'.repeat(40);
const COORDINATOR = 'https://github.com/o/r/issues/100#issuecomment-1';
const PLAN_URL = 'https://github.com/o/r/issues/100#issuecomment-2';
const RECORD = 'https://github.com/o/r/pull/9#issuecomment-3';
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
  test('the seven kinds are the ones the board parses', () => {
    expect([...BOARD_POST_KINDS]).toEqual(['plan', 'hold', 'release', 'disposition', 'question', 'decision', 'advisor-plan']);
  });

  test('plan: the block decodes to the same merge order, holds and seat limit', () => {
    const body = planBody();
    expect(body.split('\n')[0]).toBe(PLAN_COMMENT_HEADER);
    expect(body).toContain(`Coordinator: ${COORDINATOR}`);
    expect(body).toContain('Baseline: main@abc1234');
    expect(body).not.toContain('Supersedes:');
    expect(decodePlanBlock(body)).toEqual(BLOCK);
  });

  test('plan: supersedes is one field line above the block', () => {
    const body = renderPostBody(decodePostFields('plan', { ...PLAN_FIELDS, supersedes: PLAN_URL }));
    expect(body.split('\n').slice(0, 4)).toEqual([PLAN_COMMENT_HEADER, `Coordinator: ${COORDINATOR}`, 'Baseline: main@abc1234', `Supersedes: ${PLAN_URL}`]);
    expect(decodePlanBlock(body)).toEqual(BLOCK);
  });

  test('hold and release: the merge hold reader sees the hold, the Issues: scope and the release', () => {
    const hold = renderPostBody(decodePostFields('hold', HOLD_FIELDS));
    expect(hold).toBe(`${MERGE_HOLD_HEADER}\nIssues: #2864 #2865\nReason: owner said stop`);
    expect(readMergeHold(page([{ url: PLAN_URL, body: hold }]), true)).toEqual({ status: 'held', holds: [{ comment_url: PLAN_URL, issues: [2864, 2865] }] });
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

  test('disposition: the parser returns the record, subject and findings of the fields', () => {
    const body = renderPostBody(decodePostFields('disposition', DISPOSITION_FIELDS));
    expect(body.split('\n')[0]).toBe(ACCEPTANCE_DISPOSITION_HEADER);
    expect(parseAcceptanceDisposition({ url: DECISION, created_at: '2026-11-16T10:00:00Z', author_association: 'OWNER', body }))
      .toEqual({ record: '3', subject_sha: SHA, findings: ['r1-01', 'r1-02'] });
  });

  test('question: the open question reader finds it, so the board counts it as unanswered', () => {
    const body = renderPostBody(decodePostFields('question', QUESTION_FIELDS));
    expect(body.split('\n')[0]).toBe(BOUNDARY_QUESTION_HEADER);
    expect(openQuestions(page([{ url: PLAN_URL, body }]))).toEqual({ status: 'observed', questions: [{ url: PLAN_URL, created_at: '2026-11-16T10:00:00Z' }] });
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
      ['release', { reason: 'go' }],
      ['disposition', DISPOSITION_FIELDS],
      ['question', QUESTION_FIELDS],
      ['decision', { ...DECISION_FIELDS, re: 'parent' }],
      ['advisor-plan', ADVISOR_PLAN_FIELDS],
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
    expect(refusal('release', { reason: 'go', category: 'deployment_request', subject: 'none' })).toBe('board_post_fields_invalid: subject: not a 40-hex subject sha');
    expect(refusal('release', { reason: 'go', category: 'deployment_request', subject: 'abc1234' })).toBe('board_post_fields_invalid: subject: not a 40-hex subject sha');
    expect(refusal('hold', { reason: 7 })).toBe('board_post_fields_invalid: reason: not a string');
    expect(refusal('hold', { reason: 'two\nlines' })).toBe('board_post_fields_invalid: reason: holds a line break; each field is one line');
    expect(refusal('hold', { reason: 'stop', issues: [0] })).toBe('board_post_fields_invalid: issues: not a list of issue numbers');
    expect(refusal('disposition', { ...DISPOSITION_FIELDS, subject: 'abc' })).toBe('board_post_fields_invalid: subject: not a 40-hex subject sha');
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
    expect(refusal('nope', {})).toBe('board_post_fields_invalid: kind: not one of plan, hold, release, disposition, question, decision, advisor-plan');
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
    expect(fake.writes).toEqual([]);
  });

  test('park flags write one typed hold for the target', async () => {
    const fake = fakePorts();
    const result = await run(['board', 'post', 'hold', '--target', '100', '--park', 'owner_question', '--reason', 'Approve the next step?'], fake.ports);
    expect(result.exitCode).toBe(0);
    const read = readMergeHold(page([{ url: 'https://github.com/o/r/issues/100#issuecomment-99', body: fake.writes[0]! }]), false);
    expect(read).toMatchObject({ status: 'held', holds: [{ issues: null, park: { category: 'owner_question', reason: 'Approve the next step?' } }] });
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
      ['board', '--parent', '3799', 'dispatch', '--space', 'sp1', '--dry-run'],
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

    const postedHold = await runWithTriage(['board', 'post', 'hold', '--target', '3799', '--park', 'deployment_request', '--reason', 'needs owner approval', '--json'], 'advisor', allowedFake.ports, advisorWithGh);
    expect(postedHold.exitCode, postedHold.stderr).toBe(0);
    expect(JSON.parse(postedHold.stdout)).toMatchObject({ ok: true, kind: 'hold' });
    expect(allowedFake.writes).toHaveLength(3);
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
    const collectSpy = spyOn(collectModule, 'collectBoard').mockImplementation(() => currentBoard);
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
});
