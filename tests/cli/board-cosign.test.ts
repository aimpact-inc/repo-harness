import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command, CommanderError } from 'commander';
import { checkBoardCosignCommand } from '../../scripts/check-cli-manifest';
import { registerBoardCosign, renderBoardCosign, runHostCosign, type BoardCosignErrorCode, type HostCosignInput } from '../../src/cli/commands/board/cosign';
import * as runner from '../../src/cli/commands/board/cosign-run';
import { seatLabels } from '../../src/cli/commands/seats-labels';
import { buildProgram } from '../../src/cli/index';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { reviewPacket } from '../../src/core/board/acceptance-gate/review';
import type { BoardReapHostPortsV1, BoardV1 } from '../../src/core/board/board-contract';
import type { ExecutionSlotsRead } from '../../src/core/board/seats-dispatch/execution-slots';
import { buildQuotaReport } from '../../src/core/board/seats-dispatch/quota';
import { emptySeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { createCosignRequest, type CosignAnswerV1, type CosignKind } from '../../src/core/review/cosign';
import { cosignInputRelativePath } from '../../src/core/review/cosign-packet';
import { receiptSkeleton } from '../../src/core/review/review-publish';
import * as cosignLive from '../../src/effects/board/acceptance-gate/cosign-live';
import { withReviewLock } from '../../src/effects/board/acceptance-gate/review';
import { withExecutionSlots } from '../../src/effects/board/execution-slots';
import * as mailbox from '../../src/effects/board/mailbox-client';
import * as quota from '../../src/effects/board/quota';
import * as native from '../../src/effects/review/cosign-initiator';
import { prepareCosignLaunch } from '../../src/effects/review/cosign-prepare';
import * as reviewCollect from '../../src/effects/review/review-collect';
import { ReviewPublishError } from '../../src/effects/review/review-publish';
import * as binding from '../../src/effects/seat-mailbox-key';
import * as account from '../../src/effects/runtime/os-account-home';
import type { HerdrSeatPlacement } from '../../src/effects/terminal/herdr-app';
import * as herdrCore from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { fixtureCommit, fixtureGit } from '../helpers/module-repository';
import { installFakeGh, passingScenario, PR, REPOSITORY, REPOSITORY_ID } from '../helpers/publication-merge-fake-gh';
import { tmpWorkspace } from '../helpers/repo-fixture';

const ENV = ['HOME', 'REPO_HARNESS_HOME', 'REPO_HARNESS_GH_BIN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR'];
const parent = 10;
const model = 'claude-opus-4-6';
const url = `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-1`;
const initiator = { harness: 'codex', session_id: 'orch', actual_model: 'gpt-6' } as const;
const target = ['board', 'cosign', '--parent', String(parent), '--pr', String(PR), '--decision', url, '--json'];

const assignment = (repository_id: string) => ({ ok: true, result: { repository_id, role: 'orchestrator', thread_id: 'orchestrator' } }) as const;

let home: string;
let worktree: string;
let previous: (string | undefined)[];
let live: ReturnType<typeof spyOn<typeof cosignLive, 'readLiveCosignProposal'>>;
let hc: ReturnType<typeof spyOn<typeof herdrCore, 'hcGet'>>;
let caller: ReturnType<typeof spyOn<typeof mailbox, 'mailboxClientRequest'>>;
let service: ReturnType<typeof spyOn<typeof mailbox, 'mailboxClientRequestAsync'>>;
let supervisor: ReturnType<typeof spyOn<typeof native, 'readSupervisorCosignInitiator'>>;

beforeEach(() => {
  home = tmpWorkspace('board-cosign');
  worktree = join(home, 'worktree');
  mkdirSync(worktree);
  previous = ENV.map(key => process.env[key]);
  for (const key of ENV) delete process.env[key];
  Object.assign(process.env, { HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), REPO_HARNESS_GH_BIN: join(home, 'absent-gh') });
  live = spyOn(cosignLive, 'readLiveCosignProposal').mockImplementation(() => { throw new Error('unexpected live read'); });
  hc = spyOn(herdrCore, 'hcGet').mockImplementation(() => { throw new Error('unexpected hc read'); });
  spyOn(account, 'osAccountHome').mockReturnValue(home);
  spyOn(process, 'cwd').mockReturnValue(worktree);
  // Synthetic transport and native turn. The real caller helper runs above both.
  spyOn(binding, 'seatMailboxKey').mockReturnValue('fixture-binding');
  caller = spyOn(mailbox, 'mailboxClientRequest').mockReturnValue(assignment(REPOSITORY_ID));
  spyOn(native, 'readCosignInitiator').mockReturnValue(initiator);
  service = spyOn(mailbox, 'mailboxClientRequestAsync').mockImplementation(() => { throw new Error('unexpected service request'); });
  supervisor = spyOn(native, 'readSupervisorCosignInitiator').mockReturnValue(initiator);
});
afterEach(() => {
  mock.restore();
  ENV.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  rmSync(home, { recursive: true, force: true });
});

async function cli(root: Command, argv: readonly string[]) {
  let stdout = '', stderr = '';
  const out = spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  const code = process.exitCode;
  process.exitCode = 0;
  try {
    await root.parseAsync([...argv], { from: 'user' }).catch((error) => {
      if (!(error instanceof CommanderError)) throw error;
      process.exitCode = error.exitCode;
    });
    return { stdout, stderr, code: process.exitCode };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = code ?? 0;
  }
}

/** The registered command below the real board options. Its service runs the trusted operation here, with a slot-aware host. */
function command() {
  const closed: string[] = [];
  const state: { slots: ExecutionSlotsRead; assertCurrent: () => void; assertConnected: () => void } = {
    slots: { status: 'observed', slots: [] }, assertCurrent: () => {}, assertConnected: () => {},
  };
  const host = withExecutionSlots({
    seatTerminals: () => ({ status: 'observed', terminals: [{ address: 't9' }] }),
    closeTerminal: (address: string) => { closed.push(address); return { status: 'closed' }; },
  } as unknown as BoardReapHostPortsV1, () => state.slots);
  const operate = (request: HostCosignInput['request'], repository_id = REPOSITORY_ID) => runHostCosign({
    request, repo_root: worktree, env: process.env, host, assertCurrent: () => state.assertCurrent(), assertConnected: () => state.assertConnected(),
    caller: { repository_id, assignment_id: 'assignment', session_id: 'orch', host: 'codex', hc_address: 't1' },
  });
  service.mockImplementation(async (_env, _key, { op, ...request }) => {
    expect(op).toBe('board_cosign');
    const result = await operate(request as unknown as HostCosignInput['request']);
    return JSON.parse(JSON.stringify({ ok: true, result }));
  });
  const run = (...args: string[]) => {
    const root = new Command('rh');
    registerBoardCosign(root.command('board').option('--parent <number>').option('--json'), host);
    return cli(root, [...target, ...args]);
  };
  return { closed, state, run, operate };
}

/** One live proposal with its reserved launch and the finished native session of the signer. */
function fixture({ verdict = 'COSIGNED', combined = false, kind = 'scope_growth' }: {
  verdict?: CosignAnswerV1['verdict']; combined?: boolean; kind?: CosignKind;
} = {}) {
  fixtureGit(worktree, ['init', '-q', '-b', 'topic']);
  writeFileSync(join(worktree, '.gitignore'), '.repo-harness/\n');
  const head_sha = fixtureCommit(worktree);
  const comment = (id: number, body: string) => ({
    url: url.slice(0, -1) + id, body, created_at: '2026-12-20T00:00:00Z', author_association: 'MEMBER', author_login: 'owner', performed_via_github_app: null,
  });
  const pull = { repository: REPOSITORY, repository_id: REPOSITORY_ID, pr: PR, head_sha };
  const proof = comment(2, 'Joint decision (orchestrator + advisor): Private evidence.');
  const decision = comment(1, serializeCosignProposal({ head_sha, kind, decision: 'Private decision.', scope: ['src/a.ts'], evidence: [proof.url] }));
  const resolve = () => resolveCosignProposal({ ...pull, decision_url: url, writer: () => true, page: { truncated: false, comments: [decision, proof] } });
  const proposal = resolve();
  const current = { ...pull, parent, head_ref: 'topic', proposal };
  live.mockImplementation(() => ({ ...current, proposal: resolve() }));

  const request = createCosignRequest({ request_id: crypto.randomUUID(), subject: proposal.subject, initiator,
    review: combined ? { mode: 'combined', review_started: false, writer_model: 'gemini-4' } : { mode: 'standalone' } });
  const start = { seat: 'gatekeeper', reviewer_family: 'anthropic', delta_from: null } as const;
  const task = reviewPacket({ action: 'start', pr: PR, head_ref: 'topic', head_sha, round: 1, tier: 'high',
    seats: [start], writer_models: ['gemini-4'], writer_family: 'google' }, start, 'claude');
  const answer: CosignAnswerV1 = { protocol: 1, kind: 'repo-harness-cosign-answer', request_id: request.request_id,
    subject_sha256: request.subject_sha256, verdict, reason: 'Private reason.' };
  const review = {
    ...JSON.parse(receiptSkeleton({ round: 1, subject_sha: head_sha, risk_tier: 'high', harness: 'claude' })),
    reviewer: { harness: 'claude', actual_model: model }, verdict: 'PASS', model_relation: 'different-family',
    summary: 'No blocking finding.', findings: [], confirmed_fixed: [],
  };
  /** The finished seat of one launch: its terminal and its native session. */
  const finish = (argv: readonly string[], bound = request) => {
    const launch = argv.at(-1)!;
    const text = ['COSIGN-JSON', JSON.stringify({ ...answer, request_id: bound.request_id }), ...(combined ? ['RECEIPT-JSON', JSON.stringify(review)] : [])].join('\n');
    const directory = join(home, '.claude', 'projects', worktree.replace(/[^A-Za-z0-9]/gu, '-'));
    mkdirSync(directory, { recursive: true });
    const messages = [{ role: 'user', content: launch }, { role: 'assistant', model, content: [{ type: 'text', text }] }];
    writeFileSync(join(directory, 'gate.jsonl'), messages.map(message =>
      JSON.stringify({ type: message.role, cwd: worktree, sessionId: 'gate', message }) + '\n').join(''));
    const terminal: herdrCore.HcTerminal = {
      address: 't9', state: 'live', name: null, turn: 1, status: { state: 'done', app: 'claude-code' }, cwd: worktree, argv, pid: 1, reason: null,
      labels: seatLabels('gatekeeper', { repositoryId: REPOSITORY_ID, pr: String(PR),
        ...(combined ? { parent: String(parent) } : { cosignRequestId: bound.request_id }) })!,
      foreground: { pid: 2, name: 'claude', argv: ['claude', '--', launch], cwd: worktree },
    };
    hc.mockReturnValue(terminal);
    return terminal;
  };
  const reserve = () => finish(prepareCosignLaunch({ env: process.env, worktreePath: worktree, proposal, request, parent, seat: 'gatekeeper',
    host: 'claude', seatArgv: ['claude'], reviewPacket: combined ? task : undefined, authorize: () => {} }).argv);
  const answered = (value: Record<string, unknown>) => ({
    pr: PR, mode: combined ? 'combined' : 'standalone', seat: 'gatekeeper', terminal: null, request_id: request.request_id,
    subject_sha256: request.subject_sha256, review: null, seat_close: null, ...value,
  });
  const pinned = { parent, pr: PR, decision_url: url, head_sha, subject_sha256: request.subject_sha256 };
  return { head_sha, current, request, pinned, finish, reserve, answered, proof };
}

test('the registered surface matches its manifest and refuses other selectors before any read, without echoing them', async () => {
  expect(checkBoardCosignCommand(buildProgram())).toEqual([]);
  const cosign = ['board', 'cosign'];
  const pr = ['--pr', '42'];
  const decision = ['--decision', url];
  const valid = [...cosign, '--parent', '10', ...pr, ...decision];
  for (const argv of [
    [...cosign, ...pr, ...decision], [...cosign, '--parent', 'private/repo#10', ...pr, ...decision],
    [...cosign, '--parent', '10', ...decision], [...cosign, '--parent', '10', ...pr],
    [...cosign, '--parent', '10', '--pr', 'private/repo#42', ...decision], [...cosign, '--parent', '10', '--pr', '0', ...decision],
    [...cosign, '--parent', '10', ...pr, '--decision', '/private/decision.md'],
    [...cosign, '--parent', '10', ...pr, '--decision', url.replace('/pull/42', '/pull/43')],
    [...cosign, '--parent', '10', ...pr, '--decision', url.replace('/pull/', '/issues/')],
    [...valid, ...pr], [...valid, ...decision], [...valid, 'private'],
    [...valid, '--collect', 't7', '--status'], [...valid, '--collect', 't7', '--collect', 't8'],
    ...['private/t7', '/private/t7', 'latest'].map(address => [...valid, '--collect', address]),
    ...['model', 'reviewer', 'receipt', 'verdict', 'repo', 'worktree', 'owner-record'].map(flag => [...valid, `--${flag}=private`]),
  ]) {
    const refused = await cli(buildProgram(), argv);
    expect(refused, argv.join(' ')).toMatchObject({ stdout: '', code: 1 });
    expect(refused.stderr).toMatch(/^(?:Usage: rh board cosign |\{"ok":false,"error":"invalid_(?:parent|decision)")/u);
    expect(refused.stderr).not.toContain('private');
  }
  expect(live).not.toHaveBeenCalled();
  expect(hc).not.toHaveBeenCalled();
});

test('a start runs once, prints the terminal, and never reports an uncertain launch as success', async () => {
  const { head_sha, request: { request_id, subject_sha256 } } = fixture();
  const launched = { mode: 'standalone', seat: 'gatekeeper', request_id, subject_sha256 } as const;
  for (const [status, terminal, code] of [['submitted', 't7', 0], ['exited', 't7', 1], ['not_submitted', null, 1], ['launch_unknown', null, 5]] as const) {
    const calls: unknown[] = [];
    const start = spyOn(runner, 'runBoardCosign').mockImplementation(async ({ env: _env, host: _host, verifyCaller, ...input }) => {
      calls.push({ ...input, caller: verifyCaller() });
      return { ...launched, status, terminal };
    });
    const result = await command().run();
    start.mockRestore();
    expect(result).toMatchObject({ code, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual({ pr: PR, ...launched, status, terminal, review: null, seat_close: null });
    if (code === 5) expect(renderBoardCosign(JSON.parse(result.stdout), false)).toContain('inspect');
    expect(calls).toEqual([{ repo_root: worktree, parent, pr: PR, decision_url: url, expectedHead: head_sha, expectedSubject: subject_sha256,
      caller: { repository_id: REPOSITORY_ID, initiator } }]);
  }
  for (const [error, code] of [
    [new Error('private /Users/x model'), 'cosign_start_refused'], [new cosignLive.CosignLiveError('pull_request_draft'), 'pull_request_draft'],
  ] as const) {
    const start = spyOn(runner, 'runBoardCosign').mockRejectedValue(error);
    const refused = await command().run();
    start.mockRestore();
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(JSON.parse(refused.stderr)).toMatchObject({ ok: false, error: code });
    expect(refused.stderr).not.toContain('private');
  }
});

test('a seat sends only the pinned request and refuses every unusable reply without a local fallback', async () => {
  const f = fixture();
  f.reserve();
  const { run } = command();
  const start = spyOn(runner, 'runBoardCosign');
  const collected = f.answered({ status: 'COSIGNED', terminal: 't9', seat_close: 'closed' });
  const refuses = async (reply: mailbox.MailboxClientResponse, args: string[], error: string) => {
    service.mockResolvedValue(reply);
    const refused = await run(...args);
    expect(refused, JSON.stringify({ reply, args })).toMatchObject({ stdout: '', code: 1 });
    expect(JSON.parse(refused.stderr)).toEqual({ ok: false, error, message: expect.any(String) });
    expect(refused.stderr).not.toContain('private');
  };
  for (const [args, action] of [
    [[], { action: 'start' }], [['--status'], { action: 'status' }], [['--collect', 't9'], { action: 'collect', terminal: 't9' }],
  ] as const) {
    service.mockClear();
    await refuses({ ok: false, error: 'mailbox_daemon_unavailable' }, [...args], 'mailbox_daemon_unavailable');
    expect(service).toHaveBeenCalledExactlyOnceWith(process.env, 'fixture-binding', { op: 'board_cosign', ...f.pinned, ...action }, { timeoutMs: 900_000 });
    await refuses({ ok: false, error: 'mailbox_client_timeout' }, [...args], 'mailbox_client_timeout');
    await refuses({ ok: false, error: `private ${home}` }, [...args], 'mailbox_client_failed');
  }
  for (const result of [
    null, { kind: 'scope', subject_sha256: f.request.subject_sha256 }, { kind: 'refused', code: 'private' },
    { kind: 'refused', code: 'constructor' },
    { kind: 'refused', code: 'cosign_unverified', path: 'private' }, { kind: 'answer', answer: collected, exit: 3 },
    { kind: 'answer', answer: collected, exit: 4 }, { kind: 'answer', answer: { ...collected, path: 'private' }, exit: 0 },
    { kind: 'answer', answer: { ...collected, terminal: 't8' }, exit: 0 },
    { kind: 'answer', answer: { ...collected, review: 'review_publish_failed' }, exit: 1 },
    { kind: 'answer', answer: { ...collected, status: 'submitted' }, exit: 0 }, { kind: 'answer', answer: { ...collected, pr: PR + 1 }, exit: 0 },
    { kind: 'answer', answer: { ...collected, subject_sha256: `sha256:${'0'.repeat(64)}` }, exit: 0 },
    { kind: 'answer', answer: { ...collected, review: 'private' }, exit: 1 },
  ]) await refuses({ ok: true, result }, ['--collect', 't9'], 'mailbox_client_failed');
  await refuses({ ok: true, result: { kind: 'answer', answer: { ...collected, seat_close: null }, exit: 0 } },
    ['--status'], 'mailbox_client_failed');
  expect(start).not.toHaveBeenCalled();
  expect(hc).not.toHaveBeenCalled();
  expect(supervisor).not.toHaveBeenCalled();
});

test('the service binds each effect to the pinned proposal and the same current caller', async () => {
  const f = fixture();
  f.reserve();
  const { run, closed, state, operate } = command();
  const collect = { ...f.pinned, action: 'collect', terminal: 't9' } as const;
  const refused = (code: BoardCosignErrorCode) => ({ kind: 'refused', code }) as const;
  expect(await operate(collect, '1002')).toEqual(refused('repository_mismatch'));
  expect(live).toHaveBeenLastCalledWith(expect.objectContaining({ repo_root: worktree, parent, pr: PR, decision_url: url, env: process.env }));
  expect(await operate({ ...collect, head_sha: 'c'.repeat(40) })).toEqual(refused('pull_request_changed'));
  expect(await operate({ ...collect, subject_sha256: `sha256:${'0'.repeat(64)}` })).toEqual(refused('pull_request_changed'));
  live.mockClear();
  state.assertCurrent = () => { throw new Error(`private ${home}`); };
  for (const action of ['start', 'status', 'scope'] as const) expect(await operate({ ...f.pinned, action })).toEqual(refused('caller_unverified'));
  expect(await operate(collect)).toEqual(refused('caller_unverified'));
  expect(live).not.toHaveBeenCalled();
  state.assertCurrent = () => {};
  const other = { ...initiator, session_id: 'other' };
  supervisor.mockReturnValueOnce(initiator).mockReturnValueOnce(other);
  expect(await operate(collect)).toEqual(refused('caller_unverified'));
  expect(hc).not.toHaveBeenCalled();
  expect(JSON.parse((await run('--status')).stdout)).toEqual(f.answered({ status: 'in_progress' }));
  supervisor.mockReturnValueOnce(initiator).mockReturnValueOnce(initiator).mockReturnValueOnce(initiator).mockReturnValueOnce(other);
  const kept = await run('--collect', 't9');
  expect(kept).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(kept.stdout)).toEqual(f.answered({ status: 'COSIGNED', terminal: 't9', seat_close: 'kept' }));
  expect(closed).toEqual([]);
});

test.each([
  ['a standalone COSIGNED scope growth', {}, true], ['a rejection', { verdict: 'REJECTED' }, false],
  ['another decision kind', { kind: 'review_row_skip' }, false], ['a combined cosign', { combined: true }, false],
] as const)('a scope read under the review lock gives only the digest of a collected standalone scope growth (%s)', async (_name, input, covered) => {
  const f = fixture(input);
  f.reserve();
  const { run, operate } = command();
  const scope = () => withReviewLock(REPOSITORY_ID, () => operate({ ...f.pinned, action: 'scope' }));
  const uncovered = { kind: 'refused', code: 'cosign_unverified' } as const;
  expect(await scope()).toEqual(uncovered);
  await run('--collect', 't9');
  expect(await scope()).toEqual(covered ? { kind: 'scope', subject_sha256: f.request.subject_sha256 } : uncovered);
});

test.each([false, true])('only a bound working turn is in progress and can finish later (combined %s)', async combined => {
  const f = fixture({ combined });
  const terminal = f.reserve();
  const { run, closed } = command();
  hc.mockReturnValue({ ...terminal, status: { ...terminal.status, state: 'working' } });
  const waiting = await run('--collect', 't9');
  expect(waiting).toMatchObject({ code: 4, stderr: '' });
  expect(JSON.parse(waiting.stdout)).toEqual(f.answered({ status: 'in_progress', terminal: 't9' }));
  expect(closed).toEqual([]);
  hc.mockReturnValue(terminal);
  const finished = await run('--collect', 't9');
  expect(finished).toMatchObject({ code: combined ? 1 : 0, stderr: '' });
  expect(JSON.parse(finished.stdout)).toEqual(f.answered({
    status: 'COSIGNED', terminal: 't9', seat_close: combined ? 'kept' : 'closed',
    review: combined ? 'review_publish_provider_unavailable' : null,
  }));
});

test('a standalone rejection is recorded once, read back from live evidence and closes only its seat', async () => {
  const f = fixture({ verdict: 'REJECTED' });
  const { run, closed } = command();
  const read = async (...args: string[]) => {
    const { stdout, stderr, code } = await run(...args);
    expect({ stderr, code }).toEqual({ stderr: '', code: 4 });
    expect(stdout).not.toMatch(/Private|claude-opus|FAIL|worktree/u);
    return JSON.parse(stdout);
  };
  const missing = f.answered({ status: 'missing', mode: null, seat: null, request_id: null, subject_sha256: null });
  expect(await read('--status')).toEqual(missing);
  expect(await read('--collect', 't9')).toEqual(missing);
  f.reserve();
  expect(await read('--status')).toEqual(f.answered({ status: 'in_progress' }));
  expect(closed).toEqual([]);
  expect(await read('--collect', 't9')).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', seat_close: 'closed' }));
  expect(closed).toEqual(['t9']);
  hc.mockImplementation(() => { throw new herdrCore.HerdrCoreError('hc', 'failed', 1, 'not_found'); });
  expect(await read('--status')).toEqual(f.answered({ status: 'REJECTED' }));
  expect(await read('--collect', 't9')).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', seat_close: 'kept' }));
  expect(closed).toEqual(['t9']);
});

test('collection and replay check the current joint decision before using the seat or reporting a verdict', async () => {
  const { proof, reserve } = fixture();
  const original = proof.body;
  reserve();
  const { run, closed } = command();
  proof.body += '\napi_key=TEST_PLACEHOLDER';
  const refused = await run('--collect', 't9');
  expect(refused).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(refused.stderr).error).toBe('proposal_private');
  expect(refused.stderr).not.toContain('TEST_PLACEHOLDER');
  expect(hc).not.toHaveBeenCalled();
  expect(closed).toEqual([]);
  proof.body = original;
  expect(JSON.parse((await run('--collect', 't9')).stdout).status).toBe('COSIGNED');
  proof.body = original + ' More tests passed.';
  expect(JSON.parse((await run('--status')).stdout).status).toBe('missing');
  proof.body = 'More tests passed.';
  const replay = await run('--status');
  expect(replay).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(replay.stderr).error).toBe('joint_decision_required');
});

test('a collected seat stays open while its slot is held or another program holds its pane, and a recorded retry never closes it', async () => {
  const f = fixture();
  const terminal = f.reserve();
  const { run, closed, state } = command();
  const collected = async (seat_close: string) => {
    const result = await run('--collect', 't9');
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual(f.answered({ status: 'COSIGNED', terminal: 't9', seat_close }));
  };
  // The signer exited and its shell now runs an editor in the same worktree.
  hc.mockReturnValueOnce(terminal).mockReturnValueOnce({ ...terminal, foreground: { ...terminal.foreground!, pid: 3, name: 'vim', argv: ['vim'] } });
  await collected('kept');
  state.slots = { status: 'unavailable', reason: 'mailbox_client_timeout' };
  await collected('kept');
  state.slots = { status: 'observed', slots: [] };
  hc.mockReturnValue({ ...terminal, labels: { ...terminal.labels, [RH_LABEL.cosign]: crypto.randomUUID() } });
  await collected('kept');
  expect(closed).toEqual([]);
  hc.mockReturnValue(terminal);
  await collected('kept');
  expect(closed).toEqual([]);
});

test('a wrong actor, repository, parent, head or terminal and a held lock record nothing', async () => {
  const f = fixture();
  const terminal = f.reserve();
  const refuses = async (error: string, modes = [['--status'], ['--collect', 't9']]) => {
    for (const mode of modes) {
      const { run, closed } = command();
      const refused = await run(...mode);
      expect(refused).toMatchObject({ code: 1, stdout: '' });
      expect(JSON.parse(refused.stderr)).toEqual({ ok: false, error, message: expect.any(String) });
      expect(refused.stderr).not.toContain(home);
      expect(closed).toEqual([]);
    }
  };
  caller.mockReturnValue({ ok: false, error: 'mail_scope_denied' });
  await refuses('caller_unverified', [[], ['--status'], ['--collect', 't9']]);
  expect(live).not.toHaveBeenCalled();
  caller.mockReturnValue(assignment('1002'));
  await refuses('repository_mismatch');
  caller.mockReturnValue(assignment(REPOSITORY_ID));
  const collect = [['--collect', 't9']];
  await withReviewLock(REPOSITORY_ID, () => refuses('review_lock_held', collect));
  const working = { ...terminal, status: { state: 'working', app: 'claude-code' } };
  for (const changed of [
    { ...terminal, labels: { ...terminal.labels, [RH_LABEL.pr]: '43' } },
    { ...working, labels: { ...terminal.labels, [RH_LABEL.cosign]: crypto.randomUUID() } },
    { ...working, argv: ['claude', 'other launch'] }, { ...working, cwd: home },
    { ...working, state: 'finished' }, { ...working, status: { state: 'blocked', app: 'claude-code' } },
  ] as herdrCore.HcTerminal[]) {
    hc.mockReturnValue(changed);
    await refuses('cosign_unverified', collect);
  }
  fixtureGit(worktree, ['checkout', '-q', '-b', 'other']);
  await refuses('worktree_unverified');
  fixtureGit(worktree, ['checkout', '-q', 'topic']);
  live.mockImplementation(() => { throw new cosignLive.CosignLiveError('pull_request_changed'); });
  await refuses('pull_request_changed');
  live.mockImplementation(() => { throw new Error(`private ${home}`); });
  await refuses('cosign_unverified');
  live.mockReturnValue(f.current);
  expect(JSON.parse((await command().run('--status')).stdout)).toEqual(f.answered({ status: 'in_progress' }));
  hc.mockReturnValue(working);
  writeFileSync(join(worktree, cosignInputRelativePath(f.request)), 'changed');
  await refuses('input_changed');
});

test('a combined collection reports the cosign and the publication separately and can finish a failed publication', async () => {
  const f = fixture({ verdict: 'REJECTED', combined: true });
  const terminal = f.reserve();
  const { run, closed } = command();
  const failed = await run('--collect', 't9');
  expect(failed).toMatchObject({ code: 1, stderr: '' });
  expect(JSON.parse(failed.stdout)).toEqual(f.answered({
    status: 'REJECTED', terminal: 't9', review: 'review_publish_provider_unavailable', seat_close: 'kept',
  }));
  for (const [error, review] of [
    [new ReviewPublishError('review_publish_unknown', `private ${home}`, 5, [`https://github.com/private/${PR}`]), 'review_publish_unknown'],
    [new ReviewPublishError('review_publish_partial', `private ${home}`, 5, [`https://github.com/private/${PR}`]), 'review_publish_partial'],
    [new ReviewPublishError('review_publish_provider_unavailable', `private ${home}`, 1, [`https://github.com/private/${PR}`]), 'review_publish_provider_unavailable'],
    [new Error(`private ${home}`), 'review_publish_unknown'],
  ] as const) {
    const publish = spyOn(reviewCollect, 'collectCombinedReview').mockImplementation(() => { throw error; });
    const unknown = await run('--collect', 't9');
    expect(publish).toHaveBeenCalledTimes(1);
    publish.mockRestore();
    expect(unknown).toMatchObject({ code: 5, stderr: '' });
    expect(JSON.parse(unknown.stdout)).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', review, seat_close: 'kept' }));
    expect(renderBoardCosign(JSON.parse(unknown.stdout), false)).toContain('inspect');
  }
  expect(closed).toEqual([]);
  const publish = spyOn(reviewCollect, 'collectCombinedReview');
  supervisor.mockReturnValueOnce(initiator).mockReturnValueOnce(initiator).mockReturnValueOnce({ ...initiator, session_id: 'other' });
  expect(JSON.parse((await run('--collect', 't9')).stderr).error).toBe('caller_unverified');
  expect(publish).not.toHaveBeenCalled();
  publish.mockRestore();

  const gh = installFakeGh(home, passingScenario({ head: f.head_sha, changedFiles: [{ filename: 'src/a.ts' }] }));
  process.env.REPO_HARNESS_GH_BIN = gh.bin;
  supervisor.mockReturnValueOnce(initiator).mockReturnValueOnce(initiator).mockReturnValueOnce(initiator).mockReturnValueOnce({ ...initiator, session_id: 'other' });
  expect(JSON.parse((await run('--collect', 't9')).stdout)).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', review: 'published', seat_close: 'kept' }));
  expect(closed).toEqual([]);
  const published = await run('--collect', 't9');
  expect(published).toMatchObject({ code: 4, stderr: '' });
  // A recorded retry read no signer, so the published review leaves its pane open.
  expect(JSON.parse(published.stdout)).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', review: 'published', seat_close: 'kept' }));
  expect(closed).toEqual([]);
  const posted = gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain('PASS');
  expect(posted).not.toMatch(/REJECTED|Private/u);

  const calls = gh.calls();
  hc.mockImplementationOnce(() => { throw new herdrCore.HerdrCoreError('hc', 'failed', 1, 'not_found', home); })
    .mockReturnValue({ ...terminal, state: 'finished', foreground: null });
  for (const state of ['missing', 'finished']) {
    const retry = await run('--collect', 't9');
    expect(retry, state).toMatchObject({ code: 5, stderr: '' });
    expect(JSON.parse(retry.stdout)).toEqual(f.answered({ status: 'REJECTED', terminal: 't9', review: 'review_publish_unknown' }));
    expect(gh.calls()).toEqual(calls);
    expect(closed).toEqual([]);
  }
});

test('a caller that ends after the first post stops every later post of a combined collection', async () => {
  const f = fixture({ combined: true });
  f.reserve();
  const { run, closed, state } = command();
  const gh = installFakeGh(home, passingScenario({ head: f.head_sha, changedFiles: [{ filename: 'src/a.ts' }] }));
  process.env.REPO_HARNESS_GH_BIN = gh.bin;
  const posts = () => gh.inputs().filter(call => call.input !== '');
  state.assertConnected = () => { if (posts().length > 0) throw new Error('ended'); };
  const stopped = await run('--collect', 't9');
  expect(stopped).toMatchObject({ code: 5, stderr: '' });
  expect(JSON.parse(stopped.stdout)).toMatchObject({ status: 'COSIGNED', seat_close: 'kept' });
  expect(posts()).toHaveLength(1);
  expect(closed).toEqual([]);
});

test('the real runner reserves one seat that the same command then reads and collects', async () => {
  const f = fixture();
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [worktree]: { hasTrustDialogAccepted: true } } }));
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
    seats: DEFAULT_SEATS_CONFIG, agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } },
  }));
  spyOn(quota, 'readQuotaReport').mockResolvedValue(buildQuotaReport([], 0));
  const probes = [{ ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_in' as const, models: 'ok' as const, listed: [{ id: 'opus', disabled: false }] }];
  const board = {
    repository: REPOSITORY, parent: { number: parent, state: 'open' }, items: [], plan: { status: 'absent' }, merge_hold: { status: 'none' }, issue_bodies: {},
    pull_requests: [{ number: PR, state: 'open', is_draft: false, head_sha: f.head_sha, head_ref: 'topic', files: [], closes: [], refs: [],
      merge_hold: { status: 'none' }, required_check: { status: 'pending', contexts: [] }, acceptance: { status: 'not_accepted' },
      writer_models: ['gemini-4'], writer_family: 'google', review_records: { status: 'observed', head: {} } }],
  } as unknown as BoardV1;
  const launched: string[][] = [];
  const real = runner.runBoardCosign;
  spyOn(runner, 'runBoardCosign').mockImplementation(input => real(input, {
    collectBoard: () => board,
    gh_runner: () => ({ status: 0, stdout: JSON.stringify({ id: Number(REPOSITORY_ID), full_name: REPOSITORY, default_branch: 'main' }) }),
    reviewPorts: { probeSeatPool: () => probes },
    standalonePorts: {
      launch: (async (_seat: string, _labels: unknown, _env: unknown, _cwd: string, { planned }: { planned: { id: string; seat: unknown } }) => ({
        launch: { argv: ['claude'], seat: 'gatekeeper', runtime: 'claude', tab: 'cosign' }, effective: planned.seat, effectiveId: planned.id,
      })) as never,
      resolveSpace: () => ({ id: 'space', tabs: [] }) as never,
      placePane: (placement) => { launched.push((placement as Extract<HerdrSeatPlacement, { command: 'tab.new' }>).args.argv as string[]); return { terminal: 't9' }; },
    },
  }));
  const { run, closed } = command();
  await withReviewLock(REPOSITORY_ID, async () => {
    const refused = await run();
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(JSON.parse(refused.stderr).error).toBe('review_lock_held');
  });
  const started = await run();
  expect(started).toMatchObject({ code: 0, stderr: '' });
  const start = JSON.parse(started.stdout);
  const request_id: string = start.request_id;
  expect(start).toEqual(f.answered({ status: 'submitted', terminal: 't9', request_id }));
  const duplicate = await run();
  expect(duplicate).toMatchObject({ code: 1, stdout: '' });
  expect(JSON.parse(duplicate.stderr).error).toBe('already_reserved');
  expect(launched).toHaveLength(1);

  f.finish(launched[0]!, { ...f.request, request_id });
  expect(JSON.parse((await run('--status')).stdout)).toEqual(f.answered({ status: 'in_progress', request_id }));
  const collected = await run('--collect', start.terminal);
  expect(collected).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(collected.stdout)).toEqual(f.answered({ status: 'COSIGNED', request_id, terminal: 't9', seat_close: 'closed' }));
  expect(closed).toEqual(['t9']);
});
