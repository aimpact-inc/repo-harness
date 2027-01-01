import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, writeSync, mkdirSync } from 'fs';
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
import {
  SEAT_STARTED_AT_ENV,
  seatResetDirectory, seatResetRequestPath, seatSessionPath,
  workerMeterDirectory, workerMeterIdentity,
} from '../src/core/board/seats-dispatch/seat-reset';
import { HOST_ADAPTERS, renderAntigravityHookCommand } from '../src/cli/hook/host-adapter';
import { HookPayloadError, type HookIdentity } from '../src/cli/hook/hook-input';
import { runMailboxInbox } from '../src/cli/hook/mailbox-inbox';
import { readSeatSession, recordSeatSession } from '../src/effects/board/seats-dispatch/seat-reset-store';
import { confirmOrchestratorInput, orchestratorInputPath, readLegacyOwnerCutover, type OwnerFact } from '../src/effects/board/seats-dispatch/orchestrator-input';
import type { HcTerminal } from '../src/effects/terminal/herdr-core';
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
    env: { ...process.env, ...options.env, HOME: options.env?.HOME ?? join(options.repoRoot, '.ai/harness/test-home') },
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

describe('Stop writes no recovery views', () => {
  test('writes no handoff or resume file and no events line', () => {
    const cwd = fixture();
    const result = runStopHandler({
      repoRoot: cwd,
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
    const stop = () => runStopHandler({ repoRoot: cwd, dependencies: { now: () => now } });

    expect(stop().exitCode).toBe(0);
    expect(stop().exitCode).toBe(0);
    expect(existsSync(join(cwd, '.ai/harness/handoff'))).toBe(false);
  });

  test('a continued Stop returns before any work', () => {
    const cwd = fixture();
    expect(runStopHandler({ repoRoot: cwd, payload: { stop_hook_active: true } }))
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

test('legacy orchestrator Stop never creates or overwrites a reset request at any size', () => {
  const root = fixture();
  const identity = { seat: 'orchestrator', repository: String(9_119_000_000 + process.pid) } as const;
  const directory = seatResetDirectory(identity);
  const request = seatResetRequestPath(identity);
  const transcript = join(root, 'legacy.jsonl');
  writeSparseTranscript(transcript, '{}\n', 40 * 1024 * 1024);
  fixtures.push(dirname(directory));
  const env = { REPO_HARNESS_SEAT: identity.seat, REPO_HARNESS_SEAT_REPOSITORY: identity.repository };
  for (const host of ['claude', 'pi', 'codex', 'antigravity'] as const) {
    const input = { repoRoot: root, identity: hookIdentity({host, sessionId:'legacy'}),
      payload: { transcript_path: transcript, session_id: 'legacy', fully_idle:true }, env };
    expect(runStopHandler(input)).toEqual({exitCode:0, stdout:'', stderr:''});
    expect(existsSync(request)).toBe(false);
  }
  mkdirSync(directory, {recursive:true});
  writeFileSync(request, '{"historical":"unsettled"}');
  expect(runStopHandler({repoRoot:root,identity:hookIdentity({host:'claude'}),payload:{transcript_path:transcript},env}))
    .toEqual({exitCode:0,stdout:'',stderr:''});
  expect(readFileSync(request,'utf8')).toBe('{"historical":"unsettled"}');
});

// Explicit PM cutover reads retained owner-input evidence.
describe.skipIf(process.platform === 'win32')('legacy owner input evidence for PM cutover', () => {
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
      identity: hookIdentity({ host, sessionId }), env: { ...env, ...extra }, now,
    }).additionalContext;
  }
  const confirm = (sequence: number, checks = {}) => confirmOrchestratorInput({ sequence, ...checks }, env);
  const clean = { pendingOwnerInput: 'none', openInteraction: 'none' } as const;
  const readRecord = () => JSON.parse(readFileSync(orchestratorInputPath(identity), 'utf8'));
  const cutover = (sessionId = 's1', hcAddress = address) => readLegacyOwnerCutover({ repository_id: repository, session_id: sessionId, hc_address: hcAddress });
  const record = (sequence: number, checks: readonly [OwnerFact, OwnerFact] | null = null, sessionId = 's1', hcAddress = address) => ({
    protocol: 1,
    session_id: sessionId,
    sequence,
    check: checks === null ? null : { hc_address: hcAddress, working_turn: 4, pending_owner_input: checks[0], open_interaction: checks[1] },
  });

  test('a check names the newest submission, its terminal and the raw working turn, and each submission clears it', () => {
    setTerminal(terminal(4, 'working'));
    expect(submit()).toBeUndefined();
    expect(submit('s1', 'pi')).toBeUndefined();
    expect(readRecord()).toEqual(record(2));
    // The late check of the first submission does not cover the second.
    expect(() => confirm(1, clean)).toThrow('Sequence 1 is not the newest submission');
    expect(readRecord()).toEqual(record(2));

    confirm(2);
    expect(readRecord()).toEqual(record(2, ['unknown', 'unknown']));
    expect(cutover()).toBeNull();
    confirm(2, clean);
    expect(readRecord()).toEqual(record(2, ['none', 'none']));
    expect(cutover()).toEqual({ state: 'cleared', record: { session_id: 's1', sequence: 2, check: record(2, ['none', 'none']).check } });
    // A redispatch of the same session to another terminal has no check of its own.
    expect(cutover('s1', 't8')).toBeNull();

    submit();
    expect(readRecord()).toEqual(record(3));
    expect(readFileSync(orchestratorInputPath(identity), 'utf8')).not.toContain('SECRET-OWNER-LINE');
  });

  test('a replaced session holds the restart and keeps the sequence', () => {
    setTerminal(terminal(4, 'working'));
    submit();
    confirm(1, clean);
    startSession('s2');
    expect(readSeatSession(identity)?.sessionId).toBe('s2');
    expect(readRecord()).toEqual(record(1, ['none', 'none'], 's1'));
    expect(cutover('s2')).toBeNull();
    expect(() => confirm(1, clean)).toThrow('belongs to another session');
    expect(submit('s2')).toBeUndefined();
    expect(() => confirm(1, clean)).toThrow('Sequence 1 is not the newest submission');
    confirm(2, clean);
    expect(readRecord()).toEqual(record(2, ['none', 'none'], 's2'));
    expect(cutover('s2')).toEqual({ state: 'cleared', record: { session_id: 's2', sequence: 2, check: record(2, ['none', 'none'], 's2').check } });
  });

  test('a submission or a check that cannot be recorded invalidates the earlier check', () => {
    setTerminal(terminal(4, 'working'));
    submit();
    confirm(1, clean);
    // hc gives no terminal for the newer check, so the earlier answer does not stand.
    rmSync(join(root, 'terminal.json'));
    expect(() => confirm(1, { pendingOwnerInput: 'present' })).toThrow('hc could not read t7');
    expect(readRecord()).toEqual(record(1));

    setTerminal(terminal(4, 'working'));
    confirm(1, clean);
    // A file at the lock path makes the submission fail before it can write the record.
    writeFileSync(join(dir, 'owner-input.lock'), '');
    expect(submit()).toContain('legacy input evidence not recorded; PM cutover requires reconciliation');
    expect(existsSync(join(dir, 'owner-input.invalid'))).toBe(true);
    expect(cutover()).toBeNull();
    rmSync(join(dir, 'owner-input.lock'));
    expect(() => confirm(1, clean)).toThrow('was not recorded');
    expect(submit()).toBeUndefined();
    expect(existsSync(join(dir, 'owner-input.invalid'))).toBe(false);
    expect(readRecord()).toEqual(record(2));
  });

  test('only the orchestrator in its own working pane confirms', () => {
    submit();
    expect(() => confirmOrchestratorInput({ sequence: 1 }, { ...env, REPO_HARNESS_SEAT: 'worker-astra-medium' })).toThrow('Only the orchestrator seat');
    setTerminal(terminal(4, 'idle'));
    expect(() => confirm(1)).toThrow('reports no working turn');
    setTerminal(terminal(4, 'working', { 'repo-harness.seat': 'worker-astra-medium' }));
    expect(() => confirm(1)).toThrow('is not the live orchestrator terminal');
    expect(readRecord()).toEqual(record(1));
  });

  test('other seats, a Codex orchestrator and an Antigravity subagent record nothing', () => {
    for (const seat of ['worker-astra-medium', 'gatekeeper']) expect(submit('s1', 'claude', { REPO_HARNESS_SEAT: seat })).toBeUndefined();
    expect(submit('s1', 'codex')).toBeUndefined();
    expect(submit('child', 'antigravity', {}, { parent_conversation_id: 's1' })).toBeUndefined();
    expect(existsSync(orchestratorInputPath(identity))).toBe(false);
    expect(cutover()).toEqual({ state: 'absent' });
    expect(submit('s1', 'antigravity')).toBeUndefined();
    expect(readRecord()).toEqual(record(1));
  });

  test('a damaged record does not block the prompt and holds the restart', () => {
    writeFileSync(orchestratorInputPath(identity), '{}');
    expect(submit()).toContain('legacy input evidence not recorded; PM cutover requires reconciliation: input_record_invalid');
    expect(existsSync(join(dir, 'owner-input.invalid'))).toBe(true);
    expect(cutover()).toBeNull();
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

    for (const nonWorker of [undefined, '', 'orchestrator', 'gatekeeper', 'reviewer', 'council', 'worker_bad']) {
      expect(workerMeterIdentity({ REPO_HARNESS_SEAT: nonWorker, REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) })).toBeNull();
    }
    expect(workerMeterIdentity({
      REPO_HARNESS_SEAT: 'worker-opus-high',
      REPO_HARNESS_SEAT_REPOSITORY: repository,
      [SEAT_STARTED_AT_ENV]: String(startMs),
    })).toEqual({ seat: 'worker-opus-high', repository, startedAtMs: startMs });
    expect(workerMeterIdentity({
      REPO_HARNESS_SEAT: customWorkerSeat,
      REPO_HARNESS_SEAT_REPOSITORY: '../escape',
      [SEAT_STARTED_AT_ENV]: '0',
    })).toEqual({ seat: customWorkerSeat, repository: null, startedAtMs: null });
    for (const bad of ['', '0', '-5', '0123', '12.5', 'abc', '99999999999999999999']) {
      expect(workerMeterIdentity({ REPO_HARNESS_SEAT: 'worker-astra-medium', [SEAT_STARTED_AT_ENV]: bad })).toEqual({
        seat: 'worker-astra-medium', repository: null, startedAtMs: null,
      });
    }
    expect(workerMeterDirectory('worker-astra-medium', repository)).toBe(`/tmp/repo-harness-seats/${repository}/worker-astra-medium`);
    expect(workerMeterDirectory(customWorkerSeat, null)).toBe(`/tmp/repo-harness-seats/worker/${customWorkerSeat}`);
    expect(() => workerMeterDirectory('worker-astra-medium', '../escape')).toThrow();
    expect(() => workerMeterDirectory('orchestrator' as never, repository)).toThrow();
  });

  test('stays silent below thresholds and on clock skew, emits once at >=60m with exit 0 and no request.json, and deduplicates repeat Stops', () => {
    const cwd = fixture();
    const transcript = join(cwd, 'worker-small.jsonl');
    writeSparseTranscript(transcript, line, 1 * mib);
    const workerDir = workerMeterDirectory('worker-opus-high', repository);
    const stopWorker = (atMs: number, host: 'claude' | 'pi' = 'claude', startedAt: string | undefined = String(startMs), transcriptPath = transcript, sessionId = 'w-sess-1') =>
      runStopHandler({
        repoRoot: cwd,
        identity: hookIdentity({ host, sessionId }),
        payload: { stop_hook_active: false, session_id: sessionId, ...(transcriptPath ? { transcript_path: transcriptPath } : {}) },
        dependencies: { now: () => new Date(atMs) },
        env: {
          REPO_HARNESS_SEAT: 'worker-opus-high',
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
      stdout: '[WorkerMeter] seat=worker-opus-high elapsed_min=60 ceiling_min=120 transcript_mib=1.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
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
      stdout: '[WorkerMeter] seat=worker-opus-high elapsed_min=65 ceiling_min=120 transcript_mib=unknown — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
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
    const workerDir = workerMeterDirectory('worker-astra-medium', repository);

    // Missing started_at degrades elapsed_min to unknown and emits once.
    const missingStart = runStopHandler({
      repoRoot: cwd,
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-1' }),
      payload: { stop_hook_active: false, session_id: 'w-size-1', transcript_path: transcript18 },
      dependencies: { now: () => new Date(startMs) },
      env: { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: repository },
    });
    expect(missingStart).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker-astra-medium elapsed_min=unknown ceiling_min=120 transcript_mib=18.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Second Stop for the same transcript/session dedups.
    expect(runStopHandler({
      repoRoot: cwd,
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-1' }),
      payload: { stop_hook_active: false, session_id: 'w-size-1', transcript_path: transcript18 },
      dependencies: { now: () => new Date(startMs + 10_000) },
      env: { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: repository },
    })).toEqual({ exitCode: 0, stdout: '', stderr: '' });

    // Malformed started_at degrades safely and >= 32 MiB STILL returns exit 0 with no request.json.
    const transcript35 = join(cwd, 'worker-35.jsonl');
    writeSparseTranscript(transcript35, line, 35 * mib);
    const malformedStart = runStopHandler({
      repoRoot: cwd,
      identity: hookIdentity({ host: 'claude', sessionId: 'w-size-2' }),
      payload: { stop_hook_active: false, session_id: 'w-size-2', transcript_path: transcript35 },
      dependencies: { now: () => new Date(startMs) },
      env: { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: 'not-an-epoch' },
    });
    expect(malformedStart).toEqual({
      exitCode: 0,
      stdout: '[WorkerMeter] seat=worker-astra-medium elapsed_min=unknown ceiling_min=120 transcript_mib=35.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked.',
      stderr: '',
    });
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);

    // Future started_at (clock skew) degrades elapsed_min to unknown instead of negative and uses the repository-less fallback dir safely.
    const skewed = runStopHandler({
      repoRoot: cwd,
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
      repoRoot: cwd,
      identity: hookIdentity({ host: 'codex', sessionId: 'w-codex' }),
      payload: { stop_hook_active: false, session_id: 'w-codex', transcript_path: transcript35 },
      dependencies: { now: () => new Date(startMs + 90 * 60_000) },
      env: { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) },
    })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  test.skipIf(process.platform === 'win32')('degrades silently to exit 0 when the worker meter directory is a symlink', () => {
    const cwd = fixture();
    const target = join(cwd, 'symlink-target');
    mkdirSync(target, { recursive: true });
    const repoRoot = join('/tmp/repo-harness-seats', repository);
    mkdirSync(repoRoot, { recursive: true });
    symlinkSync(target, join(repoRoot, 'worker-astra-medium'));

    const transcript = join(cwd, 'worker-symlink.jsonl');
    writeSparseTranscript(transcript, line, 18 * mib);
    const result = runStopHandler({
      repoRoot: cwd,
      identity: hookIdentity({ host: 'claude', sessionId: 'w-sym' }),
      payload: { stop_hook_active: false, session_id: 'w-sym', transcript_path: transcript },
      dependencies: { now: () => new Date(startMs + 65 * 60_000) },
      env: { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: repository, [SEAT_STARTED_AT_ENV]: String(startMs) },
    });
    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });
});

describe.skipIf(process.platform === 'win32')('Antigravity Stop', () => {
  const agyBound = 4 * 1024 * 1024;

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
    const workerDir = workerMeterDirectory('worker-neon-high', repository);
    fixtures.push(dirname(workerDir));
    const startedAtMs = Date.now() - 65 * 60_000;
    const baseEnv = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
    const env = [
      ...baseEnv,
      'REPO_HARNESS_SEAT=worker-neon-high',
      `REPO_HARNESS_SEAT_REPOSITORY=${repository}`,
      `${SEAT_STARTED_AT_ENV}=${startedAtMs}`,
    ];
    const gitBin = Bun.which('git');
    if (!gitBin) throw new Error('git is required for the Antigravity fixture');
    const init = spawnSync('/usr/bin/env', ['-i', ...env, gitBin, 'init', '-q', cwd], { cwd: root, env: {}, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
    writeFileSync(join(cwd, '.ai/harness/policy.json'), '{}\n');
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
      /^\[WorkerMeter\] seat=worker-neon-high elapsed_min=6[56] ceiling_min=120 transcript_mib=18\.0 — prioritize verification and opening the PR, or post a clean handoff status if blocked\.$/u,
    );

    // Subsequent PreInvocation and Stop in the same segment stay silent and never write request.json.
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 1 })).toBe('');
    writeSparseTranscript(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 2000 })}\n`, 35 * mib);
    expect(invoke('Stop', 'default', { executionNum: 0, fullyIdle: true, terminationReason: 'END_TURN' })).toBe('');
    expect(invoke('UserPromptSubmit', 'inbox', { hookEventName: 'PreInvocation', invocationNum: 2 })).toBe('');
    expect(existsSync(join(workerDir, 'request.json'))).toBe(false);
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
        repoRoot: cwd,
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
      expect(existsSync(join(cwd, '.ai/harness/evidence/checkpoints/last-published.json'))).toBe(false);
    }
  });

  test('standalone Antigravity Stop suppresses non-idle, ERROR, and subagent lineage and allows foreground Stop', () => {
    const cwd = fixture();
    appendGenesisRecord(cwd, LEDGER_EPOCH_START_SHA, { worktreeId: 'agy-standalone' });
    const marker = join(cwd, '.ai/harness/evidence/checkpoints/last-published.json');
    const workerEnv = { REPO_HARNESS_SEAT: 'worker-astra-medium', REPO_HARNESS_SEAT_REPOSITORY: String(9_220_000_000 + process.pid) };

    for (const payload of [
      { stop_hook_active: false, fully_idle: false, session_id: 'worker-conv' },
      { stop_hook_active: false, termination_reason: 'ERROR', session_id: 'worker-conv' },
      { stop_hook_active: false, fully_idle: true, parent_conversation_id: 'root-conv', session_id: 'child-conv' },
      { stop_hook_active: false, fully_idle: true, root_conversation_id: 'root-conv', session_id: 'child-conv' },
    ]) {
      expect(runStopHandler({
        repoRoot: cwd,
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
        repoRoot: repo,
        identity: hookIdentity({ host: 'antigravity', sessionId: payload.session_id }),
        payload,
        env: workerEnv,
      })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(existsSync(join(repo, '.ai/harness/evidence/checkpoints/last-published.json'))).toBe(false);
    }
  });
});

describe('Stop runs no architecture notice', () => {
  test('debt that SessionStart reports leaves Stop silent on every host and leaves the notice marker unwritten', () => {
    const cwd = agentNoticeFixture();
    fixtures.push(cwd);
    for (const host of ['claude', 'codex', 'pi'] as const) {
      expect(runStopHandler({ repoRoot: cwd, env: noticeEnv(cwd), identity: hookIdentity({ host }) }))
        .toEqual({ exitCode: 0, stdout: '', stderr: '' });
    }
    expect(existsSync(join(cwd, '.ai/harness/state/agent-notice'))).toBe(false);
  });
});

describe('Stop observes workflow gaps without permission gates', () => {
  test('Stop is silent on every host and never resolves workflow state', () => {
    for (const host of ['claude', 'codex'] as const) {
      const cwd = fixture();
      const result = runStopHandler({ repoRoot: cwd, identity: hookIdentity({ host }) });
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
    const result = runStopHandler({ repoRoot: cwd, identity: hookIdentity({ host: 'claude' }) });
    expect(result.stdout).toBe('');
    expect(existsSync(join(cwd, '.ai/harness/architecture-projection'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/state/architecture-drift-cursor.json'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/runs/unplanned-implementation.jsonl'))).toBe(false);
    expect(existsSync(join(cwd, '.ai/harness/capability-context/requests.jsonl'))).toBe(false);
  });
});

test('Stop never scans protected paths, writes a baseline or notifies the user', () => {
  const { cwd } = gitFixture();
  mkdirSync(join(cwd, '_ops'));
  for (const host of ['claude', 'codex', 'antigravity', 'pi'] as const) {
    writeFileSync(join(cwd, '_ops', host), 'changed');
    expect(runStopHandler({ repoRoot: cwd, identity: hookIdentity({ host }) })).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(cwd, '.ai/harness/state/protected-paths.json'))).toBe(false);
  }
});
