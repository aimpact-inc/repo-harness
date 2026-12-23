import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BoardCosignError, runBoardCosign, verifyBoardCosignInitiator, type BoardCosignInput, type BoardCosignPorts } from '../../src/cli/commands/board/cosign-run';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { parseReviewPacket, REVIEW_START_HEADER } from '../../src/core/board/acceptance-gate/review';
import type { BoardPullRequestV1, BoardV1 } from '../../src/core/board/board-contract';
import { buildQuotaReport } from '../../src/core/board/seats-dispatch/quota';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { ASTRA_MODEL, PI_ASTRA_MODEL } from '../../src/core/board/seat-model-ids';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { decodeIssueComments } from '../../src/core/board/source';
import { cosignSubjectDigest, type CosignActorV1 } from '../../src/core/review/cosign';
import { withReviewLock } from '../../src/effects/board/acceptance-gate/review';
import type { BoardCollectAsyncInput } from '../../src/effects/board/collect';
import * as mailbox from '../../src/effects/board/mailbox-client';
import * as quota from '../../src/effects/board/quota';
import * as native from '../../src/effects/review/cosign-initiator';
import { readCosignLaunch } from '../../src/effects/review/cosign-store';
import * as binding from '../../src/effects/seat-mailbox-key';
import { HerdrCoreError, type HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { profileEnv } from '../helpers/board-rest-fixture';
import { fixtureGit } from '../helpers/module-repository';
import { tmpWorkspace } from '../helpers/repo-fixture';

const parent = 7, pr = 42, repository_id = '101', repository = 'o/r', head_sha = 'a'.repeat(40);
const url = (id: number) => 'https://github.com/o/r/pull/42#issuecomment-' + id;
const comment = (id: number, body: string) => ({
  html_url: url(id), body, created_at: '2026-01-01T00:00:00Z', author_association: 'MEMBER', user: { login: 'owner' }, performed_via_github_app: null,
});
const scope = 'src/effects/board/closeout.ts';
const proposal = comment(1, serializeCosignProposal({
  head_sha, kind: 'scope_growth', decision: 'Include closeout.', scope: [scope], evidence: [url(2)],
}));
const evidence = comment(2, 'Joint decision (orchestrator + gatekeeper)\nCloseout shares the changed lock path.');
const { subject } = resolveCosignProposal({ repository_id, repository, pr, head_sha, decision_url: url(1), writer: () => true,
  page: { truncated: false, comments: decodeIssueComments([proposal, evidence], 'fixture') } });
const probes: SeatPoolProbe[] = [
  { ...emptySeatPoolProbe('codex', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: ASTRA_MODEL, disabled: false }] },
  { ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
];
const piProbe: SeatPoolProbe = { ...emptySeatPoolProbe('pi', 'available'), piProviders: { magpie: 'available' } };
const claude = { harness: 'claude', session_id: 'orch', actual_model: 'opus' } as const;
const codex = { harness: 'codex', session_id: 'orch', actual_model: 'gpt-6' } as const;
const unused = (): never => { throw new Error('unexpected host operation'); };
const restricted = (cwd: string) => ['codex', '--cd', cwd, '-c', 'projects={"' + cwd + '"={trust_level="untrusted"}}'];
const seatTerminal = (address: string, app: string | null, state: HcTerminal['state'] = 'live'): HcTerminal => ({
  address, state, status: app === null ? null : { state: 'working', app } as HcTerminal['status'],
  turn: 1, pid: 1, name: null, reason: null, foreground: null,
  labels: { [RH_LABEL.repository]: repository_id, [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: String(pr) },
});
let root: string;
beforeEach(() => {
  root = tmpWorkspace('cosign-run');
  spyOn(quota, 'readQuotaReport').mockResolvedValue(buildQuotaReport([], 0));
  spyOn(binding, 'seatMailboxKey').mockImplementation(unused);
});
afterEach(() => {
  mock.restore();
  rmSync(root, { recursive: true, force: true });
});

function fixture(gatekeeper: 'codex' | 'pi' = 'codex') {
  const home = join(root, 'home'), repo_root = join(root, 'repo');
  const state = join(home, '.repo-harness');
  const env = { HOME: home, PATH: '' };
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'config.json'), JSON.stringify({
    seats: gatekeeper === 'codex' ? DEFAULT_SEATS_CONFIG
      : { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: PI_ASTRA_MODEL } },
    agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } },
  }));
  mkdirSync(repo_root);
  fixtureGit(repo_root, ['init', '-q', '-b', 'topic']);
  fixtureGit(repo_root, ['remote', 'add', 'origin', 'https://github.com/o/r.git']);
  // The worktree reader and launch preparer need only a named HEAD.
  const ref = join(repo_root, '.git/refs/heads/topic');
  writeFileSync(ref, head_sha + '\n');
  const actor = mock((): CosignActorV1 => codex);
  const input: BoardCosignInput = {
    env, repo_root, parent, parent_repository: repository, pr, decision_url: url(1),
    expectedHead: head_sha, expectedSubject: cosignSubjectDigest(subject),
    verifyCaller: () => ({ repository_id, initiator: actor() }),
    host: {
      seatTerminals: () => ({ status: 'observed', terminals: [] }),
      hcVersion: unused, closeoutTerminals: unused, seatRead: unused, childProcessCounts: unused, closeTerminal: unused,
    },
  };
  const pull = {
    number: pr, state: 'open', is_draft: false, head_sha, head_ref: 'topic', base_ref: 'main', base_sha: 'b'.repeat(40),
    files: [] as string[], closes: [8], refs: [], merge_hold: { status: 'none' }, acceptance: { status: 'not_accepted' },
    required_check: { status: 'success', contexts: [], completed_at: '' }, tier: 'high', dual_review: true,
    second_review: 'pending', gatekeeper_review: 'none', review_fail: null, writer_models: ['gemini-4'], writer_family: 'google',
    review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } },
  } satisfies Partial<BoardPullRequestV1>;
  const board = {
    repository, parent: { number: parent, state: 'open' }, items: [], pull_requests: [pull],
    plan: { status: 'absent' }, merge_hold: { status: 'none' }, issue_bodies: { '8': { status: 'observed', body: 'Review changes.' } },
  } as unknown as BoardV1;
  const repo = { id: Number(repository_id), full_name: repository, default_branch: 'main' };
  const head = { ref: 'topic', sha: head_sha, repo };
  const issue = (number: number) => ({
    number, state: 'open', title: 'Item', html_url: 'https://github.com/o/r/issues/' + number, labels: [], milestone: null,
    repository_url: 'https://api.github.com/repos/o/r', body: null, comments: 0, issue_dependencies_summary: { total_blocked_by: 0 },
    sub_issues_summary: { total: number === parent ? 1 : 0 }, parent_issue_url: number === parent ? null : 'https://api.github.com/repos/o/r/issues/7',
  });
  const parentIssue = issue(parent);
  const thread = [proposal, evidence];
  const reads: string[] = [], markers: string[] = [], launches: string[] = [], placements: string[] = [];
  const lock = join(state, 'board/review-start-101.lock');
  const collectBoard = mock(async (_input: BoardCollectAsyncInput) => {
    expect(existsSync(lock)).toBe(true);
    return board;
  });
  const ports: BoardCosignPorts = {
    collectBoard,
    gh_runner: args => {
      const endpoint = args[3]!;
      reads.push(endpoint);
      const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
      if (endpoint === 'repos/{owner}/{repo}' || endpoint === 'repos/o/r') return ok(repo);
      if (endpoint === 'repos/o/r/issues/7') return ok(parentIssue);
      if (endpoint === 'repos/o/r/collaborators/owner/permission') return ok({ permission: 'write', user: { login: 'owner' } });
      if (endpoint === 'repos/o/r/issues/7/sub_issues?per_page=50') return ok([[issue(8)]]);
      if (endpoint === 'repos/o/r/pulls/42') return ok({
        number: pr, html_url: 'https://github.com/o/r/pull/42', state: 'open', merged: false, merged_at: null, draft: false,
        body: 'Closes #8', updated_at: null, changed_files: 1, comments: thread.length, review_comments: 0, mergeable: true,
        base: { ref: 'main', sha: pull.base_sha, repo }, head,
      });
      if (endpoint === 'repos/o/r/issues/42/comments?per_page=20&page=1'
        || endpoint === 'repos/{owner}/{repo}/issues/42/comments?per_page=20&page=1') return ok(thread);
      return unused();
    },
    reviewLaunch: async (seat, _labels, cwd, route) => {
      if (route.id === null) return unused();
      launches.push(seat);
      return { runtime: route.seat.runtime, tab: 'review', argv: route.seat.runtime === 'codex' ? restricted(cwd) : [route.seat.runtime] };
    },
    reviewPorts: {
      probeSeatPool: mock(() => gatekeeper === 'pi' ? [...probes, piProbe] : probes),
      readPullRequestBody: () => ({ status: 'observed', text: 'Closes #8' }),
      readIssueBody: issue => ({ status: 'observed', issue, title: 'Item', body: 'Review changes.' }),
      comment: (_pr, body) => url(100 + markers.push(body)),
      claudeRepositoryRefusal: () => null,
      resolveSpace: () => ({ id: 'space', tabs: [] }),
      placePane: placement => {
        if (placement.command !== 'tab.new') return unused();
        placements.push((placement.args.argv as string[]).at(-1)!);
        return { terminal: 't' + placements.length, extra: 'private' };
      },
      codexStartup: { readTerminal: () => seatTerminal('t1', 'codex'), sendKeys: unused },
    },
    standalonePorts: {
      launch: async (seat, _labels, _env, cwd, options) => {
        launches.push('standalone');
        const route = options.planned;
        if (!route?.id || seat !== 'gatekeeper' || route.seat.runtime !== 'codex') return unused();
        return {
          effective: route.seat, effectiveId: route.id, modeKnown: true, agentArgv: [], sandboxWrap: unused,
          launch: { protocol: 1, kind: 'seat_launch', seat, runtime: 'codex', source: 'seats', brief: '', limits: [], labels: [],
            name: null, tab: 'cosign', ownerException: null, argv: restricted(cwd) },
        };
      },
      resolveSpace: () => ({ id: 'space', name: 'space', folder: repo_root, machine: null, active: true, tabs: [] }),
      placePane: () => ({ terminal: 't7' }),
      codexStartup: {
        sendKeys: unused, readTerminal: () => seatTerminal('t7', 'codex'),
      },
    },
  };
  const run = (overrides: BoardCosignPorts = {}) => runBoardCosign(input, { ...ports, ...overrides });
  const reserved = () => readCosignLaunch(env, subject);
  return { input, ports, run, actor, repo, parentIssue, head, pull, thread, lock, collectBoard, reads, markers, launches, placements, reserved, ref };
}

test('seat preflight requires a local bound orchestrator with verified native evidence', () => {
  const verify = native.readCosignInitiator;
  const f = fixture();
  const assignment = { ok: true, result: { repository_id, role: 'orchestrator', thread_id: 'orchestrator' } } as const;
  const caller = spyOn(mailbox, 'mailboxClientRequest').mockReturnValue(assignment);
  const actor = spyOn(native, 'readCosignInitiator').mockImplementation(input => {
    expect(input.repository_id).toBe(repository_id);
    expect(input.callerAssignment()).toBe(assignment);
    expect(input.env).toBe(f.input.env);
    return codex;
  });
  const preflight = () => verifyBoardCosignInitiator(f.input);
  const { HOME } = profileEnv(root, 'cloud');
  expect(() => verifyBoardCosignInitiator({ env: { HOME } })).toThrow(expect.objectContaining({ code: 'remote_only' }));
  spyOn(binding, 'seatMailboxKey').mockReturnValue('fixture-binding').mockReturnValueOnce(null);
  expect(preflight).toThrow('mail_caller_unbound');
  expect(caller).not.toHaveBeenCalled();
  const unverified = expect.objectContaining({ code: 'caller_unverified' });
  caller.mockReturnValueOnce({ ok: false, error: 'mail_caller_unbound' });
  expect(preflight).toThrow(unverified);
  expect(actor).not.toHaveBeenCalled();
  expect(caller).toHaveBeenCalledExactlyOnceWith(f.input.env, 'fixture-binding', { op: 'caller_assignment' });
  const hcGet = mock(unused);
  caller.mockReturnValueOnce({ ok: true, result: { repository_id, role: 'worker', thread_id: 'issue:8' } });
  actor.mockImplementationOnce(input => verify({ ...input, env: { ...input.env, HC_TERMINAL_ID: 't1' } },
    { hcGet, readSeatSession: unused, osAccountHome: unused }));
  expect(preflight).toThrow(unverified);
  expect(hcGet).not.toHaveBeenCalled();
  actor.mockImplementationOnce(unused);
  expect(preflight).toThrow(unverified);
  expect(preflight()).toEqual({ repository_id, initiator: codex });
});

test('the host verifies the assigned caller before repository reads and requires an explicit proposal', async () => {
  const f = fixture();
  const { HOME } = profileEnv(root, 'cloud');
  await expect(runBoardCosign({ ...f.input, env: { HOME } }, f.ports)).rejects.toMatchObject({ code: 'remote_only' });
  f.actor.mockImplementationOnce(() => { throw new BoardCosignError('caller_unverified'); });
  await expect(f.run()).rejects.toMatchObject({ code: 'caller_unverified' });
  await expect(runBoardCosign({ ...f.input, decision_url: '' }, f.ports)).rejects.toThrow();
  expect(binding.seatMailboxKey).not.toHaveBeenCalled();
  expect(f.reads).toEqual([]);
  expect(f.collectBoard).not.toHaveBeenCalled();
  expect(f.launches).toEqual([]);
});

test('a different repository, including a different origin behind the same board name, cannot start a seat', async () => {
  const f = fixture();
  const original = { status: 0, stdout: JSON.stringify(f.repo) };
  f.repo.id = 102;
  await expect(f.run()).rejects.toMatchObject({ code: 'repository_unverified' });
  expect(f.collectBoard).not.toHaveBeenCalled();
  const gh_runner: BoardCosignPorts['gh_runner'] = args => args[3] === 'repos/{owner}/{repo}' ? original : f.ports.gh_runner!(args);
  await expect(f.run({ gh_runner })).rejects.toMatchObject({ code: 'repository_unverified' });
  expect(f.launches).toEqual([]);
  expect(f.reserved()).toBeNull();
});

test('one lock covers the board, both High rows and the one elected reservation with its actual terminal', async () => {
  const f = fixture();
  await withReviewLock(repository_id, async () => {
    await expect(f.run()).rejects.toMatchObject({ code: 'review_lock_held' });
    expect(f.collectBoard).not.toHaveBeenCalled();
  }, f.input.env);
  const result = await f.run();
  const launch = f.reserved()!;
  expect(f.collectBoard).toHaveBeenCalledTimes(1);
  // The board reader refuses items of another repository unless the parent names its own.
  expect(f.collectBoard.mock.calls[0]![0]).toMatchObject({ parent, parent_repository: repository });
  expect(binding.seatMailboxKey).not.toHaveBeenCalled();
  expect(existsSync(f.lock)).toBe(false);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
  expect(f.markers).toHaveLength(2);
  expect(f.placements.map(packet => parseReviewPacket(packet)?.seat)).toEqual(['reviewer', 'gatekeeper']);
  expect(launch.launch).toBe(f.placements[0]!);
  expect(launch.review_packet_sha256).toBeDefined();
  expect(f.placements[1]).not.toContain('COSIGN-JSON');
  expect(result).toEqual({ status: 'submitted', mode: 'combined', seat: 'reviewer', terminal: 't1',
    request_id: launch.request.request_id, subject_sha256: cosignSubjectDigest(subject) });
  await expect(f.run()).rejects.toMatchObject({ code: 'already_reserved' });
  expect(f.placements).toHaveLength(2);
});

test('a pool with only the initiating family refuses before any reservation or review marker', async () => {
  const f = fixture();
  await expect(f.run({ reviewPorts: { ...f.ports.reviewPorts, probeSeatPool: () => [probes[0]!] } }))
    .rejects.toMatchObject({ code: 'no_independent_cosign_seat' });
  expect(f.reserved()).toBeNull();
  expect(f.markers).toEqual([]);
  expect(f.launches).toEqual([]);
});

test.each(['running', 'scope', 'family'])('one standalone start when combination is ineligible (%s)', async reason => {
  const f = fixture();
  f.actor.mockReturnValue(claude);
  if (reason === 'running') f.thread.push(comment(3, REVIEW_START_HEADER + '\nSubject: ' + head_sha + '\nSeat: gatekeeper'));
  if (reason === 'scope') f.pull.files.push(scope);
  if (reason === 'family') {
    f.pull.writer_models = ['gpt-6'];
    f.pull.writer_family = 'openai';
  }
  const result = await f.run();
  expect(result).toEqual({ status: 'submitted', mode: 'standalone', seat: 'gatekeeper', terminal: 't7',
    request_id: f.reserved()!.request.request_id, subject_sha256: cosignSubjectDigest(subject) });
  expect(f.launches).toEqual(['standalone']);
  expect(f.ports.reviewPorts!.probeSeatPool).toHaveBeenCalledTimes(1);
  expect(quota.readQuotaReport).toHaveBeenCalledTimes(1);
  expect(f.markers).toHaveLength(0);
  expect(f.placements).toHaveLength(0);
});

test('a changed board head, worktree or caller cannot reserve or submit', async () => {
  const f = fixture();
  f.pull.head_sha = 'c'.repeat(40);
  await expect(f.run()).rejects.toMatchObject({ code: 'pull_request_changed' });
  f.pull.head_sha = head_sha;
  writeFileSync(f.ref, 'c'.repeat(40) + '\n');
  await expect(f.run()).rejects.toMatchObject({ code: 'worktree_unverified' });
  writeFileSync(f.ref, head_sha + '\n');
  f.actor.mockReturnValueOnce(codex).mockReturnValueOnce(claude);
  await expect(f.run()).rejects.toMatchObject({ code: 'caller_unverified' });
  expect(f.reserved()).toBeNull();
  expect(f.markers).toHaveLength(0);
  expect(f.placements).toHaveLength(0);
  expect(f.launches).not.toContain('standalone');
});

test('the operator digest must match the live proposal before either route probes or launches', async () => {
  const f = fixture();
  const expectedSubject = cosignSubjectDigest({ ...subject, scope: ['src/other.ts'] });
  for (const stale of [{ expectedSubject }, { expectedHead: 'c'.repeat(40) }]) {
    await expect(runBoardCosign({ ...f.input, ...stale }, f.ports)).rejects.toMatchObject({ code: 'pull_request_changed' });
  }
  expect(f.ports.reviewPorts!.probeSeatPool).not.toHaveBeenCalled();
  expect(f.launches).toEqual([]);
  expect(f.reserved()).toBeNull();
});

test.each([
  ['assignment', 'caller_unverified'], ['evidence', 'pull_request_changed'], ['head', 'head_drift'], ['worktree', 'worktree_unverified'],
] as const)('a combined preflight cannot reserve after a change to the %s', async (change, code) => {
  const f = fixture();
  const reviewLaunch: NonNullable<BoardCosignPorts['reviewLaunch']> = async (...args) => {
    const launch = await f.ports.reviewLaunch!(...args);
    if (change === 'assignment') f.actor.mockImplementation(() => { throw new BoardCosignError('caller_unverified'); });
    if (change === 'evidence') f.thread[1] = comment(2, evidence.body + ' New evidence.');
    if (change === 'head') f.head.sha = 'c'.repeat(40);
    if (change === 'worktree') writeFileSync(f.ref, 'c'.repeat(40) + '\n');
    return launch;
  };
  await expect(f.run({ reviewLaunch })).rejects.toMatchObject({ code });
  expect(f.launches).toEqual(['gatekeeper']);
  expect(f.reserved()).toBeNull();
  expect(f.markers).toEqual([]);
  expect(f.placements).toEqual([]);
});

test('a closed parent after both preflights stops the combined reservation', async () => {
  const f = fixture();
  const resolveSpace = () => {
    f.parentIssue.state = 'closed';
    return { id: 'space', tabs: [] };
  };
  await expect(f.run({ reviewPorts: { ...f.ports.reviewPorts, resolveSpace } })).rejects.toMatchObject({ code: 'board_closed' });
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
  expect(f.reserved()).toBeNull();
  expect(f.markers).toEqual([]);
  expect(f.placements).toEqual([]);
});

test('standalone rechecks the live decision after resolving the launch space', async () => {
  const f = fixture();
  f.actor.mockReturnValue(claude);
  f.pull.files.push(scope);
  const placePane = mock(unused);
  const standalonePorts = {
    ...f.ports.standalonePorts, placePane,
    resolveSpace: () => {
      f.thread[0] = comment(1, serializeCosignProposal({
        head_sha, kind: 'scope_growth', decision: 'Another decision.', scope: [scope], evidence: [url(2)],
      }));
      return { id: 'space', name: 'space', folder: f.input.repo_root, machine: null, active: true, tabs: [] };
    },
  };
  await expect(f.run({ standalonePorts })).rejects.toMatchObject({ code: 'pull_request_changed' });
  expect(f.launches).toEqual(['standalone']);
  expect(placePane).not.toHaveBeenCalled();
  expect(f.reserved()).toBeNull();
});

test('revocation during the marker holds the reservation without placement, release or sibling', async () => {
  const f = fixture();
  const result = await f.run({ reviewPorts: {
    ...f.ports.reviewPorts,
    comment: (number, body) => {
      const posted = f.ports.reviewPorts!.comment!(number, body);
      f.actor.mockReturnValue({ ...codex, session_id: 'replacement' });
      return posted;
    },
  } });
  expect(result).toMatchObject({ status: 'launch_unknown', terminal: null, request_id: f.reserved()!.request.request_id });
  expect(f.markers).toHaveLength(1);
  expect(f.placements).toEqual([]);
});

test('a stale citation after the signer starts prevents the independent High row', async () => {
  const f = fixture();
  const result = await f.run({ reviewPorts: {
    ...f.ports.reviewPorts,
    placePane: placement => {
      const placed = f.ports.reviewPorts!.placePane!(placement);
      f.thread[1] = comment(2, evidence.body + ' Edited.');
      return placed;
    },
  } });
  expect(result).toMatchObject({ status: 'launch_unknown', terminal: 't1', request_id: f.reserved()!.request.request_id });
  expect(f.markers).toHaveLength(1);
  expect(f.placements).toEqual([f.reserved()!.launch]);
});

test('a revoked caller cannot confirm a restricted startup or launch the sibling', async () => {
  const f = fixture();
  f.actor.mockReturnValue(claude);
  const sendKeys = mock(unused);
  const readTerminal = () => {
    f.actor.mockImplementation(() => { throw new BoardCosignError('caller_unverified'); });
    return { ...seatTerminal('t1', 'codex'),
      records: { 'startup/trust': { state: 'blocked', app: 'codex', kind: 'permission' } } };
  };
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, codexStartup: { readTerminal, sendKeys } } });
  expect(result).toMatchObject({ status: 'launch_unknown', terminal: 't1', request_id: f.reserved()!.request.request_id });
  expect(sendKeys).not.toHaveBeenCalled();
  expect(f.markers).toHaveLength(1);
  expect(f.placements).toEqual([f.reserved()!.launch]);
});

test('an elected row refused before its marker or a thrown preflight never falls through to standalone', async () => {
  const f = fixture();
  await expect(f.run({ reviewPorts: { ...f.ports.reviewPorts, claudeRepositoryRefusal: () => 'untrusted' } }))
    .rejects.toMatchObject({ code: 'combined_start_refused' });
  await expect(f.run({ reviewLaunch: unused })).rejects.toThrow();
  expect(f.reserved()).toBeNull();
  expect(f.markers).toEqual([]);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
});

test('an unconfirmed review marker keeps the request for inspection and blocks a repeated start', async () => {
  const f = fixture();
  const comment = mock(() => { throw new Error('uncertain marker'); });
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, comment } });
  expect(result).toMatchObject({ status: 'launch_unknown', mode: 'combined', terminal: null, request_id: f.reserved()!.request.request_id });
  await expect(f.run()).rejects.toMatchObject({ code: 'already_reserved' });
  expect(comment).toHaveBeenCalledTimes(1);
  expect(f.placements).toEqual([]);
});

test('an unknown placement keeps its reservation and requires inspection without a second submission', async () => {
  const f = fixture();
  const placePane = mock(() => { throw new HerdrCoreError('herdr-app', 'timeout'); });
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, placePane } });
  expect(result).toEqual({ status: 'launch_unknown', mode: 'combined', seat: 'reviewer', terminal: null,
    request_id: f.reserved()!.request.request_id, subject_sha256: cosignSubjectDigest(subject) });
  expect(placePane).toHaveBeenCalledTimes(1);
  expect(f.markers).toHaveLength(1);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
});

test('an unconfirmed cosigner cannot borrow the terminal of the other High row', async () => {
  const f = fixture();
  const placePane = mock(() => ({ terminal: 't9' })).mockReturnValueOnce({ terminal: 'remote/t8' });
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, placePane } });
  expect(result).toMatchObject({ status: 'launch_unknown', mode: 'combined', seat: 'reviewer', terminal: null });
  expect(placePane).toHaveBeenCalledTimes(2);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
});

test('a partial High start exposes the elected terminal for inspection and starts no standalone seat', async () => {
  const f = fixture();
  f.actor.mockReturnValue(claude);
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, claudeRepositoryRefusal: () => 'untrusted' } });
  expect(result).toMatchObject({ status: 'launch_unknown', mode: 'combined', seat: 'gatekeeper', terminal: 't1' });
  expect(f.placements).toEqual([f.reserved()!.launch]);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
});

test.each([
  ['codex', 'ready', 'submitted'], ['codex', 'exited', 'exited'], ['codex', 'unknown', 'launch_unknown'], ['codex', 'timeout', 'launch_unknown'],
  ['pi', 'started', 'submitted'], ['pi', 'exited', 'exited'], ['pi', 'unknown', 'launch_unknown'],
] as const)('a combined %s startup that ends %s reports %s, keeps its reservation and still starts the sibling', async (host, startup, status) => {
  const f = fixture(host);
  f.actor.mockReturnValue(claude);
  const observe = {
    ...(startup === 'timeout' ? { timeoutMs: 0 } : {}),
    sendKeys: unused, wait: unused,
    readTerminal: () => {
      if (startup === 'unknown') throw new HerdrCoreError('hc', 'timeout');
      return startup === 'exited' ? seatTerminal('t1', null, 'finished') : seatTerminal('t1', host);
    },
  };
  const result = await f.run({ reviewPorts: { ...f.ports.reviewPorts, codexStartup: observe, piStartup: observe } });
  const launch = f.reserved()!;
  expect(launch.host).toBe(host);
  expect(result).toEqual({ status, mode: 'combined', seat: 'gatekeeper', terminal: 't1',
    request_id: launch.request.request_id, subject_sha256: cosignSubjectDigest(subject) });
  expect(f.placements.map(packet => parseReviewPacket(packet)?.seat)).toEqual(['gatekeeper', 'reviewer']);
  expect(f.launches).toEqual(['gatekeeper', 'reviewer']);
  await expect(f.run()).rejects.toMatchObject({ code: 'already_reserved' });
  expect(f.placements).toHaveLength(2);
});
