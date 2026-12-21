import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import * as boardReview from '../../src/core/board/acceptance-gate/review';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { createCosignRequest } from '../../src/core/review/cosign';
import type { CosignReviewV1 } from '../../src/core/review/cosign-mode';
import { cosignInputRelativePath, isCosignLaunch, renderCosignInput } from '../../src/core/review/cosign-packet';
import { prepareCosignLaunch, verifyCosignInput, type PrepareCosignLaunchInput } from '../../src/effects/review/cosign-prepare';
import { readCosignLaunch } from '../../src/effects/review/cosign-store';
import { tmpWorkspace } from '../helpers/repo-fixture';
import { fixtureGit } from '../helpers/module-repository';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const url = (id: number) => `https://github.com/o/r/pull/42#issuecomment-${id}`;
const code = (value: string) => expect.objectContaining({ code: value });
const seatArgv = ['claude', '--model', 'opus'];
const DECISION = 'Include the private follow-up file.';
const EVIDENCE = 'Both focused tests passed.';
const citedEvidence = (proof: string) => `Joint decision (orchestrator + gatekeeper): Include the requested scope.\n${proof}`;

function resolve(head_sha: string, evidence = EVIDENCE) {
  const live = (id: number, body: string) => ({
    url: url(id), body, author_association: 'MEMBER', author_login: 'owner', performed_via_github_app: null, created_at: '2026-12-20T00:00:00Z',
  });
  const body = serializeCosignProposal({ head_sha, kind: 'scope_growth', decision: DECISION, scope: ['src/a.ts'], evidence: [url(2)] });
  return resolveCosignProposal({
    repository: 'o/r', repository_id: '101', pr: 42, head_sha, decision_url: url(1), writer: () => true,
    page: { truncated: false, comments: [live(1, body), live(2, citedEvidence(evidence))] },
  });
}

function fixture(review: CosignReviewV1 = { mode: 'standalone' }) {
  const root = tmpWorkspace('cosign-prepare');
  roots.push(root);
  const primary = join(root, 'primary');
  const worktree = join(root, 'linked');
  mkdirSync(primary);
  fixtureGit(primary, ['init', '-b', 'main']);
  fixtureGit(primary, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init']);
  fixtureGit(primary, ['worktree', 'add', '-b', 'topic', worktree]);
  const env = { HOME: join(root, 'home'), REPO_HARNESS_HOME: join(root, 'home', 'state') };
  const head = fixtureGit(worktree, ['rev-parse', 'HEAD']).trim();
  const proposal = resolve(head);
  const request = createCosignRequest({
    request_id: 'c58f6bdd-e25a-4b26-bdea-1fe796a386d6', subject: proposal.subject, review,
    initiator: { harness: 'codex', session_id: 'orchestrator', actual_model: 'gpt-6' },
  });
  const input: PrepareCosignLaunchInput = {
    env, worktreePath: worktree, parent: 10, parent_repository: 'o/r', request, proposal, seat: 'gatekeeper-light', host: 'claude', seatArgv, authorize: () => {},
  };
  const path = join(worktree, cosignInputRelativePath(request));
  /** A refusal before the writes leaves neither the private file nor any store state. */
  const refusesUnwritten = (changed: Partial<PrepareCosignLaunchInput>, expected?: unknown) => {
    expect(() => prepareCosignLaunch({ ...input, ...changed })).toThrow(expected as Error);
    expect(existsSync(join(worktree, '.repo-harness'))).toBe(false);
    expect(existsSync(env.HOME)).toBe(false);
  };
  return { primary, worktree, env, head, proposal, request, input, path, refusesUnwritten };
}

test('stores the decision text in one private file and reserves the exact prompt of the returned argv', () => {
  const { primary, worktree, env, proposal, request, input, path } = fixture();
  const prepared = prepareCosignLaunch(input);
  expect(prepared.input).toEqual({ worktree, path, relative_path: cosignInputRelativePath(request) });
  expect(readFileSync(path, 'utf8')).toBe(renderCosignInput(request, proposal));
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  for (const checkout of [primary, worktree]) expect(fixtureGit(checkout, ['status', '--porcelain'])).toBe('');
  const { launch } = prepared.reservation;
  expect(prepared.argv.at(-1)).toBe(launch);
  expect(isCosignLaunch(request, launch, boardReview)).toBe(true);
  for (const text of [DECISION, EVIDENCE]) expect(prepared.argv.join('\n')).not.toContain(text);
  expect(prepared.reservation).toEqual({ request, launch, seat: 'gatekeeper-light', host: 'claude', parent: 10, parent_repository: 'o/r' });
  expect(readCosignLaunch(env, proposal.subject)).toEqual(prepared.reservation);
});

test('refuses another head, a subdirectory and a changed proposal before any write', () => {
  const { worktree, head, request, refusesUnwritten } = fixture();
  refusesUnwritten({ proposal: resolve(head, 'One test failed.') });
  refusesUnwritten({ worktreePath: join(worktree, 'absent') }, code('worktree_unverified'));
  const nested = join(worktree, 'nested');
  mkdirSync(nested);
  refusesUnwritten({ worktreePath: nested }, code('worktree_unverified'));
  const other = resolve('b'.repeat(40));
  const { request_id, initiator, review } = request;
  refusesUnwritten({ proposal: other, request: createCosignRequest({ request_id, initiator, review, subject: other.subject }) }, code('head_mismatch'));
});

test('a combined launch accepts only the original review packet of the same seat', () => {
  const review = { mode: 'combined', review_started: false, writer_model: 'gemini-4' } as const;
  const { head, request, input, refusesUnwritten } = fixture(review);
  const start = { seat: 'gatekeeper', reviewer_family: 'anthropic', delta_from: null } as const;
  const packet = boardReview.reviewPacket({
    action: 'start', pr: 42, head_ref: 'topic', head_sha: head, round: 1, tier: 'high',
    seats: [start], writer_models: [review.writer_model], writer_family: 'google',
  }, start, 'claude');
  refusesUnwritten({});
  refusesUnwritten({ reviewPacket: packet.replace('PR #42', 'PR #43') }, code('prompt_mismatch'));
  for (const seat of ['reviewer', 'gatekeeper-light'] as const) refusesUnwritten({ reviewPacket: packet, seat }, code('seat_mismatch'));
  const { reservation } = prepareCosignLaunch({ ...input, seat: 'gatekeeper', reviewPacket: packet });
  const { launch } = reservation;
  expect(isCosignLaunch(request, launch, boardReview, packet)).toBe(true);
  expect(readCosignLaunch(input.env, request.subject)).toEqual({
    request, seat: 'gatekeeper', host: input.host, parent: input.parent, parent_repository: input.parent_repository, launch, review_packet_sha256: sha256Prefixed(packet),
  });
});

test('never replaces an existing file, even one with the same text, and then reserves nothing', () => {
  const { env, proposal, request, input, path } = fixture();
  mkdirSync(dirname(path), { recursive: true });
  for (const text of ['user notes\n', renderCosignInput(request, proposal)]) {
    writeFileSync(path, text);
    expect(() => prepareCosignLaunch(input)).toThrow('refusing to overwrite');
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(readCosignLaunch(env, proposal.subject)).toBeNull();
  }
});

test('a caller that lost its grant writes no private input and no reservation', () => {
  const { env, proposal, input, path } = fixture();
  expect(() => prepareCosignLaunch({ ...input, authorize: () => { throw new Error('caller_unverified'); } })).toThrow('caller_unverified');
  expect(existsSync(path)).toBe(false);
  expect(readCosignLaunch(env, proposal.subject)).toBeNull();
});

test('a stored or unreadable reservation blocks another launch and adds no private file', () => {
  const { worktree, env, request, input } = fixture();
  prepareCosignLaunch(input);
  const { subject, initiator, review } = request;
  const retry = createCosignRequest({ request_id: 'd58f6bdd-e25a-4b26-bdea-1fe796a386d6', subject, initiator, review });
  const refuses = (expected: string) => {
    expect(() => prepareCosignLaunch({ ...input, request: retry })).toThrow(code(expected));
    expect(existsSync(join(worktree, cosignInputRelativePath(retry)))).toBe(false);
  };
  refuses('already_reserved');
  const record = join(env.REPO_HARNESS_HOME, 'board', 'cosign', `101-42-${request.subject_sha256.slice('sha256:'.length)}.launch.json`);
  writeFileSync(record, '{"request":');
  refuses('invalid_record');
});

test('replay accepts only the untouched private file that matches the live proposal', () => {
  const { worktree, head, proposal, request, input, path } = fixture();
  const verify = (live = proposal) => verifyCosignInput(worktree, request, live);
  expect(() => verify()).toThrow('missing or unsafe');
  expect(existsSync(path)).toBe(false);
  prepareCosignLaunch(input);
  expect(() => verify()).not.toThrow();
  expect(() => verify(resolve(head, 'One test failed.'))).toThrow('live subject changed');
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace('passed', 'failed'));
  expect(() => verify()).toThrow(code('input_changed'));
  writeFileSync(path, text + 'more\n');
  expect(() => verify()).toThrow('missing or unsafe');
  writeFileSync(path, text);
  expect(() => verify()).not.toThrow();
  if (process.platform !== 'win32') {
    chmodSync(path, 0o644);
    expect(() => verify()).toThrow('missing or unsafe');
    chmodSync(path, 0o600);
  }
  const copy = join(worktree, 'copy.md');
  linkSync(path, copy);
  expect(() => verify()).toThrow('missing or unsafe');
  renameSync(path, join(worktree, 'moved.md'));
  symlinkSync(copy, path, 'file');
  expect(() => verify()).toThrow('missing or unsafe');
});
