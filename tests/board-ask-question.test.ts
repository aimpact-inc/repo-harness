import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AskQuestionError,
  QUESTION_BOUNDARIES,
  answerQuestionFromCard,
  answerQuestionInPane,
  createAskQuestion,
  planAskQuestionRecovery,
  questionCard,
  type AskQuestionRecoveryObservationV1,
  type AskQuestionV1,
  type QuestionBoundaryV1,
  type QuestionChoiceV1,
} from '../src/core/board/attention-inbox/ask-question';
import { ORCHESTRATOR_THREAD_ID, type MailboxMessageState } from '../src/core/board/mailbox';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';
import { buildAskCommand } from '../src/cli/commands/board/ask';
import { runMailboxInbox } from '../src/cli/hook/mailbox-inbox';
import { buildProgram } from '../src/cli/index';
import { seedHistoricalAssignment } from './helpers/mailbox-service-fixture';
import {
  answerAskQuestionFromCard,
  answerAskQuestionInPane,
  askQuestionStorePath,
  mailboxClientAskQuestionPort,
  openAskQuestion,
  readAskQuestionStore,
  recoverAskQuestions,
  type AskQuestionMailboxPortV1,
  type AskQuestionWakePortV1,
} from '../src/effects/board/attention-inbox/ask-question';

const cleanupPaths: string[] = [];
const activeDaemons: MailboxDaemon[] = [];

afterEach(async () => {
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.stop();
    rmSync(daemon.home, { recursive: true, force: true });
  }
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const MAILBOX_DAEMON_SCRIPT = join(resolve(import.meta.dir, '..'), 'src/effects/board/mailbox-daemon.ts');

class MailboxDaemon {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  output = '';

  constructor(home: string) {
    this.home = home;
    this.env = { ...process.env, HOME: home, USERPROFILE: home };
    delete this.env.REPO_HARNESS_HOME;
  }

  async start(mailDebounceMs = 50): Promise<void> {
    const child = spawn(process.execPath, [MAILBOX_DAEMON_SCRIPT, '--wake-options', JSON.stringify({ mailDebounceMs })],
      { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { this.output += chunk; });
    child.stderr?.on('data', (chunk: string) => { this.output += chunk; });
    const paths = mailboxServicePaths(this.env);
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`mailbox daemon exited with ${child.exitCode}: ${this.output}`);
      if (existsSync(paths.socketPath) && existsSync(paths.supervisorKeyPath)
        && (statSync(paths.socketPath).mode & 0o777) === 0o600) {
        try {
          const socket = createConnection(paths.socketPath);
          await once(socket, 'connect');
          socket.destroy();
          return;
        } catch {
          // The daemon is still starting.
        }
      }
      if (Date.now() > deadline) throw new Error(`mailbox daemon not ready: ${this.output}`);
      await Bun.sleep(20);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.once('close', () => {
        clearTimeout(timer);
        done();
      });
      child.kill('SIGTERM');
    });
  }
}

function makeDaemon(): MailboxDaemon {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-ask-mailbox-')));
  const daemon = new MailboxDaemon(home);
  activeDaemons.push(daemon);
  return daemon;
}

async function waitForQuestions(env: NodeJS.ProcessEnv, ready: (questions: readonly AskQuestionV1[]) => boolean) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { questions } = readAskQuestionStore(env).store;
    if (ready(questions)) return questions;
    if (Date.now() > deadline) throw new Error('timed out waiting for Supervisor question recovery');
    await Bun.sleep(20);
  }
}

interface WireResponse {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

async function rpc(socketPath: string, key: string, request: Readonly<Record<string, unknown>>): Promise<WireResponse> {
  const socket = createConnection(socketPath);
  await once(socket, 'connect');
  const reader = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  const read = async (): Promise<WireResponse> => {
    const next = await lines.next();
    if (next.done) throw new Error('mailbox socket closed');
    return JSON.parse(next.value) as WireResponse;
  };
  try {
    socket.write(`${JSON.stringify({ op: 'authenticate', key })}\n`);
    const auth = await read();
    expect(auth.ok).toBe(true);
    socket.write(`${JSON.stringify({ id: 1, ...request })}\n`);
    return await read();
  } finally {
    reader.close();
    socket.destroy();
  }
}

async function rpcOk(socketPath: string, key: string, request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const response = await rpc(socketPath, key, request);
  expect(response.ok).toBe(true);
  return response.result as Record<string, unknown>;
}

function tempEnv(): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), 'rh-ask-question-'));
  cleanupPaths.push(root);
  return {
    ...process.env,
    HOME: root,
    REPO_HARNESS_HOME: join(root, '.repo-harness'),
    REPO_HARNESS_SEAT_REPOSITORY: '42',
  };
}

const CHOICES: readonly QuestionChoiceV1[] = [
  { id: 'yes', label: 'Yes' },
  { id: 'no', label: 'No' },
];

function baseQuestion(boundary: QuestionBoundaryV1 = 'ordinary'): AskQuestionV1 {
  return createAskQuestion({
    question_id: 'q-base',
    repository_id: '42',
    thread_id: 'issue:9',
    issue: 9,
    question: 'Ship this?',
    boundary,
    choices: CHOICES,
    created_at: '2026-12-19T00:00:00.000Z',
  });
}

interface FakeMailbox extends AskQuestionMailboxPortV1 {
  readonly sends: Array<{ readonly message_id: string; readonly body: string }>;
  readonly voids: Array<{ readonly message_id: string }>;
  sendResult: ReturnType<AskQuestionMailboxPortV1['send']>;
  voidResult: ReturnType<AskQuestionMailboxPortV1['voidRequest']>;
  message: { readonly status: 'observed'; readonly state: MailboxMessageState } | { readonly status: 'absent' } | { readonly status: 'unknown' };
}

function fakeMailbox(): FakeMailbox {
  const state: FakeMailbox = {
    sends: [],
    voids: [],
    sendResult: { status: 'ok', message_state: 'queued' },
    voidResult: { status: 'ok', message_state: 'superseded' },
    message: { status: 'observed', state: 'queued' },
    send(input) {
      state.sends.push({ message_id: input.message_id, body: input.body });
      return state.sendResult;
    },
    voidRequest(input) {
      state.voids.push({ message_id: input.message_id });
      return state.voidResult;
    },
    callerThread() {
      return { status: 'ok', repository_id: '42', thread_id: 'issue:9', role: 'worker' };
    },
    inspect() {
      return state.message;
    },
  };
  return state;
}

function fakeWake(): AskQuestionWakePortV1 & { readonly rechecks: string[]; wake: ReturnType<AskQuestionWakePortV1['inspect']> } {
  const state = {
    rechecks: [] as string[],
    wake: { status: 'observed', state: 'pending' } as ReturnType<AskQuestionWakePortV1['inspect']>,
    inspect() {
      return state.wake;
    },
    recheck(input: { readonly wake_id: string }) {
      state.rechecks.push(input.wake_id);
      return state.wake;
    },
  };
  return state;
}

describe('ask question card contract', () => {
  test('card answers refuse I1, I2, wider scope, release and deployment and keep the question open', () => {
    for (const boundary of QUESTION_BOUNDARIES.filter(value => value !== 'ordinary')) {
      const question = baseQuestion(boundary);
      expect(questionCard(question).answerable_by_card).toBe(false);
      let code: string | null = null;
      try {
        answerQuestionFromCard(question, { choice_id: 'yes', answered_at: '2026-12-19T00:01:00.000Z' });
      } catch (error) {
        code = error instanceof AskQuestionError ? error.code : null;
      }
      expect(code).toBe('ask_card_out_of_scope');
      expect(question.state).toBe('open');
    }
  });

  test('ordinary card choices answer once and the first answer wins across card and pane', () => {
    const card = baseQuestion();
    expect(questionCard(card).answerable_by_card).toBe(true);
    const answered = answerQuestionFromCard(card, { choice_id: 'yes', answered_at: '2026-12-19T00:01:00.000Z' });
    expect(answered.outcome).toBe('answered');
    expect(answered.question.answer).toEqual({ source: 'card', value: 'yes', answered_at: '2026-12-19T00:01:00.000Z' });
    expect(questionCard(answered.question).selected_choice_id).toBe('yes');

    const fromPane = answerQuestionInPane(answered.question, { answer: 'do not ship', answered_at: '2026-12-19T00:02:00.000Z' });
    expect(fromPane.outcome).toBe('already_answered');
    expect(fromPane.question.answer?.value).toBe('yes');

    const paneFirst = answerQuestionInPane(card, { answer: 'ship with guard', answered_at: '2026-12-19T00:01:00.000Z' });
    expect(paneFirst.outcome).toBe('answered');
    const lateCard = answerQuestionFromCard(paneFirst.question, { choice_id: 'no', answered_at: '2026-12-19T00:02:00.000Z' });
    expect(lateCard.outcome).toBe('already_answered');
    expect(lateCard.question.answer).toEqual({ source: 'pane', value: 'ship with guard', answered_at: '2026-12-19T00:01:00.000Z' });

    expect(() => answerQuestionFromCard(card, { choice_id: 'maybe', answered_at: '2026-12-19T00:01:00.000Z' }))
      .toThrow(AskQuestionError);
  });
});

describe('durable ask question store', () => {
  test('rh ask records the question outside the mailbox, mails the orchestrator once, and survives mailbox cleanup', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    const question = openAskQuestion({
      question_id: 'q-open',
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      issue: 9,
      repository_id: '42',
      env,
      mailbox,
      now: () => '2026-12-19T00:00:00.000Z',
    });
    expect(question.state).toBe('open');
    expect(mailbox.sends).toHaveLength(1);
    expect(mailbox.sends[0]?.message_id).toBe('ask:q-open');
    expect(mailbox.sends[0]?.body).toContain('q-open');

    const path = askQuestionStorePath(env);
    expect(path.startsWith(join(String(env.REPO_HARNESS_HOME), 'board'))).toBe(true);
    expect(path).not.toContain('mailbox');
    rmSync(join(String(env.REPO_HARNESS_HOME), 'mailbox'), { recursive: true, force: true });
    const read = readAskQuestionStore(env);
    expect(read.store.questions).toHaveLength(1);
    expect(read.store.questions[0]?.question_id).toBe('q-open');
    expect(read.store.questions[0]?.state).toBe('open');
  });

  test('rh ask CLI records options and prints the card data', async () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    let output = '';
    const command = buildAskCommand({
      env,
      mailbox,
      stdout: line => { output = line; },
      stderr: () => {},
    });
    await command.parseAsync([
      'Which path?',
      '--choice', 'left=Left path',
      '--choice', 'right=Right path',
      '--boundary', 'ordinary',
      '--issue', '9',
      '--json',
    ], { from: 'user' });
    const parsed = JSON.parse(output) as { question: AskQuestionV1; card: { question_id: string; choices: QuestionChoiceV1[] } };
    expect(parsed.question.question).toBe('Which path?');
    expect(parsed.question.question_id).toMatch(/^q-[a-z0-9]{5}$/);
    expect(parsed.question.issue).toBe(9);
    expect(parsed.question.choices).toEqual([
      { id: 'left', label: 'Left path' },
      { id: 'right', label: 'Right path' },
    ]);
    expect(parsed.card.question_id).toBe(parsed.question.question_id);
    expect(mailbox.sends).toHaveLength(1);
    expect(buildProgram().commands.some(child => child.name() === 'ask')).toBe(true);

    let stderr = '';
    const missingBoundary = buildAskCommand({
      env,
      mailbox,
      stdout: () => { throw new Error('missing boundary must not print a question'); },
      stderr: line => { stderr = line; },
    });
    await missingBoundary.parseAsync([
      'Missing boundary?',
      '--choice', 'left=Left path',
      '--issue', '9',
    ], { from: 'user' });
    expect(stderr).toContain('--boundary is required');
    expect(stderr).toContain('ordinary, i1, i2, wider_scope, release, deployment');
    expect(readAskQuestionStore(env).store.questions).toHaveLength(1);
    expect(mailbox.sends).toHaveLength(1);
    process.exitCode = 0;

    let text = '';
    const plain = buildAskCommand({ env, mailbox, stdout: line => { text = line; }, stderr: () => {} });
    await plain.parseAsync(['Which path?', '--boundary', 'ordinary', '--issue', '9'], { from: 'user' });
    expect(text).toMatch(/q-[a-z0-9]{5} <answer>/u);
  });

  test('worker-pane answer marks by id, voids the mailbox request, and first answer wins', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-pane',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
      now: () => '2026-12-19T00:00:00.000Z',
    });
    const first = answerAskQuestionInPane({
      question_id: 'q-pane',
      answer: 'ship it with the guard',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
      now: () => '2026-12-19T00:01:00.000Z',
    });
    expect(first.outcome).toBe('answered');
    expect(first.voided).toBe(true);
    expect(mailbox.voids).toEqual([{ message_id: 'ask:q-pane' }]);

    const second = answerAskQuestionInPane({
      question_id: 'q-pane',
      answer: 'wait, do not ship',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
      now: () => '2026-12-19T00:02:00.000Z',
    });
    expect(second.outcome).toBe('already_answered');
    expect(second.question.answer?.value).toBe('ship it with the guard');
    expect(mailbox.voids).toHaveLength(1);

    const stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.state).toBe('answered');
    expect(stored?.layers.message.state).toBe('superseded');
  });

  test('card answer service refuses a restricted question on disk and keeps it open', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-release',
      question: 'Deploy the release now?',
      boundary: 'release',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    const before = readAskQuestionStore(env).store.questions[0];
    let code: string | null = null;
    let message = '';
    try {
      answerAskQuestionFromCard({ question_id: 'q-release', choice_id: 'yes', env, mailbox });
    } catch (error) {
      code = error instanceof AskQuestionError ? error.code : null;
      message = error instanceof Error ? error.message : '';
    }
    expect(code).toBe('ask_card_out_of_scope');
    expect(message).toContain('historical question again in the project PM');
    expect(() => answerAskQuestionFromCard({ question_id: 'q-release', choice_id: 'yes', env, mailbox: null }))
      .toThrow(AskQuestionError);
    const stored = readAskQuestionStore(env).store.questions[0];
    expect(stored).toEqual(before);
    expect(stored?.state).toBe('open');
    expect(stored?.answer).toBeNull();
    expect(mailbox.voids).toHaveLength(0);

    for (const seat_role of ['worker','orchestrator'] as const) {
      expect(() => answerAskQuestionInPane({question_id:'q-release',answer:'ship it',seat_role,thread_id:'issue:9',env,mailbox}))
        .toThrow(AskQuestionError);
    }
    expect(readAskQuestionStore(env).store.questions[0]).toEqual(before);
    expect(mailbox.voids).toEqual([]);
  });

  test('a retired native pane cannot settle an ordinary question; the actual asking worker still can', () => {
    const env=tempEnv(),mailbox=fakeMailbox();
    const question=openAskQuestion({question_id:'q-own',boundary:'ordinary',question:'Which path?',choices:CHOICES,repository_id:'42',env,mailbox});
    const input={question_id:question.question_id,answer:'left',thread_id:'issue:9',env,mailbox};
    expect(()=>answerAskQuestionInPane({...input,seat_role:'orchestrator'})).toThrow(AskQuestionError);
    expect(readAskQuestionStore(env).store.questions[0]).toEqual(question);
    expect(mailbox.voids).toEqual([]);
    expect(answerAskQuestionInPane({...input,seat_role:'worker'}).outcome).toBe('answered');
    expect(readAskQuestionStore(env).store.questions[0]?.answer?.value).toBe('left');
    expect(mailbox.voids).toEqual([{message_id:'ask:q-own'}]);
  });

  test('card answer service accepts an ordinary choice and voids the mailbox request', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-card',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    const result = answerAskQuestionFromCard({ question_id: 'q-card', choice_id: 'yes', env, mailbox });
    expect(result.outcome).toBe('answered');
    expect(result.question.answer?.source).toBe('card');
    expect(result.question.answer?.value).toBe('yes');
    expect(result.voided).toBe(true);
    expect(mailbox.voids).toEqual([{ message_id: 'ask:q-card' }]);
  });

  test('a second answer source keeps the first answer and does not repeat an unconfirmed close', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-pane-first',
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    mailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    const first = answerAskQuestionInPane({
      question_id: 'q-pane-first',
      answer: 'pane first',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
      now: () => '2026-12-19T00:01:00.000Z',
    });
    expect(first.outcome).toBe('answered');
    expect(first.voided).toBe(false);
    expect(mailbox.voids).toHaveLength(1);
    const second = answerAskQuestionFromCard({ question_id: 'q-pane-first', choice_id: 'no', env, mailbox });
    expect(second.outcome).toBe('already_answered');
    expect(second.question.answer?.value).toBe('pane first');
    expect(second.question.answer?.source).toBe('pane');
    expect(mailbox.voids).toHaveLength(1);
    expect(readAskQuestionStore(env).store.questions[0]?.layers.actions.find(action => action.kind === 'void_request')?.state)
      .toBe('outcome_unknown');

    mailbox.message = { status: 'observed', state: 'superseded' };
    mailbox.voidResult = { status: 'ok', message_state: 'superseded' };
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const recovered = recoverAskQuestions({ env, mailbox, wake });
    expect(recovered[0]?.applied).toHaveLength(0);
    expect(mailbox.voids).toHaveLength(1);
    const stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.answer?.value).toBe('pane first');
    expect(stored?.layers.actions.find(action => action.kind === 'void_request')?.state).toBe('completed');

    const cardEnv = tempEnv();
    const cardMailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-card-first',
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      repository_id: '42',
      env: cardEnv,
      mailbox: cardMailbox,
    });
    cardMailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    const cardFirst = answerAskQuestionFromCard({ question_id: 'q-card-first', choice_id: 'yes', env: cardEnv, mailbox: cardMailbox });
    expect(cardFirst.outcome).toBe('answered');
    expect(cardMailbox.voids).toHaveLength(1);
    const paneSecond = answerAskQuestionInPane({
      question_id: 'q-card-first',
      answer: 'pane second',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env: cardEnv,
      mailbox: cardMailbox,
    });
    expect(paneSecond.outcome).toBe('already_answered');
    expect(paneSecond.question.answer?.source).toBe('card');
    expect(paneSecond.question.answer?.value).toBe('yes');
    expect(cardMailbox.voids).toHaveLength(1);
  });
});

describe('ask question crash recovery', () => {
  test('an answer and missing mail cannot confirm a send or a close that lost its result', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    mailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    mailbox.send = ({ question }) => {
      answerAskQuestionInPane({
        env, mailbox, question_id: question.question_id, seat_role: 'worker', thread_id: question.thread_id, answer: 'yes',
      });
      return { status: 'unknown', error: 'mailbox_client_timeout' };
    };
    expect(() => openAskQuestion({
      env, mailbox, repository_id: '42', boundary: 'ordinary', question: 'Ship this?',
    })).toThrow(AskQuestionError);
    mailbox.message = { status: 'absent' };
    const [outcome] = recoverAskQuestions({ env, mailbox });
    expect(outcome?.applied).toEqual([]);
    expect(outcome?.question.layers.actions.map(action => action.state)).toEqual(['pending', 'outcome_unknown']);
    expect(outcome?.question.answer?.value).toBe('yes');
  });

  test('unconfirmed send retries only after run-state evidence shows the message is absent', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    mailbox.sendResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    expect(() => openAskQuestion({
      question_id: 'q-crash-send',
      boundary: 'ordinary',
      question: 'Which path?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    })).toThrow(AskQuestionError);
    const crashed = readAskQuestionStore(env).store.questions[0];
    expect(crashed?.layers.actions[0]?.state).toBe('outcome_unknown');
    expect(mailbox.sends).toHaveLength(1);

    mailbox.sendResult = { status: 'ok', message_state: 'queued' };
    mailbox.message = { status: 'absent' };
    const wake = fakeWake();
    const outcomes = recoverAskQuestions({ env, mailbox, wake });
    expect(outcomes[0]?.applied).toContain('send_question');
    expect(mailbox.sends).toHaveLength(2);
    expect(mailbox.sends[1]?.message_id).toBe('ask:q-crash-send');
    const stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.layers.actions[0]?.state).toBe('completed');
    expect(stored?.layers.message.state).toBe('queued');
  });

  test('a message observed in the mailbox settles an unconfirmed send without another send', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    mailbox.sendResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    expect(() => openAskQuestion({
      question_id: 'q-crash-present',
      boundary: 'ordinary',
      question: 'Which path?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    })).toThrow(AskQuestionError);
    mailbox.message = { status: 'observed', state: 'queued' };
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const outcomes = recoverAskQuestions({ env, mailbox, wake });
    expect(outcomes[0]?.applied).not.toContain('send_question');
    expect(mailbox.sends).toHaveLength(1);
    const stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.layers.actions[0]?.state).toBe('completed');
  });

  test('outcome_unknown checks GitHub, worktree and run state before any retry', () => {
    const question = createAskQuestion({
      question_id: 'q-evidence',
      repository_id: '42',
      thread_id: 'issue:9',
      issue: 9,
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      created_at: '2026-12-19T00:00:00.000Z',
    });
    const uncertain: AskQuestionV1 = {
      ...question,
      layers: {
        ...question.layers,
        actions: [{ ...question.layers.actions[0]!, state: 'outcome_unknown' }],
      },
    };
    const observation = (
      evidence: AskQuestionRecoveryObservationV1['action_evidence'],
    ): AskQuestionRecoveryObservationV1 => ({
      message: { status: 'unknown' },
      wake: { status: 'absent' },
      action_evidence: evidence,
    });
    const actionId = uncertain.layers.actions[0]!.action_id;

    const withoutEvidence = planAskQuestionRecovery(uncertain, observation({}));
    expect(withoutEvidence.effects).toHaveLength(0);
    expect(withoutEvidence.question.layers.actions[0]?.state).toBe('outcome_unknown');

    const githubCompleted = planAskQuestionRecovery(uncertain, observation({
      [actionId]: { source: 'github', result: 'completed' },
    }));
    expect(githubCompleted.effects).toHaveLength(0);
    expect(githubCompleted.question.layers.actions[0]?.state).toBe('completed');

    const worktreeNotRun = planAskQuestionRecovery(uncertain, observation({
      [actionId]: { source: 'worktree', result: 'not_run' },
    }));
    expect(worktreeNotRun.effects.map(effect => effect.kind)).toContain('send_question');
    expect(worktreeNotRun.question.layers.actions[0]?.state).toBe('pending');

    const runStateUnknown = planAskQuestionRecovery(uncertain, observation({
      [actionId]: { source: 'run_state', result: 'unknown' },
    }));
    expect(runStateUnknown.effects).toHaveLength(0);
    expect(runStateUnknown.question.layers.actions[0]?.state).toBe('outcome_unknown');

    const pending: AskQuestionV1 = {
      ...question,
      layers: {
        ...question.layers,
        actions: [{ ...question.layers.actions[0]!, state: 'pending' }],
      },
    };
    const pendingCompleted = planAskQuestionRecovery(pending, observation({
      [actionId]: { source: 'run_state', result: 'completed' },
    }));
    expect(pendingCompleted.effects).toHaveLength(0);
    expect(pendingCompleted.question.layers.actions[0]?.state).toBe('completed');
  });

  test('an open question re-mails after a mailbox cleanup with the same message id', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-cleanup',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    mailbox.message = { status: 'absent' };
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const outcomes = recoverAskQuestions({ env, mailbox, wake });
    expect(outcomes[0]?.applied).toContain('send_question');
    expect(mailbox.sends).toHaveLength(2);
    expect(mailbox.sends.every(send => send.message_id === 'ask:q-cleanup')).toBe(true);
    expect(readAskQuestionStore(env).store.questions[0]?.state).toBe('open');
  });

  test('an unconfirmed redelivery keeps its persisted ID until the mailbox proves its outcome', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    const original = openAskQuestion({
      env, mailbox, repository_id: '42', question_id: 'q-lost', boundary: 'ordinary', question: 'Which path?',
    });
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    mailbox.message = { status: 'observed', state: 'superseded' };
    mailbox.sendResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    let persisted: AskQuestionV1 | undefined;
    const lost = recoverAskQuestions({
      env, wake, mailbox: {
        ...mailbox,
        send(input) {
          persisted = readAskQuestionStore(env).store.questions[0];
          return mailbox.send(input);
        },
      },
    })[0]!.question;
    const replacement = lost.layers.message.message_id;
    expect(replacement).not.toBe(original.layers.message.message_id);
    expect(persisted?.layers.message.message_id).toBe(replacement);
    expect(persisted?.layers.actions[0]?.state).toBe('running');
    expect(lost.layers.actions).toEqual([{ ...original.layers.actions[0]!, state: 'outcome_unknown' }]);
    expect(lost.layers.wake.wake_id).not.toBe(original.layers.wake.wake_id);
    expect(lost.layers.wake.state).toBe('pending');

    mailbox.message = { status: 'unknown' };
    const unresolved = recoverAskQuestions({ env, mailbox })[0]!;
    expect(unresolved.applied).toEqual([]);
    expect(unresolved.question).toEqual(lost);
    mailbox.message = { status: 'absent' };
    recoverAskQuestions({ env, mailbox });
    expect(mailbox.sends.map(send => send.message_id)).toEqual([original.layers.message.message_id, replacement, replacement]);

    mailbox.message = { status: 'observed', state: 'queued' };
    const settled = recoverAskQuestions({ env, mailbox })[0]!;
    expect(settled.applied).toEqual([]);
    expect(settled.question.layers.actions).toEqual(original.layers.actions);
    expect(settled.question.layers.message.message_id).toBe(replacement);
    expect(mailbox.sends).toHaveLength(3);
  });

  test('a late send result cannot undo a second redispatch', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    const question = openAskQuestion({
      env, mailbox, repository_id: '42', question_id: 'q-late', boundary: 'ordinary', question: 'Which path?',
    });
    mailbox.message = { status: 'observed', state: 'superseded' };
    const wake = fakeWake();
    const outcome = recoverAskQuestions({
      env, wake, mailbox: {
        ...mailbox,
        send(input) {
          mailbox.send(input);
          // The recipient changes again before the first replacement's reply arrives.
          recoverAskQuestions({ env, mailbox, wake });
          return { status: 'ok', message_state: 'superseded' };
        },
      },
    })[0]!;
    const ids = mailbox.sends.map(send => send.message_id);
    expect(new Set(ids).size).toBe(3);
    expect(outcome.question.layers.message).toEqual({ message_id: ids[2], state: 'queued' });
    expect(outcome.question.layers.actions).toEqual(question.layers.actions);
    expect(readAskQuestionStore(env).store.questions).toEqual([outcome.question]);
  });

  test('an answered question retries only the void request and settles once', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-void',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    mailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    const answered = answerAskQuestionInPane({
      question_id: 'q-void',
      answer: 'ship it',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
    });
    expect(answered.outcome).toBe('answered');
    expect(answered.voided).toBe(false);
    expect(mailbox.voids).toHaveLength(1);

    mailbox.voidResult = { status: 'ok', message_state: 'superseded' };
    mailbox.message = { status: 'observed', state: 'queued' };
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const first = recoverAskQuestions({ env, mailbox, wake });
    expect(first[0]?.applied).toContain('void_request');
    expect(mailbox.voids).toHaveLength(2);
    let stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.layers.message.state).toBe('superseded');
    expect(stored?.layers.actions.find(action => action.kind === 'void_request')?.state).toBe('completed');

    mailbox.message = { status: 'observed', state: 'superseded' };
    const second = recoverAskQuestions({ env, mailbox, wake });
    expect(second[0]?.applied).toHaveLength(0);
    expect(mailbox.voids).toHaveLength(2);
    stored = readAskQuestionStore(env).store.questions[0];
    expect(stored?.layers.message.state).toBe('superseded');
  });

  test('a crash between answer receipt and close completion uses mailbox evidence without blind retry', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-receipt',
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    mailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    answerAskQuestionInPane({
      question_id: 'q-receipt',
      answer: 'ship it',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
    });
    expect(mailbox.voids).toHaveLength(1);
    mailbox.message = { status: 'observed', state: 'acknowledged' };
    mailbox.voidResult = { status: 'ok', message_state: 'superseded' };
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const acknowledged = recoverAskQuestions({ env, mailbox, wake, question_ids: ['q-receipt'] });
    expect(acknowledged[0]?.applied).toContain('void_request');
    expect(mailbox.voids).toHaveLength(2);
    expect(readAskQuestionStore(env).store.questions[0]?.layers.message.state).toBe('superseded');

    openAskQuestion({
      question_id: 'q-processed',
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    mailbox.voidResult = { status: 'unknown', error: 'mailbox_client_timeout' };
    answerAskQuestionInPane({
      question_id: 'q-processed',
      answer: 'ship it',
      seat_role: 'worker',
      thread_id: 'issue:9',
      env,
      mailbox,
    });
    const voidsBefore = mailbox.voids.length;
    mailbox.message = { status: 'observed', state: 'processed' };
    const processed = recoverAskQuestions({ env, mailbox, wake, question_ids: ['q-processed'] });
    expect(processed[0]?.applied).toHaveLength(0);
    expect(mailbox.voids).toHaveLength(voidsBefore);
    const stored = readAskQuestionStore(env).store.questions.find(item => item.question_id === 'q-processed');
    expect(stored?.layers.actions.find(action => action.kind === 'void_request')?.state).toBe('completed');
    expect(stored?.layers.message.state).toBe('processed');
  });

  test('the wake layer rechecks an unsent wake and never repeats a sent wake', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-wake',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: '42',
      env,
      mailbox,
    });
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'pending' };
    const first = recoverAskQuestions({ env, mailbox, wake });
    expect(first[0]?.applied).toEqual(['recheck_wake']);
    expect(wake.rechecks).toEqual(['ask-wake:q-wake']);

    wake.wake = { status: 'observed', state: 'sent' };
    const second = recoverAskQuestions({ env, mailbox, wake });
    expect(second[0]?.applied).toHaveLength(0);
    expect(wake.rechecks).toHaveLength(1);
    expect(readAskQuestionStore(env).store.questions[0]?.layers.wake.state).toBe('sent');
  });
});

describe('production mailbox port', () => {
  test('uses the worker mailbox key and refuses to call without one', () => {
    takeSeatMailboxKey({});
    const port = mailboxClientAskQuestionPort({ ...process.env });
    const question = baseQuestion();
    const response = port.send({ question, message_id: 'ask:q-base', body: 'body' });
    expect(response.status).toBe('explicit_failure');
    expect(response.status === 'explicit_failure' ? response.error : '').toBe('mail_caller_unbound');
  });

  test('sends, inspects, and voids a question through the real mailbox daemon', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = readFileSync(paths.supervisorKeyPath, 'utf8').trim();
    const orchestrator = seedHistoricalAssignment(paths.databasePath, {
      repository_id: 'repo',
      thread_id: ORCHESTRATOR_THREAD_ID,
      role: 'orchestrator',
      session_id: 'orchestrator-session',
    });
    const worker = await rpcOk(paths.socketPath, supervisor, {
      op: 'register_assignment',
      repository_id: 'repo',
      thread_id: 'thread',
      role: 'worker',
      session_id: 'worker-session',
    });
    const workerEnv: NodeJS.ProcessEnv = {
      ...daemon.env,
      REPO_HARNESS_SEAT_MAILBOX_KEY: String(worker.key),
    };
    takeSeatMailboxKey({ ...workerEnv, [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const port = mailboxClientAskQuestionPort(workerEnv);
    const question = openAskQuestion({
      question_id: 'q-real',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      issue: 9,
      repository_id: 'repo',
      env: workerEnv,
      mailbox: port,
    });
    expect(port.inspect({ question, message_id: 'ask:q-real' })).toEqual({ status: 'observed', state: 'queued' });

    const acknowledged = await rpcOk(paths.socketPath, String(orchestrator.key), {
      op: 'acknowledge',
      message_id: 'ask:q-real',
    });
    expect(acknowledged.state).toBe('acknowledged');

    const answered = answerAskQuestionInPane({
      question_id: 'q-real',
      answer: 'ship it',
      seat_role: 'worker',
      thread_id: 'thread',
      env: workerEnv,
      mailbox: port,
    });
    expect(answered.outcome).toBe('answered');
    expect(answered.voided).toBe(true);
    expect(port.inspect({ question, message_id: 'ask:q-real' })).toEqual({ status: 'observed', state: 'superseded' });
    expect(port.inspect({ question, message_id: 'ask:unknown' })).toEqual({ status: 'absent' });

    const card = openAskQuestion({
      env: workerEnv, mailbox: port, repository_id: 'repo', question_id: 'q-operator',
      boundary: 'ordinary', question: 'Ship this?', choices: CHOICES,
    });
    const unbound = { env: daemon.env, mailbox: null, question_id: card.question_id };
    const answer = answerAskQuestionFromCard({ ...unbound, choice_id: 'yes' });
    expect(answer).toMatchObject({ outcome: 'answered', voided: false });
    const saved = readAskQuestionStore(daemon.env).store.questions.find(item => item.question_id === card.question_id);
    expect(saved).toMatchObject({ state: 'answered', answer: { source: 'card', value: 'yes' }, void_refusal: null });
    expect(saved?.layers.actions.find(action => action.kind === 'void_request')?.state).toBe('pending');
    expect(answerAskQuestionFromCard({ ...unbound, choice_id: 'no' }).question).toEqual(saved!);
    const delivery = { question: card, message_id: card.layers.message.message_id };
    expect(port.inspect(delivery)).toEqual({ status: 'observed', state: 'queued' });
    const [closed] = recoverAskQuestions({ env: workerEnv, mailbox: port, question_ids: [card.question_id] });
    expect(closed?.applied).toEqual(['void_request']);
    expect(port.inspect(delivery)).toEqual({ status: 'observed', state: 'superseded' });
  });

  test('Supervisor recovers a lost send reply on startup and observes one Pi wake for the full batch without a prompt', async () => {
    const daemon = makeDaemon();
    await daemon.start(60_000);
    const { env } = daemon;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = readFileSync(supervisorKeyPath, 'utf8').trim();
    const orchestrator = seedHistoricalAssignment(mailboxServicePaths(env).databasePath, {
      repository_id: 'repo', role: 'orchestrator', thread_id: ORCHESTRATOR_THREAD_ID,
      session_id: 'pi-session', host: 'pi',
    });
    const worker = await rpcOk(socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', role: 'worker', thread_id: 'issue:9', session_id: 'worker',
    });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const mailbox = mailboxClientAskQuestionPort(env);
    const ask = (question_id: string, port = mailbox) => openAskQuestion({
      env, mailbox: port, question_id, question: 'Which path?', repository_id: 'repo', boundary: 'ordinary',
    });
    const first = ask('first');
    ask('middle');
    expect(() => ask('last', {
      ...mailbox,
      send(input) {
        mailbox.send(input);
        return { status: 'unknown', error: 'mailbox_client_timeout' };
      },
    })).toThrow(AskQuestionError);
    expect(readAskQuestionStore(env).store.questions[2]?.layers.actions[0]?.state).toBe('outcome_unknown');

    await daemon.stop();
    await daemon.start();
    const recovered = await waitForQuestions(env, questions => questions[2]?.layers.actions[0]?.state === 'completed');
    const key = String(orchestrator.key);
    const wake_id = recovered[0]!.layers.wake.wake_id;
    const claimed = await rpcOk(socketPath, key, { op: 'claim_wake' });
    expect(claimed).toMatchObject({ wake_id, message_id: first.layers.message.message_id, text: '[rh-wake]' });
    expect(recovered.map(question => question.layers.wake)).toEqual(Array(3).fill({ wake_id, state: 'pending' }));
    await rpcOk(socketPath, key, { op: 'report_wake_submission', wake_id, outcome: 'submitted' });
    ask('later');
    const updated = await waitForQuestions(env, questions => questions[3]?.layers.wake.state === 'held');
    expect(updated.slice(0, 3).map(question => question.layers.wake)).toEqual(Array(3).fill({ wake_id, state: 'sent' }));
    expect(updated[3]?.layers.wake.wake_id).not.toBe(wake_id);
    expect(updated.every(question => question.layers.message.state === 'queued' && question.state === 'open')).toBe(true);
    expect((await rpcOk(socketPath, key, { op: 'list_inbox' })).messages).toHaveLength(4);
    await rpcOk(socketPath, key, { op: 'acknowledge', message_id: 'ask:middle' });
    const acknowledged = await waitForQuestions(env, questions => questions[1]?.layers.message.state === 'acknowledged');
    expect(acknowledged[1]?.layers.wake).toEqual({ wake_id, state: 'sent' });
    expect(acknowledged[1]?.state).toBe('open');

    await rpcOk(socketPath, key, { op: 'report_wake_turn_end', wake_id });
    await waitForQuestions(env, questions => questions[3]?.layers.wake.state === 'pending');
    const later = await rpcOk(socketPath, key, { op: 'claim_wake' });
    await rpcOk(socketPath, key, { op: 'report_wake_submission', wake_id: later.wake_id, outcome: 'unknown' });
    await rpcOk(socketPath, key, { op: 'report_wake_turn_end', wake_id: later.wake_id });
    const ended = await waitForQuestions(env, questions => questions[3]?.layers.wake.state === 'sent');
    expect(ended[3]?.layers.wake.submission_unknown).toBe(true);
    expect(ended[0]?.layers.wake).toEqual({ wake_id, state: 'sent' });
  });

  test('a conflicting mailbox ID cannot complete an unsent question or lend it a wake', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const { env } = daemon;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = readFileSync(supervisorKeyPath, 'utf8').trim();
    const recipient = { repository_id: 'repo', role: 'orchestrator', thread_id: ORCHESTRATOR_THREAD_ID } as const;
    const orchestrator = seedHistoricalAssignment(mailboxServicePaths(env).databasePath, { ...recipient, host: 'codex' });
    const worker = await rpcOk(socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', role: 'worker', thread_id: 'issue:9', session_id: 'worker',
    });
    await rpcOk(socketPath, String(worker.key), {
      op: 'send', message_id: 'ask:conflict', recipient, purpose: 'report', body: 'A different report',
    });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const mailbox = mailboxClientAskQuestionPort(env);
    const ask = (question_id: string) => openAskQuestion({
      env, mailbox, question_id, question: 'Which path?', repository_id: 'repo', boundary: 'ordinary',
    });
    expect(() => ask('conflict')).toThrow(AskQuestionError);
    ask('actual');
    expect(() => openAskQuestion({
      env, question_id: 'lost', question: 'Which path?', repository_id: 'repo', boundary: 'ordinary',
      mailbox: { ...mailbox, send: () => ({ status: 'unknown', error: 'mailbox_client_timeout' }) },
    })).toThrow(AskQuestionError);
    await rpcOk(socketPath, String(worker.key), {
      op: 'send', message_id: 'ask:lost', recipient, purpose: 'report', body: 'Another report',
    });
    const [conflict] = await waitForQuestions(env, questions => questions[1]?.layers.wake.state === 'unavailable');
    expect(conflict?.layers.actions[0]?.state).toBe('pending');
    expect(conflict?.layers.wake.state).toBe('pending');
    const recovered = recoverAskQuestions({ env, mailbox, question_ids: ['conflict', 'lost'] });
    expect(recovered.map(item => item.applied)).toEqual([[], []]);
    expect(recovered.map(item => item.question.layers.actions[0]?.state)).toEqual(['pending', 'outcome_unknown']);
    expect(recovered.every(item => item.question.layers.message.recovery === 'pending_report_match')).toBe(true);
    expect(recovered.every(item => item.question.layers.wake.state === 'pending')).toBe(true);
    const answer = { env, thread_id: 'issue:9', answer: 'yes' };
    const workerAnswer = answerAskQuestionInPane({ ...answer, mailbox, question_id: 'lost', seat_role: 'worker' });
    expect(workerAnswer.voided).toBe(false);
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(orchestrator.key) });
    expect(() => answerAskQuestionInPane({
      ...answer, mailbox: mailboxClientAskQuestionPort(env), question_id: 'conflict', seat_role: 'orchestrator',
    })).toThrow(AskQuestionError);
    expect(readAskQuestionStore(env).store.questions.find(question => question.question_id === 'conflict')?.state).toBe('open');
    expect((await rpcOk(socketPath, String(orchestrator.key), { op: 'list_inbox' })).messages).toHaveLength(3);
  });

  test('an unknown wake survives redispatch and restart without a second submission or a replacement report', async () => {
    const daemon = makeDaemon();
    await daemon.start(60_000);
    const { env } = daemon;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = readFileSync(supervisorKeyPath, 'utf8').trim();
    const register = (session_id: string) => seedHistoricalAssignment(mailboxServicePaths(env).databasePath, {
      repository_id: 'repo', role: 'orchestrator', thread_id: ORCHESTRATOR_THREAD_ID,
      session_id, host: 'pi',
    });
    const original = await register('original');
    const worker = await rpcOk(socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', role: 'worker', thread_id: 'issue:9', session_id: 'worker',
    });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const mailbox = mailboxClientAskQuestionPort(env);
    const question = openAskQuestion({
      env, mailbox, repository_id: 'repo', question_id: 'uncertain', question: 'Which path?', boundary: 'ordinary',
    });
    await daemon.stop();
    await daemon.start(60_000);
    const [pending] = await waitForQuestions(env, questions => questions[0]?.layers.wake.wake_id !== question.layers.wake.wake_id);
    const wake_id = pending!.layers.wake.wake_id;
    // Claim extends the existing wake before the dispatcher's next projection.
    for (const question_id of ['middle', 'last']) {
      openAskQuestion({ env, mailbox, repository_id: 'repo', question_id, question: 'Which path?', boundary: 'ordinary' });
    }
    expect(readAskQuestionStore(env).store.questions.map(q => q.layers.wake.wake_id === wake_id)).toEqual([true, false, false]);
    expect(await rpcOk(socketPath, String(original.key), { op: 'claim_wake' })).toMatchObject({ wake_id });
    await rpcOk(socketPath, String(original.key), { op: 'report_wake_submission', wake_id, outcome: 'unknown' });
    const replacement = await register('replacement');
    const beforeProjection = recoverAskQuestions({ env, mailbox });
    expect(beforeProjection.every(item => item.question.layers.message.recovery === 'pending_supervisor_check')).toBe(true);
    expect(beforeProjection.flatMap(item => item.applied)).toEqual([]);
    await daemon.stop();
    await daemon.start();
    const batch = await waitForQuestions(env, questions => questions.every(item => item.layers.wake.submission_unknown));
    const [stored] = batch;
    expect(batch.every(item => item.layers.message.state === 'superseded')).toBe(true);
    expect(batch.map(item => item.layers.wake.wake_id)).toEqual([wake_id, wake_id, wake_id]);
    expect(stored?.layers.wake).toEqual({ wake_id, state: 'pending', submission_unknown: true });
    expect(stored?.layers.message.message_id).toBe(question.layers.message.message_id);
    expect(recoverAskQuestions({ env, mailbox })[0]?.applied).toEqual([]);
    expect(readAskQuestionStore(env).store.questions.every(item => item.layers.message.recovery === 'pending_wake_confirmation')).toBe(true);
    const delivery = await rpcOk(socketPath, readFileSync(supervisorKeyPath, 'utf8').trim(), { op: 'read_delivery' });
    expect(delivery.wakes).toEqual([expect.objectContaining({ wake_id, submission: 'unknown', attempts: 1 })]);
    expect(delivery.slots).toEqual([expect.objectContaining({ wake_id })]);
    expect((await rpcOk(socketPath, String(replacement.key), { op: 'list_inbox' })).messages).toEqual([]);
  });

  test.each(['worker', 'orchestrator'])('both seats change, %s first, and only the new worker sends the successor', async first => {
    const daemon = makeDaemon();
    await daemon.start(60_000);
    const { env } = daemon;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = readFileSync(supervisorKeyPath, 'utf8').trim();
    const register = async (role: 'worker' | 'orchestrator', session_id: string, thread_id = role === 'worker' ? 'issue:9' : ORCHESTRATOR_THREAD_ID) =>
      role === 'orchestrator'
        ? seedHistoricalAssignment(mailboxServicePaths(env).databasePath, { repository_id: 'repo', thread_id, role, session_id })
        : rpcOk(socketPath, supervisor, { op: 'register_assignment', repository_id: 'repo', thread_id, role, session_id });
    const bind = (seat: Record<string, unknown>) => {
      takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(seat.key) });
      return mailboxClientAskQuestionPort(env);
    };
    const original = await register('orchestrator', 'o1');
    const worker = await register('worker', 'w1');
    const question = openAskQuestion({
      env, mailbox: bind(worker), repository_id: 'repo', question: 'Which path?', boundary: 'ordinary', choices: CHOICES,
    });
    const { question_id } = question;
    const { message_id } = question.layers.message;
    const report = await rpcOk(socketPath, String(original.key), { op: 'read', message_id });
    const other = bind(await register('worker', 'other', 'issue:10'));
    const nextWorker = first === 'worker' ? await register('worker', 'w2') : null;
    const recipient = await register('orchestrator', 'o2');
    const sender = nextWorker ?? await register('worker', 'w2');
    const mailbox = bind(sender);
    const inbox = async () => (await rpcOk(socketPath, String(recipient.key), { op: 'list_inbox' })).messages;
    for (const op of ['inspect_message', 'supersede_message']) {
      expect(await rpc(socketPath, String(sender.key), { op, message_id })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
    }
    const [unproven] = recoverAskQuestions({ env, mailbox });
    expect(unproven?.applied).toEqual([]);
    expect(unproven?.question.layers.message.recovery).toBe('pending_supervisor_check');
    await daemon.stop();
    await daemon.start();
    await waitForQuestions(env, questions => questions[0]?.layers.message.recovery === 'replacement_ready');
    expect(recoverAskQuestions({ env, mailbox: other })[0]?.applied).toEqual([]);
    expect(await inbox()).toEqual([]);
    const [recovered] = recoverAskQuestions({ env, mailbox });
    expect(recovered?.applied).toEqual(['send_question']);
    const successor = recovered!.question.layers.message.message_id;
    expect(successor).not.toBe(message_id);
    expect(recoverAskQuestions({ env, mailbox })[0]?.applied).toEqual([]);
    await daemon.stop();
    await daemon.start();
    expect(await inbox()).toEqual([expect.objectContaining({ message_id: successor })]);
    const delivered = await rpcOk(socketPath, String(recipient.key), { op: 'read', message_id: successor });
    expect(delivered).toMatchObject({ sender_session_id: 'w2', body: report.body });
    expect(answerAskQuestionFromCard({ env, mailbox, question_id, choice_id: 'yes' }).voided).toBe(true);
    const late = answerAskQuestionInPane({ env, mailbox, question_id, seat_role: 'worker', thread_id: 'issue:9', answer: 'no' });
    expect(late.question.answer?.value).toBe('yes');
    expect(await inbox()).toEqual([]);
  });

  test('a replacement orchestrator receives the same open question once after redispatch', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const env = daemon.env;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = readFileSync(supervisorKeyPath, 'utf8').trim();
    const register = (session_id: string) => seedHistoricalAssignment(mailboxServicePaths(env).databasePath, {
      repository_id: 'repo', role: 'orchestrator', thread_id: ORCHESTRATOR_THREAD_ID, session_id,
    });
    const original = await register('original');
    const worker = await rpcOk(socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', role: 'worker', thread_id: 'issue:9', session_id: 'worker',
    });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const mailbox = mailboxClientAskQuestionPort(env);
    const question = openAskQuestion({
      env, mailbox, question_id: 'q-redispatch'.padEnd(128, 'x'), question: 'Ship this?', repository_id: 'repo',
      boundary: 'ordinary', choices: CHOICES, issue: 9,
    });
    const { question_id } = question;
    const { message_id } = question.layers.message;
    const first = await rpcOk(socketPath, String(original.key), { op: 'read', message_id });
    expect(first.state).toBe('queued');

    const replacement = await register('replacement');
    const inbox = () => rpcOk(socketPath, String(replacement.key), { op: 'list_inbox' });
    expect(mailbox.inspect({ question, message_id })).toEqual({ status: 'observed', state: 'superseded' });
    expect(mailbox.send({ question, message_id, body: String(first.body) }))
      .toEqual({ status: 'ok', message_state: 'superseded' });
    expect((await inbox()).messages).toEqual([]);

    const [observed] = await waitForQuestions(env, questions => questions[0]?.layers.message.state === 'superseded');
    expect(observed?.state).toBe('open');
    expect(observed?.layers.message.message_id).toBe(message_id);
    const recovered = recoverAskQuestions({ env, mailbox })[0]!;
    expect(recovered.applied).toEqual(['send_question']);
    const current = recovered.question.layers.message;
    expect(current.state).toBe('queued');
    expect(current.message_id).not.toBe(message_id);
    expect(questionCard(recovered.question)).toEqual(questionCard(question));
    expect(recovered.question.layers.actions).toEqual(question.layers.actions);
    expect(recoverAskQuestions({ env, mailbox })[0]?.applied).toEqual([]);
    expect((await inbox()).messages).toEqual([expect.objectContaining(current)]);
    const delivered = await rpcOk(socketPath, String(replacement.key), { op: 'read', message_id: current.message_id });
    expect(delivered.body).toBe(first.body);
    expect(mailbox.inspect({ question, message_id })).toEqual({ status: 'observed', state: 'superseded' });

    const card = answerAskQuestionFromCard({ env, mailbox, question_id, choice_id: 'yes' });
    expect(card.voided).toBe(true);
    const late = answerAskQuestionInPane({ env, mailbox, question_id, seat_role: 'worker', thread_id: 'issue:9', answer: 'no' });
    expect(late.outcome).toBe('already_answered');
    expect(late.question.answer).toEqual(card.question.answer);
    expect(recoverAskQuestions({ env, mailbox })[0]?.applied).toEqual([]);
    expect((await inbox()).messages).toEqual([]);
    expect(readAskQuestionStore(env).store.questions).toEqual([card.question]);
  });

  test('the Supervisor closes an answered report after its worker is replaced and leaves every other report alone', async () => {
    const daemon = makeDaemon();
    // Only a start runs a check, so each check sees a settled question store.
    await daemon.start(60_000);
    const { env } = daemon;
    const { socketPath, supervisorKeyPath } = mailboxServicePaths(env);
    const supervisor = () => readFileSync(supervisorKeyPath, 'utf8').trim();
    const restart = async () => {
      await daemon.stop();
      await daemon.start(60_000);
    };
    const recipient = { repository_id: 'repo-1', role: 'orchestrator' as const, thread_id: ORCHESTRATOR_THREAD_ID };
    const register = async (seat: Readonly<Record<string, unknown>>) =>
      seat.role === 'orchestrator'
        ? seedHistoricalAssignment(mailboxServicePaths(env).databasePath, seat as { repository_id: string; role: 'orchestrator'; thread_id: string; session_id: string }).key
        : String((await rpcOk(socketPath, supervisor(), { op: 'register_assignment', ...seat })).key);
    const orchestrator = await register({ ...recipient, session_id: 'o' });
    const worker = { repository_id: 'repo-1', role: 'worker', thread_id: 'issue:1' };
    const original = await register({ ...worker, session_id: 'a' });
    const inbox = async () => ((await rpcOk(socketPath, orchestrator, { op: 'list_inbox' })).messages as { message_id: string }[])
      .map(message => message.message_id);
    const card = (question_id: string) => answerAskQuestionFromCard({ env, mailbox: null, question_id, choice_id: 'yes' });
    const voidState = (question?: AskQuestionV1) => question?.layers.actions.find(action => action.kind === 'void_request')?.state;

    await rpcOk(socketPath, original, { op: 'send', message_id: 'ask:q-wrong', recipient, purpose: 'report', body: 'A different report' });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: original });
    const ask = (question_id: string) => openAskQuestion({
      env, mailbox: mailboxClientAskQuestionPort(env), question_id, question: 'Ship this?', issue: 1,
      repository_id: 'repo-1', boundary: 'ordinary', choices: CHOICES,
    });
    expect(() => ask('q-wrong')).toThrow(AskQuestionError);
    for (const id of ['q-turn', 'q-acked', 'q-late', 'q-pane']) ask(id);
    for (const id of ['q-wrong', 'q-turn', 'q-acked']) card(id);
    await rpcOk(socketPath, orchestrator, { op: 'acknowledge', message_id: 'ask:q-acked' });
    await restart();
    // The current asking seat still owns its close.
    const owned = await waitForQuestions(env, questions => questions[2]?.layers.message.state === 'acknowledged');
    expect(owned.slice(0, 3).map(voidState)).toEqual(['pending', 'pending', 'pending']);

    const replacement = await register({ ...worker, session_id: 'b' });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: replacement });
    const prompt = (text: string) => runMailboxInbox({
      event: 'UserPromptSubmit', repoRoot: daemon.home, payload: { prompt: text },
      identity: { host: 'codex', sessionId: 'b', runId: null, turnId: null },
      env: { ...env, TMPDIR: daemon.home, [SEAT_ENV]: 'worker-opus-high', [SEAT_REPOSITORY_ENV]: 'repo-1' },
      now: new Date('2026-12-20T00:00:00.000Z'),
    });
    prompt('continue');
    card('q-late');
    prompt('q-pane ship it');
    for (const op of ['inspect_message', 'supersede_message', 'read']) {
      expect(await rpc(socketPath, replacement, { op, message_id: 'ask:q-turn' })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
    }
    expect(await inbox()).toEqual(['ask:q-wrong', 'ask:q-turn', 'ask:q-late', 'ask:q-pane']);

    await restart();
    const closed = await waitForQuestions(env, questions => questions[4]?.layers.message.state === 'superseded');
    expect(closed.map(question => question.answer?.value)).toEqual(['yes', 'yes', 'yes', 'yes', 'ship it']);
    expect(closed.map(voidState)).toEqual(['pending', 'completed', 'completed', 'completed', undefined]);
    expect(closed[4]?.void_refusal).toBe('mail_scope_denied');

    await restart();
    prompt('continue');
    expect(readAskQuestionStore(env).store.questions).toEqual(closed);
    const delivery = await rpcOk(socketPath, supervisor(), { op: 'read_delivery' });
    expect((delivery.messages as { message_id: string; state: string }[]).map(({ message_id, state }) => [message_id, state])).toEqual([
      ['ask:q-wrong', 'queued'], ['ask:q-turn', 'superseded'], ['ask:q-acked', 'superseded'],
      ['ask:q-late', 'superseded'], ['ask:q-pane', 'superseded'],
    ]);
  });

  test('a new worker assignment cannot void the old assignment message and settles the question answered', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = readFileSync(paths.supervisorKeyPath, 'utf8').trim();
    seedHistoricalAssignment(paths.databasePath, {
      repository_id: 'repo',
      thread_id: ORCHESTRATOR_THREAD_ID,
      role: 'orchestrator',
      session_id: 'orchestrator-session',
    });
    const oldWorker = await rpcOk(paths.socketPath, supervisor, {
      op: 'register_assignment',
      repository_id: 'repo',
      thread_id: 'thread',
      role: 'worker',
      session_id: 'old-worker-session',
    });
    const oldEnv: NodeJS.ProcessEnv = { ...daemon.env, REPO_HARNESS_SEAT_MAILBOX_KEY: String(oldWorker.key) };
    takeSeatMailboxKey({ ...oldEnv });
    openAskQuestion({
      question_id: 'q-restart',
      boundary: 'ordinary',
      question: 'Ship this?',
      choices: CHOICES,
      repository_id: 'repo',
      env: oldEnv,
      mailbox: mailboxClientAskQuestionPort(oldEnv),
    });
    const newWorker = await rpcOk(paths.socketPath, supervisor, {
      op: 'register_assignment',
      repository_id: 'repo',
      thread_id: 'thread',
      role: 'worker',
      session_id: 'new-worker-session',
    });
    const newEnv: NodeJS.ProcessEnv = { ...daemon.env };
    takeSeatMailboxKey({ ...newEnv, [SEAT_MAILBOX_KEY_ENV]: String(newWorker.key) });
    const port = mailboxClientAskQuestionPort(newEnv);
    const answered = answerAskQuestionInPane({
      question_id: 'q-restart',
      answer: 'ship it',
      seat_role: 'worker',
      thread_id: 'thread',
      env: newEnv,
      mailbox: port,
    });
    expect(answered.outcome).toBe('answered');
    expect(answered.voided).toBe(false);
    expect(answered.question.void_refusal).toBe('mail_scope_denied');
    expect(answered.question.layers.actions.some(action => action.kind === 'void_request')).toBe(false);

    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'sent' };
    const recovered = recoverAskQuestions({ env: newEnv, mailbox: port, wake });
    expect(recovered[0]?.applied).toHaveLength(0);
    const stored = readAskQuestionStore(newEnv).store.questions.find(question => question.question_id === 'q-restart');
    expect(stored?.state).toBe('answered');
    expect(stored?.void_refusal).toBe('mail_scope_denied');
    expect(mailboxClientAskQuestionPort(newEnv).inspect({
      question: stored!,
      message_id: stored!.layers.message.message_id,
    })).toEqual({ status: 'unknown' });
  });
});
