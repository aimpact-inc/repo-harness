import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { Command } from 'commander';
import { buildAutopilotCommand, type AutopilotCommandPorts } from '../src/cli/commands/autopilot';
import { buildBoardCommand, createAdvisorTimerWatchConfig } from '../src/cli/commands/board';
import {
  SEAT_RESET_UNCLAIMED_TTL_MS,
  isAdvisorResetActive,
} from '../src/core/board/seats-dispatch/advisor-turn-state';
import {
  AUTOPILOT_LOCAL_AUTHORITY,
  AUTOPILOT_MERGE_POLICY,
  AUTOPILOT_PROTOCOL,
  AUTOPILOT_STATUS_KIND,
  AutopilotError,
  advisorTickCadenceMinutes,
  decodeAutopilotState,
  defaultAutopilotState,
  formatAdvisorTimerTickMessage,
  isAutopilotEnabled,
} from '../src/core/board/autopilot';
import {
  AUTOPILOT_STALL_THRESHOLD,
  classifyAdvisorPlanPriority,
  classifyBotIssueEvent,
  diffOpenIssuesSinceTick,
  extractTriageManifestPaths,
  formatCapacityReadyNotice,
  isTimerSelfPostEcho,
  parsePlanEntrySubject,
  validateAdvisorPlan,
  validateBotEventEnvelope,
  type OpenIssueStampV1,
} from '../src/core/board/seats-dispatch/autopilot-tick-delivery';
import {
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  isStandaloneIssueReadyAfterIntake,
} from '../src/core/board/seats-dispatch/standalone-intake';
import {
  computeBoardFingerprint,
  normalizeParentHoldDigest,
  normalizeParentPlanDigest,
} from '../src/core/board/board-snapshot/board-fingerprint';
import { CREDENTIALS_LABEL } from '../src/core/board/seats-dispatch/dispatch';
import { seatAccountQuotas } from '../src/core/board/seats-dispatch/seat-routing';
import { evaluateBoardAttention } from '../src/core/board/attention';
import type { AdvisorTimerHostPortsV1, AttentionHostPortsV1, AttentionSentV1 } from '../src/core/board/attention-inbox/attention-delivery';
import { BOARD_PROTOCOL, type BoardPullRequestV1, type BoardSeatTerminalReadV1, type BoardTerminalV1, type BoardV1 } from '../src/core/board/board-contract';
import { sha256Hex } from '../src/core/evidence/sha256';
import { ADVISOR_PLAN_HEADER, BoardSourceError, DECISION_HEADER, decodeOpenIssuesRead } from '../src/core/board/source';
import { BOARD_PARENTS_KIND, BOARD_PARENTS_PROTOCOL } from '../src/core/board/board-snapshot/parents';
import { seatResetTranscriptBytes, seatResetClaimPath, seatResetDirectory } from '../src/core/board/seats-dispatch/seat-reset';
import { DEFAULT_SEATS_CONFIG } from '../src/core/board/seats-settings';
import {
  AGY_QUOTA_DISABLED_REASON,
  buildQuotaReport,
  decodeClaudeQuotaCapture,
  decodeCodexRateLimitsResult,
  unknownQuotaReading,
  type QuotaReport,
} from '../src/core/board/seats-dispatch/quota';
import { attentionLogPath, runAttentionWindow } from '../src/effects/board/attention-inbox/attention-watch';
import {
  advisorTimerTerminalRepository,
  runAdvisorTimerCycle,
  startAdvisorTimer,
} from '../src/effects/board/attention-inbox/advisor-timer';
import {
  advisorTimerEventsPath,
  createAdvisorTimerEventSpoolSubscriber,
  ingestAdvisorTimerBotEvent,
} from '../src/effects/board/attention-inbox/advisor-timer-events';
import { readBoardFingerprintSnapshot } from '../src/effects/board/attention-inbox/advisor-timer-intake';
import { scanReadyStandaloneIssues, scanStandaloneIntakeCandidates } from '../src/effects/board/seats-dispatch/standalone-intake';
import {
  advisorTimerLogPath,
  appendAdvisorTimerLog,
  checkAdvisorTimerLogStall,
} from '../src/effects/board/attention-inbox/advisor-timer-log';
import {
  ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH,
  ADVISOR_TIMER_START_TIMEOUT_MS,
  AUTOPILOT_STATE_REFRESH_MS,
  AdvisorTimerError,
  ISSUE_CHANGE_POLL_MS,
} from '../src/effects/board/attention-inbox/advisor-timer-shared';
import { advisorTimerTicker } from '../src/effects/board/attention-inbox/advisor-timer-ticker';
import {
  ADVISOR_TIMER_SEND_TIMEOUT_MS,
  advisorTimerHostPorts,
  attentionHostPorts,
  boardHostPorts,
} from '../src/effects/terminal/herdr-board-ports';
import {
  HERDR_CORE_TIMEOUT_MS,
  type HcEventStream,
  type HcStreamItem,
} from '../src/effects/terminal/herdr-core';
import { RH_LABEL, type HcLabels } from '../src/effects/terminal/herdr-labels';
import { childPidsDigest } from '../src/effects/board/board-snapshot/collect-seat-observations';
import { seatScreenHash } from '../src/effects/board/collect';
import { GhOutputLimitError } from '../src/effects/board/collect-gh';
import { resolveGitCommonDirectory } from '../src/effects/git/common-directory';
import { acquireExclusiveDirectoryLock } from '../src/effects/locking/exclusive-directory-lock';
import { BoardParentsError, type BoardParentsReadWithRepositoryV1 } from '../src/effects/board/board-snapshot/parents';
import { readParkedItems } from '../src/effects/board/attention-inbox/post';
import { readRequest, recordSeatSession, writeSeatResetRequest } from '../src/effects/board/seats-dispatch/seat-reset-store';
import { renderMergeHoldComment, renderMergeHoldReleaseComment } from '../src/core/board/merge-hold';
import {
  autopilotStatePath,
  isAdvisorSeatInReset,
  readAutopilotState,
  readAutopilotStateAtPath,
  readLastBoardDispatchAt,
  recordAutopilotAdvisorTick,
  recordBoardDispatch,
  startAutopilot,
  stopAutopilot,
} from '../src/effects/board/seats-dispatch/autopilot-store';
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

function fakeParents(
  numbers: readonly number[],
  nowMs: number,
  repository = 'aimpact-inc/repo-harness',
  repositoryId = 1186405141,
): BoardParentsReadWithRepositoryV1 {
  const iso = new Date(nowMs).toISOString();
  return {
    repository_id: repositoryId,
    parents: {
      protocol: BOARD_PARENTS_PROTOCOL,
      kind: BOARD_PARENTS_KIND,
      observed_at: iso,
      repository,
      parents: numbers.map(number => ({
        number,
        title: `Parent #${number}`,
        url: `https://github.com/${repository}/issues/${number}`,
        updated_at: iso,
        sub_issues: { total: 4, completed: 1 },
      })),
    },
  };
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

function staleClaudeQuotaReport(nowMs: number): QuotaReport {
  const staleAt = new Date(nowMs - 45 * 60_000).toISOString();
  const freshAt = new Date(nowMs - 60_000).toISOString();
  const reset5h = Math.floor((nowMs + 4 * 3_600_000) / 1000);
  const reset7d = Math.floor((nowMs + 5 * 86_400_000) / 1000);
  const claude = decodeClaudeQuotaCapture({
    observed_at: staleAt,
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
  }, freshAt);
  return buildQuotaReport([claude, chatgpt], nowMs);
}

function fakeAdvisorTerminal(address: string, status: string | null, seat = 'advisor', state: 'live' | 'finished' = 'live'): BoardSeatTerminalReadV1 {
  return {
    address,
    name: `rh-${seat}`,
    agent: 'claude',
    state,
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

function fakeTimerHost(sent: Array<{ readonly terminal: string; readonly text: string }>, failSend = false): AdvisorTimerHostPortsV1 {
  return {
    ownTerminal: () => ({ status: 'failed', reason: 'not_advisor_timer', detail: 'unused' }),
    timers: () => ({ status: 'observed', timers: [] }),
    liveOrchestratorRepositories: () => ({ status: 'observed', repositories: [] }),
    startTimer: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal, text) => {
      if (failSend) return { status: 'failed', reason: 'hc_failed', detail: 'terminal refused send' };
      sent.push({ terminal, text });
      return { status: 'sent' };
    },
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

function exhaustedCodexQuotaReport(nowMs: number, resetMs: number): QuotaReport {
  const report = healthyQuotaReport(nowMs);
  const chatgpt = buildQuotaReport([decodeCodexRateLimitsResult({ rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 100, resetsAt: resetMs / 1000 },
    secondary: { windowDurationMins: 10080, usedPercent: 20, resetsAt: (resetMs + 3_600_000) / 1000 },
    credits: { hasCredits: true, unlimited: true, balance: null }, rateLimitReachedType: null,
  } }, report.read_at)], nowMs).accounts[0]!;
  return { ...report, accounts: [report.accounts[0]!, chatgpt] };
}

test.each(['review', 'all'] as const)('advisor uses the quota reset unless Codex credits cover it (%s mode)', async creditMode => {
  const repo = createTempGitRepo();
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 1, now: new Date(clock) });
  clock += 60_000;
  const resetMs = clock + 20_000;
  const advisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'codex' as const, model: 'gpt-6.2-sol', effort: 'high', advisor_model: null };
  const seats = { ...DEFAULT_SEATS_CONFIG, advisor, routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: creditMode } };
  const ticker = advisorTimerTicker({
    repository_id: 1186405141, repo_root: repo, host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([3581], clock),
      readSeats: () => ({ seats, overrides: {} }),
      readQuota: () => clock >= resetMs ? healthyQuotaReport(clock) : exhaustedCodexQuotaReport(clock, resetMs),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t42', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  const first = await ticker(new Date(clock));
  if (creditMode === 'review') {
    expect(first).toMatchObject({ outcome: 'skipped', terminal: null, reason: 'advisor_quota_exhausted', next_due_ms: 20_000 });
    expect(sent).toEqual([]);
    expect(await ticker(new Date(resetMs - 1)))
      .toMatchObject({ outcome: 'skipped', reason: 'not_due', next_due_ms: 1 });
    clock = resetMs;
    expect(await ticker(new Date(clock))).toMatchObject({ outcome: 'sent' });
  } else {
    expect(first).toMatchObject({ outcome: 'sent' });
  }
  expect(sent.map(entry => entry.terminal)).toEqual(['t42']);
});

test('local autopilot store writes 0600 atomic state in git-common-dir shared across worktrees, enforces local-only authority, and stamps ticks when off', () => {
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

  // Stamping a tick on a fresh OFF repo (no autopilot.json) writes a valid OFF state that decodes cleanly on the next read.
  const tOff = new Date('2026-11-27T09:00:00.000Z');
  const offTick = recordAutopilotAdvisorTick({ repo_root: repo, now: tOff });
  expect(offTick.exists).toBe(true);
  expect(offTick.state).toEqual({
    ...defaultAutopilotState(),
    last_advisor_tick_at: tOff.toISOString(),
  });
  expect(readAutopilotState(worktree).state).toEqual(offTick.state);
  expect(isAutopilotEnabled(readAutopilotState(repo).state)).toBe(false);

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
    cadence_minutes: 60,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: true,
    council_max_members_default: 1,
    target_parallel_workers: 5,
    target_parallel_ci: 5,
    stopped_at: null,
    stop_reason: null,
    last_advisor_tick_at: tOff.toISOString(),
  });
  if (process.platform !== 'win32') {
    expect(statSync(started.path).mode & 0o777).toBe(0o600);
  }
  expect(readAutopilotState(worktree).state).toEqual(started.state);

  // Record an advisor tick, then stop locally; a later tick record stamps last_advisor_tick_at without changing enabled or stop fields.
  const t1 = new Date('2026-11-27T11:00:00.000Z');
  const ticked = recordAutopilotAdvisorTick({ repo_root: worktree, now: t1 });
  expect(ticked.state.last_advisor_tick_at).toBe(t1.toISOString());

  const t2 = new Date('2026-11-27T11:15:00.000Z');
  const stopped = stopAutopilot({ repo_root: repo, reason: 'owner verbal stop', now: t2 });
  expect(stopped.state.enabled).toBe(false);
  expect(stopped.state.stopped_at).toBe(t2.toISOString());
  expect(stopped.state.stop_reason).toBe('owner verbal stop');
  expect(stopped.state.last_advisor_tick_at).toBe(t1.toISOString());

  const t3 = new Date('2026-11-27T12:00:00.000Z');
  const afterStopTick = recordAutopilotAdvisorTick({ repo_root: repo, now: t3 });
  expect(afterStopTick.state.enabled).toBe(false);
  expect(afterStopTick.state.activated_at).toBe(t0.toISOString());
  expect(afterStopTick.state.activated_by).toBe(AUTOPILOT_LOCAL_AUTHORITY);
  expect(afterStopTick.state.stopped_at).toBe(t2.toISOString());
  expect(afterStopTick.state.stop_reason).toBe('owner verbal stop');
  expect(afterStopTick.state.last_advisor_tick_at).toBe(t3.toISOString());
  expect(readAutopilotState(repo).state).toEqual(afterStopTick.state);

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

test.each([20, 14])('advisor timer handles a worker drop %i minutes after the last tick', async (elapsed) => {
  const repo = createTempGitRepo();
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const startedAt = Date.parse('2026-11-27T10:00:00.000Z');
  let clock = startedAt;
  let workers = Array.from({ length: 5 }, (_, index) => fakeAdvisorTerminal(`t2${index}`, 'working', 'worker'));
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, now: new Date(clock) });
  recordAutopilotAdvisorTick({ repo_root: repo, now: new Date(clock) });
  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle'), ...workers] }),
      isAdvisorInReset: () => false,
    },
  });

  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clock = startedAt + 20 * 60_000;
  workers = workers.slice(1);
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent[0]?.text).toContain('[rh-notice] advisor-plan 1186405141');
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe(new Date(clock).toISOString());

  clock += elapsed * 60_000;
  workers = workers.slice(1);
  const duringCooldown = await tick(new Date(clock));
  expect(duringCooldown.outcome).toBe(elapsed < 15 ? 'skipped' : 'sent');
  expect(sent).toHaveLength(elapsed < 15 ? 1 : 2);
  if (elapsed < 15) {
    // Worker drop during cooldown preserves earlyTickAtMs = earliest and triggers once cooldown expires (#3794).
    expect(duringCooldown).toMatchObject({ reason: 'not_due', next_due_ms: (15 - elapsed) * 60_000 });
    clock += (15 - elapsed) * 60_000;
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent).toHaveLength(2);
  }
});

test('advisor timer rechecks quota and seat settings at the regular deadline after a deferred early tick', async () => {
  const repo = createTempGitRepo();
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const startedAt = Date.parse('2026-11-27T10:00:00.000Z');
  const resetMs = startedAt + 4 * 3_600_000;
  let clock = startedAt;
  let creditMode: 'off' | 'all' = 'off';
  let workers = Array.from({ length: 5 }, (_, index) => fakeAdvisorTerminal(`t2${index}`, 'working', 'worker'));
  const advisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'codex' as const, model: 'gpt-6.2-sol', effort: 'high', advisor_model: null };
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, now: new Date(clock) });
  recordAutopilotAdvisorTick({ repo_root: repo, now: new Date(clock) });
  const tick = advisorTimerTicker({
    repository_id: 1186405141, repo_root: repo, host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([], clock),
      readSeats: () => ({ seats: { ...DEFAULT_SEATS_CONFIG, advisor, routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: creditMode } }, overrides: {} }),
      readQuota: () => exhaustedCodexQuotaReport(clock, resetMs),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle'), ...workers] }),
      isAdvisorInReset: () => false,
    },
  });

  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clock = startedAt + 20 * 60_000;
  workers = workers.slice(1);
  expect(await tick(new Date(clock))).toMatchObject({
    outcome: 'skipped', reason: 'advisor_quota_exhausted', next_due_ms: 40 * 60_000,
  });
  expect(sent).toHaveLength(0);
  creditMode = 'all';
  clock = startedAt + 60 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe(new Date(clock).toISOString());
});

test('advisor timer skips scheduled ticks with auto-pilot off (keeps event wakes), runs cadence_minutes when on, resolves advisor dynamically, skips busy/resetting/absent/ambiguous advisor, and stays event-only after stop (#3762, #3828)', async () => {
  const repo = createTempGitRepo();
  const home = tmpWorkspace('rh-autopilot-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const queriedRepos: string[] = [];
  let terminals: BoardSeatTerminalReadV1[] = [fakeAdvisorTerminal('t10', 'idle')];
  let advisorInReset = false;
  let openParents: readonly number[] = [];

  let clock = Date.parse('2026-11-27T10:00:00.000Z');
  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents(openParents, clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: repoId => {
        queriedRepos.push(repoId);
        return { status: 'observed', terminals };
      },
      isAdvisorInReset: () => advisorInReset,
    },
  });

  const runCycle = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick,
    log_path: logPath,
    now: () => new Date(clock),
    sleep: async () => {},
  });

  // 1. Auto-pilot OFF, no autopilot.json, no events: no scheduled plan tick runs (even past 120m), no hc query, no log spam.
  expect(advisorTickCadenceMinutes(readAutopilotState(repo).state)).toBeNull();
  expect(await runCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sent).toHaveLength(0);
  expect(queriedRepos).toEqual([]);
  expect(existsSync(logPath)).toBe(false);

  // An event wake while OFF delivers one [rh-advisor-timer] tick, writes stamp, and keeps enabled: false.
  expect(await tick(new Date(clock), 'issue_changed')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe('t10');
  expect(sent[0]!.text).toContain('[rh-advisor-timer]');
  expect(sent[0]!.text).toContain('parents=none');
  expect(sent[0]!.text).toContain('mode=event');
  expect(sent[0]!.text).toContain('Ready to dispatch');
  expect(sent[0]!.text).toContain('orch-adv dual sign-off');
  expect(sent[0]!.text).not.toContain('owner approval needed');
  expect(sent[0]!.text).not.toContain('/tmp/repo-harness-advisor/plans/');
  expect(sent[0]!.text).toContain('Blocked');
  expect(sent[0]!.text).toContain('Ready to review or merge');
  expect(sent[0]!.text).toContain('Needs the owner');
  expect(sent[0]!.text).toContain('[rh-notice] advisor-plan 1186405141 <comment-url>');
  expect(sent[0]!.text).toContain('If nothing can start');
  expect(sent[0]!.text).toContain('starts no unattended dispatch or merge');
  expect(sent[0]!.text).not.toContain('target_workers');
  expect(sent[0]!.text).not.toContain('council default max');
  expect(readAutopilotState(repo).state).toMatchObject({
    enabled: false,
    activated_at: null,
    activated_by: null,
    last_advisor_tick_at: '2026-11-27T10:00:00.000Z',
  });

  // rh autopilot status works after the OFF event tick and still reports OFF.
  const statusAfterOffTick = await runAutopilotCli(['autopilot', 'status', '--json'], {
    cwd: () => repo, now: () => new Date(clock), readParked: () => [],
  });
  expect(statusAfterOffTick.exitCode).toBe(0);
  expect(JSON.parse(statusAfterOffTick.stdout)).toMatchObject({
    enabled: false,
    state_exists: true,
    activated_at: null,
    last_advisor_tick_at: '2026-11-27T10:00:00.000Z',
    last_dispatch_at: null,
    latest_skip_reason: null,
    latest_skip_at: null,
  });

  // 2. No scheduled tick fires while OFF even past 120 minutes (no hc query).
  queriedRepos.length = 0;
  clock = Date.parse('2026-11-27T12:05:00.000Z');
  expect(await runCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sent).toHaveLength(1);
  expect(queriedRepos).toEqual([]);

  // 3. Enable auto-pilot (60m cadence). The timer samples seats before the first scheduled tick.
  clock = Date.parse('2026-11-27T10:45:00.000Z');
  openParents = [3581];
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  await runCycle();
  expect(sent).toHaveLength(1);
  expect(queriedRepos).toEqual(['1186405141']);

  // 11:00: due, advisor working -> skipped (advisor_busy), stamp unchanged.
  clock = Date.parse('2026-11-27T11:00:00.000Z');
  terminals = [fakeAdvisorTerminal('t10', 'working')];
  await runCycle();
  expect(sent).toHaveLength(1);
  expect(queriedRepos).toEqual(['1186405141', '1186405141']);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T10:00:00.000Z');

  // 11:15 (after 15m defer): advisor blocked -> skipped (advisor_busy).
  clock += 15 * 60_000;
  terminals = [fakeAdvisorTerminal('t10', 'blocked')];
  await runCycle();
  expect(sent).toHaveLength(1);

  // 11:30: advisor status null -> skipped (advisor_status_unknown).
  clock += 15 * 60_000;
  terminals = [fakeAdvisorTerminal('t10', null)];
  await runCycle();
  expect(sent).toHaveLength(1);

  // 11:45: advisor idle, open reset -> skipped (advisor_in_reset).
  clock += 15 * 60_000;
  terminals = [fakeAdvisorTerminal('t10', 'idle')];
  advisorInReset = true;
  await runCycle();
  expect(sent).toHaveLength(1);

  // 12:00: no live advisor -> skipped (advisor_seat_absent).
  clock += 15 * 60_000;
  advisorInReset = false;
  terminals = [];
  await runCycle();
  // 12:15: two live advisors -> skipped (advisor_seat_ambiguous).
  clock += 15 * 60_000;
  terminals = [fakeAdvisorTerminal('t10', 'idle'), fakeAdvisorTerminal('t11', 'idle')];
  await runCycle();
  expect(sent).toHaveLength(1);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T10:00:00.000Z');

  // 12:30: advisor moved to new address t99 (done) -> dynamic label resolution sends auto-pilot ON message!
  clock += 15 * 60_000;
  terminals = [
    fakeAdvisorTerminal('t10', 'idle', 'advisor', 'finished'),
    fakeAdvisorTerminal('t99', 'done', 'advisor', 'live'),
    fakeAdvisorTerminal('t4cc', 'idle', 'orchestrator', 'live'),
  ];
  await runCycle();
  expect(sent).toHaveLength(2);
  expect(sent[1]!.terminal).toBe('t99');
  expect(sent[1]!.text).toContain('[rh-autopilot]');
  expect(sent[1]!.text).toContain('parents=#3581');
  expect(sent[1]!.text).toContain('target_workers=5');
  expect(sent[1]!.text).toContain('council default max 1');
  expect(sent[1]!.text).toContain('[rh-notice] advisor-plan 1186405141 <comment-url>');
  expect(sent[1]!.text).not.toContain('/tmp/repo-harness-advisor/plans/');
  expect(sent[1]!.text).not.toContain('advisor-plan #3581');
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T12:30:00.000Z');

  // 4. Stop auto-pilot at 13:00: no scheduled plan tick fires even at 14:30 (+120m), keeping OFF state intact.
  clock = Date.parse('2026-11-27T13:00:00.000Z');
  stopAutopilot({ repo_root: repo, reason: 'done', now: new Date(clock) });
  clock = Date.parse('2026-11-27T13:30:00.000Z');
  expect(await runCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sent).toHaveLength(2);
  clock = Date.parse('2026-11-27T14:30:00.000Z');
  expect(await runCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sent).toHaveLength(2);
  expect(readAutopilotState(repo).state).toMatchObject({
    enabled: false,
    stop_reason: 'done',
    last_advisor_tick_at: '2026-11-27T12:30:00.000Z',
  });

  // Verify timer log recorded every non-not_due, non-autopilot_off cycle outcome.
  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.map(record => [record.outcome, record.reason, record.terminal])).toEqual([
    ['skipped', 'advisor_busy', 't10'],
    ['skipped', 'advisor_busy', 't10'],
    ['skipped', 'advisor_status_unknown', 't10'],
    ['skipped', 'advisor_in_reset', 't10'],
    ['skipped', 'advisor_seat_absent', null],
    ['skipped', 'advisor_seat_ambiguous', null],
    ['sent', null, 't99'],
  ]);
});

test('advisor timer cadence fires on schedule, mid-sleep auto-pilot start and cadence change take effect within AUTOPILOT_STATE_REFRESH_MS, and busy advisor retries after 15m (#3762)', async () => {
  const repo = createTempGitRepo();
  const home = tmpWorkspace('rh-autopilot-cadence-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const tickTimes: string[] = [];

  let clock = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 20, now: new Date(clock) });

  const statePath = autopilotStatePath(repo);
  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotStateAtPath(statePath),
      recordTick: now => {
        tickTimes.push(now.toISOString());
        return recordAutopilotAdvisorTick({ repo_root: repo, now });
      },
      readParents: () => fakeParents([3581], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t42', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });

  // Run cycles from 10:00 to 11:00: immediate first tick at 10:00, then 10:20, 10:40, 11:00; every sleep <= AUTOPILOT_STATE_REFRESH_MS.
  const slept: number[] = [];
  const end = Date.parse('2026-11-27T11:00:30.000Z');
  while (clock < end) {
    await runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick,
      log_path: logPath,
      now: () => new Date(clock),
      sleep: async ms => { slept.push(ms); clock += ms; },
    });
  }
  expect(tickTimes).toEqual([
    '2026-11-27T10:00:00.000Z',
    '2026-11-27T10:20:00.000Z',
    '2026-11-27T10:40:00.000Z',
    '2026-11-27T11:00:00.000Z',
  ]);
  expect(slept.every(step => step > 0 && step <= AUTOPILOT_STATE_REFRESH_MS)).toBe(true);

  // Turning auto-pilot ON while sleeping in OFF mode takes effect within one AUTOPILOT_STATE_REFRESH_MS refresh interval.
  const toggleRepo = createTempGitRepo('rh-autopilot-midstart-');
  const toggleSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const toggleTimes: string[] = [];
  let toggleClock = Date.parse('2026-11-27T10:00:00.000Z');
  const toggleStatePath = autopilotStatePath(toggleRepo);
  const toggleTick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: toggleRepo,
    host: fakeTimerHost(toggleSent),
    ports: {
      readState: () => readAutopilotStateAtPath(toggleStatePath),
      recordTick: now => {
        toggleTimes.push(now.toISOString());
        return recordAutopilotAdvisorTick({ repo_root: toggleRepo, now });
      },
      readParents: () => fakeParents([3581], toggleClock),
      readSeats,
      readQuota: () => healthyQuotaReport(toggleClock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t81', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  let enabledAt1001 = false;
  let shortenedAt1002 = false;
  const toggleLimit = Date.parse('2026-11-27T10:05:00.000Z');
  while (toggleClock < toggleLimit) {
    await runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick: toggleTick,
      log_path: logPath,
      now: () => new Date(toggleClock),
      sleep: async ms => {
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(AUTOPILOT_STATE_REFRESH_MS);
        toggleClock += ms;
        if (!enabledAt1001 && toggleClock >= Date.parse('2026-11-27T10:01:00.000Z')) {
          enabledAt1001 = true;
          startAutopilot({ repo_root: toggleRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(toggleClock) });
        }
        if (!shortenedAt1002 && toggleClock >= Date.parse('2026-11-27T10:02:00.000Z')) {
          shortenedAt1002 = true;
          // 2m cadence from first ON tick (10:01) is due at 10:03 -> fires on the next refresh wake.
          startAutopilot({ repo_root: toggleRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 2, now: new Date(toggleClock) });
        }
      },
    });
  }
  expect(toggleTimes.slice(0, 2)).toEqual([
    '2026-11-27T10:01:00.000Z',
    '2026-11-27T10:03:00.000Z',
  ]);

  // Busy advisor defers and retries after 15m once idle.
  const deferRepo = createTempGitRepo('rh-autopilot-defer-');
  const deferSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let deferClock = Date.parse('2026-11-27T11:00:00.000Z');
  startAutopilot({ repo_root: deferRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(deferClock) });
  let advisorStatus: string = 'working';
  const deferStatePath = autopilotStatePath(deferRepo);
  const deferTicker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: deferRepo,
    host: fakeTimerHost(deferSent),
    ports: {
      readState: () => readAutopilotStateAtPath(deferStatePath),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: deferRepo, now }),
      readParents: () => fakeParents([3581], deferClock),
      readSeats,
      readQuota: () => healthyQuotaReport(deferClock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t77', advisorStatus)] }),
      isAdvisorInReset: () => false,
    },
  });
  while (deferClock <= Date.parse('2026-11-27T11:20:00.000Z')) {
    await runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick: deferTicker,
      log_path: logPath,
      now: () => new Date(deferClock),
      sleep: async ms => {
        deferClock += ms;
        if (deferClock >= Date.parse('2026-11-27T11:15:00.000Z')) advisorStatus = 'idle';
      },
    });
  }
  expect(deferSent).toHaveLength(1);
  expect(deferSent[0]!.terminal).toBe('t77');
  expect(readAutopilotState(deferRepo).state.last_advisor_tick_at).toBe('2026-11-27T11:15:00.000Z');
});

test('CLI rh autopilot start|stop|status handles cadence, stop reason, JSON/text output, and parked list', async () => {
  const repo = createTempGitRepo();
  let clock = new Date('2026-11-27T12:00:00.000Z');
  let openItems: { number: number; comments: number; pull_request?: object }[] = [];
  const parked = renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Confirm I1 scope' });
  const entry = (body: string, at: string) => ({ html_url: `https://github.com/o/r/issues/1#issuecomment-${Date.parse(at)}`,
    created_at: at, author_association: 'OWNER', body });
  const hold = entry(parked, '2026-11-27T12:01:00Z');
  const release = entry(renderMergeHoldReleaseComment({ reason: 'Decided' }), '2026-11-27T12:02:00Z');
  const ensureCalls: string[] = [];
  const ports: AutopilotCommandPorts = {
    cwd: () => repo,
    now: () => clock,
    ensureAdvisorTimer: root => {
      ensureCalls.push(root);
      return { address: 't91', started: true };
    },
    readParked: repo_root => readParkedItems({ repo_root, gh_runner: args => {
    const path = args.at(-1);
    if (path === 'repos/{owner}/{repo}/issues?state=open&per_page=100') return { status: 0, stdout: JSON.stringify([openItems]) };
    if (/^repos\/\{owner\}\/\{repo\}\/issues\/3590\/comments\?per_page=\d+&page=1$/u.test(path ?? '')) return { status: 0, stdout: JSON.stringify([hold]) };
    if (/^repos\/\{owner\}\/\{repo\}\/issues\/3591\/comments\?per_page=\d+&page=1$/u.test(path ?? '')) return { status: 0, stdout: JSON.stringify([hold, release]) };
    throw new Error(`unexpected gh query: ${path}`);
  } }) };

  const initialJson = await runAutopilotCli(['autopilot', 'status', '--json'], ports);
  expect(initialJson.exitCode).toBe(0);
  expect(ensureCalls).toEqual([]);
  expect(JSON.parse(initialJson.stdout)).toMatchObject({
    protocol: AUTOPILOT_PROTOCOL,
    kind: AUTOPILOT_STATUS_KIND,
    state_exists: false,
    enabled: false,
    activated_at: null,
    last_advisor_tick_at: null,
    parked: [],
  });

  const badCadence = await runAutopilotCli(['autopilot', 'start', '--cadence', '0'], ports);
  expect(badCadence.exitCode).toBe(2);
  expect(ensureCalls).toEqual([]);
  expect(JSON.parse(badCadence.stderr)).toMatchObject({ ok: false, error: 'autopilot_invalid_option' });

  const started = await runAutopilotCli(['autopilot', 'start', '--cadence', '45', '--json'], ports);
  expect(started.exitCode).toBe(0);
  expect(ensureCalls).toEqual([repo]);
  expect(JSON.parse(started.stdout)).toMatchObject({
    enabled: true,
    activated_at: '2026-11-27T12:00:00.000Z',
    activated_by: AUTOPILOT_LOCAL_AUTHORITY,
    cadence_minutes: 45,
    target_parallel_workers: 5,
    target_parallel_ci: 5,
    parked: [],
  });

  openItems = [{ number: 3590, comments: 1, pull_request: {} }, { number: 3591, comments: 2 }];
  const statusText = await runAutopilotCli(['autopilot', 'status'], ports);
  expect(statusText.exitCode).toBe(0);
  expect(statusText.stdout).toContain('Auto-pilot: ON (owner_local)');
  expect(statusText.stdout).toContain('Activated at: 2026-11-27T12:00:00.000Z');
  expect(statusText.stdout).toContain('Last advisor tick: none');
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
  expect(ensureCalls).toEqual([repo]);
  expect(JSON.parse(stopped.stdout)).toMatchObject({
    enabled: false,
    stopped_at: '2026-11-27T13:00:00.000Z',
    stop_reason: 'manual check',
  });

  // Single formatter check: board-SSOT plan comments + pointer notices + standalone auto-intake without /tmp plan files or "owner approval needed".
  const offMsg = formatAdvisorTimerTickMessage({
    repository_id: 42,
    repository: 'aimpact-inc/repo-harness',
    parents: [],
    now: clock,
    state: readAutopilotState(repo).state,
  });
  expect(offMsg).not.toContain('\n');
  expect(offMsg).toContain('parents=none');
  expect(offMsg).toContain('repo-harness.repository=42');
  expect(offMsg).toContain('GitHub Board is the single source of truth');
  expect(offMsg).toContain('typed comments');
  expect(offMsg).toContain('write no local plan file');
  expect(offMsg).toContain('[rh-notice] advisor-plan 42 <comment-url>');
  expect(offMsg).toContain('orch-adv dual sign-off');
  expect(offMsg).toContain('target check of `advisor.md` §1');
  expect(offMsg).toContain('send nothing when it fails');
  expect(offMsg).not.toContain('--if idle');
  expect(offMsg).not.toContain('/tmp/repo-harness-advisor/plans/');
  expect(offMsg).not.toContain('owner approval needed');
  expect(offMsg).toContain('Ready to dispatch');
  expect(offMsg).toContain('Blocked');
  expect(offMsg).toContain('Ready to review or merge');
  expect(offMsg).toContain('Needs the owner');
  expect(offMsg).toContain('starts no unattended dispatch or merge');
  expect(offMsg).not.toContain('target_workers');
  expect(offMsg).not.toContain('council default max');

  const onState = startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 45, now: clock }).state;
  const onMsg = formatAdvisorTimerTickMessage({
    repository_id: 42,
    repository: 'aimpact-inc/repo-harness',
    parents: [3581, 3763],
    now: clock,
    state: onState,
  });
  expect(onMsg).not.toContain('\n');
  expect(onMsg).toContain('parents=#3581, #3763');
  expect(onMsg).toContain('cadence=45m');
  expect(onMsg).toContain('target_workers=5');
  expect(onMsg).toContain('council default max 1');
  expect(onMsg).toContain('GitHub Board is the single source of truth');
  expect(onMsg).toContain('[rh-notice] advisor-plan 42 <comment-url>');
  expect(onMsg).toContain('orch-adv dual sign-off');
  expect(onMsg).toContain('target check of `advisor.md` §1');
  expect(onMsg).toContain('send nothing when it fails');
  expect(onMsg).not.toContain('--if idle');
  expect(onMsg).not.toContain('/tmp/repo-harness-advisor/plans/');
  expect(onMsg).not.toContain('owner approval needed');
});

test('failed board parents, quota, or state read does not stop the advisor timer, sleeps boundedly, sends nothing, and a later good read sends (#3762)', async () => {
  const repo = createTempGitRepo('rh-autopilot-failures-');
  const home = tmpWorkspace('rh-autopilot-failures-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let parentsMode: 'fail' | 'ok' = 'fail';
  let quotaMode: 'throw' | 'stale' | 'ok' = 'ok';
  let parentsReads = 0;
  let quotaReads = 0;
  let seatQueries = 0;

  let clock = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 1, now: new Date(clock) });
  const statePath = autopilotStatePath(repo);

  const ticker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotStateAtPath(statePath),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => {
        parentsReads += 1;
        if (parentsMode === 'fail') throw new BoardParentsError('parents_github_failed', 'gh api graphql failed: HTTP 503');
        return fakeParents([3581], clock);
      },
      readSeats,
      readQuota: () => {
        quotaReads += 1;
        if (quotaMode === 'throw') throw new Error('quota backend offline');
        return quotaMode === 'stale' ? staleClaudeQuotaReport(clock) : healthyQuotaReport(clock);
      },
      seatTerminals: () => {
        seatQueries += 1;
        return { status: 'observed', terminals: [fakeAdvisorTerminal('t55', 'idle')] };
      },
      isAdvisorInReset: () => false,
    },
  });

  const slept: number[] = [];
  const stepCycle = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick: ticker,
    log_path: logPath,
    now: () => new Date(clock),
    sleep: async ms => { slept.push(ms); clock += ms; },
  });

  // 1. Failed board parents read: logs board_unavailable, sends nothing, skips quota/hc, sleeps boundedly, does not spam during defer.
  expect(await stepCycle()).toMatchObject({ outcome: 'skipped', reason: 'board_unavailable' });
  expect(sent).toEqual([]);
  expect(quotaReads).toBe(0);
  expect(seatQueries).toBe(0);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();
  // Next wakeup at +30s (within 1m defer): returns not_due without re-reading gh.
  expect(await stepCycle()).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(parentsReads).toBe(1);

  // 2. Parents recovers at +60s, quota throws -> logs quota_unavailable, sends nothing, sleeps boundedly.
  parentsMode = 'ok';
  quotaMode = 'throw';
  expect(await stepCycle()).toMatchObject({ outcome: 'skipped', reason: 'quota_unavailable' });
  expect(sent).toEqual([]);
  expect(seatQueries).toBe(0);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();

  // 3. Stale quota at next retry (+60s) -> logs quota_unknown, sends nothing, sleeps boundedly.
  quotaMode = 'stale';
  expect(await stepCycle()).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(await stepCycle()).toMatchObject({ outcome: 'skipped', reason: 'quota_unknown' });
  expect(sent).toEqual([]);
  expect(seatQueries).toBe(0);

  // 4. Corrupt autopilot.json -> logs AutopilotError without throwing out of loop, sleeps AUTOPILOT_STATE_REFRESH_MS.
  const savedState = readFileSync(statePath, 'utf8');
  writeFileSync(statePath, '{not json', { mode: 0o600 });
  const beforeErrorSleep = slept.length;
  expect(await stepCycle()).toMatchObject({ outcome: 'error', reason: 'autopilot_invalid_state' });
  expect(slept[beforeErrorSleep]).toBe(AUTOPILOT_STATE_REFRESH_MS);
  expect(sent).toEqual([]);

  // 5. Restore autopilot.json and healthy quota -> retries at defer end and sends!
  writeFileSync(statePath, savedState, { mode: 0o600 });
  quotaMode = 'ok';
  expect(await stepCycle()).toMatchObject({ outcome: 'sent', terminal: 't55' });
  expect(sent).toHaveLength(1);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).not.toBeNull();
  expect(slept.every(ms => ms > 0 && ms <= AUTOPILOT_STATE_REFRESH_MS)).toBe(true);

  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.map(record => [record.outcome, record.reason])).toEqual([
    ['skipped', 'board_unavailable'],
    ['skipped', 'quota_unavailable'],
    ['skipped', 'quota_unknown'],
    ['error', 'autopilot_invalid_state'],
    ['sent', null],
  ]);
});

test('unknown native agy quota permits advisor ticks when Claude and ChatGPT quotas are known', async () => {
  const repo = createTempGitRepo('rh-autopilot-agy-unknown-');
  const home = tmpWorkspace('rh-autopilot-agy-unknown-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];

  let clock = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 1, now: new Date(clock) });
  clock += 60_000;

  const agyUnknown = [
    unknownQuotaReading('agy_gemini', AGY_QUOTA_DISABLED_REASON),
    unknownQuotaReading('agy_other', AGY_QUOTA_DISABLED_REASON),
  ];
  const healthyWithAgy = (nowMs: number): QuotaReport => {
    const base = healthyQuotaReport(nowMs);
    const agy = buildQuotaReport(agyUnknown, nowMs).accounts;
    return { ...base, accounts: [...base.accounts, ...agy] };
  };
  const unknownChatgptWithAgy = (nowMs: number): QuotaReport => {
    const base = healthyQuotaReport(nowMs);
    const unknownChatgpt = buildQuotaReport([unknownQuotaReading('chatgpt', 'codex not on PATH')], nowMs).accounts[0]!;
    const agy = buildQuotaReport(agyUnknown, nowMs).accounts;
    return { ...base, accounts: [base.accounts[0]!, unknownChatgpt, ...agy] };
  };
  const unknownClaudeWithAgy = (nowMs: number): QuotaReport => {
    const base = staleClaudeQuotaReport(nowMs);
    const agy = buildQuotaReport(agyUnknown, nowMs).accounts;
    return { ...base, accounts: [...base.accounts, ...agy] };
  };

  let currentReport: (nowMs: number) => QuotaReport = nowMs => buildQuotaReport(agyUnknown, nowMs);
  const ticker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([3581], clock),
      readSeats,
      readQuota: () => currentReport(clock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t82', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });

  const runOnce = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick: ticker,
    log_path: logPath,
    now: () => new Date(clock),
    sleep: async () => {},
  });

  // 1. A report with only unknown agy accounts has no readable accounts.
  await runOnce();
  expect(sent).toEqual([]);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();

  // 2. An unknown required account still stops the tick.
  currentReport = unknownClaudeWithAgy;
  clock += 60_000;
  await runOnce();
  currentReport = unknownChatgptWithAgy;
  clock += 60_000;
  await runOnce();
  expect(sent).toEqual([]);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();

  // 3. Known Claude and ChatGPT quotas allow the tick while both agy accounts are unknown.
  currentReport = healthyWithAgy;
  clock += 60_000;
  await runOnce();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe('t82');
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T10:04:00.000Z');

  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.map(record => [record.outcome, record.reason, record.detail])).toEqual([
    ['skipped', 'quota_unknown', 'quota report has no readable accounts'],
    ['skipped', 'quota_unknown', 'required quota unknown (claude: reading older than 30 min)'],
    ['skipped', 'quota_unknown', 'required quota unknown (chatgpt: codex not on PATH)'],
    ['sent', null, null],
  ]);
});

test('startAdvisorTimer deduplicates sequential and concurrent starts under the git-common-dir lock, and advisorTimerTerminalRepository checks the service label (#3762)', async () => {
  const repo = createTempGitRepo('rh-advisor-timer-start-');
  let liveTimer: { readonly address: string; readonly state: 'live' | 'finished'; readonly repository: string | null } | null = null;
  let starts = 0;
  const host: AdvisorTimerHostPortsV1 = {
    ownTerminal: () => ({ status: 'observed', address: 't91', state: 'live', repository: '1186405141' }),
    timers: () => ({ status: 'observed', timers: liveTimer === null ? [] : [liveTimer] }),
    liveOrchestratorRepositories: () => ({ status: 'observed', repositories: [] }),
    startTimer: (repository) => {
      starts += 1;
      liveTimer = { address: `t${90 + starts}`, state: 'live', repository: String(repository) };
      return { status: 'started', address: liveTimer.address };
    },
    send: () => ({ status: 'sent' }),
  };

  expect(advisorTimerTerminalRepository(host)).toBe(1186405141);
  expect(() => advisorTimerTerminalRepository({
    ...host,
    ownTerminal: () => ({ status: 'failed', reason: 'not_advisor_timer', detail: 'no service label' }),
  })).toThrow(AdvisorTimerError);

  expect(startAdvisorTimer({ repository_id: 1186405141, repo_root: repo, cli: ['bun', 'cli.ts'], host })).toEqual({ address: 't91', started: true });
  expect(startAdvisorTimer({ repository_id: 1186405141, repo_root: repo, cli: ['bun', 'cli.ts'], host })).toEqual({ address: 't91', started: false });
  expect(starts).toBe(1);

  // Concurrent CLI starts against an isolated fake hc: exclusive directory lock serializes check+start to one live timer.
  const bin = join(repo, '.fake-bin');
  mkdirSync(bin, { recursive: true });
  const hcState = join(repo, '.fake-hc-state.json');
  const hcRuns = join(repo, '.fake-hc-runs.log');
  writeFileSync(hcState, JSON.stringify({ live: false }));
  const fakeHc = join(bin, 'hc');
  writeFileSync(fakeHc, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(hcState)};
const runsPath = ${JSON.stringify(hcRuns)};
const sub = process.argv[2];
const args = process.argv.slice(3);
const state = JSON.parse(readFileSync(statePath, 'utf8'));
if (sub === 'ls') {
  const isTimer = args.includes('repo-harness.service=advisor-timer');
  const terminals = isTimer && state.live ? [{ address: 't501', name: null, state: 'live', agent: null }] : [];
  console.log(JSON.stringify({ terminals }));
  process.exit(0);
}
if (sub === 'connect') {
  const req = JSON.parse(readFileSync(0, 'utf8').trim());
  const isTimer = req.params?.labels?.['repo-harness.service'] === 'advisor-timer';
  const terminals = isTimer && state.live ? [{
    address: 't501', name: null, state: 'live', turn: 0, pid: 1, foreground: null, reason: null, status: null,
    labels: { 'repo-harness.service': 'advisor-timer', 'repo-harness.repository': '1186405141' },
  }] : [];
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals } }));
  process.exit(0);
}
if (sub === 'get') {
  console.log(JSON.stringify({
    address: 't501', name: null, state: 'live', turn: 0, pid: 1, foreground: null, reason: null, status: null,
    labels: { 'repo-harness.service': 'advisor-timer', 'repo-harness.repository': '1186405141' },
  }));
  process.exit(0);
}
if (sub === 'run') {
  appendFileSync(runsPath, args.join(' ') + '\\n');
  writeFileSync(statePath, JSON.stringify({ live: true }));
  console.log(JSON.stringify({ address: 't501', name: null, state: 'live' }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeHc, 0o755);

  const cli = join(import.meta.dir, '../src/cli/index.ts');
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
  const spawnStart = () => {
    const proc = Bun.spawn([process.execPath, cli, 'board', 'advisor-timer', 'start', '--repository', '1186405141'], {
      cwd: repo, env, stdout: 'pipe', stderr: 'pipe',
    });
    return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      .then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
  };
  const [first, second] = await Promise.all([spawnStart(), spawnStart()]);
  expect(first.code, first.stderr).toBe(0);
  expect(second.code, second.stderr).toBe(0);
  const runLines = readFileSync(hcRuns, 'utf8').split('\n').filter(Boolean);
  expect(runLines).toHaveLength(1);
  expect(runLines[0]).toContain('repo-harness.service=advisor-timer');
  expect(runLines[0]).toContain('repo-harness.repository=1186405141');
  expect(runLines[0]).toContain(`${process.execPath} --no-env-file --config=${devNull} ${cli} board advisor-timer --watch`);
  const outputs = [first.stdout.trim(), second.stdout.trim()].sort();
  expect(outputs).toEqual([
    'Already live: the advisor timer of repository 1186405141 in hc terminal t501.',
    'Started the advisor timer of repository 1186405141 in hc terminal t501.',
  ]);
});

test('attention watcher sends no advisor tick (#3762)', async () => {
  const repo = createTempGitRepo('rh-attention-no-tick-');
  const home = tmpWorkspace('rh-attention-no-tick-home-');
  cleanupPaths.push(home);
  const logPath = attentionLogPath(1186405141, 3581, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const now = new Date('2026-11-27T11:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 1, now: new Date('2026-11-27T10:00:00.000Z') });

  await runAttentionWindow({
    parent: 3581,
    deliver: true,
    log_path: logPath,
    collect: () => minimalBoard(now, {
      status: 'observed',
      terminals: [{
        address: 't10', name: 'rh-adv', agent: 'claude', state: 'live', status: 'idle',
        status_kind: null, status_msg: null, status_ms: null, turn: 1, where: null, branch: null,
        seat_status: 'observed', seat: 'advisor', issue: null, pr: null,
      }],
    }),
    host: fakeAttentionHost(sent),
    now: () => now,
    sleep: async () => {},
  });

  expect(sent).toEqual([]);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();
});

test('auto-pilot attention watcher preserves unreported A22 age across <5m wakes, retries live collect alerts, seeds disjoint R9, and does not flush working advisor on worker events (#3796)', async () => {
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
  const boardWith = (offsetMin: number, advisorStatus: string, pullRequests: readonly BoardPullRequestV1[] = []): BoardV1 => {
    const at = new Date(startMs + offsetMin * min);
    const terminals: BoardTerminalV1[] = [
      { address: 't1', name: null, agent: 'claude', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: startMs, turn: 1, where: 'repo-harness / #3581', branch: null, seat_status: 'observed', seat: 'worker', issue: null, pr: null },
      { address: 't3', name: null, agent: 'claude', state: 'live', status: null, status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #3581', branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null },
      { address: 't9', name: null, agent: 'claude', state: 'live', status: advisorStatus, status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #3581', branch: null, seat_status: 'observed', seat: 'advisor', issue: null, pr: null },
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
    .toMatchObject([{ rule: 'R9', route: 'advisor', pull_requests: [4002, 4003] }]);
  const r9PrefixConflict = boardWith(0, 'working', [
    makePr(4004, ['docs/topic']),
    makePr(4005, ['docs/topic/chapter.md']),
  ]);
  expect(evaluateBoardAttention(r9PrefixConflict).findings.filter(finding => finding.rule === 'R9')).toEqual([]);

  // 1b. Reported-working A22 requires >5m unchanged observation age even when status_ms is already >5m old (1s apart does not fire).
  const workingSince = startMs - 6 * min;
  const workingOrchBoard = (offsetMs: number): BoardV1 => {
    const base = boardWith(0, 'idle');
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
    .toMatchObject([{ rule: 'A22', route: 'advisor', terminals: ['t3'] }]);

  // 2. Unrelated worker event wakes early without flushing queued R9 to working advisor t9; fresh read when advisor is idle delivers.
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

  // 3. Frequent 3m polls preserve unreported orchestrator A22 age from t=0m so A22 delivers to idle advisor t9 at 6m and persists at 9m.
  const b3 = boardWith(3, 'idle');
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b3, host, now: () => new Date(startMs + 3 * min), sleep: async () => {} });
  previous = b3;
  expect(sent).toEqual([]);

  const b6 = boardWith(6, 'idle');
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b6, host, now: () => new Date(startMs + 6 * min), sleep: async () => {} });
  previous = b6;
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ terminal: 't9' });
  expect(sent[0]!.text).toContain('P1 A22: orchestrator t3');

  const b9 = boardWith(9, 'idle');
  sentSlots = await runAttentionWindow({ parent: 3581, deliver: true, log_path: logPath, previous, sent: sentSlots, collect: () => b9, host, now: () => new Date(startMs + 9 * min), sleep: async () => {} });
  previous = b9;
  expect(sentSlots.get('advisor t9')?.size).toBe(1);

  // 4. Consecutive collect failures at attempt 3 with no live seats stay unnotified until live advisor t9 appears on attempt 4, then deliver once without spamming on attempt 5,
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
    expect(sent).toHaveLength(1);
    liveSeats = [fakeAdvisorTerminal('t9', 'idle', 'advisor')];
    await runFail(); // 4: live advisor t9 available -> delivers once
    expect(sent).toHaveLength(2);
    expect(sent[1]!.terminal).toBe('t9');
    expect(sent[1]!.text).toContain('P1 watcher-collect-error #3581');
    await runFail(); // 5: already notified -> no duplicate send
    expect(sent).toHaveLength(2);
  } finally {
    stderr.mockRestore();
  }
});

test('advisor timer prevents double sends across concurrent timers, reclaims a dead-process send lock, and remembers confirmed sends on stamp failure (#3762)', async () => {
  // 1. Two timers due at the same time on one repository send one message total.
  const repo = createTempGitRepo('rh-advisor-timer-nodouble-');
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const now = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  let releaseQuota!: () => void;
  let quotaEntered!: () => void;
  const entered = new Promise<void>(resolve => { quotaEntered = resolve; });
  const gate = new Promise<void>(resolve => { releaseQuota = resolve; });

  const makeTicker = (waitForGate: boolean) => advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: repo, now: at }),
      readParents: () => fakeParents([3581], now),
      readSeats,
      readQuota: async () => {
        if (waitForGate) {
          quotaEntered();
          await gate;
        }
        return healthyQuotaReport(now);
      },
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });

  const first = makeTicker(true)(new Date(now));
  await entered;
  const second = makeTicker(false);
  expect(await second(new Date(now))).toMatchObject({ outcome: 'skipped', reason: 'timer_lock_busy' });
  releaseQuota();
  expect(await first).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(await second(new Date(now + 30_000))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sent).toHaveLength(1);

  // 2. A send lock left behind by a dead process is reclaimed and does not block ticks.
  const staleRepo = createTempGitRepo('rh-advisor-timer-deadlock-');
  startAutopilot({ repo_root: staleRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  const commonDir = resolveGitCommonDirectory(staleRepo);
  const lockModule = join(import.meta.dir, '../src/effects/locking/exclusive-directory-lock.ts');
  const orphan = Bun.spawnSync([
    process.execPath,
    '-e',
    `import { acquireExclusiveDirectoryLock } from ${JSON.stringify(lockModule)};
     acquireExclusiveDirectoryLock(${JSON.stringify(commonDir)}, ${JSON.stringify(ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH)});`,
  ]);
  expect(orphan.exitCode, orphan.stderr.toString()).toBe(0);
  const staleSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const staleTicker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: staleRepo,
    host: fakeTimerHost(staleSent),
    ports: {
      readState: () => readAutopilotState(staleRepo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: staleRepo, now: at }),
      readParents: () => fakeParents([], now),
      readSeats,
      readQuota: () => healthyQuotaReport(now),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t20', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  expect(await staleTicker(new Date(now))).toMatchObject({ outcome: 'sent', terminal: 't20' });
  expect(staleSent).toHaveLength(1);

  // 3. Confirmed send with a failed stamp write logs an error and sends nothing more during the same interval.
  const stampRepo = createTempGitRepo('rh-advisor-timer-stampfail-');
  startAutopilot({ repo_root: stampRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  const stampHome = tmpWorkspace('rh-advisor-timer-stampfail-home-');
  cleanupPaths.push(stampHome);
  const stampLogPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: stampHome });
  const stampSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let stampShouldFail = true;
  let clock = now;
  const stampTicker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: stampRepo,
    host: fakeTimerHost(stampSent),
    ports: {
      readState: () => readAutopilotState(stampRepo),
      recordTick: at => {
        if (stampShouldFail) throw new Error('EROFS: read-only file system');
        return recordAutopilotAdvisorTick({ repo_root: stampRepo, now: at });
      },
      readParents: () => fakeParents([3581], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t30', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  const stepStamp = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick: stampTicker,
    log_path: stampLogPath,
    now: () => new Date(clock),
    sleep: async () => {},
  });
  expect(await stepStamp()).toMatchObject({ outcome: 'error', terminal: 't30', reason: 'autopilot_store_failed' });
  expect(stampSent).toHaveLength(1);
  expect(readAutopilotState(stampRepo).state.last_advisor_tick_at).toBeNull();
  // Same 60m cadence interval (+30s and +59m): lastSentAtMs suppresses any resend.
  clock = now + 30_000;
  expect(await stepStamp()).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clock = now + 59 * 60_000;
  expect(await stepStamp()).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(stampSent).toHaveLength(1);
  // Once the 60m interval elapses and writes recover (with updated board), the next tick sends and stamps normally.
  stampShouldFail = false;
  clock = now + 60 * 60_000;
  expect(await stepStamp()).toMatchObject({ outcome: 'sent', terminal: 't30' });
  expect(stampSent).toHaveLength(2);
  expect(readAutopilotState(stampRepo).state.last_advisor_tick_at).toBe('2026-11-27T11:00:00.000Z');
  const stampRecords = readFileSync(stampLogPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(stampRecords.map(record => [record.outcome, record.reason])).toEqual([
    ['error', 'autopilot_store_failed'],
    ['sent', null],
  ]);
});

test('advisor timer separates start/watch/send hc timeouts, treats send timeout as unknown with no resend or stamp, and retries clear failures (#3762)', async () => {
  // Default limits: 5 s for start, 10 s default for other hc calls, > 60 s for --watch send.
  expect(ADVISOR_TIMER_START_TIMEOUT_MS).toBe(5_000);
  expect(HERDR_CORE_TIMEOUT_MS).toBe(10_000);
  expect(ADVISOR_TIMER_SEND_TIMEOUT_MS).toBeGreaterThan(60_000);

  // 1. Ticker with fake ports: send timeout (`unknown`) logs unknown, writes no stamp, and suppresses resend in the same interval.
  const repo = createTempGitRepo('rh-advisor-timer-timeout-');
  const home = tmpWorkspace('rh-advisor-timer-timeout-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const now = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  let clock = now;
  let sendCalls = 0;
  let sendOutcome: ReturnType<AdvisorTimerHostPortsV1['send']> = {
    status: 'unknown',
    reason: 'hc_send_timeout',
    detail: 'hc_timeout',
  };
  const ticker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: {
      send: () => {
        sendCalls += 1;
        return sendOutcome;
      },
    },
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: repo, now: at }),
      readParents: () => fakeParents([3581], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  const step = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick: ticker,
    log_path: logPath,
    now: () => new Date(clock),
    sleep: async () => {},
  });

  expect(await step()).toMatchObject({ outcome: 'unknown', terminal: 't10', reason: 'hc_send_timeout' });
  expect(sendCalls).toBe(1);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();
  // Same 60m cadence interval (+30s, +15m, +59m): lastSentAtMs prevents any second send.
  for (const offsetMs of [30_000, 15 * 60_000, 59 * 60_000]) {
    clock = now + offsetMs;
    expect(await step()).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  }
  expect(sendCalls).toBe(1);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();
  // After the 60m interval elapses (with updated board), the next due tick sends normally and stamps.
  sendOutcome = { status: 'sent' };
  clock = now + 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sendCalls).toBe(2);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T11:00:00.000Z');

  const logEntries = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(logEntries.map(record => [record.outcome, record.reason, record.terminal])).toEqual([
    ['unknown', 'hc_send_timeout', 't10'],
    ['sent', null, 't10'],
  ]);

  // 2. Clear failures (hcGet timeout before send, or hc send refusal) keep the normal 15m retry.
  const retryRepo = createTempGitRepo('rh-advisor-timer-retry-');
  startAutopilot({ repo_root: retryRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  let retryClock = now;
  let retryCalls = 0;
  let retryOutcome: ReturnType<AdvisorTimerHostPortsV1['send']> = {
    status: 'failed',
    reason: 'hc_timeout',
    detail: 'hc_timeout',
  };
  const retryTicker = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: retryRepo,
    host: {
      send: () => {
        retryCalls += 1;
        return retryOutcome;
      },
    },
    ports: {
      readState: () => readAutopilotState(retryRepo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: retryRepo, now: at }),
      readParents: () => fakeParents([], retryClock),
      readSeats,
      readQuota: () => healthyQuotaReport(retryClock),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  expect(await retryTicker(new Date(retryClock))).toMatchObject({ outcome: 'send_failed', reason: 'hc_timeout' });
  expect(readAutopilotState(retryRepo).state.last_advisor_tick_at).toBeNull();
  retryClock = now + 30_000;
  expect(await retryTicker(new Date(retryClock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  retryOutcome = { status: 'failed', reason: 'hc_failed', detail: 'hc_failed (exit 9): blocked' };
  retryClock = now + 15 * 60_000;
  expect(await retryTicker(new Date(retryClock))).toMatchObject({ outcome: 'send_failed', reason: 'hc_failed' });
  retryOutcome = { status: 'sent' };
  retryClock = now + 30 * 60_000;
  expect(await retryTicker(new Date(retryClock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(retryCalls).toBe(3);
  expect(readAutopilotState(retryRepo).state.last_advisor_tick_at).toBe('2026-11-27T10:30:00.000Z');

  // 3. Transport port timeout separation with fake hc and injected small limits (no multi-second wait).
  if (process.platform !== 'win32') {
    const bin = join(home, 'fake-hc-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'hc'), `#!${process.execPath}
const sub = process.argv[2];
const sleep = (ms: number) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
if (sub === 'ls') {
  console.log(JSON.stringify({ terminals: [] }));
  process.exit(0);
}
if (sub === 'connect') {
  const req = JSON.parse(require('node:fs').readFileSync(0, 'utf8').trim());
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals: [] } }));
  process.exit(0);
}
if (sub === 'get') {
  sleep(Number(process.env.FAKE_HC_GET_DELAY_MS ?? '0'));
  console.log(JSON.stringify({
    address: 't10', name: null, state: 'live', turn: 1, pid: 1, foreground: null, reason: null,
    status: { state: 'idle' },
    labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'advisor' },
  }));
  process.exit(0);
}
if (sub === 'send') {
  sleep(Number(process.env.FAKE_HC_SEND_DELAY_MS ?? '0'));
  const code = Number(process.env.FAKE_HC_SEND_EXIT ?? '0');
  if (code !== 0) {
    console.error(JSON.stringify({ error: { kind: 'blocked', message: 'program is blocked' } }));
    process.exit(code);
  }
  console.log(JSON.stringify({ started: true, turn: 2 }));
  process.exit(0);
}
if (sub === 'run') {
  sleep(Number(process.env.FAKE_HC_RUN_DELAY_MS ?? '0'));
  console.log(JSON.stringify({ address: 't501', name: null, state: 'live' }));
  process.exit(0);
}
process.exit(1);
`);
    chmodSync(join(bin, 'hc'), 0o755);

    // Send slower than startTimeoutMs still counts as sent for --watch, while startTimer honors startTimeoutMs.
    const slowSendPorts = advisorTimerHostPorts({
      env: { PATH: bin, FAKE_HC_SEND_DELAY_MS: '450' },
      startTimeoutMs: 300,
      timeoutMs: 2_000,
      sendTimeoutMs: 5_000,
    });
    expect(slowSendPorts.send('t10', 'tick')).toEqual({ status: 'sent' });

    const slowStartPorts = advisorTimerHostPorts({
      env: { PATH: bin, FAKE_HC_RUN_DELAY_MS: '1500' },
      startTimeoutMs: 250,
      timeoutMs: 5_000,
      sendTimeoutMs: 5_000,
    });
    expect(slowStartPorts.startTimer(1186405141, repo, ['bun', 'cli.ts'])).toMatchObject({
      status: 'failed',
      reason: 'hc_timeout',
    });

    // Timeout during hc send itself returns unknown; timeout during pre-send hcGet returns failed; clear send exit 9 returns failed.
    const sendTimeoutPorts = advisorTimerHostPorts({
      env: { PATH: bin, FAKE_HC_SEND_DELAY_MS: '1500' },
      timeoutMs: 2_000,
      sendTimeoutMs: 250,
    });
    expect(sendTimeoutPorts.send('t10', 'tick')).toMatchObject({
      status: 'unknown',
      reason: 'hc_send_timeout',
    });

    const getTimeoutPorts = advisorTimerHostPorts({
      env: { PATH: bin, FAKE_HC_GET_DELAY_MS: '1500' },
      timeoutMs: 250,
      sendTimeoutMs: 5_000,
    });
    expect(getTimeoutPorts.send('t10', 'tick')).toMatchObject({
      status: 'failed',
      reason: 'hc_timeout',
    });

    const sendRefusedPorts = advisorTimerHostPorts({
      env: { PATH: bin, FAKE_HC_SEND_EXIT: '9' },
      timeoutMs: 2_000,
      sendTimeoutMs: 5_000,
    });
    expect(sendRefusedPorts.send('t10', 'tick')).toMatchObject({
      status: 'failed',
      reason: 'hc_failed',
    });
  }
});

test.skipIf(process.platform === 'win32')('advisor-timer --watch exits nonzero without sending or stamping on checkout repository ID mismatch, releases send lock, and sends when IDs match (#3762)', async () => {
  const repo = createTempGitRepo('rh-advisor-timer-mismatch-');
  const home = tmpWorkspace('rh-advisor-timer-mismatch-home-');
  cleanupPaths.push(home);
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const sendLog = join(home, 'hc-sends.log');
  const ghCalls = join(home, 'gh-calls.log');

  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const sub = process.argv[2];
const args = process.argv.slice(3);
if (sub === 'get') {
  const target = args.at(-1);
  if (target === 't701') {
    console.log(JSON.stringify({
      address: 't701', name: null, state: 'live', turn: 0, pid: 1, foreground: null, reason: null, status: null,
      labels: { 'repo-harness.service': 'advisor-timer', 'repo-harness.repository': '222222222' },
    }));
    process.exit(0);
  }
  if (target === 't801') {
    console.log(JSON.stringify({
      address: 't801', name: null, state: 'live', turn: 1, pid: 2, foreground: null, reason: null,
      status: { state: 'idle' },
      labels: { 'repo-harness.seat': 'advisor', 'repo-harness.repository': '222222222' },
    }));
    process.exit(0);
  }
}
if (sub === 'ls') {
  console.log(JSON.stringify({ terminals: [{ address: 't801', name: null, state: 'live', agent: null }] }));
  process.exit(0);
}
if (sub === 'connect') {
  const req = JSON.parse(readFileSync(0, 'utf8').trim());
  console.log(JSON.stringify({
    jsonrpc: '2.0',
    id: req.id,
    result: {
      hidden_finished: 0,
      machines: [],
      terminals: [{
        address: 't801', name: null, state: 'live', turn: 1, pid: 2, foreground: null, reason: null,
        status: { state: 'idle' },
        labels: { 'repo-harness.seat': 'advisor', 'repo-harness.repository': '222222222' },
      }],
    },
  }));
  process.exit(0);
}
if (sub === 'send') {
  appendFileSync(${JSON.stringify(sendLog)}, args.join(' ') + '\\n');
  console.log(JSON.stringify({ started: true, turn: 2 }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(join(bin, 'hc'), 0o755);

  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify(args) + '\\n');
const repository = { id: 111111111, full_name: 'aimpact-inc/repo-a', default_branch: 'main' };
if (args[0] === 'api' && args[3] === 'repos/{owner}/{repo}') {
  console.log(JSON.stringify(repository));
} else if (args[0] === 'api' && args[3] === 'repos/aimpact-inc/repo-a/issues?state=open&sort=updated&direction=desc&per_page=100') {
  console.log('[[]]');
} else {
  process.exit(2);
}
`);
  chmodSync(join(bin, 'gh'), 0o755);

  const cli = join(import.meta.dir, '../src/cli/index.ts');
  const watchRun = Bun.spawnSync(
    [process.execPath, '--no-env-file', `--config=${devNull}`, cli, 'board', 'advisor-timer', '--watch'],
    {
      cwd: repo,
      env: {
        HOME: home,
        REPO_HARNESS_HOME: home,
        TMPDIR: home,
        PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`,
        REPO_HARNESS_GH_BIN: join(bin, 'gh'),
        HC_TERMINAL_ID: 't701',
      },
      timeout: 5_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  // Process must end with nonzero exit code (not hang in the loop), 0 sends, 0 stamps, logged reason, released send lock.
  expect(watchRun.exitCode, `stdout:\n${watchRun.stdout.toString()}\nstderr:\n${watchRun.stderr.toString()}`).toBe(1);
  expect(watchRun.stderr.toString()).toContain('AdvisorTimerError');
  expect(watchRun.stderr.toString()).toContain('222222222');
  expect(watchRun.stderr.toString()).toContain('111111111');
  expect(existsSync(sendLog)).toBe(false);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();
  const recordedGhCalls = readFileSync(ghCalls, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  expect(recordedGhCalls).toEqual([
    ['api', '--hostname', 'github.com', 'repos/{owner}/{repo}'],
    ['api', '--hostname', 'github.com', 'repos/{owner}/{repo}'],
    ['api', '--hostname', 'github.com', 'repos/aimpact-inc/repo-a/issues?state=open&sort=updated&direction=desc&per_page=100', '--paginate', '--slurp'],
  ]);
  const logPath = advisorTimerLogPath(222222222, { REPO_HARNESS_HOME: home });
  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    repository_id: 222222222,
    outcome: 'error',
    terminal: null,
    reason: 'repository_mismatch',
  });
  // Send lock was released before exit so another start/timer is not blocked.
  const sendLockPath = join(resolveGitCommonDirectory(repo), ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH);
  expect(existsSync(sendLockPath)).toBe(false);

  // Unit proof: mismatch exits before quota/hc/send/stamp without sleeping, while matching ID sends 1 message and stamps.
  const now = Date.parse('2026-11-27T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(now) });
  let quotaCalls = 0;
  let seatCalls = 0;
  const mismatchSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let slept = 0;
  const mismatchTick = advisorTimerTicker({
    repository_id: 222222222,
    repo_root: repo,
    host: fakeTimerHost(mismatchSent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: repo, now: at }),
      readParents: () => fakeParents([3581], now, 'aimpact-inc/repo-a', 111111111),
      readSeats,
      readQuota: () => { quotaCalls += 1; return healthyQuotaReport(now); },
      seatTerminals: () => { seatCalls += 1; return { status: 'observed', terminals: [fakeAdvisorTerminal('t801', 'idle')] }; },
      isAdvisorInReset: () => false,
    },
  });
  await expect(runAdvisorTimerCycle({
    repository_id: 222222222,
    tick: mismatchTick,
    log_path: advisorTimerLogPath(222222222, { REPO_HARNESS_HOME: home }),
    now: () => new Date(now),
    sleep: async () => { slept += 1; },
  })).rejects.toThrow(AdvisorTimerError);
  expect([quotaCalls, seatCalls, mismatchSent.length, slept]).toEqual([0, 0, 0, 0]);
  expect(existsSync(sendLockPath)).toBe(false);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBeNull();

  // Same ID (111111111 === 111111111): sends 1 message and stamps normally.
  const matchSent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const matchTick = advisorTimerTicker({
    repository_id: 111111111,
    repo_root: repo,
    host: fakeTimerHost(matchSent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: at => recordAutopilotAdvisorTick({ repo_root: repo, now: at }),
      readParents: () => fakeParents([3581], now, 'aimpact-inc/repo-a', 111111111),
      readSeats,
      readQuota: () => healthyQuotaReport(now),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t801', 'idle')] }),
      isAdvisorInReset: () => false,
    },
  });
  expect(await runAdvisorTimerCycle({
    repository_id: 111111111,
    tick: matchTick,
    log_path: advisorTimerLogPath(111111111, { REPO_HARNESS_HOME: home }),
    now: () => new Date(now),
    sleep: async () => {},
  })).toMatchObject({ outcome: 'sent', terminal: 't801' });
  expect(matchSent).toHaveLength(1);
  expect(readAutopilotState(repo).state.last_advisor_tick_at).toBe('2026-11-27T10:00:00.000Z');
});

test('advisor_in_reset enforces 32 MiB transcript threshold, session transcript match, and 20-minute unclaimed TTL with live claim lock (#3794)', async () => {
  const repoId = 8_000_000_000 + process.pid * 10 + 1;
  const identity = { seat: 'advisor' as const, repository: String(repoId) };
  const resetDir = seatResetDirectory(identity);
  cleanupPaths.push(dirname(resetDir));
  const baseMs = Date.parse('2026-12-02T10:00:00.000Z');
  const liveTranscript = join(resetDir, 'live.jsonl');

  recordSeatSession(identity, {
    host: 'antigravity',
    sessionId: 'sess-1',
    transcriptPath: liveTranscript,
    source: 'startup',
    model: null,
    effort: null,
  }, new Date(baseMs - 60_000));

  // 1. Open request below 32 MiB blocks only while a live claim lock is held; unclaimed never blocks advisor-timer.
  writeSeatResetRequest(identity, new Date(baseMs), {
    host: 'antigravity',
    transcriptPath: liveTranscript,
    transcriptBytes: seatResetTranscriptBytes('antigravity') - 1,
    action: 'reset',
  });
  expect(readRequest(identity)).toMatchObject({
    requestedAt: new Date(baseMs).toISOString(),
    transcriptPath: liveTranscript,
    transcriptBytes: seatResetTranscriptBytes('antigravity') - 1,
  });
  expect(isAdvisorSeatInReset(repoId, baseMs + 60_000)).toBe(false);
  const manualLockPath = `${seatResetClaimPath(identity, new Date(baseMs).toISOString())}.active`;
  const manualLock = acquireExclusiveDirectoryLock(realpathSync('/tmp'), relative('/tmp', manualLockPath));
  try {
    expect(isAdvisorSeatInReset(repoId, baseMs + 60_000)).toBe(true);
  } finally {
    manualLock.release();
  }
  expect(isAdvisorSeatInReset(repoId, baseMs + 60_000)).toBe(false);

  // Verify advisorTimerTicker delivers normally when a stale < 32 MiB request.json sits on disk.
  const repo = createTempGitRepo('rh-autopilot-reset-below-');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(baseMs) });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const tick = advisorTimerTicker({
    repository_id: repoId,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([], baseMs + 60_000, 'aimpact-inc/repo-harness', repoId),
      readSeats,
      readQuota: () => healthyQuotaReport(baseMs + 60_000),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle')] }),
      isAdvisorInReset: isAdvisorSeatInReset,
    },
  });
  expect(await tick(new Date(baseMs + 60_000))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(1);

  // 2. Open request >= 32 MiB blocks within 20 minutes, expires past 20 minutes without a live claim lock, and stays active while a live claim lock is held.
  const requestedAt = new Date(baseMs + 120_000);
  writeSeatResetRequest(identity, requestedAt, {
    host: 'antigravity',
    transcriptPath: liveTranscript,
    transcriptBytes: seatResetTranscriptBytes('antigravity'),
    action: 'reset',
  });
  expect(isAdvisorSeatInReset(repoId, requestedAt.getTime() + SEAT_RESET_UNCLAIMED_TTL_MS)).toBe(true);
  expect(isAdvisorSeatInReset(repoId, requestedAt.getTime() + SEAT_RESET_UNCLAIMED_TTL_MS + 1)).toBe(false);

  const activeLockPath = `${seatResetClaimPath(identity, requestedAt.toISOString())}.active`;
  const lockHandle = acquireExclusiveDirectoryLock(realpathSync('/tmp'), relative('/tmp', activeLockPath));
  try {
    expect(isAdvisorSeatInReset(repoId, requestedAt.getTime() + SEAT_RESET_UNCLAIMED_TTL_MS + 60_000)).toBe(true);
  } finally {
    lockHandle.release();
  }
  expect(isAdvisorSeatInReset(repoId, requestedAt.getTime() + SEAT_RESET_UNCLAIMED_TTL_MS + 60_000)).toBe(false);

  // Dead-PID claim-<ts>.active lock left behind past 20 minutes does not block advisor-timer.
  const lockModule = join(import.meta.dir, '../src/effects/locking/exclusive-directory-lock.ts');
  const deadOwner = Bun.spawnSync([
    process.execPath,
    '-e',
    `import { acquireExclusiveDirectoryLock } from ${JSON.stringify(lockModule)};
     acquireExclusiveDirectoryLock(${JSON.stringify(realpathSync('/tmp'))}, ${JSON.stringify(relative('/tmp', activeLockPath))});`,
  ]);
  expect(deadOwner.exitCode, deadOwner.stderr.toString()).toBe(0);
  expect(isAdvisorSeatInReset(repoId, requestedAt.getTime() + SEAT_RESET_UNCLAIMED_TTL_MS + 60_000)).toBe(false);

  // 3. Mismatched live session transcriptPath makes even a fresh >= 32 MiB open request inactive.
  expect(isAdvisorResetActive({
    requestState: 'open',
    host: 'antigravity',
    requestedAtMs: requestedAt.getTime(),
    transcriptBytes: seatResetTranscriptBytes('antigravity'),
    requestTranscriptPath: liveTranscript,
    sessionTranscriptPath: join(resetDir, 'other.jsonl'),
    hasLiveClaimLock: false,
    nowMs: requestedAt.getTime() + 1_000,
  })).toBe(false);
});

test('isAdvisorResetActive honors claimed manual handoffs below 32 MiB while enforcing open state and transcript match (#3814)', () => {
  const requestedAtMs = Date.parse('2026-12-02T10:00:00.000Z');
  const base = {
    requestState: 'open' as const,
    host: 'claude' as const,
    requestedAtMs,
    transcriptBytes: seatResetTranscriptBytes('claude') - 1,
    requestTranscriptPath: '/tmp/live.jsonl',
    sessionTranscriptPath: '/tmp/live.jsonl',
    hasLiveClaimLock: true,
    nowMs: requestedAtMs + 60_000,
  };

  // (a) Open claimed manual handoff below 32 MiB (or with null transcriptBytes) blocks when transcripts match or session transcript is null.
  expect(isAdvisorResetActive(base)).toBe(true);
  expect(isAdvisorResetActive({ ...base, transcriptBytes: null })).toBe(true);
  expect(isAdvisorResetActive({ ...base, sessionTranscriptPath: null })).toBe(true);
  expect(isAdvisorResetActive({ ...base, transcriptBytes: null, sessionTranscriptPath: null })).toBe(true);

  // (b) Non-open request state or mismatched live session transcript stays inactive even with a live claim lock.
  expect(isAdvisorResetActive({ ...base, requestState: 'released' })).toBe(false);
  expect(isAdvisorResetActive({ ...base, requestState: 'closed' })).toBe(false);
  expect(isAdvisorResetActive({ ...base, sessionTranscriptPath: '/tmp/other.jsonl' })).toBe(false);

  // (c) Unclaimed request below 32 MiB still returns false.
  expect(isAdvisorResetActive({ ...base, hasLiveClaimLock: false })).toBe(false);
});

test('isAdvisorResetActive reads the unclaimed bound of the request host: 4 MiB on Antigravity, 32 MiB on Claude and Pi', () => {
  const requestedAtMs = Date.parse('2026-12-02T10:00:00.000Z');
  const unclaimed = {
    requestState: 'open' as const,
    requestedAtMs,
    requestTranscriptPath: '/tmp/live.jsonl',
    sessionTranscriptPath: '/tmp/live.jsonl',
    hasLiveClaimLock: false,
    nowMs: requestedAtMs + 60_000,
  };
  const agyBound = 4 * 1024 * 1024;
  expect(seatResetTranscriptBytes('antigravity')).toBe(agyBound);
  expect(seatResetTranscriptBytes('claude')).toBe(32 * 1024 * 1024);
  expect(seatResetTranscriptBytes('pi')).toBe(32 * 1024 * 1024);
  expect(isAdvisorResetActive({ ...unclaimed, host: 'antigravity', transcriptBytes: agyBound })).toBe(true);
  expect(isAdvisorResetActive({ ...unclaimed, host: 'antigravity', transcriptBytes: agyBound - 1 })).toBe(false);
  expect(isAdvisorResetActive({ ...unclaimed, host: 'claude', transcriptBytes: agyBound })).toBe(false);
  expect(isAdvisorResetActive({ ...unclaimed, host: 'pi', transcriptBytes: agyBound })).toBe(false);
});

test('advisor timer escalates [rh-attention] P1 autopilot-stalled <reason> once after 4 consecutive identical fault skips, resets on reason change or recovery (#3829)', async () => {
  const repo = createTempGitRepo('rh-autopilot-stall-');
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-12-02T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  let advisorStatus: string | null = 'working';
  let advisorInReset = false;

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([3799], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', advisorStatus, 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
        ],
      }),
      isAdvisorInReset: () => advisorInReset,
    },
  });

  expect(AUTOPILOT_STALL_THRESHOLD).toBe(4);
  // 3 skips of advisor_busy + intermediate not_due stay below 4-in-a-row threshold.
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  clock += 30_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  expect(sent).toEqual([]);

  // Changing reason to advisor_in_reset resets the streak (count=1 -> no alert).
  clock += 15 * 60_000;
  advisorStatus = 'idle';
  advisorInReset = true;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_in_reset' });
  expect(sent).toEqual([]);

  // Skips 2 and 3 of advisor_in_reset stay silent; skip 4 escalates one P1 autopilot-stalled advisor_in_reset.
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_in_reset' });
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_in_reset' });
  expect(sent).toEqual([]);
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_in_reset' });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe('t61s');
  expect(sent[0]!.text).toContain('[rh-attention] P1 autopilot-stalled advisor_in_reset');

  // Skip 5 of the same streak sends no duplicate alert.
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_in_reset' });
  expect(sent).toHaveLength(1);

  // Recovery sends the advisor tick and resets the streak so a later 4-skip streak escalates once again.
  clock += 15 * 60_000;
  advisorInReset = false;
  advisorStatus = 'idle';
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(2);
  clock += 60 * 60_000;
  advisorStatus = 'working';
  for (let i = 0; i < 3; i += 1) {
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
    clock += 15 * 60_000;
  }
  expect(sent).toHaveLength(2);
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  expect(sent).toHaveLength(3);
  expect(sent[2]!.terminal).toBe('t61s');
  expect(sent[2]!.text).toContain('[rh-attention] P1 autopilot-stalled advisor_busy');
});

test('advisor-timer wakes <1s from hcEvents with reconnect/fallback, emits capacity-ready to settled orchestrator, and reconciles attention-watch (#3794)', async () => {
  const repo = createTempGitRepo('rh-autopilot-events-');
  const home = tmpWorkspace('rh-autopilot-events-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  const reconciled: Array<{ readonly parent: number; readonly repo_root: string }> = [];

  let clock = Date.parse('2026-12-02T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  let advisorStatus = 'working';
  let orchStatus = 'working';
  let workers = Array.from({ length: 5 }, (_, index) => fakeAdvisorTerminal(`t2${index}`, 'working', 'worker'));
  let readyUnits: readonly (readonly number[])[] = [[3794]];

  let onFirstSend!: () => void;
  const firstSent = new Promise<void>(resolve => { onFirstSend = resolve; });
  let onCycle3Terminals: (() => void) | null = null;
  const baseHost = fakeTimerHost(sent);
  const host: Pick<AdvisorTimerHostPortsV1, 'send'> = {
    send(terminal, text) {
      const result = baseHost.send(terminal, text);
      if (sent.length === 1) onFirstSend();
      return result;
    },
  };

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host,
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({
        ...fakeParents([3799], clock),
        parents: {
          ...fakeParents([3799], clock).parents,
          parents: [
            ...fakeParents([3799], clock).parents.parents,
            {
              number: 3700,
              title: 'Completed parent #3700',
              url: 'https://github.com/aimpact-inc/repo-harness/issues/3700',
              updated_at: new Date(clock).toISOString(),
              sub_issues: { total: 2, completed: 2 },
            },
          ],
        },
      }),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => {
        onCycle3Terminals?.();
        onCycle3Terminals = null;
        return {
          status: 'observed',
          terminals: [
            fakeAdvisorTerminal('t10', advisorStatus, 'advisor'),
            fakeAdvisorTerminal('t61s', orchStatus, 'orchestrator'),
            ...workers,
          ],
        };
      },
      isAdvisorInReset: () => false,
      readReadyUnits: () => readyUnits,
      reconcileAttentionWatch: ({ parent, repo_root }) => {
        reconciled.push({ parent, repo_root });
        return { address: `tw-${parent}`, started: true };
      },
    },
  });

  const subscribers: Array<{
    readonly labels: Readonly<Record<string, string>>;
    readonly emit: (item: HcStreamItem) => void;
    readonly end: () => void;
  }> = [];
  let onFirstSubscribe!: () => void;
  const firstSubscribed = new Promise<void>(resolve => { onFirstSubscribe = resolve; });
  const abort = new AbortController();
  const subscribeEvents = (labels: Readonly<Record<string, string>>, onItem: (item: HcStreamItem) => void) => {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    subscribers.push({ labels, emit: onItem, end: finish });
    if (subscribers.length === 1) onFirstSubscribe();
    return { close: finish, done };
  };

  try {
    // 1. First cycle skips on advisor_busy (15m defer) and reconciles attention-watch only for active open parent #3799 (not completed #3700).
    const cycle1 = runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick,
      log_path: logPath,
      refresh_ms: 10_000,
      reconnect_ms: 20,
      now: () => new Date(clock),
      subscribeEvents,
      signal: abort.signal,
    });
    await firstSubscribed;
    expect(subscribers[0]!.labels).toEqual({ [RH_LABEL.repository]: '1186405141' });
    expect(reconciled).toEqual([{ parent: 3799, repo_root: repo }]);

    // Emit initial snapshot then advisor turn completion -> wakes cycle1 in <1s and clears advisor_busy defer on cycle2.
    const tStart = Date.now();
    subscribers[0]!.emit({
      type: 'snapshot',
      seq: 1,
      terminals: [
        { address: 't10', name: 'rh-advisor', state: 'live', labels: { [RH_LABEL.seat]: 'advisor' }, status: { state: 'working' }, turn: 1, pid: 1, foreground: null, reason: null },
        { address: 't61s', name: 'rh-orch', state: 'live', labels: { [RH_LABEL.seat]: 'orchestrator' }, status: { state: 'working' }, turn: 1, pid: 2, foreground: null, reason: null },
        { address: 't20', name: 'rh-worker', state: 'live', labels: { [RH_LABEL.seat]: 'worker' }, status: { state: 'working' }, turn: 1, pid: 3, foreground: null, reason: null },
      ],
    });
    advisorStatus = 'idle';
    clock += 1_000;
    subscribers[0]!.emit({ type: 'event', seq: 2, terminal: 't10', event: 'turn', data: { state: 'idle', turn: 2 } });
    expect(await cycle1).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
    expect(Date.now() - tStart).toBeLessThan(1_000);

    // 2. Cycle 2 runs immediately with advisor_ready wake -> sends advisor tick despite 15m defer, then sleeps.
    const cycle2 = runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick,
      log_path: logPath,
      refresh_ms: 10_000,
      reconnect_ms: 20,
      now: () => new Date(clock),
      subscribeEvents,
      signal: abort.signal,
    });
    // Worker finishes during cooldown while orchestrator is still working -> wakes cycle2 in <1s.
    await firstSent;
    expect(sent[0]!.terminal).toBe('t10');
    workers = workers.slice(1);
    clock += 2 * 60_000;
    subscribers[0]!.emit({ type: 'event', seq: 3, terminal: 't20', event: 'turn', data: { state: 'done', turn: 2 } });
    expect(await cycle2).toMatchObject({ outcome: 'sent', terminal: 't10' });

    // 3. Cycle 3 observes worker drop during cooldown (orchestrator still working -> holds pulse), then orchestrator settles -> wakes cycle3 and sends capacity-ready on cycle4.
    const cycle3Observed = new Promise<void>(resolve => { onCycle3Terminals = resolve; });
    const cycle3 = runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick,
      log_path: logPath,
      refresh_ms: 10_000,
      reconnect_ms: 20,
      now: () => new Date(clock),
      subscribeEvents,
      signal: abort.signal,
    });
    await cycle3Observed;
    expect(sent).toHaveLength(1);
    orchStatus = 'idle';
    clock += 1_000;
    subscribers[0]!.emit({ type: 'event', seq: 4, terminal: 't61s', event: 'status', data: { status: { state: 'idle' } } });
    expect(await cycle3).toMatchObject({ outcome: 'skipped', reason: 'not_due' });

    // 4. Close stream to verify reconnect + interval fallback while cycle4 runs and emits capacity-ready.
    subscribers[0]!.end();
    const cycle4Start = Date.now();
    expect(await runAdvisorTimerCycle({
      repository_id: 1186405141,
      tick,
      log_path: logPath,
      refresh_ms: 60,
      reconnect_ms: 20,
      now: () => new Date(clock),
      subscribeEvents,
      signal: abort.signal,
    })).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    expect(Date.now() - cycle4Start).toBeGreaterThanOrEqual(40);
    expect(subscribers.length).toBeGreaterThanOrEqual(2);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.terminal).toBe('t61s');
    expect(sent[1]!.text).toContain('[rh-notice] capacity-ready #3799');
    expect(sent[1]!.text).toContain('workers=4/5 free=1 ready=1');
    readyUnits = [];

    // 5. Fresh ticker startup reconciles active attention-watch even when the initial tick is not_due.
    const startupReconciled: Array<{ readonly parent: number; readonly repo_root: string }> = [];
    const startupTick = advisorTimerTicker({
      repository_id: 1186405141,
      repo_root: repo,
      host: fakeTimerHost([]),
      ports: {
        readState: () => readAutopilotState(repo),
        recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
        readParents: () => fakeParents([3799], clock),
        readSeats,
        readQuota: () => healthyQuotaReport(clock),
        seatTerminals: () => ({
          status: 'observed',
          terminals: [fakeAdvisorTerminal('t61s', 'idle', 'orchestrator')],
        }),
        isAdvisorInReset: () => false,
        reconcileAttentionWatch: ({ parent, repo_root }) => {
          startupReconciled.push({ parent, repo_root });
          return { address: `tw-${parent}`, started: true };
        },
      },
    });
    expect(await startupTick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    expect(startupReconciled).toEqual([{ parent: 3799, repo_root: repo }]);
  } finally {
    abort.abort();
  }
});

test('diffOpenIssuesSinceTick, classifyBotIssueEvent, classifyAdvisorPlanPriority, and validateAdvisorPlan enforce #3833 rules', async () => {
  const sinceIso = '2026-12-02T10:00:00.500Z';
  const sinceMs = Date.parse(sinceIso);
  expect(diffOpenIssuesSinceTick([], sinceMs)).toEqual({ new_issues: [], changed_issues: [] });
  expect(diffOpenIssuesSinceTick([
    { number: 40, created_at: '2026-12-02T09:50:00.000Z', updated_at: sinceIso },
  ], null)).toEqual({ new_issues: [], changed_issues: [] });
  const sampleIssues = [
    { number: 42, created_at: '2026-12-02T10:02:00.000Z', updated_at: '2026-12-02T10:05:00.000Z' },
    { number: 35, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T10:01:00.000Z' },
    { number: 40, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z' },
    { number: 39, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:58:00.000Z' },
    { number: 38, created_at: '2026-12-02T10:01:00.000Z', updated_at: '2026-12-02T10:01:00.000Z' },
  ] as const;
  expect(diffOpenIssuesSinceTick(sampleIssues, sinceMs)).toEqual({
    new_issues: [38, 42],
    changed_issues: [35, 40],
  });
  const seen = new Map<number, OpenIssueStampV1>([
    [40, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z' }],
  ]);
  expect(diffOpenIssuesSinceTick(sampleIssues, sinceMs, { seen })).toEqual({
    new_issues: [38, 42],
    changed_issues: [35],
  });
  expect(diffOpenIssuesSinceTick(sampleIssues, sinceMs, {
    seen,
    event_issue_refs: new Set([40]),
  })).toEqual({
    new_issues: [38, 42],
    changed_issues: [35, 40],
  });

  // Same-second title, body_sha256, label, or sub-issue changes with identical updated_at are still detected on already-seen issues.
  const sameSecondSeen = new Map<number, OpenIssueStampV1>([
    [50, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Initial title', body_sha256: sha256Hex('v1'), labels: ['triage'], sub_issues_total: 2, sub_issues_completed: 0 }],
    [51, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Parent #51', body_sha256: sha256Hex('p51'), labels: ['parent'], sub_issues_total: 2, sub_issues_completed: 0 }],
    [52, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Unchanged #52', body_sha256: sha256Hex('same'), labels: ['a', 'b'], sub_issues_total: 2, sub_issues_completed: 0 }],
    [53, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Body #53', body_sha256: sha256Hex('before'), labels: ['triage'], sub_issues_total: 0, sub_issues_completed: 0 }],
    [54, { created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Label #54', body_sha256: sha256Hex('same'), labels: ['triage'], sub_issues_total: 0, sub_issues_completed: 0 }],
  ]);
  expect(diffOpenIssuesSinceTick([
    { number: 50, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Edited title', body_sha256: sha256Hex('v1'), labels: ['triage'], sub_issues: { total: 2, completed: 0 } },
    { number: 51, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Parent #51', body_sha256: sha256Hex('p51'), labels: ['parent'], sub_issues: { total: 2, completed: 1 } },
    { number: 52, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Unchanged #52', body_sha256: sha256Hex('same'), labels: ['b', 'a'], sub_issues: { total: 2, completed: 0 } },
    { number: 53, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Body #53', body_sha256: sha256Hex('after'), labels: ['triage'], sub_issues: { total: 0, completed: 0 } },
    { number: 54, created_at: '2026-12-02T09:00:00.000Z', updated_at: '2026-12-02T09:00:00.000Z', title: 'Label #54', body_sha256: sha256Hex('same'), labels: ['P0', 'triage'], sub_issues: { total: 0, completed: 0 } },
  ], sinceMs, { seen: sameSecondSeen })).toEqual({
    new_issues: [],
    changed_issues: [50, 51, 53, 54],
  });

  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833, url: 'https://github.com/aimpact-inc/repo-harness/issues/3833' },
  })).toMatchObject({ ok: true });
  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'aimpact-inc/repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  })).toEqual({ ok: false, field: 'repository' });
  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00Z',
    data: { number: 3833 },
  })).toEqual({ ok: false, field: 'ts' });
  expect(await validateBotEventEnvelope({
    protocol: 'wrong/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  })).toEqual({ ok: false, field: 'protocol' });
  expect(await validateBotEventEnvelope(null)).toEqual({ ok: false, field: 'envelope' });
  expect(await validateBotEventEnvelope([])).toEqual({ ok: false, field: 'envelope' });
  expect(await validateBotEventEnvelope(new Date())).toEqual({ ok: false, field: 'envelope' });
  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'webhook',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  })).toEqual({ ok: false, field: 'source' });
  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'INVALID',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  })).toEqual({ ok: false, field: 'kind' });
  expect(await validateBotEventEnvelope({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-02T10:00:00.000Z',
    data: ['not-a-plain-object'],
  })).toEqual({ ok: false, field: 'data' });

  expect(classifyBotIssueEvent({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    kind: 'issue.edited',
    repository: 'Repo-Harness',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833, url: 'https://github.com/Aimpact-Inc/Repo-Harness/issues/3833' },
  }, 'aimpact-inc/repo-harness')).toBe('issue_changed');
  expect(classifyBotIssueEvent({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    kind: 'issue.labeled',
    repository: 'repo-harness',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833, url: 'https://github.com/other-owner/repo-harness/issues/3833' },
  }, 'aimpact-inc/repo-harness')).toBeNull();
  expect(classifyBotIssueEvent({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    kind: 'issue.labeled',
    repository: 'repo-harness',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  }, 'aimpact-inc/repo-harness')).toBe('issue_changed');
  expect(classifyBotIssueEvent({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    kind: 'issue.edited',
    repository: 'other-repo',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  }, 'aimpact-inc/repo-harness')).toBeNull();
  expect(classifyBotIssueEvent({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    kind: 'issue.comment',
    repository: 'repo-harness',
    ts: '2026-12-02T10:00:00.000Z',
    data: { number: 3833 },
  }, 'aimpact-inc/repo-harness')).toBeNull();

  expect(parsePlanEntrySubject('#101 blocked by #100')).toEqual({ subjects: [101], has_reason: true });
  expect(parsePlanEntrySubject('[[#100, #101]]: shared module wait on #99')).toEqual({ subjects: [100, 101], has_reason: true });
  expect(parsePlanEntrySubject('see parent thread')).toEqual({ subjects: [], has_reason: false });

  expect(classifyAdvisorPlanPriority({ ready_to_dispatch: ['#3833 — route:codex'], busy: 3, target: 5 })).toBe('P1');
  expect(classifyAdvisorPlanPriority({ ready_to_dispatch: ['#3833 — route:codex'], busy: 5, target: 5 })).toBe('P3');
  expect(classifyAdvisorPlanPriority({ ready_to_dispatch: ['none'], busy: 1, target: 5 })).toBe('P3');

  // Empty Ready with unexplained dispatchable issue is forbidden; explained dispatchable issue or explicit Ready order is valid.
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['none'],
    blocked: ['#3834 blocked by #3833'],
    dispatchable_issues: [3833],
    busy: 2,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'status_only_plan_forbidden' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['none'],
    blocked: ['#3833 — cross-parent file overlap with #3798'],
    dispatchable_issues: [3833],
    open_issues: [3833],
    busy: 2,
    target: 5,
  })).toEqual({ ok: true, priority: 'P3' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: [],
    blocked: ['#101 — wait'],
    dispatchable_count: 1,
    busy: 2,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'status_only_plan_forbidden' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#102 — queued after intake'],
    blocked: ['#101 — file conflict'],
    dispatchable_issues: [101],
    open_issue_numbers: [101, 102],
    busy: 2,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#110 — closed stale issue'],
    blocked: [],
    dispatchable_issues: [101],
    open_issue_numbers: [101, 102],
    busy: 2,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_open_ready_issue', non_open_issues: [110] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#102, #110]] — bundled unit'],
    blocked: [],
    dispatchable_issues: [101],
    open_issue_numbers: [101, 102],
    unavailable_scopes: ['parent #3799'],
    busy: 2,
    target: 5,
  })).toMatchObject({
    ok: false,
    reason: 'non_open_ready_issue',
    non_open_issues: [110],
    unavailable_scopes: ['parent #3799'],
  });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['none'],
    blocked: ['#101 — cross-parent file conflict'],
    open_issues: [101],
    unavailable_scopes: ['parent #3799'],
    busy: 2,
    target: 5,
  })).toEqual({ ok: true, priority: 'P3', unavailable_scopes: ['parent #3799'] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#101 — dispatchable', 'wait on review'],
    blocked: [],
    dispatchable_issues: [101],
    busy: 2,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'status_only_plan_forbidden' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#101, #102]] — bundled unit'],
    blocked: [],
    dispatchable_issues: [101],
    busy: 2,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['see parent thread'],
    blocked: [],
    busy: 2,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'status_only_plan_forbidden' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: [],
    blocked: ['#101 blocked by #100', '#102'],
    open_issues: [100, 101, 102, 103],
    busy: 2,
    target: 5,
  })).toMatchObject({
    ok: false,
    reason: 'missing_open_issue_reasons',
    missing_issues: [100, 102, 103],
  });

  expect(validateAdvisorPlan({
    ready_to_dispatch: [],
    blocked: ['#101 blocked by #100'],
    needs_owner: ['#102 high_security_uncertain: rotates API credential'],
    open_issues: [101, 102],
    busy: 2,
    target: 5,
  })).toEqual({ ok: true, priority: 'P3' });

  expect(classifyAdvisorPlanPriority({
    ready_to_dispatch: ['#101'],
    busy: 0,
    target: 5,
    capacity_observed: false,
  })).toBe('P3');

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#101 — wait'],
    blocked: [],
    capacity_observed: false,
    unavailable_scopes: ['terminals'],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P3', unavailable_scopes: ['terminals'] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: [],
    blocked: [],
    open_issues: [101],
    capacity_observed: false,
    unavailable_scopes: ['terminals'],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P3', unavailable_scopes: ['terminals'] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#3799 — open parent'],
    blocked: [],
    open_issue_numbers: [3799, 100, 101],
    parent_issue_numbers: [3799],
    approved_units: [[100, 101]],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'parent_ready_issue', invalid_issues: [3799] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#100 — splits open [100, 101] bundle'],
    blocked: [],
    open_issue_numbers: [3799, 100, 101],
    parent_issue_numbers: [3799],
    approved_units: [[100, 101]],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'unapproved_ready_unit', invalid_issues: [100] });

  // Open-member subset of approved [100, 101] succeeds when #101 is closed.
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#100 — open member of [100, 101]'],
    blocked: [],
    open_issue_numbers: [3799, 100],
    parent_issue_numbers: [3799],
    approved_units: [[100, 101]],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#201 — blocked standalone'],
    blocked: [],
    open_issue_numbers: [3799, 200, 201],
    parent_issue_numbers: [3799],
    approved_units: [],
    standalone_intake_candidates: [{ number: 200, open_local_blockers: [], has_external_open_blocker: false }],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [201] });

  // t6hg P1: standalone bundle internal blocker passes as a bundle [[#21, #22]], rejects singleton #22, and rejects external blocker #99.
  const bundleIntakeCandidates = [
    { number: 21, open_local_blockers: [], has_external_open_blocker: false },
    { number: 22, open_local_blockers: [21], has_external_open_blocker: false },
    { number: 23, open_local_blockers: [21], has_external_open_blocker: true },
  ];
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#21, #22]] — standalone bundle with internal dep'],
    blocked: [],
    open_issue_numbers: [21, 22, 23],
    standalone_intake_candidates: bundleIntakeCandidates,
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#22 — standalone blocked outside singleton'],
    blocked: [],
    open_issue_numbers: [21, 22, 23],
    standalone_intake_candidates: bundleIntakeCandidates,
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [22] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#21, #23]] — external cross-repo blocker'],
    blocked: [],
    open_issue_numbers: [21, 22, 23],
    standalone_intake_candidates: bundleIntakeCandidates,
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [23] });

  // t6hg P2: child of an unreadable parent (#10 -> #11) is not misclassified into standalone rejection.
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#11 — child of unavailable parent #10'],
    blocked: [],
    open_issue_numbers: [10, 11],
    parent_issue_numbers: [10],
    parent_sub_issue_numbers: [],
    unavailable_parent_sub_issue_numbers: [11],
    approved_units: [],
    standalone_intake_candidates: [],
    unavailable_scopes: ['parent #10'],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1', unavailable_scopes: ['parent #10'] });

  // P2 unavailable standalone: unreadable/truncated standalone #24 is allowed without hiding observed ineligible #23.
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#21, #24]] — valid #21 bundled with degraded standalone #24'],
    blocked: [],
    open_issue_numbers: [21, 23, 24],
    standalone_intake_candidates: bundleIntakeCandidates,
    unavailable_standalone_issue_numbers: [24],
    unavailable_scopes: ['standalone #24'],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1', unavailable_scopes: ['standalone #24'] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#23, #24]] — observed external-blocked #23 still fails'],
    blocked: [],
    open_issue_numbers: [21, 23, 24],
    standalone_intake_candidates: bundleIntakeCandidates,
    unavailable_standalone_issue_numbers: [24],
    unavailable_scopes: ['standalone #24'],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [23] });

  // #3850 R1 P2: manifest-proposed parent sub-issues keep approved unit checks AND still require per-member standalone readiness.
  expect(validateAdvisorPlan({
    ready_to_dispatch: ['#201 — manifest singleton whose standalone issue is ineligible'],
    blocked: [],
    open_issue_numbers: [101, 201],
    parent_issue_numbers: [100],
    parent_sub_issue_numbers: [101],
    proposed_parent_sub_issue_numbers: [201],
    approved_units: [[101], [201]],
    standalone_intake_candidates: [],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [201] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#101, #201]] — mixed parent child + ineligible standalone in manifest bundle'],
    blocked: [],
    open_issue_numbers: [101, 201],
    parent_issue_numbers: [100],
    parent_sub_issue_numbers: [101],
    proposed_parent_sub_issue_numbers: [201],
    approved_units: [[101, 201]],
    standalone_intake_candidates: [],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [201] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#101, #201]] — mixed bundle where standalone #201 has external or outside blocker'],
    blocked: [],
    open_issue_numbers: [101, 201, 202],
    parent_issue_numbers: [100],
    parent_sub_issue_numbers: [101],
    proposed_parent_sub_issue_numbers: [201],
    approved_units: [[101, 201]],
    standalone_intake_candidates: [{ number: 201, open_local_blockers: [202], has_external_open_blocker: false }],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [201] });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#101, #201]] — mixed bundle with eligible #201 blocked only inside bundle by #101'],
    blocked: [],
    open_issue_numbers: [101, 201],
    parent_issue_numbers: [100],
    parent_sub_issue_numbers: [101],
    proposed_parent_sub_issue_numbers: [201],
    approved_units: [[101, 201]],
    standalone_intake_candidates: [{ number: 201, open_local_blockers: [101], has_external_open_blocker: false }],
    busy: 0,
    target: 5,
  })).toEqual({ ok: true, priority: 'P1' });

  expect(validateAdvisorPlan({
    ready_to_dispatch: ['[[#101, #201]] — ineligible #201 still fails alongside unavailable parent child #301'],
    blocked: [],
    open_issue_numbers: [101, 201, 301],
    parent_issue_numbers: [100, 300],
    parent_sub_issue_numbers: [101],
    proposed_parent_sub_issue_numbers: [201],
    unavailable_parent_sub_issue_numbers: [301],
    approved_units: [[101, 201]],
    standalone_intake_candidates: [],
    unavailable_scopes: ['parent #300'],
    busy: 0,
    target: 5,
  })).toMatchObject({ ok: false, reason: 'non_dispatchable_standalone_issue', invalid_issues: [201] });

  expect(extractTriageManifestPaths(
    {
      summary: 'Apply `/tmp/rh-triage/o-r-100.json`, ignore /tmp/rh-triage/<repo>-<parent>.json and /tmp/../etc/secret.json and /etc/passwd.json and rel/a.json',
      bundle_audit: 'Manifest: /private/tmp/rh-triage/o-r-200.json; duplicate ref /tmp/rh-triage/o-r-100.json.',
    },
    ['/tmp/', '/private/tmp'],
  )).toEqual(['/tmp/rh-triage/o-r-100.json', '/private/tmp/rh-triage/o-r-200.json']);
});

test('formatCapacityReadyNotice, isStandaloneIssueReadyAfterIntake, and formatAdvisorTimerTickMessage cover standalone intake and #3833 directives', () => {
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

  const tickText = formatAdvisorTimerTickMessage({
    repository_id: 1186405141,
    repository: 'aimpact-inc/repo-harness',
    parents: [3799],
    new_issues: [3840, 3841],
    changed_issues: [3833],
    now: new Date(clockIso),
    state: defaultAutopilotState(),
  });
  expect(tickText).toContain('new=#3840, #3841');
  expect(tickText).toContain('changed=#3833');
  expect(tickText).toContain('status-only plans are forbidden');
  expect(tickText).toContain('for EVERY open issue why it cannot start');
  expect(tickText).toContain('#3823');
  expect(tickText).not.toContain('owner approval needed');
});

test('advisorTimerTicker wakes within <1s on issue events, falls back to 15m poll, respects advisor_busy, and emits standalone capacity-ready (#3833)', async () => {
  const repo = createTempGitRepo('rh-autopilot-issue-wake-');
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-12-02T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });

  let openIssues = [
    {
      number: 3799,
      title: 'Parent #3799',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      sub_issues: { total: 4, completed: 1 },
    },
    {
      number: 3833,
      title: 'Existing standalone #3833',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3833',
      created_at: '2026-12-01T01:00:00.000Z',
      updated_at: '2026-12-02T09:30:00.000Z',
      sub_issues: { total: 0, completed: 0 },
    },
  ];
  let advisorStatus: string | null = 'idle';
  let workers = 5;
  let readyStandalone: number[] = [];

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({ ...fakeParents([3799], clock), open_issues: openIssues }),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', advisorStatus, 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workers }, (_, i) => fakeAdvisorTerminal(`tw-${i}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: () => [],
      readReadyStandaloneIssues: () => readyStandalone,
    },
  });

  // 1. Initial tick sends cleanly and waits up to 60s; an issue.opened bot-event wakes it in <1s.
  const abort = new AbortController();
  let pushIssueEvent: ((event: unknown) => void) | null = null;
  let closedIssueSub = false;
  let seatSubCount = 0;
  const idleSeatSubscriber = (): HcEventStream => {
    seatSubCount += 1;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    return { close: () => resolveDone(), done };
  };
  try {
    const cycle1Promise = runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 60_000,
      now: () => new Date(clock),
      subscribeEvents: idleSeatSubscriber,
      subscribeIssueEvents: (_repoId, onEvent) => {
        pushIssueEvent = onEvent;
        return { close: () => { closedIssueSub = true; } };
      },
      signal: abort.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).not.toContain('new=');
    expect(sent[0]!.text).not.toContain('changed=');
    expect(seatSubCount).toBe(1);

    // 2. While waiting in runAdvisorTimerCycle, an issue.opened bot-event wakes within <1s.
    clock += 1_000;
    openIssues = [
      ...openIssues,
      {
        number: 3850,
        title: 'Fresh issue #3850',
        url: 'https://github.com/aimpact-inc/repo-harness/issues/3850',
        created_at: new Date(clock).toISOString(),
        updated_at: new Date(clock).toISOString(),
        sub_issues: { total: 0, completed: 0 },
      },
    ];
    const startedWait = Date.now();
    pushIssueEvent!({
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      kind: 'issue.opened',
      repository: 'repo-harness',
      ts: new Date(clock).toISOString(),
      data: { number: 3850, url: 'https://github.com/aimpact-inc/repo-harness/issues/3850' },
    });
    expect(await cycle1Promise).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(Date.now() - startedWait).toBeLessThan(1_000);

    clock += 500;
    const wokeResult = await runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 10,
      now: () => new Date(clock),
      subscribeEvents: idleSeatSubscriber,
      subscribeIssueEvents: (_repoId, onEvent) => {
        pushIssueEvent = onEvent;
        return { close: () => { closedIssueSub = true; } };
      },
      signal: abort.signal,
    });
    expect(wokeResult).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('new=#3850');

    // 3. With no issue events, 10m returns not_due (capped to 15m poll); 15m poll catches updated #3833.
    clock += 10 * 60_000;
    expect(await tick(new Date(clock))).toMatchObject({
      outcome: 'skipped',
      reason: 'not_due',
      next_due_ms: 5 * 60_000,
    });
    expect(ISSUE_CHANGE_POLL_MS).toBe(15 * 60_000);
    clock += 5 * 60_000;
    openIssues = openIssues.map(issue => issue.number === 3833
      ? { ...issue, updated_at: new Date(clock - 1_000).toISOString() }
      : issue);
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent).toHaveLength(3);
    expect(sent[2]!.text).toContain('changed=#3833');

    // 4. Issue change while advisor is working respects defer backoff and recovers immediately on advisor_ready.
    advisorStatus = 'working';
    clock += 2_000;
    openIssues = [
      ...openIssues,
      {
        number: 3851,
        title: 'Deferred issue #3851',
        url: 'https://github.com/aimpact-inc/repo-harness/issues/3851',
        created_at: new Date(clock).toISOString(),
        updated_at: new Date(clock).toISOString(),
        sub_issues: { total: 0, completed: 0 },
      },
    ];
    expect(await tick(new Date(clock), 'issue_changed')).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
    clock += 30_000;
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    advisorStatus = 'idle';
    clock += 1_000;
    expect(await tick(new Date(clock), 'advisor_ready')).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent[3]!.text).toContain('new=#3851');

    // 5. Worker drop when only standalone ready issues exist emits capacity-ready standalone notice without an arbitrary parent target.
    workers = 4;
    readyStandalone = [3851];
    clock += 10_000;
    expect(await tick(new Date(clock), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    const capacityNotice = sent.find(entry => entry.terminal === 't61s' && entry.text.includes('standalone=#3851'));
    expect(capacityNotice).toBeDefined();
    expect(capacityNotice!.text).toContain('[rh-notice] capacity-ready standalone');
  } finally {
    abort.abort();
  }
  expect(closedIssueSub).toBe(true);
});

test('createAdvisorTimerWatchConfig wires spool subscribe_issue_events, rh board advisor-timer event ingests strictly, and cycle wakes without polling (#3833 R2)', async () => {
  const repo = createTempGitRepo('rh-autopilot-issue-spool-');
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/aimpact-inc/repo-harness.git'], repo).status).toBe(0);
  const fakeGhBin = join(repo, 'fake-gh.sh');
  writeFileSync(fakeGhBin, '#!/bin/sh\necho \'{"nameWithOwner":"aimpact-inc/repo-harness"}\'\n', { mode: 0o755 });
  const prevGhBin = process.env.REPO_HARNESS_GH_BIN;
  process.env.REPO_HARNESS_GH_BIN = fakeGhBin;
  try {

  const watchConfig = createAdvisorTimerWatchConfig({
    repository_id: 1186405141,
    repo_root: repo,
    host: boardHostPorts(),
    advisor_timer_host: advisorTimerHostPorts(),
  });
  expect(watchConfig.repository).toBe('aimpact-inc/repo-harness');
  expect(typeof watchConfig.subscribe_issue_events).toBe('function');

  // Verify strict validation (exit 1) and ignored non-issue / other-repo events (exit 0 without appending).
  const runEventCli = async (payloadArg: string) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command().name('rh');
    program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts()));
    const prevCwd = process.cwd();
    const prevExit = process.exitCode;
    process.exitCode = 0;
    const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
    const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
    process.chdir(repo);
    try {
      await program.parseAsync(['board', 'advisor-timer', 'event', '--payload', payloadArg, '--json'], { from: 'user' });
      return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
    } finally {
      process.chdir(prevCwd);
      out.mockRestore();
      err.mockRestore();
      process.exitCode = prevExit;
    }
  };

  const malformed = await runEventCli('{not-json');
  expect(malformed.exitCode).toBe(1);
  expect(JSON.parse(malformed.stderr)).toMatchObject({ ok: false, error: 'AdvisorTimerError' });

  const wrongProtocol = await runEventCli(JSON.stringify({
    protocol: 'other/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-03T10:00:00.000Z',
    data: { number: 3860, url: 'https://github.com/aimpact-inc/repo-harness/issues/3860' },
  }));
  expect(wrongProtocol.exitCode).toBe(1);

  const slashRepo = await runEventCli(JSON.stringify({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'aimpact-inc/repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-03T10:00:00.000Z',
    data: { number: 3860 },
  }));
  expect(slashRepo.exitCode).toBe(1);

  const ignoredPr = await runEventCli(JSON.stringify({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'pr.merged',
    ts: '2026-12-03T10:00:00.000Z',
    data: { number: 3861 },
  }));
  expect(ignoredPr.exitCode, ignoredPr.stderr).toBe(0);
  expect(JSON.parse(ignoredPr.stdout)).toEqual({ ok: true, accepted: false, reason: 'ignored' });

  const ignoredRepo = await runEventCli(JSON.stringify({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'other-repo',
    kind: 'issue.opened',
    ts: '2026-12-03T10:00:00.000Z',
    data: { number: 3861 },
  }));
  expect(ignoredRepo.exitCode, ignoredRepo.stderr).toBe(0);
  expect(JSON.parse(ignoredRepo.stdout)).toEqual({ ok: true, accepted: false, reason: 'ignored' });

  const crossOwnerUrl = await runEventCli(JSON.stringify({
    protocol: 'repo-harness.bot-event/v1',
    source: 'github',
    repository: 'repo-harness',
    kind: 'issue.opened',
    ts: '2026-12-03T10:00:00.000Z',
    data: { number: 3861, url: 'https://github.com/other-owner/repo-harness/issues/3861' },
  }));
  expect(crossOwnerUrl.exitCode, crossOwnerUrl.stderr).toBe(0);
  expect(JSON.parse(crossOwnerUrl.stdout)).toEqual({ ok: true, accepted: false, reason: 'ignored' });

  const spoolPath = advisorTimerEventsPath(repo);
  expect(existsSync(spoolPath)).toBe(false);

  // Pre-seed one historical line before subscribing: subscriber must start at EOF and NOT replay stale events.
  expect(await ingestAdvisorTimerBotEvent({
    repo_root: repo,
    payload: {
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      repository: 'repo-harness',
      kind: 'issue.opened',
      ts: '2026-12-03T09:00:00.000Z',
      data: { number: 3800, url: 'https://github.com/aimpact-inc/repo-harness/issues/3800' },
    },
  })).toEqual({ ok: true, accepted: true, issue: 3800, kind: 'issue.opened' });
  expect(statSync(dirname(spoolPath)).mode & 0o777).toBe(0o700);
  expect(statSync(spoolPath).mode & 0o777).toBe(0o600);

  // Feed a real classify + botEvent output from assets/herdr/github-events/{filter,bot-event}.mjs end-to-end.
  const { classify } = await import(join(import.meta.dir, '../assets/herdr/github-events/filter.mjs'));
  const { botEvent } = await import(join(import.meta.dir, '../assets/herdr/github-events/bot-event.mjs'));

  // End-to-end: runAdvisorTimerCycle uses createAdvisorTimerEventSpoolSubscriber; appending via CLI wakes <1s without 15m poll.
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  let advisorStatus = 'idle';
  let openIssues = [
    {
      number: 3799,
      title: 'Parent #3799',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      sub_issues: { total: 2, completed: 0 },
    },
    {
      number: 3860,
      title: 'Same-second issue #3860',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3860',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: new Date(clock).toISOString(),
      sub_issues: { total: 0, completed: 0 },
    },
  ];
  const e2eTick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({ ...fakeParents([3799], clock), open_issues: openIssues }),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', advisorStatus, 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
        ],
      }),
      isAdvisorInReset: () => false,
    },
  });

  const e2eAbort = new AbortController();
  const spoolSubscriber = createAdvisorTimerEventSpoolSubscriber({
    repo_root: repo,
    repository: 'aimpact-inc/repo-harness',
    poll_backup_ms: 40,
  });
  try {
    const cycleWait = runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick: e2eTick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 60_000,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: e2eAbort.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(sent).toHaveLength(1);

    clock += 1_000;
    openIssues = [
      ...openIssues,
      {
        number: 3862,
        title: 'Fresh issue #3862',
        url: 'https://github.com/aimpact-inc/repo-harness/issues/3862',
        created_at: new Date(clock).toISOString(),
        updated_at: new Date(clock).toISOString(),
        sub_issues: { total: 0, completed: 0 },
      },
    ];
    const classified = classify('issues', {
      action: 'opened',
      sender: { login: 'alice' },
      repository: { name: 'repo-harness' },
      issue: {
        number: 3862,
        title: 'Fresh issue #3862',
        html_url: 'https://github.com/aimpact-inc/repo-harness/issues/3862',
      },
    }, 'coord-bot');
    expect(classified).not.toBeNull();
    const workerEnvelope = botEvent({
      source: 'github',
      repository: 'repo-harness',
      kind: classified!.kind,
      ts: new Date(clock).toISOString(),
      data: classified!.data,
    });
    const startedWait = Date.now();
    const acceptedCli = await runEventCli(JSON.stringify(workerEnvelope));
    expect(acceptedCli.exitCode, acceptedCli.stderr).toBe(0);
    expect(JSON.parse(acceptedCli.stdout)).toEqual({ ok: true, accepted: true, issue: 3862, kind: 'issue.opened' });
    await cycleWait;
    expect(Date.now() - startedWait).toBeLessThan(1_000);

    clock += 100;
    const woke = await runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick: e2eTick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 10,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: e2eAbort.signal,
    });
    expect(woke).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent[1]!.text).toContain('new=#3862');
    expect(sent[1]!.text).not.toContain('3800');

    // Truncation reset: overwriting the spool still detects the next append at byte 0.
    writeFileSync(spoolPath, '', { mode: 0o600 });
    await new Promise(resolve => setTimeout(resolve, 60));
    clock += 1_000;
    const afterTruncate = runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick: e2eTick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 60_000,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: e2eAbort.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    openIssues = [
      ...openIssues,
      {
        number: 3863,
        title: 'Post-truncate #3863',
        url: 'https://github.com/aimpact-inc/repo-harness/issues/3863',
        created_at: new Date(clock).toISOString(),
        updated_at: new Date(clock).toISOString(),
        sub_issues: { total: 0, completed: 0 },
      },
    ];
    expect(await ingestAdvisorTimerBotEvent({
      repo_root: repo,
      payload: {
        protocol: 'repo-harness.bot-event/v1',
        source: 'github',
        repository: 'repo-harness',
        kind: 'issue.labeled',
        ts: new Date(clock).toISOString(),
        data: { number: 3863, url: 'https://github.com/aimpact-inc/repo-harness/issues/3863' },
      },
    })).toEqual({ ok: true, accepted: true, issue: 3863, kind: 'issue.labeled' });
    await afterTruncate;
    clock += 100;
    const wokeTruncate = await runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick: e2eTick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 10,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: e2eAbort.signal,
    });
    expect(wokeTruncate).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent[2]!.text).toContain('new=#3863');
  } finally {
    e2eAbort.abort();
  }

  // Verify dual subscribeEvents + subscribeIssueEvents stay active, issue subscription reconnects on done,
  // and concurrent advisor_ready + issue_changed wakes preserve same-second issue_refs without dropping issue_changed.
  const sentDual: Array<{ readonly terminal: string; readonly text: string }> = [];
  let dualClock = Date.parse('2026-12-03T11:00:00.000Z');
  let dualAdvisorStatus = 'idle';
  const sameSecondDualIso = new Date(dualClock).toISOString();
  const dualOpenIssues = [
    {
      number: 3799,
      title: 'Parent #3799',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      sub_issues: { total: 2, completed: 0 },
    },
    {
      number: 3860,
      title: 'Same-second issue #3860',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3860',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: sameSecondDualIso,
      sub_issues: { total: 0, completed: 0 },
    },
  ];
  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sentDual),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({ ...fakeParents([3799], dualClock), open_issues: dualOpenIssues }),
      readSeats,
      readQuota: () => healthyQuotaReport(dualClock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', dualAdvisorStatus, 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
        ],
      }),
      isAdvisorInReset: () => false,
    },
  });

  const abort = new AbortController();
  let seatOnItem: ((item: HcStreamItem) => void) | null = null;
  let seatSubCalls = 0;
  let issueSubCalls = 0;
  let pushIssueEvent: ((event: unknown) => void) | null = null;
  let finishFirstIssueSub!: () => void;
  try {
    const c1 = runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 60_000,
      reconnect_ms: 10,
      now: () => new Date(dualClock),
      subscribeEvents: (_labels, onItem) => {
        seatSubCalls += 1;
        seatOnItem = onItem;
        onItem({
          type: 'snapshot',
          seq: 1,
          terminals: [{
            address: 't10',
            name: 'rh-advisor',
            state: 'live',
            status: { state: 'idle' },
            turn: 1,
            cwd: repo,
            pid: 123,
            foreground: null,
            reason: null,
            labels: { [RH_LABEL.seat]: 'advisor' },
          }],
        });
        let resolveDone!: () => void;
        const done = new Promise<void>(resolve => { resolveDone = resolve; });
        return { close: () => resolveDone(), done };
      },
      subscribeIssueEvents: (_repoId, onEvent) => {
        issueSubCalls += 1;
        pushIssueEvent = onEvent;
        if (issueSubCalls === 1) {
          const done = new Promise<void>(resolve => { finishFirstIssueSub = resolve; });
          return { close: () => finishFirstIssueSub(), done };
        }
        return { close: () => {} };
      },
      signal: abort.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(seatSubCalls).toBe(1);
    expect(issueSubCalls).toBe(1);
    expect(sentDual).toHaveLength(1);

    // Force issue stream reconnect when the 1st subscription terminates.
    finishFirstIssueSub();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(issueSubCalls).toBe(2);

    // Mark advisor busy at the next second, defer on tick, then emit BOTH issue_changed (#3860, same second!) and advisor_ready!
    dualAdvisorStatus = 'working';
    dualClock += 1_000;
    expect(await tick(new Date(dualClock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    dualClock += 30_000;

    // Emit issue event on reconnected stream while sleeping in c1, followed synchronously by advisor_ready on hcEvents.
    pushIssueEvent!({
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      kind: 'issue.edited',
      repository: 'repo-harness',
      ts: new Date(dualClock).toISOString(),
      data: { number: 3860, url: 'https://github.com/aimpact-inc/repo-harness/issues/3860' },
    });
    dualAdvisorStatus = 'idle';
    seatOnItem!({ type: 'event', seq: 2, terminal: 't10', event: 'turn', data: { state: 'idle' } });
    await c1;

    dualClock += 100;
    const c2 = await runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 10,
      reconnect_ms: 10,
      now: () => new Date(dualClock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: () => ({ close: () => {} }),
      signal: abort.signal,
    });
    expect(c2).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sentDual[1]!.text).toContain('changed=#3860');
  } finally {
    abort.abort();
  }
  } finally {
    if (prevGhBin === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = prevGhBin;
  }
});

test('multi-parent emitCapacityReadyIfEligible keeps standalone workshop intake separate from ready parent dispatch (#3833 R1)', async () => {
  const repo = createTempGitRepo('rh-autopilot-multi-parent-');
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  let workers = 5;
  let unitsByParent: Record<number, readonly (readonly number[])[]> = { 3799: [], 3810: [] };

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => fakeParents([3799, 3810], clock),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workers }, (_, i) => fakeAdvisorTerminal(`tw-${i}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: ({ parent }) => unitsByParent[parent] ?? [],
      readReadyStandaloneIssues: () => [3861],
    },
  });

  await tick(new Date(clock));
  workers = 4;
  clock += 10_000;
  await tick(new Date(clock), 'worker_changed');
  const standaloneOnlyNotice = sent.find(item => item.terminal === 't61s');
  expect(standaloneOnlyNotice?.text).toContain('[rh-notice] capacity-ready standalone');
  expect(standaloneOnlyNotice?.text).not.toContain('#3799');

  workers = 5;
  clock += 10_000;
  await tick(new Date(clock), 'worker_changed');
  unitsByParent = { 3799: [], 3810: [[3811]] };
  workers = 4;
  clock += 10_000;
  await tick(new Date(clock), 'worker_changed');
  const mixedNotice = sent.filter(item => item.terminal === 't61s').at(-1);
  expect(mixedNotice?.text).toContain('[rh-notice] capacity-ready #3810');
  expect(mixedNotice?.text).toContain('standalone=#3861');
  expect(mixedNotice?.text).toContain('workshop batch via orch-adv dual sign-off');
});

test.skipIf(process.platform === 'win32')('live watch advisor tick resolves seats and quota once across advisor check, standalone intake, and multiple active parents (#4031)', async () => {
  const repo = createTempGitRepo('rh-autopilot-single-probe-');
  const bin = mkdtempSync(join(tmpdir(), 'rh-autopilot-single-probe-bin-'));
  const ghCallsPath = join(bin, 'gh-calls.jsonl');
  const previousGhBin = process.env.REPO_HARNESS_GH_BIN;
  try {
    const fakeGh = join(bin, 'gh');
    writeFileSync(fakeGh, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(ghCallsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stderr.write('offline fixture\\n');
process.exit(1);
`, { mode: 0o755 });
    process.env.REPO_HARNESS_GH_BIN = fakeGh;

    const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
    const host = {
      ...fakeTimerHost(sent),
      ownTerminal: () => ({ status: 'observed' as const, address: 't-timer', state: 'live' as const, repository: '1186405141' }),
    };
    expect(advisorTimerTerminalRepository(host)).toBe(1186405141);

    let clock = Date.parse('2026-12-03T10:00:00.000Z');
    startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
    let workers = 5;
    let readSeatsCalls = 0;
    let readQuotaCalls = 0;

    const tick = advisorTimerTicker({
      repository_id: 1186405141,
      repo_root: repo,
      host,
      ports: {
        readState: () => readAutopilotState(repo),
        recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
        readParents: () => {
          const base = fakeParents([3799, 3810], clock);
          return {
            ...base,
            open_issues: [
              ...(base.open_issues ?? []),
              {
                number: 3861,
                title: 'Standalone #3861',
                url: 'https://github.com/aimpact-inc/repo-harness/issues/3861',
                created_at: new Date(clock).toISOString(),
                updated_at: new Date(clock).toISOString(),
                parent_number: null,
                sub_issues: { total: 0, completed: 0 },
                labels: ['tier:low', 'route:simple_fast'],
                blocker_count: 0,
                author_login: 'owner',
              },
            ],
          };
        },
        readBoardSnapshot: () => ({
          issues: [{ number: 3861, updated_at: new Date(clock).toISOString() }],
          pull_requests: [],
          plans: [],
          complete: true,
        }),
        reconcileAttentionWatch: () => ({ address: 'w1', started: false }),
        readSeats: () => {
          readSeatsCalls += 1;
          return readSeats();
        },
        readQuota: () => {
          readQuotaCalls += 1;
          return healthyQuotaReport(clock);
        },
        seatTerminals: () => ({
          status: 'observed',
          terminals: [
            fakeAdvisorTerminal('t10', 'idle', 'advisor'),
            fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
            ...Array.from({ length: workers }, (_, i) => fakeAdvisorTerminal(`tw-${i}`, 'working', 'worker')),
          ],
        }),
        isAdvisorInReset: () => false,
      },
    });

    await tick(new Date(clock));
    workers = 4;
    clock += 60 * 60_000;
    readSeatsCalls = 0;
    readQuotaCalls = 0;
    rmSync(ghCallsPath, { force: true });

    await tick(new Date(clock), 'worker_changed');

    const ghCalls = existsSync(ghCallsPath)
      ? readFileSync(ghCallsPath, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    // Standalone intake plus both active parents ran, yet seats and quota were resolved once for the whole tick.
    expect(ghCalls.length).toBeGreaterThanOrEqual(3);
    expect(readSeatsCalls).toBe(1);
    expect(readQuotaCalls).toBe(1);
  } finally {
    if (previousGhBin === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = previousGhBin;
    rmSync(bin, { recursive: true, force: true });
  }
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
  const scan = scanStandaloneIntakeCandidates({
    repo_root: '/tmp/unused', repository: standbyRepo, terminals: [], open_issues: issues,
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
  expect(scan.candidates.map(candidate => candidate.number)).toEqual([51, 54]);
  expect(scan.unavailable_issue_numbers).toEqual([]);
});

test('scanReadyStandaloneIssues reuses issue metadata and isolates per-candidate REST failures (#3833)', () => {
  const detailCalls: number[] = [];
  const result = scanReadyStandaloneIssues({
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
      if (num === 12) return { status: 1, stdout: '', stderr: 'HTTP 404 Not Found' };
      return { status: 0, stdout: '[]' };
    },
  });
  expect(detailCalls).toEqual([10, 12, 15, 1200]);
  expect(result).toEqual([10, 1200]);
});

test('scanStandaloneIntakeCandidates returns local and external blockers quota-independently while scanReadyStandaloneIssues excludes blocked issues (#3833)', () => {
  const clockIso = standbyTime;
  const openIssues = [standbyIssue(21), standbyIssue(22, 1), standbyIssue(23, 1)];
  const intakeGhRunner = (args: readonly string[]) => {
    const path = args[3]!;
    const authority = standbyIntakeAuthority(path);
    if (authority !== undefined) return authority;
    if (path.includes('/pulls?')) return { status: 0, stdout: '[]' };
    if (path.includes('issues/22/dependencies/')) return { status: 0, stdout: JSON.stringify([[standbyBlocker(21)]]) };
    if (path.includes('issues/23/dependencies/')) return { status: 0, stdout: JSON.stringify([[standbyBlocker(99, 'other/repo')]]) };
    if (path.includes('/comments?')) return { status: 0, stdout: '[]' };
    throw new Error('unexpected GitHub request ' + path);
  };

  const intakeCandidates = scanStandaloneIntakeCandidates({
    repo_root: '/tmp/unused',
    repository: 'aimpact-inc/repo-harness',
    open_issues: openIssues,
    terminals: [],
    gh_runner: intakeGhRunner,
  });
  expect(intakeCandidates).toEqual({
    candidates: [
      { number: 21, labels: ['tier:low', 'route:simple_fast'], open_local_blockers: [], has_external_open_blocker: false },
      { number: 22, labels: ['tier:low', 'route:simple_fast'], open_local_blockers: [21], has_external_open_blocker: false },
      { number: 23, labels: ['tier:low', 'route:simple_fast'], open_local_blockers: [], has_external_open_blocker: true },
    ],
    unavailable_issue_numbers: [],
  });

  expect(scanReadyStandaloneIssues({
    repo_root: '/tmp/unused',
    repository: 'aimpact-inc/repo-harness',
    open_issues: openIssues,
    terminals: [],
    seats: DEFAULT_SEATS_CONFIG,
    quota: seatAccountQuotas(healthyQuotaReport(Date.parse(clockIso)).accounts, DEFAULT_SEATS_CONFIG.routing),
    gh_runner: intakeGhRunner,
  })).toEqual([21]);

  const degradedIssues = [standbyIssue(21), { ...standbyIssue(24), blocker_count: undefined }, standbyIssue(25, 1),
    standbyIssue(26), standbyIssue(27), standbyIssue(28), { ...standbyIssue(29), blocker_count: undefined },
    standbyIssue(30, 1, ['status:deferred']), standbyIssue(31, 0, ['status:deferred']), { ...standbyIssue(32, 1), blocker_count: undefined }];
  const degradedStandaloneGhRunner = (args: readonly string[]) => {
    const path = args[3]!;
    const authority = standbyIntakeAuthority(path);
    if (authority !== undefined) return authority;
    if (path.includes('/pulls?')) return { status: 0, stdout: '[]' };
    if (path.includes('issues/25/dependencies/')) return { status: 0, stdout: '[[]]' };
    if (/issues\/(26|27|28)\/comments/u.test(path)) return { status: 1, stdout: '', stderr: 'HTTP 502 comment read' };
    return { status: 0, stdout: '[]' };
  };
  const degradedScan = scanStandaloneIntakeCandidates({
    repo_root: '/tmp/unused',
    repository: 'aimpact-inc/repo-harness',
    open_issues: degradedIssues,
    terminals: [{
      address: 'tw-29',
      name: 'rh-w29',
      agent: 'claude',
      state: 'live',
      status: 'working',
      status_kind: null,
      status_msg: null,
      status_ms: null,
      turn: 1,
      cwd: '/tmp/unused',
      where: null,
      agent_pid: 29,
      labels: { seat: 'worker', issue: '29' },
    }],
    gh_runner: degradedStandaloneGhRunner,
  });
  expect(degradedScan).toEqual({
    candidates: [
      { number: 21, labels: ['tier:low', 'route:simple_fast'], open_local_blockers: [], has_external_open_blocker: false },
    ],
    unavailable_issue_numbers: [24, 25, 26, 27, 28, 32],
  });

  let openPrCalls = 0;
  const failedOpenPrScan = scanStandaloneIntakeCandidates({
    repo_root: '/tmp/unused',
    repository: 'aimpact-inc/repo-harness',
    open_issues: [standbyIssue(41), standbyIssue(42), standbyIssue(43)],
    terminals: [],
    gh_runner: args => {
      const path = args[3]!;
      const authority = standbyIntakeAuthority(path);
      if (authority !== undefined) return authority;
      if (path.includes('/pulls?')) {
        openPrCalls += 1;
        return { status: 1, stdout: '', stderr: 'HTTP 502 open PR scan failed' };
      }
      throw new Error('unexpected GitHub request ' + path);
    },
  });
  expect(openPrCalls).toBe(1);
  expect(failedOpenPrScan).toEqual({
    candidates: [],
    unavailable_issue_numbers: [41, 42, 43],
  });

  const normalQuota = seatAccountQuotas(healthyQuotaReport(Date.parse(clockIso)).accounts, DEFAULT_SEATS_CONFIG.routing);
  expect(scanReadyStandaloneIssues({
    repo_root: '/tmp/unused',
    repository: 'aimpact-inc/repo-harness',
    open_issues: degradedIssues,
    terminals: [],
    seats: DEFAULT_SEATS_CONFIG,
    quota: normalQuota,
    gh_runner: degradedStandaloneGhRunner,
  })).toEqual([21]);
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
    quota: normalQuota,
  })).toBe('ineligible');
});

test('isTimerSelfPostEcho requires an advisor seat trace line and wakes on owner or orchestrator decisions (#3833)', async () => {
  const repo = createTempGitRepo('rh-autopilot-self-echo-');
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clock = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });

  let parentUpdatedAt = '2026-12-03T09:00:00.000Z';
  let parentBody = 'Parent #3799 spec v1';
  const parentBodyShaV1 = sha256Hex(parentBody);
  let parentLabels: readonly string[] = ['parent'];
  let parentComments = [
    { url: 'u1', created_at: '2026-12-03T09:00:00.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@a\nSeat: advisor t10` },
  ];

  // Advisor seat self-post suppresses echo; matching advisor_terminal succeeds and mismatched seat/terminal or missing trace wakes.
  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:25.000Z', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u2', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@b\nSeat: advisor t10` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(true);

  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:25.000Z', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u-owner-dec', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${DECISION_HEADER}\nDecision: prioritize #3850` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(false);

  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:25.000Z', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u-orch-dec', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${DECISION_HEADER}\nDecision: signed off\nSeat: orchestrator t61s` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(false);

  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:25.000Z', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u-other-adv', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@b\nSeat: advisor t99` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(false);

  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:26.000Z', body_sha256: sha256Hex('Parent #3799 spec v2'), labels: ['parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u2', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@b\nSeat: advisor t10` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(false);

  expect(isTimerSelfPostEcho({
    issue: { number: 3799, title: 'Parent #3799', updated_at: '2026-12-03T10:00:26.000Z', body_sha256: parentBodyShaV1, labels: ['P0', 'parent'], sub_issues: { total: 4, completed: 1 } },
    prior: { created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-03T09:00:00.000Z', title: 'Parent #3799', body_sha256: parentBodyShaV1, labels: ['parent'], sub_issues_total: 4, sub_issues_completed: 1 },
    thread: { truncated: false, comments: [{ url: 'u2', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@b\nSeat: advisor t10` }] },
    since_ms: clock,
    advisor_terminal: 't10',
  })).toBe(false);

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({
        ...fakeParents([3799], clock),
        open_issues: [{
          number: 3799,
          title: 'Parent #3799',
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: parentUpdatedAt,
          body: parentBody,
          labels: parentLabels,
          sub_issues: { total: 4, completed: 1 },
        }],
      }),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
        ],
      }),
      isAdvisorInReset: () => false,
      readIssueThread: () => ({ truncated: false, comments: parentComments }),
    },
  });

  // Initial tick sends; advisor posts advisor-plan & decision on parent #3799 carrying Seat: advisor t10.
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  parentUpdatedAt = '2026-12-03T10:00:35.000Z';
  parentComments = [
    ...parentComments,
    { url: 'u2', created_at: '2026-12-03T10:00:25.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@b\nSeat: advisor t10` },
    { url: 'u3', created_at: '2026-12-03T10:00:35.000Z', author_association: 'OWNER', body: `${DECISION_HEADER}\nRe: #3850\nSeat: advisor t10` },
  ];

  // 15m poll sees only advisor-seat self-posts -> suppressed cleanly (no early wake!).
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sent).toHaveLength(1);

  // Independently posted owner decision (without Seat: advisor t10) wakes the timer as an external issue change.
  parentUpdatedAt = '2026-12-03T10:16:00.000Z';
  parentComments = [
    ...parentComments,
    { url: 'u-owner', created_at: '2026-12-03T10:16:00.000Z', author_association: 'OWNER', body: `${DECISION_HEADER}\nDecision: ship #3850` },
  ];
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(2);
  expect(sent[1]!.text).toContain('changed=#3799');

  // Body edit arriving 1s after internal advisor decision post (inside 2s window) must NEVER be swallowed as a self-echo.
  parentComments = [
    ...parentComments,
    { url: 'u3b', created_at: '2026-12-03T10:31:05.000Z', author_association: 'OWNER', body: `${DECISION_HEADER}\nRe: #3850\nSeat: advisor t10` },
  ];
  parentUpdatedAt = '2026-12-03T10:31:06.000Z';
  parentBody = 'Parent #3799 spec v2';
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(3);
  expect(sent[2]!.text).toContain('changed=#3799');

  // External label edit within 1s of another advisor self-post also wakes instead of being swallowed.
  parentComments = [
    ...parentComments,
    { url: 'u4', created_at: '2026-12-03T10:47:20.000Z', author_association: 'OWNER', body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@c\nSeat: advisor t10` },
  ];
  parentUpdatedAt = '2026-12-03T10:47:21.000Z';
  parentLabels = ['P0', 'parent'];
  clock += 15 * 60_000;
  expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(4);
  expect(sent[3]!.text).toContain('changed=#3799');
});

test('createAdvisorTimerWatchConfig and ingestAdvisorTimerBotEvent honor gh upstream over origin fork remote and fall back when gh fails (#3833 R2)', async () => {
  const forkRepo = createTempGitRepo('rh-autopilot-fork-upstream-');
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/alice/repo-harness.git'], forkRepo).status).toBe(0);
  expect(run('git', ['remote', 'add', 'upstream', 'https://github.com/aimpact-inc/repo-harness.git'], forkRepo).status).toBe(0);

  const ghCalls: (readonly string[])[] = [];
  const upstreamGhRunner = (args: readonly string[]) => {
    ghCalls.push(args);
    return { status: 0, stdout: JSON.stringify({ full_name: 'aimpact-inc/repo-harness' }) };
  };

  const watchConfig = createAdvisorTimerWatchConfig({
    repository_id: 1186405141,
    repo_root: forkRepo,
    host: boardHostPorts(),
    advisor_timer_host: advisorTimerHostPorts(),
    gh_runner: upstreamGhRunner,
  });
  expect(watchConfig.repository).toBe('aimpact-inc/repo-harness');
  expect(ghCalls).toContainEqual(['api', '--hostname', 'github.com', 'repos/{owner}/{repo}']);

  // Ingest accepts upstream URL and rejects/ignores fork origin URL.
  expect(await ingestAdvisorTimerBotEvent({
    repo_root: forkRepo,
    gh_runner: upstreamGhRunner,
    payload: {
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      repository: 'repo-harness',
      kind: 'issue.opened',
      ts: '2026-12-03T10:00:00.000Z',
      data: { number: 3864, url: 'https://github.com/aimpact-inc/repo-harness/issues/3864' },
    },
  })).toEqual({ ok: true, accepted: true, issue: 3864, kind: 'issue.opened' });

  expect(await ingestAdvisorTimerBotEvent({
    repo_root: forkRepo,
    gh_runner: upstreamGhRunner,
    payload: {
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      repository: 'repo-harness',
      kind: 'issue.opened',
      ts: '2026-12-03T10:00:00.000Z',
      data: { number: 3865, url: 'https://github.com/alice/repo-harness/issues/3865' },
    },
  })).toEqual({ ok: true, accepted: false, reason: 'ignored' });

  // Verify the live CLI command `rh board advisor-timer event` honors REPO_HARNESS_GH_BIN (`gh repo set-default` upstream).
  const fakeGh = join(forkRepo, 'gh-upstream.sh');
  writeFileSync(fakeGh, '#!/bin/sh\nif [ "$1" = "api" ] && [ "$4" = "repos/{owner}/{repo}" ]; then\n  echo \'{"full_name":"aimpact-inc/repo-harness"}\'\n  exit 0\nfi\nexit 1\n', { mode: 0o755 });
  const prevGhBin = process.env.REPO_HARNESS_GH_BIN;
  const prevCwd = process.cwd();
  const prevExit = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
  process.env.REPO_HARNESS_GH_BIN = fakeGh;
  process.chdir(forkRepo);
  process.exitCode = 0;
  try {
    const program = new Command().name('rh');
    program.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts()));
    await program.parseAsync([
      'board', 'advisor-timer', 'event', '--payload', JSON.stringify({
        protocol: 'repo-harness.bot-event/v1',
        source: 'github',
        repository: 'repo-harness',
        kind: 'issue.edited',
        ts: '2026-12-03T10:01:00.000Z',
        data: { number: 3866, url: 'https://github.com/aimpact-inc/repo-harness/issues/3866' },
      }), '--json',
    ], { from: 'user' });
    expect(process.exitCode, stderr.join('')).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual({ ok: true, accepted: true, issue: 3866, kind: 'issue.edited' });
  } finally {
    process.chdir(prevCwd);
    out.mockRestore();
    err.mockRestore();
    process.exitCode = prevExit;
    if (prevGhBin === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = prevGhBin;
  }

  // Fallback to checkout remote only when `gh repo view` is unavailable.
  const singleOriginRepo = createTempGitRepo('rh-autopilot-single-origin-');
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/alice/repo-harness.git'], singleOriginRepo).status).toBe(0);
  const failingGhRunner = () => ({ status: 1, stdout: '', stderr: 'offline' });
  expect(createAdvisorTimerWatchConfig({
    repository_id: 42,
    repo_root: singleOriginRepo,
    host: boardHostPorts(),
    advisor_timer_host: advisorTimerHostPorts(),
    gh_runner: failingGhRunner,
  }).repository).toBe('alice/repo-harness');
  expect(await ingestAdvisorTimerBotEvent({
    repo_root: singleOriginRepo,
    gh_runner: failingGhRunner,
    payload: {
      protocol: 'repo-harness.bot-event/v1',
      source: 'github',
      repository: 'repo-harness',
      kind: 'issue.opened',
      ts: '2026-12-03T10:02:00.000Z',
      data: { number: 12, url: 'https://github.com/alice/repo-harness/issues/12' },
    },
  })).toEqual({ ok: true, accepted: true, issue: 12, kind: 'issue.opened' });
});

test('GitHub events Worker -> Bot webhook handler -> rh board advisor-timer event --repo wakes cycle immediately on stdin pipe (#3833)', async () => {
  const repo = createTempGitRepo('rh-autopilot-worker-e2e-');
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/aimpact-inc/repo-harness.git'], repo).status).toBe(0);
  const fakeGhBin = join(repo, 'fake-gh.sh');
  writeFileSync(fakeGhBin, '#!/bin/sh\necho \'{"nameWithOwner":"aimpact-inc/repo-harness"}\'\n', { mode: 0o755 });

  const { default: worker } = await import(join(import.meta.dir, '../assets/herdr/github-events/worker.mjs'));
  const { assertBotEvent } = await import(join(import.meta.dir, '../assets/herdr/github-events/bot-event.mjs'));

  const webhookSecret = 'worker-e2e-secret';
  const botKey = 'bot-e2e-key';
  const cliEntry = join(import.meta.dir, '../src/cli/index.ts');
  const forwardResults: number[] = [];

  // Reference Bot routine webhook receiver: validates Authorization + x-webhook-key + assertBotEvent,
  // then pipes verified stdin into `rh board advisor-timer event --repo <repo>` from an unrelated cwd.
  const botServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.headers.get('authorization') !== `Bearer ${botKey}` || request.headers.get('x-webhook-key') !== botKey) {
        return new Response('unauthorized', { status: 401 });
      }
      const rawBody = await request.text();
      const envelope = assertBotEvent(JSON.parse(rawBody));
      const forwarded = spawnSync(
        process.execPath,
        [cliEntry, 'board', 'advisor-timer', 'event', '--repo', repo, '--json'],
        {
          cwd: tmpdir(),
          input: JSON.stringify(envelope),
          encoding: 'utf8',
          env: { ...process.env, REPO_HARNESS_GH_BIN: fakeGhBin },
          timeout: 15_000,
        },
      );
      expect(forwarded.status, forwarded.stderr).toBe(0);
      const parsed = JSON.parse(forwarded.stdout) as { ok: boolean; accepted: boolean; issue: number };
      expect(parsed).toMatchObject({ ok: true, accepted: true });
      forwardResults.push(parsed.issue);
      return new Response('forwarded', { status: 200 });
    },
  });

  const abort = new AbortController();
  try {
    let clock = Date.parse('2026-12-03T12:00:00.000Z');
    startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
    let openIssues = [{
      number: 3799,
      title: 'Parent #3799',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      sub_issues: { total: 1, completed: 0 },
    }];
    const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
    const tick = advisorTimerTicker({
      repository_id: 1186405141,
      repo_root: repo,
      host: fakeTimerHost(sent),
      ports: {
        readState: () => readAutopilotState(repo),
        recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
        readParents: () => ({
          ...fakeParents([3799], clock),
          open_issues: openIssues,
        }),
        readSeats,
        readQuota: () => healthyQuotaReport(clock),
        seatTerminals: () => ({
          status: 'observed',
          terminals: [fakeAdvisorTerminal('t10', 'idle', 'advisor')],
        }),
        isAdvisorInReset: () => false,
      },
    });
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });

    const spoolSubscriber = createAdvisorTimerEventSpoolSubscriber({
      repo_root: repo,
      repository: 'aimpact-inc/repo-harness',
      poll_backup_ms: 20,
    });
    clock += 1_000;
    const cyclePromise = runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 60_000,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: abort.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 40));

    openIssues = [
      ...openIssues,
      {
        number: 3870,
        title: 'Webhook pushed issue #3870',
        url: 'https://github.com/aimpact-inc/repo-harness/issues/3870',
        created_at: new Date(clock).toISOString(),
        updated_at: new Date(clock).toISOString(),
        sub_issues: { total: 0, completed: 0 },
      },
    ];

    const kv = new Map<string, string>();
    const payload = JSON.stringify({
      action: 'labeled',
      sender: { login: 'alice' },
      repository: { id: 1186405141, name: 'repo-harness', default_branch: 'main' },
      issue: { number: 3870, title: 'Webhook pushed issue #3870', html_url: 'https://github.com/aimpact-inc/repo-harness/issues/3870' },
      label: { name: 'ready' },
    });
    const workerRes = await worker.fetch(new Request('https://events.example/', {
      method: 'POST',
      body: payload,
      headers: {
        'x-github-event': 'issues',
        'x-github-delivery': 'delivery-3870',
        'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(payload).digest('hex')}`,
      },
    }), {
      GITHUB_WEBHOOK_SECRET: webhookSecret,
      BOT_WEBHOOK_URL: `http://127.0.0.1:${botServer.port}/webhook`,
      BOT_WEBHOOK_KEY: botKey,
      ORCHESTRATOR_LOGIN: 'coord-bot',
      EVENTS_STATE: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, val: string) => { kv.set(key, val); } },
      EVENTS_QUEUE: { send: async () => {} },
    });
    expect(workerRes.status).toBe(200);
    expect(forwardResults).toEqual([3870]);

    const firstCycleSleep = await Promise.race([
      cyclePromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('advisor-timer cycle did not wake from forwarded webhook event within 3s')), 3_000)),
    ]);
    expect(firstCycleSleep).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
    clock += 100;
    const woke = await runAdvisorTimerCycle({
      repository_id: 1186405141,
      repository: 'aimpact-inc/repo-harness',
      tick,
      log_path: advisorTimerLogPath(1186405141, { HOME: repo }),
      refresh_ms: 10,
      now: () => new Date(clock),
      subscribeEvents: () => ({ close: () => {}, done: new Promise(() => {}) }),
      subscribeIssueEvents: spoolSubscriber,
      signal: abort.signal,
    });
    expect(woke).toMatchObject({ outcome: 'sent', terminal: 't10' });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('new=#3870');
  } finally {
    abort.abort();
    botServer.stop(true);
  }
});

test('normalizeParentHoldDigest keys scoped holds by repository + number case-insensitively and order-independently (#4288)', () => {
  expect(normalizeParentHoldDigest({
    status: 'held',
    holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-1', issues: [{ repository: 'aimpact-inc/gen-ui', number: 2 }] }],
  })).not.toBe(normalizeParentHoldDigest({
    status: 'held',
    holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-2', issues: [{ repository: 'astrozi-ai/mingli-ui', number: 2 }] }],
  }));
  expect(normalizeParentHoldDigest({
    status: 'held',
    holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-1', issues: [{ repository: 'Aimpact-Inc/Gen-UI', number: 2 }, { repository: 'astrozi-ai/mingli-ui', number: 2 }] }],
  })).toBe(normalizeParentHoldDigest({
    status: 'held',
    holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-9', issues: [{ repository: 'astrozi-ai/mingli-ui', number: 2 }, { repository: 'aimpact-inc/gen-ui', number: 2 }] }],
  }));
});

test('board fingerprint skips unchanged scheduled ticks (logged board_unchanged), wakes on PR head/check/issue/plan/hold changes, and separates same-tick receipts (#3828)', async () => {
  // 1. Pure fingerprint is order-independent and normalizes plan content without URL receipts (#3828 P3).
  const planBodyA = [
    'repo-harness plan',
    'Coordinator: https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-1',
    'Baseline: main@1234567',
    '',
    '```json',
    JSON.stringify({ protocol: 3, kind: 'repo-harness.plan', merge_order: [3828, 3829], holds: [], seat_limits: { worker: 5 } }),
    '```',
  ].join('\n');
  const planBodySameContentNewReceipt = [
    'repo-harness plan',
    'Coordinator: https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-2',
    'Baseline: main@2345678',
    'Supersedes: https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-100',
    'Adopts: https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-501',
    'Seat: orchestrator t61s',
    '',
    '```json',
    JSON.stringify({ protocol: 3, kind: 'repo-harness.plan', merge_order: [3828, 3829], holds: [], seat_limits: { worker: 5 } }),
    '```',
  ].join('\n');
  const planBodyChangedOrder = [
    'repo-harness plan',
    'Coordinator: https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-2',
    'Baseline: main@2345678',
    '',
    '```json',
    JSON.stringify({ protocol: 3, kind: 'repo-harness.plan', merge_order: [3829, 3828], holds: [], seat_limits: { worker: 5 } }),
    '```',
  ].join('\n');
  expect(normalizeParentPlanDigest(planBodyA)).toBe(normalizeParentPlanDigest(planBodySameContentNewReceipt));
  expect(normalizeParentPlanDigest(planBodyA)).not.toBe(normalizeParentPlanDigest(planBodyChangedOrder));

  const baseSnapshot = {
    issues: [
      { number: 3828, updated_at: '2026-12-03T09:00:00.000Z' },
      { number: 3799, updated_at: '2026-12-03T08:00:00.000Z' },
    ],
    pull_requests: [
      {
        number: 3901,
        head_sha: 'a'.repeat(40),
        is_draft: false,
        checks: [
          { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'lint', status: 'SUCCESS', conclusion: null },
        ],
      },
    ],
    plans: [{ parent: 3799, plan_digest: normalizeParentPlanDigest(planBodyA), hold_digest: null }],
  };
  const reorderedSnapshot = {
    issues: [...baseSnapshot.issues].reverse(),
    pull_requests: [{ ...baseSnapshot.pull_requests[0]!, checks: [...baseSnapshot.pull_requests[0]!.checks].reverse() }],
    plans: baseSnapshot.plans,
  };
  expect(computeBoardFingerprint(baseSnapshot)).toBe(computeBoardFingerprint(reorderedSnapshot));
  expect(computeBoardFingerprint({
    ...baseSnapshot,
    pull_requests: [{ ...baseSnapshot.pull_requests[0]!, head_sha: 'b'.repeat(40) }],
  })).not.toBe(computeBoardFingerprint(baseSnapshot));

  // 2. Wire-format reader decodes REST open PR, check-run and commit-status pages and normalized parent plan/hold state (ignoring URL receipts).
  const repo = createTempGitRepo('rh-autopilot-fingerprint-');
  const home = tmpWorkspace('rh-autopilot-fingerprint-home-');
  cleanupPaths.push(home);
  const logPath = advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: home });
  const snapFromGh = readBoardFingerprintSnapshot({
    repo_root: repo,
    repository: 'aimpact-inc/repo-harness',
    parents: [3799],
    open_issues: [{
      number: 3799,
      title: 'Parent #3799',
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-03T08:00:00.000Z',
      sub_issues: { total: 2, completed: 0 },
    }],
    gh_runner: args => {
      const path = args[3]!;
      const head_sha = 'a'.repeat(40);
      if (path.includes('/pulls?')) return { status: 0, stdout: JSON.stringify([standbyPr(3901, '')]) };
      if (path.includes('/check-runs?')) {
        const check = { head_sha, name: 'Required / CI', status: 'completed', conclusion: 'success',
          completed_at: standbyTime, started_at: standbyTime, details_url: null, app: null, check_suite: { id: 1 } };
        const check_runs = path.includes('filter=latest') ? [check] : [check, { ...check, conclusion: 'failure' }];
        return { status: 0, stdout: JSON.stringify([{ total_count: check_runs.length, check_runs }]) };
      }
      if (path.includes('/statuses?')) return { status: 0, stdout: JSON.stringify([
        [{ context: 'deploy/preview', state: 'success', created_at: standbyTime, target_url: null }],
        [{ context: 'deploy/preview', state: 'failure', created_at: '2026-12-02T10:00:00Z', target_url: null }],
      ]) };
      throw new Error('unexpected GitHub request ' + path);
    },
    readIssueThread: () => ({
      truncated: false,
      comments: [
        {
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-100',
          created_at: '2026-12-03T07:00:00Z',
          author_association: 'OWNER',
          body: planBodyA,
        },
        {
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-200',
          created_at: '2026-12-03T07:30:00Z',
          author_association: 'OWNER',
          body: planBodySameContentNewReceipt,
        },
      ],
    }),
  });
  expect(snapFromGh.complete).toBe(true);
  expect(snapFromGh.plans).toEqual([{
    parent: 3799,
    plan_digest: normalizeParentPlanDigest(planBodyA),
    hold_digest: null,
  }]);
  expect(snapFromGh.pull_requests).toEqual([{
    number: 3901,
    head_sha: 'a'.repeat(40),
    is_draft: false,
    checks: [
      { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'deploy/preview', status: 'SUCCESS', conclusion: null },
    ],
  }]);

  // 3. Scheduled due tick skips unchanged board (logged board_unchanged) and sends when PR head/check, plan content, owner hold, or scope changes.
  let clock = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
  let issueUpdatedAt = '2026-12-03T09:00:00.000Z';
  let issueBody = 'parent body';
  let prHead = 'a'.repeat(40);
  let checkConclusion: string | null = 'IN_PROGRESS';
  let planBody = planBodyA;
  let threadComments: Array<{ readonly url: string; readonly created_at: string; readonly author_association: string; readonly body: string }> = [];

  const tick = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repo,
    host: fakeTimerHost(sent),
    ports: {
      readState: () => readAutopilotState(repo),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
      readParents: () => ({
        ...fakeParents([3799], Date.parse(issueUpdatedAt)),
        open_issues: [{
          number: 3799,
          title: 'Parent #3799',
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3799',
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: issueUpdatedAt,
          body: issueBody,
          labels: ['parent'],
          sub_issues: { total: 4, completed: 1 },
        }],
      }),
      readBoardSnapshot: ({ open_issues }) => ({
        issues: open_issues.map(issue => ({ number: issue.number, updated_at: issue.updated_at })),
        pull_requests: [{
          number: 3901,
          head_sha: prHead,
          is_draft: false,
          checks: [{ name: 'Required / CI', status: checkConclusion === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: checkConclusion === 'IN_PROGRESS' ? null : checkConclusion }],
        }],
        plans: [{ parent: 3799, plan_digest: normalizeParentPlanDigest(planBody), hold_digest: null }],
        complete: true,
      }),
      readIssueThread: () => ({ truncated: false, comments: threadComments }),
      readSeats,
      readQuota: () => healthyQuotaReport(clock),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
        ],
      }),
      isAdvisorInReset: () => false,
    },
  });

  const step = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick,
    log_path: logPath,
    now: () => new Date(clock),
    sleep: async () => {},
  });

  // First due tick sends.
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(1);

  // Advisor self-post echo (new advisor-plan URL + parent updated_at bump) and identical plan content are separated from board inputs -> skips as board_unchanged!
  issueUpdatedAt = '2026-12-03T10:00:30.000Z';
  planBody = planBodySameContentNewReceipt;
  threadComments = [{
    url: 'https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-501',
    created_at: '2026-12-03T10:00:30.000Z',
    author_association: 'OWNER',
    body: `${ADVISOR_PLAN_HEADER}\nBaseline: main@1234567\nSeat: advisor t10`,
  }];

  // 5 consecutive unchanged hourly ticks skip with board_unchanged and NEVER trigger autopilot-stalled.
  for (let hour = 1; hour <= 5; hour += 1) {
    clock += 60 * 60_000;
    expect(await step()).toMatchObject({ outcome: 'skipped', reason: 'board_unchanged', next_due_ms: 60 * 60_000 });
  }
  expect(sent).toHaveLength(1);

  // Inserting a real owner hold alongside an advisor self-post in the same window still sends on the next due tick (#3828 P3).
  issueUpdatedAt = '2026-12-03T15:05:00.000Z';
  threadComments = [
    ...threadComments,
    {
      url: 'https://github.com/aimpact-inc/repo-harness/issues/3799#issuecomment-502',
      created_at: '2026-12-03T15:05:00.000Z',
      author_association: 'OWNER',
      body: 'repo-harness merge hold\nReason: wait for owner release',
    },
  ];
  clock += 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(2);

  // Editing issue scope without a new comment (even after an absorbed self-post) still sends on the next due tick.
  issueUpdatedAt = '2026-12-03T16:10:00.000Z';
  issueBody = 'parent body updated scope';
  threadComments = [];
  clock += 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(3);

  // PR check turns SUCCESS -> next due tick sends.
  checkConclusion = 'SUCCESS';
  clock += 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(4);

  // PR head SHA changes -> next due tick sends.
  prHead = 'b'.repeat(40);
  clock += 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(5);

  // Normalized plan content changes -> next due tick sends.
  planBody = planBodyChangedOrder;
  clock += 60 * 60_000;
  expect(await step()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sent).toHaveLength(6);

  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.filter(record => record.outcome === 'skipped' && record.reason === 'board_unchanged')).toHaveLength(5);
});

test('early tick cancels after capacity-ready + dispatch (by worker rise or last_dispatch_at) and falls back without dispatch; auto-pilot off keeps event wakes without scheduled ticks (#3828)', async () => {
  // 1. Cooldown drop -> capacity-ready delivered -> worker count rises (still < target 5) -> early tick cancelled.
  const repoA = createTempGitRepo('rh-autopilot-cancel-busy-');
  const sentA: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockA = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repoA, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockA) });
  let workersA = 4;
  const tickA = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoA,
    host: fakeTimerHost(sentA),
    ports: {
      readState: () => readAutopilotState(repoA),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoA, now }),
      readParents: () => fakeParents([3799], clockA),
      readSeats,
      readQuota: () => healthyQuotaReport(clockA),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workersA }, (_, idx) => fakeAdvisorTerminal(`tw-${idx}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: () => [[3828]],
    },
  });

  expect(await tickA(new Date(clockA))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  clockA += 5 * 60_000;
  workersA = 3;
  expect(await tickA(new Date(clockA), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentA).toHaveLength(2);
  expect(sentA[1]!.terminal).toBe('t61s');
  expect(sentA[1]!.text).toContain('[rh-notice] capacity-ready #3799');

  // Orchestrator dispatches 1 unit (busy 3 -> 4, still < target 5) -> delivery-measured early fallback (10:20) is cancelled.
  clockA += 60_000;
  workersA = 4;
  expect(await tickA(new Date(clockA), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clockA = Date.parse('2026-12-03T10:15:00.000Z');
  expect(await tickA(new Date(clockA))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  clockA = Date.parse('2026-12-03T10:20:00.000Z');
  expect(await tickA(new Date(clockA))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentA).toHaveLength(2);

  // 2. Post-cooldown drop (+20m) -> capacity-ready delivered WITHOUT firing early tick in the same cycle; recordBoardDispatch cancels the deferred early tick.
  const repoB = createTempGitRepo('rh-autopilot-cancel-stamp-');
  const sentB: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockB = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repoB, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockB) });
  let workersB = 4;
  const tickB = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoB,
    host: fakeTimerHost(sentB),
    ports: {
      readState: () => readAutopilotState(repoB),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoB, now }),
      readParents: () => fakeParents([3799], clockB),
      readSeats,
      readQuota: () => healthyQuotaReport(clockB),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workersB }, (_, idx) => fakeAdvisorTerminal(`tw-${idx}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: () => [[3828]],
    },
  });

  expect(await tickB(new Date(clockB))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  clockB += 20 * 60_000;
  workersB = 3;
  expect(await tickB(new Date(clockB), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentB).toHaveLength(2);
  expect(sentB[1]!.text).toContain('[rh-notice] capacity-ready #3799');

  // Dispatch timestamp recorded at +21m cancels the deferred early tick even if busy worker count stayed at 3.
  recordBoardDispatch({ repo_root: repoB, now: new Date(clockB + 60_000) });
  clockB += 15 * 60_000;
  expect(await tickB(new Date(clockB))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentB).toHaveLength(2);

  // 3. When no dispatch follows capacity-ready, the early tick still fires after the 15m window.
  const repoC = createTempGitRepo('rh-autopilot-early-fallback-');
  const sentC: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockC = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repoC, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockC) });
  let workersC = 4;
  const tickC = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoC,
    host: fakeTimerHost(sentC),
    ports: {
      readState: () => readAutopilotState(repoC),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoC, now }),
      readParents: () => fakeParents([3799], clockC),
      readSeats,
      readQuota: () => healthyQuotaReport(clockC),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workersC }, (_, idx) => fakeAdvisorTerminal(`tw-${idx}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: () => [[3828]],
    },
  });

  expect(await tickC(new Date(clockC))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  clockC += 5 * 60_000;
  workersC = 3;
  expect(await tickC(new Date(clockC), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentC).toHaveLength(2);
  clockC = Date.parse('2026-12-03T10:15:00.000Z');
  expect(await tickC(new Date(clockC))).toMatchObject({ outcome: 'skipped', reason: 'not_due', next_due_ms: 5 * 60_000 });
  clockC = Date.parse('2026-12-03T10:20:00.000Z');
  expect(await tickC(new Date(clockC))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentC).toHaveLength(3);

  // 4. Auto-pilot OFF runs no scheduled plan ticks (even across 4 hours) while keeping hcEvents (worker_changed, advisor_ready, orchestrator_ready) and issue_changed wakes active.
  const repoOff = createTempGitRepo('rh-autopilot-off-events-');
  const sentOff: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockOff = Date.parse('2026-12-03T10:00:00.000Z');
  let advisorOffStatus = 'working';
  let offPrHead = 'a'.repeat(40);
  const tickOff = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoOff,
    host: fakeTimerHost(sentOff),
    ports: {
      readState: () => readAutopilotState(repoOff),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoOff, now }),
      readParents: () => ({
        ...fakeParents([3799], clockOff),
        open_issues: [{
          number: 3828,
          title: 'Issue #3828',
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3828',
          created_at: '2026-12-03T13:00:00.000Z',
          updated_at: '2026-12-03T13:00:00.000Z',
          sub_issues: { total: 0, completed: 0 },
        }],
      }),
      readBoardSnapshot: ({ open_issues }) => ({
        issues: open_issues.map(issue => ({ number: issue.number, updated_at: issue.updated_at })),
        pull_requests: [{
          number: 3901,
          head_sha: offPrHead,
          is_draft: false,
          checks: [{ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        }],
        plans: [],
        complete: true,
      }),
      readSeats,
      readQuota: () => healthyQuotaReport(clockOff),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', advisorOffStatus, 'advisor')] }),
      isAdvisorInReset: () => false,
    },
  });

  for (const offsetHours of [0, 2, 4]) {
    clockOff = Date.parse('2026-12-03T10:00:00.000Z') + offsetHours * 3_600_000;
    expect(await tickOff(new Date(clockOff))).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  }
  expect(sentOff).toHaveLength(0);

  // Issue event wake while advisor is working defers on advisor_busy, then advisor_ready wakes and delivers [rh-advisor-timer].
  expect(await tickOff(new Date(clockOff), 'issue_changed', { issue_changed: true, issue_refs: [3828] }))
    .toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  advisorOffStatus = 'idle';
  clockOff += 1_000;
  expect(await tickOff(new Date(clockOff), 'advisor_ready')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentOff).toHaveLength(1);
  expect(sentOff[0]!.text).toContain('[rh-advisor-timer]');
  expect(sentOff[0]!.text).toContain('changed=#3828');

  // Completing the advisor turn emits advisor_ready with an unchanged board -> skips board_unchanged (no echo loop).
  clockOff += 5_000;
  expect(await tickOff(new Date(clockOff), 'advisor_ready')).toMatchObject({ outcome: 'skipped', reason: 'board_unchanged' });
  expect(sentOff).toHaveLength(1);

  // Worker completion (worker_changed) with auto-pilot OFF and no open-issue timestamp delta still delivers [rh-advisor-timer].
  clockOff += 10_000;
  expect(await tickOff(new Date(clockOff), 'worker_changed')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentOff).toHaveLength(2);
  expect(sentOff[1]!.text).toContain('[rh-advisor-timer]');
  expect(sentOff[1]!.text).toContain('mode=event');

  // Worker completion while advisor is busy stays pending and delivers once advisor_ready arrives.
  advisorOffStatus = 'working';
  clockOff += 10_000;
  expect(await tickOff(new Date(clockOff), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
  advisorOffStatus = 'idle';
  clockOff += 1_000;
  expect(await tickOff(new Date(clockOff), 'advisor_ready')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentOff).toHaveLength(3);

  // orchestrator_ready wakes when board state changed since the last tick, and skips board_unchanged when idle with unchanged board.
  offPrHead = 'b'.repeat(40);
  clockOff += 1_000;
  expect(await tickOff(new Date(clockOff), 'orchestrator_ready')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentOff).toHaveLength(4);
  clockOff += 1_000;
  expect(await tickOff(new Date(clockOff), 'orchestrator_ready')).toMatchObject({ outcome: 'skipped', reason: 'board_unchanged' });
  expect(sentOff).toHaveLength(4);
});

test('every fault/stall skip reason escalates [rh-attention] P1 autopilot-stalled <reason> once at 4 in a row, while autopilot status reports last_dispatch_at and latest_skip_reason (#3829)', async () => {
  const skipScenarios = [
    'quota_unknown',
    'quota_unavailable',
    'board_unavailable',
    'hc_unavailable',
    'advisor_seat_absent',
    'advisor_seat_ambiguous',
    'advisor_quota_exhausted',
    'timer_lock_busy',
    'advisor_busy',
    'advisor_status_unknown',
    'advisor_in_reset',
  ] as const;

  for (const reason of skipScenarios) {
    const repo = createTempGitRepo(`rh-autopilot-stall-${reason}-`);
    const sent: Array<{ readonly terminal: string; readonly text: string }> = [];
    let clock = Date.parse('2026-12-03T10:00:00.000Z');
    startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clock) });
    let faultActive = false;
    const codexAdvisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'codex' as const, model: 'gpt-6.2-sol', effort: 'high', advisor_model: null };
    const seatsForScenario = reason === 'advisor_quota_exhausted'
      ? { ...DEFAULT_SEATS_CONFIG, advisor: codexAdvisor, routing: { ...DEFAULT_SEATS_CONFIG.routing, codex_credit_mode: 'off' as const } }
      : DEFAULT_SEATS_CONFIG;

    const tick = advisorTimerTicker({
      repository_id: 1186405141,
      repo_root: repo,
      host: fakeTimerHost(sent),
      ports: {
        readState: () => readAutopilotState(repo),
        recordTick: now => recordAutopilotAdvisorTick({ repo_root: repo, now }),
        readParents: () => {
          if (faultActive && reason === 'board_unavailable') {
            throw new BoardParentsError('parents_github_failed', 'HTTP 503');
          }
          return fakeParents([3799], clock);
        },
        readSeats: () => ({ seats: seatsForScenario, overrides: {} }),
        readQuota: () => {
          if (faultActive && reason === 'quota_unavailable') throw new Error('quota offline');
          if (faultActive && reason === 'quota_unknown') return staleClaudeQuotaReport(clock);
          if (faultActive && reason === 'advisor_quota_exhausted') return exhaustedCodexQuotaReport(clock, clock + 10 * 60_000);
          return healthyQuotaReport(clock);
        },
        seatTerminals: () => {
          if (faultActive && reason === 'hc_unavailable') return { status: 'unavailable', reason: 'hc ls failed' };
          if (faultActive && reason === 'advisor_seat_absent') {
            return { status: 'observed', terminals: [fakeAdvisorTerminal('t61s', 'idle', 'orchestrator')] };
          }
          if (faultActive && reason === 'advisor_seat_ambiguous') {
            return {
              status: 'observed',
              terminals: [
                fakeAdvisorTerminal('t10', 'idle', 'advisor'),
                fakeAdvisorTerminal('t11', 'idle', 'advisor'),
                fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
              ],
            };
          }
          const advisorStatus = !faultActive
            ? 'idle'
            : reason === 'advisor_busy'
              ? 'working'
              : reason === 'advisor_status_unknown'
                ? null
                : 'idle';
          return {
            status: 'observed',
            terminals: [
              fakeAdvisorTerminal('t10', advisorStatus, 'advisor'),
              fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
            ],
          };
        },
        isAdvisorInReset: () => faultActive && reason === 'advisor_in_reset',
      },
    });

    // Seed live orchestrator observation on an initial healthy tick (needed especially for hc_unavailable).
    expect(await tick(new Date(clock))).toMatchObject({ outcome: 'sent', terminal: 't10' });
    sent.length = 0;

    faultActive = true;
    clock += 60 * 60_000;
    const heldLock = reason === 'timer_lock_busy'
      ? acquireExclusiveDirectoryLock(resolveGitCommonDirectory(repo), ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH)
      : null;
    try {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const result = await tick(new Date(clock));
        expect(result, `${reason} attempt ${attempt}`).toMatchObject({ outcome: 'skipped', reason });
        if (attempt < AUTOPILOT_STALL_THRESHOLD) {
          expect(sent, `${reason} attempt ${attempt} should not alert yet`).toHaveLength(0);
        } else {
          expect(sent, `${reason} attempt ${attempt} should alert once`).toHaveLength(1);
          expect(sent[0]!.terminal).toBe('t61s');
          expect(sent[0]!.text).toContain(`[rh-attention] P1 autopilot-stalled ${reason}`);
        }
        clock += 15 * 60_000;
      }
    } finally {
      heldLock?.release();
    }
  }

  // rh autopilot status (JSON + text) reports last_dispatch_at and latest_skip_reason / latest_skip_at.
  const statusRepo = createTempGitRepo('rh-autopilot-status-3829-');
  const statusHome = tmpWorkspace('rh-autopilot-status-3829-home-');
  cleanupPaths.push(statusHome);
  const env = { ...process.env, REPO_HARNESS_HOME: statusHome };
  const t0 = new Date('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: statusRepo, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: t0 });
  const dispatchAt = new Date('2026-12-03T10:05:00.000Z');
  expect(recordBoardDispatch({ repo_root: statusRepo, now: dispatchAt })).toBe('2026-12-03T10:05:00.000Z');
  expect(readLastBoardDispatchAt(statusRepo)).toBe('2026-12-03T10:05:00.000Z');
  const statusLogPath = advisorTimerLogPath(98765, env);
  appendAdvisorTimerLog(statusLogPath, {
    at: '2026-12-03T10:15:00.000Z',
    repository_id: 98765,
    outcome: 'skipped',
    terminal: null,
    reason: 'quota_unknown',
    detail: 'required quota unknown',
  });
  appendAdvisorTimerLog(statusLogPath, {
    at: '2026-12-03T10:30:00.000Z',
    repository_id: 98765,
    outcome: 'sent',
    terminal: 't10',
    reason: null,
    detail: null,
  });

  const statusPorts: AutopilotCommandPorts = {
    cwd: () => statusRepo,
    now: () => t0,
    env,
    readParked: () => [],
    readRepositoryId: () => 98765,
  };
  const jsonStatus = await runAutopilotCli(['autopilot', 'status', '--json'], statusPorts);
  expect(jsonStatus.exitCode).toBe(0);
  expect(JSON.parse(jsonStatus.stdout)).toMatchObject({
    enabled: true,
    last_dispatch_at: '2026-12-03T10:05:00.000Z',
    latest_skip_reason: 'quota_unknown',
    latest_skip_at: '2026-12-03T10:15:00.000Z',
  });

  const textStatus = await runAutopilotCli(['autopilot', 'status'], statusPorts);
  expect(textStatus.exitCode).toBe(0);
  expect(textStatus.stdout).toContain('Last dispatch: 2026-12-03T10:05:00.000Z');
  expect(textStatus.stdout).toContain('Latest skip: quota_unknown (2026-12-03T10:15:00.000Z)');
});

test('advisor-timer isolates OFF and unknown baselines from scheduled cadences, retains capacity-ready fallback windows, handles OFF incomplete/poll/coalesced/missed wakes, and clears doctor stall streaks on stop (#3828, #3829 R2)', async () => {
  const staticSnapshot = ({ open_issues }: { readonly open_issues: readonly { readonly number: number; readonly updated_at: string }[] }) => ({
    issues: open_issues.map(issue => ({ number: issue.number, updated_at: issue.updated_at })),
    pull_requests: [{
      number: 3901,
      head_sha: 'a'.repeat(40),
      is_draft: false,
      checks: [{ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    }],
    plans: [],
    complete: true,
  });

  // 1. P1 scheduled-fingerprint-baseline: OFF-mode send and ON-mode unknown timeout never seed scheduled board_unchanged.
  const repoBaseline = createTempGitRepo('rh-autopilot-r2-baseline-');
  const sentBaseline: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockBaseline = Date.parse('2026-12-03T10:00:00.000Z');
  let sendStatus: 'sent' | 'unknown' = 'sent';
  const tickBaseline = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoBaseline,
    host: {
      send(terminal, text) {
        sentBaseline.push({ terminal, text });
        return sendStatus === 'unknown'
          ? { status: 'unknown', reason: 'timeout', detail: 'hc send timed out' }
          : { status: 'sent' };
      },
    },
    ports: {
      readState: () => readAutopilotState(repoBaseline),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoBaseline, now }),
      readParents: () => fakeParents([3799], clockBaseline),
      readBoardSnapshot: staticSnapshot,
      readSeats,
      readQuota: () => healthyQuotaReport(clockBaseline),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle', 'advisor')] }),
      isAdvisorInReset: () => false,
    },
  });

  expect(await tickBaseline(new Date(clockBaseline), 'worker_changed')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentBaseline).toHaveLength(1);
  // Activate auto-pilot at 10:05 with identical board -> first default ON cadence (+60m from last tick) sends [rh-autopilot] rather than skipping board_unchanged; unknown outcome keeps 60m cooldown without poisoning baseline.
  startAutopilot({ repo_root: repoBaseline, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockBaseline + 5 * 60_000) });
  clockBaseline += 60 * 60_000;
  sendStatus = 'unknown';
  expect(await tickBaseline(new Date(clockBaseline))).toMatchObject({ outcome: 'unknown', reason: 'timeout' });
  expect(sentBaseline).toHaveLength(2);
  expect(sentBaseline[1]!.text).toContain('[rh-autopilot]');
  // Within 60m cadence after unknown send -> cooldown holds (not_due).
  clockBaseline += 30 * 60_000;
  expect(await tickBaseline(new Date(clockBaseline))).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentBaseline).toHaveLength(2);
  // At +60m with restored send and unchanged board -> sends rather than skipping board_unchanged.
  clockBaseline += 30 * 60_000;
  sendStatus = 'sent';
  expect(await tickBaseline(new Date(clockBaseline))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentBaseline).toHaveLength(3);
  // Confirm next cadence with unchanged board now skips as board_unchanged from the confirmed ON send.
  clockBaseline += 60 * 60_000;
  expect(await tickBaseline(new Date(clockBaseline))).toMatchObject({ outcome: 'skipped', reason: 'board_unchanged' });
  expect(sentBaseline).toHaveLength(3);

  // 2. P1 off-ready-echo-loop: OFF mode incomplete snapshot allows worker/issue wakes but blocks bare advisor_ready/orchestrator_ready loops.
  const repoIncomplete = createTempGitRepo('rh-autopilot-r2-incomplete-');
  const sentIncomplete: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockIncomplete = Date.parse('2026-12-03T10:00:00.000Z');
  let incompleteIssueUpdatedAt = '2026-12-03T09:00:00.000Z';
  const tickIncomplete = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoIncomplete,
    host: fakeTimerHost(sentIncomplete),
    ports: {
      readState: () => readAutopilotState(repoIncomplete),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoIncomplete, now }),
      readParents: () => ({
        ...fakeParents([3799], clockIncomplete),
        open_issues: [{
          number: 3828,
          title: 'Issue #3828',
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3828',
          created_at: '2026-12-03T09:00:00.000Z',
          updated_at: incompleteIssueUpdatedAt,
          sub_issues: { total: 0, completed: 0 },
        }],
      }),
      readBoardSnapshot: ({ open_issues }) => ({ ...staticSnapshot({ open_issues }), complete: false }),
      readSeats,
      readQuota: () => healthyQuotaReport(clockIncomplete),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle', 'advisor')] }),
      isAdvisorInReset: () => false,
    },
  });

  expect(await tickIncomplete(new Date(clockIncomplete), 'worker_changed')).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(await tickIncomplete(new Date(clockIncomplete + 1_000), 'advisor_ready')).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(await tickIncomplete(new Date(clockIncomplete + 2_000), 'orchestrator_ready')).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sentIncomplete).toHaveLength(1);
  // Incomplete snapshot still delivers an explicit issue_changed wake.
  incompleteIssueUpdatedAt = '2026-12-03T10:00:03.000Z';
  expect(await tickIncomplete(new Date(clockIncomplete + 3_000), 'issue_changed', { issue_changed: true, issue_refs: [3828] }))
    .toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentIncomplete).toHaveLength(2);

  // 3. P1 off-lost-event-wakes: wake hub preserves worker_changed alongside advisor_ready, detects worker completion in missed snapshots, and OFF mode 15m poll detects edited issues.
  const repoLost = createTempGitRepo('rh-autopilot-r2-off-wakes-');
  const homeLost = tmpWorkspace('rh-autopilot-r2-off-home-');
  cleanupPaths.push(homeLost);
  const sentLost: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockLost = Date.parse('2026-12-03T10:00:00.000Z');
  let issue3828UpdatedAt = '2026-12-03T09:00:00.000Z';
  const tickLost = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoLost,
    host: fakeTimerHost(sentLost),
    ports: {
      readState: () => readAutopilotState(repoLost),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoLost, now }),
      readParents: () => ({
        ...fakeParents([3799], clockLost),
        open_issues: [{
          number: 3828,
          title: 'Issue #3828',
          url: 'https://github.com/aimpact-inc/repo-harness/issues/3828',
          created_at: '2026-12-03T09:00:00.000Z',
          updated_at: issue3828UpdatedAt,
          sub_issues: { total: 0, completed: 0 },
        }],
      }),
      readBoardSnapshot: staticSnapshot,
      readSeats,
      readQuota: () => healthyQuotaReport(clockLost),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'idle', 'advisor')] }),
      isAdvisorInReset: () => false,
    },
  });

  let emitHcItem: ((item: HcStreamItem) => void) | null = null;
  const runLostCycle = () => runAdvisorTimerCycle({
    repository_id: 1186405141,
    tick: tickLost,
    log_path: advisorTimerLogPath(1186405141, { REPO_HARNESS_HOME: homeLost }),
    now: () => new Date(clockLost),
    refresh_ms: 60_000,
    subscribeEvents: (_labels, onItem) => {
      emitHcItem = onItem;
      onItem({
        type: 'snapshot',
        seq: 1,
        terminals: [
          { address: 't10', name: 'advisor', state: 'live', labels: { [RH_LABEL.seat]: 'advisor' }, status: { state: 'idle' }, turn: 1, pid: 100, foreground: null, reason: null },
          { address: 't20', name: 'worker-opus', state: 'live', labels: { [RH_LABEL.seat]: 'worker-opus' }, status: { state: 'working' }, turn: 1, pid: 200, foreground: null, reason: null },
        ],
      });
      return { close() {}, done: Promise.resolve() };
    },
  });

  // Initial OFF baseline cycle subscribes without sending.
  expect(await runLostCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sentLost).toHaveLength(0);
  // Queue worker_changed + advisor_ready in the same wake window -> worker_changed is preserved and delivers on unchanged board.
  clockLost += 10_000;
  emitHcItem!({ type: 'event', seq: 2, terminal: 't20', event: 'status', data: { status: 'idle' } });
  emitHcItem!({ type: 'event', seq: 3, terminal: 't10', event: 'turn', data: { state: 'idle' } });
  expect(await runLostCycle()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentLost).toHaveLength(1);
  // Subsequent worker busy -> missed snapshot settling t20 to idle triggers OFF-mode delivery.
  emitHcItem!({ type: 'event', seq: 4, terminal: 't20', event: 'status', data: { status: 'working' } });
  clockLost += 10_000;
  emitHcItem!({
    type: 'missed',
    seq: 10,
    terminals: [
      { address: 't10', name: 'advisor', state: 'live', labels: { [RH_LABEL.seat]: 'advisor' }, status: { state: 'idle' }, turn: 2, pid: 100, foreground: null, reason: null },
      { address: 't20', name: 'worker-opus', state: 'live', labels: { [RH_LABEL.seat]: 'worker-opus' }, status: { state: 'idle' }, turn: 2, pid: 200, foreground: null, reason: null },
    ],
  });
  expect(await runLostCycle()).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentLost).toHaveLength(2);
  // Open-issue edit without webhook stays skipped before 15m poll, then delivers at >=15m.
  clockLost += 5 * 60_000;
  issue3828UpdatedAt = '2026-12-03T10:05:00.000Z';
  expect(await tickLost(new Date(clockLost))).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(sentLost).toHaveLength(2);
  clockLost += 10 * 60_000;
  expect(await tickLost(new Date(clockLost))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentLost).toHaveLength(3);
  expect(sentLost[2]!.text).toContain('changed=#3828');

  // 4. P1 capacity-ready-fallback-window: 14m59s drop pushes fallback to +15m from delivery, and board_unchanged drop still arms 15m fallback.
  const repoWindow = createTempGitRepo('rh-autopilot-r2-window-');
  const sentWindow: Array<{ readonly terminal: string; readonly text: string }> = [];
  let clockWindow = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repoWindow, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockWindow) });
  let workersWindow = 4;
  const tickWindow = advisorTimerTicker({
    repository_id: 1186405141,
    repo_root: repoWindow,
    host: fakeTimerHost(sentWindow),
    ports: {
      readState: () => readAutopilotState(repoWindow),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoWindow, now }),
      readParents: () => fakeParents([3799], clockWindow),
      readBoardSnapshot: staticSnapshot,
      readSeats,
      readQuota: () => healthyQuotaReport(clockWindow),
      seatTerminals: () => ({
        status: 'observed',
        terminals: [
          fakeAdvisorTerminal('t10', 'idle', 'advisor'),
          fakeAdvisorTerminal('t61s', 'idle', 'orchestrator'),
          ...Array.from({ length: workersWindow }, (_, idx) => fakeAdvisorTerminal(`tw-${idx}`, 'working', 'worker')),
        ],
      }),
      isAdvisorInReset: () => false,
      readReadyUnits: () => [[3828]],
    },
  });
  expect(await tickWindow(new Date(clockWindow))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  // Drop at 14m59s -> capacity-ready delivered, advisor does NOT wake 1s later at 15m00s, wakes at 29m59s.
  clockWindow = Date.parse('2026-12-03T10:14:59.000Z');
  workersWindow = 3;
  expect(await tickWindow(new Date(clockWindow), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentWindow).toHaveLength(2);
  clockWindow = Date.parse('2026-12-03T10:15:00.000Z');
  expect(await tickWindow(new Date(clockWindow))).toMatchObject({
    outcome: 'skipped',
    reason: 'not_due',
    next_due_ms: 15 * 60_000 - 1_000,
  });
  clockWindow = Date.parse('2026-12-03T10:29:59.000Z');
  expect(await tickWindow(new Date(clockWindow))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentWindow).toHaveLength(3);
  // Skip regular cadence as board_unchanged at +60m, then drop worker 1m later -> fallback still fires 15m after capacity-ready without dispatch.
  clockWindow += 60 * 60_000;
  expect(await tickWindow(new Date(clockWindow))).toMatchObject({ outcome: 'skipped', reason: 'board_unchanged' });
  clockWindow += 60_000;
  workersWindow = 2;
  expect(await tickWindow(new Date(clockWindow), 'worker_changed')).toMatchObject({ outcome: 'skipped', reason: 'not_due' });
  expect(sentWindow).toHaveLength(4);
  clockWindow += 15 * 60_000;
  expect(await tickWindow(new Date(clockWindow))).toMatchObject({ outcome: 'sent', terminal: 't10' });
  expect(sentWindow).toHaveLength(5);

  // 5. P2 doctor-stale-off-streak: stopping auto-pilot after fault skips logs one autopilot_off transition to clear checkAdvisorTimerLogStall.
  const repoDoctor = createTempGitRepo('rh-autopilot-r2-doctor-off-');
  const homeDoctor = tmpWorkspace('rh-autopilot-r2-doctor-home-');
  cleanupPaths.push(homeDoctor);
  let clockDoctor = Date.parse('2026-12-03T10:00:00.000Z');
  startAutopilot({ repo_root: repoDoctor, source: AUTOPILOT_LOCAL_AUTHORITY, cadence_minutes: 60, now: new Date(clockDoctor) });
  const tickDoctor = advisorTimerTicker({
    repository_id: 24680,
    repo_root: repoDoctor,
    host: fakeTimerHost([]),
    ports: {
      readState: () => readAutopilotState(repoDoctor),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: repoDoctor, now }),
      readParents: () => fakeParents([3799], clockDoctor, 'aimpact-inc/repo-harness', 24680),
      readSeats,
      readQuota: () => healthyQuotaReport(clockDoctor),
      seatTerminals: () => ({ status: 'observed', terminals: [fakeAdvisorTerminal('t10', 'working', 'advisor')] }),
      isAdvisorInReset: () => false,
    },
  });
  const doctorLogPath = advisorTimerLogPath(24680, { REPO_HARNESS_HOME: homeDoctor });
  const runDoctorCycle = () => runAdvisorTimerCycle({
    repository_id: 24680,
    tick: tickDoctor,
    log_path: doctorLogPath,
    now: () => new Date(clockDoctor),
    sleep: async () => {},
  });
  for (let i = 0; i < AUTOPILOT_STALL_THRESHOLD; i += 1) {
    expect(await runDoctorCycle()).toMatchObject({ outcome: 'skipped', reason: 'advisor_busy' });
    clockDoctor += 15 * 60_000;
  }
  expect(checkAdvisorTimerLogStall(24680, { REPO_HARNESS_HOME: homeDoctor })?.consecutiveSkips).toBe(AUTOPILOT_STALL_THRESHOLD);
  stopAutopilot({ repo_root: repoDoctor, reason: 'done', now: new Date(clockDoctor) });
  expect(await runDoctorCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(checkAdvisorTimerLogStall(24680, { REPO_HARNESS_HOME: homeDoctor })).toBeNull();
  const linesAfterFirstOff = readFileSync(doctorLogPath, 'utf8').split('\n').filter(Boolean);
  expect(await runDoctorCycle()).toMatchObject({ outcome: 'skipped', reason: 'autopilot_off' });
  expect(readFileSync(doctorLogPath, 'utf8').split('\n').filter(Boolean)).toHaveLength(linesAfterFirstOff.length);
});
