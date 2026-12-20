import { afterEach, describe, expect, spyOn, test } from 'bun:test';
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
import { startOperatorServer, type OperatorServerHandle } from '../../src/effects/operator/server';
import { OPERATOR_WRITE_TOKEN_HEADER } from '../../src/effects/operator/write-channel';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { takeSeatMailboxKey } from '../../src/effects/seat-mailbox-key';
import { git, registeredReposFixture, writeRegistry } from '../helpers/registered-repos';
import { tmpWorkspace, writeShellExecutableFixture } from '../helpers/repo-fixture';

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
    acknowledgeRequest: () => ({ status: 'ok', message_state: 'acknowledged' }),
    inspect: () => ({ status: 'observed', state: 'queued' }),
    callerThread: () => ({ status: 'ok', repository_id: repositoryId, thread_id: 'issue:9' }),
  };
}

async function harness(origin = ORIGIN) {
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
  const server = await startOperatorServer({ port: 0, env, board_cache: { seats: PENDING, board: PENDING, parents: PENDING } });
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
  return { env, server, id, ask, stored, setOrigin, setGithubId, listed, lookups };
}

async function post(server: OperatorServerHandle, repositoryId: string, fields: object, token = server.write_token) {
  const response = await fetch(`${server.url}${questionAnswersRoutePath(repositoryId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [OPERATOR_WRITE_TOKEN_HEADER]: token },
    body: JSON.stringify({ request_id: randomUUID(), ...fields }),
  });
  return { status: response.status, body: await response.json() as { readonly error?: { readonly code: string } } };
}

describe('operator question cards', () => {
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
    const { env, server, id, ask, stored } = await harness();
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
