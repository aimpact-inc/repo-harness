import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { sendPmMessage, answerOwnerLogicalQuestion } from '../../src/effects/board/mailbox-service';
import { createPmSupervisorClient, type PmSupervisorClient } from '../../src/effects/operator/pm-supervisor-client';
import { questionFingerprint, questionCard } from '../../src/core/board/attention-inbox/ask-question';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QuestionBoundaryV1 } from '../../src/core/board/attention-inbox/ask-question';
import { decodeOperatorQuestionAnswer, decodeOperatorQuestions, questionAnswersRoutePath, questionsRoutePath } from '../../src/core/operator/questions';
import {
  answerAskQuestionInPane,
  openAskQuestion,
  readAskQuestionStore,
  recoverAskQuestions,
  type AskQuestionMailboxPortV1,
} from '../../src/effects/board/attention-inbox/ask-question';
import { mailboxClientRequest } from '../../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { startOperatorServer, type OperatorServerHandle } from '../../src/effects/operator/server';
import { OPERATOR_WRITE_TOKEN_HEADER } from '../../src/effects/operator/write-channel';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { takeSeatMailboxKey } from '../../src/effects/seat-mailbox-key';
import { git, registeredReposFixture, writeRegistry } from '../helpers/registered-repos';
import { tmpWorkspace, writeShellExecutableFixture } from '../helpers/repo-fixture';
import { seedHistoricalAssignment } from '../helpers/mailbox-service-fixture';

const GITHUB_ID = '42';
const ORIGIN = 'https://github.com/example/repo.git';
const OTHER_ORIGIN = 'https://github.com/example/other.git';
const PENDING = () => ({ state: 'pending' }) as const;
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** The mailbox transport of the seat that asked; it is the sender of the request. */
function seatMailbox(repositoryId: string): AskQuestionMailboxPortV1 & { readonly voids: string[] } {
  const voids: string[] = [];
  return {
    voids,
    send: () => ({ status: 'ok', message_state: 'queued' }),
    voidRequest: ({ message_id }) => { voids.push(message_id); return { status: 'ok', message_state: 'superseded' }; },
    inspect: () => ({ status: 'observed', state: 'queued' }),
    callerThread: () => ({ status: 'ok', repository_id: repositoryId, thread_id: 'issue:9' }),
  };
}

async function harness(origin = ORIGIN, makeQueue?:(env:NodeJS.ProcessEnv)=>PmSupervisorClient) {
  const root = tmpWorkspace('operator-questions');
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const fixture = registeredReposFixture(root);
  const repoPath = join(root, 'repo');
  mkdirSync(repoPath);
  git(fixture, repoPath, 'init', '-q', '-b', 'main');
  git(fixture, repoPath, 'remote', 'add', 'origin', origin);
  writeRegistry(fixture, [repoPath]);
  writeShellExecutableFixture(root, join(root, 'gh'), `#!/bin/sh
echo lookup >> gh.log
case "$(git remote get-url origin)" in
  '${ORIGIN}') cat repo.json ;;
  '${OTHER_ORIGIN}') printf '{"id":43}' ;;
  *) exit 1 ;;
esac
`);
  const setGithubId = (id: number) => writeFileSync(join(repoPath, 'repo.json'), JSON.stringify({ id }));
  setGithubId(Number(GITHUB_ID));
  const env = { ...fixture.env, REPO_HARNESS_GH_BIN: join(root, 'gh') };
    activateFreshAuditFixture(env);
  const server = await startOperatorServer({ port: 0, env, pm_queue:makeQueue?.(env), board_cache: { seats: PENDING, board: PENDING, parents: PENDING } });
  cleanup.push(() => server.close());
  const id = repoHarnessRepoIdFor(repoPath);
  const ask = (questionId: string, boundary: QuestionBoundaryV1 = 'ordinary', repositoryId = GITHUB_ID) => {
    const mailbox = seatMailbox(repositoryId);
    openAskQuestion({
      question_id: questionId, question: 'Which path?', boundary, repository_id: repositoryId, issue: 9, env, mailbox,
      choices: [{ id: 'left', label: 'Left path' }, { id: 'right', label: 'Right path' }],
    });
    return mailbox;
  };
  const stored = (questionId: string) => readAskQuestionStore(env).store.questions.find(question => question.question_id === questionId)!;
  const setOrigin = (url: string) => git(fixture, repoPath, 'remote', 'set-url', 'origin', url);
  const listed = async () => {
    const response = await fetch(`${server.url}${questionsRoutePath(id)}`);
    return decodeOperatorQuestions(await response.json()).questions.map(card => card.question_id);
  };
  const lookups = () => readFileSync(join(repoPath, 'gh.log'), 'utf8').trim().split('\n').length;
  return { env, repoPath, server, id, ask, stored, setOrigin, setGithubId, listed, lookups };
}

async function workerInbox(env: NodeJS.ProcessEnv, repoPath: string) {
  mkdirSync(join(repoPath, '.ai/harness'), { recursive: true });
  writeFileSync(join(repoPath, '.ai/harness/policy.json'), '{}');
  const src = join(import.meta.dir, '../../src');
  const daemon = Bun.spawn([process.execPath, join(src, 'effects/board/mailbox-daemon.ts')], { env, stdout: 'pipe' });
  cleanup.push(async () => { daemon.kill(); await daemon.exited; });
  if ((await daemon.stdout.getReader().read()).done) throw new Error('mailbox daemon exited before startup');
  const supervisor = readFileSync(mailboxServicePaths(env).supervisorKeyPath, 'utf8').trim();
  const register = (thread_id: string, repository_id = GITHUB_ID, role = 'worker') => {
    const response = mailboxClientRequest(env, supervisor, {
      op: 'register_assignment', repository_id, thread_id, role, session_id: randomUUID(),
    });
    if (!response.ok) throw new Error(response.error);
    return (response.result as { key: string }).key;
  };
  const run = (key: string, args: string[], host = 'codex', prompt = 'continue') => {
    const result = spawnSync(process.execPath, args, {
      cwd: repoPath, encoding: 'utf8', input: JSON.stringify({ session_id: randomUUID(), prompt }),
      env: { ...env, HOOK_HOST: host, [SEAT_ENV]: 'worker-opus-high', [SEAT_REPOSITORY_ENV]: GITHUB_ID, [SEAT_MAILBOX_KEY_ENV]: key },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const inbox = (key: string, host: 'codex' | 'pi' = 'codex', prompt?: string): string | null => {
    const stdout = run(key, [join(src, 'cli/hook-entry.ts'), 'UserPromptSubmit', '--route', 'inbox'], host, prompt);
    if (!stdout) return null;
    const output = JSON.parse(stdout);
    return host === 'pi' ? output.additional_context : output.hookSpecificOutput.additionalContext;
  };
  // This fixture covers historical native mail only; new rh ask has no legacy route.
  const ask = (key: string) => JSON.parse(run(key,['-e',`import {takeSeatMailboxKey} from ${JSON.stringify(join(src,'effects/seat-mailbox-key.ts'))};
    import {openAskQuestion,mailboxClientAskQuestionPort} from ${JSON.stringify(join(src,'effects/board/attention-inbox/ask-question.ts'))};
    takeSeatMailboxKey(process.env);const question=openAskQuestion({repository_id:'42',question:'Which path?',boundary:'ordinary',
      choices:[{id:'left',label:'Left path'},{id:'right',label:'Right path'}],mailbox:mailboxClientAskQuestionPort()});console.log(JSON.stringify({question}));`])).question.question_id as string;
  return { register, inbox, ask };
}

async function post(server: OperatorServerHandle, repositoryId: string, fields: object, token = server.write_token) {
  const response = await fetch(`${server.url}${questionAnswersRoutePath(repositoryId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [OPERATOR_WRITE_TOKEN_HEADER]: token },
    body: JSON.stringify({ request_id: randomUUID(), ...fields }),
  });
  return { status: response.status, body: await response.json() as { readonly error?: { readonly code: string; readonly next_action?: string } } };
}

describe('operator question cards', () => {
  test('logical restricted owner decision requires native token and displayed fingerprint; returns actual queued receipt', async()=>{
    const mailboxStore=new MailboxStore(':memory:');cleanup.push(()=>mailboxStore.close());
    const scope={repository_id:'42',pm_id:'pm',repo_key:'fixture',config_revision:'sha256:'+'a'.repeat(64)};
    expect(mailboxStore.activatePmInbox(scope)).toBe(true);
    const worker=mailboxStore.registerAssignment({repository_id:'42',thread_id:'issue:9',role:'worker',assignment_id:randomUUID(),session_id:randomUUID(),
      host:null,native_session_id:null,hc_address:null,created_at:new Date().toISOString()},randomUUID());
    let submits=0;
    const f=await harness(ORIGIN,env=>createPmSupervisorClient({env,cliArgv:[],async request(request){
      submits++;
      expect(request.op).toBe('pm_question_answer');
      const decision=request.decision as {text:string};
      const result=answerOwnerLogicalQuestion(mailboxStore,env,'42',String(request.question_id),String(request.expected_sha256),decision);
      return result?{ok:true,result}:{ok:false,error:'pm_question_refused'};
    }}));
    const question=openAskQuestion({env:f.env,repository_id:'42',question_id:'q-owner',question:'May this release proceed?',boundary:'release',delivery:'pm_inbox',
      mailbox:{...seatMailbox('42'),callerThread:()=>({status:'ok',repository_id:'42',thread_id:'issue:9',role:'worker'}),
        send({question,message_id,body}){const msg=sendPmMessage(mailboxStore,{kind:'seat',seat:{...worker,session_id:worker.session_id!}},
          {repository_id:question.repository_id,message_id,purpose:'report',question_id:question.question_id,body},f.env);return {status:'ok',message_state:msg.state};}}});
    const fields={question_id:question.question_id,expected_sha256:questionFingerprint(questionCard(question)),decision:{text:'Do not release'}};
    expect((await post(f.server,f.id,fields,'wrong')).status).toBe(403);
    const browser=await fetch(f.server.url+questionAnswersRoutePath(f.id),{method:'POST',headers:{'Content-Type':'application/json',
      [OPERATOR_WRITE_TOKEN_HEADER]:f.server.write_token,Origin:f.server.url},body:JSON.stringify({request_id:randomUUID(),...fields})});
    expect(browser.status).toBe(403);
    expect((await post(f.server,f.id,{...fields,expected_sha256:'0'.repeat(64)})).status).toBe(409);
    expect(submits).toBe(0);
    const answered=await post(f.server,f.id,fields);
    expect(answered.status).toBe(200);
    expect(decodeOperatorQuestionAnswer(answered.body)).toMatchObject({outcome:'answered',delivery:'queued',card:{status:'answered',boundary:'release'}});
    expect(f.stored(question.question_id).answer).toMatchObject({source:'owner',value:'Do not release'});
    expect(mailboxStore.listAllMessages()).toHaveLength(1);
  });
  test('repointing a registered checkout rejects the old card before the next poll', async () => {
    const { server, id, ask, stored, setOrigin, listed } = await harness();
    ask('q-old');
    ask('q-new', 'ordinary', '43');
    expect(await listed()).toEqual(['q-old']);

    setOrigin(OTHER_ORIGIN);
    const stale = await post(server, id, { question_id: 'q-old', choice_id: 'left' });
    expect([stale.status, stale.body.error?.code]).toEqual([404, 'ask_question_not_found']);
    expect(stored('q-old')).toMatchObject({ state: 'open', answer: null });
    expect(await listed()).toEqual(['q-new']);
    expect((await post(server, id, { question_id: 'q-new', choice_id: 'right' })).status).toBe(200);
  });

  test('polls follow a new or changed GitHub remote and reuse the id for unchanged remotes', async () => {
    const { ask, setOrigin, listed, lookups } = await harness('https://example.invalid/repo.git');
    ask('q-first');
    ask('q-second', 'ordinary', '43');
    expect(await listed()).toEqual([]);
    setOrigin(ORIGIN);
    expect(await listed()).toEqual(['q-first']);
    expect(await listed()).toEqual(['q-first']);
    expect(lookups()).toBe(1);
    setOrigin(OTHER_ORIGIN);
    expect(await listed()).toEqual(['q-second']);
  });

  test('submission checks the current numeric id even if the remote URL is unchanged', async () => {
    const { server, id, ask, stored, listed, setGithubId } = await harness();
    ask('q-old');
    ask('q-current', 'ordinary', '43');
    expect(await listed()).toEqual(['q-old']);
    setGithubId(43);
    const stale = await post(server, id, { question_id: 'q-old', choice_id: 'left' });
    expect([stale.status, stale.body.error?.code]).toEqual([404, 'ask_question_not_found']);
    expect(stored('q-old')).toMatchObject({ state: 'open', answer: null });
    expect(await listed()).toEqual(['q-current']);

    setGithubId(0);
    const unavailable = await post(server, id, { question_id: 'q-current', choice_id: 'left' });
    expect([unavailable.status, unavailable.body.error?.code]).toEqual([503, 'github_unavailable']);
    expect(stored('q-current')).toMatchObject({ state: 'open', answer: null });
    setGithubId(43);
    expect(await listed()).toEqual(['q-current']);
  });

  test('polling refreshes the id when GitHub reuses a repository name', async () => {
    const { ask, listed, setGithubId } = await harness();
    ask('q-old');
    ask('q-current', 'ordinary', '43');
    expect(await listed()).toEqual(['q-old']);
    setGithubId(43);
    const later = Date.now() + 5 * 60_000;
    const clock = spyOn(Date, 'now').mockReturnValue(later);
    try { expect(await listed()).toEqual(['q-current']); }
    finally { clock.mockRestore(); }
  });

  test('a card choice is the first answer, and the seat that asked closes the mailbox request', async () => {
    const { env, repoPath, server, id, ask, stored } = await harness();
    const mailbox = ask('q-card');
    ask('q-elsewhere', 'ordinary', '43');
    const list = await fetch(`${server.url}${questionsRoutePath(id)}`);
    expect(decodeOperatorQuestions(await list.json()).questions.map(card => [card.question_id, card.repository_id, card.answerable_by_card]))
      .toEqual([['q-card', GITHUB_ID, true]]);

    expect((await post(server, id, { question_id: 'q-card', choice_id: 'left' }, 'wrong')).status).toBe(403);
    expect(stored('q-card').state).toBe('open');

    // A server that a seat started holds the key of that seat. The card answer must not use it.
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: 'key-of-another-seat' });
    cleanup.push(() => takeSeatMailboxKey({}));
    const first = await post(server, id, { question_id: 'q-card', choice_id: 'left' });
    expect(first.status).toBe(200);
    expect(decodeOperatorQuestionAnswer(first.body)).toMatchObject({ outcome: 'answered', card: { selected_choice_id: 'left' } });
    const second = await post(server, id, { question_id: 'q-card', choice_id: 'right' });
    expect(decodeOperatorQuestionAnswer(second.body)).toMatchObject({ outcome: 'already_answered', card: { selected_choice_id: 'left' } });

    const answered = stored('q-card');
    expect(answered).toMatchObject({ repository_id: GITHUB_ID, thread_id: 'issue:9', void_refusal: null, answer: { source: 'card', value: 'left' } });
    expect(answered.layers.actions.find(action => action.kind === 'void_request')?.state).toBe('pending');
    expect(mailbox.voids).toEqual([]);

    recoverAskQuestions({ env, mailbox, question_ids: ['q-card'] });
    expect(mailbox.voids).toEqual(['ask:q-card']);
    expect(stored('q-card').layers.actions.every(action => action.state === 'completed')).toBe(true);

    const worker = await workerInbox(env, repoPath);
    expect(worker.inbox(worker.register('issue:10'))).toBeNull();
    expect(worker.inbox(worker.register('issue:9', '43'))).toBeNull();
    expect(worker.inbox(worker.register('issue:9', GITHUB_ID, 'gatekeeper'))).toBeNull();
    const key = worker.register('issue:9');
    const decision = worker.inbox(key);
    expect(decision).toContain('q-card');
    expect(decision).toContain('left');
    expect(decision).not.toContain('right');
    expect(worker.inbox(worker.register('issue:9'), 'pi')).toBeNull();
  });

  test('the asking worker receives the choice alongside open questions while closing the request', async () => {
    const { env, repoPath, server, id, stored } = await harness();
    const worker = await workerInbox(env, repoPath);
    seedHistoricalAssignment(mailboxServicePaths(env).databasePath,{repository_id:GITHUB_ID,thread_id:'orchestrator',role:'orchestrator'});
    const key = worker.register('issue:9');
    const question_id = worker.ask(key);
    const open = worker.ask(key);
    expect((await post(server, id, { question_id, choice_id: 'left' })).status).toBe(200);
    const decision = worker.inbox(key, 'pi', `${question_id} right`);
    expect(decision).toContain(question_id);
    expect(decision).toContain('left');
    expect(decision).not.toContain('right');
    expect(decision).toContain(open);
    expect(stored(open).state).toBe('open');
    // A prompt gives each mailbox call 300 ms. A busy host can leave the close unconfirmed, and a later prompt completes it.
    for (let prompt = 0; prompt === 0 || (prompt < 5 && stored(question_id).layers.message.state === 'queued'); prompt += 1) {
      const next = worker.inbox(key);
      expect(next).toContain(open);
      expect(next).not.toContain(question_id);
      expect(next).not.toContain('left');
    }
    expect(stored(question_id).layers.message.state).toBe('superseded');

    expect((await post(server, id, { question_id: open, choice_id: 'right' })).status).toBe(200);
    const relaunched = worker.register('issue:9');
    const later = worker.inbox(relaunched);
    expect(later).toContain(open);
    expect(later).toContain('right');
    expect(later).not.toContain(question_id);
    expect(worker.inbox(relaunched)).toBeNull();
  });

  test('a pane answer stays first, and its text does not leave the question store', async () => {
    const { env, server, id, ask } = await harness();
    const mailbox = ask('q-pane');
    answerAskQuestionInPane({ question_id: 'q-pane', answer: 'private words', seat_role: 'worker', thread_id: 'issue:9', env, mailbox });
    const late = await post(server, id, { question_id: 'q-pane', choice_id: 'left' });
    expect(decodeOperatorQuestionAnswer(late.body)).toMatchObject({ outcome: 'already_answered', card: { selected_choice_id: null } });
    expect(JSON.stringify(late.body)).not.toContain('private words');
  });

  test('a restricted boundary, an unknown choice and a question of another repository change nothing', async () => {
    const { server, id, ask, stored } = await harness();
    const restricted = ['i1', 'i2', 'wider_scope', 'release', 'deployment'] as const;
    for (const boundary of restricted) ask(`q-${boundary}`, boundary);
    ask('q-ordinary');
    ask('q-elsewhere', 'ordinary', '43');
    for (const boundary of restricted) {
      const refused = await post(server, id, { question_id: `q-${boundary}`, choice_id: 'left' });
      expect([refused.status, refused.body.error?.code]).toEqual([409, 'ask_card_out_of_scope']);
      expect(refused.body.error?.next_action).toContain('project PM');
    }
    const unknown = await post(server, id, { question_id: 'q-ordinary', choice_id: 'other' });
    expect([unknown.status, unknown.body.error?.code]).toEqual([422, 'ask_card_choice_invalid']);
    const elsewhere = await post(server, id, { question_id: 'q-elsewhere', choice_id: 'left' });
    expect([elsewhere.status, elsewhere.body.error?.code]).toEqual([404, 'ask_question_not_found']);
    for (const questionId of [...restricted.map(boundary => `q-${boundary}`), 'q-ordinary', 'q-elsewhere']) {
      expect(stored(questionId)).toMatchObject({ state: 'open', answer: null });
    }
  });
});
