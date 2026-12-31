import { decodePmChatMessage } from '../../src/core/board/mailbox';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { unavailableDevActivitySnapshot } from '../../src/core/dev-activity/decode';
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from '../../src/core/dev-activity/types';
import { decodeDirectionSnapshot, directionRoutePath, type DirectionSnapshotV1 } from '../../src/core/operator/direction';
import { decodePmChatAccepted, decodePmChatView, decodeWhiteboardGoal, PM_CHAT_TOOLS, pmChatClaudeLaunchArgs, pmChatHistory, pmChatPrompt, pmContextSourceIndex, pmChatPath, whiteboardGoalPath, type PmChatTurnV1, type PmChatViewV1 } from '../../src/core/operator/pm-chat';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { pinNote } from '../../src/core/operator/whiteboard-edit';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { startNoteWatch } from '../../src/effects/operator/note-watch';
import { createPmChatHost } from '../../src/effects/operator/pm-chat-host';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import type { ClaudeSession, ClaudeSessionOptions } from '../../src/effects/operator/restricted-claude-session';
import { startOperatorServer } from '../../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const URL_41 = 'https://github.com/owner/repo/issues/41';
type Call = (name: string, input?: Record<string, unknown>) => Promise<{ readonly text: string; readonly isError: boolean }>;
type Script = (turn: { readonly input: string; readonly call: Call; readonly signal: AbortSignal }) => Promise<string> | string;

/** What gh prints for the filters of a new comment: a text comes without quotes, as `gh api --jq .html_url` shows. */
function printed(argv: readonly string[], { html_url }: { readonly html_url: string }) {
  const filter = argv[argv.indexOf('--jq') + 1];
  expect(['.html_url', '{url: .html_url}']).toContain(filter);
  return { ok: true as const, stdout: `${filter === '.html_url' ? html_url : JSON.stringify({ url: html_url })}\n` };
}

/** GitHub with one whiteboard issue. Each write is on record. */
function fakeGitHub(home: string) {
  const state = { body: BOARD_TEXT.replaceAll('\n', '\r\n'), comments: [] as string[], fail: null as 'comment' | 'body' | 'comment_after_effect' | 'body_after_effect' | null, at: 0, argv: [] as string[][], extra: null as ((argv: readonly string[]) => unknown) | null, after: null as (() => void) | null };
  const issue = () => ({ number: 41, title: 'Direction', url: URL_41, updated_at: new Date(Date.UTC(2026, 11, 30, 0, 0, state.at)).toISOString().replace('.000Z', 'Z'), body: state.body });
  const run: DevActivityProcessRunner = async (_command, argv, options) => {
    expect(options.cwd).toBe(home);
    state.argv.push([...argv]);
    const ok = (value: unknown) => ({ ok: true as const, stdout: JSON.stringify(value) });
    const own = state.extra?.(argv);
    if (own !== undefined && own !== null) return ok(own);
    const at = argv.indexOf('--input');
    if (at < 0) return ok([issue()]);
    const { body } = JSON.parse(readFileSync(argv[at + 1]!, 'utf8')) as { body: string };
    state.at += 1;
    if (argv.includes('POST')) {
      expect(argv).toContain('repos/owner/repo/issues/41/comments');
      if (state.fail === 'comment') return { ok: false, code: 'failed' };
      const url = `${URL_41}#issuecomment-${state.comments.push(body)}`;
      state.after?.();
      if (state.fail === 'comment_after_effect') return { ok: false, code: 'timeout' };
      return printed(argv, { html_url: url });
    }
    expect(argv.slice(0, 4)).toEqual(['api', '--method', 'PATCH', 'repos/owner/repo/issues/41']);
    if (state.fail === 'body') return { ok: false, code: 'timeout' };
    // GitHub drops the line break at the end.
    state.body = body.trimEnd();
    if (state.fail === 'body_after_effect') return { ok: false, code: 'timeout' };
    return ok(issue());
  };
  return { state, run };
}

const health = (kind: 'git' | 'github', reason: string | null = null) => ({ kind, status: reason === null ? 'ok' as const : 'unavailable' as const, reason, observed_at: '2026-12-31T00:00:00.000Z' });

function activity(id: string, github: string | null = null): DevActivitySnapshotV2 {
  const pull = (number: number, title: string, state: 'open' | 'merged'): DevActivityPullRequest => ({
    number, title, url: `https://github.com/owner/repo/pull/${number}`, state, is_draft: false, base_branch: 'main', merge_state: 'BLOCKED',
    ci: state === 'open' ? 'failure' : null, review: state === 'open' ? 'changes_requested' : 'none', updated_at: '2026-12-31T00:00:00Z',
    merged_at: state === 'merged' ? '2026-12-30T10:00:00Z' : null, closed_at: null, head_sha: null, changed_files: null,
  });
  const item = (branch: string, pull_request: DevActivityPullRequest | null) => ({
    id: `${id}:${branch}`, repository_id: id, branch, title: branch, column: 'building' as const, hidden: null, column_since: null,
    worktrees: pull_request === null ? [{ directory: branch, head_sha: 'a'.repeat(40), dirty: true, ahead: null, behind: null }] : [], pull_request,
  });
  return {
    ...unavailableDevActivitySnapshot(), status: 'ready', collected_at: '2026-12-31T00:00:00.000Z',
    repositories: [{ repository_id: id, display_name: 'repo', github: 'owner/repo', default_branch: 'main', sources: [health('git'), health('github', github)] }],
    items: github !== null ? [item('notes', null)] : [item('chat', pull(12, 'Chat with the PM', 'open')), item('page', pull(11, 'First page', 'merged')), item('notes', null)],
  };
}

async function start(script: Script, noteInterval?: number) {
  const world = { github: 'owner/repo' as string | null | undefined, fault: null as string | null, featureRepo: null as string | null };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-chat-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const [home, harness, repo] = [join(root, 'home'), join(root, 'rh'), join(root, 'repo')];
  for (const path of [home, harness, repo]) mkdirSync(path);
  const id = repoHarnessRepoIdFor(repo);
  const at = '2026-12-30T00:00:00.000Z';
  writeFileSync(join(harness, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [
    { id, path: repo, accessMode: 'read_only', source: 'adopt', registeredAt: at, lastSeenAt: at },
  ] }));
  mkdirSync(join(home, '.repo-harness'));
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: { enabled: ['claude'], uses: { review: [] } } }));
  const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: harness };
  const github = fakeGitHub(harness);
  const opened: ClaudeSessionOptions[] = [];
  const prompts: string[] = [];
  const open_session = async (options: ClaudeSessionOptions): Promise<ClaudeSession> => {
    opened.push(options);
    const { url, headers } = options.mcpServer!;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    let closed = false;
    return {
      id: randomUUID(),
      get closed() { return closed; },
      view: () => ({ text: [], tools: [], model: null }),
      async prompt(text, { signal }) {
        prompts.push(text);
        const call: Call = async (name, input = {}) => {
          const answer = await client.callTool({ name, arguments: input }) as { content: { text: string }[]; isError?: boolean };
          return { text: answer.content[0]!.text, isError: answer.isError === true };
        };
        const stopped = new Promise<null>((resolve) => signal.addEventListener('abort', () => resolve(null)));
        const said = await Promise.race([script({ input: text, call, signal }), stopped]);
        if (said === null) closed = true;
        return { text: said === null ? [] : [said], tools: [], model: null, state: said === null ? 'aborted' : 'completed' };
      },
      dispose: async () => { closed = true; await client.close(); },
    };
  };
  const serve = async () => {
    const server = await startOperatorServer({
      port: 0, env, read_dev_activity: () => activity(id, world.fault), pm_chat: { open_session, run_process: github.run, read_github: () => world.github, note_interval_ms: noteInterval },
      read_feature_tree: () => ({ state: 'ready', snapshot: { protocol: 1, kind: 'operator_feature_tree', repository_id: world.featureRepo ?? id, collected_at: at, needs: [{ id: 'direction', name: 'See where it goes', journey: [], features: [
        { id: 'pm-chat', name: 'Talk with the PM', story: null, scenarios: [], excludes: ['releases'], cancelled: null, state: 'doing', features: [] }] }] } }),
      read_direction: () => ({ state: 'ready', snapshot: { protocol: 1, kind: 'operator_direction', repository_id: id, collected_at: at, issue: { number: 41, title: 'Direction', url: URL_41, updated_at: '2026-12-30T00:00:00Z', body: BOARD_TEXT } } }),
    });
    cleanups.push(() => server.close());
    return server;
  };
  let server = await serve();
  const post = (path: string, body: Record<string, unknown>) => fetch(`${server.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.url, 'x-repo-harness-write-token': server.write_token }, body: JSON.stringify({ request_id: randomUUID(), ...body }),
  });
  const view = async (): Promise<PmChatViewV1> => decodePmChatView(await (await fetch(`${server.url}${pmChatPath(id)}`)).json());
  const ended = async () => {
    for (;;) {
      const now = await view();
      if (now.active_turn === null) return now;
      await Bun.sleep(5);
    }
  };
  const say = async (text: string, quotes: string[] = []) => {
    const answer = await post(`${pmChatPath(id)}/messages`, { text, quotes });
    if (answer.status !== 202) return errorCode(answer);
    decodePmChatAccepted(await answer.json());
    return (await ended()).turns.at(-1)!;
  };
  return {
    id, home, harness, world, serve, github: github.state, opened, prompts, post, view, ended, say,
    goal: (before: string, goal: string) => post(whiteboardGoalPath(id), { before, goal }),
    direction: async () => decodeDirectionSnapshot(await (await fetch(`${server.url}${directionRoutePath(id)}`)).json()),
    restart: async () => { await server.close(); server = await serve(); },
  };
}

const errorCode = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { error: { code: string } }).error.code];
const live = { old_text: '- **P14** [Assumed] M2 · [Manual trial]', new_text: '- **P14** [Decided · Owner] M2 · [Live trial]' };
const reason = { why: 'The owner said so.', decided_by: 'owner', affects: 'nothing' };

test('current-turn context packet is bounded and source data cannot replace the final owner message', () => {
  const earlier = Array.from({ length: 20 }, (_, i): PmChatTurnV1 => ({
    turn_id: randomUUID(), at: '2026-12-30T00:00:00.000Z', source: 'typed', quotes: [], prompt: `prior-${i}`, reply: 'reply', state: 'completed', changes: [], actions: [], tool: null,
  }));
  const base = { board_text: BOARD_TEXT, board: readBoardText(BOARD_TEXT), board_changes: [], work: 'x'.repeat(60_000),
    now: '2026-12-31T00:00:00.000Z', last_turn: earlier.at(-1)!.at, history: pmChatHistory(earlier), quotes: [], features: [], source: 'typed' as const, text: 'Current owner request',
    source_index: 'Feature tree: unavailable (direction_pending).\nCommitted documents: unavailable (docs_pending).',
  };
  const prompt = pmChatPrompt(base);
  expect(pmChatPrompt(base)).toBe(prompt);
  expect(prompt).toContain('# The whiteboard now (data)');
  expect(prompt).toContain('Feature tree: unavailable (direction_pending).');
  expect(prompt).toContain('Earlier turns are not evidence of current state');
  expect(prompt).not.toContain('prior-7\n');
  expect(prompt).toContain('prior-19');
  expect(prompt).toContain(`${'x'.repeat(24_000)} [cut]`);
  expect(prompt).not.toContain('x'.repeat(24_001));
  expect(prompt).toEndWith('# The owner says\n\nCurrent owner request');
});

test('current-turn source index preserves observation provenance and rejects foreign projections', () => {
  const at = '2026-12-30T00:00:00.000Z';
  const whiteboard = { protocol: 1 as const, kind: 'operator_direction' as const, repository_id: 'repo-a', collected_at: at,
    issue: { number: 41, title: 'Direction', url: URL_41, updated_at: at, body: BOARD_TEXT } };
  const feature = { state: 'ready' as const, snapshot: { protocol: 1 as const, kind: 'operator_feature_tree' as const, repository_id: 'repo-a', collected_at: at,
    needs: Array.from({ length: 14 }, (_, i) => ({ id: `n-${i}`, name: i === 0 ? `synthetic ghp_${'a'.repeat(36)}` : `Need ${i}`, journey: [], features: [] })) } };
  const documents = { state: 'ready' as const, tree: { protocol: 1 as const, kind: 'operator_docs_tree' as const, repository_id: 'repo-a', ref: 'refs/remotes/origin/main', commit: 'b'.repeat(40), collected_at: at, files: [] } };
  const current = pmContextSourceIndex({ repository_id: 'repo-a', whiteboard, feature, documents });
  expect(current.feature).toBe(feature.snapshot);
  expect(current.text).toContain(`cached observation ${at}`);
  expect(current.text).toContain('2 more');
  expect(current.text).not.toContain('Need 13');
  expect(current.text).not.toContain('a'.repeat(36));
  expect(current.text).toContain('b'.repeat(40));
  const foreign = pmContextSourceIndex({ repository_id: 'repo-b', whiteboard, feature, documents });
  expect(foreign.feature).toBeNull();
  expect(foreign.text).toBe('Whiteboard: unavailable (repository mismatch).\nFeature tree: unavailable (repository mismatch).\nCommitted documents: unavailable (repository mismatch).');
});

test('a mismatched feature source is unavailable rather than another project context', async () => {
  const h = await start(() => 'ok');
  h.world.featureRepo = 'other-repository';
  await h.say('What is going on?');
  expect(h.prompts[0]).toContain('Feature tree: unavailable (repository mismatch).');
  expect(h.prompts[0]).not.toContain('See where it goes');
  expect(await h.say('quote this', ['feature:pm-chat'])).toEqual([409, 'quote_missing']);
});

test('the owner corrects an entry, the PM changes the board, and the page has the change at once', async () => {
  const h = await start(async ({ input, call }) => {
    if (!input.endsWith('# The owner says\n\nDo it with a live trial.')) return 'Nothing to change.';
    const answer = await call('change_board', { edits: [live], ...reason });
    expect(answer.isError).toBe(false);
    return 'P14 is a live trial now.';
  });
  const turn = await h.say('Do it with a live trial.', ['P14']);
  expect(turn).toMatchObject({ source: 'typed', quotes: [{ id: 'P14', title: 'Manual trial' }], prompt: 'Do it with a live trial.', state: 'completed', reply: 'P14 is a live trial now.', tool: null, changes: [{ report: `${URL_41}#issuecomment-1`, entries: [{ id: 'P14', title: 'Live trial', before: expect.stringContaining('[Assumed] Manual trial: ') }] }] });
  expect(h.github.comments).toHaveLength(1);
  expect(h.github.comments[0]).toStartWith('**Whiteboard change** · Overall v4\nChanged: P14 from "[Assumed] M2 · [Manual trial]');
  expect(readBoardText(h.github.body).entries.find(entry => entry.id === 'P14')).toMatchObject({ title: 'Live trial', decidedBy: 'owner' });
  expect(h.github.body).toContain(`Last report: ${URL_41}#issuecomment-1`);
  // The collector still holds the old text.
  expect((await h.direction()).issue.body).toBe(h.github.body);
  // The texts of the writes are gone, and no process argument held them.
  expect(readdirSync(join(h.harness, 'operator', 'whiteboard'))).toEqual([]);
  expect(h.github.argv.flat().some(arg => arg.includes('Live trial'))).toBe(false);

  // Even when the native session is still open, the next message is self-contained.
  await h.say('Anything else?');
  expect(h.opened).toHaveLength(1);
  expect(h.prompts[1]).toContain('# The whiteboard now (data)');
  expect(h.prompts[1]).toContain('# The work now (data)');
  expect(h.prompts[1]).toContain('# Earlier turns of this conversation (data)');
  expect(h.prompts[1]).toEndWith('# The owner says\n\nAnything else?');
  expect(h.github.comments).toHaveLength(1);
});

test('a message carries the board, the quoted module with its entries, and after a restart the last turns', async () => {
  const h = await start(({ input }) => `Read ${input.length} characters.`);
  await h.say('What is this?', ['M2', 'G']);
  const [first] = h.prompts;
  expect(first).toStartWith(`# The whiteboard now (data)\n\n${BOARD_TEXT}`);
  expect(first).toContain('M2 (decided by the owner) Communication: A busy agent reads its mail after the current tools. Source: https://example.com/m2\n  - P13 (decided by the owner) Delivery route');
  expect(first).toContain('The goal: Let one person steer many agents with little attention.');
  expect(first).toContain(`Whiteboard: ${URL_41} (updated `);
  expect(first).toContain('Feature tree: docs/feature-tree.yaml (cached observation 2026-12-30T00:00:00.000Z); root needs: direction: See where it goes');
  expect(first).toContain('Committed documents: unavailable (docs_pending).');
  expect(first).toEndWith('# The owner says\n\nWhat is this?');
  expect(first).not.toContain('Earlier turns');

  await h.restart();
  expect((await h.view()).turns).toHaveLength(1);
  const { at } = (await h.view()).turns[0]!;
  h.github.body = h.github.body.replace('The mailbox queues notices.', 'The mailbox holds notices.');
  await h.say('And now?');
  expect(h.prompts[1]).toMatch(/# What changed on the whiteboard since the last turn \(data\)\n\nChanged: P13 from .*queues notices.* to .*holds notices/u);
  expect(h.prompts[1]).toContain(` The last turn was at ${at}.`);
  expect(h.prompts[1]).toContain('The mailbox holds notices.');
  expect(h.prompts[1]).toContain(`# Earlier turns of this conversation (data)\n\nOwner (about M2 Communication; G Let one person steer many agents with little attention.), ${at}: What is this?\nPM: Read`);
  expect((await h.view()).turns).toHaveLength(2);
});

test('a message brings the state of the work each turn, and names what cannot be read', async () => {
  const h = await start(() => 'ok');
  const row = (number: number, title: string, closed_at: string | null = null) => ({ number, title, labels: ['ready'], updated_at: '2026-12-31T06:00:00Z', closed_at });
  let open = [row(7, 'Pinned notes')];
  h.github.extra = (argv) => (argv[1]?.includes('state=open&sort') ? { rows: open.length, issues: open } : argv[1]?.includes('state=closed') ? { rows: 1, issues: [row(6, 'Installer', '2026-12-31T05:00:00Z')] } : null);
  await h.say('What is being done?');
  expect(h.prompts[0]).toContain('Open issues, last changed first:\n- #7 Pinned notes [ready] (changed 2026-12-31T06:00Z)\n\nIssues closed lately:\n- #6 Installer [ready] (closed 2026-12-31T05:00Z)');
  expect(h.prompts[0]).toContain('Open pull requests of the owner\'s account:\n- #12 Chat with the PM (checks failure, changes requested)\n\nMerged in the last days:\n- #11 First page (merged 2026-12-30T10:00Z)\n\nLocal branches without a pull request:\n- notes (uncommitted changes)');
  await h.say('And now?');
  expect(h.prompts[1]).toContain('# The work now');
  expect(h.prompts[1]).toContain('Dev Activity cache observation: 2026-12-31T00:00:00.000Z');
  open = [];
  await h.say('And now?');
  expect(h.prompts[2]).toContain('Open issues, last changed first:\n- none');
  h.github.extra = argv => (argv[1]?.includes('sort=updated') ? { message: 'Not Found' } : null);
  await h.say('And now?');
  expect(h.prompts[3]).toContain('Issues: not readable now.');
  // GitHub did not give the pull requests: the PM never reads "none", and a branch is not said to have no pull request.
  h.world.fault = 'gh_timeout';
  await h.say('And now?');
  expect(h.prompts[4]).toContain("Open pull requests of the owner's account: not known now (gh_timeout).\n\nMerged in the last days: not known now (gh_timeout).\n\nLocal branches, some can have a pull request:\n- notes");
  expect(h.prompts[4]).not.toContain('- none');
});

test('the session has only the served tools, and they reach one repository and one issue', async () => {
  const answers: Record<string, string> = {};
  const key = `ghs_${'k'.repeat(36)}`;
  const h = await start(async ({ call }) => {
    for (const [name, input] of [
      ['search_issues', { query: 'is:open repo:other/private' }], ['search_issues', { query: 'is:open' }], ['read_issue', { number: 7 }], ['read_issue', { number: '7/../8' }],
      ['list_documents', {}], ['Bash', {}],
    ] as const) answers[`${name} ${JSON.stringify(input)}`] = (await call(name, input)).text;
    return 'done';
  });
  h.github.extra = (argv) => {
    const path = argv[3] ?? '';
    if (path === 'search/issues') return { total: 2, items: [{ number: 7, url: 'https://github.com/owner/repo/pull/7' }, { number: 1, url: 'https://github.com/owner/repo-private/issues/1' }] };
    if (path === 'repos/owner/repo/issues/7') return { number: 7, comments: 45, body: `text https://example.com/hook?token=${key}&secret=synthetic-rest and ${key}` };
    return path.startsWith('repos/owner/repo/issues/7/comments') ? [{ body: path }] : null;
  };
  await h.say('Look around.');
  expect(answers['search_issues {"query":"is:open repo:other/private"}']).toContain('invalid_input');
  expect(answers['search_issues {"query":"is:open"}']).not.toContain('repo-private');
  expect(answers['read_issue {"number":7}']).toContain('per_page=20&page=3');
  // The PM gets no credential that somebody left there, and not the rest of a link that held one.
  expect(answers['read_issue {"number":7}']).toContain('text [ENDPOINT REDACTED] and [REDACTED]');
  expect(answers['read_issue {"number":"7/../8"}']).toContain('invalid_input');
  expect(answers['list_documents {}']).toContain('docs_pending');
  expect(answers['Bash {}']).toBe('Unknown tool');
  const [options] = h.opened;
  expect(options!.launchArgs).toEqual(pmChatClaudeLaunchArgs());
  expect(options!.launchArgs.join(' ')).toBe(`--tools  --permission-mode dontAsk --allowed-tools ${PM_CHAT_TOOLS.map(name => `mcp__rh_pm__${name}`).join(',')}`);
  expect(options!.excludeUserSettings).toBe(true);
  expect(options!.cwd.startsWith(join(h.harness, 'operator', 'pm-chat'))).toBe(true);
  expect(options!.appendSystemPrompt).toContain('read_guide');
  expect(options!.appendSystemPrompt).toContain('whiteboard:');
  expect(options!.appendSystemPrompt).not.toContain('# Project whiteboard');
});

test('nothing goes on the board unseen, private, broken or without its report', async () => {
  let step: Script = () => '';
  const h = await start(turn => step(turn));
  const refused = async (input: Record<string, unknown>): Promise<string> => {
    let text = '';
    step = async ({ call }) => { const answer = await call('change_board', { edits: [live], ...reason, ...input }); expect(answer.isError).toBe(true); text = answer.text; return 'no'; };
    expect(await h.say('Change it.')).toMatchObject({ changes: [] });
    return text;
  };
  const before = h.github.body;
  const say = (text: string) => ({ edits: [{ old_text: 'The mailbox queues notices.', new_text: `The mailbox queues notices ${text}.` }] });
  expect(await refused(say(`${h.home}/notes`))).toContain('private_text');
  expect(await refused({ why: `ghp_${'d'.repeat(36)}` })).toContain('private_text');
  expect(await refused({ edits: [{ old_text: '- **M2**', new_text: '- **M9**' }] })).toContain('invalid_edit');
  expect(await refused({ decided_by: 'github' })).toContain('invalid_input');
  // A credential without a name, a network path and an address are as private as a local path. A link to the evidence is not.
  for (const text of [`AIza${'b'.repeat(35)}`, `gho_${'c'.repeat(36)}`, '\\\\server\\share', 'someone@example.com']) {
    expect(await refused(say(text))).toContain('private_text');
    expect(await refused({ affects: text })).toContain('private_text');
  }
  for (const why of [`https://user:${'p'.repeat(12)}@example.com/x`, 'See https://example.com/x?session=synthetic', '--token synthetic-value', '~/plan.md']) expect(await refused({ why })).toContain('private_text');
  // More text than the check reads stops before anything is public.
  for (const input of [say('more '.repeat(5_000)), { why: 'word '.repeat(5_000) }]) expect(await refused(input)).toContain('Change less at once');
  expect(h.github.comments).toEqual([]);

  // Another writer came first: the PM gets the new text and nothing is written.
  step = async ({ call }) => {
    h.github.body = before.replace('The mailbox queues notices.', 'The mailbox holds notices.');
    const answer = await call('change_board', { edits: [live], ...reason });
    expect(answer.text).toContain('board_changed');
    expect(answer.text).toContain('The mailbox holds notices.');
    return 'compared';
  };
  await h.say('Change it.');
  expect(h.github.comments).toEqual([]);

  // Somebody changes the board while the report is on its way: their text stays, and the report is taken back.
  h.github.after = () => { h.github.after = null; h.github.body = h.github.body.replace('holds notices.', 'keeps notices.'); };
  expect(await refused({})).toContain('board_changed');
  expect(h.github.body).toContain('The mailbox keeps notices.');
  expect(h.github.comments.splice(0).at(-1)).toBe(`The change in ${URL_41}#issuecomment-1 did not go on the whiteboard.`);

  h.github.fail = 'comment';
  expect(await refused({})).toContain('report_failed');
  h.github.fail = 'body';
  expect(await refused({})).toContain('write_failed');
  expect(h.github.comments.at(-1)).toBe(`The change in ${URL_41}#issuecomment-1 did not go on the whiteboard.`);
  expect(readBoardText(h.github.body).entries.find(entry => entry.id === 'P14')?.title).toBe('Manual trial');
});

test('a lost report response is not a pre-effect refusal; a verified lost PATCH response is resolved', async () => {
  let step: Script = () => '';
  const h = await start(turn => step(turn));
  const env = { ...process.env, HOME: h.home, REPO_HARNESS_HOME: h.harness };
  step = async ({ call }) => { expect((await call('change_board', { ...reason, edits: [] })).isError).toBe(true); return 'Refused'; };
  const refusal = await h.say('Check only.') as PmChatTurnV1;
  expect(readPmToolEffects(h.id, refusal.turn_id, env)).toEqual({ kind: 'none' });
  expect(h.github.comments).toHaveLength(0);
  const input = { edits: [live], ...reason };
  h.github.fail = 'comment_after_effect';
  step = async ({ call }) => {
    expect((await call('change_board', input)).text).toContain('effect_status');
    expect((await call('change_board', input)).text).toContain('reconcile_required');
    return 'Unknown.';
  };
  const lost = await h.say('Change it.') as PmChatTurnV1;
  expect(lost.effect_status).toBe('unknown');
  expect(lost.state).toBe('failed');
  expect(h.github.comments).toHaveLength(1);
  expect(readPmToolEffects(h.id, lost.turn_id, env)).toEqual({ kind: 'unknown', references: [] });
  expect(readFileSync(operatorAuditPath(env), 'utf8')).not.toContain(live.new_text);
  await h.restart();
  expect((await h.view()).turns.find(turn => turn.turn_id === lost.turn_id)?.effect_status).toBe('unknown');
  h.github.fail = 'body_after_effect';
  step = async ({ call }) => { expect((await call('change_board', input)).isError).toBe(false); return 'Verified.'; };
  const verified = await h.say('Read the board and change it.') as PmChatTurnV1;
  expect(verified.effect_status).toBeUndefined();
  expect(readPmToolEffects(h.id, verified.turn_id, env)).toEqual({ kind: 'resolved', references: [`${URL_41}#issuecomment-2`] });
});

test('a change can cite its evidence, and the report never shows a credential that it takes off the board', async () => {
  const key = `AIza${'k'.repeat(35)}`;
  const evidence = 'GET /pm-chat · 50%/60% · token：12000 一轮 · 密钥：GitHub Actions 里 · https://docs.example.com:3000/guide?query=1#section';
  const why = 'See https://github.com/owner/repo/issues/7#issuecomment-9 and ' + evidence;
  const h = await start(async ({ call }) => {
    const answer = await call('change_board', { ...reason, why, edits: [{ old_text: `The mailbox queues notices ${key}.`, new_text: `The mailbox queues notices. ${evidence}` }, { ...live, new_text: `${live.new_text}({report})` }, { old_text: '(https://example.com/p14)', new_text: '' }] });
    return answer.isError ? answer.text : 'See https://github.com/owner/repo/issues/7.';
  });
  h.github.body = h.github.body.replace('The mailbox queues notices.', `The mailbox queues notices ${key}.`);
  expect(await h.say('Take the key off.')).toMatchObject({ reply: 'See https://github.com/owner/repo/issues/7.', changes: [{ report: `${URL_41}#issuecomment-1` }] });
  const [report] = h.github.comments;
  expect(report).toContain(`Why: ${why}`);
  expect(h.github.body).toContain(evidence);
  expect(report).toContain('[withheld]');
  expect(report).not.toContain(key);
  expect(report).toContain('[Live trial](this report)');
  expect(h.github.body).not.toContain(key);
  expect(h.github.body).toContain(`[Live trial](${URL_41}#issuecomment-1)`);
});

test('a crash that left an empty lock does not close the conversation', async () => {
  const h = await start(() => 'ok');
  await h.say('first');
  const lock = join(h.harness, 'operator', 'pm-chat', h.id, 'owner__repo', 'caller.lock');
  mkdirSync(lock);
  expect(await h.say('too early')).toEqual([409, 'turn_active']);
  utimesSync(lock, new Date(0), new Date(0));
  expect(await h.say('second')).toMatchObject({ prompt: 'second', state: 'completed' });
});

test('two operators share one conversation, and another project in the same folder has its own', async () => {
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const h = await start(({ input }) => { if (!input.endsWith('hold')) return 'ok'; running.resolve(); return release.promise; });
  const first = 'Compare /Users/example/src with https://docs.example.com/#/guide/setup and https://example.com/docs?page=/intro';
  await h.say(first);
  const other = await h.serve();
  const from = async (server: { readonly url: string; readonly write_token: string }, text: string) => fetch(`${server.url}${pmChatPath(h.id)}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.url, 'x-repo-harness-write-token': server.write_token }, body: JSON.stringify({ request_id: randomUUID(), text, quotes: [] }),
  });
  const seen = async () => decodePmChatView(await (await fetch(`${other.url}${pmChatPath(h.id)}`)).json());
  expect((await seen()).turns.map(turn => turn.prompt)).toEqual([first]);
  expect((await from(other, 'hold')).status).toBe(202);
  await running.promise;
  // The first operator shows the turn of the second one, and does not start its own beside it.
  expect((await h.view()).turns.map(turn => turn.state)).toEqual(['completed', 'running']);
  expect(await h.say('too early')).toEqual([409, 'turn_active']);
  release.resolve('held');
  await h.ended();
  await h.say('third');
  expect(h.prompts.at(-1)).toContain('PM: held');
  expect((await seen()).turns.map(turn => turn.prompt)).toEqual([first, 'hold', 'third']);

  h.world.github = undefined;
  expect((await fetch(`${other.url}${pmChatPath(h.id)}`)).status).toBe(503);
  h.world.github = 'owner/another';
  expect((await seen()).turns).toEqual([]);
  h.world.github = 'owner/repo';
  expect((await seen()).turns).toHaveLength(3);
});

test('a tab in the goal does not break the record', async () => {
  const h = await start(() => 'ok');
  h.github.body = h.github.body.replace('Let one person steer', 'Let one\tperson steer');
  expect(await h.say('Look.', ['G'])).toMatchObject({ quotes: [{ id: 'G', title: 'Let one person steer many agents with little attention.' }], state: 'completed' });
  await h.restart();
  expect((await h.view()).turns).toHaveLength(1);
});

test('the owner changes the goal on the page, and the PM compares the entries without a change', async () => {
  const goal = 'One person steers many agents.\nServes: owners of small teams.';
  const h = await start(async ({ call }) => {
    const answer = await call('change_board', { edits: [live], ...reason });
    expect(answer.text).toContain('no_change_in_this_turn');
    return 'P1 no longer fits.';
  });
  const { sentence } = readBoardText(BOARD_TEXT).goal;
  const answer = decodeWhiteboardGoal(await (await h.goal(sentence, goal)).json());
  expect(answer).toMatchObject({ report: `${URL_41}#issuecomment-1`, pm_accepted: true });
  expect(readBoardText(h.github.body).goal).toEqual({ sentence: goal, source: answer.report });
  expect(h.github.comments).toEqual([expect.stringContaining('Decided by: owner')]);
  expect((await h.ended()).turns).toMatchObject([{ source: 'goal', prompt: goal, reply: 'P1 no longer fits.', changes: [] }]);
  expect(h.prompts[0]).toContain('# The owner changed the goal on the page');

  expect(await errorCode(await h.goal(sentence, 'Another goal.'))).toEqual([409, 'goal_changed']);
  expect(await errorCode(await h.goal(goal, goal))).toEqual([409, 'goal_same']);
  expect(await errorCode(await h.goal(goal, 'One.\n## Two'))).toEqual([422, 'goal_invalid']);
  for (const text of [`See ${h.home}/plan.`, `Key AIza${'g'.repeat(35)}`]) expect(await errorCode(await h.goal(goal, text))).toEqual([422, 'goal_private']);
  expect(h.github.comments).toHaveLength(1);
});

test('the PM pins a note and takes it off, and gets it when the owner points at it', async () => {
  let change: Record<string, unknown> = {};
  const h = await start(async ({ call }) => (await call('change_board', { ...reason, ...change })).text);
  const say = async (next: Record<string, unknown>, quotes: string[] = []) => { change = next; return await h.say('Note it.', quotes) as PmChatTurnV1; };
  const note = { on: 'P14', text: ' Ask two\nusers first. ', when: '#12 merged' };
  expect((await say({ note })).changes).toEqual([{ report: `${URL_41}#issuecomment-1`, entries: [{ id: 'N1', title: 'Ask two users first.', before: null }] }]);
  expect(readBoardText(h.github.body).notes).toEqual([{ id: 'N1', on: 'P14', text: 'Ask two users first.', when: '#12 merged' }]);
  for (const [bad, why] of [
    [{ note: { ...note, on: 'P99' } }, 'P99 is not on the board'], [{ note: { ...note, text: 'x'.repeat(281) } }, 'at most 280'],
    [{ note: { ...note, when: `after ${h.home}/x` } }, 'private_text'], [{ note: { on: 'P14' } }, 'invalid_input'], [{}, 'invalid_input'],
  ] as const) expect((await say(bad)).reply).toContain(why);
  const line = '- **N1** P14: Ask two users first. When: #12 merged\n';
  const removed = await say({ edits: [{ old_text: line, new_text: '' }] }, ['N1']);
  expect(removed).toMatchObject({ quotes: [{ id: 'N1', title: 'Ask two users first.' }], changes: [{ entries: [{ id: 'N1', before: 'Ask two users first. When: #12 merged' }] }] });
  expect(h.prompts.at(-1)).toContain('The note N1 on P14: Ask two users first. It moves into the chart when: #12 merged');
  expect(readBoardText(h.github.body).notes).toEqual([]);
  expect(h.github.comments).toHaveLength(2);
});

test('a met condition starts one turn, in which the PM decides and never the owner', async () => {
  const moved = '- **P20** [Open] M2 · [First users]({report}): Ask two users first?';
  const h = await start(async ({ input, call }) => {
    const pin = /^# The owner says\n\n(.*)$/mu.exec(input);
    if (pin !== null) return (await call('change_board', { ...reason, note: JSON.parse(pin[1]!) })).text;
    const edits = [{ old_text: '- **N1** P14: Ask two users first. When: #12 merged\n', new_text: '' }, { old_text: '- **P14** [Assumed]', new_text: `${moved}\n- **P14** [Assumed]` }];
    expect((await call('change_board', { edits, ...reason })).text).toContain('you decide');
    expect((await call('change_board', { edits, ...reason, decided_by: 'pm' })).isError).toBe(false);
    return 'The note is in the chart.';
  }, 5);
  // Nobody merged it yet.
  h.github.extra = argv => (argv[1] === 'repos/owner/repo/issues/12' ? 'false' : null);
  await h.say(JSON.stringify({ on: 'P14', text: 'Ask two users first.', when: '#12 merged' }));
  await h.say(JSON.stringify({ text: 'Look at the price.', when: 'somebody asks' }));
  const board = await h.direction();
  await Bun.sleep(30);
  expect((await h.view()).turns).toHaveLength(2);
  h.github.extra = argv => (argv[1] === 'repos/owner/repo/issues/12' ? true : null);
  while ((await h.view()).turns.length === 2) await Bun.sleep(5);
  const turn = (await h.ended()).turns[2];
  const asked: string[] = [];
  const run: DevActivityProcessRunner = async (_command, argv) => { asked.push(argv[1]!); return { ok: true, stdout: 'true\n' }; };
  const cycle = async (view: PmChatViewV1) => {
    const started: string[] = [];
    const watch = startNoteWatch({
      env: { REPO_HARNESS_HOME: h.harness }, read_board: () => ({ state: 'ready', snapshot: board }), read_github: () => 'owner/repo',
      view: () => view, start: async (_id, note) => { started.push(note.id); }, run_process: run,
    });
    await watch.settled();
    await watch.close();
    return started;
  };
  expect(turn).toMatchObject({ source: 'note', state: 'completed', quotes: [{ id: 'N1' }], changes: [{ entries: [{ id: 'P20', title: 'First users', before: null }, { id: 'N1' }] }] });
  expect(h.github.comments.at(-1)).toContain('Decided by: PM');
  expect(readBoardText(h.github.body).notes.map(note => note.id)).toEqual(['N2']);
  // The answered note starts nothing again, also when its line is still there; a broken turn is tried three times.
  const view = await h.view();
  const failed = (count: number): PmChatViewV1 => ({ ...view, turns: Array.from({ length: count }, (): PmChatTurnV1 => ({ ...turn!, state: 'failed' })) });
  expect(await cycle(view)).toEqual([]);
  expect(asked).toEqual([]);
  expect(await cycle(failed(2))).toEqual(['N1']);
  expect(await cycle(failed(3))).toEqual([]);
  // A new note that got the id of one that is gone has had no turn.
  expect(await cycle({ ...view, turns: [{ ...turn!, quotes: [{ id: 'N1', title: 'An older note.' }] }] })).toEqual(['N1']);
});

test('a second operator gives a met note no second turn', async () => {
  const harness = realpathSync(mkdtempSync(join(tmpdir(), 'pm-note-')));
  cleanups.push(() => rmSync(harness, { recursive: true, force: true }));
  const text = pinNote(BOARD_TEXT, { on: 'P14', text: 'Ask two users first.', when: '#12 merged' });
  const issue = { number: 41, title: 'Direction', url: URL_41, updated_at: '2026-12-30T00:00:00Z', body: text };
  const snapshot: DirectionSnapshotV1 = { protocol: 1, kind: 'operator_direction', repository_id: repoHarnessRepoIdFor(harness), collected_at: '2026-12-30T00:00:00.000Z', issue };
  const prompts: string[] = [];
  const host = () => {
    const env = { ...process.env, HOME: harness, REPO_HARNESS_HOME: harness };
    const own = createPmChatHost({
      env, read_github: () => 'owner/repo', read_docs: () => ({ state: 'unavailable', reason: 'docs_pending' }), read_features: () => ({ state: 'unavailable', reason: 'direction_pending' }), read_work: async () => 'none',
      work_ports: () => ({ run_rh: async () => ({ ok: false, stdout: '', stderr: '' }), agent_ended: async () => false, send: async () => {}, stop: async () => {} }),
      store: { ...createWhiteboardStore({ env, read_github: () => 'owner/repo' }), read: async () => ({ state: 'ready', snapshot }) },
      open_session: async () => ({
        id: randomUUID(), closed: false, view: () => ({ text: [], tools: [], model: null }), dispose: async () => {},
        prompt: async (prompt) => { prompts.push(prompt); return { text: ['It stays a note.'], tools: [], model: null, state: 'completed' }; },
      }),
    });
    cleanups.push(() => own.close());
    return own;
  };
  const id = repoHarnessRepoIdFor(harness);
  const [first, second] = [host(), host()];
  const met = { source: 'note', text: 'Ask two users first. (#12 merged)', quotes: ['N1'] } as const;
  // Both looked before either one began.
  expect([first.view(id).turns, second.view(id).turns]).toEqual([[], []]);
  await first.start(id, met);
  await first.settled();
  await expect(second.start(id, met)).rejects.toThrow('the note had its turn');
  expect(prompts).toHaveLength(1);
});

test('the owner points at a feature, and the PM gets its state and its limits', async () => {
  const h = await start(() => 'I put it on the whiteboard.');
  expect(await h.say('This is wrong.', ['P14', 'feature:pm-chat'])).toMatchObject({ quotes: [{ id: 'P14' }, { id: 'feature:pm-chat', title: 'Talk with the PM' }] });
  expect(h.prompts[0]).toContain('On the feature tree: See where it goes > Talk with the PM (feature:pm-chat, in work)\nOut of scope: releases');
  expect(h.prompts[0]).toContain('Manual trial');
  expect(await h.say('gone', ['feature:gone'])).toEqual([409, 'quote_missing']);
});

test('the owner has the PM write the goal, and the turn keeps the goal before it', async () => {
  const { sentence } = readBoardText(BOARD_TEXT).goal;
  const goal = 'One person steers many agents.\nServes: owners of small teams.';
  const h = await start(async ({ call }) => {
    const answer = await call('change_board', { edits: [{ old_text: sentence, new_text: goal }], ...reason });
    expect(answer.isError).toBe(false);
    return 'P1 no longer fits.';
  });
  expect(await h.say('Say in the goal that it is for small teams.', ['G'])).toMatchObject({ changes: [{ entries: [{ id: 'G', title: 'One person steers many agents.', before: sentence }] }] });
  expect(readBoardText(h.github.body).goal).toEqual({ sentence: goal, source: 'https://example.com/goal' });
});

test('one answer at a time, a stop keeps the conversation, and an unreadable record is never replaced', async () => {
  const running = Promise.withResolvers<void>();
  const h = await start(({ input }) => { if (!input.endsWith('hold')) return 'ok'; running.resolve(); return new Promise<string>(() => {}); });
  const held = h.post(`${pmChatPath(h.id)}/messages`, { text: 'hold', quotes: [] });
  await running.promise;
  expect((await held).status).toBe(202);
  expect(await h.say('second')).toEqual([409, 'turn_active']);
  expect((await h.post(`${pmChatPath(h.id)}/abort`, {})).status).toBe(202);
  expect((await h.ended()).turns.map(turn => turn.state)).toEqual(['aborted']);
  expect(await h.say('gone', ['P99'])).toEqual([409, 'quote_missing']);
  expect(await h.say('x'.repeat(8001))).toEqual([422, 'text_too_long']);
  expect(await h.say('after')).toMatchObject({ state: 'completed', reply: 'ok' });
  expect(h.opened).toHaveLength(2);

  const record = join(h.harness, 'operator', 'pm-chat', h.id, 'owner__repo', 'turns.json');
  expect(existsSync(record)).toBe(true);
  await h.restart();
  writeFileSync(record, '{');
  expect(await h.say('lost?')).toEqual([503, 'history_unreadable']);
  expect(readFileSync(record, 'utf8')).toBe('{');
});

test('the message decoder is closed', () => {
  expect(decodePmChatMessage({ text: 'a', quotes: ['G', 'P1'] })).toEqual({ text: 'a', quotes: ['G', 'P1'] });
  for (const bad of [{ text: 'a' }, { text: ' ', quotes: [] }, { text: 'a\u0007', quotes: [] }, { text: 'a', quotes: ['P1', 'P1'] }, { text: 'a', quotes: ['../x'] }, { text: 'a', quotes: [], model: 'x' }]) {
    expect(() => decodePmChatMessage(bad)).toThrow('pm chat invalid');
  }
});
