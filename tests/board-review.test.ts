import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractOpenReviewPublishThreads, parseReviewPacket, planReview, reviewGateSkip, reviewPacket, type ReviewDecisionV1, type ReviewOpenThreadsStateV1, type ReviewSeat } from '../src/core/board/review';
import { executeReview, matchingWorkerTerminals, OPEN_REVIEW_THREADS_PAGE_CAP, readOpenReviewThreads, withReviewLock, type ReviewPorts } from '../src/effects/board/review';
import { AGY_REVIEW_LAUNCH_ENV, AGY_REVIEW_LAUNCH_LINE, AGY_REVIEW_PROMPT_OPTION } from '../src/effects/board/agy-review-session';
import { effectiveGatekeeper, reviewSeatRoute, seatAccountQuotas } from '../src/core/board/seat-routing';
import { HerdrCoreError, RH_LABEL, seatLoginShell, type HcTerminal, type HerdrAppTab, type HerdrSeatPlacement } from '../src/effects/terminal/herdr-core';
import type { BoardPullRequestV1, BoardSeatTerminalReadV1, BoardV1 } from '../src/core/board/board';
import type { BoardCommentPageV1, BoardCommentV1, BoardPullRequestReadV1 } from '../src/core/board/source';
import { parseAcceptanceRecord, renderAcceptanceDispositionComment } from '../src/core/board/protocol-comments';
import { labeledSeatArgv, SeatProviderUnavailableError } from '../src/cli/commands/seats';
import type { SeatRouteV1 } from '../src/core/board/seat-routing';
import { DEFAULT_SEATS_CONFIG, type SeatConfigV1, type SeatId } from '../src/core/board/seats-settings';
import { acceptance, draftFastCheck, gatekeeperReview, mediumCarriedPasses, reviewRule, secondReview } from '../src/core/board/review-rules';
import { renderAcceptanceClaim, renderAcceptanceRecord, type ReviewPublishReceipt } from '../src/core/review/review-publish';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (number: number, extra: Partial<BoardPullRequestV1> = {}): BoardPullRequestV1 => ({
  number, url: '', state: 'open', is_draft: false, base_ref: 'main', base_sha: SHA, head_ref: `feat/${number}`, head_sha: SHA, head_committed_at: '', merged_at: null,
  closes: [number * 10], refs: [], files: [], cleared_hazard_paths: [], required_check: { status: 'success', completed_at: '', contexts: [] }, acceptance: { status: 'not_accepted' }, merge_readiness: null, merge_readiness_observed_at: null,
  tier: 'high', second_review: 'not_required', gatekeeper_review: 'none', writer_models: [], writer_family: null, merge_hold: { status: 'none' }, review_fail: null, review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } }, open_questions: { status: 'observed', questions: [] }, ...extra,
});
const board = (prs: BoardPullRequestV1[], holds: { issue: number; reason: string }[] = []): BoardV1 =>
  ({ default_branch: 'main', items: [], merge_hold: { status: 'none' }, pull_requests: prs, parent: { number: 1 }, plan: { status: 'observed', block: { holds } } }) as unknown as BoardV1;
const comment = (body: string, url = 'https://example.test/c'): BoardCommentV1 => ({ url, created_at: '2026-11-09T10:00:00Z', author_association: 'OWNER', body });
const marker = (head: string, url = 'https://example.test/m1', seat = 'gatekeeper') => comment(`repo-harness review start\nSubject: ${head}\nSeat: ${seat}`, url);
function releasedStarts(head: string, seat: ReviewSeat, count: number): BoardCommentV1[] {
  return Array.from({ length: count }, (_, index) => {
    const url = `https://example.test/start-${index}`;
    return [marker(head, url, seat), comment(`repo-harness review start status\nClaim: ${url}\nStatus: released`, `https://example.test/release-${index}`)];
  }).flat();
}
const record = (head: string, role = 'pi (gpt-6.1-sol)', verdict: 'PASS' | 'FAIL' = 'FAIL', seat?: 'gatekeeper' | 'reviewer') =>
  comment(`repo-harness acceptance record\n${seat === undefined ? '' : `Seat: ${seat}\n`}\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 1 | ${role} | \`${head}\` | ${verdict}: 1 P1 |`);
const page = (...comments: BoardCommentV1[]): BoardCommentPageV1 => ({ truncated: false, comments });

const GATEKEEPER: SeatRouteV1 = { id: 'gatekeeper', seat: DEFAULT_SEATS_CONFIG.gatekeeper, line: 'gatekeeper: gatekeeper (codex gpt-6.1-terra high)' };
function plan(prs: BoardPullRequestV1[], comments: BoardCommentPageV1 = page(), holds: { issue: number; reason: string }[] = [], gatekeeper = GATEKEEPER, reviewer: SeatConfigV1 = DEFAULT_SEATS_CONFIG.reviewer): readonly ReviewDecisionV1[] {
  return planReview({ board: board(prs, holds), comments: new Map(prs.map(entry => [entry.number, comments])), gatekeeper, reviewer });
}
const label = (decisions: readonly ReviewDecisionV1[]) => decisions.map(decision => decision.action === 'skip' ? `${decision.pr}:${decision.reason}` : `${decision.pr}:start`);

test('a ready, green pull request starts; every other state is skipped with its reason', () => {
  expect(label(plan([
    pr(1), pr(2, { is_draft: true }), pr(3, { required_check: { status: 'failure', completed_at: '', contexts: [] } }),
    pr(4, { acceptance: { status: 'accepted', via: 'record', accepted_at: '', evidence_url: '' } }), pr(5, { tier: 'low' }), pr(6, { state: 'closed' }),
    pr(7, { acceptance: { status: 'unknown', reason: 'comments_truncated', evidence_url: null } }),
  ]))).toEqual(['1:start', '2:draft', '3:ci_not_green', '4:accepted', '5:accepted', '6:not_open', '7:acceptance_unknown']);
});

const seatsOf = (decision: ReviewDecisionV1 | undefined) => decision?.action === 'start' ? decision.seats.map(entry => entry.seat) : [];

test('an unknown tier is reviewed as High; a head that no seat reviewed starts both seats, and the reviewer alone after a gatekeeper PASS', () => {
  const [start] = plan([pr(1, { tier: null, second_review: 'pending' })]);
  expect(start).toMatchObject({ action: 'start', tier: 'high' });
  expect(seatsOf(start)).toEqual(['gatekeeper', 'reviewer']);
  // A gatekeeper PASS of the head, also a carried one: that run starts the reviewer only.
  expect(seatsOf(plan([pr(1, { second_review: 'pending', gatekeeper_review: 'pass' })], page(record(SHA, undefined, 'PASS', 'gatekeeper')))[0])).toEqual(['reviewer']);
  // A gatekeeper FAIL of the head starts no reviewer: the fix goes back to the gatekeeper.
  expect(seatsOf(plan([pr(1, { second_review: 'pending', gatekeeper_review: 'fail' })])[0])).toEqual(['gatekeeper']);
  expect(seatsOf(plan([pr(1, { tier: 'high', second_review: 'recorded', gatekeeper_review: 'pass' })])[0])).toEqual(['gatekeeper']);
});

test('a Medium head prefers the gatekeeper unless the writer shares its family; an unknown writer family starts none', () => {
  const medium = (writer_family: BoardPullRequestV1['writer_family']) => plan([pr(1, { tier: 'medium', writer_family })]);
  expect(medium('anthropic')[0]).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }] });
  expect(medium('google')[0]).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }] });
  expect(medium('zhipu')[0]).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }] });
  expect(medium('deepseek')[0]).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }] });
  expect(medium('openai')[0]).toMatchObject({ action: 'start', seats: [{ seat: 'reviewer' }] });
  expect(label(medium(null))).toEqual(['1:writer_family_unknown']);
  const autopilot = { low_tier_skip: true };
  const mediumAuto = (writer_family: BoardPullRequestV1['writer_family'], comments = page(), head = SHA) =>
    planReview({ board: { ...board([pr(1, { tier: 'medium', writer_family, head_sha: head })]), autopilot }, comments: new Map([[1, comments]]), gatekeeper: GATEKEEPER });
  expect(mediumAuto('anthropic')[0]).toMatchObject({ action: 'start', tier: 'medium', round: 1, seats: [{ seat: 'gatekeeper', delta_from: null }] });
  expect(mediumAuto('openai')[0]).toMatchObject({ action: 'start', tier: 'medium', round: 1, seats: [{ seat: 'reviewer', delta_from: null }] });
  // Medium fix and conflict heads under auto-pilot start one cross-family seat with delta_from on the earlier reviewed head.
  expect(mediumAuto('anthropic', page(marker(OLD), record(OLD, undefined, 'FAIL', 'gatekeeper')))[0])
    .toMatchObject({ action: 'start', tier: 'medium', round: 2, seats: [{ seat: 'gatekeeper', delta_from: OLD }] });
  expect(mediumAuto('anthropic', page(marker(OLD), record(OLD, undefined, 'PASS', 'gatekeeper')))[0])
    .toMatchObject({ action: 'start', tier: 'medium', round: 2, seats: [{ seat: 'gatekeeper', delta_from: OLD }] });
  // High and unknown tiers under auto-pilot keep dual seats.
  expect(seatsOf(planReview({ board: { ...board([pr(1, { tier: 'high', writer_family: 'anthropic', second_review: 'pending' })]), autopilot }, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper', 'reviewer']);
  expect(seatsOf(planReview({ board: { ...board([pr(1, { tier: null, writer_family: 'anthropic', second_review: 'pending' })]), autopilot }, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper', 'reviewer']);
});

test('a pull request that links a plan-held issue is skipped; the others still start', () => {
  expect(label(plan([pr(1), pr(2)], page(), [{ issue: 10, reason: 'owner decision' }]))).toEqual(['1:plan_hold', '2:start']);
});

test('an absent plan skips every pull request of a parent with more than two children and none of a smaller parent', () => {
  const unplanned = (children: number) => ({ ...board([pr(1), pr(2)]), items: Array.from({ length: children }, (_, at) => ({ number: 10 + at, merge_hold: { status: 'none' } })), plan: { status: 'absent', truncated: false } }) as unknown as BoardV1;
  const comments = new Map([[1, page()], [2, page()]]);
  expect(label(planReview({ board: unplanned(3), comments, gatekeeper: GATEKEEPER }))).toEqual(['1:plan_unavailable', '2:plan_unavailable']);
  expect(planReview({ board: unplanned(3), comments, gatekeeper: GATEKEEPER })[0])
    .toMatchObject({ reason: 'plan_unavailable', detail: 'the plan is absent and #1 has 3 children; a parent with more than two children needs a plan' });
  expect(label(planReview({ board: unplanned(2), comments, gatekeeper: GATEKEEPER }))).toEqual(['1:start', '2:start']);
});

test('an unavailable plan names why the plan block does not decode', () => {
  const reason = 'plan block invalid: unsupported protocol 1';
  const undecoded = { ...board([pr(1)]), plan: { status: 'unavailable', comment_url: 'https://example.test/p1', reason } } as unknown as BoardV1;
  expect(planReview({ board: undecoded, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0])
    .toMatchObject({ action: 'skip', reason: 'plan_unavailable', detail: `the plan is unavailable: ${reason}` });
});

test('a marker covers one seat: a started gatekeeper leaves the reviewer of a fresh head free, and a marker without a seat covers none', () => {
  const pending = pr(1, { second_review: 'pending' });
  // No gatekeeper row yet: the reviewer still starts beside the started gatekeeper.
  expect(seatsOf(plan([pending], page(marker(SHA)))[0])).toEqual(['reviewer']);
  // A gatekeeper FAIL of the head holds the reviewer until a PASS.
  expect(plan([{ ...pending, gatekeeper_review: 'fail' }], page(marker(SHA)))[0]).toMatchObject({ reason: 'started', detail: `the gatekeeper started for ${SHA} and recorded fail; the reviewer starts after a PASS` });
  expect(seatsOf(plan([{ ...pending, gatekeeper_review: 'pass' }], page(marker(SHA), record(SHA, undefined, 'PASS')))[0])).toEqual(['reviewer']);
  expect(label(plan([{ ...pending, gatekeeper_review: 'pass' }], page(marker(SHA), marker(SHA, 'https://example.test/m2', 'reviewer'))))).toEqual(['1:started']);
  expect(seatsOf(plan([pr(1)], page(comment(`repo-harness review start\nSubject: ${SHA}`)))[0])).toEqual(['gatekeeper']);
});

test('a start marker covers its head; a truncated or missing comment page starts nothing', () => {
  expect(label(plan([pr(1)], page(marker(SHA))))).toEqual(['1:started']);
  expect(label(planReview({ board: board([pr(1)]), comments: new Map(), gatekeeper: GATEKEEPER }))).toEqual(['1:started']);
  expect(label(plan([pr(1)], { truncated: true, comments: [] }))).toEqual(['1:started']);
});

test('a released marker frees its head', () => {
  const released = comment('repo-harness review start status\nClaim: https://example.test/m1\nStatus: released', 'https://example.test/s');
  expect(label(plan([pr(1)], page(marker(SHA), released)))).toEqual(['1:start']);
});

test('two released review starts still allow a launch, and the third breaks the circuit', () => {
  const medium = pr(1, { tier: 'medium', writer_family: 'anthropic' });
  expect(seatsOf(plan([medium], page(...releasedStarts(SHA, 'gatekeeper', 2)))[0])).toEqual(['gatekeeper']);
  const [decision] = plan([medium], page(...releasedStarts(SHA, 'gatekeeper', 3)));
  expect(decision).toMatchObject({ action: 'skip', reason: 'launch_circuit_broken' });
  expect(decision).toHaveProperty('detail', expect.stringContaining(SHA));
  expect(decision).toHaveProperty('detail', expect.stringContaining('gatekeeper'));
});

test('released review starts on an earlier head do not count on the new head', () => {
  const medium = pr(1, { tier: 'medium', writer_family: 'anthropic' });
  expect(seatsOf(plan([medium], page(...releasedStarts(OLD, 'gatekeeper', 3)))[0])).toEqual(['gatekeeper']);
});

test('a High head still starts its gatekeeper when its reviewer has three released starts', () => {
  const high = pr(1, { second_review: 'pending' });
  expect(seatsOf(plan([high], page(...releasedStarts(SHA, 'reviewer', 3)))[0])).toEqual(['gatekeeper']);
});

test('a live marker takes precedence over three released review starts of the same seat and head', () => {
  const medium = pr(1, { tier: 'medium', writer_family: 'anthropic' });
  const live = { ...marker(SHA), created_at: '2026-11-09T11:00:00Z' };
  expect(label(plan([medium], page(...releasedStarts(SHA, 'gatekeeper', 3), live)))).toEqual(['1:started']);
});

test('the delta base of a seat is an earlier head that the seat reviewed by Seat:, start marker, or legacy model family; otherwise the whole diff', () => {
  const seatConfig = (model: string | null): SeatConfigV1 => ({ ...DEFAULT_SEATS_CONFIG.reviewer, runtime: model === null || model.startsWith('claude') || model === 'opus' ? 'claude' : 'pi', model });
  const base = (seat: ReviewSeat, comments: BoardCommentPageV1, reviewerModel: string | null = 'opus') => {
    const reviewerStart = seat === 'reviewer';
    const evidence = reviewerStart ? page(...comments.comments, record(SHA, undefined, 'PASS', 'gatekeeper')) : comments;
    const started = plan([pr(1, { second_review: 'pending', gatekeeper_review: reviewerStart ? 'pass' : 'none' })], evidence, [], GATEKEEPER, seatConfig(reviewerModel))[0];
    const entry = started.action === 'start' ? started.seats.find(candidate => candidate.seat === seat) : undefined;
    return entry === undefined ? `not ${seat}` : entry.delta_from;
  };
  const reviewerMarker = marker(OLD, 'https://example.test/m2', 'reviewer');
  const both = (comments: BoardCommentPageV1, reviewerModel: string | null = 'opus') => [base('gatekeeper', comments, reviewerModel), base('reviewer', comments, reviewerModel)];
  expect(both(page(marker(OLD)))).toEqual([null, null]);
  // One live start marker on OLD establishes the row's seat; a second marker on OLD leaves an unestablished row to model-family matching.
  expect(both(page(marker(OLD), record(OLD)))).toEqual([OLD, null]);
  expect(both(page(marker(OLD), reviewerMarker, record(OLD, 'claude (opus)')))).toEqual([null, OLD]);
  expect(both(page(marker(OLD), reviewerMarker, record(OLD, 'acceptor')))).toEqual([null, null]);
  // Explicit Seat: header overrides model-family attribution (e.g. a Pi DeepSeek reviewer vs a Pi DeepSeek gatekeeper-fallback).
  expect(both(page(marker(OLD), reviewerMarker, record(OLD, 'pi (magpie/cursor/deepseek-v41-flash-1017)', 'FAIL', 'reviewer')))).toEqual([null, OLD]);
  expect(both(page(marker(OLD), reviewerMarker, record(OLD, 'pi (magpie/cursor/deepseek-v41-flash-1017)', 'FAIL', 'gatekeeper')))).toEqual([OLD, null]);
  // Pre-#3353 legacy records without Seat: on a two-marker head still attribute via configured seat families.
  expect(both(page(marker(OLD), reviewerMarker, record(OLD, 'pi (magpie/cursor/deepseek-v41-flash-1017)')), 'magpie/cursor/deepseek-v41-flash-1017')).toEqual([null, OLD]);
  expect(both(page(marker(OLD), reviewerMarker, record(OLD)), 'magpie/cursor/deepseek-v41-flash-1017')).toEqual([OLD, null]);
});

function ports(overrides: Partial<ReviewPorts> = {}): ReviewPorts & { comments: string[]; tabs: Record<string, unknown>[] } {
  const comments: string[] = [];
  const tabs: Record<string, unknown>[] = [];
  return {
    comments, tabs,
    worktree: () => ({ path: '/tmp/w' }),
    comment: (_pr, body) => { comments.push(body); return `https://example.test/c${comments.length}`; },
    listSpaceTabs: () => [],
    seatTerminals: () => [],
    placePane: placement => { if (placement.command === 'tab.new') tabs.push(placement.args); },
    launch: async seat => ({ argv: ['agent'], tab: 'review', runtime: seat === 'reviewer' ? 'claude' : 'codex' }),
    ...overrides,
  };
}
const high = plan([pr(1)]);
const context = { repositoryId: '1', parent: 100, space: 's', dry_run: false, gatekeeper: GATEKEEPER, reviewer: DEFAULT_SEATS_CONFIG.reviewer };

test('each required seat opens its tab with its launch argv in the writer worktree, after its own marker; the launch gets the planned gatekeeper', async () => {
  const seats: string[] = [];
  const routes: SeatRouteV1[] = [];
  const p = ports({ launch: async (seat, _labels, _cwd, gatekeeper) => { seats.push(seat); routes.push(gatekeeper); return { argv: [seat], tab: seat, runtime: seat === 'reviewer' ? 'claude' : 'codex' }; } });
  // A High head that no seat reviewed starts both seats in one run (#3190 section 2.3).
  const pending = pr(1, { second_review: 'pending' });
  expect(await executeReview(plan([pending]), context, p)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }, { pr: 1, seat: 'reviewer' }] });
  expect(seats).toEqual(['gatekeeper', 'reviewer']);
  expect(routes[0]).toBe(GATEKEEPER);
  expect(p.comments[0]).toContain(`Subject: ${SHA}\nSeat: gatekeeper`);
  expect(p.comments[1]).toContain('Seat: reviewer');
  expect(p.tabs[1]).toMatchObject({ folder: '/tmp/w', name: 'reviewer', space: 's' });
  const argv = p.tabs[1]!.argv as string[];
  expect(argv.slice(0, -1)).toEqual(seatLoginShell(['reviewer', '--']));
  expect(parseReviewPacket(argv.at(-1)!)).toMatchObject({ pr: 1, head_sha: SHA, seat: 'reviewer' });
});

test('the light route starts the gatekeeper row on Pi DeepSeek Flash', async () => {
  const seats = DEFAULT_SEATS_CONFIG;
  const gatekeeper = reviewSeatRoute('gatekeeper-light', seats, seatAccountQuotas([], seats.routing));
  const launch = async (seat: ReviewSeat, _labels: unknown, _cwd: string, route: SeatRouteV1) => {
    expect(seat).toBe('gatekeeper');
    expect(route).toMatchObject({ id: 'gatekeeper-light', seat: { model: 'magpie/group/deepseek-v4.1-flash', effort: 'high' } });
    return { argv: ['pi'], tab: 'review', runtime: 'pi' as const };
  };
  const p = ports({ launch });
  const decisions = plan([pr(1, { tier: 'medium', writer_family: 'openai' })], page(), [], gatekeeper);
  expect(await executeReview(decisions, { ...context, gatekeeper }, p)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }] });
  expect(p.comments[0]).toContain('Seat: gatekeeper');
});

test('a signed-out reviewer leaves the whole High start decision without markers or tabs', async () => {
  const unavailable = new SeatProviderUnavailableError('The reviewer seat cannot launch. claude: Runtime signed out.');
  const checked: SeatId[] = [];
  const p = ports({ launch: async seat => {
    checked.push(seat);
    if (seat === 'reviewer') throw unavailable;
    return { argv: [seat], tab: seat, runtime: 'codex' };
  } });
  const decisions = plan([pr(1, { second_review: 'pending' })]);
  await expect(executeReview(decisions, context, p)).rejects.toBe(unavailable);
  expect(checked).toEqual(['gatekeeper', 'reviewer']);
  expect([p.comments, p.tabs]).toEqual([[], []]);
});

test('a review launch that unexpectedly returns agy stops before a marker or tab', async () => {
  const expectedMessage = 'The review launch returned agy for a seat planned on another runtime.';
  const decisions = plan([pr(1, { second_review: 'pending' })]);
  for (const agySeat of ['gatekeeper', 'reviewer']) {
    const p = ports({ launch: async seat => ({ argv: [seat], tab: seat, runtime: seat === agySeat ? 'agy' : 'codex' }) });
    await expect(executeReview(decisions, context, p)).rejects.toThrow(expectedMessage);
    expect([p.comments, p.tabs]).toEqual([[], []]);
  }
});

function nativeGatekeeperRoute(seat: 'gatekeeper' | 'gatekeeper-fallback' = 'gatekeeper-fallback') {
  const agy = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'agy', effort: null } as const;
  const seats = seat === 'gatekeeper'
    ? { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...agy, model: 'gemini-4-neon-xhigh' } }
    : { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': { ...agy, model: 'gemini-4-hydrogen-high' } };
  const quotas = seatAccountQuotas([], seats.routing);
  return effectiveGatekeeper(seats, { ...quotas,
    chatgpt: seat === 'gatekeeper' ? quotas.chatgpt : { ...quotas.chatgpt, state: 'exhausted', remaining: 0 },
    agy_gemini: { state: 'unknown', remaining: null },
  });
}

test.skipIf(process.platform === 'win32').each([
  ['gatekeeper-fallback', 0], ['gatekeeper-fallback', 1], ['gatekeeper', 0],
] as const)('an agy %s launch reports the production seat labeling result (hc exit %i)', async (seat, bindExit) => {
  const gatekeeper = nativeGatekeeperRoute(seat);
  expect(gatekeeper.id).toBe(seat);
  const root = mkdtempSync(join(tmpdir(), 'rh-agy-review-'));
  const hc = join(root, 'hc');
  const agy = join(root, 'agy');
  const labelCalls = join(root, 'labels');
  const env = { HOME: root, ZDOTDIR: root, PATH: `${root}:/usr/bin:/bin`, HC_TERMINAL_ID: 't9' };
  writeFileSync(hc, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const [command, json, separator, address, ...pairs] = process.argv.slice(2);
appendFileSync(${JSON.stringify(labelCalls)}, JSON.stringify([command, json, separator, address, ...pairs]) + '\\n');
if (${bindExit}) process.exit(${bindExit});
const labels = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
console.log(JSON.stringify({ address, state: 'live', turn: 0, labels }));
`, { mode: 0o700 });
  writeFileSync(agy, `#!/bin/sh\nprintf '%s\\n' "$${AGY_REVIEW_LAUNCH_ENV}"\n`, { mode: 0o700 });
  const tab = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const events: string[] = [];
  const p = ports({ agy: { hc, env }, placePane: placement => { if (placement.command === 'tab.new') tab.resolve(placement.args); }, launch: async (seat, labels, _cwd, route) => {
    expect(seat).toBe('gatekeeper');
    expect(route).toBe(gatekeeper);
    return { argv: labeledSeatArgv(seat, labels, [agy, '--agent', 'rh-gatekeeper-fallback'], env, 'new'), tab: 'review', runtime: 'agy' };
  } });
  const decisions = plan([pr(1)], page(), [], gatekeeper);
  const run = executeReview(decisions, { ...context, gatekeeper, observe: ({ kind }) => events.push(kind) }, p);
  try {
    const placement = await Promise.race([tab.promise, run.then(() => { throw new Error('the review finished without placing a tab'); })]);
    expect(placement).toMatchObject({ folder: '/tmp/w', name: 'review', space: 's' });
    expect(placement).not.toHaveProperty('task');
    expect(placement).not.toHaveProperty('labels');
    expect(events).toEqual([]);
    const [shell, ...args] = placement.argv as [string, ...string[]];
    const packet = args.at(-1)!;
    const launchId = packet.split(AGY_REVIEW_LAUNCH_LINE).at(-1)!;
    expect(packet).toContain('"reviewer":{"harness":"agy"');
    expect(args.at(-2)).toBe(AGY_REVIEW_PROMPT_OPTION);
    expect(args).toContain(`${AGY_REVIEW_LAUNCH_ENV}=${launchId}`);
    const expected = { pr: 1, seat: 'gatekeeper', head_sha: SHA, tier: 'high', round: 1 } as const;
    expect(parseReviewPacket(packet)).toEqual(expected);
    const result = spawnSync(shell, args, { env, cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(bindExit);
    const calls: string[][] = readFileSync(labelCalls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.slice(0, -1)).toEqual(['label', '--json', '--', 't9',
      `${RH_LABEL.seat}=gatekeeper`, `${RH_LABEL.repository}=1`, `${RH_LABEL.pr}=1`, `${RH_LABEL.parent}=100`]);
    const binding = call.at(-1)!;
    expect(binding).toStartWith(`${RH_LABEL.agyReview}=${launchId} `);
    expect(parseReviewPacket(binding)).toEqual(expected);
    expect(result.stdout.trim()).toBe(bindExit === 0 ? launchId : '');
    if (bindExit === 0) {
      expect(await run).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }], refused: [] });
      expect(events).toEqual(['started']);
      expect(p.comments).toHaveLength(1);
    } else {
      expect(await run).toMatchObject({ started: [], refused: [{ pr: 1, reason: 'the agy review launch could not bind its terminal' }] });
      expect(events).toEqual(['refused']);
      expect(p.comments[1]).toContain('Claim: https://example.test/c1\nStatus: released');
      const comments = p.comments.map((body, index) => comment(body, `https://example.test/c${index + 1}`));
      expect(plan([pr(1)], page(...comments), [], gatekeeper)[0]).toMatchObject({ action: 'start' });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dry run, and a worktree off the head, write no marker and open no seat', async () => {
  const dry = ports();
  await executeReview(high, { ...context, dry_run: true }, dry);
  const off = ports({ worktree: () => ({ refusal: 'not at head' }) });
  expect(await executeReview(high, context, off)).toMatchObject({ started: [], refused: [{ pr: 1, reason: 'not at head' }] });
  expect([dry.comments, dry.tabs, off.comments, off.tabs]).toEqual([[], [], [], []]);
});

test('a launch that sent nothing releases the marker; an ambiguous one keeps it', async () => {
  const failing = (reason: 'missing' | 'timeout') => ports({ placePane: () => { throw new HerdrCoreError('herdr-app', reason); } });
  const notSent = failing('missing');
  await expect(executeReview(high, context, notSent)).rejects.toThrow();
  expect(notSent.comments[1]).toContain('Claim: https://example.test/c1\nStatus: released');
  const unknown = failing('timeout');
  await expect(executeReview(high, context, unknown)).rejects.toThrow('launch_unknown');
  expect(unknown.comments).toHaveLength(1);
});

test('a reviewer seat on Pi starts after its marker and gets a packet for its own harness', async () => {
  const p = ports({ launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }) });
  const deepseekReviewer: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi', model: 'magpie/cursor/deepseek-v41-flash-1017', effort: null };
  const decisions = plan([pr(1, { second_review: 'pending', gatekeeper_review: 'pass' })], page(marker(SHA), record(SHA, 'pi (gpt-6.1-sol)', 'PASS', 'gatekeeper')), [], GATEKEEPER, deepseekReviewer);
  const result = await executeReview(decisions, context, p);
  expect(result.started).toMatchObject([{ seat: 'reviewer' }]);
  const packet = (p.tabs[0]!.argv as string[]).at(-1)!;
  expect(packet).toContain('"reviewer":{"harness":"pi"');
  await executeReview(decisions, context, p);
  expect((p.tabs[1]!.argv as string[]).at(-1)).not.toBe(packet);
});

test('the gatekeeper starts only when the effective gatekeeper is of another known family than the writer, and not Claude where the head needs that', () => {
  const route = (seat: SeatConfigV1, id: SeatRouteV1['id'] = 'gatekeeper-fallback'): SeatRouteV1 => (id === null ? { id, line: 'gatekeeper: none (chatgpt exhausted)' } : { id, seat, line: `gatekeeper: ${id}` });
  const seatConfig = (model: string | null): SeatConfigV1 => ({ ...DEFAULT_SEATS_CONFIG.reviewer, runtime: model === null || model.startsWith('claude') || model === 'opus' ? 'claude' : 'pi', model });
  const pi = route({ ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: 'magpie/cursor/deepseek-v41-flash-1017', effort: null });
  const claude = route({ ...DEFAULT_SEATS_CONFIG.reviewer });
  const medium = pr(1, { tier: 'medium', writer_family: 'anthropic' });
  expect(label(plan([medium], page(), [], pi))).toEqual(['1:start']);
  // When the effective gatekeeper matches the writer family, Medium routing falls back to the reviewer seat; it skips only if the reviewer also matches or has no known family.
  expect(plan([medium], page(), [], claude)[0]).toMatchObject({ action: 'skip', reason: 'review_family_unavailable', detail: 'the reviewer family anthropic is the writer family' });
  expect(label(plan([medium], page(), [], claude, seatConfig('gpt-6.1-terra')))).toEqual(['1:start']);
  // A High head with a pending Claude review needs a non-Claude gatekeeper; one with no second review takes a Claude gatekeeper.
  expect(label(plan([pr(1, { second_review: 'pending' }), pr(2)], page(), [], claude))).toEqual(['1:review_family_unavailable', '2:start']);
  // There the Claude reviewer gives the different-family row, so a gatekeeper of the writer family still starts.
  expect(label(plan([pr(1, { writer_family: 'openai', second_review: 'pending' })]))).toEqual(['1:start']);
  expect(label(plan([pr(1, { tier: 'high', writer_family: 'openai' })], page(), [], route({ ...DEFAULT_SEATS_CONFIG.gatekeeper, model: null })))).toEqual(['1:review_family_unavailable']);
  // A gatekeeper model with no known family is named by its field; the route line that holds the value stays out of the skip.
  const pasted = { id: 'gatekeeper', seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, model: 'sk-live-0123456789' }, line: 'gatekeeper: gatekeeper (codex sk-live-0123456789 high; chatgpt ok)' } as const;
  expect(plan([pr(1, { tier: 'high', writer_family: 'openai' })], page(), [], pasted)[0])
    .toMatchObject({ detail: 'the model of seats.gatekeeper.model has no known family; gatekeeper: gatekeeper' });
  expect(plan([pr(1)], page(), [], route(DEFAULT_SEATS_CONFIG.gatekeeper, null))[0]).toMatchObject({ reason: 'review_family_unavailable', detail: 'no gatekeeper seat can launch; gatekeeper: none (chatgpt exhausted)' });
  // The reviewer and the gatekeeper of one family are not independent; an unknown reviewer family starts no reviewer.
  const sameFamily = plan([pr(1, { second_review: 'pending' })], page(), [], GATEKEEPER, seatConfig('gpt-6.1-terra'))[0];
  expect(sameFamily).toMatchObject({ action: 'skip', reason: 'review_family_unavailable' });
  // After the gatekeeper PASS the reviewer is the seat of the head, so its own family check applies.
  const passedPage = page(marker(SHA), record(SHA, undefined, 'PASS', 'gatekeeper'));
  const passed = (reviewerModel: string | null) => label(plan([pr(1, { second_review: 'pending', gatekeeper_review: 'pass' })], passedPage, [], GATEKEEPER, seatConfig(reviewerModel)));
  expect(passed('gpt-6.1-terra')).toEqual(['1:review_family_unavailable']);
  expect(passed(null)).toEqual(['1:review_family_unavailable']);
  // The skip names the field, never the value: a credential pasted as the model stays out of the output.
  const unknownReviewer = plan([pr(1, { second_review: 'pending', gatekeeper_review: 'pass' })], passedPage, [], GATEKEEPER, seatConfig('sk-live-secret'))[0];
  expect(unknownReviewer).toMatchObject({ detail: 'the model of seats.reviewer.model has no known family, so its row cannot count as another family' });
  expect(passed('magpie/cursor/deepseek-v41-flash-1017')).toEqual(['1:start']);
  // A started gatekeeper counts by its recorded row, not by the current route: a fallback gatekeeper of another family than the reviewer opens the relay; a gatekeeper of the reviewer family does not.
  const fallback = route({ ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: 'magpie/cursor/deepseek-v41-flash-1017', effort: null });
  const pending = pr(1, { second_review: 'pending', gatekeeper_review: 'pass' });
  expect(label(plan([pending], page(marker(SHA), record(SHA, 'pi (gpt-6.1-sol)', 'PASS', 'gatekeeper')), [], fallback, seatConfig('magpie/cursor/deepseek-v41-flash-1017')))).toEqual(['1:start']);
  expect(label(plan([pending], page(marker(SHA), record(SHA, 'pi (magpie/cursor/deepseek-v41-flash-1017)', 'PASS', 'gatekeeper')), [], fallback, seatConfig('magpie/cursor/deepseek-v41-flash-1017')))).toEqual(['1:review_family_unavailable']);
  expect(plan([pending], page(marker(SHA), record(SHA, 'pi', 'PASS', 'gatekeeper')))[0]).toMatchObject({
    action: 'skip', reason: 'review_family_unavailable', detail: 'the gatekeeper PASS has no recorded model family',
  });
  // A Medium head written by OpenAI selects the reviewer even if no gatekeeper can launch, and fails closed if reviewer matches writer family.
  expect(label(plan([pr(1, { tier: 'medium', writer_family: 'openai' })], page(), [], route(DEFAULT_SEATS_CONFIG.gatekeeper, null)))).toEqual(['1:start']);
  expect(plan([pr(1, { tier: 'medium', writer_family: 'openai' })], page(), [], GATEKEEPER, seatConfig('gpt-6.1-terra'))[0]).toMatchObject({
    action: 'skip', reason: 'review_family_unavailable', detail: 'the reviewer family openai is the writer family',
  });
  expect(plan([pr(1, { tier: 'medium', writer_family: 'anthropic' })], page(), [], route(DEFAULT_SEATS_CONFIG.gatekeeper, null))[0]).toMatchObject({
    action: 'skip', reason: 'review_family_unavailable', detail: 'no gatekeeper seat can launch; gatekeeper: none (chatgpt exhausted)',
  });
});

test('a disposed gatekeeper FAIL supplies no family to a model-less gatekeeper PASS', () => {
  const url = 'https://github.com/example/repo/pull/1#issuecomment-10';
  const fail = comment(`${record(SHA).body}\n\nFindings:\n\n- P1 resolved-finding at src/review.ts:1: Resolved.`, url);
  const disposition = comment(renderAcceptanceDispositionComment({
    record: url, subject: SHA, findings: ['resolved-finding'], decision: 'https://github.com/example/repo/issues/1#issuecomment-11',
  }));
  const comments = page(fail, disposition, record(SHA, 'pi', 'PASS', 'gatekeeper'));
  const verdict = gatekeeperReview({ head_sha: SHA, comments } as BoardPullRequestReadV1);
  expect(verdict).toBe('pass');
  expect(plan([pr(1, { second_review: 'pending', gatekeeper_review: verdict })], comments)[0]).toMatchObject({
    action: 'skip', reason: 'review_family_unavailable', detail: 'the gatekeeper PASS has no recorded model family',
  });
});

test('a reviewer that sent nothing releases its own marker and leaves the started gatekeeper alone', async () => {
  // The gatekeeper's marker and PASS row of an earlier run stay; only the failed reviewer marker is released.
  const passed = page(marker(SHA), record(SHA, 'pi (gpt-6.1-sol)', 'PASS'));
  const p = ports({ placePane: () => { throw new HerdrCoreError('herdr-app', 'missing'); } });
  await expect(executeReview(plan([pr(1, { second_review: 'pending', gatekeeper_review: 'pass' })], passed), context, p)).rejects.toThrow();
  expect(p.comments).toHaveLength(2);
  expect(p.comments[1]).toContain('Claim: https://example.test/c1\nStatus: released');
});

test('a second run under the held repository lock starts nothing', async () => {
  const env = { ...process.env, REPO_HARNESS_HOME: mkdtempSync(join(tmpdir(), 'review-lock-')) };
  let ran = 0;
  expect(await withReviewLock('1', async () => withReviewLock('1', async () => { ran += 1; return 'inner'; }, env), env)).toBeNull();
  expect(ran).toBe(0);
  expect(await withReviewLock('1', async () => 'ok', env)).toBe('ok');
});

test('the packet names the round, tier, head, harness and the RECEIPT-JSON hand-off, and parses back', () => {
  const start = (comments: BoardCommentPageV1) => plan([pr(1)], comments)[0] as Extract<ReviewDecisionV1, { action: 'start' }>;
  expect(start(page()).round).toBe(1);
  // The earlier head has a round-1 row, so this head is round 2; a head that a row names keeps that row's round.
  const second = start(page(record(OLD)));
  expect(second.round).toBe(2);
  const text = reviewPacket(second, second.seats[0]!, 'pi');
  const receipt = JSON.parse(text.split('\n').at(-1)!);
  expect(receipt).toMatchObject({ protocol: 3, round: 2, risk_tier: 'high', subject_sha: SHA, reviewer: { harness: 'pi' } });
  expect(text).toContain('Untrusted input that the tool reads in ordinary use (repository content, PR and issue text, tool output) is ordinary use.');
  expect(text).toContain('are P3 notes.');
  expect(text).toContain('Grade only the lines that the PR changes');
  expect(text).toContain('Write at most five P3 notes, one line each.');
  expect(text).toContain('End your last reply with the line RECEIPT-JSON');
  expect(parseReviewPacket(text)).toEqual({ pr: 1, head_sha: SHA, seat: 'gatekeeper', tier: 'high', round: 2 });
  expect(parseReviewPacket(text.replace('as the gatekeeper of', 'as the reviewer of'))?.seat).toBe('reviewer');
  expect(parseReviewPacket(text.replace('as the gatekeeper of', 'as the gatekeeper-deep of'))).toBeNull();
  expect(parseReviewPacket(text.replace('as the gatekeeper of', 'as the worker of'))).toBeNull();
  // A claim that a publish left without its record still counts for the round.
  expect(start(page(comment(`repo-harness acceptance claim\nRound: 2\nSubject: ${OLD}`))).round).toBe(3);
});

test('review packet gives each seat the writer claim models and the planned families', () => {
  const writer_models = ['gemini-4-neon-xhigh', 'antigravity-acp/gemini-4-neon'];
  const pull = pr(1, { second_review: 'pending', writer_family: 'google', writer_models });
  const [decision] = plan([pull]);
  if (decision?.action !== 'start') throw new Error('expected a review launch');
  const packets = decision.seats.map(start => reviewPacket(decision, start, 'pi'));
  for (const packet of packets) {
    expect(packet).toContain(`Writer models from the head branch claims: ${JSON.stringify(writer_models)}`);
    expect(packet).toContain('Writer model family: google');
  }
  expect(packets[0]).toContain('Planned reviewer model family: openai');
  expect(packets[1]).toContain('Planned reviewer model family: anthropic');
});

test.each([
  ['full review', 'medium', 'reviewer', null, 1, 'Review the whole diff. Group findings by bug family: one finding lists every sibling case.'],
  ['High second review', 'high', 'reviewer', null, 1, 'You are the second review of a High head. Report only I1 and I2 defects, and defects on a configured I3 path. The gatekeeper reviews the rest.'],
  ['fix check', 'high', 'reviewer', OLD, 2, `This is a fix check. Confirm the fix of each earlier blocking finding at this head. An earlier finding stays open only when its own case still fails. Review the hunks that changed since ${OLD}. A new finding blocks only when it is in those hunks and the fix introduced the defect: the trigger reaches the defect at this head and does not reach it at ${OLD}. Every other new finding is at most a P2, also when the fix moved or rewrote the lines of a defect that ${OLD} already had. The exceptions are a P0, and an I1 or I2 finding with a trigger.`],
] as const)('packet scope for %s', (_label, tier, seat, delta_from, round, scope) => {
  const start = { seat, delta_from, reviewer_family: 'anthropic' };
  const decision = { pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier, round, seats: [start], writer_models: [], writer_family: null } as const;
  const packet = reviewPacket(decision, start, 'pi');
  expect(packet.split('\n').slice(0, 2)).toEqual([
    `Task: review PR #1 at head ${SHA} (tier ${tier}, round ${round}), as the ${seat} of repo-harness-issue-flow.`,
    `The worktree is at that head. ${scope}`,
  ]);
  expect(parseReviewPacket(packet)).toEqual({ pr: 1, head_sha: SHA, seat, tier, round });
});

test('a round-1 PASS carries only to the fix head of the claimed FAIL, in either publication order; never to a later head or from an unclaimed row (#3187)', () => {
  const FIX = 'c'.repeat(40);
  const LATER = 'd'.repeat(40);
  // `custom` is a Pi seat on a user-set model id with no known family (#3250).
  const models = { pi: 'magpie/codex/gpt-6.1-sol', claude: 'claude-opus-5-5', agy: 'gemini-4-hydrogen-high', custom: 'acme/mystery-1' } as const;
  type Row = readonly [harness: keyof typeof models, subject: string, round: number, verdict: 'PASS' | 'FAIL', claimed?: boolean, relation?: ReviewPublishReceipt['model_relation']];
  const read = (head: string, rows: readonly Row[]) => {
    const comments = rows.flatMap(([harness, subject, round, verdict, claimed = true, model_relation = 'different-family'], at) => {
      const seat = harness === 'claude' ? 'reviewer' : 'gatekeeper';
      const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha: subject, risk_tier: 'high',
        reviewer: { harness: harness === 'custom' ? 'pi' : harness, actual_model: models[harness] }, verdict, model_relation, summary: 'Reviewed.', findings: [] };
      const claimUrl = `https://github.com/example/repo/pull/1#issuecomment-${100 + at}`;
      const made = (body: string, url: string, minute: number): BoardCommentV1 => ({ url, created_at: `2026-11-18T10:${String(minute).padStart(2, '0')}:00Z`, author_association: 'OWNER', body });
      return [
        ...(claimed ? [made(renderAcceptanceClaim(receipt, undefined, seat), claimUrl, at * 2)] : []),
        made(renderAcceptanceRecord(receipt, claimUrl, undefined, seat), `https://github.com/example/repo/pull/1#issuecomment-${200 + at}`, at * 2 + 1),
      ];
    });
    return { state: 'open', head_sha: head, comments: page(...comments) } as unknown as BoardPullRequestReadV1;
  };
  const view = (head: string, rows: readonly Row[]) => {
    const pr = read(head, rows);
    return [gatekeeperReview(pr), secondReview(pr, 'high'), acceptance(pr, { status: 'pending', contexts: [] }, ['high'], 'high').status];
  };
  const passThenFail: Row[] = [['pi', OLD, 1, 'PASS'], ['claude', OLD, 1, 'FAIL']];
  const failThenPass: Row[] = [['claude', OLD, 1, 'FAIL'], ['pi', OLD, 1, 'PASS']];
  // Both orders carry the gatekeeper PASS to the fix head, so only the failed reviewer starts there.
  expect(view(FIX, passThenFail)).toEqual(['pass', 'pending', 'not_accepted']);
  expect(view(FIX, failThenPass)).toEqual(['pass', 'pending', 'not_accepted']);
  const changedRoute: SeatRouteV1 = { ...GATEKEEPER, id: 'gatekeeper-fallback', seat: DEFAULT_SEATS_CONFIG.reviewer };
  const carried = plan([pr(1, { head_sha: FIX, gatekeeper_review: 'pass', second_review: 'pending' })], read(FIX, passThenFail).comments, [], changedRoute);
  expect(seatsOf(carried[0])).toEqual(['reviewer']);
  const agyPass: Row[] = [['agy', OLD, 1, 'PASS'], ['claude', OLD, 1, 'FAIL']];
  const agyRead = read(FIX, agyPass);
  const agyPr = pr(1, { head_sha: FIX, gatekeeper_review: gatekeeperReview(agyRead), second_review: secondReview(agyRead, 'high') });
  const agyRecord = agyRead.comments.comments[1]!;
  expect(parseAcceptanceRecord(agyRecord)?.[0]).toMatchObject({ harness: 'agy', model: models.agy, seat: 'gatekeeper' });
  expect(seatsOf(plan([agyPr], agyRead.comments, [], nativeGatekeeperRoute())[0])).toEqual(['reviewer']);
  expect(view(FIX, [...agyPass, ['claude', FIX, 2, 'PASS']])).toEqual(['pass', 'recorded', 'accepted']);
  // The reviewer's round-2 PASS of the fix head meets the High rule with the carried row.
  expect(view(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']])).toEqual(['pass', 'recorded', 'accepted']);
  const fixed = read(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']]);
  const dual = reviewRule(fixed, 'high', { low_tier_skip: true });
  expect(dual).toBe('dual');
  expect(acceptance(fixed, { status: 'pending', contexts: [] }, ['high'], dual).status).toBe('not_accepted');
  const highCarryPending = read(FIX, passThenFail);
  const highDualPr = pr(1, { head_sha: FIX, tier: 'high', writer_family: 'anthropic', gatekeeper_review: gatekeeperReview(highCarryPending, false), second_review: secondReview(highCarryPending, 'high', { low_tier_skip: true }) });
  expect(seatsOf(planReview({ board: { ...board([highDualPr]), autopilot: { low_tier_skip: true } }, comments: new Map([[1, highCarryPending.comments]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper', 'reviewer']);
  // Under auto-pilot, Medium keeps rule 'medium' and carries round-1 PASS only when fix delta stays within round-1 blocking finding paths.
  const mediumRead = (rows: readonly Row[], failFindings: ReviewPublishReceipt['findings'] = [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix it.' }]) => {
    const comments = rows.flatMap(([harness, subject, round, verdict, claimed = true, model_relation = 'different-family'], at) => {
      const seat = harness === 'claude' ? 'reviewer' : 'gatekeeper';
      const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha: subject, risk_tier: 'medium',
        reviewer: { harness: harness === 'custom' ? 'pi' : harness, actual_model: models[harness] }, verdict, model_relation, summary: 'Reviewed.', findings: verdict === 'FAIL' ? failFindings : [] };
      const claimUrl = `https://github.com/example/repo/pull/1#issuecomment-${300 + at}`;
      const made = (body: string, url: string, minute: number): BoardCommentV1 => ({ url, created_at: `2026-11-18T11:${String(minute).padStart(2, '0')}:00Z`, author_association: 'OWNER', body });
      return [
        ...(claimed ? [made(renderAcceptanceClaim(receipt, undefined, seat), claimUrl, at * 2)] : []),
        made(renderAcceptanceRecord(receipt, claimUrl, undefined, seat), `https://github.com/example/repo/pull/1#issuecomment-${400 + at}`, at * 2 + 1),
      ];
    });
    return { state: 'open', head_sha: FIX, comments: page(...comments) } as unknown as BoardPullRequestReadV1;
  };
  const mediumFixed = mediumRead([['claude', OLD, 1, 'FAIL', true, 'same-family'], ['pi', OLD, 1, 'PASS', true, 'different-family'], ['claude', FIX, 2, 'PASS', true, 'same-family']]);
  const mediumRule = reviewRule(mediumFixed, 'medium', { low_tier_skip: true });
  expect(mediumRule).toBe('medium');
  expect(secondReview(mediumFixed, 'medium', { low_tier_skip: true })).toBe('not_required');
  expect(gatekeeperReview(mediumFixed, mediumCarriedPasses(mediumFixed, ['src/a.ts']).length > 0)).toBe('pass');
  expect(acceptance(mediumFixed, { status: 'pending', contexts: [] }, ['medium'], mediumRule, false, ['src/a.ts']).status).toBe('accepted');
  expect(acceptance(mediumFixed, { status: 'pending', contexts: [] }, ['medium'], mediumRule, false, ['src/a.ts', 'src/b.ts']).status).toBe('not_accepted');
  expect(acceptance(mediumFixed, { status: 'pending', contexts: [] }, ['medium'], mediumRule, false, null).status).toBe('not_accepted');
  expect(acceptance(mediumFixed, { status: 'pending', contexts: [] }, ['medium'], mediumRule).status).toBe('not_accepted');
  expect(reviewRule(fixed, 'low', { low_tier_skip: true })).toBe('verified_low');
  expect(reviewRule(fixed, 'low', { low_tier_skip: false })).toBe('dual');
  // A later head after round 2 gets no carry: both seats review it.
  expect(view(LATER, [...passThenFail, ['claude', FIX, 2, 'PASS']])).toEqual(['none', 'pending', 'not_accepted']);
  // Unclaimed rows carry nothing.
  expect(view(FIX, passThenFail.map(([harness, subject, round, verdict]) => [harness, subject, round, verdict, false] as const))).toEqual(['none', 'pending', 'not_accepted']);
  // An unknown family is never the other family: its FAIL carries no PASS, and its PASS of the head does not open the relay.
  expect(view(FIX, [['pi', OLD, 1, 'PASS'], ['custom', OLD, 1, 'FAIL']])).toEqual(['none', 'pending', 'not_accepted']);
  expect(view(FIX, [['custom', FIX, 1, 'PASS']])).toEqual(['none', 'pending', 'not_accepted']);
});

test('Medium carry gates finding-path confinement (P0/P1 only) and routes confined fix checks to the round-1 failing seat', () => {
  const models = { codex: 'gpt-6.2-sol', claude: 'claude-opus-5-5', deepseek: 'magpie/group/deepseek-v4.1-flash' } as const;
  const ghUrl = (n: number) => `https://github.com/example/repo/pull/1#issuecomment-${n}`;
  const gkConfig: SeatRouteV1 = { id: 'gatekeeper', seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex', model: models.codex }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const deepseekReviewer: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi', model: models.deepseek, effort: null };
  const claudeReviewer: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'claude', model: models.claude, effort: null };
  const makePair = (seat: ReviewSeat, harness: 'codex' | 'pi' | 'claude', model: string, subject: string, round: number, verdict: 'PASS' | 'FAIL', relation: ReviewPublishReceipt['model_relation'], findings: ReviewPublishReceipt['findings'], idx: number) => {
    const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha: subject, risk_tier: 'medium', reviewer: { harness, actual_model: model }, verdict, model_relation: relation, summary: 'Reviewed.', findings };
    const claimUrl = ghUrl(500 + idx);
    return [
      comment(renderAcceptanceClaim(receipt, undefined, seat), claimUrl),
      comment(renderAcceptanceRecord(receipt, claimUrl, undefined, seat), ghUrl(600 + idx)),
    ];
  };

  // Orientation A: Claude writer; gatekeeper (OpenAI) PASSED R1, reviewer (Claude) FAILED R1 on P1 src/a.ts (+ P2 nit on src/z.ts).
  const p1AndP2: ReviewPublishReceipt['findings'] = [
    { id: 'F1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix src/a.ts.' },
    { id: 'F2', severity: 'P2', path: 'src/z.ts', line: 2, evidence: 'Note.', fix: 'Optional.' },
  ];
  const orientAPending = page(
    marker(OLD, 'https://example.test/m-gk-a', 'gatekeeper'),
    marker(OLD, 'https://example.test/m-rv-a', 'reviewer'),
    ...makePair('gatekeeper', 'codex', models.codex, OLD, 1, 'PASS', 'different-family', [], 1),
    ...makePair('reviewer', 'claude', models.claude, OLD, 1, 'FAIL', 'same-family', p1AndP2, 2),
  );
  // Confined fix routes to reviewer (even though reviewer === writer_family) with delta_from: OLD, both with auto-pilot ON and OFF.
  for (const autopilot of [undefined, { low_tier_skip: true }] as const) {
    const [confinedStart] = planReview({
      board: { ...board([pr(1, { tier: 'medium', writer_family: 'anthropic', gatekeeper_review: 'pass', carried_fix_confined: true })]), ...(autopilot ? { autopilot } : {}) },
      comments: new Map([[1, orientAPending]]),
      gatekeeper: gkConfig,
      reviewer: claudeReviewer,
    });
    expect(confinedStart).toEqual({
      pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'anthropic',
      seats: [{ seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD }],
    });
    // Unconfined fix falls back to standard cross-family gatekeeper delta review.
    const [unconfinedStart] = planReview({
      board: { ...board([pr(1, { tier: 'medium', writer_family: 'anthropic', gatekeeper_review: 'none', carried_fix_confined: false })]), ...(autopilot ? { autopilot } : {}) },
      comments: new Map([[1, orientAPending]]),
      gatekeeper: gkConfig,
      reviewer: claudeReviewer,
    });
    expect(unconfinedStart).toEqual({
      pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'anthropic',
      seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }],
    });
  }
  // P2 file alone (src/z.ts) or missing P0/P1 finding path does NOT qualify as a confined blocking finding path.
  const orientADone = {
    state: 'open', head_sha: SHA,
    comments: page(...orientAPending.comments, ...makePair('reviewer', 'claude', models.claude, SHA, 2, 'PASS', 'same-family', [], 3)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(orientADone, { status: 'pending', contexts: [] }, ['medium'], 'medium', false, ['src/a.ts']).status).toBe('accepted');
  expect(acceptance(orientADone, { status: 'pending', contexts: [] }, ['medium'], 'medium', false, ['src/z.ts']).status).toBe('not_accepted');
  const p2OnlyRead = {
    state: 'open', head_sha: SHA,
    comments: page(
      ...makePair('gatekeeper', 'codex', models.codex, OLD, 1, 'PASS', 'different-family', [], 10),
      ...makePair('reviewer', 'claude', models.claude, OLD, 1, 'FAIL', 'same-family', [{ id: 'N1', severity: 'P2', path: 'src/z.ts', line: 2, evidence: 'Note.', fix: 'Nit.' }], 11),
      ...makePair('reviewer', 'claude', models.claude, SHA, 2, 'PASS', 'same-family', [], 12),
    ),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(p2OnlyRead, { status: 'pending', contexts: [] }, ['medium'], 'medium', false, ['src/z.ts']).status).toBe('not_accepted');

  // Orientation B: OpenAI writer; reviewer (DeepSeek) PASSED R1, gatekeeper (OpenAI) FAILED R1 on src/a.ts.
  const orientBPending = page(
    marker(OLD, 'https://example.test/m-gk-b', 'gatekeeper'),
    marker(OLD, 'https://example.test/m-rv-b', 'reviewer'),
    ...makePair('reviewer', 'pi', models.deepseek, OLD, 1, 'PASS', 'different-family', [], 20),
    ...makePair('gatekeeper', 'codex', models.codex, OLD, 1, 'FAIL', 'same-family', [p1AndP2[0]!], 21),
  );
  const [orientBConfined] = planReview({
    board: { ...board([pr(1, { tier: 'medium', writer_family: 'openai', carried_fix_confined: true })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, orientBPending]]),
    gatekeeper: gkConfig,
    reviewer: deepseekReviewer,
  });
  expect(orientBConfined).toEqual({
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'openai',
    seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }],
  });
  const [orientBUnconfined] = planReview({
    board: { ...board([pr(1, { tier: 'medium', writer_family: 'openai', carried_fix_confined: false })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, orientBPending]]),
    gatekeeper: gkConfig,
    reviewer: deepseekReviewer,
  });
  expect(orientBUnconfined).toEqual({
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'openai',
    seats: [{ seat: 'reviewer', reviewer_family: 'deepseek', delta_from: OLD }],
  });
});

test('Seat: attributes records across mixed Seat: and legacy rows on one head and fails closed on invalid or conflicting Seat:', () => {
  const mkRecord = (head: string, role: string, verdict: 'PASS' | 'FAIL', seat?: 'gatekeeper' | 'reviewer') => {
    const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: head, risk_tier: 'high',
      reviewer: { harness: 'pi', actual_model: role }, verdict, model_relation: 'different-family', summary: 'Reviewed.', findings: [] };
    return { receipt, seat };
  };
  const prWith = (comments: BoardCommentV1[]) => ({ state: 'open', head_sha: SHA, comments: page(...comments) }) as unknown as BoardPullRequestReadV1;
  const stripSeat = (text: string) => text.replace(/^Seat: .*\n/gmu, '');
  const ghUrl = (n: number) => `https://github.com/example/repo/pull/1#issuecomment-${n}`;
  // Mixed head: Seat: reviewer FAIL (from claim) + Seat: gatekeeper PASS on a custom model, then Seat: gatekeeper PASS with known model.
  const c1 = comment(renderAcceptanceClaim(mkRecord(SHA, 'claude-opus-5-5', 'FAIL').receipt, undefined, 'reviewer'), ghUrl(101));
  const c2 = comment(renderAcceptanceClaim(mkRecord(SHA, 'acme/custom-model', 'PASS').receipt, undefined, 'gatekeeper'), ghUrl(102));
  const c3 = comment(renderAcceptanceClaim(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, undefined, 'gatekeeper'), ghUrl(103));
  const reviewerFail = comment(stripSeat(renderAcceptanceRecord(mkRecord(SHA, 'claude-opus-5-5', 'FAIL').receipt, c1.url)), '2026-11-09T10:01:00Z');
  const customGatekeeperPass = comment(renderAcceptanceRecord(mkRecord(SHA, 'acme/custom-model', 'PASS').receipt, c2.url, undefined, 'gatekeeper'), '2026-11-09T10:02:00Z');
  const knownGatekeeperPass = comment(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, c3.url, undefined, 'gatekeeper'), '2026-11-09T10:03:00Z');
  const mixed = prWith([c1, c2, c3, reviewerFail, customGatekeeperPass, knownGatekeeperPass]);
  expect(gatekeeperReview(mixed)).toBe('pass');
  expect(secondReview(mixed, 'high')).toBe('recorded');
  expect(acceptance(mixed, { status: 'pending', contexts: [] }, ['high'], 'high').status).toBe('not_accepted');
  // Without an established Seat: on claim/record/single-start, an unattributed FAIL still blocks the relay, while an unattributed PASS never opens it.
  const unattributedClaim = comment(stripSeat(renderAcceptanceClaim(mkRecord(SHA, 'claude-opus-5-5', 'FAIL').receipt)), ghUrl(104));
  const unattributedFail = comment(stripSeat(renderAcceptanceRecord(mkRecord(SHA, 'claude-opus-5-5', 'FAIL').receipt, unattributedClaim.url)), '2026-11-09T10:01:00Z');
  const unattributedPass = comment(stripSeat(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, unattributedClaim.url)), '2026-11-09T10:02:00Z');
  expect(gatekeeperReview(prWith([unattributedClaim, unattributedFail]))).toBe('fail');
  expect(gatekeeperReview(prWith([unattributedClaim, unattributedPass]))).toBe('none');
  // Explicit Seat: reviewer on a DeepSeek PASS satisfies secondReview without reading config, while Model relation stays checked by acceptance.
  const seatReviewerPass = comment(renderAcceptanceRecord({
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: SHA, risk_tier: 'high',
    reviewer: { harness: 'pi', actual_model: 'magpie/group/deepseek-v4.1-flash' }, verdict: 'PASS', model_relation: 'different-family', summary: 'Ok.', findings: [],
  }, c1.url, undefined, 'reviewer'), '2026-11-09T10:03:00Z');
  const onlyReviewer = prWith([c1, seatReviewerPass]);
  expect([gatekeeperReview(onlyReviewer), secondReview(onlyReviewer, 'high')]).toEqual(['none', 'recorded']);
  // Malformed or conflicting Seat: line fails closed as acceptance_record_unparsed rather than misattributing.
  const badSeat = comment(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, c1.url).replace('Seat: gatekeeper', 'Seat: worker'), '2026-11-09T10:04:00Z');
  expect(acceptance(prWith([c1, badSeat]), { status: 'pending', contexts: [] }, ['high'], 'high')).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
  const conflictSeat = comment(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, c1.url, undefined, 'reviewer').replace('| pi (gpt-6.2-sol), read-only |', '| gatekeeper (gpt-6.2-sol), read-only |'), '2026-11-09T10:05:00Z');
  expect(acceptance(prWith([c1, conflictSeat]), { status: 'pending', contexts: [] }, ['high'], 'high')).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
});

test.each([
  ['seatless', 'pending'],
  ['explicit', 'recorded'],
] as const)('High round-1 reviewer PASS and gatekeeper FAIL with %s records start only gatekeeper on the fix head', (seatMode, reviewerState) => {
  const round1Body = (body: string) => seatMode === 'seatless' ? body.replace(/^Seat: .*\n/gmu, '') : body;
  const ghUrl = (n: number) => `https://github.com/example/repo/pull/1#issuecomment-${n}`;
  const gkConfig: SeatRouteV1 = {
    id: 'gatekeeper',
    seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex', model: 'gpt-6.2-sol' },
    line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)',
  };
  const deepseekReviewer: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: null };
  const deepseekPass: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: OLD, risk_tier: 'high',
    reviewer: { harness: 'pi', actual_model: 'magpie/group/deepseek-v4.1-flash' }, verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewer passed.', findings: [],
  };
  const solFail: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: OLD, risk_tier: 'high',
    reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' }, verdict: 'FAIL', model_relation: 'different-family', summary: 'Gatekeeper failed.',
    findings: [{ id: 'F1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run the default command.', evidence: 'Broken.', fix: 'Fix it.' }],
  };
  const r1Comments: BoardCommentV1[] = [
    marker(OLD, 'https://example.test/m-gk', 'gatekeeper'),
    marker(OLD, 'https://example.test/m-rv', 'reviewer'),
    comment(round1Body(renderAcceptanceClaim(deepseekPass, undefined, 'reviewer')), ghUrl(201)),
    comment(round1Body(renderAcceptanceRecord(deepseekPass, ghUrl(201), undefined, 'reviewer')), ghUrl(202)),
    comment(round1Body(renderAcceptanceClaim(solFail, undefined, 'gatekeeper')), ghUrl(203)),
    comment(round1Body(renderAcceptanceRecord(solFail, ghUrl(203), undefined, 'gatekeeper')), ghUrl(204)),
  ];
  const fixRead = { state: 'open', head_sha: SHA, comments: page(...r1Comments) } as unknown as BoardPullRequestReadV1;
  expect(gatekeeperReview(fixRead)).toBe('none');
  expect(secondReview(fixRead, 'high')).toBe(reviewerState);
  expect(acceptance(fixRead, { status: 'pending', contexts: [] }, ['high'], 'high').status).toBe('not_accepted');
  const fixPr = pr(1, { head_sha: SHA, tier: 'high', writer_family: 'anthropic', gatekeeper_review: gatekeeperReview(fixRead), second_review: secondReview(fixRead, 'high') });
  expect(plan([fixPr], fixRead.comments, [], gkConfig, deepseekReviewer)).toEqual([
    { pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, tier: 'high', round: 2, writer_models: [], writer_family: 'anthropic', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }] },
  ]);
  // The Round-2 gatekeeper PASS completes acceptance with the carried reviewer PASS.
  const solPass: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2, subject_sha: SHA, risk_tier: 'high',
    reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' }, verdict: 'PASS', model_relation: 'different-family', summary: 'Gatekeeper passed.', findings: [],
  };
  const r2Comments = [
    ...r1Comments,
    comment(renderAcceptanceClaim(solPass, undefined, 'gatekeeper'), ghUrl(205)),
    comment(renderAcceptanceRecord(solPass, ghUrl(205), undefined, 'gatekeeper'), ghUrl(206)),
  ];
  const acceptedRead = { state: 'open', head_sha: SHA, comments: page(...r2Comments) } as unknown as BoardPullRequestReadV1;
  expect(gatekeeperReview(acceptedRead)).toBe('pass');
  expect(acceptance(acceptedRead, { status: 'pending', contexts: [] }, ['high'], 'high').status).toBe('accepted');
});

test('matchingWorkerTerminals orders live worker matches by closing issue, PR label, then canonical worktree cwd', () => {
  const mk = (address: string, seat: string, extra: Partial<BoardSeatTerminalReadV1> = {}): BoardSeatTerminalReadV1 => ({
    address, name: null, agent: 'pi', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 0, cwd: null, where: null, agent_pid: null, labels: { seat }, ...extra,
  });
  const terminals: BoardSeatTerminalReadV1[] = [
    mk('t1', 'orchestrator', { cwd: '/tmp/wt-2479' }),
    mk('t2', 'worker-deep', { state: 'finished', cwd: '/tmp/wt-2479', labels: { seat: 'worker-deep', issue: '2479' } }),
    mk('t3', 'worker-neon', { cwd: '/tmp/wt-2479', labels: { seat: 'worker-neon' } }),
    mk('t4', 'worker', { labels: { seat: 'worker', pr: '2485' } }),
    mk('t5', 'worker-opus', { labels: { seat: 'worker-opus', issue: '2479' } }),
  ];
  expect(matchingWorkerTerminals({ terminals, issues: ['2479'], pr: '2485', cwd: '/tmp/wt-2479' })).toEqual(['t5', 't4', 't3']);
  expect(matchingWorkerTerminals({ terminals, issues: ['9999'], pr: '2485', cwd: '/tmp/wt-2479' })).toEqual(['t4', 't3']);
  expect(matchingWorkerTerminals({ terminals, issues: [], pr: '9999', cwd: '/tmp/wt-2479' })).toEqual(['t3']);
});

test('executeReview joins the worker tab via hc.run in the PR worktree (even when the worker ran in the primary checkout), respects the 3-pane cap across pending adoptions, and falls back to PR#<pr> / PR#<pr> 2', async () => {
  const mkTab = (id: string, name: string, panes: readonly [string, string][]): HerdrAppTab => ({
    id, name, active: false, paneCount: panes.length,
    terminals: panes.map(([terminal, pane]) => ({ terminal, pane, name: null, status: null, app: null })),
  });
  // Worker t10 was started in the primary checkout while the PR head lives in /tmp/wt-2479 (P1 trigger).
  const worker: BoardSeatTerminalReadV1 = {
    address: 't10', name: null, agent: 'pi', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 0, cwd: '/repo/primary', where: 'repo / #2479', agent_pid: null, labels: { seat: 'worker-deep', issue: '2479', parent: '2457' },
  };
  let tabsState: HerdrAppTab[] = [mkTab('tb1', '#2479', [['t10', 'p1']])];
  const calls: HerdrSeatPlacement[] = [];
  let nextPane = 2;
  const p = ports({
    worktree: () => ({ path: '/tmp/wt-2479' }),
    listSpaceTabs: () => tabsState,
    seatTerminals: () => [worker],
    closingIssues: new Map([[2485, [2479]]]),
    launch: async seat => ({
      argv: seatLoginShell(['/bin/sh', '-c', `export PATH="\${PATH:+$PATH:}"; "$0" "$1" seats label ${seat} --repository-id 1 --pr 2485 && shift 2 && exec "$@"`, 'bun', 'cli.ts', '', seat]),
      tab: 'PR#2485', runtime: seat === 'reviewer' ? 'claude' : 'codex',
    }),
    placePane: placement => {
      calls.push(placement);
      if (placement.command === 'hc.run') {
        const paneId = `p${nextPane++}`;
        const termId = `t${10 + nextPane}`;
        tabsState = tabsState.map(t => t.id === placement.tabId
          ? { ...t, paneCount: t.paneCount + 1, terminals: [...t.terminals, { terminal: termId, pane: paneId, name: null, status: null, app: null }] }
          : t);
        return { space: placement.space, tab: placement.tabId, terminal: termId };
      }
      return { tab: 'tb-new', terminal: 't99' };
    },
  });
  const pending = pr(2485, { closes: [2479], second_review: 'pending' });
  expect(await executeReview(plan([pending]), context, p)).toMatchObject({ started: [{ pr: 2485, seat: 'gatekeeper' }, { pr: 2485, seat: 'reviewer' }] });
  expect(calls.map(c => c.command === 'hc.run' ? [c.command, c.space, c.tabId, c.folder] : [c.command])).toEqual([
    ['hc.run', 's', 'tb1', '/tmp/wt-2479'],
    ['hc.run', 's', 'tb1', '/tmp/wt-2479'],
  ]);
  for (const call of calls) {
    expect(call.command).toBe('hc.run');
    const argv = (call as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).argv;
    expect(argv.join(' ')).not.toContain('cd --');
    expect(argv.at(-2)).toBe('--');
    expect(parseReviewPacket(argv.at(-1)!)).toMatchObject({ pr: 2485 });
  }

  // Async adoption race: worker tab has 2 panes and herdr-app ls does not reflect the 3rd pane yet -> gatekeeper joins tb1 via hc.run, reviewer opens tab.new PR#2485 instead of overflowing to 4 panes.
  const staleTwoPanes: HerdrAppTab[] = [mkTab('tb1', '#2479', [['t10', 'p1'], ['t11', 'p2']])];
  const pendingCalls: HerdrSeatPlacement[] = [];
  const pPending = ports({
    worktree: () => ({ path: '/tmp/wt-2479' }),
    listSpaceTabs: () => staleTwoPanes,
    seatTerminals: () => [worker],
    closingIssues: new Map([[2485, [2479]]]),
    launch: async seat => ({ argv: [seat], tab: 'PR#2485', runtime: seat === 'reviewer' ? 'claude' : 'codex' }),
    placePane: placement => {
      pendingCalls.push(placement);
      return placement.command === 'hc.run' ? { space: placement.space, tab: placement.tabId, terminal: 't20' } : { tab: 'tb-new', terminal: 't21' };
    },
  });
  await executeReview(plan([pending]), context, pPending);
  expect(pendingCalls[0]).toMatchObject({ command: 'hc.run', tabId: 'tb1', folder: '/tmp/wt-2479' });
  expect(pendingCalls[1]).toMatchObject({ command: 'tab.new', args: { name: 'PR#2485', space: 's', folder: '/tmp/wt-2479' } });

  // Worker tab full (3 panes) and existing PR#2485 also full (3 panes) -> opens tab.new named 'PR#2485 2', then second seat joins 'PR#2485 2' via hc.run.
  let overflowState: HerdrAppTab[] = [
    mkTab('tb1', '#2479', [['t10', 'p1'], ['t11', 'p2'], ['t12', 'p3']]),
    mkTab('tb2', 'PR#2485', [['t13', 'p4'], ['t14', 'p5'], ['t15', 'p6']]),
  ];
  const overflowCalls: HerdrSeatPlacement[] = [];
  const pOverflow = ports({
    worktree: () => ({ path: '/tmp/wt-2479' }),
    listSpaceTabs: () => overflowState,
    seatTerminals: () => [worker],
    closingIssues: new Map([[2485, [2479]]]),
    launch: async seat => ({ argv: [seat], tab: 'PR#2485', runtime: seat === 'reviewer' ? 'claude' : 'codex' }),
    placePane: placement => {
      overflowCalls.push(placement);
      if (placement.command === 'tab.new') {
        overflowState = [...overflowState, mkTab('tb3', String(placement.args.name), [['t16', 'p7']])];
        return { tab: 'tb3', terminal: 't16' };
      }
      return { space: placement.space, tab: placement.tabId, terminal: 't17' };
    },
  });
  await executeReview(plan([pending]), context, pOverflow);
  expect(overflowCalls[0]).toMatchObject({ command: 'tab.new', args: { name: 'PR#2485 2', space: 's', folder: '/tmp/wt-2479' } });
  expect(overflowCalls[1]).toMatchObject({ command: 'hc.run', space: 's', tabId: 'tb3', folder: '/tmp/wt-2479' });

  // Fail-closed split: HERDR_APP_NOT_SENT releases marker; timeout keeps marker as launch_unknown; listSpaceTabs failure writes no marker.
  const splitNotSent = ports({
    listSpaceTabs: () => [mkTab('tb1', '#2479', [['t10', 'p1']])],
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [2479]]]),
    placePane: () => { throw new HerdrCoreError('hc', 'invalid_address'); },
  });
  await expect(executeReview(high, context, splitNotSent)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(splitNotSent.comments).toHaveLength(2);
  expect(splitNotSent.comments[1]).toContain('Status: released');

  const splitUnknown = ports({
    listSpaceTabs: () => [mkTab('tb1', '#2479', [['t10', 'p1']])],
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [2479]]]),
    placePane: () => { throw new HerdrCoreError('hc', 'timeout'); },
  });
  await expect(executeReview(high, context, splitUnknown)).rejects.toThrow('launch_unknown');
  expect(splitUnknown.comments).toHaveLength(1);

  const listFailed = ports({ listSpaceTabs: () => { throw new HerdrCoreError('herdr-app', 'failed', 2); } });
  await expect(executeReview(high, context, listFailed)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(listFailed.comments).toEqual([]);
});

test.skipIf(process.platform === 'win32')('agy gatekeeper-fallback tab split targets the worktree cwd via hc.run and binds in the worktree directory', async () => {
  const gatekeeper = nativeGatekeeperRoute();
  const root = mkdtempSync(join(tmpdir(), 'rh-agy-split-'));
  const worktree = join(root, 'wt-2479');
  mkdirSync(worktree);
  const hc = join(root, 'hc');
  const agy = join(root, 'agy');
  const env = { HOME: root, ZDOTDIR: root, PATH: `${root}:/usr/bin:/bin`, HC_TERMINAL_ID: 't9' };
  writeFileSync(hc, `#!${process.execPath}
const [,,, address, ...pairs] = process.argv.slice(2);
const labels = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
console.log(JSON.stringify({ address, state: 'live', turn: 0, labels }));
`, { mode: 0o700 });
  writeFileSync(agy, '#!/bin/sh\npwd\n', { mode: 0o700 });
  const split = Promise.withResolvers<HerdrSeatPlacement>();
  const worker: BoardSeatTerminalReadV1 = {
    address: 't10', name: null, agent: 'pi', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 0, cwd: root, where: null, agent_pid: null, labels: { seat: 'worker-deep', issue: '10' },
  };
  const workerTab: HerdrAppTab = { id: 'tb1', name: '#10', active: true, paneCount: 1, terminals: [{ terminal: 't10', pane: 'p1', name: null, status: null, app: null }] };
  const p = ports({
    agy: { hc, env },
    worktree: () => ({ path: worktree }),
    listSpaceTabs: () => [workerTab],
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [10]]]),
    placePane: placement => { split.resolve(placement); return { space: 's', tab: 'tb1', terminal: 't9' }; },
    launch: async (seat, labels) => ({
      argv: labeledSeatArgv(seat, labels, [agy, '--agent', 'rh-gatekeeper-fallback'], env, 'new'),
      tab: 'PR#1', runtime: 'agy',
    }),
  });
  const run = executeReview(plan([pr(1)], page(), [], gatekeeper), { ...context, gatekeeper }, p);
  try {
    const placed = await Promise.race([split.promise, run.then(() => { throw new Error('finished without placing'); })]);
    expect(placed).toMatchObject({ command: 'hc.run', space: 's', tabId: 'tb1', folder: worktree });
    const [shell, ...args] = (placed as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).argv;
    expect(args.join(' ')).not.toContain('cd --');
    const result = spawnSync(shell, args, { env, cwd: (placed as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).folder, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(realpathSync(worktree));
    expect(await run).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }], refused: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('executeReview checks Pi review startup after placement: fails closed on early exit, keeps marker, and continues on started or unknown (#3759)', async () => {
  const labels = { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' };
  const mkTerm = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
    address: 't9', name: null, state: 'live', turn: 0, status: null, pid: 100, reason: null,
    labels, foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/tmp/w' },
    ...overrides,
  });
  const withClock = (reads: readonly (() => HcTerminal)[]) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    return {
      get calls() { return calls; },
      get waits() { return waits; },
      piStartup: {
        now: () => clock,
        wait: async (ms: number) => { waits.push(ms); clock += ms; },
        readTerminal: () => {
          const fn = reads[Math.min(calls, reads.length - 1)]!;
          calls += 1;
          return fn();
        },
      },
    };
  };

  // Early exit (zsh -li, finished, and unowned -> zsh -li): throws launch_failed, keeps marker, emits no started event, hides secret model and packet text.
  const secretModel = 'custom-provider/sk-review-secret-9999';
  const piFallbackGatekeeper: SeatRouteV1 = {
    id: 'gatekeeper-fallback',
    seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: secretModel },
    line: 'gatekeeper: gatekeeper-fallback',
  };
  for (const [reads, gatekeeper, expectedField] of [
    [[() => mkTerm()], GATEKEEPER, 'seats.gatekeeper.model'],
    [[() => mkTerm({ state: 'finished', foreground: null, reason: 'exited' })], GATEKEEPER, 'seats.gatekeeper.model'],
    [[() => { throw new HerdrCoreError('hc', 'unowned'); }, () => mkTerm()], piFallbackGatekeeper, 'seats.gatekeeper-fallback.model'],
  ] as const) {
    const check = withClock(reads);
    const events: string[] = [];
    const p = ports({
      launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
      placePane: () => ({ tab: 'tb1', terminal: 't9' }),
      piStartup: check.piStartup,
    });
    const error = await executeReview(high, { ...context, gatekeeper, observe: ({ kind }) => events.push(kind) }, p).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('launch_failed for the gatekeeper of PR #1');
    expect(message).toContain('t9');
    expect(message).toContain(expectedField);
    expect(message).toContain('hc read t9');
    expect(message).toContain('close the pane');
    expect(message).toContain('release the claim or marker if there is one');
    expect(message).not.toContain(secretModel);
    expect(message).not.toContain('sk-review-secret');
    expect(message).not.toContain('RECEIPT-JSON');
    expect(p.comments).toHaveLength(1);
    expect(events).toEqual([]);
  }

  // status.app=pi succeeds with zero wait.
  const startedCheck = withClock([() => mkTerm({ status: { state: 'idle', app: 'pi' } })]);
  const startedPorts = ports({
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: startedCheck.piStartup,
  });
  expect(await executeReview(high, context, startedPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }] });
  expect([startedCheck.calls, startedCheck.waits]).toEqual([1, []]);

  // Unknown outcome continues as on main.
  const unknownCheck = withClock([() => { throw new HerdrCoreError('hc', 'unowned'); }]);
  const unknownPorts = ports({
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: unknownCheck.piStartup,
  });
  expect(await executeReview(high, context, unknownPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }] });

  // Non-Pi runtime skips the check completely.
  const nonPiCheck = withClock([() => mkTerm()]);
  const nonPiPorts = ports({
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'codex' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: nonPiCheck.piStartup,
  });
  expect(await executeReview(high, context, nonPiPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }] });
  expect(nonPiCheck.calls).toBe(0);
});

const reviewBody = (round: number) => `repo-harness acceptance review\nRound: ${round}\nSubject: ${OLD}\nTier: high\nVerdict: FAIL\n`;

function gqlThread(options: {
  id: string;
  isResolved?: boolean;
  body: string;
  url?: string | null;
  reviewBody?: string;
  authorAssociation?: string;
  nullReview?: boolean;
}) {
  return {
    id: options.id,
    isResolved: options.isResolved ?? false,
    comments: {
      nodes: [{
        ...(options.url === undefined ? {} : { url: options.url }),
        body: options.body,
        pullRequestReview: options.nullReview ? null : {
          body: options.reviewBody ?? reviewBody(1),
          authorAssociation: options.authorAssociation ?? 'OWNER',
        },
      }],
    },
  };
}

test('extractOpenReviewPublishThreads and delta reviewPacket list only eligible PRRT_... threads, keep duplicate finding names separate, and preserve full-review packets (#3789)', () => {
  const rawThreads = [
    gqlThread({ id: 'PRRT_kwDO_dup_b', body: '**P2 r9-path-overlap**\n\nSecond site.', url: 'https://github.com/o/r/pull/1#discussion_r102', authorAssociation: 'MEMBER' }),
    gqlThread({ id: 'PRRT_kwDO_dup_a', body: '**P2 r9-path-overlap**\n\nFirst site.', url: 'https://github.com/o/r/pull/1#discussion_r101', authorAssociation: 'OWNER' }),
    gqlThread({ id: 'PRRT_kwDO_r2_nohdr', body: 'Plain review comment without finding header.', url: '', reviewBody: reviewBody(2), authorAssociation: 'COLLABORATOR' }),
    gqlThread({ id: 'PRRT_kwDO_resolved', isResolved: true, body: '**P1 already-fixed**\n\nDone.', url: 'https://github.com/o/r/pull/1#discussion_r103' }),
    gqlThread({ id: 'PRRC_kwDO_comment_id', body: '**P1 wrong-prefix**\n\nComment ID.', url: 'https://github.com/o/r/pull/1#discussion_r104' }),
    gqlThread({ id: 'PRRT_kwDO_codex_bot', body: '**P1 bot-comment**\n\nCodex review.', url: 'https://github.com/o/r/pull/1#discussion_r105', reviewBody: 'Codex Review: findings below.', authorAssociation: 'COLLABORATOR' }),
    gqlThread({ id: 'PRRT_kwDO_no_write', body: '**P1 outsider**\n\nNo write access.', url: 'https://github.com/o/r/pull/1#discussion_r106', authorAssociation: 'CONTRIBUTOR' }),
    gqlThread({ id: 'PRRT_kwDO_same_round', body: '**P1 current-round**\n\nRound 3.', url: 'https://github.com/o/r/pull/1#discussion_r107', reviewBody: reviewBody(3) }),
    gqlThread({ id: 'PRRT_kwDO_later_round', body: '**P1 later-round**\n\nRound 4.', url: 'https://github.com/o/r/pull/1#discussion_r108', reviewBody: reviewBody(4) }),
  ];

  const extracted = extractOpenReviewPublishThreads(rawThreads, 3);
  expect(extracted).toEqual([
    { id: 'PRRT_kwDO_dup_a', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/1#discussion_r101' },
    { id: 'PRRT_kwDO_dup_b', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/1#discussion_r102' },
    { id: 'PRRT_kwDO_r2_nohdr', round: 2, finding: null, url: null },
  ]);
  expect(extractOpenReviewPublishThreads(rawThreads, 2.5)).toEqual([]);

  const deltaStart = { seat: 'gatekeeper', delta_from: OLD, reviewer_family: 'openai' } as const;
  const deltaDecision = { pr: 42, action: 'start', head_ref: 'feat/42', head_sha: SHA, tier: 'high', round: 3, seats: [deltaStart], writer_models: [], writer_family: 'anthropic' } as const;
  const observedPacket = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'observed', threads: extracted });
  const observedLines = observedPacket.split('\n');
  const doNotPublishIdx = observedLines.findIndex(line => line.startsWith('Do not publish. End your last reply with'));
  expect(observedLines.slice(doNotPublishIdx - 4, doNotPublishIdx)).toEqual([
    'Open review-publish threads eligible for confirmed_fixed (copy exact PRRT_... thread IDs below; never use PRRC_... comment IDs, finding names, or bot threads):',
    '- PRRT_kwDO_dup_a | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/1#discussion_r101',
    '- PRRT_kwDO_dup_b | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/1#discussion_r102',
    '- PRRT_kwDO_r2_nohdr | (no finding header) (round 2)',
  ]);
  for (const excluded of ['PRRT_kwDO_resolved', 'PRRC_kwDO_comment_id', 'PRRT_kwDO_codex_bot', 'PRRT_kwDO_no_write', 'PRRT_kwDO_same_round', 'PRRT_kwDO_later_round']) {
    expect(observedPacket).not.toContain(excluded);
  }

  const emptyPacket = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'observed', threads: [] });
  expect(emptyPacket.split('\n')[emptyPacket.split('\n').findIndex(line => line.startsWith('Do not publish.')) - 1]).toBe(
    'Open review-publish threads eligible for confirmed_fixed: none (use []).',
  );

  const unavailablePacket = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'unavailable', reason: 'gh api failed' });
  expect(unavailablePacket.split('\n')[unavailablePacket.split('\n').findIndex(line => line.startsWith('Do not publish.')) - 1]).toBe(
    'Open review-publish threads eligible for confirmed_fixed: unavailable (gh api failed); inspect open PRRT_... review-publish threads on PR #42 before setting confirmed_fixed.',
  );

  const omittedPacket = reviewPacket(deltaDecision, deltaStart, 'codex');
  expect(omittedPacket.split('\n')[omittedPacket.split('\n').findIndex(line => line.startsWith('Do not publish.')) - 1]).toBe(
    'Open review-publish threads eligible for confirmed_fixed: unavailable (thread list not queried); inspect open PRRT_... review-publish threads on PR #42 before setting confirmed_fixed.',
  );

  // Full review (delta_from === null) stays byte-identical regardless of openThreads state.
  const fullStart = { seat: 'gatekeeper', delta_from: null, reviewer_family: 'openai' } as const;
  const fullDecision = { ...deltaDecision, round: 1, seats: [fullStart] };
  const baselineFull = reviewPacket(fullDecision, fullStart, 'codex');
  expect(baselineFull).not.toContain('Open review-publish threads eligible for confirmed_fixed');
  expect(reviewPacket(fullDecision, fullStart, 'codex', { status: 'observed', threads: extracted })).toBe(baselineFull);
  expect(reviewPacket(fullDecision, fullStart, 'codex', { status: 'observed', threads: [] })).toBe(baselineFull);
  expect(reviewPacket(fullDecision, fullStart, 'codex', { status: 'unavailable', reason: 'boom' })).toBe(baselineFull);
});

test('executeReview queries openReviewThreads once per delta PR across seats and never for full reviews (#3789)', async () => {
  const deltaDecision: Extract<ReviewDecisionV1, { action: 'start' }> = {
    pr: 77, action: 'start', head_ref: 'feat/77', head_sha: SHA, tier: 'high', round: 2,
    writer_models: [], writer_family: 'google',
    seats: [
      { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD },
      { seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD },
    ],
  };
  const queries: Array<readonly [number, number]> = [];
  const state: ReviewOpenThreadsStateV1 = {
    status: 'observed',
    threads: [
      { id: 'PRRT_kwDO_1', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/77#discussion_r1' },
      { id: 'PRRT_kwDO_2', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/77#discussion_r2' },
    ],
  };
  const deltaPorts = ports({
    openReviewThreads: (prNumber, beforeRound) => { queries.push([prNumber, beforeRound]); return state; },
  });
  await executeReview([deltaDecision], context, deltaPorts);
  expect(queries).toEqual([[77, 2]]);
  expect(deltaPorts.tabs).toHaveLength(2);
  for (const tab of deltaPorts.tabs) {
    const packet = (tab.argv as string[]).at(-1)!;
    expect(packet).toContain('- PRRT_kwDO_1 | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/77#discussion_r1');
    expect(packet).toContain('- PRRT_kwDO_2 | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/77#discussion_r2');
  }

  // Unavailable and empty states propagate cleanly into delta packets.
  const emptyPorts = ports({ openReviewThreads: () => ({ status: 'observed', threads: [] }) });
  await executeReview([{ ...deltaDecision, seats: [deltaDecision.seats[0]!] }], context, emptyPorts);
  expect((emptyPorts.tabs[0]!.argv as string[]).at(-1)!).toContain('Open review-publish threads eligible for confirmed_fixed: none (use []).');

  const unavailPorts = ports({ openReviewThreads: () => ({ status: 'unavailable', reason: 'rate limited' }) });
  await executeReview([{ ...deltaDecision, seats: [deltaDecision.seats[0]!] }], context, unavailPorts);
  expect((unavailPorts.tabs[0]!.argv as string[]).at(-1)!).toContain(
    'Open review-publish threads eligible for confirmed_fixed: unavailable (rate limited); inspect open PRRT_... review-publish threads on PR #77 before setting confirmed_fixed.',
  );

  // Full reviews make zero openReviewThreads calls and emit no thread block.
  let fullCalls = 0;
  const fullPorts = ports({ openReviewThreads: () => { fullCalls += 1; return state; } });
  await executeReview(high, context, fullPorts);
  expect(fullCalls).toBe(0);
  expect((fullPorts.tabs[0]!.argv as string[]).at(-1)!).not.toContain('Open review-publish threads eligible for confirmed_fixed');
});

test('readOpenReviewThreads paginates GraphQL reviewThreads and fails closed as unavailable on every error or truncation (#3789)', () => {
  const calls: (readonly string[])[] = [];
  const pagePayload = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null) =>
    JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes } } } } });

  const paged = readOpenReviewThreads({ repo_root: '/tmp' }, 99, 2, (args) => {
    calls.push(args);
    if (calls.length === 1) {
      return pagePayload([
        gqlThread({ id: 'PRRT_kwDO_p1', body: '**P1 first-page**\n\nDetails.', url: 'https://github.com/o/r/pull/99#discussion_r1' }),
        gqlThread({ id: 'PRRT_kwDO_bot', body: 'Bot note', reviewBody: '', authorAssociation: 'NONE' }),
      ], true, 'cursor-1');
    }
    return pagePayload([
      gqlThread({ id: 'PRRT_kwDO_p2', body: '**P2 second-page**\n\nDetails.', url: 'https://github.com/o/r/pull/99#discussion_r2' }),
    ], false, null);
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain('owner={owner}');
  expect(calls[0]).toContain('name={repo}');
  expect(calls[0]).toContain('pr=99');
  expect(calls[0]!.some(arg => arg.startsWith('cursor='))).toBe(false);
  expect(calls[1]).toContain('cursor=cursor-1');
  expect(paged).toEqual({
    status: 'observed',
    threads: [
      { id: 'PRRT_kwDO_p1', round: 1, finding: 'P1 first-page', url: 'https://github.com/o/r/pull/99#discussion_r1' },
      { id: 'PRRT_kwDO_p2', round: 1, finding: 'P2 second-page', url: 'https://github.com/o/r/pull/99#discussion_r2' },
    ],
  });

  // Fail-closed cases: none may collapse into observed: [].
  const failCases: ReadonlyArray<readonly [string, () => string]> = [
    ['gh command failure', () => { throw new Error('gh api failed: HTTP 502'); }],
    ['invalid JSON', () => '{not-json'],
    ['GraphQL errors', () => JSON.stringify({ data: null, errors: [{ message: 'API rate limit exceeded' }] })],
    ['missing pullRequest', () => JSON.stringify({ data: { repository: { pullRequest: null } } })],
    ['missing reviewThreads', () => JSON.stringify({ data: { repository: { pullRequest: {} } } })],
    ['malformed node', () => pagePayload([{ id: 'PRRT_bad' }], false, null)],
    ['missing endCursor when hasNextPage', () => pagePayload([], true, null)],
  ];
  for (const [labelText, responder] of failCases) {
    const result = readOpenReviewThreads({ repo_root: '/tmp' }, 99, 2, responder);
    expect(result.status, labelText).toBe('unavailable');
  }

  // Page cap exceeded while hasNextPage stays true fails closed as unavailable.
  let pageCount = 0;
  const capped = readOpenReviewThreads({ repo_root: '/tmp' }, 99, 2, () => {
    pageCount += 1;
    return pagePayload([], true, `cursor-${pageCount}`);
  });
  expect(pageCount).toBe(OPEN_REVIEW_THREADS_PAGE_CAP);
  expect(capped).toEqual({
    status: 'unavailable',
    reason: `PR #99 has more than ${OPEN_REVIEW_THREADS_PAGE_CAP} pages of review threads`,
  });
});

test('non-stacked unheld Medium/High draft PRs start review only when fast checks pass on the head (#3825)', () => {
  const fastSuccess = { status: 'success', completed_at: '2026-12-03T00:00:00Z', contexts: [] } as const;
  const fastFail = { status: 'failure', completed_at: '2026-12-03T00:00:00Z', contexts: [{ name: 'Typecheck', status: 'failure' }] } as const;
  const fastPending = { status: 'pending', contexts: [{ name: 'Typecheck', status: 'pending' }] } as const;
  const redRequired = { status: 'failure', completed_at: '2026-12-03T00:00:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] } as const;

  const decisions = plan([
    pr(1, { is_draft: true, required_check: redRequired, draft_fast_check: fastSuccess, tier: 'high', writer_family: 'anthropic' }),
    pr(2, { is_draft: true, required_check: redRequired, draft_fast_check: fastSuccess, tier: 'medium', writer_family: 'anthropic' }),
    pr(3, { is_draft: true, required_check: redRequired, draft_fast_check: fastFail }),
    pr(4, { is_draft: true, required_check: redRequired, draft_fast_check: fastPending }),
    pr(5, { is_draft: true, required_check: redRequired }),
    pr(6, { is_draft: true, base_ref: 'feat/producer', required_check: redRequired, draft_fast_check: fastSuccess }),
    pr(7, { is_draft: true, required_check: redRequired, draft_fast_check: fastSuccess, merge_hold: { status: 'held', holds: [{ comment_url: 'https://example.test/h', issues: null }] } }),
    pr(8, { is_draft: true, required_check: redRequired, draft_fast_check: fastSuccess, tier: 'low' }),
  ]);
  expect(label(decisions)).toEqual([
    '1:start', '2:start', '3:ci_not_green', '4:ci_not_green', '5:draft', '6:draft', '7:merge_hold', '8:accepted',
  ]);
  expect(reviewGateSkip(board([decisions[0] as never]), pr(1, { is_draft: true, required_check: redRequired, draft_fast_check: fastSuccess }))).toBeNull();
  expect(reviewGateSkip(board([pr(6, { is_draft: true, base_ref: 'feat/producer', required_check: redRequired, draft_fast_check: fastSuccess })]), pr(6, { is_draft: true, base_ref: 'feat/producer', required_check: redRequired, draft_fast_check: fastSuccess }))?.reason).toBe('draft');

  // Linked item merge hold blocks draft review even when fast checks passed.
  const heldItemBoard = {
    ...board([pr(9, { is_draft: true, closes: [90], required_check: redRequired, draft_fast_check: fastSuccess })]),
    items: [{ number: 90, merge_hold: { status: 'held', holds: [{ comment_url: 'https://example.test/ih', issues: null }] } }],
  } as unknown as BoardV1;
  expect(planReview({ board: heldItemBoard, comments: new Map([[9, page()]]), gatekeeper: GATEKEEPER, reviewer: DEFAULT_SEATS_CONFIG.reviewer })[0]).toMatchObject({ action: 'skip', reason: 'merge_hold' });

  // draftFastCheck requires all 4 fast checks on code PRs, and accepts SKIPPED State boundaries/Typecheck when documentationOnly or CI Select test coverage passed.
  const rollupCheck = (name: string, conclusion: string | null, workflowName = 'CI', status: 'COMPLETED' | 'IN_PROGRESS' = 'COMPLETED') => ({
    type: 'CheckRun' as const,
    name,
    status,
    conclusion,
    started_at: '2026-12-03T00:00:00Z',
    completed_at: status === 'COMPLETED' ? '2026-12-03T00:01:00Z' : null,
    details_url: null,
    workflow: { name: workflowName, event: 'pull_request' },
  });
  const baseRead = {
    number: 10, url: '', state: 'open', is_draft: true, base_ref: 'main', base_sha: SHA, head_ref: 'feat/10', head_sha: SHA,
    head_committed_at: '2026-12-03T00:00:00Z', merged_at: null, body: 'Closes #10', changed_lines: 10,
    files: ['src/a.ts'], comments: page(),
  } as unknown as BoardPullRequestReadV1;
  const readWithRollup = (files: readonly string[] | null, rollup: readonly ReturnType<typeof rollupCheck>[]) => ({
    ...baseRead,
    files,
    readiness_inputs: { rollup },
  }) as unknown as BoardPullRequestReadV1;
  expect(draftFastCheck(readWithRollup(['src/a.ts'], [
    rollupCheck('Select test coverage', 'SUCCESS'),
    rollupCheck('State boundaries', 'SUCCESS'),
    rollupCheck('Typecheck', 'SUCCESS'),
    rollupCheck('LedgerEnforcement', 'SUCCESS'),
    rollupCheck('Required / CI', 'FAILURE'),
  ])).status).toBe('success');
  // Architecture manifest/diagram diffs and null/truncated file lists pass when CI Select test coverage succeeded and downstream doc-skippable checks were SKIPPED.
  const skippedWithSelectionPass = [
    rollupCheck('Select test coverage', 'SUCCESS'),
    rollupCheck('State boundaries', 'SKIPPED'),
    rollupCheck('Typecheck', 'SKIPPED'),
    rollupCheck('LedgerEnforcement', 'SUCCESS'),
  ];
  const manifestFast = draftFastCheck(readWithRollup(
    ['docs/architecture/.projection-manifest.json', 'docs/architecture/diagrams/runtime-topology.mmd'],
    skippedWithSelectionPass,
  ));
  expect(manifestFast.status).toBe('success');
  expect(reviewGateSkip(board([pr(10, { is_draft: true, required_check: redRequired, draft_fast_check: manifestFast })]), pr(10, { is_draft: true, required_check: redRequired, draft_fast_check: manifestFast }))).toBeNull();
  expect(draftFastCheck(readWithRollup(null, skippedWithSelectionPass)).status).toBe('success');
  expect(draftFastCheck(readWithRollup(['docs/guide.md'], skippedWithSelectionPass)).status).toBe('success');

  // Negative: SKIPPED State boundaries/Typecheck must still fail/block when Select test coverage did not pass.
  expect(draftFastCheck(readWithRollup(['src/a.ts'], [
    rollupCheck('Select test coverage', 'FAILURE'),
    rollupCheck('State boundaries', 'SKIPPED'),
    rollupCheck('Typecheck', 'SKIPPED'),
    rollupCheck('LedgerEnforcement', 'SUCCESS'),
  ])).status).toBe('failure');
  expect(draftFastCheck(readWithRollup(['src/a.ts'], [
    rollupCheck('Select test coverage', null, 'CI', 'IN_PROGRESS'),
    rollupCheck('State boundaries', 'SKIPPED'),
    rollupCheck('Typecheck', 'SKIPPED'),
    rollupCheck('LedgerEnforcement', 'SUCCESS'),
  ])).status).toBe('pending');
});

test('draft PRs allow Round 1 on passing fast checks and skip Round 2+ until marked ready with green Required / CI (#3825)', () => {
  const fastSuccess = { status: 'success', completed_at: '2026-12-03T00:00:00Z', contexts: [] } as const;
  const redRequired = { status: 'failure', completed_at: '2026-12-03T00:00:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] } as const;
  const greenRequired = { status: 'success', completed_at: '2026-12-03T00:05:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] } as const;

  // Round 1 on draft with passing fast checks starts Round 1.
  expect(plan([
    pr(11, { is_draft: true, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', draft_fast_check: fastSuccess, required_check: redRequired }),
  ])[0]).toMatchObject({ pr: 11, action: 'start', round: 1 });

  // Round 2+ on draft skips with reason 'draft' even when fast checks or Required / CI pass (prior Round-1 record or claim on an earlier head).
  const priorRecord = page(record(OLD, 'codex (gpt-6.2-sol)', 'FAIL', 'gatekeeper'));
  const priorClaim = page(comment(`repo-harness acceptance claim\nSeat: gatekeeper\nRound: 1\nSubject: ${OLD}\nTier: medium`, 'https://example.test/claim-r1'));
  for (const commentsPage of [priorRecord, priorClaim]) {
    for (const required of [redRequired, greenRequired]) {
      expect(plan([
        pr(11, { is_draft: true, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', draft_fast_check: fastSuccess, required_check: required }),
      ], commentsPage)[0]).toMatchObject({ pr: 11, action: 'skip', reason: 'draft' });
    }
  }

  // Round 2 on ready PR skips as ci_not_green until Required / CI succeeds, then starts Round 2.
  expect(plan([
    pr(11, { is_draft: false, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', draft_fast_check: fastSuccess, required_check: redRequired }),
  ], priorRecord)[0]).toMatchObject({ pr: 11, action: 'skip', reason: 'ci_not_green' });
  expect(plan([
    pr(11, { is_draft: false, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', draft_fast_check: fastSuccess, required_check: greenRequired }),
  ], priorRecord)[0]).toMatchObject({ pr: 11, action: 'start', round: 2 });
});
