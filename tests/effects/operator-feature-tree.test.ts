import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { decodeFeatureTree, featureText, featureTreePath, findFeature, sumStates, type FeatureTreeV1 } from '../../src/core/operator/feature-tree-view';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { readFeatureTree, startFeatureTreeCollector, type FeatureTreeCache } from '../../src/effects/operator/feature-tree-collector';
import { startOperatorServer } from '../../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const TREE = `schema: repo-harness.feature-tree/v2
needs:
  - id: direction
    name: See where it goes
    features:
      - { id: map, name: The map }
      - { id: chat, name: Talk with the PM, story: The PM corrects it., scenarios: [{ id: quote, name: Quote, given: a page, when: a press, then: a quote }], excludes: [releases] }
      - { id: notes, name: Notes }
      - { id: idea, name: An idea }
      - { id: later, name: Later }
      - { id: advisor, name: An advisor, cancelled: { reason: Nobody asked it., removed_by: 9 } }
      - { id: app, name: The app, package: my-app, features: [{ id: window, name: The window }] }
`;
const oid = (name: string) => createHash('sha1').update(name).digest('hex');
const HEAD = oid('head');
const RELEASE = oid('release');
const page = <T>(nodes: T[], totalCount = nodes.length, endCursor: string | null = null) =>
  ({ nodes, totalCount, pageInfo: { hasNextPage: endCursor !== null, endCursor } });
const pull = (name: string, baseRefName = 'main', repo = 'owner/repo') =>
  ({ id: `pr-${name}`, baseRefName, repository: { nameWithOwner: repo }, mergeCommit: { oid: oid(name) } });
const label = (id: string, { open = 0, planned = 0, pulls = 0, merged = [] as unknown[], closed = [] as unknown[] }) =>
  ({ id: `label-${id}`, name: `feature:${id}`, open: { totalCount: open }, planned: { totalCount: planned }, pulls: { totalCount: pulls },
    merged: page(merged), done: page(closed.map((by, i) => ({ id: `issue-${id}-${i}`, by: page([by]) }))) });

interface Hub { file: unknown; files: string[]; released: boolean; pages: unknown[][]; missing: string[]; fail: string | null; nested?: Record<string, unknown>; unproven?: string[]; divergent?: boolean; moveHead?: boolean; moveTag?: boolean }
const hub = (): Hub => ({
  file: { text: TREE, isTruncated: false }, files: ['my-tool.tgz'], released: true, fail: null,
  missing: ['new1', ...Array.from({ length: 150 }, (_, index) => `other${index}`), 'new2', 'head'].map(oid),
  pages: [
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
    const arg = (key: string) => argv.find(each => each.startsWith(`${key}=`))?.slice(key.length + 1);
    if (argv[1] !== 'graphql') {
      const match = /compare\/(.+)\.\.\.([a-f0-9]{40})\?per_page=(\d+)&page=(\d+)/u.exec(argv[1]!);
      if (!match) return { ok: false, code: 'failed' };
      const [base, target, perPage, at] = match.slice(1);
      if (target === RELEASE) {
        const possible = !state.unproven?.includes(base!);
        return ok({ base, mergeBase: possible ? base : oid('other-base'), status: possible ? 'ahead' : 'diverged', ahead: 1, behind: possible ? 0 : 1, total: 1, commits: [RELEASE] });
      }
      const start = (Number(at) - 1) * Number(perPage);
      const releaseBase = state.moveTag && Number(perPage) === 1 ? oid('moved-tag') : RELEASE;
      return ok({ base: releaseBase, mergeBase: state.divergent ? oid('other-base') : releaseBase, status: state.divergent ? 'diverged' : 'ahead', behind: state.divergent ? 1 : 0, ahead: state.missing.length, total: state.missing.length, commits: state.missing.slice(start, start + Number(perPage)) });
    }
    if (text.includes('node(id:')) {
      const key = `${arg('id')}:${arg('after')}`;
      const node = state.nested?.[key] ?? (key === 'release-1:asset2' ? {
        id: 'release-1', __typename: 'Release',
        page: page(state.files.slice(100).map((name, i) => ({ id: `asset-${i + 100}`, name })), state.files.length),
      } : null);
      return node ? ok({ data: { node } }) : { ok: false, code: 'failed' };
    }
    if (text.includes('labels(first')) {
      const at = Number(arg('after') ?? 0);
      return ok({ data: { repository: { labels: page(state.pages[at]!, state.pages.reduce((total, nodes) => total + nodes.length, 0), at + 1 < state.pages.length ? String(at + 1) : null) } } });
    }
    const assets = state.files.map((name, i) => ({ id: `asset-${i}`, name }));
    const head = state.moveHead && !text.includes('file: object') ? oid('moved-head') : HEAD;
    return ok({ data: { repository: { file: state.file, branch: { name: 'main', target: { oid: head } }, release: state.released ? { id: 'release-1', tagName: 'v1.0.0', files: page(assets.slice(0, 100), assets.length, assets.length > 100 ? 'asset2' : null) } : null } } });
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
  expect(calls.filter(argv => argv[1] === 'graphql')).toHaveLength(4);
  expect(calls.filter(argv => argv[1]!.includes(`...${HEAD}?`))).toHaveLength(3);
  expect(calls.filter(argv => argv[1]!.includes(`...${RELEASE}?`))).toHaveLength(1);
  expect(calls.some(argv => argv.some(arg => /^(?:-X|--method|--input|query=\s*mutation)/u.test(arg)))).toBe(false);

  const tree = await ready(hub());
  // The app is merged before the release, but the release has no file of the app.
  expect(states(tree)).toEqual({ map: 'doing', chat: 'waiting', notes: 'doing', idea: 'planned', later: 'planned', advisor: 'cancelled', window: 'waiting' });
  expect(sumStates(tree.needs[0]!.features)).toEqual({ shipped: 0, waiting: 2, doing: 2, planned: 2, unknown: 0, cancelled: 1 });
  expect(states(await ready({ ...hub(), files: ['my-app-macos.zip'] })).window).toBe('shipped');
  // Without a release nothing is shipped.
  expect(states(await ready({ ...hub(), released: false }))).toMatchObject({ map: 'doing', window: 'waiting' });
});

test('preserves a released baseline while an actual iteration waits for release, not a scenario acceptance', async () => {
  const state = hub();
  state.pages[0]![0] = label('map', { merged: [pull('old'), pull('new1')] });
  const tree = await ready(state);
  expect(findFeature(tree.needs, 'map')!.node).toMatchObject({ state: 'waiting', released: true });
  expect(featureText(findFeature(tree.needs, 'map')!)).toContain('previous work is in the release');
  const unknown = hub();
  unknown.pages[0]![0] = label('map', { merged: [pull('rewritten')] });
  unknown.unproven = [oid('rewritten')];
  expect(findFeature((await ready(unknown)).needs, 'map')!.node).toMatchObject({ state: 'unknown', released: null });
  expect(findFeature(tree.needs, 'advisor')!.node).toMatchObject({ cancelled: { removed_by: 9 }, released: null });
  expect(findFeature((await ready({ ...hub(), files: ['my-app-other.sha256', 'my-application.zip'] })).needs, 'window')!.node).toMatchObject({ state: 'waiting', released: null });
});

test('a slow optional ancestry proof cannot consume the mandatory branch and tag verification budget', async () => {
  // Simulate a slow gh process using exactly the supplied timeout. Before the
  // fix, optional ancestry monopolizes the whole 30s read and no tree returns.
  const state = { ...hub(), files: ['my-app-macos.zip'] };
  const calls: string[][] = [];
  const run = runner(state, calls);
  let wallClock = 1_000_000;
  const clock = spyOn(Date, 'now').mockImplementation(() => wallClock);
  try {
    const observed = await readFeatureTree({
      id: 'repo-a', github: 'owner/repo', env: { ...process.env, REPO_HARNESS_HOME: tmpdir() },
      signal: new AbortController().signal, now: new Date(),
      run: (command, argv, options) => {
        if (argv[1]?.includes(`...${RELEASE}?`)) {
          wallClock += options.timeout_ms;
          return Promise.resolve({ ok: false, code: 'timeout' });
        }
        wallClock += 1_000;
        return run(command, argv, options);
      },
    });
    expect(observed.state).toBe('ready');
    if (observed.state !== 'ready') return;
    expect(findFeature(observed.snapshot.needs, 'window')!.node).toMatchObject({ state: 'unknown', released: null });
    expect(calls.some(argv => argv.join(' ').includes('branch: defaultBranchRef') && !argv.join(' ').includes('file: object'))).toBe(true);
    expect(calls.some(argv => argv[1]?.includes(`...${HEAD}?per_page=1&page=1`))).toBe(true);
    expect(wallClock - 1_000_000).toBeLessThanOrEqual(30_000);
  } finally { clock.mockRestore(); }
});

test('reads the 21st labelled merge and closing references instead of inferring complete from page one', async () => {
  const state = hub();
  const map = label('map', { merged: [pull('old'), ...Array.from({ length: 19 }, (_, i) => pull(`side${i}`, 'side'))] });
  state.pages[0]![0] = { ...map, merged: page(map.merged.nodes, 21, 'm2') };
  const note = label('notes', { closed: Array.from({ length: 20 }, (_, i) => pull(`side-issue${i}`, 'side')) });
  state.pages[1]![0] = { ...note, done: page(note.done.nodes, 21, 'i2') };
  const closing = { id: 'issue-new', by: page([pull('foreign-1', 'main', 'other/repo'), ...Array.from({ length: 4 }, (_, i) => pull(`side-ref${i}`, 'side'))], 6, 'r2') };
  state.nested = {
    'label-map:m2': { id: 'label-map', __typename: 'Label', page: page([pull('new1')], 21) },
    'label-notes:i2': { id: 'label-notes', __typename: 'Label', page: page([closing], 21) },
    'issue-new:r2': { id: 'issue-new', __typename: 'Issue', page: page([pull('new2')], 6) },
  };
  const calls: string[][] = [];
  const cache = await read(state, calls);
  expect(cache.state).toBe('ready');
  if (cache.state !== 'ready') return;
  expect(findFeature(cache.snapshot.needs, 'map')!.node).toMatchObject({ state: 'waiting', released: true });
  expect(findFeature(cache.snapshot.needs, 'notes')!.node).toMatchObject({ state: 'waiting', released: false });
  expect(calls.filter(argv => argv.join(' ').includes('node(id:'))).toHaveLength(3);
  const previous = state.nested['label-map:m2'];
  state.nested['label-map:m2'] = { ...previous as object, page: page([pull('new1')], 22, 'm2') };
  const partial = await ready(state);
  expect(findFeature(partial.needs, 'map')!.node).toMatchObject({ state: 'unknown', released: null });
  expect(findFeature(partial.needs, 'notes')!.node).toMatchObject({ state: 'waiting' });
  expect(await read({ ...hub(), divergent: true })).toEqual({ state: 'unavailable', reason: 'github_unavailable' });
});

test('reads the matching package asset beyond the first hundred and refuses a moved head', async () => {
  const state = hub();
  state.files = [...Array.from({ length: 100 }, (_, i) => `other-${i}.zip`), 'my-app-macos.zip'];
  const calls: string[][] = [];
  const result = await read(state, calls);
  expect(result.state).toBe('ready');
  if (result.state !== 'ready') return;
  expect(findFeature(result.snapshot.needs, 'window')!.node).toMatchObject({ state: 'shipped', released: true });
  expect(calls.filter(argv => argv.some(arg => arg === 'id=release-1'))).toHaveLength(1);
  expect(await read({ ...state, moveHead: true })).toEqual({ state: 'unavailable', reason: 'github_unavailable' });
  expect(await read({ ...state, moveTag: true })).toEqual({ state: 'unavailable', reason: 'github_unavailable' });
});

test('a cancelled need consumes no nested work-read budget; active delivery is still resolved', async () => {
  const state = hub();
  state.file = {isTruncated:false,text:TREE + [
    '  - id: old-need', '    name: Retired outcome',
    '    cancelled: {reason: Owner redirected the product, disposition: superseded}',
    '    features:', '      - {id: obsolete, name: Old work}', '',
  ].join('\n')};
  const retired = label('obsolete', {merged:[pull('retired-0')]});
  state.pages[0]!.unshift({...retired, merged:page(retired.merged.nodes, 55, 'r1')});
  const active = label('map', {open:1,merged:[pull('new1')]});
  state.pages[0]![1] = {...active, merged:page(active.merged.nodes,2,'active2')};
  state.nested = {
    'label-map:active2':{id:'label-map',__typename:'Label',page:page([pull('old')],2)},
    ...Object.fromEntries(Array.from({length:54},(_,i)=>[
      'label-obsolete:r'+(i+1),
      {id:'label-obsolete',__typename:'Label',page:page([pull('retired-'+(i+1))],55,i===53?null:'r'+(i+2))},
    ])),
  };
  const calls:string[][]=[];
  const result=await read(state,calls);
  expect(result.state).toBe('ready');
  if(result.state!=='ready')return;
  const tree=decodeFeatureTree(result.snapshot);
  expect(findFeature(tree.needs,'old-need')?.node).toMatchObject({cancelled:{reason:'Owner redirected the product'},features:[]});
  expect(findFeature(tree.needs,'obsolete')).toBeNull();
  expect(findFeature(tree.needs,'map')?.node).toMatchObject({state:'doing',released:true});
  expect(calls.filter(args=>args.includes('id=label-map'))).toHaveLength(1);
  expect(calls.some(args=>args.includes('id=label-obsolete'))).toBe(false);
  expect(calls.some(args=>args[1]?.includes(oid('retired-0')))).toBe(false);
});

test('one old positive ancestry is sufficient for the released baseline; cancelled work is ignored', async () => {
  const state = hub();
  const merges = [pull('old'), ...Array.from({ length: 59 }, (_, i) => pull(`old-${i}`))];
  state.pages[0]![0] = { ...label('map', { open: 1 }), merged: page(merges.slice(0, 20), 60, 'old2') };
  state.nested = {
    'label-map:old2': { id: 'label-map', __typename: 'Label', page: page(merges.slice(20, 40), 60, 'old3') },
    'label-map:old3': { id: 'label-map', __typename: 'Label', page: page(merges.slice(40), 60) },
  };
  state.pages[1]![2] = label('advisor', { merged: [pull('cancelled-old')] });
  const calls: string[][] = [];
  const result = await read(state, calls);
  expect(result.state).toBe('ready');
  if (result.state !== 'ready') return;
  expect(findFeature(result.snapshot.needs, 'map')!.node).toMatchObject({ state: 'doing', released: true });
  expect(calls.filter(argv => argv[1]!.includes(`...${RELEASE}?`))).toHaveLength(1);
  expect(calls.some(argv => argv[1]!.includes(oid('cancelled-old')))).toBe(false);
  const malformed = JSON.parse(JSON.stringify(result.snapshot));
  malformed.needs[0].features[0].state = 'shipped';
  malformed.needs[0].features[0].released = false;
  expect(() => decodeFeatureTree(malformed)).toThrow('release baseline');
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
    'Story: The PM corrects it.', 'Done when: Quote. Given a page, when a press, then a quote (scenario quote)', 'Out of scope: releases',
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
  writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [{ id, path: repo, source: 'adopt', registeredAt: at, lastSeenAt: at }] }));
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
  // The next start shows the last tree at once, and keeps it while GitHub does not answer.
  const offline = startFeatureTreeCollector({ env, read_github: () => 'owner/repo', run_process: async () => ({ ok: false, code: 'failed' }) });
  cleanups.push(() => offline.close());
  const last = collector.read(id);
  expect(last.state).toBe('ready');
  expect(offline.read(id)).toEqual(last);
  await offline.settled();
  expect(offline.read(id)).toEqual(last);
});
