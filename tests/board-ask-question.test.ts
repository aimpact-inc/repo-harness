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
import { type MailboxMessageState } from '../src/core/board/mailbox';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';
import { buildAskCommand } from '../src/cli/commands/board/ask';
import { runMailboxInbox } from '../src/cli/hook/mailbox-inbox';
import { buildProgram } from '../src/cli/index';
import { seedHistoricalAssignment } from './helpers/mailbox-service-fixture';
import { MailboxStore } from '../src/effects/board/mailbox-store';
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
    if (!auth.ok) return auth;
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

function fakeWake(): AskQuestionWakePortV1 & { wake: ReturnType<AskQuestionWakePortV1['inspect']> } {
  const state = {
    wake: { status: 'observed', state: 'pending' } as ReturnType<AskQuestionWakePortV1['inspect']>,
    inspect() {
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
      question_id: 'q-crash-send', delivery: 'pm_inbox',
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
      question_id: 'q-crash-present', delivery: 'pm_inbox',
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
      question_id: 'q-evidence', delivery: 'pm_inbox',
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

  test('an explicit unknown wake on a stored logical question is never replayed without confirmation', () => {
    const question = createAskQuestion({
      question_id: 'q-unknown-wake', delivery: 'pm_inbox', repository_id: '42', thread_id: 'issue:9',
      issue: 9, question: 'Ship this?', boundary: 'ordinary', choices: CHOICES,
      created_at: '2026-12-19T00:00:00.000Z',
    });
    const uncertain: AskQuestionV1 = {
      ...question, layers: { ...question.layers,
        wake: { ...question.layers.wake, submission_unknown: true },
        actions: [{ ...question.layers.actions[0]!, state: 'outcome_unknown' }],
      },
    };
    const result = planAskQuestionRecovery(uncertain, {
      message: { status: 'absent' }, wake: { status: 'unknown' }, action_evidence: {},
    });
    expect(result.effects).toEqual([]);
    expect(result.question.layers.wake).toEqual(uncertain.layers.wake);
    const reportNotRun = planAskQuestionRecovery(uncertain, {
      message: { status: 'unknown' }, wake: { status: 'unknown' },
      action_evidence: { [uncertain.layers.actions[0]!.action_id]: { source: 'run_state', result: 'not_run' } },
    });
    expect(reportNotRun.effects).toEqual([]);
    expect(reportNotRun.question.layers.wake.submission_unknown).toBe(true);
  });

  test('an open question re-mails after a mailbox cleanup with the same message id', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    openAskQuestion({
      question_id: 'q-cleanup', delivery: 'pm_inbox',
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

  test('historical native reports are never recreated, resent or assigned a successor', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    const original = openAskQuestion({
      env, mailbox, repository_id: '42', question_id: 'q-old', boundary: 'ordinary', question: 'Which path?',
    });
    const wake = fakeWake();
    for (const message of [
      { status: 'observed', state: 'superseded' },
      { status: 'absent' },
      { status: 'unknown' },
    ] as const) {
      mailbox.message = message;
      const result = recoverAskQuestions({ env, mailbox, wake })[0]!;
      expect(result.applied).toEqual([]);
      expect(result.question.state).toBe('open');
      expect(result.question.layers.message.message_id).toBe(original.layers.message.message_id);
      expect(result.question.layers.wake.wake_id).toBe(original.layers.wake.wake_id);
    }
    expect(mailbox.sends).toHaveLength(1);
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

  test('historical wake receipts can be observed without rechecking or replacing the old delivery', () => {
    const env = tempEnv();
    const mailbox = fakeMailbox();
    const question = openAskQuestion({
      question_id: 'q-wake', boundary: 'ordinary', question: 'Ship this?', choices: CHOICES,
      repository_id: '42', env, mailbox,
    });
    const wake = fakeWake();
    wake.wake = { status: 'observed', state: 'pending' };
    expect(recoverAskQuestions({ env, mailbox, wake })[0]?.applied).toEqual([]);
    wake.wake = { status: 'observed', state: 'sent' };
    expect(recoverAskQuestions({ env, mailbox, wake })[0]?.applied).toEqual([]);
    expect(readAskQuestionStore(env).store.questions[0]?.layers.wake).toEqual({ ...question.layers.wake, state: 'sent' });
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

  test('real daemon recovers a logical PM report after unavailable route and lost receipt, without a new native wake', async () => {
    const daemon = makeDaemon();
    await daemon.start(60_000);
    const { env } = daemon;
    const paths = mailboxServicePaths(env);
    const supervisor = readFileSync(paths.supervisorKeyPath, 'utf8').trim();
    const worker = await rpcOk(paths.socketPath, supervisor, {
      op: 'register_assignment', repository_id: '42', role: 'worker', thread_id: 'issue:9', session_id: 'worker',
    });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: String(worker.key) });
    const port = mailboxClientAskQuestionPort(env);
    const ask = (question_id: string, mailbox = port, boundary: QuestionBoundaryV1 = 'ordinary') => openAskQuestion({
      env, mailbox, question_id, delivery: 'pm_inbox', question: 'Which path?', repository_id: '42', boundary, choices: CHOICES,
    });
    expect(() => ask('pending')).toThrow(AskQuestionError);
    expect(readAskQuestionStore(env).store.questions[0]?.layers.actions[0]?.state).toBe('pending');
    const store = new MailboxStore(paths.databasePath);
    try {
      expect(store.activatePmInbox({ repository_id: '42', repo_key: 'root' })).toBe(true);
    } finally { store.close(); }
    expect(recoverAskQuestions({ env, mailbox: port, question_ids: ['pending'] })[0]?.applied).toEqual(['send_question']);
    expect(() => ask('lost', { ...port, send(input) {
      expect(port.send(input)).toMatchObject({ status: 'ok' });
      return { status: 'unknown', error: 'mailbox_client_timeout' };
    }})).toThrow(AskQuestionError);
    expect(readAskQuestionStore(env).store.questions[1]?.layers.actions[0]?.state).toBe('outcome_unknown');
    await daemon.stop();
    await daemon.start(60_000);
    const current = mailboxClientAskQuestionPort(env);
    const changed = recoverAskQuestions({ env, mailbox: current, question_ids: ['lost'] })[0]!;
    expect(changed.applied).toEqual([]);
    expect(changed.question.layers.actions[0]?.state).toBe('completed');
    const restricted = ask('restricted', current, 'release');
    expect(() => answerAskQuestionInPane({
      env, mailbox: current, question_id: restricted.question_id, seat_role: 'worker', thread_id: 'issue:9', answer: 'yes',
    })).toThrow(AskQuestionError);
    const readStore = new MailboxStore(paths.databasePath);
    try {
      expect(readStore.findPmMessage('ask:pending')).not.toBeNull();
      expect(readStore.findPmMessage('ask:lost')).not.toBeNull();
      expect(readStore.findPmMessage('ask:restricted')).not.toBeNull();
      expect(readStore.listWakes()).toEqual([]);
    } finally { readStore.close(); }
  });

  test('real daemon preserves old receipt but rejects a new legacy report before any delivery', async () => {
    const daemon = makeDaemon();
    await daemon.start(60_000);
    const { env } = daemon;
    const paths = mailboxServicePaths(env);
    const supervisor = readFileSync(paths.supervisorKeyPath, 'utf8').trim();
    const old = seedHistoricalAssignment(paths.databasePath, { repository_id: '42', role: 'orchestrator', thread_id: 'orchestrator', session_id: 'retired' });
    const worker = seedHistoricalAssignment(paths.databasePath, { repository_id: '42', role: 'worker', thread_id: 'issue:9', session_id: 'worker' });
    const history = new MailboxStore(paths.databasePath);
    try {
      history.insertMessage({ message_id: 'historical-report', sender_assignment_id: worker.assignment.assignment_id,
        sender_session_id: worker.assignment.session_id, recipient: old.assignment, purpose: 'report', body: 'old bytes', created_at: '2026-12-19T00:00:00.000Z' });
    } finally { history.close(); }
    const denied = await rpc(paths.socketPath, worker.key, {
      op: 'send', message_id: 'new-report', recipient: { repository_id: '42', role: 'orchestrator', thread_id: 'orchestrator' }, purpose: 'report', body: 'new',
    });
    expect(denied).toMatchObject({ ok: false, error: 'mail_scope_denied' });
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: worker.key });
    expect(mailboxClientAskQuestionPort(env).send({ question: baseQuestion(), message_id: 'ask:q-base', body: 'new' }))
      .toEqual({ status: 'explicit_failure', error: 'mail_scope_denied' });
    expect(await rpc(paths.socketPath, old.key, { op: 'read', message_id: 'historical-report' })).toMatchObject({ ok:false,error:'mail_caller_unbound' });
    const facts = new MailboxStore(paths.databasePath);
    try {
      expect(facts.findMessage('historical-report')).toMatchObject({ body: 'old bytes' });
      expect(facts.findMessage('new-report')).toBeNull();
      expect(facts.findMessage('ask:q-base')).toBeNull();
    } finally { facts.close(); }
    expect(supervisor).toBeTruthy();
  });
});
