import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { parseReviewPacket, reviewPacket, REVIEW_LAUNCH_LINE } from '../../src/core/board/acceptance-gate/review';
import type { BoardPullRequestV1, BoardV1 } from '../../src/core/board/board-contract';
import { buildQuotaReport } from '../../src/core/board/seats-dispatch/quota';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { ASTRA_MODEL, PI_ASTRA_MODEL } from '../../src/core/board/seat-model-ids';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { decodeIssueComments } from '../../src/core/board/source';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { createCosignRequest, type CosignRequestV1 } from '../../src/core/review/cosign';
import { cosignInputRelativePath, renderCosignInput, renderCosignTask } from '../../src/core/review/cosign-packet';
import { planCosignSeat } from '../../src/effects/board/acceptance-gate/cosign-route';
import {
  jsonlReviewLaunchArgv, readReviewSeatPool, runReview, withReviewLock, type CombinedReviewCosign, type ReviewInput,
} from '../../src/effects/board/acceptance-gate/review';
import * as claudeTrust from '../../src/effects/board/claude-repository-trust';
import * as quota from '../../src/effects/board/quota';
import { globalConfigurationPath } from '../../src/effects/configuration/global-configuration';
import { readScopeCosign } from '../../src/effects/review/cosign-scope';
import { createCosignLaunch, recordCosignResult } from '../../src/effects/review/cosign-store';
import * as sessions from '../../src/effects/review/seat-session-evidence';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { tmpWorkspace } from '../helpers/repo-fixture';

const head_sha = 'a'.repeat(40), repository_id = '101', parent = 7, pr = 42;
const scope = 'src/effects/board/closeout.ts';
const initiator = { harness: 'codex', actual_model: 'gpt-6', session_id: 'orch' } as const;
const url = (id: number) => 'https://github.com/o/r/pull/42#issuecomment-' + id;
const comment = (id: number, body: string) => ({
  html_url: url(id), body, created_at: '2026-12-20T00:00:00Z', author_association: 'MEMBER', user: { login: 'owner' }, performed_via_github_app: null,
});
const proposal = comment(1, serializeCosignProposal({
  head_sha, kind: 'scope_growth', decision: 'Include closeout.', scope: [scope], evidence: [url(2)],
}));
const proof = comment(2, 'Joint decision (orchestrator + gatekeeper)\nCloseout shares the changed lock path, and its checks passed.');
const live = resolveCosignProposal({
  repository: 'o/r', repository_id, pr, head_sha, decision_url: url(1), writer: () => true,
  page: { truncated: false, comments: decodeIssueComments([proposal, proof], 'test') },
});
const probes: SeatPoolProbe[] = [
  { ...emptySeatPoolProbe('codex', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: ASTRA_MODEL, disabled: false }] },
  { ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
  { ...emptySeatPoolProbe('pi', 'available'), piProviders: { magpie: 'available' } },
];
const unused = (): never => { throw new Error('unexpected host call'); };
let home: string;
let restore: () => void;
beforeEach(() => {
  home = tmpWorkspace('cosign-review');
  const quotaRead = spyOn(quota, 'readQuotaReport').mockResolvedValue(buildQuotaReport([], 0));
  const evidence = spyOn(sessions, 'readRecordedSeatSessionEvidence').mockImplementation(unused);
  restore = () => { quotaRead.mockRestore(); evidence.mockRestore(); };
});
afterEach(() => {
  restore();
  rmSync(home, { recursive: true, force: true });
});

function fixture(pi = false) {
  const env = { HOME: home, PATH: '' };
  const worktreePath = join(home, 'worktree');
  mkdirSync(worktreePath);
  const seats = pi ? { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: PI_ASTRA_MODEL } } : DEFAULT_SEATS_CONFIG;
  const config = globalConfigurationPath(env);
  mkdirSync(dirname(config));
  writeFileSync(config, JSON.stringify({ seats, agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } } }));
  const markers: string[] = [], prompts: string[] = [], pages: string[] = [], launches: string[] = [], cosigners: string[] = [];
  const thread: ReturnType<typeof comment>[] = [];
  const pull = {
    number: pr, state: 'open', is_draft: false, head_sha, head_ref: 'topic', base_ref: 'main', base_sha: 'b'.repeat(40),
    files: [] as string[], closes: [2], refs: [], merge_hold: { status: 'none' }, acceptance: { status: 'not_accepted' },
    required_check: { status: 'success', contexts: [], completed_at: '' }, tier: 'high', dual_review: true,
    second_review: 'pending', gatekeeper_review: 'none', review_fail: null, writer_models: ['gemini-4'], writer_family: 'google',
    review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } },
  } satisfies Partial<BoardPullRequestV1>;
  const board = {
    repository: 'o/r', parent: { number: parent, state: 'open' }, items: [], pull_requests: [pull],
    plan: { status: 'absent' }, merge_hold: { status: 'none' }, issue_bodies: { '2': { status: 'observed', body: 'Review changes.' } },
  } as unknown as BoardV1;
  const input: ReviewInput = {
    env, repo_root: worktreePath, parent, pr, dry_run: false, readScopeCosign,
    host: {
      seatTerminals: () => ({ status: 'observed', terminals: [] }),
      hcVersion: unused, closeoutTerminals: unused, seatRead: unused, childProcessCounts: unused, closeTerminal: unused,
    },
    gh_runner: args => {
      const endpoint = args[3]!;
      if (endpoint === 'repos/o/r/collaborators/owner/permission') {
        return { status: 0, stdout: JSON.stringify({ permission: 'write', user: { login: 'owner' } }) };
      }
      if (!endpoint.startsWith('repos/{owner}/{repo}/issues/42/comments?')) return unused();
      pages.push(endpoint);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      const size = Number(params.get('per_page')), offset = (Number(params.get('page')) - 1) * size;
      return { status: 0, stdout: JSON.stringify(thread.slice(offset, offset + size)) };
    },
    launch: async (seat, labels, _cwd, route) => {
      if (route.id === null) return unused();
      if (labels.combinedCosign) cosigners.push(seat);
      launches.push(route.seat.runtime);
      return { argv: [route.seat.runtime], tab: 'review', runtime: route.seat.runtime };
    },
    ports: {
      probeSeatPool: () => probes,
      worktree: (ref, sha) => ref === pull.head_ref && sha === head_sha ? { path: worktreePath } : { refusal: 'head moved' },
      comment: (_pr, body) => url(100 + markers.push(body)),
      readPullRequestBody: () => ({ status: 'observed', text: 'Closes #2' }),
      readIssueBody: issue => ({ status: 'observed', issue, title: 'Review', body: 'Review changes.' }),
      writeReviewInputFile: () => 'review.md', claudeRepositoryRefusal: () => null,
      resolveSpace: () => ({ id: 'space', tabs: [] }),
      placePane: placement => {
        if (placement.command !== 'tab.new') return unused();
        prompts.push((placement.args.argv as string[]).at(-1)!);
        return { terminal: 't9' };
      },
      piStartup: {
        readTerminal: () => ({ address: 't9', state: 'finished', name: null, turn: 0, status: null, foreground: null, pid: null,
          reason: 'exited', labels: { [RH_LABEL.repository]: repository_id, [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: String(pr) } }),
        readOutput: () => ({ text: 'Error: Unknown provider "magpie"', complete: true, why: null }),
      },
    },
  };
  const run = async (overrides: Partial<ReviewInput> = {}, snapshot = board) => (await withReviewLock(repository_id, lock =>
    runReview({ ...input, ...overrides, locked_board: { board: snapshot, lock } }), env))!;
  return { board, pull, thread, env, worktreePath, markers, prompts, pages, launches, cosigners, input, run };
}

/** Reserve a standalone cosign for one parent. `record` finishes it with a COSIGNED native session. */
function standaloneCosign(env: NodeJS.ProcessEnv, worktreePath: string, parent_repository = 'o/r') {
  const request = createCosignRequest({ request_id: crypto.randomUUID(), subject: live.subject, initiator, review: { mode: 'standalone' } });
  const launch = jsonlReviewLaunchArgv(['claude'], renderCosignTask(request)).at(-1)!;
  const path = join(worktreePath, cosignInputRelativePath(request));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, renderCosignInput(request, live), { mode: 0o600 });
  createCosignLaunch(env, { request, launch, host: 'claude', parent, parent_repository, seat: 'gatekeeper' }, () => {});
  const record = () => {
    const signer = { session_id: 'gate', harness: 'claude', actual_model: 'opus' } as const;
    const answer = { protocol: 1, kind: 'repo-harness-cosign-answer', request_id: request.request_id,
      subject_sha256: request.subject_sha256, verdict: 'COSIGNED', reason: 'Evidence checked.' };
    recordCosignResult(env, live.subject, () => ({ signer, answer, matching_prompts: 1 }), () => {});
    return spyOn(sessions, 'readRecordedSeatSessionEvidence').mockReturnValue({
      ok: true, host: 'claude', session_id: signer.session_id, model: signer.actual_model, output: 'COSIGN-JSON\n' + JSON.stringify(answer),
    });
  };
  return { launch, record };
}

test('a scope receipt of a parent in another repository clears that board and no board with the same number', async () => {
  const { run, thread, env, worktreePath, pull, board } = fixture();
  pull.files.push(scope);
  thread.push(proposal, proof);
  standaloneCosign(env, worktreePath, 'o/plans').record();
  const decide = async (repository?: string) =>
    (await run({ dry_run: true }, { ...board, parent: { ...board.parent, repository } })).decisions[0];
  expect(await decide('o/plans')).toMatchObject({ action: 'start' });
  for (const other of [undefined, 'other/repo']) expect(await decide(other)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
});

test('a verified scope receipt survives ordinary seat fallback with one full REST read and one session replay', async () => {
  const { run, thread, env, worktreePath, pages, markers, launches, pull, input, board } = fixture(true);
  pull.files.push(scope);
  const plan = async () => (await run({ dry_run: true })).decisions[0];
  const refusal = { action: 'skip', reason: 'scope_growth' };
  thread.push(comment(3, 'Joint decision (orchestrator + gatekeeper)'));
  expect(await plan()).toMatchObject(refusal);
  thread.push(proposal, ...Array.from({ length: 18 }, (_, i) => comment(i + 4, 'Discussion.')), proof);
  const { launch, record } = standaloneCosign(env, worktreePath);
  expect(await plan()).toMatchObject(refusal);
  const evidence = record();
  pages.length = 0;
  const started = await run();
  expect(started.started.map(row => row.seat)).toEqual(['gatekeeper', 'reviewer']);
  // Both rows preflight before placement reveals the Pi exit.
  expect(launches).toEqual(['pi', 'claude', 'codex']);
  expect(started.started[0]!.substitution?.seat).toBe('gatekeeper');
  expect(new Set(pages).size).toBe(2);
  expect(pages).toHaveLength(2);
  expect(evidence).toHaveBeenCalledExactlyOnceWith({ host: 'claude', worktree: worktreePath, launch, session_id: 'gate' });
  const foreign = { ...board, parent: { ...board.parent, repository: 'other/repo' } };
  expect((await run({}, foreign)).decisions[0]).toMatchObject(refusal);
  const otherParent = { ...board, parent: { ...board.parent, number: parent + 1 } };
  expect((await run({ parent: parent + 1 }, otherParent)).decisions[0]).toMatchObject(refusal);
  expect((await run({ ports: { ...input.ports, worktree: () => ({ refusal: 'head moved' }) } })).decisions[0]).toMatchObject(refusal);
  thread[thread.length - 1] = comment(2, 'Joint decision (orchestrator + gatekeeper)\nCloseout is in scope for another reason.');
  expect(await plan()).toMatchObject(refusal);
  expect(evidence).toHaveBeenCalledTimes(1);
  thread[thread.length - 1] = proof;
  evidence.mockReturnValue({ ok: false, code: 'session_missing', message: 'missing' });
  expect(await plan()).toMatchObject(refusal);
  expect(markers).toHaveLength(4);
});

async function combination(f: ReturnType<typeof fixture>, actor: CosignRequestV1['initiator'] = initiator) {
  let request: CosignRequestV1;
  const reservations: string[] = [], startups: string[] = [];
  const pool = await readReviewSeatPool(f.env, f.input.ports!.probeSeatPool);
  const combinedCosign: CombinedReviewCosign = {
    pool,
    assertCurrent: path => expect(path).toBe(f.worktreePath),
    plan: ({ decision, routes, review }) => {
      for (const row of decision.seats) {
        const chosen = planCosignSeat({ ...pool, review, initiator: actor, candidate: routes[row.seat] });
        if (chosen.status !== 'planned' || chosen.review.mode !== 'combined') continue;
        request = createCosignRequest({ request_id: crypto.randomUUID(), subject: live.subject, initiator: actor, review });
        return row.seat;
      }
      return null;
    },
    prepare: ({ decision, start, route, runtime, seatArgv, reviewPacket: packet, worktreePath }) => {
      expect(worktreePath).toBe(f.worktreePath);
      expect(seatArgv).toEqual([route.seat.runtime]);
      expect(packet).toBe(reviewPacket(decision, start, runtime));
      const argv = jsonlReviewLaunchArgv(seatArgv, renderCosignTask(request, packet));
      const { launch } = createCosignLaunch(f.env, {
        request, parent, parent_repository: 'o/r', seat: start.seat, host: runtime, launch: argv.at(-1)!, review_packet_sha256: sha256Prefixed(packet),
      }, () => {});
      reservations.push(launch);
      return { argv };
    },
    observeStartup: status => { startups.push(status); },
  };
  return { combinedCosign, reservations, startups };
}

test('one selected High row takes the exact combined launch and the other keeps its independent review packet', async () => {
  const f = fixture();
  const { combinedCosign, reservations } = await combination(f);
  const result = await f.run({ combinedCosign });
  expect(result.decisions[0]).toMatchObject({ seats: [{ seat: 'gatekeeper' }, { seat: 'reviewer' }] });
  expect(result.started.map(row => row.seat)).toEqual(['reviewer', 'gatekeeper']);
  expect(f.prompts.map(prompt => parseReviewPacket(prompt)?.seat)).toEqual(['reviewer', 'gatekeeper']);
  expect(f.prompts[1]).not.toContain('COSIGN-JSON');
  expect(f.cosigners).toEqual(['reviewer']);
  expect(reservations).toEqual([f.prompts[0]!]);
  expect(reservations[0]!.split(REVIEW_LAUNCH_LINE)).toHaveLength(2);
  expect(f.markers).toHaveLength(2);
});

test('combined Claude trust is read-only on either row and a refused signer leaves no sibling start', async () => {
  const f = fixture();
  const { claudeRepositoryRefusal: _override, ...ports } = f.input.ports!;
  const trust = spyOn(claudeTrust, 'claudeRepositoryRefusal').mockReturnValue('untrusted');
  try {
    const reviewer = await combination(f);
    const refused = await f.run({ ports, combinedCosign: reviewer.combinedCosign });
    expect(trust).toHaveBeenCalledExactlyOnceWith(f.worktreePath, f.env, 'read_only');
    expect(refused.refused).toEqual([{ pr, reason: 'untrusted' }]);
    expect(refused.started).toEqual([]);
    expect(reviewer.reservations).toEqual([]);
    expect(f.markers).toEqual([]);
    expect(f.prompts).toEqual([]);

    trust.mockClear();
    const gatekeeper = await combination(f, { ...initiator, harness: 'claude', actual_model: 'opus' });
    const partial = await f.run({ ports, combinedCosign: gatekeeper.combinedCosign });
    expect(trust).toHaveBeenCalledExactlyOnceWith(f.worktreePath, f.env, 'read_only');
    expect(partial.started.map(row => row.seat)).toEqual(['gatekeeper']);
    expect(partial.refused).toEqual([{ pr, reason: 'untrusted' }]);
    expect(gatekeeper.reservations).toEqual(f.prompts);

    trust.mockClear();
    const ordinary = await f.run({ ports });
    expect(trust).toHaveBeenCalledExactlyOnceWith(f.worktreePath, f.env);
    expect(ordinary.started.map(row => row.seat)).toEqual(['gatekeeper']);
    expect(ordinary.refused).toEqual([{ pr, reason: 'untrusted' }]);
  } finally { trust.mockRestore(); }
});

test('a revoked combined start cannot write the review input or preflight either row', async () => {
  const f = fixture();
  const { combinedCosign } = await combination(f);
  const writeReviewInputFile = mock(unused);
  const assertCurrent = () => { throw new Error('revoked'); };
  await expect(f.run({ ports: { ...f.input.ports, writeReviewInputFile }, combinedCosign: { ...combinedCosign, assertCurrent } }))
    .rejects.toThrow('revoked');
  expect(writeReviewInputFile).not.toHaveBeenCalled();
  expect(f.launches).toEqual([]);
  expect(f.markers).toEqual([]);
  expect(f.prompts).toEqual([]);
});

test('a combined reviewer reservation failure stops before either marker or submission', async () => {
  const f = fixture();
  const { combinedCosign } = await combination(f);
  const prepare = () => { throw new Error('already reserved'); };
  await expect(f.run({ combinedCosign: { ...combinedCosign, prepare } })).rejects.toThrow('already reserved');
  expect(f.markers).toEqual([]);
  expect(f.prompts).toEqual([]);
});

test('a reserved Pi exit never retries on the available Codex route and the independent High row still starts', async () => {
  const f = fixture(true);
  const { combinedCosign, reservations, startups } = await combination(f, { ...initiator, harness: 'claude', actual_model: 'opus' });
  const result = await f.run({ combinedCosign });
  expect(f.launches).toEqual(['pi', 'claude']);
  expect(reservations).toEqual([f.prompts[0]!]);
  expect(startups).toEqual(['exited']);
  expect(result.refused).toHaveLength(1);
  expect(result.started.map(row => row.seat)).toEqual(['reviewer']);
});

test('an explicit combination cannot clear its own scope gate, start a later review or replace a declined row', async () => {
  const f = fixture();
  const blocked = { pool: await readReviewSeatPool(f.env, f.input.ports!.probeSeatPool), assertCurrent: unused,
    plan: unused, prepare: unused, observeStartup: unused };
  f.pull.files.push(scope);
  f.thread.push(proposal, proof);
  expect((await f.run({ combinedCosign: blocked })).decisions[0]).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  f.pull.files.length = 0;
  const claim = (sha: string) => 'repo-harness acceptance claim\nRound: 1\nSubject: ' + sha;
  for (const body of [
    'repo-harness review start\nSubject: ' + head_sha + '\nSeat: gatekeeper',
    claim(head_sha), claim('b'.repeat(40)),
    'repo-harness acceptance record\n\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 1 | pi (gpt-6) | `' + head_sha + '` | PASS |',
  ]) {
    f.thread.push(comment(3, body));
    expect((await f.run({ combinedCosign: blocked })).started).toEqual([]);
    f.thread.pop();
  }
  expect((await f.run({ dry_run: true, combinedCosign: blocked })).started).toEqual([]);
  expect((await f.run({ combinedCosign: { ...blocked, plan: () => null } })).started).toEqual([]);
  expect(f.launches).toEqual([]);
  expect(f.markers).toEqual([]);
  const ordinary = await f.run();
  expect(ordinary.started.map(row => row.seat)).toEqual(['gatekeeper', 'reviewer']);
  expect(f.prompts.every(prompt => !prompt.includes('COSIGN-JSON'))).toBe(true);
  expect(f.cosigners).toEqual([]);
});
