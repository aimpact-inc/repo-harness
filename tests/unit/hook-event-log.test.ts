import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, existsSync, lstatSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createHookEventTelemetry,
  HOOK_EVENT_TELEMETRY_PATH,
  HOOK_EVENT_TELEMETRY_PROTOCOL,
} from '../../src/cli/hook/event-telemetry';
import type { HookIdentity } from '../../src/cli/hook/hook-input';
import { appendSegmentedLog, SEGMENTED_LOG_ARCHIVE_BYTES, readSegmentedLog } from '../../src/effects/segmented-log';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function readTelemetry(root: string): ReturnType<ReturnType<typeof createHookEventTelemetry>['finalize']>[] {
  return [...(readSegmentedLog(join(root, HOOK_EVENT_TELEMETRY_PATH), root) ?? [])].map(line => JSON.parse(line));
}
function fixture() { const root = mkdtempSync(join(tmpdir(), 'hook-log-')); roots.push(root); return root; }
const IDENTITY = { host: 'claude', sessionId: null, runId: null, turnId: null } as const;
function emit(root: string) {
  return createHookEventTelemetry({ repoRoot: root, event: 'PreToolUse', routeId: 'subagent' })
    .finalize({ identity: IDENTITY, exitCode: 0, blocked: false, reason: 'ok' });
}
function seedFull(root: string) {
  const first = emit(root);
  writeFileSync(join(root, HOOK_EVENT_TELEMETRY_PATH), `${' \n'.repeat(4 * 1024 * 1024)}${JSON.stringify(first)}\n`);
  return first;
}

describe('bounded hook event history', () => {
  test('streamed history preserves UTF-8 across chunk boundaries and a final line', () => {
    const root = fixture(); const path = join(root, HOOK_EVENT_TELEMETRY_PATH);
    const line = `${'a'.repeat(65535)}中文`;
    appendSegmentedLog(path, `${line}\r\nlast`, root);
    expect([...readSegmentedLog(path, root)!]).toEqual([line, 'last']);
  });
  test('prunes only oldest owned segments by count and keeps foreign files', () => {
    const root = fixture(); seedFull(root);
    const directory = `${join(root, HOOK_EVENT_TELEMETRY_PATH)}.archive`;
    mkdirSync(directory);
    const names = Array.from({ length: 33 }, (_, i) => `${1700000000000 + i}-${randomUUID()}.jsonl`);
    for (const name of names) writeFileSync(join(directory, name), '\n');
    writeFileSync(join(directory, 'operator-notes.jsonl'), 'keep');
    emit(root);
    expect(existsSync(join(directory, names[0]!))).toBe(false);
    expect(existsSync(join(directory, names[1]!))).toBe(false);
    expect(existsSync(join(directory, names[2]!))).toBe(true);
    expect(readdirSync(directory)).toHaveLength(33);
    expect(readFileSync(join(directory, 'operator-notes.jsonl'), 'utf8')).toBe('keep');
  });

  test('the archive byte budget also bounds large legacy segments', () => {
    const root = fixture(); seedFull(root);
    const directory = `${join(root, HOOK_EVENT_TELEMETRY_PATH)}.archive`;
    mkdirSync(directory);
    const old = join(directory, `1700000000000-${randomUUID()}.jsonl`);
    const fd = openSync(old, 'w');
    ftruncateSync(fd, SEGMENTED_LOG_ARCHIVE_BYTES);
    closeSync(fd);
    emit(root);
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(directory)).toHaveLength(1);
    expect(readTelemetry(root)).toHaveLength(2);
  });

  test('an opened historical snapshot survives later pruning', () => {
    const root = fixture(); const first = seedFull(root); const second = emit(root);
    const path = join(root, HOOK_EVENT_TELEMETRY_PATH);
    const snapshot = readSegmentedLog(path, root)!;
    const directory = `${path}.archive`;
    for (const name of readdirSync(directory)) rmSync(join(directory, name));
    expect([...snapshot].map(line => JSON.parse(line).event_id)).toEqual([first.event_id, second.event_id]);
  });

  test('unsafe archive and active symlinks cannot mutate external data', () => {
    const root = fixture(); seedFull(root);
    const outside = fixture(); const path = join(root, HOOK_EVENT_TELEMETRY_PATH);
    symlinkSync(outside, `${path}.archive`);
    expect(() => emit(root)).not.toThrow();
    expect(readdirSync(outside)).toHaveLength(0);
    expect(() => readTelemetry(root)).toThrow('unsafe segmented log archive');
    rmSync(`${path}.archive`); rmSync(path);
    writeFileSync(join(outside, 'private'), 'keep'); symlinkSync(join(outside, 'private'), path);
    emit(root);
    expect(readFileSync(join(outside, 'private'), 'utf8')).toBe('keep');
  });

  test('a repository ancestor redirected outside cannot read, rotate, or append', () => {
    const root = fixture(); const outside = fixture();
    mkdirSync(join(root, '.ai'));
    symlinkSync(outside, join(root, '.ai/harness'));
    mkdirSync(join(outside, 'runs'));
    const external = join(outside, 'runs/hook-events.jsonl');
    writeFileSync(external, 'private');
    const path = join(root, HOOK_EVENT_TELEMETRY_PATH);
    expect(() => appendSegmentedLog(path, 'new\n', root)).toThrow('escapes repository');
    expect(() => readSegmentedLog(path, root)).toThrow('escapes repository');
    expect(readFileSync(external, 'utf8')).toBe('private');
    expect(readdirSync(join(outside, 'runs'))).toEqual(['hook-events.jsonl']);
  });

  test('in-repository log symlinks cannot append, rotate, or prune their targets', () => {
    for (const size of [4, 9 * 1024 * 1024, SEGMENTED_LOG_ARCHIVE_BYTES + 1]) {
      const root = fixture(); const path = join(root, HOOK_EVENT_TELEMETRY_PATH);
      emit(root); rmSync(path);
      const target = join(root, 'user-data');
      const fd = openSync(target, 'w'); ftruncateSync(fd, size); closeSync(fd);
      const before = statSync(target);
      symlinkSync(target, path);
      expect(() => appendSegmentedLog(path, 'new\n', root)).toThrow();
      expect(() => readSegmentedLog(path, root)).toThrow();
      expect(() => emit(root)).not.toThrow();
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      const after = statSync(target);
      expect([after.dev, after.ino, after.size, after.mtimeMs]).toEqual([before.dev, before.ino, before.size, before.mtimeMs]);
      expect(existsSync(`${target}.archive`)).toBe(false);
      expect(existsSync(`${path}.archive`)).toBe(false);
    }
  });

  test('oversized records are rejected without creating an unbounded active file', () => {
    const root = fixture();
    expect(() => appendSegmentedLog(join(root, HOOK_EVENT_TELEMETRY_PATH), 'x'.repeat(8 * 1024 * 1024 + 1), root)).toThrow('segment budget');
    expect(existsSync(join(root, HOOK_EVENT_TELEMETRY_PATH))).toBe(false);
  });

  test('concurrent processes preserve every event across rotation', async () => {
    const root = fixture(); const first = seedFull(root);
    const module = join(import.meta.dir, '../../src/cli/hook/event-telemetry.ts');
    const children = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, '-e', `import { createHookEventTelemetry } from ${JSON.stringify(module)}; for (let i=0;i<30;i++) createHookEventTelemetry({repoRoot:${JSON.stringify(root)},event:'PostToolUse',routeId:'bash'}).finalize({identity:{host:'claude',sessionId:null,runId:null,turnId:null},exitCode:0,blocked:false,reason:'ok'});`], { stdout: 'pipe', stderr: 'pipe' }));
    expect(await Promise.all(children.map(child => child.exited))).toEqual(Array(6).fill(0));
    const records = readTelemetry(root);
    expect(records).toHaveLength(181);
    expect(new Set(records.map(r => r.event_id)).size).toBe(181);
    expect(records[0]!.event_id).toBe(first.event_id);
  });
  test('rotation preserves old telemetry records', () => {
    const root = fixture();
    const first = seedFull(root);
    const second = emit(root);
    expect(statSync(join(root, HOOK_EVENT_TELEMETRY_PATH)).size).toBeLessThan(8 * 1024 * 1024);
    expect(readTelemetry(root).map(r => r.event_id)).toEqual([first.event_id, second.event_id]);
  });


});

function telemetryIdentity(overrides: Partial<HookIdentity> = {}): HookIdentity {
  return { ...IDENTITY, ...overrides };
}

describe('hook event telemetry authority', () => {
  test('writes one v2 record that carries the resolved identity', () => {
    const repoRoot = fixture();
    const record = createHookEventTelemetry({ repoRoot, event: 'PreToolUse', routeId: 'subagent' }).finalize({
      identity: telemetryIdentity({ host: 'codex', sessionId: 'session-1', runId: 'run-1', turnId: 'turn-1' }),
      exitCode: 0,
      blocked: false,
      reason: 'ok',
    });
    const lines = readFileSync(join(repoRoot, HOOK_EVENT_TELEMETRY_PATH), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(record);
    expect(Object.keys(record).sort()).toEqual([
      'blocked', 'completed_at', 'elapsed_ms', 'event', 'event_id', 'exit_code', 'fingerprint',
      'host', 'protocol', 'reason', 'route_id', 'run_id', 'session_id', 'started_at', 'turn_id',
    ]);
    expect(record).toMatchObject({
      protocol: HOOK_EVENT_TELEMETRY_PROTOCOL,
      host: 'codex',
      session_id: 'session-1',
      run_id: 'run-1',
      turn_id: 'turn-1',
      event: 'PreToolUse',
      route_id: 'subagent',
      exit_code: 0,
      blocked: false,
      reason: 'ok',
    });
    expect(record.elapsed_ms).toBeGreaterThanOrEqual(0);
  });

  test('semantic fingerprints detect repeated equivalent blocked events', () => {
    const repoRoot = fixture();
    const run = (reason: string) => createHookEventTelemetry({ repoRoot, event: 'PreToolUse', routeId: 'subagent' }).finalize({
      identity: telemetryIdentity(),
      exitCode: 2,
      blocked: true,
      reason,
    });

    const first = run('blocked');
    const second = run('blocked');
    expect(first.event_id).not.toBe(second.event_id);
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(run('handler-failed').fingerprint).not.toBe(first.fingerprint);
  });

  test('telemetry write failure never changes the hook result record', () => {
    const parent = fixture();
    const notDirectory = join(parent, 'not-a-directory');
    writeFileSync(notDirectory, 'occupied', 'utf8');
    const telemetry = createHookEventTelemetry({ repoRoot: notDirectory, event: 'Stop', routeId: 'default' });
    const result = { identity: telemetryIdentity(), exitCode: 0, blocked: false, reason: 'ok' };

    expect(() => telemetry.finalize(result)).not.toThrow();
    expect(telemetry.finalize(result).reason).toBe('ok');
  });
});
