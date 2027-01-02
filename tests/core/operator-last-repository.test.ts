import { describe, expect, test } from 'bun:test';
import { createLastRepository, type LastRepositoryStorage } from '../../desktop/app/api/last-repository';

const A = 'repo_0000000000000001';
const B = 'repo_0000000000000002';
const rows = (...ids: string[]) => ids.map(repository_id => ({ repository_id }));
const key = 'repo-harness:operator-repository';

function memory(initial: string | null = null) {
  let value = initial;
  const writes: string[] = [];
  const storage: LastRepositoryStorage = {
    async getItem(name) { expect(name).toBe(key); return value; },
    async setItem(name, id) { expect(name).toBe(key); writes.push(id); value = id; },
  };
  return { storage, writes };
}

describe('last local project preference', () => {
  test('one explicit selection survives a fresh instance and restores only once by exact ID', async () => {
    const disk = memory();
    const first = createLastRepository(disk.storage);
    await first.hydrate();
    expect(first.take(rows(A, B))).toBeNull();
    await first.remember(B);
    const restart = createLastRepository(disk.storage);
    expect(restart.take(rows(A, B))).toBeNull();
    await restart.hydrate();
    expect(restart.take(rows(A, B))).toBe(B);
    expect(restart.take(rows(A, B))).toBeNull();
    expect(disk.writes).toEqual([B]);
  });

  test('a successful empty or changed registry never silently remembers another project', async () => {
    for (const available of [[], rows(A)]) {
      const disk = memory(B);
      const restore = createLastRepository(disk.storage);
      await restore.hydrate();
      expect(restore.take(available)).toBeNull();
      expect(restore.take(rows(A, B))).toBeNull();
      expect(disk.writes).toEqual([]);
    }
  });

  test('a read error or explicit navigation cannot produce a remembered fallback', async () => {
    const disk = memory(B);
    const restore = createLastRepository(disk.storage);
    await restore.hydrate();
    restore.cancel();
    expect(restore.take(rows(A, B))).toBeNull();
    const unavailable = createLastRepository({
      async getItem() { throw Error('storage unavailable'); },
      async setItem() { throw Error('storage unavailable'); },
    });
    await unavailable.hydrate();
    expect(unavailable.take(rows(A, B))).toBeNull();
    await unavailable.remember(A);
  });

  test('the newest choice wins even when the first write is slow', async () => {
    let finish: () => void = () => {};
    let value: string | null = null;
    const writes: string[] = [];
    const disk: LastRepositoryStorage = {
      async getItem() { return value; },
      async setItem(_, id) {
        writes.push(id);
        if (id === A) await new Promise<void>(resolve => { finish = resolve; });
        value = id;
      },
    };
    const store = createLastRepository(disk);
    const first = store.remember(A);
    const second = store.remember(B);
    await Promise.resolve();
    expect(writes).toEqual([A]);
    finish();
    await Promise.all([first, second]);
    const restart = createLastRepository(disk);
    await restart.hydrate();
    expect(restart.take(rows(A, B))).toBe(B);
  });
});
