import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, mkdirSync } from 'fs';
import { spawnSync } from 'child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  runStopHandler as runStopHandlerRuntime,
  SEAT_RESET_SOFT_WARN_BYTES,
  WORKER_METER_CEILING_MIN,
  WORKER_METER_ELAPSED_MS,
} from '../src/cli/hook/stop-handler';
import { runMutationGuard } from '../src/cli/hook/mutation-guard';
import {
  SEAT_STARTED_AT_ENV,
  seatHandoffPath, seatResetDirectory, seatResetLogPath, seatResetReason, seatResetRequestPath, seatSessionPath,
  workerMeterDirectory, workerMeterIdentity,
} from '../src/core/board/seats-dispatch/seat-reset';
import { HOST_ADAPTERS, renderAntigravityHookCommand } from '../src/cli/hook/host-adapter';
import { HookPayloadError, type HookIdentity } from '../src/cli/hook/hook-input';
import { runMailboxInbox } from '../src/cli/hook/mailbox-inbox';
import { readSeatSession, recordSeatSession } from '../src/effects/board/seats-dispatch/seat-reset';
import { confirmOrchestratorInput, orchestratorInputPath, readOwner, type OwnerFact, type OwnerInputRead } from '../src/effects/board/seats-dispatch/orchestrator-input';
import type { HcTerminal } from '../src/effects/terminal/herdr-core';
import { resolveCheckpointMarkerPath, resolveLastPublishedCheckpoint } from '../src/effects/evidence/checkpoint-store';
import { LEDGER_EPOCH_START_SHA } from '../src/effects/evidence/epoch';
import { appendGenesisRecord } from '../src/effects/evidence/event-log';
import { AGY_REVIEW_LAUNCH_ENV, readAgyReviewSession } from '../src/effects/board/agy-review-session';
import { tmpWorkspace } from './helpers/repo-fixture';
import { agentNoticeFixture, noticeEnv } from './helpers/agent-notice';
import { hookIdentity } from './helpers/hook-identity';

const fixtures: string[] = [];

afterEach(() => {
  while (fixtures.length > 0) rmSync(fixtures.pop()!, { recursive: true, force: true });
});

type StopRuntimeInput = Parameters<typeof runStopHandlerRuntime>[0];

/** Defaults an empty payload and a run-less Claude identity; isolates HOME. */
function runStopHandler(options: Omit<StopRuntimeInput, 'payload' | 'identity'> & Partial<Pick<StopRuntimeInput, 'payload' | 'identity'>>) {
  return runStopHandlerRuntime({
    payload: {},
    identity: hookIdentity(),
    ...options,
    env: { ...process.env, ...options.env, HOME: options.env?.HOME ?? join(options.collector.getRepoRoot(), '.ai/harness/test-home') },
  });
}

function fixture(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'repo-harness-stop-handler-'));
  fixtures.push(cwd);
  mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
  mkdirSync(join(cwd, '.ai/harness/test-home/.repo-harness'), { recursive: true });
  writeFileSync(join(cwd, '.ai/harness/policy.json'), '{}\n');
  git(cwd, ['init', '-b', 'main']);
  writeFileSync(join(cwd, '.gitignore'), '.ai/\n');
  git(cwd, ['add', '.gitignore']);
  git(cwd, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'fixture']);
  return cwd;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** A committed repository with a real HEAD. */
function gitFixture(): { cwd: string; head: string } {
  const cwd = realpathSync(fixture());
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'stop-handler@example.com']);
  git(cwd, ['config', 'user.name', 'Stop Handler Test']);
  writeFileSync(join(cwd, '.gitignore'), '.ai/harness/\n');
  writeFileSync(join(cwd, 'README.md'), '# fixture\n');
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-m', 'seed']);
  return { cwd, head: git(cwd, ['rev-parse', 'HEAD']) };
}

/** Stop reads the repo root only; it never resolves the effective state or a plan marker. */
function collector(cwd: string) {
  return {
    getRepoRoot: () => cwd,
    getEffectiveState: () => { throw new Error('Stop must not resolve the effective state'); },
  };
}

describe('Stop writes no recovery views', () => {
  test('writes no handoff or resume file and no events line', () => {
    const cwd = fixture();
    const result = runStopHandler({
      collector: collector(cwd),
      payload: { stop_hook_active: false },
      identity: hookIdentity({ runId: 'stop-no-recovery' }),
    });

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(cwd, '.ai/harness/handoff/current.md'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/handoff/resume.md'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/handoff'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/events.jsonl'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/runs'))).toBe(false);
  });

  test('two identical Stops stay silent and write no recovery file', () => {
    const cwd = fixture();
    const now = new Date('2026-08-14T08:00:00.000Z');
    const stop = () => runStopHandler({ collector: collector(cwd), dependencies: { now: () => now } });

    expect(stop().exitCode).toBe(0);
    expect(stop().exitCode).toBe(0);
    expect(existsSync(join(cwd, '.ai/harness/handoff'))).toBe(false);
  });

  test('a continued Stop returns before any work', () => {
    const cwd = fixture();
    expect(runStopHandler({ collector: collector(cwd), payload: { stop_hook_active: true } }))
      .toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(cwd, '.ai/harness/handoff'))).toBe(false);
  });
});

function writeSparseTranscript(path: string, line: string, size: number): void {
  const payload = Buffer.from(`\n${line}`, 'utf8');
  if (payload.length > size) throw new Error(`Line (${payload.length} bytes) exceeds target size (${size} bytes)`);
  const fd = openSync(path, 'w');
  try {
    writeSync(fd, payload, 0, payload.length, size - payload.length);
  } finally {
    closeSync(fd);
  }
}

describe('Stop seat reset (#1972)', () => {
  // The request path is fixed under /tmp; a repository id per run keeps the runs apart.
  const repository = String(9_100_000_000 + process.pid);
  // The product fixes the seat directory with its own string, so the expected message text and the filesystem path
  // both come from it. A node:path join of the same parts gives the other separator form on Windows.
  const identity = { seat: 'advisor', repository } as const;
  const dir = seatResetDirectory(identity);
  const bound = 32 * 1024 * 1024;
  const assistant = (input: number, cacheRead = 370_000, cacheCreate = 2_000) =>
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate } } });
  const piAssistant = (input: number, cacheRead: number) =>
    JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: 'stop', usage: { input, cacheRead, cacheWrite: 0 } } });
  const user = (size: number) => JSON.stringify({ type: 'user', message: { content: 'x'.repeat(size) } });
  const now = new Date('2026-11-08T08:00:00.000Z');
  function seatStop(cwd: string, transcript: string, active = false, host: 'claude' | 'pi' = 'claude') {
    return runStopHandler({
      collector: collector(cwd), identity: hookIdentity({ host }),
      payload: { stop_hook_active: active, transcript_path: transcript }, dependencies: { now: () => now },
      env: { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_REPOSITORY: repository },
    });
  }
  afterEach(() => {
    rmSync(join('/tmp/repo-harness-seats', repository), { recursive: true, force: true });
  });

  test('Claude Stop ignores 500,000 context tokens when transcript is one byte below 32 MiB (#3757)', () => {
    expect(HOST_ADAPTERS.claude.capabilities.handoff).toBe('clear');
    expect(HOST_ADAPTERS.pi.capabilities.handoff).toBe('clear');
    expect(HOST_ADAPTERS.antigravity.capabilities.handoff).toBe('relaunch');
    expect(HOST_ADAPTERS.codex.capabilities.handoff).toBe(false);
    const cwd = fixture();
    const transcript = join(cwd, 'claude-below.jsonl');
    writeSparseTranscript(transcript, `${assistant(128_000)}\n`, bound - 1);
    expect(statSync(transcript).size).toBe(bound - 1);
    expect(seatStop(cwd, transcript)).toEqual({
      exitCode: 0,
      stdout: '[ContextMeter] seat=advisor transcript_mib=31.9 hard_reset_mib=32.0 — consider a clean handoff reset at the next wave boundary before prefix cache expires.',
      stderr: '',
    });
    expect(seatStop(cwd, transcript)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);
  });

  test('Pi Stop ignores 500,000 context tokens below 32 MiB and asks for /new at 32 MiB with small or missing tokens (#3757)', () => {
    const cwd = fixture();
    const below = join(cwd, 'pi-below.jsonl');
    writeSparseTranscript(below, `${piAssistant(200_000, 300_000)}\n`, bound - 1);
    expect(seatStop(cwd, below, false, 'pi')).toEqual({
      exitCode: 0,
      stdout: '[ContextMeter] seat=advisor transcript_mib=31.9 hard_reset_mib=32.0 — consider a clean handoff reset at the next wave boundary before prefix cache expires.',
      stderr: '',
    });
    expect(seatStop(cwd, below, false, 'pi')).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    const smallContext = join(cwd, 'pi-small.jsonl');
    writeSparseTranscript(smallContext, `${piAssistant(100, 0)}\n`, bound);
    const blocked = seatStop(cwd, smallContext, false, 'pi');
    expect([blocked.exitCode, blocked.stdout]).toEqual([2, '']);
    expect(blocked.stderr).toContain(`the advisor seat transcript is ${bound} bytes, at or above ${bound}. The reset types /new.`);
    expect(blocked.stderr).toContain('When the orchestrator seat is missing or does not answer, continue without a reset: Pi handles its context.');
    expect(blocked.stderr).not.toContain('/compact');
    expect(JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'))).toEqual({
      requested_at: now.toISOString(), transcript_path: smallContext, action: 'reset', transcript_bytes: bound, host: 'pi',
    });

    const noTokens = join(cwd, 'pi-no-tokens.jsonl');
    writeSparseTranscript(noTokens, `${user(10)}\n`, bound);
    const blockedNoTokens = seatStop(cwd, noTokens, false, 'pi');
    expect([blockedNoTokens.exitCode, JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')).action]).toEqual([2, 'reset']);
  });

  test('a reset seat below 32 MiB stops; at 32 MiB it blocks once per session segment and records a reset request', () => {
    const cwd = fixture();
    const transcript = join(cwd, 'transcript.jsonl');
    const stop = (active: boolean, path = transcript) => seatStop(cwd, path, active);
    writeFileSync(transcript, `${assistant(7_999)}\n${JSON.stringify({ type: 'system', subtype: 'turn_duration' })}\n`);
    expect([stop(false), existsSync(dir)]).toEqual([{ exitCode: 0, stdout: '', stderr: '' }, false]);

    // At 32 MiB with a small context, Stop blocks once per session segment and records action: reset without context_tokens.
    writeSparseTranscript(transcript, `${assistant(100, 0, 0)}\n`, bound);
    const blocked = stop(false);
    expect([blocked.exitCode, blocked.stdout]).toEqual([2, '']);
    expect(blocked.stderr).toContain(`the advisor seat transcript is ${bound} bytes, at or above ${bound}. The reset types /clear.`);
    expect(blocked.stderr).toContain(`Send \`RESET-REQUEST ${seatHandoffPath(identity)} <sha256>\` to the orchestrator seat`);
    expect(blocked.stderr).toContain('0. Finish the planning and the dispatch that you have in hand. Start nothing new. Then write the handoff.');
    expect(blocked.stderr).toContain('When the orchestrator seat is missing or does not answer, continue without a reset: Claude Code handles its context.');
    expect(blocked.stderr).not.toContain('/compact');
    expect(JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'))).toEqual({
      requested_at: now.toISOString(), transcript_path: transcript, action: 'reset', transcript_bytes: bound, host: 'claude',
    });
    expect(stop(true)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    // A later turn of the same segment does not ask again, so the first handoff stays newer than the request.
    expect(stop(false)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    // Only startup and clear open a new segment; a newer host compact record is ignored (#3797).
    const session = (startedAt: string, source: 'clear' | 'compact' = 'clear') =>
      writeFileSync(join(dir, 'session.json'), JSON.stringify({ session_id: 's', transcript_path: transcript, source, started_at: startedAt }));
    session(new Date(now.getTime() + 1).toISOString(), 'compact');
    expect(stop(false)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    session(new Date(now.getTime() - 1).toISOString(), 'clear');
    expect(stop(false)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    session(new Date(now.getTime() + 1).toISOString(), 'clear');
    expect(stop(false).exitCode).toBe(2);
    // An older request with action: "compact", no action, or non-object JSON fails the request validator, so it is not open.
    rmSync(join(dir, 'session.json'));
    for (const invalid of [
      JSON.stringify({ requested_at: now.toISOString(), transcript_path: transcript, action: 'compact', transcript_bytes: bound, host: 'claude' }),
      JSON.stringify({ requested_at: now.toISOString(), transcript_path: transcript }),
      'null',
    ]) {
      writeFileSync(join(dir, 'request.json'), invalid);
      expect([stop(false).exitCode, JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')).action]).toEqual([2, 'reset']);
    }
    // At 32 MiB with no readable token count, Stop still asks for a reset.
    const noTokens = join(cwd, 'no-tokens.jsonl');
    writeSparseTranscript(noTokens, `${user(10)}\n`, bound);
    const cleared = stop(false, noTokens);
    expect([cleared.exitCode, JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')).action]).toEqual([2, 'reset']);
    expect(cleared.stderr).toContain(`transcript is ${bound} bytes, at or above ${bound}. The reset types /clear.`);
    // A failed read or request write resets nothing, names the failure and keeps exit 0.
    const missing = join(cwd, 'missing.jsonl');
    expect(stop(false, missing)).toMatchObject({ exitCode: 0, systemMessage: expect.stringContaining(`seat reset skipped: ENOENT: no such file or directory, open '${missing}'`) });
    const next = join(cwd, 'next.jsonl');
    writeSparseTranscript(next, `${user(10)}\n`, bound);
    chmodSync(join(dir, 'request.json'), 0o400);
    // The read-only request file fails the write. Windows reports EPERM where POSIX reports EACCES.
    const denied = process.platform === 'win32' ? 'EPERM: operation not permitted' : 'EACCES: permission denied';
    expect(stop(false, next)).toMatchObject({ exitCode: 0, systemMessage: expect.stringContaining(`seat reset skipped: ${denied}, open '${seatResetRequestPath(identity)}'`) });
  });

  test('soft watermark at 16 MiB emits ContextMeter once per session segment without blocking or writing request.json (#4186)', () => {
    expect(SEAT_RESET_SOFT_WARN_BYTES).toBe(16 * 1024 * 1024);
    const cwd = fixture();
    const transcript = join(cwd, 'soft-warn.jsonl');
    const mib = 1024 * 1024;

    // 18 MiB (>= 16 MiB, < 32 MiB): single non-blocking advisory, no request.json.
    writeSparseTranscript(transcript, `${assistant(50_000)}\n`, 18 * mib);
    const first = seatStop(cwd, transcript);
    expect(first).toEqual({
      exitCode: 0,
      stdout: '[ContextMeter] seat=advisor transcript_mib=18.0 hard_reset_mib=32.0 — consider a clean handoff reset at the next wave boundary before prefix cache expires.',
      stderr: '',
    });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    // Second Stop in the same session segment does not repeat the advisory even as the transcript grows.
    writeSparseTranscript(transcript, `${assistant(60_000)}\n`, 20 * mib);
    expect(seatStop(cwd, transcript)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    // Host compact record does not start a new segment; a newer clear segment re-arms the once-per-segment advisory.
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      session_id: 's', transcript_path: transcript, source: 'compact', started_at: new Date(now.getTime() + 1).toISOString(),
    }));
    expect(seatStop(cwd, transcript)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      session_id: 's', transcript_path: transcript, source: 'clear', started_at: new Date(now.getTime() + 2).toISOString(),
    }));
    expect(seatStop(cwd, transcript)).toEqual({
      exitCode: 0,
      stdout: '[ContextMeter] seat=advisor transcript_mib=20.0 hard_reset_mib=32.0 — consider a clean handoff reset at the next wave boundary before prefix cache expires.',
      stderr: '',
    });
    expect(seatStop(cwd, transcript)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    // Crossing 32 MiB still triggers the hard reset block and writes request.json.
    writeSparseTranscript(transcript, `${assistant(70_000)}\n`, bound);
    const blocked = seatStop(cwd, transcript);
    expect(blocked.exitCode).toBe(2);
    expect(existsSync(seatResetRequestPath(identity))).toBe(true);
  });

  test('soft watermark stays silent below 16 MiB and on non-reset, non-worker seats (#4186)', () => {
    const cwd = fixture();
    const mib = 1024 * 1024;
    const smallTranscript = join(cwd, 'ten-mib.jsonl');
    writeSparseTranscript(smallTranscript, `${assistant(50_000)}\n`, 10 * mib);
    expect(seatStop(cwd, smallTranscript)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(dir)).toBe(false);

    const reviewTranscript = join(cwd, 'gatekeeper-twenty-mib.jsonl');
    writeSparseTranscript(reviewTranscript, `${assistant(50_000)}\n`, 20 * mib);
    const reviewResult = runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude' }),
      payload: { stop_hook_active: false, transcript_path: reviewTranscript },
      dependencies: { now: () => now },
      env: { REPO_HARNESS_SEAT: 'gatekeeper', REPO_HARNESS_SEAT_REPOSITORY: repository },
    });
    expect(reviewResult).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(dir)).toBe(false);
  });

  test('soft-watermark marker is isolated per session/transcript and ignores unrelated session.json replacements (#4186)', () => {
    const cwd = fixture();
    const mib = 1024 * 1024;
    const transcriptA = join(cwd, 'orch-a.jsonl');
    const transcriptB = join(cwd, 'orch-b.jsonl');
    writeSparseTranscript(transcriptA, `${assistant(50_000)}\n`, 18 * mib);
    writeSparseTranscript(transcriptB, `${assistant(50_000)}\n`, 19 * mib);
    const stopFor = (sessionId: string, transcriptPath: string, at: Date) => runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId }),
      payload: { stop_hook_active: false, session_id: sessionId, transcript_path: transcriptPath },
      dependencies: { now: () => at },
      env: { REPO_HARNESS_SEAT: 'advisor', REPO_HARNESS_SEAT_REPOSITORY: repository },
    });

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      session_id: 'orch-a', transcript_path: transcriptA, source: 'startup', started_at: now.toISOString(),
    }));
    expect(stopFor('orch-a', transcriptA, new Date(now.getTime() + 1_000)).stdout).toContain('transcript_mib=18.0');

    // A second advisor session launches and replaces session.json with its own session and transcript.
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      session_id: 'orch-b', transcript_path: transcriptB, source: 'startup', started_at: new Date(now.getTime() + 2_000).toISOString(),
    }));
    // Session A's next Stop must stay silent despite session.json now holding Session B.
    expect(stopFor('orch-a', transcriptA, new Date(now.getTime() + 3_000))).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    // Session B emits its advisory once, and alternating Stops between A and B never clobber or repeat.
    expect(stopFor('orch-b', transcriptB, new Date(now.getTime() + 4_000)).stdout).toContain('transcript_mib=19.0');
    expect(stopFor('orch-a', transcriptA, new Date(now.getTime() + 5_000))).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(stopFor('orch-b', transcriptB, new Date(now.getTime() + 6_000))).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });
});

// The restart program reads this evidence outside the hook (#4355).
describe.skipIf(process.platform === 'win32')('orchestrator input evidence and restart request (#4355)', () => {
  const repository = String(9_110_000_000 + process.pid);
  const identity = { seat: 'orchestrator', repository } as const;
  const dir = seatResetDirectory(identity);
  const address = 't7';
  const now = new Date('2026-12-20T08:00:00.000Z');
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = fixture();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'hc'), `#!/bin/sh\n[ "$1" = get ] && exec /bin/cat '${join(root, 'terminal.json')}'\nexit 1\n`, { mode: 0o755 });
    env = {
      HOME: join(root, 'home'), TMPDIR: root, PATH: bin, HC_TERMINAL_ID: address,
      REPO_HARNESS_SEAT: 'orchestrator', REPO_HARNESS_SEAT_REPOSITORY: repository,
    };
    startSession('s1');
  });
  afterEach(() => { rmSync(dirname(dir), { recursive: true, force: true }); });

  const startSession = (sessionId: string) => recordSeatSession(identity,
    { sessionId, transcriptPath: join(root, `${sessionId}.jsonl`), source: 'startup', model: null, effort: null }, now);
  const terminal = (turn: number, state: string, labels: Record<string, string> = {}): HcTerminal => ({
    address, name: null, state: 'live', turn, status: { state }, pid: 1, foreground: null, reason: null,
    labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': repository, ...labels },
  });
  const setTerminal = (value: HcTerminal) => writeFileSync(join(root, 'terminal.json'), JSON.stringify(value));
  function submit(sessionId = 's1', host: HookIdentity['host'] = 'claude', extra: NodeJS.ProcessEnv = {}, payload: Record<string, unknown> = {}) {
    return runMailboxInbox({
      event: 'UserPromptSubmit', repoRoot: root, payload: { prompt: 'SECRET-OWNER-LINE', session_id: sessionId, ...payload },
      identity: hookIdentity({ host, sessionId }), env: { ...env, ...extra }, now, collector: {} as never,
    }).additionalContext;
  }
  const confirm = (sequence: number, checks = {}) => confirmOrchestratorInput({ sequence, ...checks }, env);
  const clean = { pendingOwnerInput: 'none', openInteraction: 'none' } as const;
  const read = (sessionId = 's1', hcAddress = address) => readOwner({ repository_id: repository, session_id: sessionId, hc_address: hcAddress });
  const facts = (sequence: number, checks: readonly [OwnerFact, OwnerFact] | null = null, sessionId = 's1', hcAddress = address): OwnerInputRead => ({
    status: 'observed',
    evidence: {
      hc_address: hcAddress, session_id: sessionId, latest_input_sequence: sequence,
      check: checks === null ? null : { input_sequence: sequence, working_turn: 4, pending_owner_input: checks[0], open_interaction: checks[1] },
    },
  });

  test('a check names the newest submission, its terminal and the raw working turn, and each submission clears it', () => {
    setTerminal(terminal(4, 'working'));
    expect(submit()).toContain('rh seats input-checked 1`');
    expect(submit('s1', 'pi')).toContain('rh seats input-checked 2`');
    expect(read()).toEqual(facts(2));
    // The late check of the first submission does not cover the second.
    expect(() => confirm(1, clean)).toThrow('Sequence 1 is not the newest submission');
    expect(read()).toEqual(facts(2));

    confirm(2);
    expect(read()).toEqual(facts(2, ['unknown', 'unknown']));
    confirm(2, clean);
    expect(read()).toEqual(facts(2, ['none', 'none']));
    // A redispatch of the same session to another terminal has no check of its own.
    expect(read('s1', 't8')).toEqual(facts(2, null, 's1', 't8'));

    submit();
    expect(read()).toEqual(facts(3));
    expect(readFileSync(orchestratorInputPath(identity), 'utf8')).not.toContain('SECRET-OWNER-LINE');
  });

  test('a replaced session holds the restart and keeps the sequence', () => {
    setTerminal(terminal(4, 'working'));
    submit();
    confirm(1, clean);
    startSession('s2');
    expect(read()).toEqual({ status: 'unavailable', reason: 'seat_session_mismatch' });
    expect(read('s2')).toEqual({ status: 'unavailable', reason: 'seat_session_mismatch' });
    expect(() => confirm(1, clean)).toThrow('belongs to another session');
    expect(submit('s2')).toContain('rh seats input-checked 2`');
    expect(() => confirm(1, clean)).toThrow('Sequence 1 is not the newest submission');
    confirm(2, clean);
    expect(read('s2')).toEqual(facts(2, ['none', 'none'], 's2'));
  });

  test('a submission or a check that cannot be recorded invalidates the earlier check', () => {
    setTerminal(terminal(4, 'working'));
    submit();
    confirm(1, clean);
    // hc gives no terminal for the newer check, so the earlier answer does not stand.
    rmSync(join(root, 'terminal.json'));
    expect(() => confirm(1, { pendingOwnerInput: 'present' })).toThrow('hc could not read t7');
    expect(read()).toEqual(facts(1));

    setTerminal(terminal(4, 'working'));
    confirm(1, clean);
    // A file at the lock path makes the submission fail before it can write the record.
    writeFileSync(join(dir, 'owner-input.lock'), '');
    expect(submit()).toContain('input sequence not recorded, so an automatic restart of this seat waits');
    expect(read()).toEqual({ status: 'unavailable', reason: 'input_record_failed' });
    rmSync(join(dir, 'owner-input.lock'));
    expect(() => confirm(1, clean)).toThrow('was not recorded');
    expect(submit()).toContain('rh seats input-checked 2`');
    expect(read()).toEqual(facts(2));
  });

  test('only the orchestrator in its own working pane confirms', () => {
    submit();
    expect(() => confirmOrchestratorInput({ sequence: 1 }, { ...env, REPO_HARNESS_SEAT: 'advisor' })).toThrow('Only the orchestrator seat');
    setTerminal(terminal(4, 'idle'));
    expect(() => confirm(1)).toThrow('reports no working turn');
    setTerminal(terminal(4, 'working', { 'repo-harness.seat': 'advisor' }));
    expect(() => confirm(1)).toThrow('is not the live orchestrator terminal');
    expect(read()).toEqual(facts(1));
  });

  test('other seats, a Codex orchestrator and an Antigravity subagent record nothing', () => {
    for (const seat of ['advisor', 'worker', 'gatekeeper']) expect(submit('s1', 'claude', { REPO_HARNESS_SEAT: seat })).toBeUndefined();
    expect(submit('s1', 'codex')).toBeUndefined();
    expect(submit('child', 'antigravity', {}, { parent_conversation_id: 's1' })).toBeUndefined();
    expect(read()).toEqual({ status: 'unavailable', reason: 'input_record_missing' });
    expect(submit('s1', 'antigravity')).toContain('rh seats input-checked 1`');
  });

  test('a damaged record does not block the prompt and holds the restart', () => {
    writeFileSync(orchestratorInputPath(identity), '{}');
    expect(submit()).toContain('input sequence not recorded, so an automatic restart of this seat waits: input_record_invalid');
    expect(read()).toEqual({ status: 'unavailable', reason: 'input_record_invalid' });
  });
});

describe('orchestrator Stop records a restart request (#4354)', () => {
  const repository = String(9_112_000_000 + process.pid);
  const identity = { seat: 'orchestrator', repository } as const;
  const dir = seatResetDirectory(identity);
  const mib = 1024 * 1024;
  const now = new Date('2026-12-20T08:00:00.000Z');
  const silent = { exitCode: 0, stdout: '', stderr: '' };
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const request = () => JSON.parse(readFileSync(seatResetRequestPath(identity), 'utf8'));
  const stop = (cwd: string, host: 'claude' | 'pi' | 'antigravity' | 'codex', transcript: string, time = now, extra: Record<string, unknown> = {}) => runStopHandler({
    collector: collector(cwd), identity: hookIdentity({ host, sessionId: 's1' }), dependencies: { now: () => time },
    payload: { session_id: 's1', transcript_path: transcript, ...extra },
    env: { REPO_HARNESS_SEAT: 'orchestrator', REPO_HARNESS_SEAT_REPOSITORY: repository },
  });
  function transcriptFor(cwd: string, host: 'claude' | 'pi' | 'antigravity' | 'codex', size: number): string {
    const directory = host === 'antigravity'
      ? join(cwd, '.ai/harness/test-home/.gemini/antigravity-cli/brain/s1/.system_generated/logs') : cwd;
    mkdirSync(directory, { recursive: true });
    const path = join(directory, host === 'antigravity' ? 'transcript_full.jsonl' : `${host}.jsonl`);
    writeSparseTranscript(path, '{}\n', size);
    return path;
  }
  afterEach(() => { rmSync(dirname(dir), { recursive: true, force: true }); });

  for (const [host, bound, soft] of [['claude', 32 * mib, 18], ['pi', 32 * mib, 18], ['antigravity', 4 * mib, 3]] as const) {
    test.skipIf(host === 'antigravity' && process.platform === 'win32')(`${host} keeps the soft advisory, then records one request per segment and ends the turn`, () => {
      const cwd = fixture();
      const transcript = transcriptFor(cwd, host, soft * mib);
      expect(stop(cwd, host, transcript).stdout).toContain(`[ContextMeter] seat=orchestrator transcript_mib=${soft}.0`);
      expect(stop(cwd, host, transcript)).toEqual(silent);
      expect(existsSync(seatResetRequestPath(identity))).toBe(false);

      writeSparseTranscript(transcript, '{}\n', bound);
      expect(stop(cwd, host, transcript)).toEqual(silent);
      const first = { requested_at: now.toISOString(), transcript_path: transcript, action: 'reset', transcript_bytes: bound, host };
      expect(request()).toEqual(first);
      // A later turn of the segment keeps the first request.
      writeSparseTranscript(transcript, '{}\n', bound + mib);
      expect(stop(cwd, host, transcript, at(1))).toEqual(silent);
      expect(request()).toEqual(first);

      // An expired request needs a fresh time before the Supervisor can evaluate the next turn.
      expect(stop(cwd, host, transcript, at(29))).toEqual(silent);
      expect(request()).toEqual(first);
      expect(stop(cwd, host, transcript, at(31))).toEqual(silent);
      expect(request()).toEqual({ ...first, requested_at: at(31).toISOString(), transcript_bytes: bound + mib });

      // A new segment of the same transcript records its own request.
      writeFileSync(seatSessionPath(identity), JSON.stringify({
        session_id: 's1', transcript_path: transcript, source: 'clear', started_at: at(40).toISOString(), host,
      }));
      expect(stop(cwd, host, transcript, at(41))).toEqual(silent);
      expect(request()).toEqual({ ...first, requested_at: at(41).toISOString(), transcript_bytes: bound + mib });

      // A released request stays released.
      const released = request();
      writeFileSync(seatResetLogPath(identity), `${JSON.stringify({ requested_at: released.requested_at, kind: 'no_reset', detail: 'declined' })}\n`);
      expect(stop(cwd, host, transcript, at(42))).toEqual(silent);
      expect(request()).toEqual(released);
    });
  }

  test('a Codex orchestrator, an Antigravity subagent and a failed read record nothing', () => {
    const cwd = fixture();
    expect(stop(cwd, 'codex', transcriptFor(cwd, 'codex', 32 * mib))).toEqual(silent);
    const child = transcriptFor(cwd, 'antigravity', 4 * mib);
    expect(stop(cwd, 'antigravity', child, now, { parent_conversation_id: 'root' })).toEqual(silent);
    const missing = join(cwd, 'missing.jsonl');
    expect(stop(cwd, 'claude', missing)).toMatchObject({ exitCode: 0, systemMessage: expect.stringContaining('seat reset skipped: ENOENT') });
    expect(existsSync(dir)).toBe(false);
  });
});

describe('Stop WorkerMeter non-blocking advisory', () => {
  const repository = String(9_250_000_000 + process.pid);
  const customWorkerSeat = `worker-meter-${process.pid}` as const;
  const mib = 1024 * 1024;
  const startMs = Date.parse('2026-11-08T08:00:00.000Z');
  const line = `${JSON.stringify({ type: 'user', message: { content: 'work' } })}\n`;

  afterEach(() => {
    rmSync(join('/tmp/repo-harness-seats', repository), { recursive: true, force: true });
    rmSync(workerMeterDirectory(customWorkerSeat, null), { recursive: true, force: true });
  });

  test('workerMeterIdentity and workerMeterDirectory derive single-authority thresholds and fail closed on invalid inputs', () => {
    expect(WORKER_METER_ELAPSED_MS).toBe(60 * 60_000);
    expect(WORKER_METER_CEILING_MIN).toBe(120);
    expect(SEAT_STARTED_AT_ENV).toBe('REPO_HARNESS_SEAT_STARTED_AT');

    for (const nonWorker of [undefined, '', 'orchestrator', 'advisor', 'gatekeeper', 'reviewer', 'council', 'worker_bad']) {
      expect(workerMeterIdentity({ REPO_HARNESS_SEAT: nonWorker, REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) })).toBeNull();
    }
    expect(workerMeterIdentity({
      REPO_HARNESS_SEAT: 'worker-opus',
      REPO_HARNESS_SEAT_REPOSITORY: repository,
      [SEAT_STARTED_AT_ENV]: String(startMs),
    })).toEqual({ seat: 'worker-opus', repository, startedAtMs: startMs });
    expect(workerMeterIdentity({
      REPO_HARNESS_SEAT: customWorkerSeat,
      REPO_HARNESS_SEAT_REPOSITORY: '../escape',
      [SEAT_STARTED_AT_ENV]: '0',
    })).toEqual({ seat: customWorkerSeat, repository: null, startedAtMs: null });
    for (const bad of ['', '0', '-5', '0123', '12.5', 'abc', '99999999999999999999']) {
      expect(workerMeterIdentity({ REPO_HARNESS_SEAT: 'worker', [SEAT_STARTED_AT_ENV]: bad })).toEqual({
        seat: 'worker', repository: null, startedAtMs: null,
      });
    }
    expect(workerMeterDirectory('worker', repository)).toBe(`/tmp/repo-harness-seats/${repository}/worker`);
    expect(workerMeterDirectory(customWorkerSeat, null)).toBe(`/tmp/repo-harness-seats/worker/${customWorkerSeat}`);
    expect(() => workerMeterDirectory('worker', '../escape')).toThrow();
    expect(() => workerMeterDirectory('orchestrator' as never, repository)).toThrow();
  });

  test('stays silent below thresholds and on clock skew, emits once at >=60m with exit 0 and no request.json, and deduplicates repeat Stops', () => {
    const cwd = fixture();
    const transcript = join(cwd, 'worker-small.jsonl');
    writeSparseTranscript(transcript, line, 1 * mib);
    const workerDir = workerMeterDirectory('worker-opus', repository);
    const stopWorker = (atMs: number, host: 'claude' | 'pi' = 'claude', startedAt: string | undefined = String(startMs), transcriptPath = transcript, sessionId = 'w-sess-1') =>
      runStopHandler({
        collector: collector(cwd),
        identity: hookIdentity({ host, sessionId }),
        payload: { stop_hook_active: false, session_id: sessionId, ...(transcriptPath ? { transcript_path: transcriptPath } : {}) },
        dependencies: { now: () => new Date(atMs) },
        env: {
          REPO_HARNESS_SEAT: 'worker-opus',
          REPO_HARNESS_SEAT_REPOSITORY: repository,
          ...(startedAt === undefined ? {} : { [SEAT_STARTED_AT_ENV]: startedAt }),
        },
      });

    // Below both thresholds (59m 59s, 1 MiB) and negative clock skew stay completely silent.
    expect(stopWorker(startMs + WORKER_METER_ELAPSED_MS - 1)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(stopWorker(startMs - 60_000)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(workerDir)).toBe(false);

    // Crossing 60m emits [WorkerMeter] once with exitCode 0 and never writes request.json.
    const first = stopWorker(startMs + WORKER_METER_ELAPSED_MS);
    expect(first).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker-opus elapsed_min=60 ceiling_min=120 transcript_mib=1.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Repeat Stop in the same segment stays silent even as elapsed and transcript both cross thresholds.
    writeSparseTranscript(transcript, line, 20 * mib);
    expect(stopWorker(startMs + 75 * 60_000)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Elapsed >= 60m with missing transcript still fires once on Pi with transcript_mib=unknown and dedups on repeat Stop.
    const piFirst = stopWorker(startMs + 65 * 60_000, 'pi', String(startMs), join(cwd, 'missing.jsonl'), 'w-pi-1');
    expect(piFirst).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker-opus elapsed_min=65 ceiling_min=120 transcript_mib=unknown — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(stopWorker(startMs + 70 * 60_000, 'pi', String(startMs), join(cwd, 'missing.jsonl'), 'w-pi-1')).toEqual({
      exitCode: 0, stdout: '', stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);
  });

  test('triggers once at >=16 MiB (and never blocks at >=32 MiB) when REPO_HARNESS_SEAT_STARTED_AT is missing, malformed, or skewed', () => {
    const cwd = fixture();
    const transcript18 = join(cwd, 'worker-18.jsonl');
    writeSparseTranscript(transcript18, line, 18 * mib);
    const workerDir = workerMeterDirectory('worker', repository);

    // Missing started_at degrades elapsed_min to unknown and emits once.
    const missingStart = runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-1' }),
      payload: { stop_hook_active: false, session_id: 'w-size-1', transcript_path: transcript18 },
      dependencies: { now: () => new Date(startMs) },
      env: { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: repository },
    });
    expect(missingStart).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker elapsed_min=unknown ceiling_min=120 transcript_mib=18.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Second Stop for the same transcript/session dedups.
    expect(runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-1' }),
      payload: { stop_hook_active: false, session_id: 'w-size-1', transcript_path: transcript18 },
      dependencies: { now: () => new Date(startMs + 10_000) },
      env: { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: repository },
    })).toEqual({ exitCode: 0, stdout: '', stderr: '' });

    // Malformed started_at degrades safely and >= 32 MiB STILL returns exit 0 with no request.json.
    const transcript35 = join(cwd, 'worker-35.jsonl');
    writeSparseTranscript(transcript35, line, 35 * mib);
    const malformedStart = runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-2' }),
      payload: { stop_hook_active: false, session_id: 'w-size-2', transcript_path: transcript35 },
      dependencies: { now: () => new Date(startMs) },
      env: { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: 'not-an-epoch' },
    });
    expect(malformedStart).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker elapsed_min=unknown ceiling_min=120 transcript_mib=35.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Future started_at (clock skew) degrades elapsed_min to unknown instead of negative and uses the repository-less fallback dir safely.
    const skewed = runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId: 'w-skew' }),
      payload: { stop_hook_active: false, session_id: 'w-skew', transcript_path: transcript18 },
      dependencies: { now: () => new Date(startMs) },
      env: { REPO_HARNESS_SEAT: customWorkerSeat, [SEAT_STARTED_AT_ENV]: String(startMs + 60_000) },
    });
    expect(skewed).toEqual({
      exitCode: 0,
      stdout: `[WorkerMeter] seat=${customWorkerSeat} elapsed_min=unknown ceiling_min=120 transcript_mib=18.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.`,
      stderr: '',
    });
    expect(existsSync(join(workerMeterDirectory(customWorkerSeat, null), 'request.json'))).toBe(false);

    // Codex stays handoff: false and emits no WorkerMeter stdout.
    expect(runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'codex', sessionId: 'w-codex' }),
      payload: { stop_hook_active: false, session_id: 'w-codex', transcript_path: transcript35 },
      dependencies: { now: () => new Date(startMs + 90 * 60_000) },
      env: { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) },
    })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  test.skipIf(process.platform === 'win32')('degrades silently to exit 0 when the worker meter directory is a symlink', () => {
    const cwd = fixture();
    const target = join(cwd, 'symlink-target');
    mkdirSync(target, { recursive: true });
    const repoRoot = join('/tmp/repo-harness-seats', repository);
    mkdirSync(repoRoot, { recursive: true });
    symlinkSync(target, join(repoRoot, 'worker'));

    const transcript = join(cwd, 'worker-symlink.jsonl');
    writeSparseTranscript(transcript, line, 18 * mib);
    const result = runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'claude', sessionId: 'w-sym' }),
      payload: { stop_hook_active: false, session_id: 'w-sym', transcript_path: transcript },
      dependencies: { now: () => new Date(startMs + 65 * 60_000) },
      env: { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) },
    });
    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });
});

describe.skipIf(process.platform === 'win32')('Antigravity Stop', () => {
  const agyBound = 4 * 1024 * 1024;

  test('Antigravity Stop ignores 500,000 context tokens below 4 MiB and requests reset at 4 MiB with small or missing tokens (#3757, #3762)', () => {
    const cwd = fixture();
    const home = join(cwd, '.ai/harness/test-home');
    const conversationId = 'agy-below-bound';
    const logs = join(home, '.gemini/antigravity-cli/brain', conversationId, '.system_generated/logs');
    mkdirSync(logs, { recursive: true });
    const transcriptPath = join(logs, 'transcript_full.jsonl');
    const identity = { seat: 'advisor', repository: String(9_230_000_000 + process.pid) } as const;
    fixtures.push(dirname(seatResetDirectory(identity)));
    const stopAgy = () => runStopHandler({
      collector: collector(cwd),
      identity: hookIdentity({ host: 'antigravity', sessionId: conversationId }),
      payload: { stop_hook_active: false, session_id: conversationId, transcript_path: transcriptPath },
      env: { HOME: home, REPO_HARNESS_SEAT: identity.seat, REPO_HARNESS_SEAT_REPOSITORY: identity.repository },
    });

    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 130_000, cache_read_tokens: 370_000 })}\n`, agyBound - 1);
    expect(statSync(transcriptPath).size).toBe(agyBound - 1);
    expect(stopAgy()).toEqual({
      exitCode: 0,
      stdout: '[ContextMeter] seat=advisor transcript_mib=3.9 hard_reset_mib=4.0 — consider a clean handoff reset at the next wave boundary before Antigravity compacts it into a lossy summary.',
      stderr: '',
    });
    expect(stopAgy()).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 0 })}\n`, agyBound);
    const blocked = stopAgy();
    expect([blocked.exitCode, blocked.stdout]).toEqual([2, '']);
    expect(blocked.stderr).toContain(`the advisor seat transcript is ${agyBound} bytes, at or above ${agyBound}. Antigravity resets by relaunching in the same pane.`);
    expect(blocked.stderr).toContain('When the orchestrator seat is missing or does not answer, continue without a reset: Antigravity compacts its context into a lossy summary, so keep decisions on the board.');
    const recorded = JSON.parse(readFileSync(seatResetRequestPath(identity), 'utf8'));
    expect(recorded).toMatchObject({ transcript_path: transcriptPath, transcript_bytes: agyBound, action: 'reset', host: 'antigravity' });
    expect('context_tokens' in recorded).toBe(false);

    rmSync(seatResetRequestPath(identity));
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'no tokens' })}\n`, agyBound);
    expect(stopAgy().exitCode).toBe(2);
    expect(JSON.parse(readFileSync(seatResetRequestPath(identity), 'utf8'))).toMatchObject({ action: 'reset', transcript_bytes: agyBound, host: 'antigravity' });
  });

  test('records startup, reads only the conversation transcript, and continues once per turn for relaunch', () => {
    const root = tmpWorkspace('rh-agy-stop');
    fixtures.push(root);
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(root, 'bun-install');
    const cwd = join(root, 'repo');
    const conversationId = 'test-conversation';
    const logs = join(home, '.gemini/antigravity-cli/brain', conversationId, '.system_generated/logs');
    for (const dir of [bin, bunInstall, cwd, logs]) mkdirSync(dir, { recursive: true });
    const identity = { seat: 'advisor', repository: String(9_200_000_000 + process.pid) } as const;
    const seatDir = seatResetDirectory(identity);
    expect(existsSync(dirname(seatDir))).toBe(false);
    fixtures.push(dirname(seatDir));
    const request = seatResetRequestPath(identity);
    const baseEnv = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
    const env = [...baseEnv, `REPO_HARNESS_SEAT=${identity.seat}`, `REPO_HARNESS_SEAT_REPOSITORY=${identity.repository}`];
    const git = Bun.which('git');
    if (!git) throw new Error('git is required for the Antigravity fixture');
    const init = spawnSync('/usr/bin/env', ['-i', ...env, git, 'init', '-q', cwd], { cwd: root, env: {}, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
    writeFileSync(join(cwd, '.ai/harness/workflow-contract.json'), '{}\n');
    const transcriptPath = join(logs, 'transcript_full.jsonl');
    const marker = 'FAKE-SECRET-3251';
    const planner = (input_tokens: number) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens, cache_read_tokens: 370_000, content: marker });
    const transcriptLine = `${planner(10_000)}\n${JSON.stringify({ type: 'SYSTEM_MESSAGE', input_tokens: 500_000, content: marker })}\n`;
    writeSparseTranscript(transcriptPath, transcriptLine, agyBound);
    const outside = join(root, 'outside.jsonl');
    const leafLink = join(logs, 'link.jsonl');
    const parentLink = join(logs, 'other-logs');
    writeSparseTranscript(outside, transcriptLine, agyBound);
    symlinkSync(transcriptPath, leafLink);
    symlinkSync(root, parentLink);
    const entry = join(import.meta.dir, '../src/cli/hook-entry.ts');
    function invoke(event: 'SessionStart' | 'Stop', options: { executionNum?: number; transcriptPath?: string; conversationId?: string } = {}, hookEnv = env) {
      const command = renderAntigravityHookCommand(process.execPath, entry, event, 'default');
      const result = spawnSync('/usr/bin/env', ['-i', ...hookEnv, '/bin/sh', '-c', command], {
        cwd: root, env: {}, encoding: 'utf8',
        input: JSON.stringify({ cwd, transcriptPath, conversationId, continuationActive: false, ...options }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain(marker);
      return result.stdout;
    }
    invoke('SessionStart');
    const resetSession = readSeatSession(identity);
    expect(resetSession).toMatchObject({ host: 'antigravity', source: 'startup', sessionId: conversationId, transcriptPath });
    const reviewLaunch = randomUUID();
    expect(() => readAgyReviewSession(reviewLaunch, { HOME: home })).toThrow('session record is missing');
    invoke('SessionStart', {}, [...baseEnv, `${AGY_REVIEW_LAUNCH_ENV}=${reviewLaunch}`]);
    expect(readAgyReviewSession(reviewLaunch, { HOME: home })).toEqual({ sessionId: conversationId, transcriptPath });
    expect(readSeatSession(identity)).toEqual(resetSession);
    for (const path of [outside, leafLink, join(parentLink, 'outside.jsonl')]) {
      expect(invoke('Stop', { executionNum: 0, transcriptPath: path })).toBe('');
    }
    expect(invoke('Stop', { executionNum: 0, conversationId: 'another-conversation' })).toBe('');
    expect(existsSync(request)).toBe(false);

    // Below 32 MiB, even a large context token count does not ask for a reset.
    writeSparseTranscript(transcriptPath, `${planner(130_000)}\n`, agyBound - 1);
    expect(invoke('Stop', { executionNum: 0 })).toBe('');
    expect(existsSync(request)).toBe(false);
    writeSparseTranscript(transcriptPath, transcriptLine, agyBound);
    expect(invoke('Stop')).toBe('');
    const reason = seatResetReason(identity, agyBound, 'antigravity');
    const continuation = `${JSON.stringify({ decision: 'continue', reason })}\n`;
    expect([0, 1, 0, 1].map(executionNum => invoke('Stop', { executionNum }))).toEqual([continuation, '', continuation, '']);
    expect(reason).toContain(`RESET-REQUEST ${seatHandoffPath(identity)} <sha256>`);
    expect(reason).toContain('types /exit and relaunches this seat in the same pane');
    const record = readFileSync(request, 'utf8');
    const parsedRecord = JSON.parse(record);
    expect(parsedRecord).toMatchObject({ action: 'reset', transcript_path: transcriptPath, transcript_bytes: agyBound, host: 'antigravity' });
    expect('context_tokens' in parsedRecord).toBe(false);
    expect(record).not.toContain(marker);
    const { requested_at } = parsedRecord;
    writeFileSync(seatResetLogPath(identity), `${JSON.stringify({ requested_at, kind: 'no_reset', detail: 'handoff_sections_missing' })}\n`);
    expect(invoke('Stop', { executionNum: 0 })).toBe('');
    expect(readFileSync(request, 'utf8')).toBe(record);
    invoke('SessionStart');
    expect(invoke('Stop', { executionNum: 0 })).toBe(continuation);
    expect(JSON.parse(readFileSync(request, 'utf8')).requested_at).not.toBe(requested_at);
    for (const surface of ['antigravity', 'antigravity-ide']) {
      const dir = join(home, '.gemini', surface, 'brain', conversationId, '.system_generated/logs');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'transcript_full.jsonl');
      writeSparseTranscript(path, transcriptLine, agyBound);
      expect(invoke('Stop', { executionNum: 0, transcriptPath: path })).toBe(continuation);
      expect(JSON.parse(readFileSync(request, 'utf8')).transcript_path).toBe(path);
    }
  });

  test('delivers pending Antigravity soft-watermark advisory once through PreInvocation and ignores subagents (#4186)', () => {
    const root = tmpWorkspace('rh-agy-soft-warn');
    fixtures.push(root);
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(root, 'bun-install');
    const cwd = join(root, 'repo');
    const conversationId = 'agy-advisor-soft-warn';
    const logs = join(home, '.gemini/antigravity-cli/brain', conversationId, '.system_generated/logs');
    for (const dir of [bin, bunInstall, cwd, logs]) mkdirSync(dir, { recursive: true });
    const identity = { seat: 'advisor', repository: String(9_240_000_000 + process.pid) } as const;
    fixtures.push(dirname(seatResetDirectory(identity)));
    const baseEnv = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
    const env = [...baseEnv, `REPO_HARNESS_SEAT=${identity.seat}`, `REPO_HARNESS_SEAT_REPOSITORY=${identity.repository}`];
    const gitBin = Bun.which('git');
    if (!gitBin) throw new Error('git is required for the Antigravity fixture');
    const init = spawnSync('/usr/bin/env', ['-i', ...env, gitBin, 'init', '-q', cwd], { cwd: root, env: {}, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
    writeFileSync(join(cwd, '.ai/harness/workflow-contract.json'), '{}\n');
    const transcriptPath = join(logs, 'transcript_full.jsonl');
    const mib = 1024 * 1024;
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000 })}\n`, 3 * mib);

    const entry = join(import.meta.dir, '../src/cli/hook-entry.ts');
    function invoke(
      event: 'SessionStart' | 'Stop' | 'UserPromptSubmit',
      routeId: 'default' | 'inbox',
      payload: Record<string, unknown> = {},
    ) {
      const command = renderAntigravityHookCommand(process.execPath, entry, event, routeId);
      const result = spawnSync('/usr/bin/env', ['-i', ...env, '/bin/sh', '-c', command], {
        cwd: root, env: {}, encoding: 'utf8',
        input: JSON.stringify({ cwd, conversationId, transcriptPath, ...payload }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      return result.stdout;
    }

    invoke('SessionStart', 'default');
    // First Stop at 3 MiB (above the 2 MiB Antigravity soft watermark) stays non-blocking (empty Antigravity Stop output, no request.json) and queues pending advisory.
    expect(invoke('Stop', 'default', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN' })).toBe('');
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);

    // Subagent and unrelated conversation PreInvocation must NOT consume the advisor's pending advisory.
    expect(invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', conversationId: 'child-conv', parentConversationId: conversationId, transcriptPath: undefined,
    })).toBe('');
    expect(invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', conversationId: 'other-conv', transcriptPath: undefined,
    })).toBe('');

    // Next foreground PreInvocation (even without transcriptPath) delivers the advisory once via injectSteps.
    const injected = invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', invocationNum: 0, transcriptPath: undefined,
    });
    expect(JSON.parse(injected)).toEqual({
      injectSteps: [{
        systemMessage: {
          systemMessage: '[ContextMeter] seat=advisor transcript_mib=3.0 hard_reset_mib=4.0 — consider a clean handoff reset at the next wave boundary before Antigravity compacts it into a lossy summary.',
        },
      }],
    });

    // Subsequent PreInvocation and Stop in the same segment stay silent.
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 1 })).toBe('');
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 2000 })}\n`, 3.5 * mib);
    expect(invoke('Stop', 'default', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN' })).toBe('');
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 2 })).toBe('');
    expect(existsSync(seatResetRequestPath(identity))).toBe(false);
  });

  test('delivers pending Antigravity WorkerMeter advisory once through PreInvocation without blocking Stop or writing request.json', () => {
    const root = tmpWorkspace('rh-agy-worker-meter');
    fixtures.push(root);
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(root, 'bun-install');
    const cwd = join(root, 'repo');
    const conversationId = 'agy-worker-meter-conv';
    const logs = join(home, '.gemini/antigravity-cli/brain', conversationId, '.system_generated/logs');
    for (const dir of [bin, bunInstall, cwd, logs]) mkdirSync(dir, { recursive: true });
    const repository = String(9_260_000_000 + process.pid);
    const workerDir = workerMeterDirectory('worker-neon', repository);
    fixtures.push(dirname(workerDir));
    const startedAtMs = Date.now() - 65 * 60_000;
    const baseEnv = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
    const env = [
      ...baseEnv,
      'REPO_HARNESS_SEAT=worker-neon',
      `REPO_HARNESS_SEAT_REPOSITORY=${repository}`,
      `${SEAT_STARTED_AT_ENV}=${startedAtMs}`,
    ];
    const gitBin = Bun.which('git');
    if (!gitBin) throw new Error('git is required for the Antigravity fixture');
    const init = spawnSync('/usr/bin/env', ['-i', ...env, gitBin, 'init', '-q', cwd], { cwd: root, env: {}, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
    writeFileSync(join(cwd, '.ai/harness/workflow-contract.json'), '{}\n');
    const transcriptPath = join(logs, 'transcript_full.jsonl');
    const mib = 1024 * 1024;
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000 })}\n`, 18 * mib);

    const entry = join(import.meta.dir, '../src/cli/hook-entry.ts');
    function invoke(
      event: 'Stop' | 'UserPromptSubmit',
      routeId: 'default' | 'inbox',
      payload: Record<string, unknown> = {},
    ) {
      const command = renderAntigravityHookCommand(process.execPath, entry, event, routeId);
      const result = spawnSync('/usr/bin/env', ['-i', ...env, '/bin/sh', '-c', command], {
        cwd: root, env: {}, encoding: 'utf8',
        input: JSON.stringify({ cwd, conversationId, transcriptPath, ...payload }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      return result.stdout;
    }

    // Stop stays non-blocking (empty Antigravity Stop output, no request.json) and queues pending WorkerMeter advisory.
    expect(invoke('Stop', 'default', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN' })).toBe('');
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Subagent and unrelated conversation PreInvocation must NOT consume the worker's pending advisory.
    expect(invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', conversationId: 'child-conv', parentConversationId: conversationId, transcriptPath: undefined,
    })).toBe('');
    expect(invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', conversationId: 'other-conv', transcriptPath: undefined,
    })).toBe('');

    // Next foreground PreInvocation delivers the WorkerMeter advisory once via injectSteps.
    const injected = JSON.parse(invoke('UserPromptSubmit', 'inbox', {
      hookEventName: 'PreInvocation', invocationNum: 0, transcriptPath: undefined,
    }));
    expect(injected.injectSteps).toHaveLength(1);
    expect(injected.injectSteps[0].systemMessage.systemMessage).toMatch(
      /^\[WorkerMeter\] seat=worker-neon elapsed_min=6[56] ceiling_min=120 transcript_mib=18\.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked\.$/u,
    );

    // Subsequent PreInvocation and Stop in the same segment stay silent and never write request.json.
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 1 })).toBe('');
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 2000 })}\n`, 35 * mib);
    expect(invoke('Stop', 'default', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN' })).toBe('');
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 2 })).toBe('');
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);
  });

  test('suppresses non-idle, ERROR, and subagent lineage while preserving resumed/forked foreground Stop', () => {
    const root = tmpWorkspace('rh-agy-stop-guards');
    fixtures.push(root);
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(root, 'bun-install');
    const cwd = join(root, 'repo');
    const initialId = 'initial-conv';
    const resumedId = 'resumed-conv';
    const forkedId = 'forked-conv';
    const childId = 'child-conv';
    const transcriptFor = (id: string) => {
      const dir = join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs');
      mkdirSync(dir, { recursive: true });
      return join(dir, 'transcript_full.jsonl');
    };
    for (const dir of [bin, bunInstall, cwd]) mkdirSync(dir, { recursive: true });
    const transcript = `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 0 })}\n`;
    const initialTranscript = transcriptFor(initialId);
    const resumedTranscript = transcriptFor(resumedId);
    const forkedTranscript = transcriptFor(forkedId);
    const childTranscript = transcriptFor(childId);
    for (const path of [initialTranscript, resumedTranscript, forkedTranscript, childTranscript]) {
      writeSparseTranscript(path, transcript, agyBound);
    }

    const identity = { seat: 'advisor', repository: String(9_210_000_000 + process.pid) } as const;
    const seatDir = seatResetDirectory(identity);
    expect(existsSync(dirname(seatDir))).toBe(false);
    fixtures.push(dirname(seatDir));
    const request = seatResetRequestPath(identity);
    const sessionFile = seatSessionPath(identity);
    const baseEnv = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
    const seatEnv = [...baseEnv, `REPO_HARNESS_SEAT=${identity.seat}`, `REPO_HARNESS_SEAT_REPOSITORY=${identity.repository}`];
    const gitBin = Bun.which('git');
    if (!gitBin) throw new Error('git is required for the Antigravity fixture');
    const init = spawnSync('/usr/bin/env', ['-i', ...seatEnv, gitBin, 'init', '-q', cwd], { cwd: root, env: {}, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
    writeFileSync(join(cwd, '.ai/harness/workflow-contract.json'), '{}\n');
    appendGenesisRecord(cwd, LEDGER_EPOCH_START_SHA, { worktreeId: 'agy-stop-guard' });
    const checkpointMarker = resolveCheckpointMarkerPath(cwd);
    expect(existsSync(checkpointMarker)).toBe(false);

    const entry = join(import.meta.dir, '../src/cli/hook-entry.ts');
    function invoke(
      event: 'SessionStart' | 'Stop',
      options: {
        executionNum?: number;
        transcriptPath?: string;
        conversationId?: string;
        fullyIdle?: boolean;
        terminationReason?: string;
        parentConversationId?: string;
        rootConversationId?: string;
      } = {},
      hookEnv = seatEnv,
    ) {
      const command = renderAntigravityHookCommand(process.execPath, entry, event, 'default');
      const result = spawnSync('/usr/bin/env', ['-i', ...hookEnv, '/bin/sh', '-c', command], {
        cwd: root, env: {}, encoding: 'utf8',
        input: JSON.stringify({ cwd, transcriptPath: initialTranscript, conversationId: initialId, ...options }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      return result.stdout;
    }

    // Bind the advisor seat session via SessionStart on initial-conv.
    invoke('SessionStart');
    const sessionBefore = readFileSync(sessionFile, 'utf8');

    // Non-idle turn, ERROR termination, and subagent lineage (parentConversationId or differing rootConversationId)
    // each return exit 0 with empty output and leave checkpoint, request.json, and session.json untouched
    // for both managed reset seats and standalone sessions.
    const suppressedCases = [
      { executionNum: 0, fullyIdle: false, terminationReason: 'END_TURN' },
      { executionNum: 0, fullyIdle: true, terminationReason: 'ERROR' },
      { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN', conversationId: childId, transcriptPath: childTranscript, parentConversationId: 'root-conv' },
      { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN', conversationId: childId, transcriptPath: childTranscript, rootConversationId: 'root-conv' },
    ];
    for (const hookEnv of [seatEnv, baseEnv]) {
      for (const payload of suppressedCases) {
        expect(invoke('Stop', payload, hookEnv)).toBe('');
        expect(existsSync(checkpointMarker)).toBe(false);
        expect(existsSync(request)).toBe(false);
        expect(readFileSync(sessionFile, 'utf8')).toBe(sessionBefore);
      }
    }

    // P1-agy-foreground-conversation-switch: after SessionStart recorded initial-conv, a foreground resumed or forked
    // Stop with a different conversationId (and no parentConversationId, rootConversationId absent or matching)
    // still publishes the checkpoint and writes request.json.
    const expectedReason = seatResetReason(identity, agyBound, 'antigravity');
    const expectedContinue = `${JSON.stringify({ decision: 'continue', reason: expectedReason })}\n`;
    for (const foregroundCase of [
      { conversationId: resumedId, transcriptPath: resumedTranscript },
      { conversationId: forkedId, transcriptPath: forkedTranscript, parentConversationId: '', rootConversationId: forkedId },
    ]) {
      expect(invoke('Stop', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN', ...foregroundCase }))
        .toBe(expectedContinue);
      expect(resolveLastPublishedCheckpoint(cwd).found).toBe(true);
      const parsed = JSON.parse(readFileSync(request, 'utf8'));
      expect(parsed).toMatchObject({
        action: 'reset',
        transcript_path: foregroundCase.transcriptPath,
        transcript_bytes: agyBound,
        host: 'antigravity',
      });
      expect('context_tokens' in parsed).toBe(false);
      expect(readFileSync(sessionFile, 'utf8')).toBe(sessionBefore);
    }
  });
});

describe('Antigravity Stop decoding and host scoping (#3703)', () => {
  const stopTuple = { event: 'Stop', routeId: 'default' } as const;
  const sessionStartTuple = { event: 'SessionStart', routeId: 'default' } as const;

  test('decodeAntigravity validates and projects optional fullyIdle, terminationReason, parentConversationId, and rootConversationId fields', () => {
    const base = { cwd: '/repo', conversationId: 'conv-1', transcriptPath: '/tmp/t.jsonl', executionNum: 0 };
    expect(HOST_ADAPTERS.antigravity.decode(JSON.stringify(base), stopTuple)).toEqual({
      cwd: '/repo',
      session_id: 'conv-1',
      transcript_path: '/tmp/t.jsonl',
      stop_hook_active: false,
    });
    expect(HOST_ADAPTERS.antigravity.decode(JSON.stringify({
      ...base,
      fullyIdle: false,
      terminationReason: 'ERROR',
      parentConversationId: 'parent-1',
      rootConversationId: 'root-1',
    }), stopTuple)).toMatchObject({
      session_id: 'conv-1',
      stop_hook_active: false,
      fully_idle: false,
      termination_reason: 'ERROR',
      parent_conversation_id: 'parent-1',
      root_conversation_id: 'root-1',
    });
    expect(HOST_ADAPTERS.antigravity.decode(JSON.stringify({
      ...base,
      fully_idle: true,
      termination_reason: 'END_TURN',
      parent_conversation_id: 'parent-2',
      root_conversation_id: 'root-2',
    }), stopTuple)).toMatchObject({
      session_id: 'conv-1',
      stop_hook_active: false,
      fully_idle: true,
      termination_reason: 'END_TURN',
      parent_conversation_id: 'parent-2',
      root_conversation_id: 'root-2',
    });
    expect(HOST_ADAPTERS.antigravity.decode(JSON.stringify({
      ...base,
      fullyIdle: false,
      fully_idle: false,
      terminationReason: 'ERROR',
      termination_reason: 'ERROR',
      parentConversationId: 'parent-3',
      parent_conversation_id: 'parent-3',
      rootConversationId: 'root-3',
      root_conversation_id: 'root-3',
    }), stopTuple)).toMatchObject({
      fully_idle: false,
      termination_reason: 'ERROR',
      parent_conversation_id: 'parent-3',
      root_conversation_id: 'root-3',
    });
    expect(HOST_ADAPTERS.antigravity.decode(JSON.stringify({
      cwd: '/repo',
      conversationId: 'conv-1',
      transcriptPath: '/tmp/t.jsonl',
      parentConversationId: 'parent-1',
      rootConversationId: 'root-1',
    }), sessionStartTuple)).toMatchObject({
      source: 'startup',
      session_id: 'conv-1',
      parent_conversation_id: 'parent-1',
      root_conversation_id: 'root-1',
    });

    for (const invalid of [
      { ...base, fullyIdle: 'false' },
      { ...base, fullyIdle: null },
      { ...base, fullyIdle: 0 },
      { ...base, fully_idle: 'true' },
      { ...base, fully_idle: null },
      { ...base, fullyIdle: true, fully_idle: false },
      { ...base, terminationReason: 123 },
      { ...base, terminationReason: null },
      { ...base, terminationReason: false },
      { ...base, termination_reason: 456 },
      { ...base, termination_reason: null },
      { ...base, terminationReason: 'END_TURN', termination_reason: 'ERROR' },
      { ...base, parentConversationId: 123 },
      { ...base, parentConversationId: null },
      { ...base, parentConversationId: false },
      { ...base, parent_conversation_id: 456 },
      { ...base, parent_conversation_id: null },
      { ...base, parentConversationId: 'parent-a', parent_conversation_id: 'parent-b' },
      { ...base, rootConversationId: 123 },
      { ...base, rootConversationId: null },
      { ...base, rootConversationId: true },
      { ...base, root_conversation_id: 456 },
      { ...base, root_conversation_id: null },
      { ...base, rootConversationId: 'root-a', root_conversation_id: 'root-b' },
    ]) {
      expect(() => HOST_ADAPTERS.antigravity.decode(JSON.stringify(invalid), stopTuple)).toThrow(HookPayloadError);
    }
  });

  test('non-Antigravity Claude and Codex Stop ignore fully_idle, termination_reason, and subagent lineage suppression', () => {
    for (const host of ['claude', 'codex'] as const) {
      const cwd = fixture();
      appendGenesisRecord(cwd, LEDGER_EPOCH_START_SHA, { worktreeId: `stop-${host}` });
      const result = runStopHandler({
        collector: collector(cwd),
        identity: hookIdentity({ host }),
        payload: {
          stop_hook_active: false,
          fully_idle: false,
          termination_reason: 'ERROR',
          parent_conversation_id: 'root-conv',
          root_conversation_id: 'root-conv',
        },
      });
      expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(resolveLastPublishedCheckpoint(cwd).found).toBe(true);
    }
  });

  test('standalone Antigravity Stop suppresses non-idle, ERROR, and subagent lineage and allows foreground Stop', () => {
    const cwd = fixture();
    appendGenesisRecord(cwd, LEDGER_EPOCH_START_SHA, { worktreeId: 'agy-standalone' });
    const marker = resolveCheckpointMarkerPath(cwd);
    const workerEnv = { REPO_HARNESS_SEAT: 'worker', REPO_HARNESS_SEAT_REPOSITORY: String(9_220_000_000 + process.pid) };

    for (const payload of [
      { stop_hook_active: false, fully_idle: false, session_id: 'worker-conv' },
      { stop_hook_active: false, termination_reason: 'ERROR', session_id: 'worker-conv' },
      { stop_hook_active: false, fully_idle: true, parent_conversation_id: 'root-conv', session_id: 'child-conv' },
      { stop_hook_active: false, fully_idle: true, root_conversation_id: 'root-conv', session_id: 'child-conv' },
    ]) {
      expect(runStopHandler({
        collector: collector(cwd),
        identity: hookIdentity({ host: 'antigravity', sessionId: payload.session_id }),
        payload,
        env: workerEnv,
      })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(existsSync(marker)).toBe(false);
    }

    for (const payload of [
      { stop_hook_active: false, fully_idle: true, termination_reason: 'END_TURN', session_id: 'worker-conv' },
      { stop_hook_active: false, fully_idle: true, termination_reason: 'END_TURN', parent_conversation_id: '', root_conversation_id: 'worker-conv', session_id: 'worker-conv' },
    ]) {
      const repo = fixture();
      appendGenesisRecord(repo, LEDGER_EPOCH_START_SHA, { worktreeId: 'agy-foreground' });
      expect(runStopHandler({
        collector: collector(repo),
        identity: hookIdentity({ host: 'antigravity', sessionId: payload.session_id }),
        payload,
        env: workerEnv,
      })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(resolveLastPublishedCheckpoint(repo).found).toBe(true);
    }
  });
});

describe('Stop runs no architecture notice', () => {
  test('debt that SessionStart reports leaves Stop silent on every host and leaves the notice marker unwritten', () => {
    const cwd = agentNoticeFixture();
    fixtures.push(cwd);
    for (const host of ['claude', 'codex', 'pi'] as const) {
      expect(runStopHandler({ collector: collector(cwd), env: noticeEnv(cwd), identity: hookIdentity({ host }) }))
        .toEqual({ exitCode: 0, stdout: '', stderr: '' });
    }
    expect(existsSync(join(cwd, '.ai/harness/state/agent-notice'))).toBe(false);
  });
});

describe('Stop observes workflow gaps without permission gates', () => {
  test('Stop is silent on every host and never resolves workflow state', () => {
    for (const host of ['claude', 'codex'] as const) {
      const cwd = fixture();
      const result = runStopHandler({ collector: collector(cwd), identity: hookIdentity({ host }) });
      expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(existsSync(join(cwd, '.ai/harness/handoff/current.md'))).toBe(false);
    }
  });
  test('Stop writes no architecture or capability runtime state', () => {
    const { cwd } = gitFixture();
    mkdirSync(join(cwd, 'src'), { recursive: true }); writeFileSync(join(cwd, 'src/change.ts'), 'export const x = 1;');
    // #737: stdout is the Claude Stop channel for architecture debt.
    // This repository declares no capability registry, so the channel stays
    // empty; Stop never starts projection or records drift.
    const result = runStopHandler({ collector: collector(cwd), identity: hookIdentity({ host: 'claude' }) });
    expect(result.stdout).toBe('');
    expect(existsSync(join(cwd, '.ai/harness/architecture-projection'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/state/architecture-drift-cursor.json'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/runs/unplanned-implementation.jsonl'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/capability-context/requests.jsonl'))).toBe(false);
  });
});

describe('Stop protected path report (#851)', () => {
  const STATE = '.ai/harness/state/protected-paths.json';

  function write(cwd: string, path: string, content: string): void {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }

  function stop(cwd: string, host: 'claude' | 'codex' = 'claude') {
    return runStopHandler({ collector: collector(cwd), identity: hookIdentity({ host }) });
  }

  /** A repository with existing private state; the first Stop records it silently. */
  function baselined(host: 'claude' | 'codex' = 'claude'): string {
    const { cwd } = gitFixture();
    write(cwd, '_ops/env/a.env', 'A=1\n');
    write(cwd, '_ops/env/b.env', 'B=1\n');
    write(cwd, '_ref/upstream/README.md', '# upstream\n');
    expect(stop(cwd, host)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(cwd, STATE))).toBe(true);
    return cwd;
  }

  test('a Bash write, a delete and a new file under _ops/ or _ref/ are reported', () => {
    const cwd = baselined();
    write(cwd, '_ops/env/a.env', 'A=changed-by-bash\n');
    rmSync(join(cwd, '_ops/env/b.env'));
    write(cwd, '_ref/upstream/notes.md', 'new\n');

    const result = stop(cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('[ProtectedPathChange] 3 paths under _ops/ or _ref/ changed since the last Stop.');
    expect(result.stdout).toContain('- modified _ops/env/a.env');
    expect(result.stdout).toContain('- deleted _ops/env/b.env');
    expect(result.stdout).toContain('- added _ref/upstream/notes.md');
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(800);
    expect(result.systemMessage).toStartWith('Protected paths: 3 changes under _ops/ or _ref/ since the last Stop');
  });

  test.skipIf(process.platform === 'win32')('an edit the guard allows and an edit the guard denies produce no report', () => {
    const cwd = baselined();
    const identity = hookIdentity();
    const allowed = runMutationGuard({ repoRoot: cwd, payload: { tool_input: { file_path: 'src/x.ts' } }, identity, env: process.env });
    expect(allowed.exitCode).toBe(0);
    write(cwd, 'src/x.ts', 'export const x = 1;\n');
    const denied = runMutationGuard({ repoRoot: cwd, payload: { tool_input: { file_path: '/etc/hosts' } }, identity, env: process.env });
    expect(denied.exitCode).toBe(2);

    const result = stop(cwd);

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  test('the same path set on the same branch is reported once', () => {
    const cwd = baselined();
    write(cwd, '_ops/logs/run.log', 'first\n');
    expect(stop(cwd).stdout).toContain('- added _ops/logs/run.log');

    write(cwd, '_ops/logs/run.log', 'second run, longer\n');
    expect(stop(cwd)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(stop(cwd)).toEqual({ exitCode: 0, stdout: '', stderr: '' });

    write(cwd, '_ops/logs/other.log', 'other\n');
    expect(stop(cwd).stdout).toContain('- added _ops/logs/other.log');
  });

  test('Codex Stop writes the report as one stderr line and no stdout', () => {
    const cwd = baselined('codex');
    write(cwd, '_ops/env/a.env', 'A=changed-by-bash\n');

    const result = stop(cwd, 'codex');

    expect(result.stdout).toBe('');
    expect(result.systemMessage).toBeUndefined();
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('Protected paths: 1 change under _ops/ or _ref/ since the last Stop (_ops/env/a.env)');
  });

  test('a state path that Git does not ignore writes no state and one diagnostic', () => {
    const { cwd } = gitFixture();
    writeFileSync(join(cwd, '.gitignore'), '.ai/harness/handoff/\n');
    write(cwd, '_ops/env/a.env', 'A=1\n');

    const result = stop(cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('protected path check unavailable');
    expect(existsSync(join(cwd, STATE))).toBe(false);
  });

  test('more than 5,000 entries under _ops/ and _ref/ writes no state and one diagnostic', () => {
    const { cwd } = gitFixture();
    mkdirSync(join(cwd, '_ref/clone'), { recursive: true });
    for (let index = 0; index < 5_001; index += 1) writeFileSync(join(cwd, '_ref/clone', `f${index}`), '');

    const result = stop(cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('more than 5000 entries under _ops/ and _ref/');
    expect(existsSync(join(cwd, STATE))).toBe(false);
  });

  test('the first file under _ops/ after a Stop with no _ops/ or _ref/ is reported', () => {
    const { cwd } = gitFixture();
    expect(stop(cwd)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(JSON.parse(readFileSync(join(cwd, STATE), 'utf8'))).toEqual({ entries: {}, notified: null });

    write(cwd, '_ops/env/a.env', 'A=1\n');

    expect(stop(cwd).stdout).toContain('- added _ops/env/a.env');
  });

  test('an empty baseline on a state path that Git does not ignore stays silent and writes no state', () => {
    const { cwd } = gitFixture();
    writeFileSync(join(cwd, '.gitignore'), '.ai/harness/handoff/\n');
    expect(stop(cwd)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(cwd, STATE))).toBe(false);
  });
});
