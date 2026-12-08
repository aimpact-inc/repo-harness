import { expect, test } from 'bun:test';
import { runBoundedSweepBatch, type SweepEntry } from '../src/scheduler/ring';

test('returns empty result with zero cursor for an empty queue', () => {
  expect(runBoundedSweepBatch([], 2, 0)).toEqual({ removed: [], kept: [], deferred: 0, nextCursor: 0 });
});

test('advances cursor past kept front entries to reach removable entries behind them', () => {
  const entries: SweepEntry[] = [
    { id: 'k1', removable: false },
    { id: 'k2', removable: false },
    { id: 'k3', removable: false },
    { id: 'k4', removable: false },
    { id: 'r1', removable: true },
    { id: 'r2', removable: true },
  ];

  const pass1 = runBoundedSweepBatch(entries, 2, 0);
  expect(pass1).toEqual({ removed: [], kept: ['k1', 'k2'], deferred: 4, nextCursor: 2 });

  const pass2 = runBoundedSweepBatch(entries, 2, pass1.nextCursor);
  expect(pass2).toEqual({ removed: [], kept: ['k3', 'k4'], deferred: 4, nextCursor: 4 });

  const pass3 = runBoundedSweepBatch(entries, 2, pass2.nextCursor);
  expect(pass3).toEqual({ removed: ['r1', 'r2'], kept: [], deferred: 4, nextCursor: 0 });
});

test('wraps cleanly when cursor starts near the end of the ring', () => {
  const entries: SweepEntry[] = [
    { id: 'k1', removable: false },
    { id: 'r1', removable: true },
    { id: 'k2', removable: false },
  ];

  const pass1 = runBoundedSweepBatch(entries, 2, 2);
  expect(pass1).toEqual({ removed: [], kept: ['k2', 'k1'], deferred: 1, nextCursor: 1 });

  const pass2 = runBoundedSweepBatch(entries, 2, pass1.nextCursor);
  expect(pass2).toEqual({ removed: ['r1'], kept: ['k2'], deferred: 1, nextCursor: 0 });
});

test('wraps a cursor beyond entries.length to a nonzero starting index', () => {
  const entries: SweepEntry[] = [
    { id: 'e0', removable: false },
    { id: 'e1', removable: true },
    { id: 'e2', removable: false },
  ];

  expect(runBoundedSweepBatch(entries, 2, 4)).toEqual({
    removed: ['e1'],
    kept: ['e2'],
    deferred: 1,
    nextCursor: 0,
  });
});

test('converges across repeated bounded passes when kept >= batchSize', () => {
  let queue: SweepEntry[] = [
    { id: 'k1', removable: false },
    { id: 'k2', removable: false },
    { id: 'k3', removable: false },
    { id: 'k4', removable: false },
    { id: 'k5', removable: false },
    { id: 'r1', removable: true },
    { id: 'r2', removable: true },
    { id: 'r3', removable: true },
  ];

  let cursor = 0;
  const removedAll: string[] = [];
  for (let pass = 0; pass < 8 && queue.some((entry) => entry.removable); pass += 1) {
    const result = runBoundedSweepBatch(queue, 2, cursor);
    removedAll.push(...result.removed);
    const removedSet = new Set(result.removed);
    queue = queue.filter((entry) => !removedSet.has(entry.id));
    cursor = result.nextCursor;
  }

  expect(removedAll.sort()).toEqual(['r1', 'r2', 'r3']);
  expect(queue.map((entry) => entry.id)).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
});

test('rejects invalid batchSize values', () => {
  expect(() => runBoundedSweepBatch([], 0, 0)).toThrow('batchSize must be a positive integer');
  expect(() => runBoundedSweepBatch([], -2, 0)).toThrow('batchSize must be a positive integer');
  expect(() => runBoundedSweepBatch([], 1.5, 0)).toThrow('batchSize must be a positive integer');
});
