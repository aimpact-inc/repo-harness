import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_ATTENTION_KIND, BOARD_ATTENTION_PROTOCOL, type BoardAttentionV1 } from '../../src/core/board/attention';
import { attentionFindingKey } from '../../src/core/board/attention-inbox/attention-delivery';
import { BOARD_REAP_KIND } from '../../src/core/board/attention-inbox/reap';
import type { BoardItemV1, BoardPullRequestV1, BoardTerminalV1, BoardV1 } from '../../src/core/board/board-contract';
import type { BoardMergeResultV1 } from '../../src/effects/board/acceptance-gate/merge';
import type { BoardCloseoutV1 } from '../../src/effects/board/closeout';
import { attentionEngineStatePath, AttentionEngineStateError } from '../../src/effects/board/attention-inbox/attention-engine-state';
import {
  createSupervisorAttentionEngine,
  ENGINE_MERGE_REFUSAL_RETRY_MS,
  type AttentionEnginePortsV1,
} from '../../src/effects/board/attention-inbox/attention-engine';

const REPOSITORY_ID = '1186405141';
const HEAD = 'a'.repeat(40);
const T0 = Date.parse('2026-12-20T00:00:00Z');
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function newHome(): NodeJS.ProcessEnv {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-engine-state-')));
  homes.push(home);
  return { REPO_HARNESS_HOME: home };
}

function pullRequest(number: number, edit: Partial<BoardPullRequestV1> = {}): BoardPullRequestV1 {
  return {
    number, url: `https://github.com/o/r/pull/${number}`, state: 'open', is_draft: false,
    base_ref: 'main', base_sha: 'b'.repeat(40), head_ref: `feat/${number}`, head_sha: HEAD,
    head_committed_at: '2026-12-19T00:00:00Z', merged_at: null, closes: [number + 1000], refs: [], files: [], cleared_hazard_paths: [],
    required_check: { status: 'success', completed_at: '2026-12-19T01:00:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] },
    acceptance: { status: 'accepted', via: 'record', accepted_at: '2026-12-19T02:00:00Z', evidence_url: `https://github.com/o/r/pull/${number}#issuecomment-1` },
    review_fail: null,
    review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } },
    open_questions: { status: 'observed', questions: [] },
    merge_readiness: { ready: true, blockers: [] } as unknown as BoardPullRequestV1['merge_readiness'],
    merge_readiness_observed_at: '2026-12-19T02:00:00Z',
    tier: 'medium', dual_review: false, second_review: 'not_required', gatekeeper_review: 'pass',
    writer_models: [], writer_family: null, merge_hold: { status: 'none' }, autopilot_merge: { required_park: null },
    ...edit,
  };
}

function board(parent: number, pulls: readonly BoardPullRequestV1[], terminals: readonly BoardTerminalV1[] = []): BoardV1 {
  const items = pulls.map((pr): BoardItemV1 => ({
    number: pr.number + 1000, title: 'item', url: `https://github.com/o/r/issues/${pr.number + 1000}`, state: 'open', labels: [],
    tier: 'medium', milestone: null, blocked_by: [], claim: { status: 'none' }, claim_status: null, writer_completion: null,
    open_questions: { status: 'observed', questions: [] }, pull_requests: [pr.number], merge_hold: { status: 'none' },
  } as unknown as BoardItemV1));
  return {
    protocol: 1, kind: 'repo-harness.board', observed_at: new Date(T0).toISOString(), repository: 'o/r', default_branch: 'main', acceptance_merge: 'on',
    parent: { number: parent, title: 'parent', url: `https://github.com/o/r/issues/${parent}`, state: 'open', labels: [], milestone: null },
    plan: { status: 'absent', truncated: false }, merge_hold: { status: 'none' }, items, pull_requests: pulls,
    execution: { status: 'observed', terminals }, autopilot: { low_tier_skip: true },
  } as unknown as BoardV1;
}

const a11 = (pr: number): BoardAttentionV1['findings'][number] => ({
  rule: 'A11', priority: 'P2', route: 'orchestrator', issues: [], pull_requests: [pr], terminals: [], comments: [], message: 'eligible',
});
const attention = (findings: BoardAttentionV1['findings'] = []): BoardAttentionV1 => ({
  protocol: BOARD_ATTENTION_PROTOCOL, kind: BOARD_ATTENTION_KIND, parent: 1, observed_at: new Date(T0).toISOString(), findings, unevaluated: [],
});

const merged = (pr: number): BoardMergeResultV1 => ({
  repository: 'o/r', decisions: [{ pr, eligible: true }], target: pr, exit_code: 0,
  merge: {
    protocol: 1, kind: 'repo-harness-publication-merge', repository: 'o/r', provider_repository_id: REPOSITORY_ID, pr, head_sha: HEAD,
    base_ref: 'main', base_sha: 'b'.repeat(40), merge_commit_sha: 'c'.repeat(40), parent_sha: 'b'.repeat(40), policy_ref: 'b'.repeat(40), revert: 'git revert c',
  },
});
const failed = (pr: number, exitCode: 4 | 5): BoardMergeResultV1 => ({
  repository: 'o/r', decisions: [{ pr, eligible: true }], target: pr, exit_code: exitCode,
  merge: { ok: false, exit_code: exitCode, error: exitCode === 5 ? 'merge_outcome_unknown' : 'merge_readiness_blocked', message: 'detail' },
});
const closeout = (pr: number, outcome: 'removed' | 'kept'): BoardCloseoutV1 => ({
  kind: 'repo-harness.board-closeout', pr, merge_commit: 'c'.repeat(40), panes: [], stale_terminals: [],
  worktree: { path: `/tmp/wt-${pr}`, outcome, reason: outcome === 'kept' ? 'dirty' : null, checkout_present: outcome === 'kept', branch_present: false },
  hook_summary: null,
});

/** One call log for every engine that a test creates; a new engine on the same scope is a restarted Supervisor. */
function harness(mergePr: (pr: number) => BoardMergeResultV1, edit: Partial<AttentionEnginePortsV1> = {}) {
  const calls = { merges: [] as number[], posts: [] as string[], unknown: [] as number[], relays: [] as string[], closeouts: [] as number[] };
  const ports: AttentionEnginePortsV1 = {
    isAutopilotActive: () => true,
    sendToWorker: (_terminal, text) => { calls.relays.push(text); return { status: 'sent' }; },
    mergePr: (_board, pr) => { calls.merges.push(pr); return mergePr(pr); },
    postIntegrationStatus: (pr, repository, body) => { calls.posts.push(body); return `https://github.com/${repository}/pull/${pr}#issuecomment-9`; },
    closeoutPr: async (pr) => { calls.closeouts.push(pr); return closeout(pr, 'removed'); },
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: REPOSITORY_ID, apply: true, observed_at: new Date(T0).toISOString(), seats: [], close_failures: [] }),
    notifyUnknownMerge: async ({ pr }) => { calls.unknown.push(pr); },
    ...edit,
  };
  return { calls, start: (env: NodeJS.ProcessEnv, parent: number, repositoryId = REPOSITORY_ID) => createSupervisorAttentionEngine(ports, { env, repositoryId, parent }) };
}

test('an ambiguous merge is never requested again after a restart, whatever another parent or repository reads', async () => {
  const env = newHome();
  const { calls, start } = harness(pr => failed(pr, 5));
  await start(env, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0));
  expect(calls).toMatchObject({ merges: [7], unknown: [7] });

  // Parent 2 does not show #7, and another repository has its own #7.
  await start(env, 2)(board(2, [pullRequest(8)]), attention(), new Date(T0));
  await start(env, 1, '42')(board(1, [pullRequest(7)]), attention(), new Date(T0));
  expect(calls.merges).toEqual([7, 8, 7]);

  // A read that omits #7 proves nothing about its merge.
  await start(env, 1)(board(1, []), attention(), new Date(T0));
  for (const [parent, pr, repositoryId] of [[1, 7, REPOSITORY_ID], [2, 8, REPOSITORY_ID], [1, 7, '42']] as const) {
    const finding = a11(pr);
    const tick = await start(env, parent, repositoryId)(board(parent, [pullRequest(pr)]), attention([finding]), new Date(T0 + 10 * ENGINE_MERGE_REFUSAL_RETRY_MS));
    expect([...tick.suppressed_finding_keys]).toEqual([attentionFindingKey(finding)]);
  }
  expect(calls.merges).toEqual([7, 8, 7]);
  expect(calls.unknown).toEqual([7, 8, 7]);

  // A new head is a new merge.
  await start(env, 1)(board(1, [pullRequest(7, { head_sha: 'd'.repeat(40) })]), attention(), new Date(T0));
  expect(calls.merges).toEqual([7, 8, 7, 7]);
});

test('a merge that the process did not finish is reported once as unknown, or closed out when the board shows it merged', async () => {
  const crash = harness(() => { throw new Error('process lost'); });
  const { calls, start } = harness(merged);

  const open = newHome();
  await expect(crash.start(open, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0))).rejects.toThrow('process lost');
  const recovered = await start(open, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0));
  expect(recovered.notices.map(notice => notice.priority)).toEqual(['P0']);
  await start(open, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0));
  expect(calls).toMatchObject({ merges: [], unknown: [7], closeouts: [] });
  expect(calls.posts).toHaveLength(1);

  const landed = newHome();
  await expect(crash.start(landed, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0))).rejects.toThrow('process lost');
  await start(landed, 1)(board(1, [pullRequest(7, { state: 'merged' })]), attention(), new Date(T0));
  expect(calls).toMatchObject({ merges: [], unknown: [7], closeouts: [7] });
});

test('a refused merge keeps its retry deadline and reported reason across a restart', async () => {
  const env = newHome();
  const { calls, start } = harness(pr => failed(pr, 4));
  const read = board(1, [pullRequest(7)]);
  await start(env, 1)(read, attention(), new Date(T0));
  const waiting = await start(env, 1)(read, attention(), new Date(T0 + 60_000));
  expect(waiting.next_wake_at_ms).toBe(T0 + ENGINE_MERGE_REFUSAL_RETRY_MS);
  expect(calls.merges).toEqual([7]);
  await start(env, 1)(read, attention(), new Date(T0 + ENGINE_MERGE_REFUSAL_RETRY_MS));
  expect(calls.merges).toEqual([7, 7]);
  expect(calls.posts).toHaveLength(1);
});

test('an incomplete closeout continues after a restart, and a sent relay is not sent again', async () => {
  const env = newHome();
  const outcomes: ('kept' | 'removed')[] = ['kept', 'removed'];
  const closed: number[] = [];
  const { calls, start } = harness(merged, { closeoutPr: async (pr) => { closed.push(pr); return closeout(pr, outcomes.shift()!); } });
  const red = pullRequest(9, {
    acceptance: { status: 'not_accepted' },
    required_check: { status: 'failure', completed_at: '2026-12-19T01:00:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] },
  });
  const worker: BoardTerminalV1 = {
    address: 't5', name: null, agent: 'codex', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 1, where: null, branch: 'feat/9', seat_status: 'observed', seat: 'worker', issue: null, pr: 9,
  };
  await start(env, 1)(board(1, [pullRequest(7), red], [worker]), attention(), new Date(T0));
  const after = board(1, [pullRequest(7, { state: 'merged' }), red], [worker]);
  await start(env, 1)(after, attention(), new Date(T0));
  await start(env, 1)(after, attention(), new Date(T0));
  expect(calls.merges).toEqual([7]);
  expect(closed).toEqual([7, 7]);
  expect(calls.relays).toHaveLength(1);
});

test('an invalid state file stops the engine before any act', async () => {
  const env = newHome();
  const { calls, start } = harness(pr => failed(pr, 5));
  await start(env, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0));
  writeFileSync(attentionEngineStatePath({ env, repositoryId: REPOSITORY_ID, parent: 1 }), '{"protocol":1}');
  await expect(start(env, 1)(board(1, [pullRequest(7)]), attention(), new Date(T0))).rejects.toBeInstanceOf(AttentionEngineStateError);
  expect(calls.merges).toEqual([7]);
});
