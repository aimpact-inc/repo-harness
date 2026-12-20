import { expect, test } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardHostPortsV1 } from '../../src/core/board/board-contract';
import { BoardSourceError } from '../../src/core/board/source';
import { conditionalBoardReads } from '../../src/effects/board/board-read-cache';
import { readPullRequestsWithRunner } from '../../src/effects/board/board-snapshot/collect-pull-requests';
import { createKeyedSources } from '../../src/effects/board/board-snapshot/keyed-sources';
import { collectBoardThroughAsync } from '../../src/effects/board/collect';
import { BoardCollectError, readGhJsonWith, type GhCallResult } from '../../src/effects/board/collect-gh';
import { boardRestPullFixture } from '../helpers/board-rest-fixture';
import { compileNativeTestExecutable } from '../helpers/native-executable';
import { tmpWorkspace } from '../helpers/repo-fixture';

const selection = { repo_root: '.', parent: 11 };
const api = ['api', '--hostname', 'github.com'];
const account = (id = 7, scopes = 'repo') => ({ status: 0, stdout: `HTTP/2.0 200 OK\r\nX-Oauth-Scopes: ${scopes}\r\n\r\n${id}\n` });
const ok = (body: string, tag: string) => ({ status: 0, stdout: `HTTP/2.0 200 OK\nEtag: ${tag}\n\n${body}` });
const unchanged = { status: 1, stdout: 'HTTP/2.0 304 Not Modified\r\n\r\n', stderr: 'gh: HTTP 304' };

test('resident board reads revalidate each parent independently and observe GraphQL and the clock again', async () => {
  const root = tmpWorkspace('board-read-cache');
  const script = join(root, 'gh.js');
  const unavailable = () => ({ status: 'unavailable', reason: 'fixture' } as const);
  const host: BoardHostPortsV1 = {
    seatTerminals: unavailable, closeoutTerminals: unavailable, hcVersion: unavailable, seatRead: unavailable,
    advisorSend: unavailable, childProcessCounts: unavailable, closeTerminal: unavailable,
  };
  try {
    writeFileSync(script, `#!${process.execPath}
const args = process.argv.slice(2);
const parent = Number(process.env.PARENT);
const endpoint = args[3];
const send = ({ status, stdout, stderr }) => {
  process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = status;
};
if (args[1] === 'graphql' && !args.includes('--include')) {
  const empty = { nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false } };
  const issue = { number: parent, title: process.env.TITLE, state: 'OPEN', url: 'https://github.com/o/r/issues/' + parent,
    labels: empty, milestone: null, comments: empty, subIssues: empty };
  console.log(JSON.stringify({ data: { repository: { nameWithOwner: 'o/r', databaseId: 4, defaultBranchRef: { name: 'main' }, issue },
    repairs: { issueCount: 0, nodes: [] } } }));
} else if (!args.includes('--include')) throw new Error('missing response metadata');
else if (endpoint === 'user') send(${JSON.stringify(account())});
else if (endpoint.includes('/actions/workflows/')) send(${JSON.stringify(ok('{"workflow_runs":[]}', '"daily"'))});
else if (endpoint.includes('/contents/')) {
  const tag = 'W/"' + parent + '"';
  const validator = args.includes('-H') ? args[args.indexOf('-H') + 1] : null;
  require('node:fs').appendFileSync('calls', JSON.stringify([parent, validator]) + '\\n');
  const text = JSON.stringify({ publication: { acceptance_merge: parent === 11 ? 'off' : 'on' } });
  const body = JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from(text).toString('base64') });
  send(validator ? ${JSON.stringify(unchanged)} : (${ok.toString()})(body, tag));
} else throw new Error('unexpected command');
`, { mode: 0o755 });
    const gh = process.platform === 'win32' ? compileNativeTestExecutable(root, 'gh', script) : script;
    const sources = createKeyedSources();
    const read = (parent: number, at: number) => collectBoardThroughAsync({
      repo_root: root, gh_bin: gh, env: { HOME: root, PARENT: String(parent), TITLE: 'read-' + at },
      host, parent, now: () => new Date(at),
    }, sources);
    expect((await read(11, 1)).acceptance_merge).toBe('off');
    expect((await read(12, 2)).acceptance_merge).toBe('on');
    expect(await read(11, 3)).toMatchObject({
      acceptance_merge: 'off', parent: { number: 11, title: 'read-3' }, observed_at: new Date(3).toISOString(),
    });
    expect(readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
      .toEqual([[11, null], [12, null], [11, 'If-None-Match: W/"11"']]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('one GET validator belongs to one account, OAuth scope, repository and page', async () => {
  const sources = createKeyedSources();
  const seen: (string | undefined)[] = [];
  const read = (id: number, scopes: string, endpoint: string) => conditionalBoardReads(selection, sources, async args => {
    if (args[3] === 'user') return account(id, scopes);
    seen.push(args.find(arg => arg.startsWith('If-None-Match:')));
    return args.includes('--include') ? ok('[]', '"v1"') : { status: 0, stdout: '[]' };
  })([...api, endpoint]);
  const path = 'repos/o/r/issues/3/comments?per_page=20&page=1';
  await read(7, 'repo', path);
  await read(8, 'repo', path);
  await read(7, 'public_repo', path);
  await read(7, 'repo', path.replace('o/r', 'o/s'));
  await read(7, 'repo', path.replace('page=1', 'page=2'));
  await read(7, '', path);
  await read(7, 'repo', path);
  expect(seen).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'If-None-Match: "v1"']);
});

test('pass through writes, explicit headers, unresolved repositories and gh-managed pagination unchanged', async () => {
  const args = [...api, 'repos/o/r/issues/3'];
  const requests = [[...args, '-X', 'PATCH'], [...args, '-H', 'Accept: application/json'], [...api, 'repos/{owner}/{repo}'],
    [...args, '--paginate', '--slurp'], [...args, '--jq', '.number'], [...api, 'repos/o/r/issues/3?access_token=fixture']];
  const calls: (readonly string[])[] = [];
  const read = conditionalBoardReads(selection, createKeyedSources(), async command => {
    calls.push(command);
    return { status: 0, stdout: '[]' };
  });
  for (const request of requests) await read(request);
  expect(calls).toEqual(requests);
});

test('gh can return a strong ETag for the same weak If-None-Match validator', async () => {
  const sources = createKeyedSources();
  const args = [...api, 'repos/o/r/issues/4348'];
  const get = (reply: GhCallResult) => readGhJsonWith(conditionalBoardReads(selection, sources, async command => {
    if (command[3] === 'user') return account();
    if (reply.status === 1) expect(command).toEqual([...args, '--include', '-H', 'If-None-Match: W/"AbC"']);
    return reply;
  }), args);
  const revalidate = (tag: string) => get({ ...unchanged, stdout: 'HTTP/2.0 304 Not Modified\r\nEtag: ' + tag + '\r\n\r\n' });
  expect(await get(ok('{"number":4348}', 'W/"AbC"'))).toEqual({ number: 4348 });
  expect(await revalidate('"AbC"')).toEqual({ number: 4348 });
  await expect(revalidate('"abc"')).rejects.toMatchObject({ httpStatus: 304 });
});

test('only a valid 200 and its matching 304 can supply cached JSON, and a refusal discards it', async () => {
  const args = [...api, 'repos/o/r/issues/3'];
  const replies: GhCallResult[] = [
    unchanged, ok('broken', '"one"'), ok('{}', '*'), ok('{"v":1}', '"one"'),
    { ...unchanged, stdout: 'HTTP/2.0 304 Not Modified\nETag: "different"\n\n' },
    ok('{"v":2}', '"two"'), { status: 1, stdout: 'HTTP/2.0 403 Forbidden\n\n{}', stderr: 'gh: Forbidden (HTTP 403)' }, unchanged,
  ];
  const validators: (string | undefined)[] = [];
  const read = conditionalBoardReads(selection, createKeyedSources(), async command => {
    if (command[3] === 'user') return account();
    validators.push(command.find(arg => arg.startsWith('If-None-Match:')));
    return replies.shift()!;
  });
  const get = () => readGhJsonWith(read, args);
  await expect(get()).rejects.toBeInstanceOf(BoardCollectError);
  await expect(get()).rejects.toBeInstanceOf(BoardCollectError);
  expect(await get()).toEqual({});
  expect(await get()).toEqual({ v: 1 });
  await expect(get()).rejects.toMatchObject({ httpStatus: 304 });
  expect(await get()).toEqual({ v: 2 });
  await expect(get()).rejects.toMatchObject({ httpStatus: 403 });
  await expect(get()).rejects.toMatchObject({ httpStatus: 304 });
  expect(validators).toEqual([undefined, undefined, undefined, undefined, 'If-None-Match: "one"', undefined, 'If-None-Match: "two"', undefined]);
});

test('the PR head fence still sees an update after the file read', async () => {
  const pulls = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/board/pull-requests-1474.graphql.json'), 'utf8')).data.repository;
  let rechecked = false;
  const read = conditionalBoardReads(selection, createKeyedSources(), async args => {
    if (args[3] === 'user') return account();
    const reply = boardRestPullFixture(args, pulls)!;
    if (args.includes('--paginate')) return reply;
    if (args[3]!.endsWith('/pulls/1491') && args.includes('If-None-Match: "before"')) {
      rechecked = true;
      const changed = JSON.parse(reply.stdout);
      changed.head.sha = 'b'.repeat(40);
      return ok(JSON.stringify(changed), '"after"');
    }
    return ok(reply.stdout, '"before"');
  });
  await expect(readPullRequestsWithRunner(read, 'Ancienttwo', 'repo-harness', [1491], { profile: 'cloud' }))
    .rejects.toBeInstanceOf(BoardSourceError);
  expect(rechecked).toBe(true);
});
