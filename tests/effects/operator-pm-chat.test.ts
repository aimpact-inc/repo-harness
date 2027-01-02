import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { decodePmChatMessage } from '../../src/core/board/mailbox';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { unavailableDevActivitySnapshot } from '../../src/core/dev-activity/decode';
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from '../../src/core/dev-activity/types';
import { PM_CHAT_TOOLS, pmChatHistory, pmChatPrompt, pmContextSourceIndex, type PmChatTurnV1 } from '../../src/core/operator/pm-chat';
import { readBoardText } from '../../src/core/operator/whiteboard';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { readPmTurnContext, pmSystemPrompt } from '../../src/effects/operator/pm-turn-context';
import { createPmWorkRead } from '../../src/effects/operator/pm-work';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import { directPmTools } from '../helpers/direct-pm-tools';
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
    ci: state === 'open' ? 'failure' : null, ci_at: null, review: state === 'open' ? 'changes_requested' : 'none', updated_at: '2026-12-31T00:00:00Z',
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

async function start(script: Script) {
  const world = { github: 'owner/repo' as string | null | undefined, fault: null as string | null, featureRepo: null as string | null };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-chat-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const [home, harness, repo] = [join(root, 'home'), join(root, 'rh'), join(root, 'repo')];
  for (const path of [home, harness, repo]) mkdirSync(path);
  const id = repoHarnessRepoIdFor(repo);
  const at = '2026-12-30T00:00:00.000Z';
  writeFileSync(join(harness, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [
    { id, path: repo, source: 'adopt', registeredAt: at, lastSeenAt: at },
  ] }));
  mkdirSync(join(home, '.repo-harness'));
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: { enabled: ['claude'], uses: { review: [] } } }));
  const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: harness };
  activateFreshAuditFixture(env);
  const github = fakeGitHub(harness);
  const prompts: string[] = [];
  const toolNames: string[][] = [];
  const turns: PmChatTurnV1[] = [];
  const store = createWhiteboardStore({env,read_github:()=>world.github,run_process:github.run});
  const readDocs = () => ({state:'unavailable',reason:'docs_pending'} as const);
  const readFeatures = () => ({state:'ready' as const,snapshot:{protocol:1 as const,kind:'operator_feature_tree' as const,
    repository_id:world.featureRepo ?? id,collected_at:at,needs:[{id:'direction',name:'See where it goes',journey:[],cancelled:null,replaces:[],features:[{
      id:'pm-chat',name:'Talk with the PM',story:null,scenarios:[],excludes:['releases'],cancelled:null,replaces:[],evidence:[],state:'doing' as const,released:false,package:null,features:[],
    }]}]}});
  const readWork = createPmWorkRead({env,read_github:()=>world.github,read_activity:()=>activity(id,world.fault),run_process:github.run});
  let last: string|null = null;
  const say = async (text:string,quotes:string[]=[]):Promise<PmChatTurnV1> => {
    const context = await readPmTurnContext({store,read_docs:readDocs,read_features:readFeatures,read_work:readWork},id,{source:'typed',text,quotes},new AbortController().signal);
    const now=new Date().toISOString();
    const prompt=context.compile(last,now,turns);
    prompts.push(prompt);
    last=context.board_text;
    const direct=directPmTools({repository_id:id,env,github:()=>world.github,store,docs:readDocs,run_process:github.run,home,
      ports:{run_rh:async()=>({ok:false,stdout:'',stderr:''}),notice:async()=>({status:'pending',reason:'No worker'})},
    },context.board_text,'typed',turns);
    toolNames.push(direct.tools.map(tool=>tool.name));
    const reply=await script({input:prompt,call:direct.call,signal:new AbortController().signal});
    const turn:PmChatTurnV1={turn_id:direct.attempt,at:now,source:'typed',quotes:context.quotes,prompt:text,state:direct.unknown?'failed':'completed',
      ...(direct.unknown?{effect_status:'unknown' as const}:{}),reply,tool:null,changes:direct.changes,actions:direct.actions};
    turns.push(turn);
    return turn;
  };
  return { id,home,harness,world,github:github.state,prompts,toolNames,turns,say,
    direction: () => store.local(id)!,
  };
}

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
    needs: Array.from({ length: 14 }, (_, i) => ({ id: `n-${i}`, name: i === 0 ? `synthetic ghp_${'a'.repeat(36)}` : `Need ${i}`, journey: [], cancelled:null, replaces:[], features: [] })) } };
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
  await expect(h.say('quote this', ['feature:pm-chat'])).rejects.toThrow('quote_source_unavailable');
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
  expect(h.direction()).toMatchObject({state:'ready',snapshot:{issue:{body:h.github.body}}});
  // The texts of the writes are gone, and no process argument held them.
  expect(readdirSync(join(h.harness, 'operator', 'whiteboard'))).toEqual([]);
  expect(h.github.argv.flat().some(arg => arg.includes('Live trial'))).toBe(false);

  // The next directly assembled context is self-contained.
  await h.say('Anything else?');
  expect(h.prompts[1]).toContain('# The whiteboard now (data)');
  expect(h.prompts[1]).toContain('# The work now (data)');
  expect(h.prompts[1]).toContain('# Earlier turns of this conversation (data)');
  expect(h.prompts[1]).toEndWith('# The owner says\n\nAnything else?');
  expect(h.github.comments).toHaveLength(1);
});

test('current context carries the board, quoted module and supplied earlier turns', async () => {
  const h = await start(({ input }) => `Read ${input.length} characters.`);
  await h.say('What is this?', ['M2', 'G']);
  const [first] = h.prompts;
  expect(first).toStartWith(`# The whiteboard now (data)\n\n${BOARD_TEXT}`);
  expect(first).toContain('M2 (decided by the owner) Communication: A busy agent reads its mail after the current tools. Source: https://example.com/m2\n  - P13 (decided by the owner) Delivery route');
  expect(first).toContain('The mailbox queues notices. Lands in architecture module capability.core.operator. Meets architecture modules capability.core.board. Source: https://example.com/p13');
  expect(first).toContain('The goal: Let one person steer many agents with little attention.');
  expect(first).toContain(`Whiteboard: ${URL_41} (updated `);
  expect(first).toContain('Feature tree: docs/feature-tree.yaml (cached observation 2026-12-30T00:00:00.000Z); root needs: direction: See where it goes');
  expect(first).toContain('Committed documents: unavailable (docs_pending).');
  expect(first).toEndWith('# The owner says\n\nWhat is this?');
  expect(first).not.toContain('Earlier turns');

  expect(h.turns).toHaveLength(1);
  const { at } = h.turns[0]!;
  h.github.body = h.github.body.replace('The mailbox queues notices.', 'The mailbox holds notices.');
  await h.say('And now?');
  expect(h.prompts[1]).toMatch(/# What changed on the whiteboard since the last turn \(data\)\n\nChanged: P13 from .*queues notices.* to .*holds notices/u);
  expect(h.prompts[1]).toContain(` The last turn was at ${at}.`);
  expect(h.prompts[1]).toContain('The mailbox holds notices.');
  expect(h.prompts[1]).toContain(`# Earlier turns of this conversation (data)\n\nOwner (about M2 Communication; G Let one person steer many agents with little attention.), ${at}: What is this?\nPM: Read`);
  expect(h.turns).toHaveLength(2);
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

test('the shared tools reach one repository and one issue without exposing foreign data or credentials', async () => {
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
    return path.startsWith('repos/owner/repo/issues/7/comments') ? [{ url:'https://github.com/owner/repo/issues/7#issuecomment-1', created_at:'2026-12-31T06:00:00Z', author_association:'OWNER', body:path }] : null;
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
  expect([...h.toolNames[0]!].sort()).toEqual([...PM_CHAT_TOOLS].sort());
  expect(pmSystemPrompt()).toContain('read_guide');
  expect(pmSystemPrompt()).toContain('whiteboard:');
  expect(pmSystemPrompt()).toContain('current Feature Tree, EDD and the verified dispatch_issue tool');
  expect(pmSystemPrompt()).not.toContain('repo-harness-issue-flow');
  expect(pmSystemPrompt()).not.toContain('# Project whiteboard');
});

test('read_issue exposes page completeness and retrieves an older PM contract on demand without extra polling', async () => {
  const answers: string[] = [];
  const h = await start(async ({ call }) => {
    answers.push((await call('read_issue', { number: 7 })).text);
    answers.push((await call('read_issue', { number: 7, comments_page: 1 })).text);
    return 'done';
  });
  h.github.extra = argv => {
    const path = argv[3] ?? '';
    if (path === 'repos/owner/repo/issues/7') return { number: 7, comments: 25, body: 'Goal.' };
    if (path.includes('/comments?per_page=20&page=2')) return [{ url: 'https://github.com/owner/repo/issues/7#issuecomment-60', created_at: '2026-12-31T06:00:00Z', author_association: 'OWNER', body: 'Later evidence.' }];
    if (path.includes('/comments?per_page=20&page=1')) return [{ url: 'https://github.com/owner/repo/issues/7#issuecomment-40', created_at: '2026-12-30T06:00:00Z', author_association: 'OWNER', body: '**Instruction from the PM**\n\nWork intent: refactor\nGoal: Replace the old path.' }];
    return null;
  };
  await h.say('Read the actual scope.');
  expect(JSON.parse(answers[0]!)).toMatchObject({ comment_window: { page: 2, previous_page: 1, complete: false }, observed_work_contract: { status: 'partial', instruction_url: null, work_intent: null } });
  expect(JSON.parse(answers[1]!)).toMatchObject({ comment_window: { page: 1, next_page: 2, complete: false }, observed_work_contract: { status: 'partial', instruction_url: 'https://github.com/owner/repo/issues/7#issuecomment-40', work_intent: 'refactor' } });
});

test('explicit work_contract reads through 21 actual provider pages and reuses the recent page', async () => {
  let result = '';
  const pages: number[] = [];
  const h = await start(async ({ call }) => {
    result = (await call('read_issue', { number: 7, work_contract: true })).text;
    return 'done';
  });
  h.github.extra = argv => {
    const path = argv[3] ?? '';
    if (path === 'repos/owner/repo/issues/7') return { number: 7, comments: 2101, parent_url: null, body: 'Goal.' };
    if (!path.startsWith('repos/owner/repo/issues/7/comments')) return null;
    const page = Number(/page=(\d+)$/u.exec(path)?.[1]);
    expect(path).toContain('per_page=100');
    pages.push(page);
    return Array.from({length:page===22?1:100},(_,index)=>{
      const id=(page-1)*100+index+1;
      const body=id===100 ? '**Instruction from the PM**\n\nWork intent: fix\nGoal: Replace old path.'
        : id===2050 ? 'repo-harness scope change\nRe: coordinator decision\nChanged: new target\nWork intent: refactor\nModules: cap.new\nWhy: Owner decision\nAffects: #7' : 'Evidence ' + id;
      return {url:`https://github.com/owner/repo/issues/7#issuecomment-${id}`,created_at:'2026-12-31T06:00:00Z',author_association:'OWNER',body};
    });
  };
  await h.say('Read the complete current task contract.');
  expect(pages).toEqual(Array.from({length:22},(_,index)=>22-index));
  const observed=JSON.parse(result);
  expect(observed.observed_work_contract).toMatchObject({status:'complete',work_intent:'refactor',modules:['cap.new'],instruction:{url:'https://github.com/owner/repo/issues/7#issuecomment-100'},scope_changes:[{url:'https://github.com/owner/repo/issues/7#issuecomment-2050'}]});
  expect(observed.page_comments).toHaveLength(1);
  expect(observed.page_comments[0].url).toEndWith('2101');
});

test('work_contract reports a partial provider failure without inventing a brief', async () => {
  let result = '';
  const h = await start(async ({ call }) => { result=(await call('read_issue',{number:7,work_contract:true})).text; return 'done'; });
  h.github.extra = argv => {
    const path=argv[3]??'';
    if(path==='repos/owner/repo/issues/7')return{number:7,comments:101,parent_url:null,body:'Goal.'};
    if(path.includes('per_page=100&page=2'))return[{url:'https://github.com/owner/repo/issues/7#issuecomment-101',created_at:'2026-12-31T06:00:00Z',author_association:'OWNER',body:'Evidence'}];
    return null;
  };
  await h.say('Read the actual contract.');
  expect(JSON.parse(result)).toMatchObject({observed_work_contract:{status:'partial',reason:'page_unavailable',instruction:null,work_intent:null}});
});

test('explicit PM work contract reads the verified parent and unclosed sibling scope, preserving the child confirmation', async () => {
  let result = '';
  const calls:string[]=[];
  const h=await start(async({call})=>{ result=(await call('read_issue',{number:7,work_contract:true})).text; return 'done'; });
  const parent_url='https://api.github.com/repos/owner/repo/issues/5';
  const raw=(number:number,comments:number,parent:string|null,total:number,repository='owner/repo')=>({number,comments,parent_issue_url:parent,
    repository_url:`https://api.github.com/repos/${repository}`,html_url:`https://github.com/${repository}/issues/${number}`,state:'open',title:'Issue '+number,body:'Goal.',labels:[],milestone:null,
    issue_dependencies_summary:{total_blocked_by:0},sub_issues_summary:{total}});
  const comment=(number:number,id:number,body:string)=>({url:`https://github.com/owner/repo/issues/${number}#issuecomment-${id}`,created_at:'2027-01-02T00:00:00Z',author_association:'OWNER',body});
  const change=(intent:string,modules:string)=>`repo-harness scope change\nRe: coordinator decision\nChanged: target\nWork intent: ${intent}\nModules: ${modules}\nWhy: Owner decision\nAffects: #7`;
  const parentScope=comment(5,20,change('performance','cap.parent'));
  const siblingScope=comment(8,30,change('refactor','cap.current'));
  const confirm=comment(7,31,`repo-harness scope change confirmed\nRe: ${siblingScope.url}`);
  h.github.extra=argv=>{
    const path=argv[3]??'';
    if(path==='repos/owner/repo/issues/7')return{number:7,comments:2,parent_url,body:'Goal.'};
    if(path==='repos/owner/repo/issues/5'){calls.push(path);return raw(5,1,null,2);}
    if(path==='repos/owner/repo/issues/5/sub_issues?per_page=50&page=1'){calls.push(path);return[raw(7,2,parent_url,0),raw(8,2,parent_url,0)];}
    if(path.includes('per_page=100')){
      calls.push(path);
      if(path.includes('/issues/7/comments'))return[comment(7,10,'**Instruction from the PM**\n\nWork intent: fix\nGoal: Original.'),confirm];
      if(path.includes('/issues/5/comments'))return[parentScope];
      if(path.includes('/issues/8/comments'))return[comment(8,21,'**Instruction from the PM**\n\nWork intent: feature\nGoal: Sibling, not ours.'),siblingScope];
    }
    return null;
  };
  await h.say('Read child and actual scope sources.');
  expect(JSON.parse(result).observed_work_contract).toMatchObject({status:'complete',work_intent:'refactor',modules:['cap.current'],instruction:{url:'https://github.com/owner/repo/issues/7#issuecomment-10'},scope_changes:[parentScope,siblingScope],scope_confirmations:[{scope_url:siblingScope.url,comment:confirm}],scope_sources:{parent_binding:'observed',membership:'complete',threads:[{kind:'parent',issue:5,status:'complete'},{kind:'sibling',issue:8,status:'complete'}]}});
  expect(calls).toHaveLength(5);
});

test('explicit PM work contract reports foreign parent scope unavailable without crawling it', async () => {
  let result=''; let foreignReads=0;
  const h=await start(async({call})=>{result=(await call('read_issue',{number:7,work_contract:true})).text;return 'done';});
  h.github.extra=argv=>{
    const path=argv[3]??'';
    if(path.includes('someone/private'))foreignReads++;
    if(path==='repos/owner/repo/issues/7')return{number:7,comments:1,parent_url:'https://api.github.com/repos/someone/private/issues/5',body:'Goal.'};
    if(path.includes('/issues/7/comments?per_page=100'))return[{url:'https://github.com/owner/repo/issues/7#issuecomment-1',created_at:'2027-01-02T00:00:00Z',author_association:'OWNER',body:'**Instruction from the PM**\n\nWork intent: fix\nGoal: Original.'}];
    return null;
  };
  await h.say('Read the contract.');
  expect(JSON.parse(result).observed_work_contract).toMatchObject({status:'partial',reason:'scope_sources_incomplete',work_intent:'fix',scope_sources:{parent_binding:'foreign',membership:'unavailable',threads:[{kind:'parent',issue:5,status:'unavailable',reason:'foreign_repository'}]}});
  expect(foreignReads).toBe(0);
});

test('read_issue does not claim a complete contract when the returned comment count disagrees', async () => {
  let result = '';
  const h = await start(async ({ call }) => {
    result = (await call('read_issue', { number: 7 })).text;
    return 'done';
  });
  h.github.extra = argv => {
    const path = argv[3] ?? '';
    if (path === 'repos/owner/repo/issues/7') return { number: 7, comments: 2, body: 'Goal.' };
    if (path.includes('/comments?per_page=20&page=1')) return [];
    return null;
  };
  await h.say('Read the scope.');
  expect(JSON.parse(result)).toMatchObject({ comment_window: { complete: false }, observed_work_contract: { status: 'partial' } });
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

  // Somebody changed the same words on GitHub: their words stand, and the words of the PM wait for the owner.
  step = async ({ call }) => {
    h.github.body = before.replace('[Manual trial]', '[Paper trial]');
    const answer = await call('change_board', { edits: [live], ...reason });
    expect(answer.text).toContain('board_changed');
    expect(answer.text).toContain('[Paper trial]');
    return 'compared';
  };
  await h.say('Change it.');
  expect(h.github.comments).toEqual([]);
  expect(h.direction()).toMatchObject({ snapshot: { local: { waiting: 0, choices: [{ kind: 'both_changed', mine: { title: 'Live trial' }, theirs: { title: 'Paper trial' } }] } } });
  // The next turn knows about it, and a new change of the same words settles it.
  step = async ({ call, input }) => {
    expect(input).toContain('wait for the owner');
    expect((await call('change_board', { ...reason, edits: [{ old_text: 'Paper trial', new_text: 'Live trial' }] })).isError).toBe(false);
    return 'settled';
  };
  expect(await h.say('Use yours.')).toMatchObject({ changes: [{ report: `${URL_41}#issuecomment-1` }] });
  expect(h.direction()).not.toMatchObject({ snapshot: { local: expect.anything() } });

  // Somebody changes other words while the report is on its way: both changes are on the board.
  h.github.after = () => { h.github.after = null; h.github.body = h.github.body.replace('queues notices.', 'keeps notices.'); };
  step = async ({ call }) => { expect((await call('change_board', { ...reason, edits: [{ old_text: '[Live trial]', new_text: '[Open trial]' }] })).isError).toBe(false); return 'both'; };
  await h.say('Call it open.');
  expect(h.github.body).toContain('The mailbox keeps notices.');
  expect(h.github.body).toContain('[Open trial]');

  // Somebody changes the same words then: the report is taken back.
  const count = h.github.comments.length;
  h.github.after = () => { h.github.after = null; h.github.body = h.github.body.replace('[Open trial]', '[Paper trial]'); };
  step = async ({ call }) => { expect((await call('change_board', { ...reason, edits: [{ old_text: '[Open trial]', new_text: '[Live trial]' }] })).text).toContain('board_changed'); return 'no'; };
  expect(await h.say('Call it live.')).toMatchObject({ changes: [] });
  expect(h.github.comments.slice(count)).toEqual([expect.stringContaining('Whiteboard change'), `The change in ${URL_41}#issuecomment-${count + 1} did not go on the whiteboard.`]);
  expect(h.github.body).toContain('[Paper trial]');
});

test('without an answer of GitHub a change stays on the board here, and its report is never posted twice', async () => {
  let step: Script = () => '';
  const h = await start(turn => step(turn));
  const env = { ...process.env, HOME: h.home, REPO_HARNESS_HOME: h.harness };
  step = async ({ call }) => { expect((await call('change_board', { ...reason, edits: [] })).isError).toBe(true); return 'Refused'; };
  const refusal = await h.say('Check only.') as PmChatTurnV1;
  expect(readPmToolEffects(h.id, refusal.turn_id, env)).toEqual({ kind: 'none' });
  expect(h.github.comments).toHaveLength(0);
  h.github.fail = 'comment_after_effect';
  step = async ({ call }) => { expect(JSON.parse((await call('change_board', { edits: [live], ...reason })).text)).toMatchObject({ changed: true, sent: false, report: URL_41, effect_status: 'unknown' }); return 'Saved.'; };
  const saved = await h.say('Change it.') as PmChatTurnV1;
  expect(saved).toMatchObject({ state: 'failed', effect_status: 'unknown', changes: [{ report: URL_41, entries: [{ id: 'P14' }] }] });
  expect(readPmToolEffects(h.id, saved.turn_id, env)).toEqual({ kind: 'unknown', references: [URL_41] });
  expect(readFileSync(operatorAuditPath(env), 'utf8')).not.toContain(live.new_text);
  expect(h.direction()).toMatchObject({ snapshot: { issue: { body: expect.stringContaining('[Live trial]') }, local: { waiting: 1 } } });
  // GitHub answers again: the comment that it has is found by its mark.
  h.github.fail = 'body_after_effect';
  h.github.extra = argv => (argv[1]!.includes('/issues/41/comments?') ? { count: 1, found: [`${URL_41}#issuecomment-1`] } : null);
  step = () => 'Looked.';
  await h.say('Look again.');
  expect(h.github.comments).toHaveLength(1);
  expect(h.github.body).toContain('[Live trial]');
  expect(h.direction()).not.toMatchObject({ snapshot: { local: expect.anything() } });
});

test('a body submission without an answer remains unknown in the native PM audit and is not replayed on later turns', async () => {
  let step: Script = () => '';
  const h = await start(turn => step(turn));
  h.github.fail = 'body';
  step = async ({ call }) => {
    expect(JSON.parse((await call('change_board', { edits: [live], ...reason })).text)).toMatchObject({ changed: true, sent: false, effect_status: 'unknown', report: URL_41 });
    return 'Saved locally, GitHub submission unknown.';
  };
  const turn = await h.say('Change it.');
  const env = { ...process.env, HOME: h.home, REPO_HARNESS_HOME: h.harness };
  expect(turn).toMatchObject({ state: 'failed', effect_status: 'unknown' });
  expect(readPmToolEffects(h.id, turn.turn_id, env)).toEqual({ kind: 'unknown', references: [URL_41] });
  expect(h.github.argv.filter(argv => argv.includes('PATCH'))).toHaveLength(1);
  h.github.fail = null;
  step = () => 'Looked.';
  await h.say('Look again.');
  expect(h.github.argv.filter(argv => argv.includes('PATCH'))).toHaveLength(1);
  expect(h.github.body).toContain('[Manual trial]');
  expect(h.direction()).toMatchObject({ snapshot: { local: { waiting: 1, choices: [{ kind: 'body_not_answered' }] } } });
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

test('a tab in the goal does not break the record', async () => {
  const h = await start(() => 'ok');
  h.github.body = h.github.body.replace('Let one person steer', 'Let one\tperson steer');
  expect(await h.say('Look.', ['G'])).toMatchObject({ quotes: [{ id: 'G', title: 'Let one person steer many agents with little attention.' }], state: 'completed' });
  expect(h.turns).toHaveLength(1);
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

test('the owner points at a feature, and the PM gets its state and its limits', async () => {
  const h = await start(() => 'I put it on the whiteboard.');
  expect(await h.say('This is wrong.', ['P14', 'feature:pm-chat'])).toMatchObject({ quotes: [{ id: 'P14' }, { id: 'feature:pm-chat', title: 'Talk with the PM' }] });
  expect(h.prompts[0]).toContain('On the feature tree: See where it goes > Talk with the PM (feature:pm-chat, in work)\nOut of scope: releases');
  expect(h.prompts[0]).toContain('Manual trial');
  await expect(h.say('gone', ['feature:gone'])).rejects.toThrow('quote_missing');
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

test('the message decoder is closed', () => {
  expect(decodePmChatMessage({ text: 'a', quotes: ['G', 'P1'] })).toEqual({ text: 'a', quotes: ['G', 'P1'] });
  for (const bad of [{ text: 'a' }, { text: ' ', quotes: [] }, { text: 'a\u0007', quotes: [] }, { text: 'a', quotes: ['P1', 'P1'] }, { text: 'a', quotes: ['../x'] }, { text: 'a', quotes: [], model: 'x' }]) {
    expect(() => decodePmChatMessage(bad)).toThrow('pm chat invalid');
  }
});
