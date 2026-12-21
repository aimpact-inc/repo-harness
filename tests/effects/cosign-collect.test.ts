import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seatLabels } from '../../src/cli/commands/seats-labels';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { reviewPacket } from '../../src/core/board/acceptance-gate/review';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { createCosignRequest, type CosignAnswerV1 } from '../../src/core/review/cosign';
import { cosignRequestDigest } from '../../src/core/review/cosign-packet';
import { validateReviewPublishReceipt } from '../../src/core/review/review-publish';
import { collectCosign, CosignSeatWorkingError, replayCosign } from '../../src/effects/review/cosign-collect';
import * as preparation from '../../src/effects/review/cosign-prepare';
import type { CosignLaunchV1 } from '../../src/effects/review/cosign-store';
import * as account from '../../src/effects/runtime/os-account-home';
import type { HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { fixtureCommit, fixtureGit } from '../helpers/module-repository';
import { tmpWorkspace } from '../helpers/repo-fixture';

let home: string;
let restore: () => void;
beforeEach(() => {
  home = tmpWorkspace('cosign-collect');
  const accountHome = spyOn(account, 'osAccountHome').mockReturnValue(home);
  const overrides = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR'];
  const previous = overrides.map(key => process.env[key]);
  for (const key of overrides) delete process.env[key];
  restore = () => {
    accountHome.mockRestore();
    overrides.forEach((key, i) => { if (previous[i] !== undefined) process.env[key] = previous[i]; });
  };
});
afterEach(() => {
  restore();
  rmSync(home, { recursive: true, force: true });
});

const pr = 42, parent = 10, parent_repository = 'o/r', repository_id = '101';
const start = { seat: 'gatekeeper', reviewer_family: 'anthropic', delta_from: null } as const;

const citedEvidence = (proof: string) => `Joint decision (orchestrator + gatekeeper): Include the requested scope.\n${proof}`;

function live(head_sha: string, proof = 'Tests passed.') {
  const comment = (id: number, body: string) => ({
    url: 'https://github.com/o/r/pull/42#issuecomment-' + id, body,
    created_at: '2026-12-20T00:00:00Z', author_association: 'MEMBER', author_login: 'owner', performed_via_github_app: null,
  });
  const evidence = comment(2, citedEvidence(proof));
  const decision = comment(1, serializeCosignProposal({
    head_sha, kind: 'scope_growth', decision: 'Include the parser.', scope: ['src/parser.ts'], evidence: [evidence.url],
  }));
  return resolveCosignProposal({
    repository: 'o/r', repository_id, pr, head_sha, decision_url: decision.url, writer: () => true,
    page: { truncated: false, comments: [decision, evidence] },
  });
}

function fixture(options: { combined?: boolean; seat?: CosignLaunchV1['seat']; wrongDigest?: boolean } = {}) {
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'state') };
  const worktree = join(home, 'worktree');
  mkdirSync(worktree);
  fixtureGit(worktree, ['init', '-q', '-b', 'topic']);
  writeFileSync(join(worktree, '.gitignore'), '.repo-harness/\n');
  const head_sha = fixtureCommit(worktree);
  const proposal = live(head_sha);
  const request = createCosignRequest({
    request_id: crypto.randomUUID(), subject: proposal.subject,
    initiator: { harness: 'codex', session_id: 'orch', actual_model: 'gpt-6' },
    review: options.combined ? { mode: 'combined', review_started: false, writer_model: 'gemini-4' } : { mode: 'standalone' },
  });
  const seat = options.seat ?? start.seat;
  const packet = options.combined ? reviewPacket({
    action: 'start', pr, head_ref: 'topic', head_sha, round: 1, tier: 'high',
    base_ref: 'main', base_sha: 'b'.repeat(40),
    seats: [start], writer_models: ['gemini-4'], writer_family: 'google',
  }, start, 'claude', { status: 'observed', threads: [] }) : undefined;
  const { argv: preparedArgv, reservation, input: privateInput } = preparation.prepareCosignLaunch({
    env, worktreePath: worktree, proposal, request, parent, parent_repository, seat, host: 'claude', seatArgv: ['claude'], reviewPacket: packet, authorize: () => {},
  });
  const tamper = (changes: Partial<CosignLaunchV1>) => {
    const filename = [repository_id, pr, request.subject_sha256.slice('sha256:'.length)].join('-') + '.launch.json';
    writeFileSync(join(env.REPO_HARNESS_HOME, 'board', 'cosign', filename), JSON.stringify({ ...reservation, ...changes }) + '\n');
  };
  const argv = [...preparedArgv];
  if (options.wrongDigest) {
    const other = cosignRequestDigest({ ...request, initiator: { ...request.initiator, session_id: 'other' } });
    const altered = reservation.launch.replace(cosignRequestDigest(request), other);
    tamper({ launch: altered });
    argv[argv.length - 1] = altered;
  }
  const launch = argv.at(-1)!;
  const labels = seatLabels(seat, {
    repositoryId: repository_id, pr: String(pr),
    ...(options.combined ? { parent: String(parent) } : { cosignRequestId: request.request_id }),
  })!;
  const terminal: HcTerminal = {
    address: 't9', state: 'live', name: null, turn: 1, status: { state: 'done', app: 'claude-code' },
    labels, cwd: worktree, argv, pid: 1, reason: null,
    foreground: { pid: 2, name: 'claude', argv: ['claude', '--', launch], cwd: worktree },
  };
  const replay = { env, worktree, parent, parent_repository, proposal };
  const input = { ...replay, terminalAddress: terminal.address, terminal, authorize: () => {} };
  const answer: CosignAnswerV1 = {
    protocol: 1, kind: 'repo-harness-cosign-answer', request_id: request.request_id, subject_sha256: request.subject_sha256,
    verdict: options.combined ? 'REJECTED' : 'COSIGNED', reason: 'Checked the proposed scope.',
  };
  const ordinary = packet && validateReviewPublishReceipt({
    protocol: 3, kind: 'repo-harness-review-publish-receipt', round: 1, subject_sha: head_sha, risk_tier: 'high',
    reviewer: { harness: 'claude', actual_model: 'claude-opus-4-6' }, model_relation: 'different-family',
    verdict: 'PASS', summary: 'No findings.', findings: [], confirmed_fixed: [],
  });
  const output = 'COSIGN-JSON\n' + JSON.stringify(answer) + (ordinary ? '\nRECEIPT-JSON\n' + JSON.stringify(ordinary) : '');
  const directory = join(home, '.claude', 'projects', worktree.replace(/[^A-Za-z0-9]/gu, '-'));
  mkdirSync(directory, { recursive: true });
  const write = (text = output, model = 'claude-opus-4-6', sessionId = 'gate', extraTurn = false) => {
    const messages = [{ role: 'user', content: launch }, { role: 'assistant', model, content: [{ type: 'text', text }] }];
    if (extraTurn) messages.push({ role: 'user', content: 'Change the decision.' });
    writeFileSync(join(directory, sessionId + '.jsonl'), messages.map(message =>
      JSON.stringify({ type: message.role, cwd: worktree, sessionId, message })).join('\n') + '\n');
  };
  write();
  return { input, replay, answer, directory, write, output, launch, packet, tamper, path: privateInput.path };
}

test('standalone records one observed signer and rechecks the live input after the terminal closes', () => {
  const { input, replay, answer, path } = fixture({ seat: 'gatekeeper-light' });
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  const original = readFileSync(path, 'utf8');
  const altered = original.replace('Tests passed.', 'Tests failed.');
  const changed = expect.objectContaining({ code: 'input_changed' });
  expect(replayCosign(replay)).toEqual({ status: 'in_progress' });
  writeFileSync(path, altered);
  expect(() => collectCosign(input)).toThrow(changed);
  writeFileSync(path, original);
  const verify = spyOn(preparation, 'verifyCosignInput');
  try {
    const receipt = collectCosign(input);
    expect(receipt.signer).toEqual({ harness: 'claude', session_id: 'gate', actual_model: 'claude-opus-4-6' });
    expect(receipt.answer).toEqual(answer);
    expect(replayCosign(replay)).toEqual({ status: 'completed', receipt });
    expect(verify).toHaveBeenCalledTimes(2);
  } finally { verify.mockRestore(); }
  writeFileSync(path, altered);
  expect(() => replayCosign(replay)).toThrow(changed);
  writeFileSync(path, original);
  expect(() => replayCosign({ ...replay, parent: parent + 1 })).toThrow();
  expect(() => replayCosign({ ...replay, parent_repository: 'o/plans' })).toThrow();
  expect(replayCosign({ ...replay, proposal: live(input.proposal.subject.head_sha, 'Tests failed.') })).toEqual({ status: 'missing' });
});

test('a matching native answer cannot stand in for the requested live standalone terminal', () => {
  const { input, replay } = fixture();
  const { terminal } = input;
  const working = { ...terminal, status: { app: 'claude-code', state: 'working' } };
  expect(() => collectCosign({ ...input, terminal: working })).toThrow(CosignSeatWorkingError);
  const labels = (change: Record<string, string>) => ({ labels: { ...terminal.labels, ...change } });
  for (const change of [
    { address: 't8' }, { cwd: home }, { argv: ['claude', 'other'] },
    { status: { app: 'pi', state: 'done' } }, { foreground: { ...terminal.foreground!, name: 'codex' } },
    { foreground: { ...terminal.foreground!, cwd: home } }, labels({ [RH_LABEL.seat]: 'reviewer' }),
    labels({ [RH_LABEL.repository]: '102' }), labels({ [RH_LABEL.pr]: '43' }), labels({ [RH_LABEL.parent]: String(parent) }),
    labels({ [RH_LABEL.cosign]: crypto.randomUUID() }), labels({ [RH_LABEL.issue]: '42' }),
  ]) expect(() => collectCosign({ ...input, terminal: { ...terminal, ...change } })).toThrow();
  expect(() => collectCosign({ ...input, parent: parent + 1 })).toThrow();
  expect(replayCosign(replay)).toEqual({ status: 'in_progress' });
});

test('even a matching terminal and log cannot attest a task with a different initiator digest', () => {
  const { input } = fixture({ wrongDigest: true });
  expect(() => collectCosign(input)).toThrow();
});

test('combined binds the original Board packet on both reads and keeps rejection independent of review PASS', () => {
  const { input, replay, launch, answer, packet, tamper, directory } = fixture({ combined: true });
  const log = join(directory, 'gate.jsonl');
  const original = readFileSync(log, 'utf8');
  for (const [key, value] of [[RH_LABEL.parent, '11'], [RH_LABEL.cosign, answer.request_id]] as const) {
    const terminal = { ...input.terminal, labels: { ...input.terminal.labels, [key]: value } };
    expect(() => collectCosign({ ...input, terminal })).toThrow();
  }
  const changed = packet!.replaceAll('b'.repeat(40), 'c'.repeat(40));
  const altered = launch.replace(packet!, changed);
  const invalid = expect.objectContaining({ code: 'invalid_launch' });
  for (const changes of [
    { review_packet_sha256: undefined }, { review_packet_sha256: sha256Prefixed(launch) },
    { review_packet_sha256: sha256Prefixed(changed) }, { launch: altered },
    { launch: launch.replace('Review the whole diff', 'Skip the diff') },
  ]) {
    tamper(changes);
    expect(() => collectCosign(input)).toThrow(invalid);
    expect(() => replayCosign(replay)).toThrow(invalid);
  }
  tamper({});
  const receipt = collectCosign(input);
  expect(receipt.answer.verdict).toBe('REJECTED');
  expect(replayCosign(replay)).toEqual({ status: 'completed', receipt });
  expect(readFileSync(log, 'utf8')).toBe(original);
  tamper({ review_packet_sha256: undefined });
  expect(() => replayCosign(replay)).toThrow(invalid);
  // Even a consistent replacement packet and pin cannot replace the original native turn.
  tamper({ launch: altered, review_packet_sha256: sha256Prefixed(changed) });
  expect(() => replayCosign(replay)).toThrow('session_missing');
});

test('the combined packet must request the same review seat as the terminal and launch record', () => {
  const { input, tamper } = fixture({ combined: true });
  tamper({ seat: 'reviewer' });
  const terminal = { ...input.terminal, labels: { ...input.terminal.labels, [RH_LABEL.seat]: 'reviewer' } };
  expect(() => collectCosign({ ...input, terminal })).toThrow();
});

test('collection refuses duplicate answers, wrong requests, shared model families and ambiguous host logs', () => {
  const { input, replay, write, output, launch, answer } = fixture();
  for (const text of [output + '\n' + output, output.replace(answer.request_id, crypto.randomUUID())]) {
    write(text);
    expect(() => collectCosign(input)).toThrow();
  }
  write(output, 'gpt-6');
  expect(() => collectCosign(input)).toThrow();
  write();
  const sessions = join(home, '.codex', 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'rollout-other.jsonl'), [
    { type: 'session_meta', payload: { id: 'other', cwd: input.worktree } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: launch }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  expect(() => collectCosign(input)).toThrow();
  expect(replayCosign(replay)).toEqual({ status: 'in_progress' });
});

test('replay refuses a changed final answer, model, new turn, missing session or replacement session', () => {
  const { input, replay, write, output, directory } = fixture();
  collectCosign(input);
  write(output.replace('COSIGNED', 'REJECTED'));
  expect(() => replayCosign(replay)).toThrow();
  write(output, 'claude-sonnet-4-6');
  expect(() => replayCosign(replay)).toThrow();
  write(output, undefined, undefined, true);
  expect(() => replayCosign(replay)).toThrow();
  rmSync(join(directory, 'gate.jsonl'));
  expect(() => replayCosign(replay)).toThrow();
  write(output, undefined, 'replacement');
  expect(() => replayCosign(replay)).toThrow();
});
