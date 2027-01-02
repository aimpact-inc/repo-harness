import type { PmContinuation } from '../../src/effects/operator/pm-continuation';
import { renderDispatchInputDocument } from '../../src/core/board/seats-dispatch/dispatch-input';
import { renderReviewInputDocument } from '../../src/core/board/acceptance-gate/review-input';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { queuePmWorkerNotice } from '../../src/effects/board/mailbox-service';
import type { PmWorkerNotice } from '../../src/core/board/pm-worker-notice';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { readBoardText } from '../../src/core/operator/whiteboard';
import type { DirectionSnapshotV1 } from '../../src/core/operator/direction';
import type { FeatureTreeCache } from '../../src/effects/operator/feature-tree-collector';
import { type PmChatSource, type PmChatTurnV1 } from '../../src/core/operator/pm-chat';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { directPmTools } from '../helpers/direct-pm-tools';
import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { MODULE_ID, fixtureGit, moduleRepository } from '../helpers/module-repository';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const REPO = 'https://github.com/owner/repo';
const HEAD = 'a'.repeat(40);
type Call = (name: string, input: Record<string, unknown>) => Promise<string>;
type Rh = { readonly ok: boolean; readonly stdout: string; readonly stderr: string };
const ok = (stdout: string): Rh => ({ ok: true, stdout, stderr: '' });
const no = (stderr: string, stdout = ''): Rh => ({ ok: false, stdout, stderr });

interface Item { id: number; body: string; labels: string[]; state: string; parent: number | null; comments: { url: string; body: string; association: string; created_at: string }[] }
interface Pull { state: string; merged: boolean; head: string; body: string }

/** GitHub with issues, pull requests and their comments, rh with scripted answers, and the terminals of the workers. */
async function start(withBoard = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pm-dispatch-')));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const id = repoHarnessRepoIdFor(home);
  const at = '2026-12-30T00:00:00.000Z';
  writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1, repos: [{ id, path: home, source: 'adopt', registeredAt: at, lastSeenAt: at }] }));
  const item = (number: number, more: Partial<Item> = {}): [number, Item] => [number, { id: 1000 + number, body: `Body of ${number}.`, labels: [], state: 'open', parent: null, comments: [], ...more }];
  const issues = new Map<number, Item>([item(5), item(7, { parent: 5, body: 'Goal: notes.\r\nThe note stays.', labels: ['bug', 'tier:low'] }), item(8, { parent: 5 }), item(41, { labels: ['whiteboard'], ...(withBoard && {body:BOARD_TEXT}) }), item(12)]);
  const pulls = new Map<number, Pull>([[12, { state: 'open', merged: false, head: HEAD, body: 'Closes #7' }]]);
  const mailbox=new MailboxStore(':memory:');cleanups.push(()=>mailbox.close());
  const world = { features: { state: 'unavailable', reason: 'tree_missing' } as FeatureTreeCache, labels: new Set<string>(), labelsReadable: true, omitFeatureOnCreate: false, continuation:null as PmContinuation|null,continuationCurrent:true,issues, pulls, seats: [] as { seat: string; issue: number | null; pr: number | null; address: string; status: string | null }[], argv: [] as string[][], sent: [] as PmWorkerNotice[], ended: new Set<string>(), stopped: [] as string[], rh: (_argv: readonly string[]): Rh | Promise<Rh> => no('not scripted'), refuse: null as string | null, clock: 0 };
  const post = (number: number, body: string, association = 'OWNER') => {
    const own = issues.get(number)!;
    const url = `${REPO}/issues/${number}#issuecomment-${number}${own.comments.length + 1}`;
    own.comments.push({ url, body, association, created_at: new Date(Date.UTC(2026, 11, 30, 0, 0, world.clock++)).toISOString() });
    return url;
  };
  const writer=(issue:number,bind=true,bundle?:readonly number[])=>{
    const url=post(issue,['repo-harness issue claim','Status: active','Role: writer','Branch: fixture',
      ...(bundle?[`Issues: ${bundle.map(n=>`#${n}`).join(', ')}`]:[])].join('\n'));
    if(bind)mailbox.registerAssignment({repository_id:'1',thread_id:`issue:${bundle?.[0]??issue}`,role:'worker',assignment_id:randomUUID(),
      session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
    return url;
  };
  const run: DevActivityProcessRunner = async (_command, argv) => {
    const [, , method, path] = argv as string[];
    const reply = (value: unknown) => ({ ok: true as const, stdout: JSON.stringify(value) });
    const boardIssue = () => ({number:41,title:'Direction',url:REPO+'/issues/41',
      updated_at:new Date(Date.UTC(2026,11,30,0,0,world.clock)).toISOString(),body:issues.get(41)!.body});
    if (withBoard && argv[1]?.startsWith('repos/owner/repo/issues?state=open&labels=')) return reply([boardIssue()]);
    const [, number, rest] = /^repos\/owner\/repo\/(?:issues|pulls)\/(\d+)(.*)$/u.exec(path!) ?? [];
    if (method === 'GET') {
      if (path!.startsWith('repos/owner/repo/labels')) {
        if (!world.labelsReadable) return { ok: false, code: 'failed' };
        if (path!.includes('?')) return reply([...world.labels]);
        const name = decodeURIComponent(path!.split('/').at(-1)!);
        return world.labels.has(name) ? reply({ name }) : { ok: false, code: 'failed' };
      }
      if (path!.includes('/pulls/')) return pulls.has(Number(number)) ? reply(pulls.get(Number(number))) : { ok: false, code: 'failed' };
      const own = issues.get(Number(number));
      if (own === undefined) return { ok: false, code: 'failed' };
      if (rest!.startsWith('/comments')) return reply(own.comments.map(({ association, ...each }) => ({ ...each, author_association: association, performed_via_github_app: null })));
      if (argv.at(-1) === '{comments}') return reply({ comments: own.comments.length });
      return reply({ id: own.id, number: Number(number), state: own.state, url: `${REPO}/issues/${number}`, body: own.body, labels: own.labels, parent_url: own.parent === null ? null : `https://api.github.com/repos/owner/repo/issues/${own.parent}`, pull_request: false });
    }
    if (world.refuse !== null && path!.endsWith(world.refuse)) return { ok: false, code: 'failed' };
    const input = JSON.parse(readFileSync(argv[argv.indexOf('--input') + 1]!, 'utf8')) as Record<string, any>;
    if (path === 'repos/owner/repo/labels') { world.labels.add(input.name); return reply({ name: input.name }); }
    if (path === 'repos/owner/repo/issues') {
      issues.set(...item(99, { body: input.body, labels: world.omitFeatureOnCreate ? input.labels.filter((label:string) => !label.startsWith('feature:')) : input.labels }));
      return reply({ id: 1099, number: 99 });
    }
    if (rest === '/sub_issues') {
      [...issues.values()].find(each => each.id === input.sub_issue_id)!.parent = Number(number);
      return reply({ id: input.sub_issue_id });
    }
    if (rest === '/comments') return reply({ url: post(Number(number), input.body) });
    if (withBoard && method === 'PATCH' && Number(number) === 41) {
      issues.get(41)!.body=input.body;world.clock+=1;return reply(boardIssue());
    }
    Object.assign(issues.get(Number(number))!, input);
    return reply({ number: Number(number) });
  };
  const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: home };
  activateFreshAuditFixture(env);
  const issue = { number: 41, title: 'Direction', url: `${REPO}/issues/41`, updated_at: '2026-12-30T00:00:00Z', body: BOARD_TEXT };
  const snapshot: DirectionSnapshotV1 = { protocol: 1, kind: 'operator_direction', repository_id: id, collected_at: at, issue };
  const turns: PmChatTurnV1[] = [];
  const sharedStore = createWhiteboardStore({ env, read_github: () => 'owner/repo', run_process:run });
  cleanups.push(()=>sharedStore.close());
  const store = withBoard ? sharedStore : {...sharedStore, read:async()=>({state:'ready' as const,snapshot})};
  const ports = {
    run_rh: async (argv: readonly string[]) => {
      if (argv.join(' ') === 'board seats --json') return ok(JSON.stringify({ protocol: 1, kind:'repo-harness.board-seats', observed_at:at, repository_id:'1',
        seats:world.seats.map(seat=>({name:null,agent:null,state:'live',status_kind:null,status_msg:null,status_ms:null,turn:1,where:null,branch:null,parent:'5',seat_status:'observed',...seat})) }));
      world.argv.push([...argv]); return world.rh(argv);
    },
    notice: async (target:PmWorkerNotice)=>{world.sent.push(target);return queuePmWorkerNotice(mailbox,'1','owner/repo',target);},
  };
  const turn = async (script:(call:Call)=>Promise<string>, source:PmChatSource='typed', text='Go.', _seen?:number) => {
    const direct=directPmTools({repository_id:id,env,github:()=> 'owner/repo',store,docs:()=>({state:'unavailable',reason:'docs_pending'}),
      features:()=>world.features, run_process:run,home,ports,...(world.continuation&&{continuation:world.continuation,verify_continuation:async()=>world.continuationCurrent?world.continuation:null})},BOARD_TEXT,source,turns);
    const reply=await script(async(name,input)=>(await direct.call(name,input)).text);
    const observed:PmChatTurnV1={turn_id:direct.attempt,at:new Date().toISOString(),source,quotes:[],prompt:text,reply,
      state:direct.unknown?'failed':'completed',...(direct.unknown?{effect_status:'unknown' as const}:{}),tool:null,changes:direct.changes,actions:direct.actions};
    turns.push(observed);
    return observed;
  };
  const history=(_id:string)=>turns;
  /** One tool call in one turn: its answer and what the turn did. */
  const use = async (name: string, input: Record<string, unknown>, source?: PmChatSource) => {
    let said = '';
    const { actions = [] } = await turn(async (call) => { said = await call(name, input); return 'done'; }, source, source === 'work' ? randomUUID() : undefined);
    return { said, actions };
  };
  return { id, home, env, history, world, post, writer, mailbox, turn, use, run, body: (number: number) => issues.get(number)!.body, comments: (number: number) => issues.get(number)!.comments.map(each => each.body) };
}

const source = `${REPO}/issues/7`;
const order = {
  number: 7, work_intent: 'feature' as const, goal: { text: 'Keep a thought for later.', source: `${REPO}/issues/41` }, limits: [{ text: 'P2: only the PM writes.', source }],
  done_when: [{ text: 'A pinned note is on the page after a restart.', source }], modules: ['desktop.direction'],
};
const startedReceipt = (h: Awaited<ReturnType<typeof start>>) => ok(JSON.stringify({
  kind:'repo-harness.dispatch-result',text:'#7 started on worker-a: normal\n',started:[{issue:7,seat:'worker-a',claim_url:h.writer(7,false)}],
}));
const dispatched = (h: Awaited<ReturnType<typeof start>>) => {
  h.world.rh = argv => argv.includes('--dry-run') ? ok('#7 ready on worker-a: normal\n') : startedReceipt(h);
  return h.use('dispatch_issue', order);
};

test('a correction changes the issue, keeps the old words and reaches the workers, and the answer names who was not reached', async () => {
  const h = await start();
  h.world.seats = [{ seat: 'worker-a', issue: 7, pr: null, address: 't1', status: 'working' }, { seat: 'worker-b', issue: 8, pr: null, address: 't9', status: 'blocked' }, { seat: 'gatekeeper', issue: 7, pr: 12, address: 't3', status: 'working' }];
  const claim=h.writer(7);h.writer(8,false);
  const { said, actions } = await h.use('change_issue', { number: 7, edits: [{ old_text: 'The note stays.', new_text: 'The note goes.' }], why: 'The owner said so.', affects: [8, 12] });
  const url = `${REPO}/issues/7#issuecomment-72`;
  expect(h.body(7)).toBe('Goal: notes.\nThe note goes.');
  expect(h.comments(7).slice(1)).toEqual(['repo-harness scope change\nRe: coordinator decision\nChanged: the body of this issue; the old and the new words are below\nWhy: The owner said so.\nAffects: #7, #8, #12\n\nOld:\n> The note stays.\n\nNew:\n> The note goes.']);
  expect(JSON.parse(said)).toMatchObject({ url, admitted: [7], not_told: [{ issue: 8, why: 'No current exact worker assignment.' }, { issue: 12, why: 'No exact active writer claim could be verified.' }] });
  expect(h.world.sent).toHaveLength(2);
  expect(h.world.sent[0]).toMatchObject({target_issue:7,lead_issue:7,report_url:url,claim_urls:[claim]});
  expect(h.mailbox.listAllMessages()).toHaveLength(1);
  expect(h.mailbox.listAllMessages()[0]).toMatchObject({state:'queued',recipient:{thread_id:'issue:7'},body:expect.stringContaining(url)});
  expect(h.mailbox.listAllMessages()[0]!.body).not.toContain('note goes');
  expect(actions).toMatchObject([{ kind: 'issue_changed', number: 7, url, issues: [7] }]);
  expect(actions[0]!.text).toContain('> The note stays.');

  // Delivery is not confirmation. The exact worker is asked to report the canonical confirmation link.
  const message = h.mailbox.listAllMessages()[0]!;
  expect(message.body).toContain('Report the confirmation comment URL to the logical PM inbox');
  expect(message.body).toContain('A mailbox acknowledgment is not confirmation');
  expect(JSON.parse(said).note).toContain('Mailbox admission is not confirmation');
});

test('an edit that cannot stand leaves the issue as it was', async () => {
  const h = await start();
  const edits = [{ old_text: 'The note stays.', new_text: 'The note goes.' }];
  expect((await h.use('change_issue', { number: 7, edits: [{ old_text: 'Not there', new_text: 'x' }], why: 'x' })).said).toContain('old_text is not in the issue');
  expect((await h.use('change_issue', { number: 7, edits: [{ ...edits[0], new_text: `ghp_${'d'.repeat(36)}` }], why: 'x' })).said).toContain('private_text');
  expect((await h.use('change_issue', { number: 7, comment: `See ${h.home}/notes` })).said).toContain('private_text');
  expect((await h.use('change_issue', { number: 7 })).said).toContain('Nothing changes');
  expect((await h.use('change_issue', { number: 41, edits, why: 'x' })).said).toContain('whiteboard_issue');
  expect(h.comments(7)).toEqual([]);
  h.world.refuse = '/issues/7';
  const { said, actions } = await h.use('change_issue', { number: 7, edits, why: 'x' });
  expect(said).toContain('write_failed');
  expect(actions).toEqual([]);
  expect(h.body(7)).toBe('Goal: notes.\r\nThe note stays.');
  expect(h.comments(7).at(-1)).toContain('did not go into the issue');
});

test('the PM creates an issue under a parent, and sets its route and tier', async () => {
  const h = await start();
  const made = await h.use('create_issue', { title: 'Pin a note', body: 'Goal: notes.', parent: 5, route: 'normal', tier: 'medium' });
  expect(JSON.parse(made.said)).toEqual({ created: 99, url: `${REPO}/issues/99` });
  expect(h.world.issues.get(99)).toMatchObject({ parent: 5, labels: ['route:normal', 'tier:medium'] });
  expect(made.actions).toMatchObject([{ kind: 'issue_created', number: 99, text: 'Pin a note' }]);
  await h.use('change_issue', { number: 7, route: 'deep', tier: 'high', parent: 99 });
  expect(h.world.issues.get(7)).toMatchObject({ parent: 99, labels: ['bug', 'route:deep', 'tier:high'] });
  expect(h.world.sent).toEqual([]);
});

test('verified project leaf labels are created and read back, preserve unrelated labels, and carry actual feature evidence into dispatch', async () => {
  const h = await start();
  const leaf = { id:'notes', name:'Keep notes', story:null, scenarios:[{ id:'restore-note', name:'Restore note', given:'A saved note', when:'I return', then:'It is visible' }], excludes:['Release'], cancelled:null, replaces:[], evidence:[], state:'planned' as const, released:false,package:null,features:[] };
  h.world.features = { state:'ready', snapshot:{ protocol:1, kind:'operator_feature_tree', repository_id:repoHarnessRepoIdFor(h.home), collected_at:'2026-12-30T00:00:00.000Z', needs:[{ id:'direction', name:'Direction', journey:[], cancelled:null, replaces:[], features:[leaf, {...leaf,id:'other',state:'cancelled',released:null,cancelled:{reason:'Dropped',removed_by:null,look_again:null,disposition:null,source:null}}] }] } };
  const wrong = await h.use('create_issue',{title:'Bad',body:'Goal.',feature_id:'direction'});
  expect(wrong.said).toContain('feature_unverified'); expect(h.world.issues.has(99)).toBe(false);
  expect((await h.use('create_issue',{title:'Bad',body:'Goal.',feature_id:'other'})).said).toContain('feature_unverified');
  h.world.labelsReadable = false;
  expect((await h.use('create_issue',{title:'Notes',body:'Goal.',feature_id:'notes'})).said).toContain('feature_label_unverified');
  expect(h.world.issues.has(99)).toBe(false); expect(h.world.labels.size).toBe(0);
  h.world.labelsReadable = true;
  const made = await h.use('create_issue',{title:'Notes',body:'Goal.',parent:5,route:'normal',feature_id:'notes'});
  expect(JSON.parse(made.said)).toMatchObject({created:99});
  expect(h.world.labels.has('feature:notes')).toBe(true); expect(h.world.issues.get(99)?.labels).toEqual(['route:normal','feature:notes']);
  h.world.issues.get(7)!.labels.push('feature:previous');
  await h.use('change_issue',{number:7,feature_id:'notes'});
  expect(h.world.issues.get(7)?.labels).toEqual(['bug','tier:low','feature:notes']);
  await h.use('change_issue',{number:7,tier:'medium'});
  expect(h.world.issues.get(7)?.labels).toEqual(['bug','feature:notes','tier:medium']);
  await dispatched(h);
  const brief=h.comments(7).filter(body=>body.startsWith('**Instruction from the PM**')).at(-1);
  expect(brief).toContain('Keep notes (feature:notes');
  expect(brief).toContain('Given A saved note, when I return, then It is visible');
  expect(brief).toContain('Out of scope: Release');
  h.world.omitFeatureOnCreate = true;
  expect(JSON.parse((await h.use('create_issue',{title:'Notes again',body:'Goal.',feature_id:'notes'})).said)).toMatchObject({created:99,incomplete:'The feature label was not confirmed on the new issue.'});
});

test('PM reads the actual committed model index and one capability through the existing supervised reader', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'pm-architecture-')));
  const own = realpathSync(moduleRepository()), foreign = realpathSync(moduleRepository({ capabilityId:'capability.other.private' }));
  cleanups.push(()=>{ for(const path of [home,own,foreign]) rmSync(path,{recursive:true,force:true}); });
  const env={...process.env,HOME:home,REPO_HARNESS_HOME:home};
  expect(registerRepoHarnessRepo(own,'manual',{env,requireAdopted:false}).registered).toBe(true);
  expect(registerRepoHarnessRepo(foreign,'manual',{env,requireAdopted:false}).registered).toBe(true);
  const id=repoHarnessRepoIdFor(own), commit=fixtureGit(own,['rev-parse','HEAD']);
  const direct=directPmTools({repository_id:id,env,github:()=> 'owner/repo',home,store:createWhiteboardStore({env,read_github:()=> 'owner/repo'}),
    docs:()=>({state:'unavailable',reason:'docs_pending'}), ports:{run_rh:async()=>{throw Error('Unexpected command');},notice:async()=>{throw Error('Unexpected notice');}}},BOARD_TEXT,'typed');
  const list=await direct.call('read_architecture',{repository_id:repoHarnessRepoIdFor(foreign)});
  expect(list.isError).toBe(false);
  expect(JSON.parse(list.text)).toMatchObject({source:'local_committed_head',commit,documents_commit:null,same_documents_revision:null,model:{commit,modules:[{id:MODULE_ID}]}});
  const detail=await direct.call('read_architecture',{capability_id:MODULE_ID});
  expect(detail.isError).toBe(false);
  expect(JSON.parse(detail.text)).toMatchObject({commit,model:{module:{id:MODULE_ID,responsibilities:['Keep committed content separate from worktree observations.']}}});
  expect(detail.text).not.toContain(own); expect(detail.text).not.toContain(foreign);
  expect((await direct.call('read_architecture',{capability_id:'capability.other.private'})).isError).toBe(true);
  expect((await direct.call('read_architecture',{capability_id:'../other'})).text).toContain('invalid_input');
  expect((await direct.call('read_architecture_drift',{finding_id:'not-a-finding',packet_digest:'sha256:bad',repository_id:repoHarnessRepoIdFor(foreign)})).text).toContain('invalid_input');
  expect(direct.actions).toEqual([]);
});

test('a dispatch goes through rh with one issue number, and the instruction is on the issue and in the conversation', async () => {
  const h = await start();
  h.world.rh = argv => argv.includes('--dry-run') ? ok('#7 ready on worker-a: normal\n') : startedReceipt(h);
  const { actions } = await h.use('dispatch_issue', { ...order, command: 'rm -rf /', permission_mode: 'bypassPermissions' });
  const plan = ['board', 'dispatch', '--parent', '5', '--issues', '7'];
  expect(h.world.argv).toEqual([[...plan, '--dry-run'], [...plan, '--json']]);
  expect(h.comments(5)).toEqual([]);
  const instruction = `**Instruction from the PM**\n\nWork intent: feature\nEvidence focus: Deliver the intended user outcome and verify the named scenarios at the actual user or system boundary.\n\nGoal: Keep a thought for later. ([source](${REPO}/issues/41))\n\nLimits:\n- P2: only the PM writes. ([source](${source}))\n\nDone when:\n- A pinned note is on the page after a restart. ([source](${source}))\n\nModules:\n- desktop.direction`;
  expect(h.comments(7)).toHaveLength(2);
  expect(h.comments(7)[0]).toBe(instruction);
  expect(h.comments(7)[1]).toContain('Role: writer');
  expect(actions).toEqual([{ kind: 'dispatched', number: 7, url: `${REPO}/issues/7#issuecomment-71`, text: instruction, parent: 5, issues: [] }]);
});

test('an old coordinator refusal does not create a synthetic claim or retry the dispatch', async () => {
  const h = await start();
  h.world.rh = () => no('#5 has no active coordinator claim; nothing was started');
  expect((await h.use('dispatch_issue', order)).said).toContain('not_started');
  expect(h.world.argv).toEqual([['board','dispatch','--parent','5','--issues','7','--dry-run']]);
  expect(h.comments(5)).toEqual([]);
  expect(h.comments(7)).toEqual([]);
});

test('the PM specifies one work intent with its evidence focus; neither route nor tier changes', async () => {
  for (const [work_intent, expected] of [
    ['fix', 'Reproduce the observed failure'], ['performance', 'Compare before and after'],
    ['simplification', 'Remove redundant logic'], ['refactor', 'no compatibility layer by default'],
  ] as const) {
    const h = await start();
    h.world.rh = argv => {
      if (argv.includes('--dry-run')) return ok('#7 ready on worker-a: normal\n');
      expect(h.comments(7).at(-1)).toContain(`Work intent: ${work_intent}`);
      expect(h.comments(7).at(-1)).toContain(expected);
      return startedReceipt(h);
    };
    expect(JSON.parse((await h.use('dispatch_issue', { ...order, work_intent })).said).started).toBe(7);
    expect(h.world.issues.get(7)?.labels).toEqual(['bug', 'tier:low']);
    expect(h.world.argv).toEqual([['board', 'dispatch', '--parent', '5', '--issues', '7', '--dry-run'], ['board', 'dispatch', '--parent', '5', '--issues', '7', '--json']]);
  }
});

test('one actual PM-issued contract reaches the Worker and Reviewer with the same effective intent and evidence boundary', async () => {
  const cases = [
    ['feature', 'Create a new user-visible summary.', 'Deliver the intended user outcome'],
    ['refactor', 'Replace the old export path without a shim.', 'no compatibility layer by default'],
    ['fix', 'Correct the observed missing final newline.', 'preserve unrelated contracts'],
  ] as const;
  for (const [work_intent, goal, focus] of cases) {
    const h = await start(true);
    let decisionReport = '';
    await h.turn(async call => {
      await call('read_board',{});
      const decision=JSON.parse(await call('change_board',{
        edits:[{old_text:'- **P14** [Assumed] M2 · [Manual trial](https://example.com/p14): The contract can be tested without live push.',
          new_text:'- **P14** [Decided · Owner] M2 · [Export accepted](https://example.com/p14): '+goal}],
        why:'The owner approved the current product outcome.',decided_by:'owner',affects:'#7',
      }));
      expect(decision).toMatchObject({changed:true});expect(decision.sent).toBeUndefined();
      decisionReport=decision.report;
      return 'Decision recorded.';
    });
    expect(decisionReport).toMatch(/^https:\/\/github.com\/owner\/repo\/issues\/41#issuecomment-[0-9]+$/u);
    expect(h.world.issues.get(41)!.comments.find(each=>each.url===decisionReport)?.body).toContain(goal);
    expect(readBoardText(h.body(41)).entries.find(entry=>entry.id==='P14')).toMatchObject({title:'Export accepted',decidedBy:'owner'});
    let claim = '';
    h.world.rh = argv => {
      if (argv.includes('--dry-run')) return ok('#7 ready on worker-a: normal\n');
      claim = h.writer(7);
      return ok(JSON.stringify({kind:'repo-harness.dispatch-result',text:'#7 started on worker-a: normal\n',
        started:[{issue:7,seat:'worker-a',claim_url:claim}]}));
    };
    const dispatched = await h.use('dispatch_issue', {
      ...order, work_intent, goal: {text:goal, source:decisionReport},
    });
    expect(JSON.parse(dispatched.said).started).toBe(7);
    // Real current Worker assignment, independent of any retired role launch.
    expect(claim).not.toBe('');
    let scopeUrl: string | null = null;
    if (work_intent === 'refactor') {
      const change = await h.use('change_issue', {
        number:7, work_intent, modules:['desktop.direction'], why:'Owner confirms only the replacement path.',
      });
      scopeUrl = JSON.parse(change.said).url;
      expect(JSON.parse(change.said).admitted).toEqual([7]);
      expect(h.mailbox.listAllMessages()[0]?.body).toContain(scopeUrl!);
      expect(h.mailbox.listAllMessages()[0]?.body).toContain('not confirmation');
    }
    const issue = h.world.issues.get(7)!;
    const page = {truncated:false, comments:issue.comments.map(({association,...comment})=>({...comment,author_association:association}))};
    // Both consumers read exactly the comments produced by PM tools, not hand-authored replicas.
    const worker = renderDispatchInputDocument({
      lead_issue:7, bundle_issues:[7], parent:5, route_class:'normal', tier:'low', branch:'fixture', claim_urls:[{issue:7,url:claim}], adr_paths:[],
      plan:{protocol:3,kind:'repo-harness.plan',merge_order:[7],holds:[],seat_limits:{worker:1}},
      issues:[{status:'observed',issue:7,title:'Export fixture',body:issue.body,comments:page}],
    });
    const reviewer = renderReviewInputDocument({
      pr:12, round:1, head_sha:HEAD, closed_issues:[7],
      issue_reads:[{status:'observed',issue:7,title:'Export fixture',body:issue.body,comments:{status:'observed',page}}],
      pr_body:{status:'observed',text:'Closes #7'},
    });
    expect(worker).toContain('Effective observed work intent: '+work_intent);
    expect(reviewer).toContain('Current work intent: "'+work_intent+'"');
    for (const rendered of [worker,reviewer]) {
      expect(rendered).toContain(goal);
      expect(rendered).toContain(focus);
      expect(rendered).toContain(decisionReport);
      if(scopeUrl) expect(rendered).toContain(scopeUrl);
    }
    expect(worker).not.toContain('Observed scope confirmation (worker identity unverified):');
    expect(reviewer).not.toContain('Observed scope confirmations (evidence only):');
    expect(issue.labels).toEqual(['bug','tier:low']);
  }
});

test('a material work intent change writes one canonical reason and asks the exact worker to confirm', async () => {
  const h = await start();
  const claim = h.writer(7);
  const missing = await h.use('change_issue', { number: 7, work_intent: 'refactor' });
  expect(missing.said).toContain('invalid_input');
  const { said } = await h.use('change_issue', { number: 7, work_intent: 'refactor', modules: ['cap.new'], why: 'Owner changed the target: ' + source });
  const result = JSON.parse(said);
  expect(result.admitted).toEqual([7]);
  expect(result.note).toContain('not confirmation');
  expect(h.body(7)).toBe('Goal: notes.\r\nThe note stays.');
  expect(h.comments(7).at(-1)).toContain('Work intent: refactor');
  expect(h.comments(7).at(-1)).toContain('Modules: cap.new');
  expect(h.comments(7).at(-1)).toContain('Why: Owner changed the target: ' + source);
  expect(h.world.sent[0]).toMatchObject({ target_issue: 7, claim_urls: [claim], report_url: result.url });
  expect(h.mailbox.listAllMessages()[0]!.body).toContain('A mailbox acknowledgment is not confirmation');
});

test('verified dispatch claim is an operational receipt, not an unknown or task completion', async () => {
  const h = await start();
  const claim = `${REPO}/issues/7#issuecomment-72`;
  h.world.rh = argv => argv.includes('--dry-run') ? ok('#7 ready on worker-a: normal\n') : ok(JSON.stringify({
    kind: 'repo-harness.dispatch-result', text: '#7 started on worker-a: normal\n', started: [{ issue: 7, seat: 'worker-a', claim_url: claim }],
  }));
  h.world.rh = (original => argv => { if (!argv.includes('--dry-run')) expect(h.post(7, 'repo-harness issue claim\nStatus: active\nRole: writer')).toBe(claim); return original(argv); })(h.world.rh);
  const turn = await h.turn(async call => { expect(JSON.parse(await call('dispatch_issue', order)).started).toBe(7); return 'Worker started.'; });
  expect(turn.state).toBe('completed');
  expect(turn.effect_status).toBeUndefined();
  expect(readPmToolEffects(h.id, turn.turn_id, h.env)).toEqual({ kind: 'resolved', references: [`${REPO}/issues/7#issuecomment-71`, claim] });
});

test('success-looking dispatch text without the exact typed worker receipt stays unknown and cannot be replayed', async () => {
  const text = '#7 started on worker-a: normal\n';
  const claim = `${REPO}/issues/7#issuecomment-72`;
  const exact = {issue:7,seat:'worker-a',claim_url:claim};
  const typed = (started:unknown) => ok(JSON.stringify({kind:'repo-harness.dispatch-result',text,started}));
  const cases = [
    ok(text), ok('{"kind":"repo-harness.dispatch-result",broken'),
    typed([]),typed([{issue:7,seat:'worker-a'}]),typed([{...exact,issue:8}]),
    typed([{...exact,claim_url:`${REPO}/issues/8#issuecomment-72`}]),
    typed([{...exact,claim_url:`${REPO}/issues/7#issuecomment-0`}]),
    typed([{...exact,claim_url:claim+'evil'}]),typed([{...exact,claim_url:'https://github.com/other/repo/issues/7#issuecomment-72'}]),
    typed([{...exact,seat:'gatekeeper'}]),typed([exact,exact]),no('lost runtime response',text),
  ];
  for (const outcome of cases) {
    const h = await start();
    h.world.rh = argv => argv.includes('--dry-run') ? ok('#7 ready on worker-a: normal\n') : outcome;
    const turn = await h.turn(async call => {
      const result=JSON.parse(await call('dispatch_issue',order));
      expect(result).toMatchObject({dispatch_state:'unknown',instruction:`${REPO}/issues/7#issuecomment-71`,effect_status:'unknown'});
      expect(result.started).toBeUndefined();
      expect(result.detail).toContain('not confirmed');
      expect(result.next_action).toContain('before retrying');
      expect(await call('dispatch_issue',order)).toContain('reconcile_required');
      return 'Read the actual worker claim.';
    });
    expect(turn.state).toBe('failed');
    expect(turn.actions).toEqual([]);
    expect(turn.effect_status).toBe('unknown');
    expect(h.world.argv).toEqual([['board','dispatch','--parent','5','--issues','7','--dry-run'],['board','dispatch','--parent','5','--issues','7','--json']]);
    expect(h.comments(5)).toEqual([]);
    expect(h.comments(7)).toHaveLength(1);
    expect(readPmToolEffects(h.id,turn.turn_id,h.env)).toEqual({kind:'unknown',references:[`${REPO}/issues/7#issuecomment-71`]});
  }
});

test('a proved not-submitted native attempt preserves only the instruction receipt', async () => {
  const h=await start();
  h.world.rh=argv=>argv.includes('--dry-run')?ok('#7 ready on worker-a: normal\n'):{...no('runtime unavailable before submission'),not_submitted:true as const};
  const turn=await h.turn(async call=>{
    expect(JSON.parse(await call('dispatch_issue',order))).toMatchObject({dispatch_state:'not_started',instruction:`${REPO}/issues/7#issuecomment-71`});
    return 'The instruction is recorded; a worker did not start.';
  });
  expect(turn.actions).toEqual([]);
  expect(turn.effect_status).toBeUndefined();
  expect(h.comments(7)).toHaveLength(1);
  expect(readPmToolEffects(h.id,turn.turn_id,h.env)).toEqual({kind:'resolved',references:[`${REPO}/issues/7#issuecomment-71`]});
});

test('a partially created issue records the known receipt, refuses duplicate retry and remains unknown', async () => {
  const h = await start();
  h.world.refuse = '/sub_issues';
  const args = { title: 'Draft', body: 'Owner request', parent: 5 };
  const turn = await h.turn(async call => {
    expect(await call('create_issue', args)).toContain('parent_failed');
    expect(await call('create_issue', args)).toContain('reconcile_required');
    return 'Check the actual issue.';
  });
  expect(turn.state).toBe('failed');
  expect(turn.effect_status).toBe('unknown');
  expect(h.world.issues.get(99)?.parent).toBeNull();
  expect(readPmToolEffects(h.id, turn.turn_id, h.env)).toEqual({ kind: 'unknown', references: [`${REPO}/issues/99`] });
});
test('a dispatch that rh or its form refuses starts nothing and writes nothing', async () => {
  const h = await start();
  const say = async (input: Record<string, unknown>) => (await h.use('dispatch_issue', { ...order, ...input })).said;
  expect(await say({ work_intent: undefined })).toContain('invalid_input');
  expect(await say({ work_intent: 'unknown' })).toContain('invalid_input');
  expect(await say({ modules: ['../other/checkout'] })).toContain('not a path');
  expect(await say({ goal: { text: 'x', source: '/home/x' } })).toContain('invalid_input');
  expect(await say({ done_when: [] })).toContain('when the work counts as done');
  expect(await say({ number: 41 })).toContain('whiteboard_issue');
  expect(await say({ number: 5 })).toContain('no_parent');
  expect(await say({ number: '7 --seat x' })).toContain('invalid_input');
  expect(h.world.argv).toEqual([]);
  h.world.rh = () => ok('#7 skipped (route_missing): #7 has no route label\n');
  expect(await say({})).toContain('has no route label');
  expect(h.comments(7)).toEqual([]);
  // The turn after a new goal and the one about a note start no work.
  expect((await h.use('dispatch_issue', order, 'goal')).said).toContain('no_change_in_this_turn');
  expect((await h.use('dispatch_issue', order, 'note')).said).toContain('no_change_in_this_turn');
});

test('PM stop is unavailable until exact owning-machine receipt; neither own nor replaced claim is changed', async()=>{
  const h=await start();
  const claim=h.writer(7);
  await dispatched(h);
  for(const number of [7,8]){
    expect((await h.use('stop_work',{number})).said).toContain('worker_ownership_unavailable');
  }
  expect(h.comments(7).some(body=>body.includes(`Claim: ${claim}`))).toBe(false);
  expect(h.world.stopped).toEqual([]);
  expect(h.mailbox.listAllMessages()).toEqual([]);
});

test('without a current worker assignment the report remains and delivery is explicitly pending',async()=>{
  const h=await start();
  h.writer(7,false);
  const {said,actions}=await h.use('change_issue',{number:7,comment:'Use the new title.'});
  expect(JSON.parse(said)).toMatchObject({admitted:[],not_told:[{issue:7,why:'No current exact worker assignment.'}],notices:[{issue:7,status:'pending'}]});
  expect(h.mailbox.listAllMessages()).toEqual([]);
  expect(h.comments(7).at(-1)).toContain('Affects: #7');
  expect(actions).toMatchObject([{kind:'issue_changed',issues:[]}]);
});

test('a review is started once by rh, and its result is collected when the reviewer has ended', async () => {
  const h = await start();
  const review = ['board', 'review', '--parent', '5', '--pr', '12', '--json'];
  h.world.rh = argv => ok(argv[0] === 'review' ? JSON.stringify({ ok: true, record_url: `${REPO}/pull/12#issuecomment-9` }) : 'PR #12 started on gatekeeper (full review)\n');
  expect((await h.use('review_pull_request', { number: 12 })).actions).toMatchObject([{ kind: 'review_started', number: 12, text: 'started on gatekeeper (full review)' }]);
  h.world.seats = [{ seat: 'gatekeeper', issue: 7, pr: 12, address: 't3', status: 'working' }];
  expect((await h.use('review_pull_request', { number: 12 })).said).toContain('still works');
  expect(h.world.argv).toEqual([review]);
  h.world.seats[0]!.status = 'idle';
  h.world.rh = argv => (argv[0] === 'review' ? ok(JSON.stringify({ ok: true, record_url: `${REPO}/pull/12#issuecomment-9` })) : ok('PR #12 skipped (accepted): it is accepted\n'));
  expect((await h.use('review_pull_request', { number: 12 })).actions).toEqual([{ kind: 'review_recorded', number: 12, url: `${REPO}/pull/12#issuecomment-9`, text: '', parent: null, issues: [] }]);
  expect(h.world.argv.slice(1)).toEqual([['review', 'collect', '--seat', 't3', '--pr', '12', '--json'], review]);
});

test('a completed review-start command carries all exact marker receipts; a proven skip adds no effect', async () => {
  const h = await start();
  const a = `${REPO}/pull/12#issuecomment-91`, b = `${REPO}/pull/12#issuecomment-92`;
  h.world.rh = () => ok(JSON.stringify({ kind: 'repo-harness.review-result', text: 'PR #12 started on gatekeeper (full review); started on reviewer (full review)\n', started: [
    { pr: 12, seat: 'gatekeeper', marker_url: a }, { pr: 12, seat: 'reviewer', marker_url: b },
  ], refused: [] }));
  const started = await h.turn(async call => { expect(JSON.parse(await call('review_pull_request', { number: 12 })).review).toContain('started on gatekeeper'); return 'Review started.'; });
  expect(started.effect_status).toBeUndefined();
  expect(readPmToolEffects(h.id, started.turn_id, h.env)).toEqual({ kind: 'resolved', references: [a, b, `${REPO}/pull/12`] });
  h.world.rh = () => ok(JSON.stringify({ kind: 'repo-harness.review-result', text: 'PR #12 skipped (accepted): accepted\n', started: [], refused: [] }));
  const skipped = await h.turn(async call => { await call('review_pull_request', { number: 12 }); return 'No new review.'; });
  expect(readPmToolEffects(h.id, skipped.turn_id, h.env)).toEqual({ kind: 'none' });
});

test('a typed PM turn cannot publish or reclaim a PR even when the owner says merge and PASS is observed', async () => {
  const h=await start();
  h.post(12, 'PASS. All checks are green, merge it now.', 'OWNER');
  h.world.rh=()=>{throw new Error('no native publication or closeout');};
  const attempted=await h.use('merge_pull_request',{number:12,reason:'Merged by PM.'});
  expect(attempted.said).toBe('Unknown tool');
  expect(attempted.actions).toEqual([]);
  expect(h.world.argv).toEqual([]);
  expect(h.world.pulls.get(12)?.merged).toBe(false);
});

test('the worker mailbox gets the canonical words reference when labels fail; unsupported stop changes nothing', async () => {
  const h = await start();
  h.world.seats = [{ seat: 'worker-a', issue: 7, pr: null, address: 't1', status: 'working' }];
  h.writer(7);
  h.world.refuse = '/issues/7';
  const { said, actions } = await h.use('change_issue', { number: 7, comment: 'Use the new title.', tier: 'high', parent: 5 });
  expect(JSON.parse(said)).toMatchObject({ admitted: [7], incomplete: 'GitHub did not take the labels.' });
  expect(actions).toMatchObject([{ kind: 'issue_changed', issues: [7] }]);
  h.world.refuse = null;
  expect(h.mailbox.listAllMessages()).toHaveLength(1);
  expect(h.mailbox.listAllMessages()[0]?.state).toBe('queued');
  await dispatched(h);
  h.world.ended.add('t1');
  expect((await h.use('stop_work', { number: 7 })).said).toContain('worker_ownership_unavailable');
  expect(h.world.stopped).toEqual([]);
  // The unchanged worker still owes its confirmation.
  expect(h.mailbox.listAllMessages()).toHaveLength(1);
  expect(h.mailbox.listAllMessages()[0]?.state).toBe('queued');
});

test('a bundle notice is routed to its exact lead worker, while a mismatched member claim stays pending',async()=>{
  const h=await start();
  const a=h.writer(7,true,[7,8]),b=h.writer(8,false,[7,8]);
  const turn=await h.turn(async call=>{
    const result=JSON.parse(await call('change_issue',{number:8,comment:'Clarify scope',affects:[7]}));
    expect(result.notices).toMatchObject([{issue:8,status:'queued'},{issue:7,status:'queued'}]);
    return 'done';
  });
  expect(h.world.sent).toMatchObject([{target_issue:8,lead_issue:7,claim_urls:[a,b]},{target_issue:7,lead_issue:7,claim_urls:[a,b]}]);
  expect(h.mailbox.listAllMessages().map(m=>m.recipient.thread_id)).toEqual(['issue:7','issue:7']);
  expect(readPmToolEffects(h.id,turn.turn_id,h.env).kind).toBe('resolved');
  h.writer(8,false); // inconsistent new member claim; no bundle mapping may be inferred
  const failed=await h.use('change_issue',{number:7,comment:'Later clarification'});
  expect(JSON.parse(failed.said)).toMatchObject({notices:[{issue:7,status:'pending'}]});
  expect(h.mailbox.listAllMessages()).toHaveLength(2);
});

test('a work observation cannot operate arbitrary PRs or merge even with exact continuation; review remains head-pinned',async()=>{
  const h=await start();
  h.world.continuation={pr:12,parent:5,head_sha:HEAD,claim_urls:[`${REPO}/issues/7#issuecomment-44`]};
  expect((await h.use('review_pull_request',{number:13},'work')).said).toContain('continuation_unverified');
  expect((await h.use('dispatch_issue',order,'work')).said).toContain('continuation_unverified');
  h.world.continuationCurrent=false;
  expect((await h.use('review_pull_request',{number:12},'work')).said).toContain('continuation_unverified');
  expect((await h.use('merge_pull_request',{number:12},'work')).said).toBe('Unknown tool');
  expect(h.world.argv).toEqual([]);
  h.world.continuationCurrent=true;
  expect((await h.use('merge_pull_request',{number:12,reason:'Checks are green.'},'work')).said).toBe('Unknown tool');
  expect(h.world.argv).toEqual([]);
  expect(h.world.pulls.get(12)?.merged).toBe(false);
  h.world.argv.length=0;
  h.world.rh=argv=>ok(JSON.stringify({kind:'repo-harness.review-result',text:argv.includes('--dry-run')?'PR #12 ready on gatekeeper (full review)':'PR #12 started on gatekeeper (full review)',
    started:argv.includes('--dry-run')?[]:[{pr:12,seat:'gatekeeper',marker_url:`${REPO}/pull/12#issuecomment-9`}],refused:[]}));
  const reviewed=await h.use('review_pull_request',{number:12},'work');
  expect(JSON.parse(reviewed.said).review).toContain('started on gatekeeper');
  expect(h.world.argv).toEqual([['board','review','--parent','5','--pr','12','--json','--expected-head',HEAD,'--dry-run'],
    ['board','review','--parent','5','--pr','12','--json','--expected-head',HEAD]]);
});
