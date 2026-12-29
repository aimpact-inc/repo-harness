import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADVISORY_SNAPSHOT_MAX_PENDING,
  ADVISORY_SNAPSHOT_MAX_WAIT_MS,
  ADVISORY_SNAPSHOT_QUIET_MS,
  computeAdvisorySnapshotDigest,
  createAdvisorySnapshotScheduler,
  type AdvisorySnapshotFile,
} from '../src/core/board/advisory-snapshot';
import {
  ShadowAdvisoryError,
  decodeShadowAdvisoryConfig,
  defaultShadowAdvisoryConfig,
  extractRelativeModuleCandidatePaths,
  parseShadowAdvisoryObserverOutput,
  shouldObserveShadowAdvisoryPath,
} from '../src/core/board/shadow-advisory-config';
import { captureConsistentWorktreeSnapshot } from '../src/effects/board/worktree-snapshot';
import { gitExecFileSync } from '../src/effects/git/runner';

function snapshot(digest: string) {
  return { aggregate_digest: digest };
}

function initTempRepo(): { repo: string; outside: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'rh-advisory-snapshot-'));
  const repo = join(base, 'repo');
  const outside = join(base, 'outside');
  mkdirSync(repo);
  mkdirSync(outside);
  const git = (...args: string[]) => gitExecFileSync(args, { cwd: repo, encoding: 'utf-8' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  writeFileSync(join(repo, 'staged.txt'), 'staged-v0\n');
  writeFileSync(join(repo, 'unstaged.txt'), 'unstaged-v0\n');
  writeFileSync(join(repo, 'deleted.txt'), 'deleted-v0\n');
  writeFileSync(join(repo, 'old-name.txt'), 'renamed-v0\n');
  git('add', '.');
  git('commit', '-m', 'init');
  return { repo, outside, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

describe('advisory snapshot scheduler', () => {
  test('uses 10s quiet debounce and resets on new edits', () => {
    expect(ADVISORY_SNAPSHOT_QUIET_MS).toBe(10_000);
    expect(ADVISORY_SNAPSHOT_MAX_WAIT_MS).toBe(60_000);
    expect(ADVISORY_SNAPSHOT_MAX_PENDING).toBe(1);

    const scheduler = createAdvisorySnapshotScheduler();
    expect(scheduler.recordChange(1_000)).toBe(11_000);
    expect(scheduler.pollDue(10_999)).toBeNull();
    expect(scheduler.recordChange(6_000)).toBe(16_000);
    expect(scheduler.pollDue(15_999)).toBeNull();
    expect(scheduler.pollDue(16_000)).toEqual({ reason: 'quiet', triggered_at_ms: 16_000 });
    expect(scheduler.nextDueAt()).toBeNull();
  });

  test('enforces 60s max-wait anti-starvation ceiling under continuous 5s writes', () => {
    const scheduler = createAdvisorySnapshotScheduler();
    for (let t = 0; t <= 55_000; t += 5_000) {
      scheduler.recordChange(t);
      expect(scheduler.pollDue(t)).toBeNull();
    }
    expect(scheduler.nextDueAt()).toBe(60_000);
    expect(scheduler.pollDue(59_999)).toBeNull();
    expect(scheduler.pollDue(60_000)).toEqual({ reason: 'max_wait', triggered_at_ms: 60_000 });
    expect(scheduler.nextDueAt()).toBeNull();
  });

  test('flushes pending dirty state immediately and resets timers', () => {
    const scheduler = createAdvisorySnapshotScheduler();
    expect(scheduler.flush(500)).toBeNull();
    scheduler.recordChange(1_000);
    expect(scheduler.flush(2_000)).toEqual({ reason: 'flush', triggered_at_ms: 2_000 });
    expect(scheduler.nextDueAt()).toBeNull();
    expect(scheduler.pollDue(20_000)).toBeNull();
  });

  test('keeps only the latest pending snapshot during in-flight analysis', () => {
    const scheduler = createAdvisorySnapshotScheduler<{ aggregate_digest: string }>();
    const a = snapshot('sha256:' + 'a'.repeat(64));
    const b = snapshot('sha256:' + 'b'.repeat(64));
    const c = snapshot('sha256:' + 'c'.repeat(64));

    expect(scheduler.enqueue(a)).toEqual({ status: 'dispatch', dispatch: a, replacedPending: false });
    expect(scheduler.enqueue(b)).toEqual({ status: 'queued', dispatch: null, replacedPending: false });
    expect(scheduler.enqueue(c)).toEqual({ status: 'queued', dispatch: null, replacedPending: true });
    expect(scheduler.getState().pendingDigest).toBe(c.aggregate_digest);
    expect(scheduler.completeInFlight('completed')).toEqual(c);
    expect(scheduler.completeInFlight('completed')).toBeNull();
    expect(scheduler.getState().lastAnalyzedDigest).toBe(c.aggregate_digest);
  });

  test('skips unchanged digests and cancels stale pending when reverted to in-flight', () => {
    const scheduler = createAdvisorySnapshotScheduler<{ aggregate_digest: string }>();
    const a = snapshot('sha256:' + '1'.repeat(64));
    const b = snapshot('sha256:' + '2'.repeat(64));

    expect(scheduler.enqueue(a).status).toBe('dispatch');
    expect(scheduler.enqueue(b)).toEqual({ status: 'queued', dispatch: null, replacedPending: false });
    expect(scheduler.enqueue(a)).toEqual({ status: 'skipped_unchanged', dispatch: null, replacedPending: true });
    expect(scheduler.completeInFlight('completed')).toBeNull();
    expect(scheduler.enqueue(a)).toEqual({ status: 'skipped_unchanged', dispatch: null, replacedPending: false });
    expect(scheduler.enqueue(b)).toEqual({ status: 'dispatch', dispatch: b, replacedPending: false });
  });

  test('computes an order-independent sha256 aggregate digest', () => {
    const f1: AdvisorySnapshotFile = { path: 'a.ts', change: 'staged', content_digest: `sha256:${'a'.repeat(64)}`, size: 1 };
    const f2: AdvisorySnapshotFile = { path: 'b.ts', change: 'deleted', content_digest: null, size: null };
    const d1 = computeAdvisorySnapshotDigest([f1, f2]);
    const d2 = computeAdvisorySnapshotDigest([f2, f1]);
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/u);
  });

  test('suppresses unchanged subject digests, excluded paths, and status-only changes while clearing reverts', () => {
    const d1 = `sha256:${'1'.repeat(64)}`;
    const d2 = `sha256:${'2'.repeat(64)}`;
    const dt = `sha256:${'9'.repeat(64)}`;
    const snapOf = (files: readonly AdvisorySnapshotFile[]) => ({
      aggregate_digest: computeAdvisorySnapshotDigest(files),
      files,
    });

    const scheduler = createAdvisorySnapshotScheduler<{
      readonly aggregate_digest: string;
      readonly files: readonly AdvisorySnapshotFile[];
    }>({
      includePath: (path) => path.startsWith('src/'),
    });

    const srcA: AdvisorySnapshotFile = { path: 'src/a.ts', change: 'untracked', content_digest: d1, size: 10 };
    const srcAStaged: AdvisorySnapshotFile = { path: 'src/a.ts', change: 'staged', content_digest: d1, size: 10 };
    const testFile: AdvisorySnapshotFile = { path: 'tests/a.test.ts', change: 'untracked', content_digest: dt, size: 20 };
    const srcB: AdvisorySnapshotFile = { path: 'src/b.ts', change: 'untracked', content_digest: d2, size: 15 };

    const first = snapOf([srcA]);
    expect(scheduler.changedFiles(first)).toEqual([srcA]);
    expect(scheduler.enqueue(first)).toEqual({ status: 'dispatch', dispatch: first, replacedPending: false });

    // Only excluded test file changes while in flight: skipped without queuing.
    expect(scheduler.enqueue(snapOf([srcA, testFile]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: false,
    });

    // Queue src/b.ts during in-flight, then cancel pending when snapshot reverts to excluded-only changes.
    expect(scheduler.enqueue(snapOf([srcA, srcB]))).toEqual({
      status: 'queued',
      dispatch: null,
      replacedPending: false,
    });
    expect(scheduler.enqueue(snapOf([srcA, testFile]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: true,
    });
    expect(scheduler.completeInFlight('completed')).toBeNull();

    // Excluded path additions and status-only transitions with identical content_digest stay suppressed.
    expect(scheduler.enqueue(snapOf([srcA, testFile]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: false,
    });
    expect(scheduler.enqueue(snapOf([srcAStaged, testFile]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: false,
    });

    // Adding a second source file reports only the newly changed file.
    const withB = snapOf([srcA, srcB, testFile]);
    expect(scheduler.changedFiles(withB)).toEqual([srcB]);
    expect(scheduler.enqueue(withB)).toEqual({ status: 'dispatch', dispatch: withB, replacedPending: false });
    expect(scheduler.completeInFlight('completed')).toBeNull();

    // Reverting src/a.ts (absent from status) clears suppression so re-introducing d1 dispatches again.
    expect(scheduler.enqueue(snapOf([srcB]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: false,
    });
    expect(scheduler.changedFiles(snapOf([srcA, srcB]))).toEqual([srcA]);
    expect(scheduler.enqueue(snapOf([srcA, srcB])).status).toBe('dispatch');
    // Reverting src/a.ts during an in-flight analysis clears suppression once completion runs.
    expect(scheduler.enqueue(snapOf([srcB]))).toEqual({
      status: 'skipped_unchanged',
      dispatch: null,
      replacedPending: false,
    });
    expect(scheduler.completeInFlight('completed')).toBeNull();
    expect(scheduler.changedFiles(snapOf([srcA, srcB]))).toEqual([srcA]);
    expect(scheduler.enqueue(snapOf([srcA, srcB])).status).toBe('dispatch');
  });
});

describe('consistent worktree snapshot collector', () => {
  test('captures staged, unstaged, untracked, deleted, and renamed paths', () => {
    const { repo, cleanup } = initTempRepo();
    try {
      const head = gitExecFileSync(['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim();
      writeFileSync(join(repo, 'staged.txt'), 'staged-v1\n');
      gitExecFileSync(['add', 'staged.txt'], { cwd: repo, encoding: 'utf-8' });
      writeFileSync(join(repo, 'unstaged.txt'), 'unstaged-v1\n');
      writeFileSync(join(repo, 'untracked.txt'), 'new-file\n');
      unlinkSync(join(repo, 'deleted.txt'));
      renameSync(join(repo, 'old-name.txt'), join(repo, 'new-name.txt'));
      gitExecFileSync(['add', '-A', 'old-name.txt', 'new-name.txt'], { cwd: repo, encoding: 'utf-8' });

      const result = captureConsistentWorktreeSnapshot(repo);
      expect(result.status).toBe('captured');
      if (result.status !== 'captured') return;

      expect(result.base_sha).toBe(head);
      expect(result.aggregate_digest).toBe(computeAdvisorySnapshotDigest(result.files));
      const byPath = new Map(result.files.map((file) => [file.path, file]));
      expect(byPath.get('staged.txt')?.change).toBe('staged');
      expect(byPath.get('staged.txt')?.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
      expect(byPath.get('unstaged.txt')?.change).toBe('unstaged');
      expect(byPath.get('untracked.txt')?.change).toBe('untracked');
      expect(byPath.get('deleted.txt')).toEqual({ path: 'deleted.txt', change: 'deleted', content_digest: null, size: null });
      expect(byPath.get('old-name.txt')).toEqual({ path: 'old-name.txt', change: 'deleted', content_digest: null, size: null });
      expect(byPath.get('new-name.txt')?.change).toBe('renamed');
      expect(byPath.get('new-name.txt')?.size).toBe(Buffer.byteLength('renamed-v0\n'));
    } finally {
      cleanup();
    }
  });

  test('returns inconsistent when a file mutates between read and re-check', () => {
    const { repo, cleanup } = initTempRepo();
    try {
      const target = join(repo, 'unstaged.txt');
      writeFileSync(target, 'before-read\n');
      const result = captureConsistentWorktreeSnapshot(repo, {
        onAfterRead: () => writeFileSync(target, 'mutated-mid-capture\n'),
      });
      expect(result.status).toBe('inconsistent');
      if (result.status === 'inconsistent') {
        expect(result.reason).toContain('unstaged.txt');
      }
    } finally {
      cleanup();
    }
  });

  test('refuses symlinks that escape the worktree root', () => {
    const { repo, outside, cleanup } = initTempRepo();
    try {
      const secret = join(outside, 'secret.txt');
      writeFileSync(secret, 'top-secret\n');
      symlinkSync(secret, join(repo, 'escape.txt'));
      const result = captureConsistentWorktreeSnapshot(repo);
      expect(result.status).toBe('inconsistent');
      if (result.status === 'inconsistent') {
        expect(result.reason).toContain('symlink');
      }
    } finally {
      cleanup();
    }
  });

  test('captures a deleted tracked file replaced by a directory with new children', () => {
    const { repo, cleanup } = initTempRepo();
    try {
      const itemPath = join(repo, 'deleted.txt');
      unlinkSync(itemPath);
      mkdirSync(itemPath);
      writeFileSync(join(itemPath, 'child.txt'), 'replacement-child\n');

      const result = captureConsistentWorktreeSnapshot(repo);
      expect(result.status).toBe('captured');
      if (result.status !== 'captured') return;
      const byPath = new Map(result.files.map((file) => [file.path, file]));
      expect(byPath.get('deleted.txt')).toEqual({ path: 'deleted.txt', change: 'deleted', content_digest: null, size: null });
      expect(byPath.get('deleted.txt/child.txt')?.change).toBe('untracked');
      expect(byPath.get('deleted.txt/child.txt')?.size).toBe(Buffer.byteLength('replacement-child\n'));
    } finally {
      cleanup();
    }
  });
});

describe('shadow advisory opt-in config and observer parsing', () => {
  test('decodes valid config, filters paths, resolves relative deps, and fails closed on invalid output', () => {
    const def = defaultShadowAdvisoryConfig();
    expect(def.enabled).toBe(false);
    expect(decodeShadowAdvisoryConfig(def)).toEqual(def);
    expect(() => decodeShadowAdvisoryConfig({ ...def, extra: true })).toThrow(ShadowAdvisoryError);
    expect(() => decodeShadowAdvisoryConfig({ ...def, include_prefixes: ['../src'] })).toThrow(ShadowAdvisoryError);

    expect(shouldObserveShadowAdvisoryPath('src/core/app.ts', def)).toBe(true);
    expect(shouldObserveShadowAdvisoryPath('src/core/app.test.ts', def)).toBe(false);
    expect(shouldObserveShadowAdvisoryPath('tests/app.test.ts', def)).toBe(false);
    expect(shouldObserveShadowAdvisoryPath('docs/readme.md', def)).toBe(false);

    expect(extractRelativeModuleCandidatePaths('src/core/a.ts', `import { x } from './b.js'; import { y } from '../../../outside';`))
      .toEqual(['src/core/b.ts', 'src/core/b.tsx', 'src/core/b.js']);

    const allowed = new Set(['src/core/a.ts']);
    const fenced = '```json\n' + JSON.stringify([
      { kind: 'counterexample', invariant: '## Inv 1', trigger: 't1', expected: 'e1', observed: 'o1' },
      { path: 'src/core/a.ts', kind: 'warning', invariant: 'Inv 2', trigger: 't2', expected: 'e2', observed: 'o2' },
      { path: 'src/core/a.ts', kind: 'warning', invariant: 'Inv 3', trigger: 't3', expected: 'e3', observed: 'o3' },
    ]) + '\n```';
    const parsed = parseShadowAdvisoryObserverOutput(fenced, allowed);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ path: 'src/core/a.ts', kind: 'counterexample', invariant: 'Inv 1' });
    expect(() => parseShadowAdvisoryObserverOutput(
      JSON.stringify([{ path: 'src/other.ts', kind: 'warning', invariant: 'i', trigger: 't', expected: 'e', observed: 'o' }]),
      allowed,
    )).toThrow(ShadowAdvisoryError);
    expect(() => parseShadowAdvisoryObserverOutput('not json', allowed)).toThrow(ShadowAdvisoryError);
  });
});
