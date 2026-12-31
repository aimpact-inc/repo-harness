import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeFeatureTree, featureText, featureTreePath, findFeature, sumStates, type FeatureTreeV1 } from '../../src/core/operator/feature-tree-view';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { readFeatureTree, startFeatureTreeCollector, type FeatureTreeCache } from '../../src/effects/operator/feature-tree-collector';
import { startOperatorServer } from '../../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const TREE = `schema: repo-harness.feature-tree/v1
needs:
  - id: direction
    name: See where it goes
    features:
      - { id: map, name: The map }
      - { id: chat, name: Talk with the PM, story: The PM corrects it., scenarios: [{ name: Quote, given: a page, when: a press, then: a quote }], excludes: [releases] }
      - { id: notes, name: Notes }
      - { id: idea, name: An idea }
      - { id: later, name: Later }
      - { id: advisor, name: An advisor, cancelled: { reason: Nobody asked it., removed_by: 9 } }
      - { id: app, name: The app, package: my-app, features: [{ id: window, name: The window }] }
`;
const pull = (oid: string, baseRefName = 'main') => ({ baseRefName, mergeCommit: { oid } });
const label = (id: string, { open = 0, planned = 0, pulls = 0, merged = [] as unknown[], closed = [] as unknown[] }) =>
  ({ name: `feature:${id}`, open: { totalCount: open }, planned: { totalCount: planned }, pulls: { totalCount: pulls }, merged: { nodes: merged }, done: { nodes: closed.map(by => ({ by: { nodes: [by] } })) } });

interface Hub { file: unknown; files: string[]; released: boolean; pages: unknown[][]; missing: string[]; fail: string | null }
const hub = (): Hub => ({
  file: { text: TREE, isTruncated: false }, files: ['my-tool.tgz'], released: true, fail: null,
  missing: ['new1', ...Array.from({ length: 150 }, (_, index) => `other${index}`), 'new2'],
  pages: [
    // The first merge of the map is in the release. The issue of the chat was closed by a pull request after it.
    [label('map', { open: 1, merged: [pull('old'), pull('new1')] }), label('chat', { closed: [pull('new2')] })],
    [label('notes', { open: 2, planned: 1 }), label('idea', { open: 1, planned: 1, merged: [pull('side', 'other-branch')] }), label('advisor', { merged: [pull('old')] }), label('window', { merged: [pull('old')] }), { ...label('x', {}), name: 'not-a-feature:x' }],
  ],
});
function runner(state: Hub, calls: string[][] = []): DevActivityProcessRunner {
  return async (_command, argv) => {
    calls.push([...argv]);
    const text = argv.join(' ');
    if (state.fail !== null && text.includes(state.fail)) return { ok: false, code: 'failed' };
    const ok = (value: unknown) => ({ ok: true as const, stdout: JSON.stringify(value) });
    if (argv[1] !== 'graphql') {
      const page = Number(/&page=(\d+)/u.exec(argv[1]!)![1]);
      return ok({ total: state.missing.length, commits: state.missing.slice((page - 1) * 100, page * 100) });
    }
    if (text.includes('labels(first')) {
      const at = Number(argv.find(arg => arg.startsWith('after='))?.slice(6) ?? 0);
      return ok({ data: { repository: { labels: { nodes: state.pages[at], pageInfo: { hasNextPage: at + 1 < state.pages.length, endCursor: String(at + 1) } } } } });
    }
    return ok({ data: { repository: { file: state.file, branch: { name: 'main', target: { oid: 'head' } }, release: state.released ? { tagName: 'v1.0.0', files: { nodes: state.files.map(name => ({ name })) } } : null } } });
  };
}
const read = (state: Hub, calls: string[][] = [], github: string | null = 'owner/repo'): Promise<FeatureTreeCache> =>
  readFeatureTree({ id: 'repo-a', github, env: { ...process.env, REPO_HARNESS_HOME: tmpdir() }, run: runner(state, calls), signal: new AbortController().signal, now: new Date('2026-12-31T00:00:00.000Z') });
const ready = async (state: Hub): Promise<FeatureTreeV1> => {
  const cache = await read(state);
  if (cache.state !== 'ready') throw new Error(cache.reason);
  return decodeFeatureTree(cache.snapshot);
};
const states = (tree: FeatureTreeV1) => Object.fromEntries(['map', 'chat', 'notes', 'idea', 'later', 'advisor', 'window'].map((id) => {
  const node = findFeature(tree.needs, id)!.node;
  return [id, 'state' in node ? node.state : null];
}));

test('computes the state of every feature from issues, pull requests and the newest release', async () => {
  const calls: string[][] = [];
  await read(hub(), calls);
  // Both pages of the labels and of the comparison, and no write.
  expect(calls.filter(argv => argv[1] === 'graphql')).toHaveLength(3);
  expect(calls.filter(argv => argv[1]!.startsWith('repos/owner/repo/compare/v1.0.0...head?'))).toHaveLength(2);
  expect(calls.some(argv => argv.some(arg => /^(?:-X|--method|--input|query=\s*mutation)/u.test(arg)))).toBe(false);

  const tree = await ready(hub());
  // The app is merged before the release, but the release has no file of the app.
  expect(states(tree)).toEqual({ map: 'shipped', chat: 'waiting', notes: 'doing', idea: 'planned', later: 'planned', advisor: 'cancelled', window: 'waiting' });
  expect(sumStates(tree.needs[0]!.features)).toEqual({ shipped: 1, waiting: 2, doing: 1, planned: 2, cancelled: 1 });
  expect(states(await ready({ ...hub(), files: ['my-app-macos.zip'] })).window).toBe('shipped');
  // Without a release nothing is shipped.
  expect(states(await ready({ ...hub(), released: false }))).toMatchObject({ map: 'doing', window: 'waiting' });
});

test('a fact that is missing never shows as a state', async () => {
  for (const [change, reason] of [
    [{ fail: 'labels(first' }, 'github_unavailable'],
    [{ fail: 'compare/' }, 'github_unavailable'],
    [{ fail: 'defaultBranchRef' }, 'github_unavailable'],
    [{ pages: [[{ name: 'feature:map' }]] }, 'github_unavailable'],
    [{ file: null }, 'tree_missing'],
    [{ file: { text: 'needs: [', isTruncated: false } }, 'tree_invalid'],
    [{ file: { text: TREE, isTruncated: true } }, 'tree_invalid'],
  ] as const) expect(await read({ ...hub(), ...change } as Hub)).toEqual({ state: 'unavailable', reason });
  expect(await read(hub(), [], null)).toEqual({ state: 'unavailable', reason: 'github_unknown' });
});

test('gives the PM a quoted feature with its place, its state and what counts as done', async () => {
  const { needs } = await ready(hub());
  expect(featureText(findFeature(needs, 'chat')!)).toBe([
    'On the feature tree: See where it goes > Talk with the PM (feature:chat, merged, waits for a release)',
    'Story: The PM corrects it.', 'Done when: Quote. Given a page, when a press, then a quote', 'Out of scope: releases',
  ].join('\n'));
  expect(featureText(findFeature(needs, 'app')!)).toContain('- The window (feature:window, merged, waits for a release)');
});

test('the route serves the tree and names a missing one', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'feature-tree-')));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);
  const id = repoHarnessRepoIdFor(repo);
  const at = '2026-12-31T00:00:00.000Z';
  writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [{ id, path: repo, accessMode: 'read_only', source: 'adopt', registeredAt: at, lastSeenAt: at }] }));
  const env = { ...process.env, REPO_HARNESS_HOME: home };
  const state = hub();
  const collector = startFeatureTreeCollector({ env, read_github: () => 'owner/repo', run_process: runner(state) });
  cleanups.push(() => collector.close());
  expect(collector.read(id)).toEqual({ state: 'unavailable', reason: 'direction_pending' });
  await collector.settled();
  let missing = false;
  const server = await startOperatorServer({ port: 0, env, read_feature_tree: own => (missing ? { state: 'unavailable', reason: 'tree_missing' } : collector.read(own)) });
  cleanups.push(() => server.close());
  const url = `${server.url}${featureTreePath(id)}`;
  expect(decodeFeatureTree(await (await fetch(url)).json()).repository_id).toBe(id);
  missing = true;
  const answer = await fetch(url);
  expect([answer.status, (await answer.json() as { error: { code: string } }).error.code]).toEqual([404, 'tree_missing']);
});
