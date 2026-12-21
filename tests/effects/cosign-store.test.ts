import { afterEach, expect, mock, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REVIEW_LAUNCH_LINE } from '../../src/core/board/acceptance-gate/review';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { cosignBodyDigest, createCosignRequest, type CosignAnswerV1 } from '../../src/core/review/cosign';
import { renderCosignTask } from '../../src/core/review/cosign-packet';
import {
  createCosignLaunch, readCosignLaunch, readCosignResult, recordCosignResult, type CosignLaunchV1,
} from '../../src/effects/review/cosign-store';
import { tmpWorkspace } from '../helpers/repo-fixture';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

const ref = (id: number, text: string) => ({
  url: 'https://github.com/o/r/pull/42#issuecomment-' + id, body_sha256: cosignBodyDigest(text),
});
const request = createCosignRequest({
  request_id: 'fb7c54c2-ed2c-4f3a-af49-cdd2d7c5604d',
  subject: {
    repository_id: '101', pr: 42, head_sha: 'a'.repeat(40), kind: 'scope_growth',
    scope: ['src/b.ts', 'src/a.ts'], decision: ref(1, 'Include both files.'), evidence: [ref(2, 'Both tests passed.')],
  },
  initiator: { harness: 'codex', session_id: 'orchestrator', actual_model: 'gpt-6' }, review: { mode: 'standalone' },
});
const live = request.subject;
const marker = REVIEW_LAUNCH_LINE + '6c82d287-41ae-4347-aeea-9c41cd7c9908';
const launch: CosignLaunchV1 = {
  request, parent: 10, parent_repository: 'o/r', seat: 'gatekeeper-light', host: 'claude',
  launch: renderCosignTask(request) + marker,
};
const signer = { harness: 'claude', session_id: 'gate', actual_model: 'claude-opus-4-6' } as const;
const answer: CosignAnswerV1 = {
  protocol: 1, kind: 'repo-harness-cosign-answer', request_id: request.request_id,
  subject_sha256: request.subject_sha256, verdict: 'REJECTED', reason: 'Scope exceeds the request.',
};
const observed = { signer, answer, matching_prompts: 1 };
const code = (code: string) => expect.objectContaining({ code });

function fixture() {
  const home = tmpWorkspace('cosign-store');
  homes.push(home);
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'state') };
  const directory = join(env.REPO_HARNESS_HOME, 'board', 'cosign');
  const base = join(directory, '101-42-' + request.subject_sha256.slice('sha256:'.length));
  return { home, env, directory, launchPath: base + '.launch.json', resultPath: base + '.result.json' };
}

test('a caller that loses its grant during the build creates no reservation and no result', () => {
  const { env, launchPath, resultPath } = fixture();
  const revoked = () => { throw new Error('caller_unverified'); };
  expect(() => createCosignLaunch(env, launch, revoked)).toThrow('caller_unverified');
  expect(existsSync(launchPath)).toBe(false);
  createCosignLaunch(env, launch, () => {});
  const observe = mock(() => observed);
  expect(() => recordCosignResult(env, live, observe, revoked)).toThrow('caller_unverified');
  expect(observe).toHaveBeenCalledTimes(1);
  expect(existsSync(resultPath)).toBe(false);
});

test('reserves the canonical live subject once, including after an uncertain submission', () => {
  const { env, directory } = fixture();
  const observe = mock(() => observed);
  expect(readCosignLaunch(env, live)).toBeNull();
  expect(readCosignResult(env, live, observe)).toEqual({ status: 'missing' });
  expect(existsSync(directory)).toBe(false);
  expect(() => recordCosignResult(env, live, observe, () => {})).toThrow(code('launch_missing'));
  expect(createCosignLaunch(env, launch, () => {})).toEqual(launch);
  const retry = { ...request, request_id: crypto.randomUUID() };
  const another = { ...launch, parent: 11, request: retry, launch: renderCosignTask(retry) + marker };
  expect(() => createCosignLaunch(env, another, () => {})).toThrow(code('duplicate_launch'));
  expect(readCosignLaunch(env, { ...live, scope: [...live.scope].reverse() })).toEqual(launch);
  expect(readCosignResult(env, live, observe)).toEqual({ status: 'in_progress' });
  expect(observe).not.toHaveBeenCalled();
});

for (const verdict of ['COSIGNED', 'REJECTED'] as const) {
  test(verdict + ' is immutable and needs fresh session evidence on every read', () => {
    const { env, launchPath, resultPath } = fixture();
    const observation = { ...observed, answer: { ...answer, verdict } };
    const observe = mock((stored: CosignLaunchV1) => {
      expect(stored).toEqual(launch);
      return observation;
    });
    createCosignLaunch(env, launch, () => {});
    const receipt = recordCosignResult(env, live, observe, () => {});
    expect(receipt.answer).toEqual(observation.answer);
    expect(JSON.parse(readFileSync(launchPath, 'utf8'))).toEqual(launch);
    expect(JSON.parse(readFileSync(resultPath, 'utf8'))).toEqual(receipt);
    expect(() => createCosignLaunch(env, launch, () => {})).toThrow(code('duplicate_launch'));
    expect(() => recordCosignResult(env, live, observe, () => {})).toThrow(code('duplicate_result'));
    expect(readCosignResult(env, live, observe)).toEqual({ status: 'completed', receipt });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenNthCalledWith(1, launch);
    expect(observe).toHaveBeenNthCalledWith(2, launch, signer.session_id);
    expect(() => readCosignResult(env, live, () => { throw new Error('unavailable'); })).toThrow();
    expect(() => readCosignResult(env, live, () => ({ ...observation, signer: { ...signer, session_id: 'other' } }))).toThrow();
  });
}

test('a changed proposal selects no old result and a misplaced launch fails closed', () => {
  const { env, launchPath } = fixture();
  createCosignLaunch(env, launch, () => {});
  recordCosignResult(env, live, () => observed, () => {});
  const observe = mock(() => observed);
  const changed = { ...live, evidence: [ref(2, 'One test failed.')] };
  expect(readCosignResult(env, changed, observe)).toEqual({ status: 'missing' });
  expect(() => recordCosignResult(env, changed, observe, () => {})).toThrow(code('launch_missing'));
  const different = createCosignRequest({
    request_id: crypto.randomUUID(), subject: changed, review: request.review, initiator: request.initiator,
  });
  writeFileSync(launchPath, JSON.stringify({ ...launch, request: different, launch: renderCosignTask(different) + marker }) + '\n');
  expect(() => readCosignResult(env, live, observe)).toThrow(code('stale_launch'));
  expect(observe).not.toHaveBeenCalled();
});

test('only the claimed session id reaches replay and the stored signer still needs independent proof', () => {
  const { env, resultPath } = fixture();
  createCosignLaunch(env, launch, () => {});
  const receipt = recordCosignResult(env, live, () => observed, () => {});
  const replay = mock(() => observed);
  const replaceId = (session_id: unknown) => writeFileSync(resultPath,
    JSON.stringify({ ...receipt, signer: { ...signer, session_id } }) + '\n');
  replaceId(null);
  expect(() => readCosignResult(env, live, replay)).toThrow(code('invalid_record'));
  expect(replay).not.toHaveBeenCalled();
  replaceId('other');
  expect(() => readCosignResult(env, live, replay)).toThrow();
  expect(replay).toHaveBeenCalledWith(launch, 'other');
});

test('the store rejects invalid launch metadata and path inputs before creating state', () => {
  const { env, directory } = fixture();
  for (const change of [
    { host: 'agy' }, { seat: 'worker' }, { parent: 0 }, { parent_repository: 'o' }, { transcriptPath: 'elsewhere' },
    { review_packet_sha256: sha256Prefixed('unexpected') }, { launch: 'RECEIPT-JSON\n' + launch.launch },
    { launch: marker }, { launch: launch.launch + '\nmore' }, { launch: launch.launch + marker },
    { launch: '界'.repeat(11_000) + marker }, { launch: 'task\0' + marker },
    { request: { ...request, subject_sha256: '../wrong' } },
  ]) expect(() => createCosignLaunch(env, { ...launch, ...change } as CosignLaunchV1, () => {})).toThrow();
  expect(() => readCosignLaunch(env, { ...live, repository_id: '../outside' })).toThrow();
  expect(existsSync(directory)).toBe(false);
});

test('a different host or ambiguous session cannot complete a launch, and a flipped receipt cannot prove itself', () => {
  const { env, resultPath } = fixture();
  createCosignLaunch(env, launch, () => {});
  const wrongHost = () => ({ ...observed, signer: { ...signer, harness: 'pi' as const } });
  expect(() => recordCosignResult(env, live, wrongHost, () => {})).toThrow(code('host_mismatch'));
  expect(() => recordCosignResult(env, live, () => ({ ...observed, matching_prompts: 2 }), () => {})).toThrow();
  expect(existsSync(resultPath)).toBe(false);
  const receipt = recordCosignResult(env, live, () => observed, () => {});
  const flipped = { ...receipt, answer: { ...answer, verdict: 'COSIGNED' } };
  writeFileSync(resultPath, JSON.stringify(flipped) + '\n');
  expect(() => readCosignResult(env, live, () => observed)).toThrow();
  expect(() => recordCosignResult(env, live, () => observed, () => {})).toThrow(code('duplicate_result'));
  const ambiguous = JSON.stringify(receipt).replace('"verdict":', '"verdict":"COSIGNED","verdict":');
  writeFileSync(resultPath, ambiguous + '\n');
  expect(() => readCosignResult(env, live, () => observed)).toThrow(code('invalid_record'));
  writeFileSync(resultPath, Buffer.alloc(256 * 1024 + 1));
  expect(() => readCosignResult(env, live, () => observed)).toThrow(code('invalid_record'));
});

test('a partial launch and an orphan completion both block a new start without losing bytes', () => {
  const { env, directory, launchPath, resultPath } = fixture();
  mkdirSync(directory, { recursive: true });
  writeFileSync(launchPath, '{"request":');
  expect(() => readCosignLaunch(env, live)).toThrow(code('invalid_record'));
  expect(() => createCosignLaunch(env, launch, () => {})).toThrow(code('duplicate_launch'));
  renameSync(launchPath, resultPath);
  expect(() => readCosignResult(env, live, () => observed)).toThrow(code('invalid_record'));
  expect(() => createCosignLaunch(env, launch, () => {})).toThrow(code('invalid_record'));
  expect(readFileSync(resultPath, 'utf8')).toBe('{"request":');
  expect(existsSync(launchPath)).toBe(false);
});

test('refuses a linked board ancestor, a linked launch and a hard-linked result inside the fixture', () => {
  const { home, env, launchPath, resultPath } = fixture();
  const other = join(home, 'other');
  mkdirSync(other);
  symlinkSync(other, env.REPO_HARNESS_HOME, 'junction');
  expect(() => createCosignLaunch(env, launch, () => {})).toThrow(code('unsafe_path'));
  expect(() => readCosignLaunch(env, live)).toThrow(code('unsafe_path'));
  expect(existsSync(join(other, 'board'))).toBe(false);
  renameSync(env.REPO_HARNESS_HOME, join(home, 'old-link'));
  createCosignLaunch(env, launch, () => {});
  const archived = join(other, 'archived');
  renameSync(launchPath, archived);
  symlinkSync(archived, launchPath, 'file');
  expect(() => recordCosignResult(env, live, () => observed, () => {})).toThrow(code('unsafe_path'));
  renameSync(launchPath, join(other, 'linked'));
  renameSync(archived, launchPath);
  recordCosignResult(env, live, () => observed, () => {});
  linkSync(resultPath, archived);
  expect(() => readCosignResult(env, live, () => observed)).toThrow(code('unsafe_path'));
});
