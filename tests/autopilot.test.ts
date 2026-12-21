import { afterEach, expect, spyOn, test } from 'bun:test';
import { readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { buildAutopilotCommand, type AutopilotCommandPorts } from '../src/cli/commands/autopilot';
import {
  AUTOPILOT_LOCAL_AUTHORITY,
  AUTOPILOT_MERGE_POLICY,
  AUTOPILOT_PROTOCOL,
  AUTOPILOT_STATUS_KIND,
  AutopilotError,
  decodeAutopilotState,
  defaultAutopilotState,
  isAutopilotEnabled,
} from '../src/core/board/autopilot';
import { formatCapacityReadyNotice } from '../src/core/board/seats-dispatch/capacity-notice';
import {
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  isStandaloneIssueReadyAfterIntake,
} from '../src/core/board/seats-dispatch/standalone-intake';
import { CREDENTIALS_LABEL } from '../src/core/board/seats-dispatch/dispatch';
import { seatAccountQuotas } from '../src/core/board/seats-dispatch/seat-routing';
import { evaluateBoardAttention } from '../src/core/board/attention';
import type { AttentionHostPortsV1, AttentionSentV1 } from '../src/core/board/attention-inbox/attention-delivery';
import { BOARD_PROTOCOL, type BoardPullRequestV1, type BoardSeatTerminalReadV1, type BoardTerminalV1, type BoardV1 } from '../src/core/board/board-contract';
import { BoardSourceError, decodeOpenIssuesRead } from '../src/core/board/source';
import { DEFAULT_SEATS_CONFIG } from '../src/core/board/seats-settings';
import {
  buildQuotaReport,
  decodeClaudeQuotaCapture,
  decodeCodexRateLimitsResult,
  type QuotaReport,
} from '../src/core/board/seats-dispatch/quota';
import { attentionLogPath, runAttentionWindow } from '../src/effects/board/attention-inbox/attention-watch';
import { scanReadyStandaloneIssues } from '../src/effects/board/seats-dispatch/standalone-intake';
import { createCapacityReadyNotices, readReadyWork, type ReadyWorkV1 } from '../src/effects/board/seats-dispatch/capacity-ready';
import {
  type HcEventStream,
  type HcStreamItem,
} from '../src/effects/terminal/herdr-core';
import { type HcLabels } from '../src/effects/terminal/herdr-labels';
import { childPidsDigest } from '../src/effects/board/board-snapshot/collect-seat-observations';
import { seatScreenHash } from '../src/effects/board/collect';
import { GhOutputLimitError } from '../src/effects/board/collect-gh';
import type { OwnerDigestNotify } from '../src/effects/board/attention-inbox/owner-inbox';
import { readParkedItems } from '../src/effects/board/attention-inbox/post';
import { renderMergeHoldComment, renderMergeHoldReleaseComment } from '../src/core/board/merge-hold';
import {
  autopilotStatePath,
  migrateAutopilotState,
  readAutopilotState,
  recordBoardDispatch,
  startAutopilot,
  stopAutopilot,
} from '../src/effects/board/seats-dispatch/autopilot-store';
import { migrateAutopilotStates } from '../src/cli/commands/global-runtime/configuration';
import { runTransactionalRuntimeRefresh } from '../src/cli/runtime-transaction';
import { registerRepoHarnessRepo } from '../src/effects/repo-registry';
import { boardGraphqlFixture } from './helpers/board-rest-fixture';
import { commitAll, initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';

const readSeats = () => ({ seats: DEFAULT_SEATS_CONFIG, overrides: {} });
const cleanupPaths: string[] = [];
afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function createTempGitRepo(prefix = 'rh-autopilot-'): string {
  const dir = tmpWorkspace(prefix);
  cleanupPaths.push(dir);
  initGitRepo(dir);
  writeFileSync(join(dir, 'README.md'), 'autopilot fixture\n');
  commitAll(dir, 'init');
  return dir;
}

function minimalBoard(now: Date, execution: BoardV1['execution'] = { status: 'observed', terminals: [] }): BoardV1 {
  return {
    protocol: BOARD_PROTOCOL,
    kind: 'repo-harness.board',
    observed_at: now.toISOString(),
    repository: 'aimpact-inc/repo-harness',
    default_branch: 'main',
    acceptance_merge: 'on',
    parent: { number: 3581, title: 'Release 0.38.0', url: 'https://github.com/aimpact-inc/repo-harness/issues/3581', state: 'open', labels: [], milestone: null },
    plan: { status: 'absent', truncated: false },
    merge_hold: { status: 'none' },
    items: [],
    pull_requests: [],
    path_owners: { status: 'observed', owners: [] },
    execution,
    seat_liveness: { status: 'observed', probes: [] },
    daily_run: { status: 'unavailable', reason: 'test_fixture' },
    tooling: {
      hc: { status: 'observed', version: '0.1.25', min_version: '0.1.22' },
      herdr_app: { status: 'not_pinned' },
    },
  };
}

function healthyQuotaReport(nowMs: number): QuotaReport {
  const observedAt = new Date(nowMs - 60_000).toISOString();
  const reset5h = Math.floor((nowMs + 4 * 3_600_000) / 1000);
  const reset7d = Math.floor((nowMs + 5 * 86_400_000) / 1000);
  const claude = decodeClaudeQuotaCapture({
    observed_at: observedAt,
    rate_limits: {
      five_hour: { used_percentage: 20, resets_at: reset5h },
      seven_day: { used_percentage: 25, resets_at: reset7d },
    },
  });
  const chatgpt = decodeCodexRateLimitsResult({
    rateLimits: {
      primary: { windowDurationMins: 300, usedPercent: 15, resetsAt: reset5h },
      secondary: { windowDurationMins: 10080, usedPercent: 20, resetsAt: reset7d },
      credits: null,
      planType: 'pro',
      rateLimitReachedType: null,
    },
  }, observedAt);
  return buildQuotaReport([claude, chatgpt], nowMs);
}

function fakeSeatTerminal(address: string, status: string | null, seat: string): BoardSeatTerminalReadV1 {
  return {
    address,
    name: `rh-${seat}`,
    agent: 'claude',
    state: 'live',
    status,
    status_kind: null,
    status_msg: null,
    status_ms: null,
    turn: 1,
    cwd: '/tmp/repo',
    where: null,
    agent_pid: 1234,
    labels: { seat, issue: undefined, pr: undefined, parent: undefined },
  };
}

function fakeAttentionHost(sent: Array<{ readonly terminal: string; readonly text: string }>, failSend = false): AttentionHostPortsV1 {
  return {
    ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal, text) => {
      if (failSend) return { status: 'failed', reason: 'hc_failed', detail: 'terminal refused send' };
      sent.push({ terminal, text });
      return { status: 'sent' };
    },
    state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'idle' }),
  };
}

async function runAutopilotCli(args: readonly string[], ports: AutopilotCommandPorts) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = new Command().name('rh');
  program.addCommand(buildAutopilotCommand(ports));
  const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await program.parseAsync([...args], { from: 'user' });
    return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    process.exitCode = prev;
    out.mockRestore();
    err.mockRestore();
  }
}

test('local autopilot store writes 0600 atomic state in git-common-dir shared across worktrees, and enforces local-only authority', () => {
  const repo = createTempGitRepo();
  const worktree = join(tmpWorkspace('rh-autopilot-wt-'), 'wt');
  cleanupPaths.push(dirname(worktree));
  expect(run('git', ['worktree', 'add', '-b', 'feat/wt', worktree, 'HEAD'], repo).status).toBe(0);

  const initial = readAutopilotState(repo);
  expect(initial.exists).toBe(false);
  expect(initial.state).toEqual(defaultAutopilotState());
  expect(isAutopilotEnabled(initial.state)).toBe(false);

  // Refuse every non-local activation source before touching disk.
  for (const source of ['github_comment', 'webhook', 'pr_body', 'issue_text', '', null, undefined]) {
    expect(() => startAutopilot({ repo_root: repo, source, now: new Date('2026-11-27T10:00:00.000Z') })).toThrow(AutopilotError);
    try {
      startAutopilot({ repo_root: repo, source, now: new Date('2026-11-27T10:00:00.000Z') });
    } catch (error) {
      expect((error as AutopilotError).code).toBe('autopilot_non_local_activation_refused');
    }
  }
  expect(readAutopilotState(repo).exists).toBe(false);

  // Start locally from primary checkout and observe identical state from linked worktree.
  const t0 = new Date('2026-11-27T10:00:00.000Z');
  const started = startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, now: t0 });
  expect(started.path).toBe(autopilotStatePath(worktree));
  expect(started.exists).toBe(true);
  expect(started.state).toEqual({
    protocol: AUTOPILOT_PROTOCOL,
    enabled: true,
    activated_at: t0.toISOString(),
    activated_by: AUTOPILOT_LOCAL_AUTHORITY,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: true,
    council_max_members_default: 1,
    target_parallel_workers: 5,
    target_parallel_ci: 5,
    stopped_at: null,
    stop_reason: null,
  });
  if (process.platform !== 'win32') {
    expect(statSync(started.path).mode & 0o777).toBe(0o600);
  }
  expect(readAutopilotState(worktree).state).toEqual(started.state);

  // A stop from a linked worktree keeps the activation history.
  const t2 = new Date('2026-11-27T11:15:00.000Z');
  const stopped = stopAutopilot({ repo_root: worktree, reason: 'owner verbal stop', now: t2 });
  expect(stopped.state.enabled).toBe(false);
  expect(stopped.state.stopped_at).toBe(t2.toISOString());
  expect(stopped.state.stop_reason).toBe('owner verbal stop');
  expect(stopped.state.activated_at).toBe(t0.toISOString());
  expect(readAutopilotState(repo).state).toEqual(stopped.state);

  // Tampered state with non-local activated_by fails closed.
  expect(() => decodeAutopilotState({
    ...started.state,
    activated_by: 'github_comment',
  })).toThrow(AutopilotError);
  writeFileSync(started.path, `${JSON.stringify({ ...started.state, activated_by: 'webhook' })}\n`, { mode: 0o600 });
  expect(() => readAutopilotState(repo)).toThrow('owner_local');

  // Symlink state path fails closed.
  const decoy = join(repo, 'decoy.json');
  writeFileSync(decoy, `${JSON.stringify(started.state)}\n`);
  rmSync(started.path);
  symlinkSync(decoy, started.path);
  expect(() => readAutopilotState(repo)).toThrow('not a regular file');
});

test('rh update strips the retired auto-pilot fields once, and a read before that names rh update', () => {
  const repo = createTempGitRepo();
  const { path, state } = startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, now: new Date('2026-12-20T10:00:00.000Z') });
  const { protocol, enabled, ...rest } = state;
  const stored = `${JSON.stringify({ protocol, enabled, cadence_minutes: 45, ...rest, target_parallel_workers: 3, last_advisor_tick_at: '2026-12-21T09:00:00.000Z' }, null, 4)}\n`;
  writeFileSync(path, stored, { mode: 0o600 });
  const read = () => { try { readAutopilotState(repo); } catch (error) { return error as AutopilotError; } throw new Error('the unmigrated state was read'); };
  expect(read()).toMatchObject({ code: 'autopilot_state_migration_required' });
  expect(read().message).toContain('rh update');

  const backups: string[] = [];
  migrateAutopilotState(repo, (target, text) => { expect(target).toBe(path); backups.push(text); });
  expect(backups).toEqual([stored]);
  expect(readFileSync(path, 'utf8')).toBe(stored
    .replace('    "cadence_minutes": 45,\n', '')
    .replace(',\n    "last_advisor_tick_at": "2026-12-21T09:00:00.000Z"', ''));
  expect(readAutopilotState(repo).state).toEqual({ ...state, target_parallel_workers: 3 });
  // A migrated file, and a repository with no file, change nothing.
  migrateAutopilotState(repo, () => { throw new Error('a second backup'); });
  const fresh = createTempGitRepo();
  migrateAutopilotState(fresh, () => { throw new Error('a backup of a missing file'); });
  expect(readAutopilotState(fresh).exists).toBe(false);

  // A file that it cannot parse, or with another unknown field, stays as it is.
  for (const broken of ['{ "cadence_minutes": ', stored.replace('"enabled"', '"other": 1,\n    "enabled"')]) {
    writeFileSync(path, broken);
    expect(() => migrateAutopilotState(repo, () => { throw new Error('a backup of a refused file'); })).toThrow(AutopilotError);
    expect(readFileSync(path, 'utf8')).toBe(broken);
  }
});

test.each(['a later repository', 'a later update step'])('a failed rh update puts the auto-pilot state back when %s fails', (failure) => {
  const home = tmpWorkspace('rh-autopilot-update-');
  cleanupPaths.push(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
  const [first, last] = [createTempGitRepo(), createTempGitRepo()];
  registerRepoHarnessRepo(first, 'manual', { env, requireAdopted: false });
  const { path, state } = startAutopilot({ repo_root: first, source: AUTOPILOT_LOCAL_AUTHORITY });
  const stored = `${JSON.stringify({ ...state, cadence_minutes: 45, last_advisor_tick_at: null }, null, 2)}\n`;
  writeFileSync(path, stored, { mode: 0o600 });
  if (failure === 'a later repository') {
    startAutopilot({ repo_root: last, source: AUTOPILOT_LOCAL_AUTHORITY });
    writeFileSync(autopilotStatePath(last), '{ "cadence_minutes": ');
  }

  let detail = '';
  const result = runTransactionalRuntimeRefresh({ env, cwd: last, updateMode: true, hostAdapters: false, plugins: [] }, () => {
    try { detail = migrateAutopilotStates(env, last).join(); } catch (error) { detail = (error as Error).message; }
    expect(readAutopilotState(first).state).toEqual(state);
    return { exitCode: 1, steps: [], lines: [], stdout: '', stderr: 'a later step failed' };
  });
  expect(result.exitCode).toBe(1);
  expect(readFileSync(path, 'utf8')).toBe(stored);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  const backup = /[^ ,]+-update/u.exec(detail)?.[0];
  expect(readFileSync(backup!, 'utf8')).toBe(stored);
});

test('CLI rh autopilot start|stop|status handles stop reason, last dispatch, JSON/text output, and parked list', async () => {
  const repo = createTempGitRepo();
  let clock = new Date('2026-11-27T12:00:00.000Z');
  let openItems: { number: number; comments: number; pull_request?: object }[] = [];
  const parked = renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Confirm I1 scope' });
  const entry = (body: string, at: string) => ({ html_url: `https://github.com/o/r/issues/1#issuecomment-${Date.parse(at)}`,
    created_at: at, author_association: 'OWNER', body });
  const hold = entry(parked, '2026-11-27T12:01:00Z');
  const release = entry(renderMergeHoldReleaseComment({ reason: 'Decided' }), '2026-11-27T12:02:00Z');
  const ports: AutopilotCommandPorts = {
    cwd: () => repo,
    now: () => clock,
    readParked: repo_root => readParkedItems({ repo_root, gh_runner: args => {
    const path = args.at(-1);
    if (path === 'repos/{owner}/{repo}/issues?state=open&per_page=100') return { status: 0, stdout: JSON.stringify([openItems]) };
    if (/^repos\/\{owner\}\/\{repo\}\/issues\/3590\/comments\?per_page=\d+&page=1$/u.test(path ?? '')) return { status: 0, stdout: JSON.stringify([hold]) };
    if (/^repos\/\{owner\}\/\{repo\}\/issues\/3591\/comments\?per_page=\d+&page=1$/u.test(path ?? '')) return { status: 0, stdout: JSON.stringify([hold, release]) };
    throw new Error(`unexpected gh query: ${path}`);
  } }) };

  const initialJson = await runAutopilotCli(['autopilot', 'status', '--json'], ports);
  expect(initialJson.exitCode).toBe(0);
  expect(JSON.parse(initialJson.stdout)).toMatchObject({
    protocol: AUTOPILOT_PROTOCOL,
    kind: AUTOPILOT_STATUS_KIND,
    state_exists: false,
    enabled: false,
    activated_at: null,
    last_dispatch_at: null,
    parked: [],
  });

  const started = await runAutopilotCli(['autopilot', 'start', '--json'], ports);
  expect(started.exitCode).toBe(0);
  expect(JSON.parse(started.stdout)).toMatchObject({
    enabled: true,
    activated_at: '2026-11-27T12:00:00.000Z',
    activated_by: AUTOPILOT_LOCAL_AUTHORITY,
    target_parallel_workers: 5,
    target_parallel_ci: 5,
    parked: [],
  });

  recordBoardDispatch({ repo_root: repo, now: new Date('2026-11-27T12:05:00.000Z') });
  openItems = [{ number: 3590, comments: 1, pull_request: {} }, { number: 3591, comments: 2 }];
  const statusText = await runAutopilotCli(['autopilot', 'status'], ports);
  expect(statusText.exitCode).toBe(0);
  expect(statusText.stdout).toContain('Auto-pilot: ON (owner_local)');
  expect(statusText.stdout).toContain('Activated at: 2026-11-27T12:00:00.000Z');
  expect(statusText.stdout).toContain('Last dispatch: 2026-11-27T12:05:00.000Z');
  expect(statusText.stdout).toContain('pull_request #3590 [high_security_uncertain]: Confirm I1 scope');
  expect(statusText.stdout).not.toContain('#3591');
  const offline = await runAutopilotCli(['autopilot', 'status', '--json'], {
    ...ports, readParked: () => { throw new AutopilotError('autopilot_parked_read_failed', 'GitHub unavailable'); },
  });
  expect(offline.exitCode).toBe(0);
  expect(JSON.parse(offline.stdout)).toMatchObject({ enabled: true, parked_unavailable: 'GitHub unavailable' });

  clock = new Date('2026-11-27T13:00:00.000Z');
  const stopped = await runAutopilotCli(['autopilot', 'stop', '--reason', 'manual check', '--json'], ports);
  expect(stopped.exitCode).toBe(0);
  expect(JSON.parse(stopped.stdout)).toMatchObject({
    enabled: false,
    stopped_at: '2026-11-27T13:00:00.000Z',
    stop_reason: 'manual check',
  });
});

test('auto-pilot attention watcher seeds disjoint R9, holds it from a working orchestrator on worker events, sends one owner notice for a stalled orchestrator across <5m wakes, and retries live collect alerts (#3796)', async () => {
  const home = tmpWorkspace('rh-autopilot-3796-');
  cleanupPaths.push(home);
  const logPath = attentionLogPath(1186405141, 3581, { REPO_HARNESS_HOME: home });
  const startMs = Date.parse('2026-11-27T11:00:00.000Z');
  const min = 60_000;
  const autopilotState = { ...defaultAutopilotState(), enabled: true };
  const screenHash = seatScreenHash('Waiting for prompt');
  const digest = childPidsDigest([]);
  const makePr = (number: number, files: readonly string[]): BoardPullRequestV1 => ({
    number,
    url: `https://github.com/aimpact-inc/repo-harness/pull/${number}`,
    state: 'open',
    is_draft: false,
    base_ref: 'main',
    base_sha: 'b'.repeat(40),
    head_ref: `feat/${number}`,
    head_sha: `${String(number).padStart(40, 'a')}`,
    head_committed_at: new Date(startMs - 10 * min).toISOString(),
    merged_at: null,
    closes: [],
    refs: [],
    files,
    cleared_hazard_paths: [],
    tier: 'low',
    dual_review: false,
    required_check: { status: 'success', completed_at: new Date(startMs - 5 * min).toISOString(), contexts: [{ name: 'Required / CI', status: 'success' }] },
    review_fail: null,
    review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } },
    open_questions: { status: 'observed', questions: [] },
    merge_readiness: null,
    merge_readiness_observed_at: null,
    acceptance: { status: 'accepted', via: 'tier_low', accepted_at: new Date(startMs - 5 * min).toISOString(), evidence_url: `https://github.com/aimpact-inc/repo-harness/pull/${number}` },
    second_review: 'not_required',
    gatekeeper_review: 'none',
    writer_family: null,
    writer_models: [],
    merge_hold: { status: 'none' },
  });
  const boardWith = (offsetMin: number, orchestratorStatus: string | null, pullRequests: readonly BoardPullRequestV1[] = []): BoardV1 => {
    const at = new Date(startMs + offsetMin * min);
    const terminals: BoardTerminalV1[] = [
      { address: 't1', name: null, agent: 'claude', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: startMs, turn: 1, where: 'repo-harness / #3581', branch: null, seat_status: 'observed', seat: 'worker', issue: null, pr: null },
      { address: 't3', name: null, agent: 'claude', state: 'live', status: orchestratorStatus, status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #3581', branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null },
    ];
    return {
      ...minimalBoard(at, { status: 'observed', terminals }),
      autopilot: autopilotState,
      pull_requests: pullRequests,
      seat_liveness: {
        status: 'observed',
        probes: [{ address: 't3', status_ms: null, turn: 1, children: 0, screen_hash: screenHash, child_pids_digest: digest, transcript_bytes: null }],
      },
    };
  };

  // 1. R9 seeds the disjoint pair {a.ts}+{b.ts} even with an older overlapping PR {a.ts,b.ts}, and rejects path-component prefix conflicts.
  const r9Board = boardWith(0, 'working', [
    makePr(4001, ['src/a.ts', 'src/b.ts']),
    makePr(4002, ['src/a.ts']),
    makePr(4003, ['src/b.ts']),
  ]);
  expect(evaluateBoardAttention(r9Board).findings.filter(finding => finding.rule === 'R9'))
    .toMatchObject([{ rule: 'R9', route: 'orchestrator', pull_requests: [4002, 4003] }]);
  const r9PrefixConflict = boardWith(0, 'working', [
    makePr(4004, ['docs/topic']),
    makePr(4005, ['docs/topic/chapter.md']),
  ]);
  expect(evaluateBoardAttention(r9PrefixConflict).findings.filter(finding => finding.rule === 'R9')).toEqual([]);

  // 1b. Reported-working A22 requires >5m unchanged observation age even when status_ms is already >5m old (1s apart does not fire).
  const workingSince = startMs - 6 * min;
  const workingOrchBoard = (offsetMs: number): BoardV1 => {
    const base = boardWith(0, null);
    return {
      ...base,
      observed_at: new Date(startMs + offsetMs).toISOString(),
      execution: base.execution.status === 'observed'
        ? {
            status: 'observed',
            terminals: base.execution.terminals.map(t => t.address === 't3' ? { ...t, status: 'working', status_ms: workingSince } : t),
          }
        : base.execution,
      seat_liveness: {
        status: 'observed',
        probes: [{ address: 't3', status_ms: workingSince, turn: 1, children: 1, screen_hash: screenHash, child_pids_digest: digest, transcript_bytes: 128 }],
      },
    };
  };
  expect(evaluateBoardAttention(workingOrchBoard(1_000), workingOrchBoard(0)).findings.filter(finding => finding.rule === 'A22')).toEqual([]);
  expect(evaluateBoardAttention(workingOrchBoard(6 * min), workingOrchBoard(0)).findings.filter(finding => finding.rule === 'A22'))
    .toMatchObject([{ rule: 'A22', route: 'owner', terminals: ['t3'] }]);

  // 2. An unrelated worker event wakes early without flushing the queued R9 to the working orchestrator.
  const ownerNotices: string[] = [];
  const notify: OwnerDigestNotify = async (_env, event) => {
    ownerNotices.push(event.text);
    return { status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] };
  };
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let emit!: (item: HcStreamItem) => void;
  let onSubscribed!: () => void;
  const subscribed = new Promise<void>(resolve => { onSubscribed = resolve; });
  const subscribeEvents = (_labels: HcLabels, onItem: (item: HcStreamItem) => void): HcEventStream => {
    emit = onItem;
    onSubscribed();
    let doneResolve!: () => void;
    return { close: () => { doneResolve(); }, done: new Promise<void>(resolve => { doneResolve = resolve; }) };
  };
  let liveSeats: BoardSeatTerminalReadV1[] = [];
  const host: AttentionHostPortsV1 = {
    ...fakeAttentionHost(sent),
    seatTerminals: () => ({ status: 'observed', terminals: liveSeats }),
  };

  let previous: BoardV1 | null = null;
  let sentSlots: AttentionSentV1 = new Map();
  const workingRun = runAttentionWindow({
    parent: 3581, repository_id: 1186405141, deliver: true, log_path: logPath,
    previous, sent: sentSlots, collect: () => r9Board, host, now: () => new Date(), subscribe_events: subscribeEvents,
  });
  await subscribed;
  emit({ type: 'snapshot', seq: 1, terminals: [{ address: 't1', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker' }, status: { state: 'working' }, turn: 1, pid: 100, foreground: null, reason: null }] });
  emit({ type: 'event', seq: 2, terminal: 't1', event: 'status', data: { status: 'done' } });
  sentSlots = await workingRun;
  previous = r9Board;
  expect(sent).toEqual([]);

  // 3. Frequent 3m polls keep the age of the unreported orchestrator from t=0m: the owner gets A22 at 6m, once, and the orchestrator does not.
  previous = boardWith(0, null);
  const b3 = boardWith(3, null);
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b3, host, notify, now: () => new Date(startMs + 3 * min), sleep: async () => {} });
  previous = b3;
  expect(ownerNotices).toEqual([]);

  const b6 = boardWith(6, null);
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b6, host, notify, now: () => new Date(startMs + 6 * min), sleep: async () => {} });
  previous = b6;
  expect(ownerNotices).toHaveLength(1);
  expect(ownerNotices[0]).toContain('orchestrator-stalled (aimpact-inc/repo-harness #3581): P1 A22: orchestrator t3');

  const b9 = boardWith(9, null);
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b9, host, notify, now: () => new Date(startMs + 9 * min), sleep: async () => {} });
  previous = b9;
  expect(ownerNotices).toHaveLength(1);
  expect(sent).toEqual([]);

  // 4. Consecutive collect failures at attempt 3 with no live seats stay unnotified until a live orchestrator appears on attempt 4, then deliver once without spamming on attempt 5,
  // and measure backoff from post-failure handling time even when collect takes >1m.
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    let failClock = startMs + 12 * min;
    const backoffDelays: number[] = [];
    const fail = (): BoardV1 => {
      failClock += 90_000;
      throw new BoardSourceError('transient source fault');
    };
    const runFail = () => runAttentionWindow({
      parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: fail, host,
      now: () => new Date(failClock), sleep: async (ms: number) => { backoffDelays.push(ms); failClock += ms; },
    });
    await runFail(); // 1
    await runFail(); // 2
    await runFail(); // 3: no live seats yet -> does not target stale t3
    expect(backoffDelays).toEqual([60_000, 300_000, 900_000]);
    expect(sent).toEqual([]);
    liveSeats = [fakeSeatTerminal('t9', 'idle', 'orchestrator')];
    await runFail(); // 4: live orchestrator t9 available -> delivers once
    expect(sent).toHaveLength(1);
    expect(sent[0]!.terminal).toBe('t9');
    expect(sent[0]!.text).toContain('P1 watcher-collect-error #3581');
    await runFail(); // 5: already notified -> no duplicate send
    expect(sent).toHaveLength(1);
  } finally {
    stderr.mockRestore();
  }
});

test('formatCapacityReadyNotice and isStandaloneIssueReadyAfterIntake cover standalone intake (#3833)', () => {
  const clockIso = '2026-12-02T10:00:00.000Z';
  expect(formatCapacityReadyNotice({
    repository_id: 1186405141,
    parent: 3799,
    busy: 3,
    target: 5,
    ready_units: 2,
  })).toBe('[rh-notice] capacity-ready #3799 repository=1186405141 workers=3/5 free=2 ready=2: run `rh board dispatch --parent 3799`.');

  expect(formatCapacityReadyNotice({
    repository_id: 1186405141,
    parent: null,
    busy: 4,
    target: 5,
    standalone_issues: [3840, 3838, 3840],
  })).toContain('capacity-ready standalone repository=1186405141 workers=4/5 free=1 ready=2 standalone=#3838, #3840');

  expect(formatCapacityReadyNotice({
    repository_id: 1186405141,
    parent: 3799,
    busy: 4,
    target: 5,
    ready_units: 1,
    standalone_issues: [3840],
  })).toContain('ready=1 standalone=#3840');

  const healthyQuotas = seatAccountQuotas(healthyQuotaReport(Date.parse(clockIso)).accounts, DEFAULT_SEATS_CONFIG.routing);
  const emptyComments = { comments: [], truncated: false, total_count: 0 };
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:low', 'route:simple_fast'],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: false,
    has_live_worker: false,
    parked: false,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(true);
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:low', 'route:simple_fast'],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: true,
    has_live_worker: false,
    parked: false,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(false);
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:low', 'route:simple_fast', 'status:deferred'],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: false,
    has_live_worker: false,
    parked: false,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(false);
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:high', 'route:architecture', CREDENTIALS_LABEL],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: false,
    has_live_worker: false,
    parked: false,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(false);
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:low', 'high_security_uncertain'],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: false,
    has_live_worker: false,
    parked: false,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(false);
  expect(isStandaloneIssueReadyAfterIntake({
    number: 3840,
    labels: ['tier:low', 'route:simple_fast'],
    blocked_by: [],
    comments: emptyComments,
    has_open_pr: false,
    has_live_worker: false,
    parked: false,
    labels_truncated: true,
    seats: DEFAULT_SEATS_CONFIG,
    quota: healthyQuotas,
  })).toBe(false);
});

const standbyRepo = 'aimpact-inc/repo-harness';
const standbyTime = '2026-12-03T10:00:00.000Z';
const standbyLabels = ['tier:low', 'route:simple_fast'];
const standbyIssue = (number: number, blocker_count = 0, labels: readonly string[] = standbyLabels) => ({
  number, title: `Standalone #${number}`, url: `https://github.com/${standbyRepo}/issues/${number}`,
  created_at: standbyTime, updated_at: standbyTime, parent_number: null, sub_issues: { total: 0, completed: 0 }, labels, blocker_count, author_login: 'owner',
});
const standbyBlocker = (number: number, repository = standbyRepo) => ({ number, state: 'open', repository_url: `https://api.github.com/repos/${repository}` });
const standbyPr = (number: number, body: string) => ({ number, body, state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, base: { repo: { full_name: standbyRepo } } });
const standbyQuota = () => seatAccountQuotas(healthyQuotaReport(Date.parse(standbyTime)).accounts, DEFAULT_SEATS_CONFIG.routing);
const labelEvent = (name: string, login = 'owner', event = 'labeled') => ({ event, label: { name }, actor: { login } });
const ghJsonResponse = (body: unknown) => ({ status: 0, stdout: JSON.stringify(body) });

function standbyIntakeAuthority(path: string) {
  if (path.endsWith('/collaborators/owner/permission')) return ghJsonResponse({ permission: 'admin', user: { login: 'owner' } });
  if (path.endsWith('/events?per_page=100')) return ghJsonResponse([standbyLabels.map(label => labelEvent(label))]);
  return undefined;
}

test('standalone intake requires REST write authority for the author and active labelers', () => {
  const app = { slug: 'claude' };
  const request = 'rh:run-local';
  const cloudLabels = [...standbyLabels, request];
  const restIssue = (number: number, labels: readonly string[], user: { login: string } | null = { login: 'owner' }, cloud = false) => ({
    ...standbyIssue(number), state: 'open', html_url: `https://github.com/${standbyRepo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${standbyRepo}`, body: null, user,
    labels: labels.map(name => ({ name })), sub_issues_summary: { total: 0, completed: 0 },
    issue_dependencies_summary: { total_blocked_by: 0 }, performed_via_github_app: cloud ? app : null,
  });
  const { issues } = decodeOpenIssuesRead({ database_id: 1, name_with_owner: standbyRepo, default_branch: 'main' }, [[
    restIssue(51, standbyLabels),
    restIssue(52, standbyLabels, { login: 'outsider' }),
    restIssue(53, cloudLabels, undefined, true),
    restIssue(54, cloudLabels, undefined, true),
    restIssue(55, standbyLabels, undefined, true),
    restIssue(56, cloudLabels, undefined, true),
    restIssue(57, standbyLabels, { login: 'unavailable' }),
    restIssue(58, standbyLabels, null),
    restIssue(59, cloudLabels, undefined, true),
  ]]);
  const scan = scanReadyStandaloneIssues({
    repo_root: '/tmp/unused', repository: standbyRepo, terminals: [], open_issues: issues, seats: DEFAULT_SEATS_CONFIG, quota: standbyQuota(),
    gh_runner: args => {
      const path = args[3]!;
      if (path.endsWith('/collaborators/outsider/permission')) return ghJsonResponse({ permission: 'read', role_name: 'triage' });
      if (path.endsWith('/collaborators/unavailable/permission')) return { status: 1, stdout: '', stderr: 'HTTP 503' };
      if (path.includes('/pulls?')) return ghJsonResponse([]);
      const number = Number(/issues\/(\d+)\//u.exec(path)?.[1]);
      if (path.endsWith('/events?per_page=100')) {
        expect(args.slice(4)).toEqual(['--paginate', '--slurp']);
        const initial = standbyLabels.map(label => labelEvent(label));
        if (number === 53 || number === 54) {
          return ghJsonResponse([[...initial, labelEvent(request)], [labelEvent(request, 'owner', 'unlabeled'),
            labelEvent(request, number === 53 ? 'outsider' : 'owner')]]);
        }
        if (number === 56) return ghJsonResponse([[...initial, labelEvent(request)]]);
        if (number === 51 || number === 59) return ghJsonResponse([initial]);
        throw new Error(`unexpected event read for #${number}`);
      }
      if (path.includes('/comments?')) {
        return ghJsonResponse(number === 56 ? [{
          html_url: `https://github.com/${standbyRepo}/issues/56#issuecomment-1`, created_at: standbyTime,
          author_association: 'MEMBER', body: 'repo-harness issue claim\nSeat: cloud', performed_via_github_app: app,
        }] : []);
      }
      const authority = standbyIntakeAuthority(path);
      if (authority !== undefined) return authority;
      throw new Error('unexpected GitHub request ' + path);
    },
  });
  // The permission read of #57 failed, so a later scan can still find it.
  expect(scan).toEqual({ issues: [51, 54], unread: true });
});

test('scanReadyStandaloneIssues reuses issue metadata, isolates per-candidate REST failures and reports one that can pass later (#3833)', () => {
  const detailCalls: number[] = [];
  let failure = 'gh: Not Found (HTTP 404)';
  const scan = () => scanReadyStandaloneIssues({
    repo_root: '/tmp/unused', repository: standbyRepo, terminals: [], seats: DEFAULT_SEATS_CONFIG, quota: standbyQuota(),
    open_issues: [standbyIssue(10), { ...standbyIssue(11), labels: undefined }, standbyIssue(12), standbyIssue(13, 1),
      standbyIssue(14, 0, ['tier:low', 'status:deferred', 'route:simple_fast']), standbyIssue(15), standbyIssue(16), standbyIssue(1200)],
    gh_runner: args => {
      const path = args[3]!;
      const authority = standbyIntakeAuthority(path);
      if (authority !== undefined) return authority;
      if (path.includes('/pulls?')) return { status: 0, stdout: JSON.stringify([standbyPr(88, 'Closes #16')]) };
      if (path.includes('/dependencies/blocked_by')) return { status: 0, stdout: JSON.stringify([[standbyBlocker(9)]]) };
      const num = Number(/issues\/(\d+)\/comments/u.exec(path)?.[1]);
      if (!num) throw new Error('unexpected GitHub request ' + path);
      detailCalls.push(num);
      if (num === 15) throw new GhOutputLimitError('gh output exceeded GH_MAX_BUFFER_BYTES for candidate #15');
      if (num === 12) return { status: 1, stdout: '', stderr: failure };
      return { status: 0, stdout: '[]' };
    },
  });
  expect(scan()).toEqual({ issues: [10, 1200], unread: false });
  expect(detailCalls).toEqual([10, 12, 15, 1200]);
  failure = 'gh: Bad Gateway (HTTP 502)';
  expect(scan()).toEqual({ issues: [10, 1200], unread: true });
});

test('readReadyWork finds the first active parent with a ready unit and the standalone issues from one seat and quota read (#3833, #4031)', async () => {
  const connection = (nodes: readonly unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null } });
  const child = (number: number, blockers: readonly unknown[]) => ({
    number, title: `Child #${number}`, url: `https://github.com/${standbyRepo}/issues/${number}`, state: 'OPEN', body: '', milestone: null,
    repository: { nameWithOwner: standbyRepo }, labels: connection(standbyLabels.map(name => ({ name }))),
    comments: connection([]), blockedBy: connection(blockers), timelineItems: connection([]),
  });
  const parent = (number: number, blockers: readonly unknown[]) => ({ data: {
    repository: {
      databaseId: 1186405141, nameWithOwner: standbyRepo, defaultBranchRef: { name: 'main' },
      issue: {
        number, title: `Parent #${number}`, url: `https://github.com/${standbyRepo}/issues/${number}`, state: 'OPEN',
        labels: connection([]), milestone: null, comments: connection([]), subIssues: connection([child(number + 1, blockers)]),
      },
    },
    repairs: { issueCount: 0, nodes: [] },
  } });
  const blocker = { number: 9, state: 'OPEN', repository: { nameWithOwner: standbyRepo } };
  const parents = [parent(3799, [blocker]), parent(3810, []), parent(3820, [])];
  const row = (number: number, total: number, updated_at: string) => ({
    ...standbyIssue(number), updated_at, state: 'open', html_url: `https://github.com/${standbyRepo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${standbyRepo}`, body: null, user: { login: 'owner' },
    labels: standbyLabels.map(name => ({ name })), sub_issues_summary: { total, completed: 0 },
    issue_dependencies_summary: { total_blocked_by: 0 }, performed_via_github_app: null,
  });
  const issues = [row(3799, 1, '2026-12-03T10:03:00.000Z'), row(3810, 1, '2026-12-03T10:02:00.000Z'),
    row(3820, 1, '2026-12-03T10:01:00.000Z'), row(3861, 0, standbyTime)];
  const readParents: number[] = [];
  const reads = { seats: 0, quota: 0 };
  let repositoryId = 1186405141;
  let unreadable = 0;
  const read = () => readReadyWork({ repo_root: '/tmp/unused', repository_id: 1186405141, terminals: [] }, {
    readSeats: () => { reads.seats += 1; return readSeats(); },
    readQuota: () => { reads.quota += 1; return healthyQuotaReport(Date.parse(standbyTime)); },
  }, args => {
    if (args[1] === 'graphql') {
      const number = Number(args.find(arg => arg.startsWith('number='))?.slice('number='.length));
      if (number === unreadable) return { status: 1, stdout: '', stderr: 'HTTP 502' };
      const reply = boardGraphqlFixture(args, parents.filter(page => page.data.repository.issue.number === number));
      if (reply === undefined) throw new Error('unexpected GraphQL read ' + args.join(' '));
      if (args.some(arg => arg.includes('subIssues('))) readParents.push(number);
      return reply;
    }
    const path = args[3]!;
    if (path === 'repos/{owner}/{repo}') return ghJsonResponse({ id: repositoryId, full_name: standbyRepo, default_branch: 'main' });
    if (path.startsWith(`repos/${standbyRepo}/issues?`)) return ghJsonResponse([issues]);
    if (path.includes('/pulls?') || path.includes('/comments?')) return ghJsonResponse([]);
    const authority = standbyIntakeAuthority(path);
    if (authority !== undefined) return authority;
    throw new Error('unexpected GitHub request ' + path);
  });
  expect(await read()).toEqual({ parent: { number: 3810, ready_units: 1 }, standalone_issues: [3861], unread: false });
  expect([...new Set(readParents)]).toEqual([3799, 3810]);
  expect(reads).toEqual({ seats: 1, quota: 1 });
  unreadable = 3810;
  expect(await read()).toEqual({ parent: { number: 3820, ready_units: 1 }, standalone_issues: [3861], unread: true });
  repositoryId = 7;
  await expect(read()).rejects.toThrow('the checkout of repository 1186405141');
});

test('capacity notices report each freed slot once for a repository, wait for a settled orchestrator, and keep an undelivered slot', async () => {
  const repo = createTempGitRepo('rh-capacity-notices-');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY });
  const sent: string[] = [];
  let workers = 5;
  let orchestrator = 'working';
  let work: () => Promise<ReadyWorkV1> = async () => ({ parent: { number: 3799, ready_units: 1 }, standalone_issues: [], unread: false });
  let refuse = false;
  let reads = 0;
  const notices = createCapacityReadyNotices({
    host: { seatTerminals: () => ({ status: 'observed', terminals: [
      fakeSeatTerminal('t61s', orchestrator, 'orchestrator'),
      ...Array.from({ length: workers }, (_, index) => fakeSeatTerminal(`tw-${index}`, 'working', 'worker')),
    ] }) },
    service: { sendBoardNotice: (repositoryId, terminal, text, intent) => {
      expect([repositoryId, terminal, intent]).toEqual(['1186405141', 't61s', { role: 'orchestrator' }]);
      if (refuse) return { status: 'failed', reason: 'mail_recipient_unbound', detail: 'fixture' };
      sent.push(text);
      return { status: 'sent' };
    } },
    readReadyWork: () => { reads += 1; return work(); },
  });
  const check = () => notices.check(1186405141, repo);

  // A slot that was free before the first read, and a freed slot under a working orchestrator, send nothing.
  await check();
  workers = 4;
  await check();
  expect([sent.length, reads]).toEqual([0, 0]);
  orchestrator = 'idle';
  // The windows of several parents ask at the same time.
  await Promise.all([check(), check(), check()]);
  await check();
  expect([sent.length, reads]).toEqual([1, 1]);
  expect(sent[0]).toContain('[rh-notice] capacity-ready #3799');
  expect(sent[0]).toContain('workers=4/5 free=1 ready=1');

  // A slot that frees while a read runs gets its own notice.
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const standaloneOnly: ReadyWorkV1 = { parent: null, standalone_issues: [3861], unread: false };
  work = async () => { started.resolve(); await release.promise; return standaloneOnly; };
  workers = 3;
  const first = check();
  await started.promise;
  workers = 2;
  const second = check();
  // The queued check reads the seats later, so another window does not wait for this read.
  expect(await check()).toBeNull();
  release.resolve();
  await Promise.all([first, second]);
  expect(sent.slice(1).map(text => text.match(/workers=\S+/u)?.[0])).toEqual(['workers=3/5', 'workers=2/5']);
  expect(sent[1]).toContain('[rh-notice] capacity-ready standalone');
  expect(sent[1]).not.toContain('#3799');

  // A failed read, a refused notice and an empty read with an unread parent keep the slot; a full empty read ends it.
  workers = 1;
  work = async () => { throw new Error('gh is offline'); };
  await expect(check()).rejects.toThrow('gh is offline');
  work = async () => ({ parent: { number: 3810, ready_units: 1 }, standalone_issues: [3861], unread: false });
  refuse = true;
  expect(await check()).toMatchObject({ status: 'failed', reason: 'mail_recipient_unbound' });
  refuse = false;
  expect(await check()).toEqual({ status: 'sent' });
  expect(sent).toHaveLength(4);
  expect(sent[3]).toContain('[rh-notice] capacity-ready #3810');
  expect(sent[3]).toContain('standalone=#3861');
  expect(sent[3]).toContain('after a council member from a different model family agrees: `rh seats council --issue <n> --members <member>`');
  workers = 0;
  work = async () => ({ parent: null, standalone_issues: [], unread: true });
  await check();
  expect(sent).toHaveLength(4);
  work = async () => standaloneOnly;
  await check();
  await check();
  expect(sent).toHaveLength(5);
  workers = 1;
  await check();
  workers = 0;
  work = async () => ({ parent: null, standalone_issues: [], unread: false });
  await check();
  work = async () => standaloneOnly;
  await check();
  expect(sent).toHaveLength(5);

  // A slot that frees while auto-pilot is off is not reported after a new start.
  workers = 4;
  await check();
  stopAutopilot({ repo_root: repo });
  workers = 3;
  await check();
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY });
  await check();
  expect(sent).toHaveLength(5);
});

test('scanReadyStandaloneIssues excludes blocked, claimed and unreadable issues, and reads the open pull requests once (#3833)', () => {
  const scan = (open_issues: Parameters<typeof scanReadyStandaloneIssues>[0]['open_issues'], reply: (path: string) => { status: number; stdout: string; stderr?: string }, terminals: BoardSeatTerminalReadV1[] = []) => scanReadyStandaloneIssues({
    repo_root: '/tmp/unused', repository: standbyRepo, open_issues, terminals, seats: DEFAULT_SEATS_CONFIG, quota: standbyQuota(),
    gh_runner: args => standbyIntakeAuthority(args[3]!) ?? reply(args[3]!),
  });
  expect(scan([standbyIssue(21), standbyIssue(22, 1), standbyIssue(23, 1)], path => {
    if (path.includes('issues/22/dependencies/')) return ghJsonResponse([[standbyBlocker(21)]]);
    if (path.includes('issues/23/dependencies/')) return ghJsonResponse([[standbyBlocker(99, 'other/repo')]]);
    return ghJsonResponse([]);
  })).toEqual({ issues: [21], unread: false });

  expect(scan([standbyIssue(21), { ...standbyIssue(24), blocker_count: undefined }, standbyIssue(25, 1), standbyIssue(26), standbyIssue(29),
    standbyIssue(30, 1, ['status:deferred']), standbyIssue(31, 0, ['status:deferred'])], path => {
    if (path.includes('issues/25/dependencies/')) return ghJsonResponse([[]]);
    if (path.includes('issues/26/comments')) return { status: 1, stdout: '', stderr: 'HTTP 502 comment read' };
    return ghJsonResponse([]);
  }, [{ ...fakeSeatTerminal('tw-29', 'working', 'worker'), labels: { seat: 'worker', issue: '29' } }])).toEqual({ issues: [21], unread: true });

  let openPrCalls = 0;
  expect(scan([standbyIssue(41), standbyIssue(42), standbyIssue(43)], path => {
    if (!path.includes('/pulls?')) throw new Error('unexpected GitHub request ' + path);
    openPrCalls += 1;
    return { status: 1, stdout: '', stderr: 'HTTP 502 open PR scan failed' };
  })).toEqual({ issues: [], unread: true });
  expect(openPrCalls).toBe(1);

  expect(classifyStandaloneCandidateStructural({
    labels: ['tier:low', 'status:deferred'],
    has_live_worker: false,
    blocked_by_truncated: true,
  })).toBe('ineligible');
  expect(classifyStandaloneCandidateStructural({
    labels: ['tier:low', 'route:simple_fast'],
    has_live_worker: false,
    blocked_by_truncated: true,
  })).toBe('unavailable');
  expect(classifyStandaloneCandidateMetadata({
    labels: ['tier:low', 'route:simple_fast'],
    blocked_by: [{ number: 5, state: 'open' }],
    has_live_worker: false,
    labels_truncated: true,
    seats: DEFAULT_SEATS_CONFIG,
    quota: standbyQuota(),
  })).toBe('ineligible');
});
