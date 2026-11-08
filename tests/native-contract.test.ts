import { describe, expect, test } from 'bun:test';
import { consoleUrl, decodeAttention, decodeOpenRequest, decodeWorktreePath, parseDeepLink, selectNew } from '../src/native-contract.js';

const REPOSITORY_ID = 'repo_0123456789abcdef';
const WORKTREE_ID = `wt_${'a'.repeat(64)}`;
const REQUEST = { repository_id: REPOSITORY_ID, worktree_id: WORKTREE_ID, target: 'terminal' } as const;

describe('parseDeepLink', () => {
  test('accepts a console link and builds the URL on the server origin', () => {
    expect(parseDeepLink('repo-harness://console/#worktrees')).toBe('worktrees');
    expect(parseDeepLink('repo-harness://console#home')).toBe('home');
    expect(consoleUrl('http://127.0.0.1:64694', 'worktrees')).toBe('http://127.0.0.1:64694/#worktrees');
  });

  test('rejects another scheme, host, credentials, port, path, query and a long fragment', () => {
    for (const url of [
      'https://console/#home',
      'repo-harness://evil.test/#home',
      'repo-harness://user:pass@console/#home',
      'repo-harness://console:8080/#home',
      'repo-harness://console/settings#home',
      'repo-harness://console/?next=x#home',
      `repo-harness://console/#${'a'.repeat(2_049)}`,
      'not a url',
    ]) expect(parseDeepLink(url)).toBeNull();
  });
});

describe('decodeOpenRequest', () => {
  test('accepts the three keys for both targets', () => {
    expect(decodeOpenRequest(REQUEST)).toEqual(REQUEST);
    expect(decodeOpenRequest({ ...REQUEST, target: 'editor' })).toEqual({ ...REQUEST, target: 'editor' });
  });

  test('rejects bad ids, another target, an extra key and a missing key', () => {
    for (const value of [
      { ...REQUEST, repository_id: 'repo_XYZ' },
      { ...REQUEST, worktree_id: '../../etc' },
      { ...REQUEST, target: 'shell' },
      { ...REQUEST, path: '/tmp' },
      { repository_id: REPOSITORY_ID, worktree_id: WORKTREE_ID },
      null,
      [REQUEST],
    ]) expect(decodeOpenRequest(value)).toBeNull();
  });
});

describe('decodeWorktreePath', () => {
  const output = { protocol: 1, kind: 'operator_worktree_path', repository_id: REPOSITORY_ID, worktree_id: WORKTREE_ID, path: '/tmp/repo-wt' };

  test('accepts the requested worktree with an absolute path', () => {
    expect(decodeWorktreePath(`${JSON.stringify(output)}\n`, REQUEST)).toBe('/tmp/repo-wt');
  });

  test('refuses another id and a relative path', () => {
    expect(decodeWorktreePath(JSON.stringify({ ...output, worktree_id: `wt_${'b'.repeat(64)}` }), REQUEST)).toBeNull();
    expect(decodeWorktreePath(JSON.stringify({ ...output, path: 'repo-wt' }), REQUEST)).toBeNull();
  });
});

const row = (subject_id: string, summary = `${subject_id} waits`) => ({ kind: 'review_requested', subject_id, repository_id: REPOSITORY_ID, summary, waiting_since: '2026-11-08T00:00:00Z', url: null });
const snapshot = (status: string, attention: unknown[]) => ({ projection_version: 'repo-harness.dev-activity.v2', status, collected_at: null, attention });

describe('decodeAttention', () => {
  test('counts ready and partial snapshots', () => {
    expect(decodeAttention(snapshot('ready', [row('a'), row('b')]))).toEqual({ kind: 'count', items: [
      { key: '["review_requested","a"]', summary: 'a waits' },
      { key: '["review_requested","b"]', summary: 'b waits' },
    ] });
    expect(decodeAttention(snapshot('partial', []))).toEqual({ kind: 'count', items: [] });
  });

  test('gives no count for unavailable and rejects another projection', () => {
    expect(decodeAttention(snapshot('unavailable', []))).toEqual({ kind: 'unknown' });
    expect(decodeAttention({ ...snapshot('ready', []), projection_version: 'repo-harness.dev-activity.v1' })).toEqual({ kind: 'invalid' });
  });
});

describe('selectNew', () => {
  const items = (snapshotBody: unknown) => {
    const read = decodeAttention(snapshotBody);
    if (read.kind !== 'count') throw new Error('expected a count');
    return read.items;
  };

  test('the first read is silent and a new key notifies once', () => {
    const first = selectNew(null, items(snapshot('ready', [row('a')])));
    expect(first.fresh).toEqual([]);
    const second = selectNew(first.seen, items(snapshot('ready', [row('a'), row('b')])));
    expect(second.fresh).toEqual([{ key: '["review_requested","b"]', summary: 'b waits' }]);
    expect(selectNew(second.seen, items(snapshot('ready', [row('a'), row('b')]))).fresh).toEqual([]);
  });

  test('a partial read then a full read gives no repeat', () => {
    const first = selectNew(null, items(snapshot('ready', [])));
    const partial = selectNew(first.seen, items(snapshot('partial', [row('a')])));
    expect(partial.fresh.map(item => item.summary)).toEqual(['a waits']);
    expect(selectNew(partial.seen, items(snapshot('ready', [row('a'), row('b')]))).fresh.map(item => item.summary)).toEqual(['b waits']);
  });
});
