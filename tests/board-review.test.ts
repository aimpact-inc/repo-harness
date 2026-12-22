import { expect, mock, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseReviewPacket, parseReviewWriterFamily, planReview, reviewPacket, type ReviewDecisionV1, type ReviewSeat } from '../src/core/board/acceptance-gate/review';
import { CosignProposalError, resolveCosignProposal, serializeCosignProposal, type CosignProposalSourceV1 } from '../src/core/board/acceptance-gate/cosign-proposal';
import { reviewGateSkip, type VerifiedScopeCosign } from '../src/core/board/acceptance-gate/review-gate';
import { extractOpenReviewPublishThreads, renderReviewInputDocument, reviewInputRelativePath, type ReviewOpenThreadsStateV1 } from '../src/core/board/acceptance-gate/review-input';
import { redactReviewInputText } from '../src/core/security/review-input-redaction';
import { delegateLockedReview, ensureReviewInputExclude, ensureWorktreeReviewInputFile, executeReview, matchingWorkerTerminals, OPEN_REVIEW_THREADS_PAGE_CAP, planReviewSeatPool, readGhIssueBody, readGhPullRequestBody, readOpenReviewThreads, runDelegatedReview, runReview, withReviewLock, type ReviewPorts } from '../src/effects/board/acceptance-gate/review';
import { recordPluginSelection } from './helpers/install-ownership';
import { shellQuote } from '../src/core/shell-quote';
import { withoutRepositorySelectingGitEnv } from '../src/effects/git/runner';
import { registerRepoHarnessRepo, setRepoHarnessPanePrefix } from '../src/effects/repo-registry';
import { AGY_REVIEW_LAUNCH_ENV, AGY_REVIEW_LAUNCH_LINE, AGY_REVIEW_PROMPT_OPTION } from '../src/effects/board/agy-review-session';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../src/core/board/seats-dispatch/seat-pool';
import { effectiveGatekeeper, reviewSeatRoute, seatAccountQuotas } from '../src/core/board/seats-dispatch/seat-routing';
import { seatLoginShell, type HerdrAppTab, type HerdrSeatPlacement } from '../src/effects/terminal/herdr-app';
import { HerdrCoreError, type HcTerminal } from '../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../src/effects/terminal/herdr-labels';
import type { BoardPullRequestV1, BoardSeatTerminalReadV1, BoardV1 } from '../src/core/board/board-contract';
import type { BoardCommentPageV1, BoardCommentV1, BoardPullRequestReadV1 } from '../src/core/board/source';
import { parseAcceptanceRecord, renderAcceptanceDispositionComment } from '../src/core/board/protocol-comments';
import { labeledSeatArgv, SeatProviderUnavailableError } from '../src/cli/commands/seats';
import type { SeatRouteV1 } from '../src/core/board/seats-dispatch/seat-routing';
import { DEFAULT_SEATS_CONFIG, type SeatConfigV1, type SeatId } from '../src/core/board/seats-settings';
import { acceptance, carriedPassContext, confinedCarriedPasses, effectiveTier, gatekeeperReview, isRound3FixCheckConfined, reviewForRule, reviewRule, round3FixCheckContext, secondReview, type FixDeltaInputV1 } from '../src/core/board/acceptance-gate/review-rules';
import { attestCosign, cosignBodyDigest, cosignSubjectDigest, createCosignRequest } from '../src/core/review/cosign';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import * as mailbox from '../src/effects/board/mailbox-client';
import { readScopeCosign } from '../src/effects/review/cosign-scope';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';
import { renderAcceptanceClaim, renderAcceptanceRecord, type ReviewPublishReceipt } from '../src/core/review/review-publish';
import { redactSeatTextLines, SEAT_TEXT_LINE_WITHHELD } from '../src/core/board/seats-dispatch/seat-text-redaction';
import {
  CODEX_SEAT_STARTUP_TIMEOUT_MS,
  CODEX_TRUST_CONFIRM_SETTLE_TIMEOUT_MS,
  CODEX_TRUST_DIALOG_RECORD_ID,
  hasCodexUntrustedProjectOverride,
} from '../src/core/board/seats-dispatch/codex-seat-startup';
import { confirmCodexRestrictedFolderStartup } from '../src/effects/board/seats-dispatch/codex-seat-startup';
import { MailboxDaemon } from './helpers/mailbox-service-fixture';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (number: number, extra: Partial<BoardPullRequestV1> = {}): BoardPullRequestV1 => ({
  number, url: '', state: 'open', is_draft: false, base_ref: 'main', base_sha: SHA, head_ref: `feat/${number}`, head_sha: SHA, head_committed_at: '', merged_at: null,
  closes: [number * 10], refs: [], files: [], cleared_hazard_paths: [], required_check: { status: 'success', completed_at: '', contexts: [] }, acceptance: { status: 'not_accepted' }, merge_readiness: null, merge_readiness_observed_at: null,
  tier: 'high', dual_review: extra.tier === undefined || extra.tier === 'high', second_review: 'not_required', gatekeeper_review: 'none', writer_models: [], writer_family: null, merge_hold: { status: 'none' }, review_fail: null, review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } }, open_questions: { status: 'observed', questions: [] }, ...extra,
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

test('an unknown tier and a High head off I1/I2 take one cross-family seat; a dual head that no seat reviewed starts both seats, and the reviewer alone after a gatekeeper PASS (#3885)', () => {
  for (const tier of [null, 'high'] as const) {
    expect(plan([pr(1, { tier, dual_review: false, writer_family: 'anthropic' })])[0]).toMatchObject({ action: 'start', tier: 'medium', seats: [{ seat: 'gatekeeper' }] });
  }
  const [start] = plan([pr(1, { tier: null, dual_review: true, second_review: 'pending' })]);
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
  // Under auto-pilot only a dual head takes both seats; an unknown tier takes one cross-family seat.
  expect(seatsOf(planReview({ board: { ...board([pr(1, { tier: 'high', writer_family: 'anthropic', second_review: 'pending' })]), autopilot }, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper', 'reviewer']);
  expect(seatsOf(planReview({ board: { ...board([pr(1, { tier: null, writer_family: 'anthropic' })]), autopilot }, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper']);
});

test('a pull request that links a plan-held issue is skipped; the others still start', () => {
  expect(label(plan([pr(1), pr(2)], page(), [{ issue: 10, reason: 'owner decision' }]))).toEqual(['1:plan_hold', '2:start']);
});

test('an absent plan never skips pull requests regardless of child count', () => {
  const unplanned = (children: number) => ({ ...board([pr(1), pr(2)]), items: Array.from({ length: children }, (_, at) => ({ number: 10 + at, merge_hold: { status: 'none' } })), plan: { status: 'absent', truncated: false } }) as unknown as BoardV1;
  const comments = new Map([[1, page()], [2, page()]]);
  expect(label(planReview({ board: unplanned(3), comments, gatekeeper: GATEKEEPER }))).toEqual(['1:start', '2:start']);
  expect(label(planReview({ board: unplanned(6), comments, gatekeeper: GATEKEEPER }))).toEqual(['1:start', '2:start']);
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
    claudeRepositoryRefusal: () => null,
    comment: (_pr, body) => { comments.push(body); return `https://example.test/c${comments.length}`; },
    writeReviewInputFile: () => '/tmp/w/.repo-harness/review-input/1-1.md',
    resolveSpace: () => ({ id: 's', tabs: [] }),
    seatTerminals: () => [],
    placePane: placement => { if (placement.command === 'tab.new') tabs.push(placement.args); },
    launch: async seat => ({ argv: ['agent'], tab: 'review', runtime: seat === 'reviewer' ? 'claude' : 'codex' }),
    ...overrides,
  };
}
const high = plan([pr(1)]);
const context = { repositoryId: '1', parent: 100, dry_run: false, gatekeeper: GATEKEEPER, reviewer: DEFAULT_SEATS_CONFIG.reviewer };

const poolGatekeeper = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi' as const, model: 'google-ai-ultra/gemini-4-neon' };
const nativePoolCodex: SeatPoolProbe = {
  ...emptySeatPoolProbe('codex', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.3-astra', disabled: false }],
};
const poolPi: SeatPoolProbe = {
  ...emptySeatPoolProbe('pi', 'available'), piProviders: { 'google-ai-ultra': 'provider_missing' },
};
function poolReview(prs: BoardPullRequestV1[], probes: readonly SeatPoolProbe[]) {
  const seats = { ...DEFAULT_SEATS_CONFIG, gatekeeper: poolGatekeeper };
  return planReviewSeatPool(board(prs), new Map(prs.map(entry => [entry.number, page()])),
    { revision: 'absent', seats, base_seats: seats, overrides: {}, pool_overrides: {}, enabled_runtimes: [] },
    probes, seatAccountQuotas([], seats.routing), false);
}

test('missing Pi gatekeeper provider starts native Codex and records the substitution', async () => {
  const selected = poolReview([pr(1)], [poolPi, nativePoolCodex]);
  const launchRoutes: SeatRouteV1[] = [];
  const p = ports({ launch: async (_seat, _labels, _cwd, route) => {
    launchRoutes.push(route);
    return { argv: ['codex'], tab: 'review', runtime: 'codex' };
  } });
  const result = await executeReview(selected.decisions, { ...context, ...selected }, p);
  expect(launchRoutes).toMatchObject([{ id: 'gatekeeper', seat: { runtime: 'codex', model: 'gpt-6.3-astra' } }]);
  expect(result.started).toMatchObject([{ pr: 1, seat: 'gatekeeper', substitution: {
    seat: 'gatekeeper', configured: 'pi google-ai-ultra/gemini-4-neon high', used: 'codex gpt-6.3-astra', reason: 'seat_provider_unavailable',
  } }]);
  expect(p.comments[0]).toContain('Seat substitution: gatekeeper | pi google-ai-ultra/gemini-4-neon high | codex gpt-6.3-astra | seat_provider_unavailable');
});

test('review refuses an empty pool, unknown availability, and two rows in the writer family', () => {
  for (const probes of [[poolPi], [poolPi, { ...nativePoolCodex, models: 'unknown' as const }]]) {
    expect(poolReview([pr(1)], probes).decisions).toMatchObject([{
      action: 'skip', reason: 'review_family_unavailable', detail: expect.stringContaining('gatekeeper: none ('),
    }]);
  }
  const writer = pr(1, { tier: 'medium', writer_family: 'openai' });
  expect(poolReview([writer], [poolPi, nativePoolCodex]).decisions).toMatchObject([{ action: 'skip', reason: 'review_family_unavailable' }]);
  const twoRows = pr(2, { second_review: 'pending', writer_family: 'anthropic' });
  const claude: SeatPoolProbe = { ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] };
  expect(poolReview([twoRows], [poolPi, claude]).decisions).toMatchObject([{ action: 'skip', reason: 'review_family_unavailable' }]);
});

test('a Pi unknown-provider exit releases its review marker and retries the next available route', async () => {
  const pi = { ...poolPi, piProviders: { 'google-ai-ultra': 'available' as const } };
  const selected = poolReview([pr(1)], [pi, nativePoolCodex]);
  const launchRuntimes: string[] = [];
  const p = ports({
    launch: async (_seat, _labels, _cwd, route) => {
      if (route.id === null) throw new Error('Expected an available review route');
      launchRuntimes.push(route.seat.runtime);
      return { argv: [route.seat.runtime], tab: 'review', runtime: route.seat.runtime };
    },
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: {
      readTerminal: () => ({ address: 't9', name: null, state: 'finished', turn: 0, status: null, pid: null, reason: 'exited',
        labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' }, foreground: null }),
      readOutput: () => ({ text: 'Error: Unknown provider "google-ai-ultra"', complete: true, why: null }),
    },
  });
  const result = await executeReview(selected.decisions, { ...context, ...selected }, p);
  expect(launchRuntimes).toEqual(['pi', 'codex']);
  expect(p.comments[1]).toContain('Status: released');
  expect(p.comments[2]).toContain('Pi exited with unknown provider');
  expect(result.started).toHaveLength(1);
  expect(result.refused).toEqual([]);
  // A replacement launch that resolves to Claude in an untrusted repository posts no second marker.
  const untrusted = ports({ placePane: p.placePane, piStartup: p.piStartup, claudeRepositoryRefusal: () => 'untrusted',
    launch: async (_seat, _labels, _cwd, route) => ({ argv: ['agent'], tab: 'review', runtime: route.id !== null && route.seat.runtime === 'pi' ? 'pi' : 'claude' }) });
  const refused = await executeReview(selected.decisions, { ...context, ...selected }, untrusted);
  expect([refused.started, refused.refused]).toEqual([[], [{ pr: 1, reason: 'untrusted' }]]);
  expect(untrusted.comments).toHaveLength(2);
  expect(untrusted.comments[1]).toContain('Status: released');
});

test('each required seat opens its tab with its launch argv in the writer worktree, after its own marker; the launch gets the planned gatekeeper', async () => {
  const seats: string[] = [];
  const routes: SeatRouteV1[] = [];
  const spaceFolders: string[] = [];
  const p = ports({
    launch: async (seat, _labels, _cwd, gatekeeper) => { seats.push(seat); routes.push(gatekeeper); return { argv: [seat], tab: seat, runtime: seat === 'reviewer' ? 'claude' : 'codex' }; },
    // The review tab space comes from the writer worktree, never from the caller (#4067).
    resolveSpace: folder => { spaceFolders.push(folder); return { id: 's', tabs: [] }; },
  });
  // A High head that no seat reviewed starts both seats in one run (#3190 section 2.3).
  const pending = pr(1, { second_review: 'pending' });
  expect(await executeReview(plan([pending]), context, p)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }, { pr: 1, seat: 'reviewer' }] });
  expect(seats).toEqual(['gatekeeper', 'reviewer']);
  expect(routes[0]).toBe(GATEKEEPER);
  expect(p.comments[0]).toContain(`Subject: ${SHA}\nSeat: gatekeeper`);
  expect(p.comments[1]).toContain('Seat: reviewer');
  expect(p.tabs[1]).toMatchObject({ folder: '/tmp/w', name: 'reviewer', space: 's' });
  expect(spaceFolders).toEqual(['/tmp/w', '/tmp/w']);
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
    : { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': { ...agy, model: 'gemini-helium-xhigh' } };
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
  const mailbox = new MailboxDaemon(root);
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
  const decisions = plan([pr(1, { writer_family: 'openai' })], page(), [], gatekeeper);
  await mailbox.start();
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
    const result = spawnSync(shell, args, { env, cwd: root, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(bindExit);
    const calls: string[][] = readFileSync(labelCalls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.slice(0, -1)).toEqual(['label', '--json', '--', 't9',
      `${RH_LABEL.seat}=gatekeeper`, `${RH_LABEL.repository}=1`, `${RH_LABEL.pr}=1`, `${RH_LABEL.parent}=100`,
      expect.stringMatching(new RegExp(`^${RH_LABEL.agentPid}=[1-9][0-9]*$`)), `${RH_LABEL.notify}=on`]);
    const binding = call.at(-1)!;
    expect(binding).toStartWith(`${RH_LABEL.agyReview}=${launchId} `);
    expect(parseReviewPacket(binding)).toEqual(expected);
    expect([packet, binding].map(parseReviewWriterFamily)).toEqual(['openai', 'openai']);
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
    await mailbox.stop();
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

test('a Claude seat in a repository that Claude Code has not trusted refuses the pull request with no marker or tab; other runtimes start', async () => {
  const untrusted = ports({ claudeRepositoryRefusal: () => 'untrusted', launch: async () => ({ argv: ['agent'], tab: 'review', runtime: 'claude' }) });
  expect(await executeReview(high, context, untrusted)).toMatchObject({ started: [], refused: [{ pr: 1, reason: 'untrusted' }] });
  expect([untrusted.comments, untrusted.tabs]).toEqual([[], []]);
  const codex = ports({ claudeRepositoryRefusal: () => 'untrusted' });
  expect((await executeReview(high, context, codex)).refused).toEqual([]);
  expect(codex.tabs.length).toBeGreaterThan(0);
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
  // A claim that a publish left without its record still counts for the round; a bare round-2 claim without confined carry caps at round 3.
  expect(start(page(comment(`repo-harness acceptance claim\nRound: 1\nSubject: ${OLD}`))).round).toBe(2);
  expect(plan([pr(1)], page(comment(`repo-harness acceptance claim\nRound: 2\nSubject: ${OLD}`)))[0]).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
});

test('review packet gives each seat the writer claim models and the planned families', () => {
  const writer_models = ['gemini-4-neon-xhigh', 'google-ai-ultra/gemini-4-neon'];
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
  const models = { pi: 'magpie/codex/gpt-6.1-sol', claude: 'claude-opus-5-5', agy: 'gemini-helium-xhigh', custom: 'acme/mystery-1' } as const;
  type Row = readonly [harness: keyof typeof models, subject: string, round: number, verdict: 'PASS' | 'FAIL', claimed?: boolean, relation?: ReviewPublishReceipt['model_relation']];
  const defaultFailFinding: ReviewPublishReceipt['findings'] = [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix it.' }];
  const read = (head: string, rows: readonly Row[]) => {
    const comments = rows.flatMap(([harness, subject, round, verdict, claimed = true, model_relation = 'different-family'], at) => {
      const seat = harness === 'claude' ? 'reviewer' : 'gatekeeper';
      const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha: subject, risk_tier: 'high',
        reviewer: { harness: harness === 'custom' ? 'pi' : harness, actual_model: models[harness] }, verdict, model_relation, summary: 'Reviewed.', findings: verdict === 'FAIL' ? defaultFailFinding : [] };
      const claimUrl = `https://github.com/example/repo/pull/1#issuecomment-${100 + at}`;
      const made = (body: string, url: string, minute: number): BoardCommentV1 => ({ url, created_at: `2026-11-18T10:${String(minute).padStart(2, '0')}:00Z`, author_association: 'OWNER', body });
      return [
        ...(claimed ? [made(renderAcceptanceClaim(receipt, undefined, seat), claimUrl, at * 2)] : []),
        made(renderAcceptanceRecord(receipt, claimUrl, undefined, seat), `https://github.com/example/repo/pull/1#issuecomment-${200 + at}`, at * 2 + 1),
      ];
    });
    return { state: 'open', head_sha: head, comments: page(...comments) } as unknown as BoardPullRequestReadV1;
  };
  const view = (head: string, rows: readonly Row[], options?: { readonly fixDelta?: FixDeltaInputV1 }) => {
    const fixDelta = options && 'fixDelta' in options ? options.fixDelta : (['src/a.ts'] as const);
    const pr = read(head, rows);
    const review = reviewForRule(pr, 'dual', fixDelta);
    return [gatekeeperReview(pr, review.carried), secondReview(review), acceptance(review, { status: 'pending', contexts: [] }, ['high']).status];
  };
  const passThenFail: Row[] = [['pi', OLD, 1, 'PASS'], ['claude', OLD, 1, 'FAIL']];
  const failThenPass: Row[] = [['claude', OLD, 1, 'FAIL'], ['pi', OLD, 1, 'PASS']];
  // Both orders carry the gatekeeper PASS to the fix head, so only the failed reviewer starts there; an I1/I2 or missing delta rejects carry.
  expect(view(FIX, passThenFail)).toEqual(['pass', 'pending', 'not_accepted']);
  expect(view(FIX, failThenPass)).toEqual(['pass', 'pending', 'not_accepted']);
  expect(view(FIX, passThenFail, { fixDelta: ['src/a.ts', 'src/other.ts'] })).toEqual(['pass', 'pending', 'not_accepted']);
  expect(view(FIX, passThenFail, { fixDelta: ['src/a.ts', 'src/core/security/credentials.ts'] })).toEqual(['none', 'pending', 'not_accepted']);
  expect(view(FIX, passThenFail, { fixDelta: null })).toEqual(['none', 'pending', 'not_accepted']);
  expect(view(FIX, passThenFail, { fixDelta: undefined })).toEqual(['none', 'pending', 'not_accepted']);
  const changedRoute: SeatRouteV1 = { ...GATEKEEPER, id: 'gatekeeper-fallback', seat: DEFAULT_SEATS_CONFIG.reviewer };
  const carried = plan([pr(1, { head_sha: FIX, gatekeeper_review: 'pass', second_review: 'pending', carried_fix_confined: true })], read(FIX, passThenFail).comments, [], changedRoute);
  expect(seatsOf(carried[0])).toEqual(['reviewer']);
  const unconfinedHigh = plan([pr(1, { head_sha: FIX, gatekeeper_review: 'none', second_review: 'pending', carried_fix_confined: false })], read(FIX, passThenFail).comments, [], GATEKEEPER);
  expect(seatsOf(unconfinedHigh[0])).toEqual(['gatekeeper', 'reviewer']);
  const agyPass: Row[] = [['agy', OLD, 1, 'PASS'], ['claude', OLD, 1, 'FAIL']];
  const agyRead = read(FIX, agyPass);
  const agyReview = reviewForRule(agyRead, 'dual', ['src/a.ts']);
  const agyPr = pr(1, { head_sha: FIX, gatekeeper_review: gatekeeperReview(agyRead, agyReview.carried), second_review: secondReview(agyReview), carried_fix_confined: true });
  const agyRecord = agyRead.comments.comments[1]!;
  expect(parseAcceptanceRecord(agyRecord)?.[0]).toMatchObject({ harness: 'agy', model: models.agy, seat: 'gatekeeper' });
  // A SHA-256 repository records a 64-hex subject.
  expect(parseAcceptanceRecord(record('f'.repeat(64), 'pi (gpt-6.1-sol)', 'PASS'))?.[0]).toMatchObject({ subject_sha: 'f'.repeat(64), verdict: 'PASS' });
  expect(seatsOf(plan([agyPr], agyRead.comments, [], nativeGatekeeperRoute())[0])).toEqual(['reviewer']);
  expect(view(FIX, [...agyPass, ['claude', FIX, 2, 'PASS']])).toEqual(['pass', 'recorded', 'accepted']);
  // The reviewer's round-2 PASS of the fix head meets the dual rule with the carried row only when the delta touches no I1/I2 path.
  expect(view(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']])).toEqual(['pass', 'recorded', 'accepted']);
  expect(view(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']], { fixDelta: ['src/a.ts', 'src/other.ts'] })).toEqual(['pass', 'recorded', 'accepted']);
  expect(view(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']], { fixDelta: ['src/a.ts', 'src/effects/board/closeout.ts'] })).toEqual(['none', 'recorded', 'not_accepted']);
  const fixed = read(FIX, [...failThenPass, ['claude', FIX, 2, 'PASS']]);
  const dual = reviewRule(fixed, 'high', true, { low_tier_skip: true });
  expect(dual).toBe('dual');
  expect(acceptance(reviewForRule(fixed, dual), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  const highCarryPending = read(FIX, passThenFail);
  const highDualPr = pr(1, { head_sha: FIX, tier: 'high', writer_family: 'anthropic', gatekeeper_review: gatekeeperReview(highCarryPending, false), second_review: secondReview(reviewForRule(highCarryPending, 'dual')) });
  expect(seatsOf(planReview({ board: { ...board([highDualPr]), autopilot: { low_tier_skip: true } }, comments: new Map([[1, highCarryPending.comments]]), gatekeeper: GATEKEEPER })[0])).toEqual(['gatekeeper', 'reviewer']);
  // Under auto-pilot, Medium keeps rule 'medium' and carries round-1 PASS only when the fix delta is observed and touches no I1/I2 path.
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
  const mediumRule = reviewRule(mediumFixed, 'medium', false, { low_tier_skip: true });
  expect(mediumRule).toBe('medium');
  expect(secondReview(reviewForRule(mediumFixed, 'medium'))).toBe('not_required');
  expect(gatekeeperReview(mediumFixed, reviewForRule(mediumFixed, 'medium', ['src/a.ts']).carried.length > 0)).toBe('pass');
  expect(acceptance(reviewForRule(mediumFixed, mediumRule, ['src/a.ts']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('accepted');
  expect(acceptance(reviewForRule(mediumFixed, mediumRule, ['src/a.ts', 'src/b.ts']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('accepted');
  expect(acceptance(reviewForRule(mediumFixed, mediumRule, ['src/a.ts', 'src/core/security/credentials.ts']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(mediumFixed, mediumRule, null), { status: 'pending', contexts: [] }, ['medium']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(mediumFixed, mediumRule), { status: 'pending', contexts: [] }, ['medium']).status).toBe('not_accepted');
  expect(reviewRule(fixed, 'low', false, { low_tier_skip: true })).toBe('none');
  expect(reviewRule(fixed, 'low', false)).toBe('none');
  // Two reviews only on a dual head (#3885): High and unknown tiers, and Low with low_tier_skip explicitly disabled, take the Medium rule.
  expect(reviewRule(fixed, 'low', false, { low_tier_skip: false })).toBe('medium');
  expect([reviewRule(fixed, 'high', false), reviewRule(fixed, null, false), reviewRule(fixed, 'high', false, { low_tier_skip: true })]).toEqual(['medium', 'medium', 'medium']);
  expect(reviewRule(fixed, 'low', true)).toBe('dual');
  // Low acceptance accepts on green CI without verified prose or explicit tier:low, and never accepts on unresolved FAIL or truncated comments.
  const greenLowCheck = { status: 'success' as const, completed_at: '2026-11-18T12:00:00Z', contexts: [{ name: 'Required / CI', status: 'success' as const }] };
  const cleanLowRead = { state: 'open', url: 'https://github.com/example/repo/pull/1', head_sha: FIX, comments: page() } as unknown as BoardPullRequestReadV1;
  const failedLowRead = mediumRead([['pi', FIX, 1, 'FAIL', true, 'different-family']]);
  const truncatedLowRead = { state: 'open', url: 'https://github.com/example/repo/pull/1', head_sha: FIX, comments: { truncated: true, comments: [] } } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(cleanLowRead, 'none'), greenLowCheck, ['low'])).toMatchObject({ status: 'accepted', via: 'tier_low' });
  expect(acceptance(reviewForRule(cleanLowRead, 'none'), greenLowCheck, [null])).toMatchObject({ status: 'accepted', via: 'tier_low' });
  expect(acceptance(reviewForRule(failedLowRead, 'none'), greenLowCheck, ['low'])).toEqual({ status: 'not_accepted' });
  expect(acceptance(reviewForRule(truncatedLowRead, 'none'), greenLowCheck, ['low'])).toMatchObject({ status: 'unknown', reason: 'comments_truncated' });
  // reviewGateSkip and planReview never short-circuit tier_low when review_fail !== null, dual_review === true, or low_tier_skip === false.
  const tierLowAccepted = { status: 'accepted' as const, via: 'tier_low' as const, accepted_at: '2026-11-18T12:00:00Z', evidence_url: 'https://github.com/example/repo/pull/1' };
  for (const [override, autopilotCfg] of [
    [{ tier: 'low' as const, dual_review: false, writer_family: 'anthropic' as const, acceptance: tierLowAccepted, review_fail: { url: 'https://example.test/fail', recorded_at: '2026-11-18T12:01:00Z' } }, undefined],
    [{ tier: 'low' as const, dual_review: false, writer_family: 'anthropic' as const, acceptance: tierLowAccepted, review_fail: { url: 'https://example.test/fail', recorded_at: '2026-11-18T12:01:00Z' } }, { low_tier_skip: true }],
    [{ tier: 'low' as const, dual_review: true, second_review: 'pending' as const, writer_family: 'anthropic' as const, acceptance: tierLowAccepted }, { low_tier_skip: true }],
    [{ tier: 'low' as const, dual_review: false, writer_family: 'anthropic' as const, acceptance: tierLowAccepted }, { low_tier_skip: false }],
  ] as const) {
    const candidate = pr(1, override);
    const b = { ...board([candidate]), ...(autopilotCfg === undefined ? {} : { autopilot: autopilotCfg }) };
    expect(reviewGateSkip(b, candidate)).toBeNull();
    expect(planReview({ board: b, comments: new Map([[1, page()]]), gatekeeper: GATEKEEPER })[0]).toMatchObject({ action: 'start' });
  }
  // A later head after round 2 gets no carry: both seats review it.
  expect(view(LATER, [...passThenFail, ['claude', FIX, 2, 'PASS']])).toEqual(['none', 'pending', 'not_accepted']);
  // Unclaimed rows carry nothing.
  expect(view(FIX, passThenFail.map(([harness, subject, round, verdict]) => [harness, subject, round, verdict, false] as const))).toEqual(['none', 'pending', 'not_accepted']);
  // An unknown family is never the other family: its FAIL carries no PASS, and its PASS of the head does not open the relay.
  expect(view(FIX, [['pi', OLD, 1, 'PASS'], ['custom', OLD, 1, 'FAIL']])).toEqual(['none', 'pending', 'not_accepted']);
  expect(view(FIX, [['custom', FIX, 1, 'PASS']])).toEqual(['none', 'pending', 'not_accepted']);
});

test('Medium carry needs an observed delta off I1/I2 paths and routes carried fix checks to the round-1 failing seat (#3884)', () => {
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
      pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, base_ref: 'main', base_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'anthropic',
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
      pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, base_ref: 'main', base_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'anthropic',
      seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }],
    });
  }
  // A fix outside the finding files still carries; an I1/I2 delta does not.
  const orientADone = {
    state: 'open', head_sha: SHA,
    comments: page(...orientAPending.comments, ...makePair('reviewer', 'claude', models.claude, SHA, 2, 'PASS', 'same-family', [], 3)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(orientADone, 'medium', ['src/a.ts']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('accepted');
  expect(acceptance(reviewForRule(orientADone, 'medium', ['src/z.ts', 'CHANGELOG.md']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('accepted');
  expect(acceptance(reviewForRule(orientADone, 'medium', ['src/a.ts', 'scripts/ship-worktrees.sh']), { status: 'pending', contexts: [] }, ['medium']).status).toBe('not_accepted');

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
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, base_ref: 'main', base_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'openai',
    seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }],
  });
  const [orientBUnconfined] = planReview({
    board: { ...board([pr(1, { tier: 'medium', writer_family: 'openai', carried_fix_confined: false })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, orientBPending]]),
    gatekeeper: gkConfig,
    reviewer: deepseekReviewer,
  });
  expect(orientBUnconfined).toEqual({
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, base_ref: 'main', base_sha: SHA, tier: 'medium', round: 2, writer_models: [], writer_family: 'openai',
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
  expect(secondReview(reviewForRule(mixed, 'dual'))).toBe('recorded');
  expect(acceptance(reviewForRule(mixed, 'dual'), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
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
  expect([gatekeeperReview(onlyReviewer), secondReview(reviewForRule(onlyReviewer, 'dual'))]).toEqual(['none', 'recorded']);
  // Malformed or conflicting Seat: line fails closed as acceptance_record_unparsed rather than misattributing.
  const badSeat = comment(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, c1.url).replace('Seat: gatekeeper', 'Seat: worker'), '2026-11-09T10:04:00Z');
  expect(acceptance(reviewForRule(prWith([c1, badSeat]), 'dual'), { status: 'pending', contexts: [] }, ['high'])).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
  const conflictSeat = comment(renderAcceptanceRecord(mkRecord(SHA, 'gpt-6.2-sol', 'PASS').receipt, c1.url, undefined, 'reviewer').replace('| pi (gpt-6.2-sol), read-only |', '| gatekeeper (gpt-6.2-sol), read-only |'), '2026-11-09T10:05:00Z');
  expect(acceptance(reviewForRule(prWith([c1, conflictSeat]), 'dual'), { status: 'pending', contexts: [] }, ['high'])).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
});

test.each([
  ['seatless', 'pending'],
  ['explicit', 'recorded'],
] as const)('dual round-1 reviewer PASS and gatekeeper FAIL with %s records start only gatekeeper on a fix head that touches a non-finding file (#3884)', (seatMode, reviewerState) => {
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
  // The fix changes the finding file and one more file (a shared helper) off every I1/I2 path.
  const fixDelta = ['src/a.ts', 'src/core/board/shared-helper.ts'];
  const securityDelta = [...fixDelta, 'src/core/security/secret-patterns.ts'];
  const fixReview = reviewForRule(fixRead, 'dual', fixDelta);
  expect(gatekeeperReview(fixRead, fixReview.carried)).toBe('none');
  expect(secondReview(fixReview)).toBe(reviewerState);
  expect(secondReview(reviewForRule(fixRead, 'dual', securityDelta))).toBe('pending');
  expect(secondReview(reviewForRule(fixRead, 'dual', null))).toBe('pending');
  expect(acceptance(fixReview, { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  const fixPr = pr(1, { head_sha: SHA, tier: 'high', writer_family: 'anthropic', gatekeeper_review: gatekeeperReview(fixRead, fixReview.carried), second_review: secondReview(fixReview), carried_fix_confined: true });
  expect(plan([fixPr], fixRead.comments, [], gkConfig, deepseekReviewer)).toEqual([
    { pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA, base_ref: 'main', base_sha: SHA, tier: 'high', round: 2, writer_models: [], writer_family: 'anthropic', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }] },
  ]);
  const unconfinedFixPr = pr(1, { head_sha: SHA, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'none', second_review: 'pending', carried_fix_confined: false });
  expect(seatsOf(plan([unconfinedFixPr], fixRead.comments, [], gkConfig, deepseekReviewer)[0])).toEqual(['gatekeeper', 'reviewer']);
  // The Round-2 gatekeeper PASS completes acceptance with the carried reviewer PASS only on an observed delta off I1/I2 paths.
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
  expect(gatekeeperReview(acceptedRead, reviewForRule(acceptedRead, 'dual', fixDelta).carried)).toBe('pass');
  expect(acceptance(reviewForRule(acceptedRead, 'dual', fixDelta), { status: 'pending', contexts: [] }, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(acceptedRead, 'dual', securityDelta), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(acceptedRead, 'dual', null), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(acceptedRead, 'dual', undefined), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  // A repository I3 glob blocks carry like an I1/I2 path; an unread I3 list carries nothing.
  expect(acceptance(reviewForRule(acceptedRead, 'dual', fixDelta, { i3_paths: ['src/core/board/**'] }), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(acceptedRead, 'dual', fixDelta, { i3_paths: null }), { status: 'pending', contexts: [] }, ['high']).status).toBe('not_accepted');
});

test('matchingWorkerTerminals orders live worker matches by closing issue, PR label, then canonical worktree cwd', () => {
  const mk = (address: string, seat: string, extra: Partial<BoardSeatTerminalReadV1> = {}): BoardSeatTerminalReadV1 => ({
    address, name: null, agent: 'pi', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 0, cwd: null, where: null, agent_pid: null, labels: { seat }, ...extra,
  });
  const terminals: BoardSeatTerminalReadV1[] = [
    mk('t1', 'orchestrator', { cwd: '/tmp/wt-2479' }),
    mk('t2', 'worker-astra-xhigh', { state: 'finished', cwd: '/tmp/wt-2479', labels: { seat: 'worker-astra-xhigh', issue: '2479' } }),
    mk('t3', 'worker-neon-high', { cwd: '/tmp/wt-2479', labels: { seat: 'worker-neon-high' } }),
    mk('t4', 'worker-astra-medium', { labels: { seat: 'worker-astra-medium', pr: '2485' } }),
    mk('t5', 'worker-opus-high', { labels: { seat: 'worker-opus-high', issue: '2479' } }),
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
    turn: 0, cwd: '/repo/primary', where: 'repo / #2479', agent_pid: null, labels: { seat: 'worker-astra-xhigh', issue: '2479', parent: '2457' },
  };
  let tabsState: HerdrAppTab[] = [mkTab('tb1', '#2479', [['t10', 'p1']])];
  const calls: HerdrSeatPlacement[] = [];
  let nextPane = 2;
  const p = ports({
    worktree: () => ({ path: '/tmp/wt-2479' }),
    resolveSpace: () => ({ id: 's', tabs: tabsState }),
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
    resolveSpace: () => ({ id: 's', tabs: staleTwoPanes }),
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
    resolveSpace: () => ({ id: 's', tabs: overflowState }),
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

  // Fail-closed split: HERDR_APP_NOT_SENT releases marker; timeout keeps marker as launch_unknown; resolveSpace failure writes no marker.
  const splitNotSent = ports({
    resolveSpace: () => ({ id: 's', tabs: [mkTab('tb1', '#2479', [['t10', 'p1']])] }),
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [2479]]]),
    placePane: () => { throw new HerdrCoreError('hc', 'invalid_address'); },
  });
  await expect(executeReview(high, context, splitNotSent)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(splitNotSent.comments).toHaveLength(2);
  expect(splitNotSent.comments[1]).toContain('Status: released');

  const splitUnknown = ports({
    resolveSpace: () => ({ id: 's', tabs: [mkTab('tb1', '#2479', [['t10', 'p1']])] }),
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [2479]]]),
    placePane: () => { throw new HerdrCoreError('hc', 'timeout'); },
  });
  await expect(executeReview(high, context, splitUnknown)).rejects.toThrow('launch_unknown');
  expect(splitUnknown.comments).toHaveLength(1);

  const listFailed = ports({ resolveSpace: () => { throw new HerdrCoreError('herdr-app', 'failed', 2); } });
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
  const mailbox = new MailboxDaemon(root);
  writeFileSync(hc, `#!${process.execPath}
const [,,, address, ...pairs] = process.argv.slice(2);
const labels = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
console.log(JSON.stringify({ address, state: 'live', turn: 0, labels }));
`, { mode: 0o700 });
  writeFileSync(agy, '#!/bin/sh\npwd\n', { mode: 0o700 });
  const split = Promise.withResolvers<HerdrSeatPlacement>();
  const worker: BoardSeatTerminalReadV1 = {
    address: 't10', name: null, agent: 'pi', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null,
    turn: 0, cwd: root, where: null, agent_pid: null, labels: { seat: 'worker-astra-xhigh', issue: '10' },
  };
  const workerTab: HerdrAppTab = { id: 'tb1', name: '#10', active: true, paneCount: 1, terminals: [{ terminal: 't10', pane: 'p1', name: null, status: null, app: null }] };
  const p = ports({
    agy: { hc, env },
    worktree: () => ({ path: worktree }),
    resolveSpace: () => ({ id: 's', tabs: [workerTab] }),
    seatTerminals: () => [worker],
    closingIssues: new Map([[1, [10]]]),
    placePane: placement => { split.resolve(placement); return { space: 's', tab: 'tb1', terminal: 't9' }; },
    launch: async (seat, labels) => ({
      argv: labeledSeatArgv(seat, labels, [agy, '--agent', 'rh-gatekeeper-fallback'], env, 'new'),
      tab: 'PR#1', runtime: 'agy',
    }),
  });
  await mailbox.start();
  const run = executeReview(plan([pr(1)], page(), [], gatekeeper), { ...context, gatekeeper }, p);
  try {
    const placed = await Promise.race([split.promise, run.then(() => { throw new Error('finished without placing'); })]);
    expect(placed).toMatchObject({ command: 'hc.run', space: 's', tabId: 'tb1', folder: worktree });
    const [shell, ...args] = (placed as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).argv;
    expect(args.join(' ')).not.toContain('cd --');
    const result = spawnSync(shell, args, { env, cwd: (placed as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).folder, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(realpathSync(worktree));
    expect(await run).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }], refused: [] });
  } finally {
    await mailbox.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('executeReview checks Pi review startup after placement: releases marker and refuses only that PR on early exit, feeds breaker, and keeps marker on started or unknown (#3759, #3903)', async () => {
  const labels = { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' };
  const mkTerm = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
    address: 't9', name: null, state: 'live', turn: 0, status: null, pid: 100, reason: null,
    labels, foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/tmp/w' },
    ...overrides,
  });
  const withClock = (reads: readonly ((address: string) => HcTerminal)[]) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    return {
      get calls() { return calls; },
      get waits() { return waits; },
      piStartup: {
        now: () => clock,
        wait: async (ms: number) => { waits.push(ms); clock += ms; },
        readTerminal: (address: string) => {
          const fn = reads[Math.min(calls, reads.length - 1)]!;
          calls += 1;
          return fn(address);
        },
      },
    };
  };

  // Early exit (zsh -li, finished, and unowned -> zsh -li): releases marker, refuses PR, emits refused event, hides secret model and packet text.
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
    const result = await executeReview(high, { ...context, gatekeeper, observe: ({ kind }) => events.push(kind) }, p);
    expect(result.started).toEqual([]);
    expect(result.refused).toHaveLength(1);
    const { pr: refusedPr, reason: message } = result.refused[0]!;
    expect(refusedPr).toBe(1);
    expect(message).toContain('t9');
    expect(message).toContain(expectedField);
    expect(message).toContain('hc read t9');
    expect(message).toContain('close the pane');
    expect(message).toContain('release the claim or marker if there is one');
    expect(message).not.toContain('stays');
    expect(message).not.toContain(secretModel);
    expect(message).not.toContain('sk-review-secret');
    expect(message).not.toContain('RECEIPT-JSON');
    expect(p.comments).toHaveLength(2);
    expect(p.comments[1]).toContain('Claim: https://example.test/c1\nStatus: released');
    expect(events).toEqual(['refused']);
  }

  // PR A exits at startup while PR B follows: A releases its marker and is refused, B starts, a second plan plans A again, and 3 releases trip launch_circuit_broken.
  const prA = pr(1);
  const prB = pr(2);
  const byPr = new Map<number, BoardCommentV1[]>();
  const recordComment = (prNumber: number, body: string) => {
    const list = byPr.get(prNumber) ?? [];
    const url = `https://example.test/pr${prNumber}/c${list.length + 1}`;
    list.push(comment(body, url));
    byPr.set(prNumber, list);
    return url;
  };
  let placedIndex = 0;
  const multiEvents: string[] = [];
  const multiCheck = withClock([(address) => address === 't9'
    ? mkTerm({ address: 't9', labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' } })
    : mkTerm({ address, labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '2' }, status: { state: 'idle', app: 'pi' } }),
  ]);
  const makeMultiPorts = (piStartup: ReviewPorts['piStartup']) => ports({
    comment: recordComment,
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
    placePane: () => {
      const n = ++placedIndex;
      return { tab: `tb${n}`, terminal: `t${8 + n}` };
    },
    piStartup,
  });
  const firstRun = await executeReview(plan([prA, prB]), { ...context, observe: ({ kind }) => multiEvents.push(kind) }, makeMultiPorts(multiCheck.piStartup));
  expect(firstRun.started).toEqual([{ pr: 2, seat: 'gatekeeper', marker_url: 'https://example.test/pr2/c1' }]);
  expect(firstRun.refused).toHaveLength(1);
  expect(firstRun.refused[0]).toMatchObject({ pr: 1, reason: expect.stringContaining('The gatekeeper Pi seat exited right after launch in terminal t9.') });
  expect(multiEvents).toEqual(['refused', 'started']);
  expect(byPr.get(1)).toHaveLength(2);
  expect(byPr.get(1)?.[1]?.body).toContain('Claim: https://example.test/pr1/c1\nStatus: released');
  expect(byPr.get(2)).toHaveLength(1);

  const planFor = (prs: BoardPullRequestV1[]) => planReview({
    board: board(prs),
    comments: new Map(prs.map(entry => [entry.number, page(...(byPr.get(entry.number) ?? []))])),
    gatekeeper: GATEKEEPER,
    reviewer: DEFAULT_SEATS_CONFIG.reviewer,
  });
  expect(planFor([prA, prB])).toMatchObject([
    { pr: 1, action: 'start', seats: [{ seat: 'gatekeeper' }] },
    { pr: 2, action: 'skip', reason: 'started' },
  ]);

  for (let attempt = 2; attempt <= 3; attempt += 1) {
    const retryDecisions = planFor([prA]);
    expect(retryDecisions).toMatchObject([{ pr: 1, action: 'start' }]);
    const retryCheck = withClock([(address) => mkTerm({ address, labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' } })]);
    const retryRun = await executeReview(retryDecisions, context, makeMultiPorts(retryCheck.piStartup));
    expect(retryRun).toMatchObject({ started: [], refused: [{ pr: 1 }] });
  }
  expect(planFor([prA])[0]).toMatchObject({ pr: 1, action: 'skip', reason: 'launch_circuit_broken' });

  // status.app=pi succeeds with zero wait.
  const startedCheck = withClock([() => mkTerm({ status: { state: 'idle', app: 'pi' } })]);
  const startedPorts = ports({
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: startedCheck.piStartup,
  });
  expect(await executeReview(high, context, startedPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }] });
  expect([startedCheck.calls, startedCheck.waits]).toEqual([1, []]);

  // Unknown outcome keeps the marker and does not plan the PR again.
  const unknownCheck = withClock([() => { throw new HerdrCoreError('hc', 'unowned'); }]);
  const unknownPorts = ports({
    launch: async seat => ({ argv: [seat], tab: seat, runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: unknownCheck.piStartup,
  });
  expect(await executeReview(high, context, unknownPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }], refused: [] });
  expect(unknownPorts.comments).toHaveLength(1);
  const unknownComments = unknownPorts.comments.map((body, index) => comment(body, `https://example.test/c${index + 1}`));
  expect(plan([pr(1)], page(...unknownComments))[0]).toMatchObject({ pr: 1, action: 'skip', reason: 'started' });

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

test('Codex restricted-folder startup confirmation requires untrusted project override and confirms OSC 7501 startup/trust once (#4286)', async () => {
  const cwd = '/private/tmp/wt.with-dot';
  const untrustedOverride = `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`;
  const codexBase = ['codex', '-m', 'gpt-6.2-sol', '-s', 'danger-full-access', '--cd', cwd, '-c', untrustedOverride, '-c', 'developer_instructions="hi"'];
  const darwinLaunchArgv = seatLoginShell([
    '/bin/sh', '-c', 'export PATH="$PATH"; "$0" "$1" seats label gatekeeper --repository-id 1 --pr 1 && shift 2 && exec "$@"',
    '/usr/local/bin/bun', '/repo/src/cli/index.ts', '/usr/local/bin',
    '/usr/bin/sandbox-exec', '-f', '/tmp/policy.sb',
    'env', '-u', 'REPO_HARNESS_SEAT', 'REPO_HARNESS_SEAT_EDIT_SCOPE=none',
    ...codexBase,
  ]);
  const darwinWrapped = [...darwinLaunchArgv, '--', 'Review PR #1'];
  const ownerExceptionWrapped = [
    '/bin/sh', '-c', 'export PATH="$PATH"; "$0" "$1" seats label gatekeeper --repository-id 1 --pr 1 --owner-exception "$3" && shift 3 && exec "$@"',
    '/usr/local/bin/bun', '/repo/src/cli/index.ts', '/usr/local/bin', 'https://github.com/o/r/issues/1',
    'bwrap', '--ro-bind', '/', '/', '--', 'env', 'FOO=bar', ...codexBase, '--', 'Review PR #1',
  ];
  expect(hasCodexUntrustedProjectOverride(codexBase)).toBe(true);
  expect(hasCodexUntrustedProjectOverride(darwinWrapped)).toBe(true);
  expect(hasCodexUntrustedProjectOverride(ownerExceptionWrapped)).toBe(true);
  for (const unsafe of [
    ['codex', '-m', 'gpt-6.2-sol', '--cd', cwd],
    ['codex', '--cd', cwd, '-c', `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`],
    ['codex', '--cd', cwd, '-c', untrustedOverride, '--trust'],
    ['codex', '--cd', '/other', '-c', untrustedOverride],
    ['codex', '--cd', cwd, '-c', untrustedOverride, '-c', `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`],
    ['codex', '--', '--cd', cwd, '-c', untrustedOverride],
    ['claude', '--', 'codex', '--cd', cwd, '-c', untrustedOverride],
  ]) {
    expect(hasCodexUntrustedProjectOverride(unsafe)).toBe(false);
  }

  const expected = { repository: '1', seat: 'gatekeeper', pr: '1' };
  const matchingLabels = { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '1' };
  const trustRecord = { [CODEX_TRUST_DIALOG_RECORD_ID]: { state: 'blocked', app: 'codex', kind: 'permission' } };
  const mkTerm = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
    address: 't9', name: null, state: 'live', turn: 0, status: null, records: {}, pid: 100, reason: null,
    labels: matchingLabels, foreground: { pid: 101, name: 'codex', argv: ['codex'], cwd },
    ...overrides,
  });

  const runConfirm = async (
    argv: readonly string[],
    reads: readonly (() => HcTerminal)[],
  ) => {
    let clock = 0;
    let readCount = 0;
    const keysSent: Array<{ readonly address: string; readonly keys: readonly string[] }> = [];
    const result = await confirmCodexRestrictedFolderStartup({
      placement: { tab: 'tb1', terminal: 't9' },
      argv,
      expected,
    }, {
      now: () => clock,
      wait: async ms => { clock += ms; },
      readTerminal: () => {
        const fn = reads[Math.min(readCount, reads.length - 1)]!;
        readCount += 1;
        return fn();
      },
      sendKeys: (address, keys) => {
        keysSent.push({ address, keys });
        return { turn: 0 };
      },
    });
    return { result, readCount, keysSent, elapsed: clock };
  };

  // Without untrusted override: fail closed with zero hc calls.
  const skipped = await runConfirm(['codex', '--cd', cwd], [() => mkTerm({ records: trustRecord })]);
  expect(skipped).toEqual({ result: { status: 'skipped', terminal: null }, readCount: 0, keysSent: [], elapsed: 0 });

  // Normal path: unowned -> wrong label -> startup/trust -> one enter -> cleared -> confirmed.
  const confirmed = await runConfirm(darwinWrapped, [
    () => { throw new HerdrCoreError('hc', 'unowned'); },
    () => mkTerm({ labels: { [RH_LABEL.repository]: '1', [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '99' }, records: trustRecord }),
    () => mkTerm({ records: trustRecord }),
    () => mkTerm({ records: {} }),
  ]);
  expect(confirmed.result).toEqual({ status: 'confirmed', terminal: 't9' });
  expect(confirmed.keysSent).toEqual([{ address: 't9', keys: ['enter'] }]);

  // Refuses to press Enter while another blocked dialog is active, and stops immediately when Codex reports root status or exits.
  const otherBlocked = await runConfirm(darwinWrapped, [
    () => mkTerm({ records: { ...trustRecord, 'startup/hooks': { state: 'blocked', app: 'codex', kind: 'permission' } } }),
  ]);
  expect(otherBlocked.result).toEqual({ status: 'timeout', terminal: 't9' });
  expect(otherBlocked.keysSent).toEqual([]);
  expect(otherBlocked.elapsed).toBe(CODEX_SEAT_STARTUP_TIMEOUT_MS);

  const alreadyReady = await runConfirm(darwinWrapped, [() => mkTerm({ status: { state: 'working', app: 'codex' } })]);
  expect(alreadyReady.result).toEqual({ status: 'ready', terminal: 't9' });
  expect(alreadyReady.keysSent).toEqual([]);

  const exitedShell = await runConfirm(darwinWrapped, [
    () => mkTerm({ foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd } }),
  ]);
  expect(exitedShell.result).toEqual({ status: 'exited', terminal: 't9' });
  expect(exitedShell.keysSent).toEqual([]);

  // Never sends a second Enter if startup/trust stays active after the first Enter.
  const stuckAfterEnter = await runConfirm(darwinWrapped, [() => mkTerm({ records: trustRecord })]);
  expect(stuckAfterEnter.result).toEqual({ status: 'timeout', terminal: 't9' });
  expect(stuckAfterEnter.keysSent).toEqual([{ address: 't9', keys: ['enter'] }]);
  expect(stuckAfterEnter.elapsed).toBe(CODEX_TRUST_CONFIRM_SETTLE_TIMEOUT_MS);

  // executeReview integration: confirms startup/trust for a Codex review seat launched with the untrusted override.
  const reviewKeys: Array<{ readonly address: string; readonly keys: readonly string[] }> = [];
  let reviewReads = 0;
  let reviewClock = 0;
  const high = plan([pr(1, { tier: 'medium', dual_review: false, writer_models: ['claude-opus'], writer_family: 'anthropic' })]);
  const reviewPorts = ports({
    launch: async () => ({ argv: darwinLaunchArgv, tab: 'review', runtime: 'codex' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    codexStartup: {
      now: () => reviewClock,
      wait: async ms => { reviewClock += ms; },
      readTerminal: () => {
        reviewReads += 1;
        return reviewReads === 1 ? mkTerm({ records: trustRecord }) : mkTerm({ records: {} });
      },
      sendKeys: (address, keys) => { reviewKeys.push({ address, keys }); return { turn: 0 }; },
    },
  });
  expect(await executeReview(high, context, reviewPorts)).toMatchObject({ started: [{ pr: 1, seat: 'gatekeeper' }], refused: [] });
  expect(reviewKeys).toEqual([{ address: 't9', keys: ['enter'] }]);
});

const reviewBody = (round: number) => `repo-harness acceptance review\nRound: ${round}\nSubject: ${OLD}\nTier: high\nVerdict: FAIL\n`;

function threadSource(options: {
  id: string;
  isResolved?: boolean;
  body: string;
  url?: string;
  reviewBody?: string;
  authorAssociation?: string;
}) {
  return {
    id: options.id,
    resolved: options.isResolved ?? false,
    body: options.body,
    url: options.url ?? '',
    review_body: options.reviewBody ?? reviewBody(1),
    author_association: options.authorAssociation ?? 'OWNER',
  };
}

test('extractOpenReviewPublishThreads and delta reviewPacket split PRRT_ (local) and numeric root comment IDs (cloud), keep duplicate finding names separate, and preserve full-review packets (#3789)', () => {
  const rawThreads = [
    threadSource({ id: 'PRRT_kwDO_b', body: '**P2 r9-path-overlap**\n\nSecond site.', url: 'https://github.com/o/r/pull/1#discussion_r102', authorAssociation: 'MEMBER' }),
    threadSource({ id: 'PRRT_kwDO_a', body: '**P2 r9-path-overlap**\n\nFirst site.', url: 'https://github.com/o/r/pull/1#discussion_r101', authorAssociation: 'OWNER' }),
    threadSource({ id: 'PRRT_kwDO_c', body: 'Plain review comment without finding header.', url: '', reviewBody: reviewBody(2), authorAssociation: 'COLLABORATOR' }),
    threadSource({ id: 'PRRT_kwDO_resolved', isResolved: true, body: '**P1 already-fixed**\n\nDone.', url: 'https://github.com/o/r/pull/1#discussion_r103' }),
    threadSource({ id: 'PRRC_kwDO_comment_id', body: '**P1 wrong-prefix**\n\nComment ID.', url: 'https://github.com/o/r/pull/1#discussion_r104' }),
    threadSource({ id: '101', body: '**P1 cloud-id-on-local**\n\nNumeric ID.', url: 'https://github.com/o/r/pull/1#discussion_r101' }),
    threadSource({ id: 'PRRT_kwDO_bot', body: '**P1 bot-comment**\n\nCodex review.', url: 'https://github.com/o/r/pull/1#discussion_r105', reviewBody: 'Codex Review: findings below.', authorAssociation: 'COLLABORATOR' }),
    threadSource({ id: 'PRRT_kwDO_outsider', body: '**P1 outsider**\n\nNo write access.', url: 'https://github.com/o/r/pull/1#discussion_r106', authorAssociation: 'CONTRIBUTOR' }),
    threadSource({ id: 'PRRT_kwDO_same', body: '**P1 current-round**\n\nRound 3.', url: 'https://github.com/o/r/pull/1#discussion_r107', reviewBody: reviewBody(3) }),
    threadSource({ id: 'PRRT_kwDO_later', body: '**P1 later-round**\n\nRound 4.', url: 'https://github.com/o/r/pull/1#discussion_r108', reviewBody: reviewBody(4) }),
  ];

  const extracted = extractOpenReviewPublishThreads(rawThreads, 3);
  expect(extracted).toEqual([
    { id: 'PRRT_kwDO_a', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/1#discussion_r101' },
    { id: 'PRRT_kwDO_b', round: 1, finding: 'P2 r9-path-overlap', url: 'https://github.com/o/r/pull/1#discussion_r102' },
    { id: 'PRRT_kwDO_c', round: 2, finding: null, url: null },
  ]);
  expect(extractOpenReviewPublishThreads(rawThreads, 2.5)).toEqual([]);

  const deltaStart = { seat: 'gatekeeper', delta_from: OLD, reviewer_family: 'openai' } as const;
  const deltaDecision = { pr: 42, action: 'start', head_ref: 'feat/42', head_sha: SHA, tier: 'high', round: 3, seats: [deltaStart], writer_models: [], writer_family: 'anthropic' } as const;
  const observedPacket = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'observed', threads: extracted });
  const observedLines = observedPacket.split('\n');
  const doNotPublishIdx = observedLines.findIndex(line => line.startsWith('Do not publish. End your last reply with'));
  expect(observedLines.slice(doNotPublishIdx - 4, doNotPublishIdx)).toEqual([
    'Open review-publish threads eligible for confirmed_fixed (copy exact PRRT_... thread IDs below; never use PRRC_... comment IDs, finding names, or bot threads):',
    '- PRRT_kwDO_a | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/1#discussion_r101',
    '- PRRT_kwDO_b | P2 r9-path-overlap (round 1) | https://github.com/o/r/pull/1#discussion_r102',
    '- PRRT_kwDO_c | (no finding header) (round 2)',
  ]);
  for (const excluded of ['PRRT_kwDO_resolved', 'PRRC_kwDO_comment_id', 'PRRT_kwDO_bot', 'PRRT_kwDO_outsider', 'PRRT_kwDO_same', 'PRRT_kwDO_later']) {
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

  // Cloud profile accepts numeric root comment IDs only and emits numeric root comment ID guidance.
  const cloudExtracted = extractOpenReviewPublishThreads(rawThreads, 3, 'cloud');
  expect(cloudExtracted).toEqual([
    { id: '101', round: 1, finding: 'P1 cloud-id-on-local', url: 'https://github.com/o/r/pull/1#discussion_r101' },
  ]);
  const cloudPacket = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'observed', threads: cloudExtracted }, 'cloud');
  expect(cloudPacket).toContain('Open review-publish threads eligible for confirmed_fixed (copy the numeric root comment IDs below):');
  expect(cloudPacket).toContain('- 101 | P1 cloud-id-on-local (round 1) | https://github.com/o/r/pull/1#discussion_r101');
  expect(cloudPacket).toContain('<root comment IDs of earlier-round threads whose fixes you confirmed at this head, or use []>');
  const cloudUnavailable = reviewPacket(deltaDecision, deltaStart, 'codex', { status: 'unavailable', reason: 'gh api failed' }, 'cloud');
  expect(cloudUnavailable).toContain(
    'Open review-publish threads eligible for confirmed_fixed: unavailable (gh api failed); inspect open review-publish threads on PR #42 before setting confirmed_fixed.',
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

test('readOpenReviewThreads uses paginated GraphQL on local and CCR proxy join on cloud with no cross-path fallback (#3880)', () => {
  const gqlThread = (options: { id: string; isResolved?: boolean; body: string; url?: string; reviewBody?: string; authorAssociation?: string }) => ({
    id: options.id,
    isResolved: options.isResolved ?? false,
    comments: {
      nodes: [{
        url: options.url ?? '',
        body: options.body,
        pullRequestReview: { body: options.reviewBody ?? reviewBody(1), authorAssociation: options.authorAssociation ?? 'OWNER' },
      }],
    },
  });
  const pagePayload = (nodes: readonly unknown[], hasNextPage: boolean, endCursor: string | null) =>
    JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes } } } } });

  // Local profile (default): paginated GraphQL returning PRRT_ thread IDs.
  const localCalls: (readonly string[])[] = [];
  const localPaged = readOpenReviewThreads({ repo_root: '/tmp' }, 99, 2, args => {
    localCalls.push(args);
    if (localCalls.length === 1) {
      return pagePayload([
        gqlThread({ id: 'PRRT_kwDO_p1', body: '**P1 first-page**\n\nDetails.', url: 'https://github.com/o/r/pull/99#discussion_r1' }),
        gqlThread({ id: 'PRRT_kwDO_bot', body: 'Bot note', reviewBody: '', authorAssociation: 'NONE' }),
      ], true, 'cursor-1');
    }
    return pagePayload([
      gqlThread({ id: 'PRRT_kwDO_p2', body: '**P2 second-page**', url: 'https://github.com/o/r/pull/99#discussion_r2' }),
    ], false, null);
  });
  expect(localCalls).toHaveLength(2);
  expect(localCalls[0]).toContain('graphql');
  expect(localCalls[0]).toContain('owner={owner}');
  expect(localCalls[0]).toContain('name={repo}');
  expect(localCalls[0]).toContain('pr=99');
  expect(localCalls[0]!.some(arg => arg.startsWith('cursor='))).toBe(false);
  expect(localCalls[1]).toContain('cursor=cursor-1');
  expect(localCalls.some(args => args.some(arg => arg.includes('/ccr/')))).toBe(false);
  expect(localPaged).toEqual({
    status: 'observed',
    threads: [
      { id: 'PRRT_kwDO_p1', round: 1, finding: 'P1 first-page', url: 'https://github.com/o/r/pull/99#discussion_r1' },
      { id: 'PRRT_kwDO_p2', round: 1, finding: 'P2 second-page', url: 'https://github.com/o/r/pull/99#discussion_r2' },
    ],
  });

  // Fail-closed local cases: none may collapse into observed: [] or fall back to CCR.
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
    expect(readOpenReviewThreads({ repo_root: '/tmp' }, 99, 2, responder).status, labelText).toBe('unavailable');
  }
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

  // Cloud profile: REST comments + ccr/review_threads + REST reviews join, returning numeric root comment IDs.
  const cloudHome = mkdtempSync(join(tmpdir(), 'board-review-cloud-home-'));
  try {
    const cloudEnv = { ...process.env, HOME: cloudHome };
    recordPluginSelection(cloudEnv, ['architecture', 'product'], ['architecture', 'product'], 'cloud');
    const calls: (readonly string[])[] = [];
    const root = 'repos/{owner}/{repo}/pulls/99';
    const comments = [[{ id: 1, pull_request_review_id: 10, body: '**P1 first-page**\n\nDetails.', html_url: 'https://github.com/o/r/pull/99#discussion_r1' }],
      [{ id: 2, pull_request_review_id: 10, body: '**P2 second-page**', html_url: 'https://github.com/o/r/pull/99#discussion_r2' }]];
    const reviews = [[{ id: 10, body: reviewBody(1), author_association: 'OWNER' }]];
    const proxy = [{ comment_ids: [1], resolved: false }, { comment_ids: [2], resolved: false }];
    const payload = (path: string | undefined) => {
      if (path === root + '/comments?per_page=100') return comments;
      if (path === root + '/reviews?per_page=100') return reviews;
      if (path === root + '/ccr/review_threads') return proxy;
      throw new Error('unexpected request ' + path);
    };
    const paged = readOpenReviewThreads({ repo_root: '/tmp', env: cloudEnv }, 99, 2, args => {
      calls.push(args);
      return JSON.stringify(payload(args[1]));
    });
    expect(calls.map(args => args.slice(0, 4))).toEqual([
      ['api', root + '/comments?per_page=100', '--paginate', '--slurp'],
      ['api', root + '/ccr/review_threads', '--hostname', 'github.com'],
      ['api', root + '/reviews?per_page=100', '--paginate', '--slurp'],
    ]);
    expect(calls.some(args => args[1] === 'graphql')).toBe(false);
    expect(paged).toEqual({ status: 'observed', threads: [
      { id: '1', round: 1, finding: 'P1 first-page', url: comments[0]![0]!.html_url },
      { id: '2', round: 1, finding: 'P2 second-page', url: comments[1]![0]!.html_url },
    ] });
    for (const response of [[], [{ comment_ids: [1], resolved: false }], [{ comment_ids: [1, 2] }], {}]) {
      expect(readOpenReviewThreads({ repo_root: '/tmp', env: cloudEnv }, 99, 2, args =>
        JSON.stringify(args[1]?.endsWith('/ccr/review_threads') ? response : payload(args[1]))).status).toBe('unavailable');
    }
    expect(readOpenReviewThreads({ repo_root: '/tmp', env: cloudEnv }, 99, 2, () => '{invalid-json').status).toBe('unavailable');
    expect(readOpenReviewThreads({ repo_root: '/tmp', env: cloudEnv }, 99, 2, args => {
      if (args[1]?.endsWith('/ccr/review_threads')) throw new Error('gh api failed: HTTP 404');
      return JSON.stringify(payload(args[1]));
    }).status).toBe('unavailable');
  } finally {
    rmSync(cloudHome, { recursive: true, force: true });
  }
});

test('draft PRs wait for ready and preserve merge holds', () => {
  const decisions = plan([
    pr(1, { is_draft: true, tier: 'high', writer_family: 'anthropic' }),
    pr(2, { is_draft: true, tier: 'medium', writer_family: 'anthropic' }),
    pr(6, { is_draft: true, base_ref: 'feat/producer' }),
    pr(7, { is_draft: true, merge_hold: { status: 'held', holds: [{ comment_url: 'https://example.test/h', issues: null }] } }),
    pr(8, { is_draft: true, tier: 'low' }),
  ]);
  expect(label(decisions)).toEqual(['1:draft', '2:draft', '6:draft', '7:merge_hold', '8:draft']);

  const heldItemBoard = {
    ...board([pr(9, { is_draft: true, closes: [90] })]),
    items: [{ number: 90, merge_hold: { status: 'held', holds: [{ comment_url: 'https://example.test/ih', issues: null }] } }],
  } as unknown as BoardV1;
  expect(planReview({ board: heldItemBoard, comments: new Map([[9, page()]]), gatekeeper: GATEKEEPER, reviewer: DEFAULT_SEATS_CONFIG.reviewer })[0]).toMatchObject({ action: 'skip', reason: 'merge_hold' });

  const redRequired = { status: 'failure', completed_at: '2026-12-03T00:00:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] } as const;
  const greenRequired = { status: 'success', completed_at: '2026-12-03T00:05:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] } as const;

  expect(plan([
    pr(11, { is_draft: false, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', required_check: greenRequired }),
  ])[0]).toMatchObject({ pr: 11, action: 'start', round: 1 });

  const priorRecord = page(record(OLD, 'codex (gpt-6.2-sol)', 'FAIL', 'gatekeeper'));
  const priorClaim = page(comment(`repo-harness acceptance claim\nSeat: gatekeeper\nRound: 1\nSubject: ${OLD}\nTier: medium`, 'https://example.test/claim-r1'));
  for (const commentsPage of [priorRecord, priorClaim]) {
    for (const required of [redRequired, greenRequired]) {
      expect(plan([
        pr(11, { is_draft: true, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', required_check: required }),
      ], commentsPage)[0]).toMatchObject({ pr: 11, action: 'skip', reason: 'draft' });
    }
  }

  // Round 2 on ready PR skips as ci_not_green until Required / CI succeeds, then starts Round 2.
  expect(plan([
    pr(11, { is_draft: false, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', required_check: redRequired }),
  ], priorRecord)[0]).toMatchObject({ pr: 11, action: 'skip', reason: 'ci_not_green' });
  expect(plan([
    pr(11, { is_draft: false, base_ref: 'main', tier: 'medium', writer_family: 'anthropic', required_check: greenRequired }),
  ], priorRecord)[0]).toMatchObject({ pr: 11, action: 'start', round: 2 });
});

test('executeReview writes offline review-input packet into real linked worktrees without mutating shared exclude unnecessarily (#3861)', async () => {
  const env = withoutRepositorySelectingGitEnv();
  const gitIn = (cwd: string, ...args: readonly string[]) => {
    const res = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  };
  const makePrimaryAndLinked = (ignored: boolean) => {
    const base = mkdtempSync(join(tmpdir(), 'rh-wt-review-input-'));
    const primary = join(base, 'primary');
    const worktree = join(base, 'linked-wt');
    mkdirSync(primary, { recursive: true });
    gitIn(primary, 'init', '-b', 'main');
    if (ignored) writeFileSync(join(primary, '.gitignore'), '.repo-harness/\n', 'utf8');
    writeFileSync(join(primary, 'src.ts'), 'export const x = 1;\n', 'utf8');
    gitIn(primary, 'add', '.');
    gitIn(primary, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'init');
    gitIn(primary, 'worktree', 'add', '-b', 'feat/1', worktree, 'HEAD');
    // Confirm linked worktree `.git` is a pointer file, not a directory (would fail direct `.git/info/exclude` writes with ENOTDIR).
    expect(lstatSync(join(worktree, '.git')).isFile()).toBe(true);
    return { base, primary, worktree };
  };

  // Case A: `.repo-harness/` is already in `.gitignore` -> shared `info/exclude` stays byte-identical and both checkouts remain clean.
  const ignoredCase = makePrimaryAndLinked(true);
  try {
    const excludeFile = gitIn(ignoredCase.primary, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').trim();
    const excludeBefore = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : null;
    const p = ports({
      worktree: () => ({ path: ignoredCase.worktree }),
      writeReviewInputFile: undefined,
      pullRequests: new Map([[1, pr(1, { closes: [10], required_check: { status: 'success', completed_at: '2026-12-03T12:00:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] } })]]),
      readIssueBody: () => ({ status: 'unavailable', issue: 10, reason: 'gh issue read timeout' }),
      readPullRequestBody: () => ({ status: 'observed', text: 'Closes #10\ndemo_secret_token=secret-value-123' }),
    });
    const res = await executeReview(plan([pr(1, { closes: [10] })]), context, p);
    expect(res.started).toHaveLength(1);
    expect(p.comments[0]).toContain('\nRound: 1\n');
    expect(existsSync(join(ignoredCase.worktree, '.codegraph'))).toBe(false);
    const writtenPath = join(ignoredCase.worktree, reviewInputRelativePath(1, 1));
    expect(existsSync(writtenPath)).toBe(true);
    const content = readFileSync(writtenPath, 'utf8');
    expect(content).toContain('unavailable: gh issue read timeout');
    expect(content).toContain('demo_secret_token=[REDACTED]');
    expect(content).not.toContain('secret-value-123');
    expect(content).not.toMatch(/codegraph:/iu);
    expect(content).toContain('Required / CI: success');
    // Re-running refreshes a valid harness-owned packet cleanly, while local user edits refuse overwrite.
    expect(() => ensureWorktreeReviewInputFile(ignoredCase.worktree, 1, 1, `${content}`)).not.toThrow();
    writeFileSync(writtenPath, `${content}\nlocal-edit\n`, 'utf8');
    expect(() => ensureWorktreeReviewInputFile(ignoredCase.worktree, 1, 1, content)).toThrow('non-harness or locally modified');
    const excludeAfter = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : null;
    expect(excludeAfter).toBe(excludeBefore);
    expect(gitIn(ignoredCase.worktree, 'status', '--porcelain')).toBe('');
    expect(gitIn(ignoredCase.primary, 'status', '--porcelain')).toBe('');

    const packet = (p.tabs[0]!.argv as string[]).at(-1)!;
    expect(packet).toContain('Read .repo-harness/review-input/1-1.md first (online fallback: gh pr view 1 --comments)');
    expect(packet).not.toMatch(/codegraph:/iu);
    gitIn(ignoredCase.primary, 'worktree', 'remove', '--force', ignoredCase.worktree);
    expect(existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : null).toBe(excludeBefore);
  } finally {
    rmSync(ignoredCase.base, { recursive: true, force: true });
  }

  // Case B: unignored repo using linked worktree -> resolves shared git info/exclude idempotently without ENOTDIR and refuses tracked/user/negated destinations.
  const unignoredCase = makePrimaryAndLinked(false);
  try {
    const excludeFile = gitIn(unignoredCase.primary, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').trim();
    const target77 = reviewInputRelativePath(77, 2);
    const first = ensureReviewInputExclude(unignoredCase.worktree, target77);
    expect(first.excludeModified).toBe(true);
    const second = ensureReviewInputExclude(unignoredCase.worktree, target77);
    expect(second.excludeModified).toBe(false);
    const outFile = ensureWorktreeReviewInputFile(unignoredCase.worktree, 77, 2, '# offline packet\n');
    expect(existsSync(outFile)).toBe(true);
    // Untracked user file without ownership header is never overwritten.
    expect(() => ensureWorktreeReviewInputFile(unignoredCase.worktree, 77, 2, '# replacement\n')).toThrow('non-harness or locally modified');
    expect(readFileSync(outFile, 'utf8')).toBe('# offline packet\n');
    expect(readFileSync(excludeFile, 'utf8').match(/^\.repo-harness\/review-input\/$/gmu)).toHaveLength(1);
    expect(gitIn(unignoredCase.worktree, 'status', '--porcelain')).toBe('');
    expect(gitIn(unignoredCase.primary, 'status', '--porcelain')).toBe('');

    // Tracked packet path refuses overwrite and executeReview records per-PR refusal while continuing healthy PRs.
    const trackedPath = join(unignoredCase.worktree, reviewInputRelativePath(1, 1));
    mkdirSync(join(unignoredCase.worktree, '.repo-harness', 'review-input'), { recursive: true });
    writeFileSync(trackedPath, 'tracked-user-doc\n', 'utf8');
    gitIn(unignoredCase.worktree, 'add', '-f', reviewInputRelativePath(1, 1));
    expect(() => ensureWorktreeReviewInputFile(unignoredCase.worktree, 1, 1, 'overwrite')).toThrow('tracked review-input path');
    const batchPorts = ports({
      worktree: () => ({ path: unignoredCase.worktree }),
      writeReviewInputFile: undefined,
      pullRequests: new Map([[1, pr(1)], [2, pr(2)]]),
    });
    const batchRes = await executeReview(plan([pr(1), pr(2)]), context, batchPorts);
    expect(batchRes.refused).toHaveLength(1);
    expect(batchRes.refused[0]!.pr).toBe(1);
    expect(batchRes.started.map(entry => entry.pr)).toEqual([2]);
  } finally {
    rmSync(unignoredCase.base, { recursive: true, force: true });
  }

  // Case C: `.gitignore` covering `check.md` only or negating `!<pr>-<round>.md` does not skip exclude addition and keeps `git status --porcelain` clean (#3861 F8).
  const checkOnlyCase = makePrimaryAndLinked(false);
  try {
    writeFileSync(join(checkOnlyCase.worktree, '.gitignore'), '.repo-harness/review-input/check.md\n', 'utf8');
    gitIn(checkOnlyCase.worktree, 'add', '.gitignore');
    gitIn(checkOnlyCase.worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'check-only ignore');
    const resCheckOnly = ensureReviewInputExclude(checkOnlyCase.worktree, reviewInputRelativePath(80, 1));
    expect(resCheckOnly.excludeModified).toBe(true);
    ensureWorktreeReviewInputFile(checkOnlyCase.worktree, 80, 1, '# check-only\n');
    expect(gitIn(checkOnlyCase.worktree, 'status', '--porcelain')).toBe('');
  } finally {
    rmSync(checkOnlyCase.base, { recursive: true, force: true });
  }
  const negBeforeExcludeCase = makePrimaryAndLinked(false);
  try {
    writeFileSync(join(negBeforeExcludeCase.worktree, '.gitignore'), '.repo-harness/review-input/*\n!.repo-harness/review-input/82-1.md\n', 'utf8');
    gitIn(negBeforeExcludeCase.worktree, 'add', '.gitignore');
    gitIn(negBeforeExcludeCase.worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'negated packet');
    const resNeg = ensureReviewInputExclude(negBeforeExcludeCase.worktree, reviewInputRelativePath(82, 1));
    expect(resNeg.excludeModified).toBe(true);
    ensureWorktreeReviewInputFile(negBeforeExcludeCase.worktree, 82, 1, '# negated-in-gitignore\n');
    expect(gitIn(negBeforeExcludeCase.worktree, 'status', '--porcelain')).toBe('');
  } finally {
    rmSync(negBeforeExcludeCase.base, { recursive: true, force: true });
  }

  // Case D (PRRT_kwDORrcbFc6_bZtS / F2 & PRRT_kwDORrcbFc6_d2mV / F4): preserve raw non-UTF-8 bytes in `.git/info/exclude`,
  // stage initial file exclusively (`0o600`, `nlink === 1`), preserve hard-linked backups on refresh, and leave zero `.tmp` leftovers.
  const f2Case = makePrimaryAndLinked(false);
  try {
    const excludeFile = gitIn(f2Case.primary, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').trim();
    const initialRaw = Buffer.concat([Buffer.from('# r\xe9sum\xe9\n', 'latin1')]);
    writeFileSync(excludeFile, initialRaw);
    const excludeRes = ensureReviewInputExclude(f2Case.worktree, reviewInputRelativePath(83, 1));
    expect(excludeRes.excludeModified).toBe(true);
    const afterBuf = readFileSync(excludeFile);
    expect(afterBuf.subarray(0, initialRaw.length).equals(initialRaw)).toBe(true);
    expect(afterBuf.subarray(initialRaw.length).toString('utf8')).toBe('.repo-harness/review-input/\n');

    const packet1 = renderReviewInputDocument({
      pr: 83,
      round: 1,
      head_sha: SHA,
      closed_issues: [],
      issue_reads: [],
      pr_body: { status: 'observed', text: 'first packet body' },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    const packetPath = ensureWorktreeReviewInputFile(f2Case.worktree, 83, 1, packet1);
    const reviewInputDir = dirname(packetPath);
    const initialStat = lstatSync(packetPath);
    expect(initialStat.mode & 0o777).toBe(0o600);
    expect(initialStat.nlink).toBe(1);
    expect(readdirSync(reviewInputDir)).toEqual(['83-1.md']);

    const hardLinkBackup = join(f2Case.base, 'backup-83-1.md');
    linkSync(packetPath, hardLinkBackup);
    const backupInoBefore = lstatSync(hardLinkBackup).ino;
    const packet2 = renderReviewInputDocument({
      pr: 83,
      round: 1,
      head_sha: SHA,
      closed_issues: [],
      issue_reads: [],
      pr_body: { status: 'observed', text: 'refreshed packet body' },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    ensureWorktreeReviewInputFile(f2Case.worktree, 83, 1, packet2);
    expect(readFileSync(hardLinkBackup, 'utf8')).toBe(packet1);
    expect(readFileSync(packetPath, 'utf8')).toBe(packet2);
    expect(lstatSync(hardLinkBackup).ino).toBe(backupInoBefore);
    expect(lstatSync(packetPath).ino).not.toBe(backupInoBefore);
    expect(readdirSync(reviewInputDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    const nonHarnessFile = join(reviewInputDir, '85-1.md');
    writeFileSync(nonHarnessFile, 'user-owned file\n', 'utf8');
    expect(() => ensureWorktreeReviewInputFile(f2Case.worktree, 85, 1, 'overwrite')).toThrow('non-harness or locally modified');
    expect(readFileSync(nonHarnessFile, 'utf8')).toBe('user-owned file\n');
    expect(readdirSync(reviewInputDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    const symlinkTarget = join(f2Case.base, 'outside-target.md');
    writeFileSync(symlinkTarget, 'outside-target\n', 'utf8');
    const symlinkInput = join(reviewInputDir, '84-1.md');
    symlinkSync(symlinkTarget, symlinkInput);
    expect(() => ensureWorktreeReviewInputFile(f2Case.worktree, 84, 1, 'overwrite')).toThrow('must not be a symlink');
    expect(readFileSync(symlinkTarget, 'utf8')).toBe('outside-target\n');
    expect(readdirSync(reviewInputDir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally {
    rmSync(f2Case.base, { recursive: true, force: true });
  }

  // Case E (PRRT_kwDORrcbFc6_d2mK / F1): non-main base_ref and base_sha propagate through planReview, executeReview, reviewInput, and reviewPacket.
  const baseBranchCase = makePrimaryAndLinked(true);
  try {
    const BASE_SHA = 'f'.repeat(40);
    const nonMainPr = pr(88, {
      base_ref: 'release/v1.x',
      base_sha: BASE_SHA,
      closes: [880],
      required_check: { status: 'success', completed_at: '2026-12-03T12:00:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] },
    });
    const plannedNonMain = plan([nonMainPr]);
    expect(plannedNonMain[0]).toMatchObject({ action: 'start', pr: 88, base_ref: 'release/v1.x', base_sha: BASE_SHA });
    const basePorts = ports({
      worktree: () => ({ path: baseBranchCase.worktree }),
      writeReviewInputFile: undefined,
      pullRequests: new Map([[88, nonMainPr]]),
      readIssueBody: () => ({ status: 'observed', issue: 880, title: 'Release fix', body: '## Goal\nTarget release/v1.x.' }),
      readPullRequestBody: () => ({ status: 'observed', text: 'Closes #880' }),
    });
    const baseRes = await executeReview(plannedNonMain, context, basePorts);
    expect(baseRes.started).toHaveLength(1);
    const written88 = readFileSync(join(baseBranchCase.worktree, reviewInputRelativePath(88, 1)), 'utf8');
    expect(written88).toContain(`Subject SHA: ${SHA}`);
    expect(written88).toContain('Base ref: release/v1.x');
    expect(written88).toContain(`Base SHA: ${BASE_SHA}`);
    expect(written88).toContain(`Full PR diff base: release/v1.x (${BASE_SHA}) — use \`git diff ${BASE_SHA}...${SHA}\` for the full PR diff.`);
    const launched88 = (basePorts.tabs[0]!.argv as string[]).at(-1)!;
    expect(launched88).toContain(`PR base for the full diff: release/v1.x (${BASE_SHA}). Compare ${BASE_SHA}...${SHA} instead of assuming main.`);
    expect(launched88).toContain('Grade only the lines that the PR changes; a defect that release/v1.x already has is a P3.');
  } finally {
    rmSync(baseBranchCase.base, { recursive: true, force: true });
  }
});

test('review-input writer refuses symlinks escaping worktree and production worktree start + runReview create no .codegraph directory or codegraph packet lines (#3861, #4056)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'rh-review-prep-'));
  try {
    const wt = join(base, 'wt');
    const outside = join(base, 'outside');
    mkdirSync(wt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(wt, '.repo-harness'));
    expect(() => ensureWorktreeReviewInputFile(wt, 1, 1, 'x')).toThrow('unsafe review-input path');

    // Production `rh worktrees start` + `rh board review` preparation path (`runReview`) on a real Git primary
    // containing `.codegraph/` and `.codegraph-wsl/` creates zero `.codegraph/` directory in the task/review
    // checkout and emits zero `codegraph:` lines in the review-input document or launched review packet (#4056).
    const gitEnv = withoutRepositorySelectingGitEnv();
    const gitIn = (cwd: string, ...args: readonly string[]) => {
      const res = spawnSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' });
      expect(res.status, res.stderr).toBe(0);
      return res.stdout.trim();
    };
    const primary = join(base, 'primary');
    const origin = join(base, 'origin.git');
    const reviewWt = join(base, 'review-wt');
    const fakeHome = join(base, 'home');
    mkdirSync(primary, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    gitIn(primary, 'init', '-b', 'main');
    writeFileSync(join(primary, '.gitignore'), '.ai/\n.repo-harness/\n.codegraph/\n.codegraph-wsl/\n', 'utf8');
    writeFileSync(join(primary, 'index.ts'), 'export const value = 1;\n', 'utf8');
    gitIn(primary, 'add', '.');
    gitIn(primary, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'init');
    gitIn(base, 'init', '--bare', '-b', 'main', origin);
    gitIn(primary, 'remote', 'add', 'origin', origin);
    gitIn(primary, 'push', '-u', 'origin', 'main');

    const primaryDbBytes = Buffer.from('SQLite format 3\0primary-review-codegraph\n');
    mkdirSync(join(primary, '.codegraph'), { recursive: true });
    writeFileSync(join(primary, '.codegraph/codegraph.db'), primaryDbBytes);
    mkdirSync(join(primary, '.codegraph-wsl'), { recursive: true });
    writeFileSync(join(primary, '.codegraph-wsl/marker.txt'), 'wsl-primary\n');

    const runEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, REPO_HARNESS_HOME: fakeHome };
    recordPluginSelection(runEnv);
    if (process.platform !== 'win32') {
      const repoRoot = join(import.meta.dir, '..');
      const ghStub = join(base, 'gh');
      writeFileSync(
        ghStub,
        `#!/bin/sh\nprintf '%s\\n' ${shellQuote(JSON.stringify({ number: 10, title: 'Review prep', state: 'OPEN', url: 'https://github.com/example/repo/issues/10' }))}\n`,
        { mode: 0o755 },
      );
      const started = spawnSync(
        process.execPath,
        [
          '--preload', join(repoRoot, 'tests/helpers/protected-helper-host.ts'),
          join(repoRoot, 'src/cli/index.ts'), 'worktrees', 'start', '--issue', '10', '--branch', 'feat/1', '--path', reviewWt, '--json',
        ],
        { cwd: primary, env: { ...runEnv, PROTECTED_HELPER_TEST_GH: ghStub, PROTECTED_HELPER_TEST_HOME: fakeHome }, encoding: 'utf8' },
      );
      expect(started.status, `${started.stderr}\n${started.stdout}`).toBe(0);
    } else {
      gitIn(primary, 'worktree', 'add', '-b', 'feat/1', reviewWt, 'HEAD');
    }
    const headSha = gitIn(reviewWt, 'rev-parse', 'HEAD');

    const placed: HerdrSeatPlacement[] = [];
    const mediumPr = pr(1, {
      head_ref: 'feat/1',
      head_sha: headSha,
      base_ref: 'main',
      base_sha: headSha,
      tier: 'medium',
      dual_review: false,
      writer_family: 'anthropic',
      closes: [10],
      required_check: { status: 'success', completed_at: '2026-12-06T00:00:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] },
    });
    const result = await withReviewLock('4056', async (lock) => runReview({
      repo_root: primary,
      parent: 1,
      dry_run: false,
      env: runEnv,
      locked_board: { board: board([mediumPr]), lock },
      host: {
        hcVersion: () => ({ status: 'observed', version: '0.1.23' }),
        seatTerminals: () => ({ status: 'observed', terminals: [] }),
        closeoutTerminals: () => ({ status: 'observed', terminals: [] }),
        seatRead: () => ({ status: 'unavailable', reason: 'unused' }),
        childProcessCounts: () => ({ status: 'observed', counts: new Map() }),
        closeTerminal: () => ({ status: 'closed' }),
      },
      gh_runner: args => {
        if (args.some(arg => arg.startsWith('repos/{owner}/{repo}/issues/1/comments?'))) return { status: 0, stdout: '[]' };
        if (args.includes('repos/{owner}/{repo}/pulls/1')) return { status: 0, stdout: JSON.stringify({ body: 'Closes #10' }) };
        if (args.includes('repos/{owner}/{repo}/issues/10')) return { status: 0, stdout: JSON.stringify({ title: 'Issue 10', body: '## Goal\nVerify clean review prep.' }) };
        if (args[0] === 'pr' && args[1] === 'comment' && args[2] === '1') return { status: 0, stdout: 'https://example.test/m1\n' };
        throw new Error(`unexpected gh args: ${args.join(' ')}`);
      },
      launch: async (_seat, _labels, _cwd, route) => {
        if (route.id === null) throw new Error('expected an available review route');
        return { argv: [route.seat.runtime], tab: 'review', runtime: route.seat.runtime };
      },
      ports: {
        probeSeatPool: () => [
          { ...emptySeatPoolProbe('codex', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.3-astra', disabled: false }] },
          { ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
        ],
        resolveSpace: () => ({ id: 's1', tabs: [] }),
        placePane: placement => { placed.push(placement); },
      },
    }), runEnv);

    expect(result).not.toBeNull();
    expect(result!.refused).toEqual([]);
    expect(result!.started).toHaveLength(1);
    expect(existsSync(join(reviewWt, '.codegraph'))).toBe(false);
    expect(existsSync(join(reviewWt, '.codegraph-wsl'))).toBe(false);
    expect(readFileSync(join(primary, '.codegraph/codegraph.db')).equals(primaryDbBytes)).toBe(true);
    const reviewInput = readFileSync(join(reviewWt, reviewInputRelativePath(1, 1)), 'utf8');
    expect(reviewInput).not.toMatch(/codegraph:/iu);
    expect(placed).toHaveLength(1);
    const launchedArgv = placed[0]!.command === 'tab.new' ? placed[0]!.args.argv as readonly string[] : placed[0]!.argv;
    const launchedPacket = launchedArgv.at(-1)!;
    expect(launchedPacket).toContain('Read .repo-harness/review-input/1-1.md first');
    expect(launchedPacket).not.toMatch(/codegraph:/iu);
    expect(gitIn(reviewWt, 'status', '--porcelain')).toBe('');
    expect(gitIn(primary, 'status', '--porcelain')).toBe('');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('a watched review start keeps the Supervisor loop answering, its scoped environment and its lock (#4354)', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-loop-')));
  const bin = join(root, 'bin');
  const repo = join(root, 'repo');
  const blocked = join(root, 'blocked');
  const leaked = join(root, 'leaked');
  const env: NodeJS.ProcessEnv = { HOME: root, REPO_HARNESS_HOME: join(root, 'rh'), PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root };
  for (const directory of [bin, repo]) mkdirSync(directory);
  // Each provider asks the process that runs the review for an answer first: a synchronous wait there cannot give one.
  const provider = (name: string, body: string) => writeFileSync(join(bin, name), `#!${process.execPath}
const args = process.argv.slice(2);
const print = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
if (process.env.GH_REPO !== undefined) require('node:fs').appendFileSync(${JSON.stringify(leaked)}, ${JSON.stringify(name)} + '\\n');
try {
  await fetch('http://loop/', { unix: ${JSON.stringify(join(root, 'loop'))}, method: 'POST', body: JSON.stringify([${JSON.stringify(name)}, ...args]), signal: AbortSignal.timeout(3000) });
} catch {
  require('node:fs').appendFileSync(${JSON.stringify(blocked)}, [${JSON.stringify(name)}, ...args.slice(0, 4)].join(' ') + '\\n');
}
${body}
`, { mode: 0o755 });
  provider('gh', `const path = args.find(arg => arg.startsWith('repos/')) ?? '';
if (path.includes('/comments?')) print([]);
else if (path.endsWith('/pulls/1')) print({ body: 'Closes #10' });
else if (path.endsWith('/issues/10')) print({ title: 'Issue 10', body: 'Scope' });
else if (args[0] === 'pr' && args[1] === 'comment' && (await Bun.stdin.text()).startsWith('repo-harness review start')) print('https://example.test/m1');
else process.exit(2);`);
  provider('hc', `if (args[0] === 'ls') print({ terminals: [] });
else { console.error(JSON.stringify({ error: { kind: 'not_found', message: 'fixture' } })); process.exit(1); }`);
  provider('herdr-app', `print(args[0] === 'ls' ? { spaces: [{ id: 's1', name: 'fixture', folder: ${JSON.stringify(repo)}, machine: null, active: true, tabs: [] }] }
  : { space: 's1', tab: 'tb1', terminal: 't9' });`);
  provider('codex', `if (args.includes('--help')) print('Usage: codex app-server');
else if (args[0] === '--version') print('codex-cli 1.0.0');
else if (args[0] === 'app-server') for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  print(method === 'account/rateLimits/read' ? { id, error: { code: -1, message: 'fixture' } }
    : { id, result: method === 'model/list' ? { data: [{ model: 'gpt-6.3-astra' }], nextCursor: null } : {} });
}`);
  try {
    const git = (...args: string[]) => {
      const run = spawnSync('git', ['-C', repo, ...args], { env: { ...withoutRepositorySelectingGitEnv(), ...env }, encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    git('init', '-b', 'feat/1');
    writeFileSync(join(repo, '.gitignore'), '.repo-harness/\n');
    git('add', '.');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'init');
    const head = git('rev-parse', 'HEAD');
    registerRepoHarnessRepo(repo, 'manual', { env, requireAdopted: false });
    setRepoHarnessPanePrefix(repo, 'fx', { env });
    const ready = board([pr(1, { head_ref: 'feat/1', head_sha: head, base_sha: head, tier: 'medium', dual_review: false, writer_family: 'anthropic', closes: [10] })]);
    const source = (path: string) => JSON.stringify(join(import.meta.dir, '../src', path));
    const supervisor = Bun.spawn([process.execPath, '-e', `
const { reviewRunner } = await import(${source('cli/commands/board/attention-inbox.ts')});
const { withReviewLock } = await import(${source('effects/board/acceptance-gate/review.ts')});
const { startMailboxService } = await import(${source('effects/board/mailbox-service.ts')});
const { supervisorEnvironment } = await import(${source('effects/board/supervisor-watch.ts')});
const { boardHostPorts } = await import(${source('effects/terminal/herdr-board-ports.ts')});
const calls = [], events = [];
const loop = Bun.serve({ unix: ${JSON.stringify(join(root, 'loop'))}, fetch: async request => { calls.push(await request.json()); return new Response(); } });
const scoped = supervisorEnvironment(process.env);
const service = await startMailboxService(scoped, {});
const review = reviewRunner({ deliver: true }, 1, boardHostPorts(), { repo_root: ${JSON.stringify(repo)}, env: scoped });
const run = value => withReviewLock('4354', lock => review(event => events.push(event), { board: value, lock }), process.env)
  .then(result => ({ result }), error => ({ error: { name: error.name, message: error.message } }));
const ready = JSON.parse(process.argv.at(-1));
const started = await run(ready);
const mismatched = await run({ ...ready, parent: { number: 2 } });
await service.close();
loop.stop(true);
console.log(JSON.stringify({ started, mismatched, events, calls }));
process.exit(0);`, JSON.stringify(ready)], { cwd: root, env: { ...env, GH_REPO: 'foreign/leak' }, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, status] = await Promise.all([new Response(supervisor.stdout).text(), new Response(supervisor.stderr).text(), supervisor.exited]);
    expect(status, stderr).toBe(0);
    const { started, mismatched, events, calls } = JSON.parse(stdout);
    expect(existsSync(blocked) ? readFileSync(blocked, 'utf8').trim().split('\n') : []).toEqual([]);
    expect(existsSync(leaked)).toBe(false);
    const marker = { pr: 1, seat: 'gatekeeper', marker_url: 'https://example.test/m1' };
    expect(started).toMatchObject({ result: { started: [marker], refused: [] } });
    expect(events).toEqual([{ kind: 'started', ...marker }]);
    const called = calls.map((call: string[]) => call.slice(0, 2).join(' ')) as string[];
    expect(new Set(called.map(call => call.split(' ')[0]))).toEqual(new Set(['gh', 'codex', 'hc', 'herdr-app']));
    expect(called.filter(call => call === 'gh pr')).toHaveLength(1);
    expect(called.indexOf('gh pr')).toBeLessThan(called.indexOf('herdr-app do'));
    expect(mismatched.error).toEqual({ name: 'BoardCollectError', message: 'locked board is for parent #2, expected #1' });
    const released = await withReviewLock('4354', async lock => delegateLockedReview({ board: ready, lock }, 1), env);
    const unused = () => { throw new Error('an unlocked start reached its host'); };
    await expect(runDelegatedReview({ repo_root: repo, parent: 1, dry_run: false, env, gh_runner: unused, launch: unused, host: { seatTerminals: unused, hcVersion: unused } as never }, released!))
      .rejects.toThrow('the delegated review lock is not held');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test('round-3 focused fix check, multi-hop R1->R2->R3 carry, rule === dual confined carry, and review_round_cap (#3862)', () => {
  const SHA1 = 'b'.repeat(40);
  const SHA2 = 'c'.repeat(40);
  const SHA3 = 'a'.repeat(40);
  const SHA4 = 'd'.repeat(40);
  const models = { codex: 'gpt-6.2-sol', claude: 'claude-opus-5-5', deepseek: 'magpie/group/deepseek-v4.1-flash' } as const;
  const ghUrl = (n: number) => `https://github.com/example/repo/pull/1#issuecomment-${n}`;
  const mkPair = (
    seat: ReviewSeat,
    harness: 'codex' | 'pi' | 'claude',
    model: string,
    subject: string,
    round: number,
    verdict: 'PASS' | 'FAIL',
    relation: ReviewPublishReceipt['model_relation'],
    findings: ReviewPublishReceipt['findings'],
    idx: number,
  ) => {
    const receipt: ReviewPublishReceipt = {
      protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [],
      round, subject_sha: subject, risk_tier: 'high', reviewer: { harness, actual_model: model },
      verdict, model_relation: relation, summary: 'Reviewed.', findings,
    };
    const claimUrl = ghUrl(1000 + idx);
    return [
      comment(renderAcceptanceClaim(receipt, undefined, seat), claimUrl),
      comment(renderAcceptanceRecord(receipt, claimUrl, undefined, seat), ghUrl(2000 + idx)),
    ];
  };
  const check = { status: 'pending', contexts: [] } as const;
  const fA: ReviewPublishReceipt['findings'] = [{ id: 'F1', severity: 'P1', path: 'src/a.ts', line: 10, trigger: 'Run a.', evidence: 'Bug a.', fix: 'Fix a.' }];
  const fB: ReviewPublishReceipt['findings'] = [{ id: 'F2', severity: 'P1', path: 'src/b.ts', line: 20, trigger: 'Run b.', evidence: 'Bug b.', fix: 'Fix b.' }];
  const fI1: ReviewPublishReceipt['findings'] = [{ id: 'F3', severity: 'P1', path: 'src/core/security/credentials.ts', line: 5, trigger: 'Run sec.', evidence: 'Bug sec.', fix: 'Fix sec.' }];
  const gkConfig: SeatRouteV1 = { id: 'gatekeeper', seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex', model: models.codex }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const claudeReviewer: SeatConfigV1 = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'claude', model: models.claude, effort: null };

  // 1) Direct R2 -> R3 single-seat fix check & acceptance under rule === 'dual' (any observed delta off I1/I2 paths).
  const directR2Pending = page(
    marker(SHA2, 'https://example.test/m2-gk', 'gatekeeper'),
    marker(SHA2, 'https://example.test/m2-rv', 'reviewer'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'PASS', 'different-family', [], 1),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fB, 2),
  );
  const directReadPending = { state: 'open', head_sha: SHA3, comments: directR2Pending } as unknown as BoardPullRequestReadV1;
  expect(carriedPassContext(directReadPending)).toMatchObject({ source_round: 2, target_round: 3, subject_sha: SHA2 });
  expect(secondReview(reviewForRule(directReadPending, 'dual', ['src/b.ts', 'tests/b.test.ts']))).toBe('pending');
  expect(gatekeeperReview(directReadPending, confinedCarriedPasses(carriedPassContext(directReadPending), ['src/b.ts', 'tests/b.test.ts']))).toBe('pass');
  const [directStart] = planReview({
    board: { ...board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'pass', second_review: 'pending', carried_fix_confined: true, round3_fix_confined: true })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, directR2Pending]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(directStart).toEqual({
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA3, base_ref: 'main', base_sha: SHA, tier: 'high', round: 3,
    writer_models: [], writer_family: 'anthropic',
    seats: [{ seat: 'reviewer', reviewer_family: 'anthropic', delta_from: SHA2 }],
  });

  const directR3Pass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...directR2Pending.comments, ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'PASS', 'same-family', [], 3)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(directR3Pass, 'dual', ['src/b.ts', 'tests/b.test.ts']), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(directR3Pass, 'dual', ['src/b.ts', 'src/outside.ts']), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(directR3Pass, 'dual', ['src/b.ts', 'src/effects/evidence/secret-env.ts']), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(directR3Pass, 'dual', null), check, ['high']).status).toBe('not_accepted');

  // Negative: Round-3 FAIL blocks acceptance.
  const directR3Fail = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...directR2Pending.comments, ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'FAIL', 'same-family', fB, 4)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(directR3Fail, 'dual', ['src/b.ts']), check, ['high']).status).toBe('not_accepted');

  // 2) Multi-hop R1 -> R2 -> R3: carry requires BOTH hops observed and off I1/I2 paths.
  const multiPendingComments = page(
    marker(SHA1, 'https://example.test/m1-gk', 'gatekeeper'),
    marker(SHA1, 'https://example.test/m1-rv', 'reviewer'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'PASS', 'different-family', [], 10),
    ...mkPair('reviewer', 'claude', models.claude, SHA1, 1, 'FAIL', 'same-family', fA, 11),
    marker(SHA2, 'https://example.test/m2-rv-only', 'reviewer'),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fB, 12),
  );
  const multiPassRead = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...multiPendingComments.comments, ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'PASS', 'same-family', [], 13)),
  } as unknown as BoardPullRequestReadV1;
  expect(carriedPassContext(multiPassRead)).toMatchObject({
    source_round: 1,
    target_round: 3,
    hops: [
      { from: SHA1, to: SHA2 },
      { from: SHA2, to: SHA3 },
    ],
  });
  const goodHops = [
    { from: SHA1, to: SHA2, files: ['src/a.ts', 'tests/a.test.ts'] },
    { from: SHA2, to: SHA3, files: ['src/b.ts'] },
  ];
  expect(acceptance(reviewForRule(multiPassRead, 'dual', goodHops), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(multiPassRead, 'medium', goodHops), check, ['high']).status).toBe('accepted');
  // A hop on an I1/I2 path, a missing hop, or a flat single array on a 2-hop chain fails closed; a non-finding file carries.
  expect(acceptance(reviewForRule(multiPassRead, 'dual', [
    { from: SHA1, to: SHA2, files: ['src/a.ts', 'src/other.ts'] },
    { from: SHA2, to: SHA3, files: ['src/b.ts'] },
  ]), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(multiPassRead, 'dual', [
    { from: SHA1, to: SHA2, files: ['src/a.ts', 'src/cli/installer/uninstall.ts'] },
    { from: SHA2, to: SHA3, files: ['src/b.ts'] },
  ]), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(multiPassRead, 'dual', [
    { from: SHA1, to: SHA2, files: null },
    { from: SHA2, to: SHA3, files: ['src/b.ts'] },
  ]), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(multiPassRead, 'dual', ['src/b.ts']), check, ['high']).status).toBe('not_accepted');

  // 3) Negative: an I1/I2 path in the delta refuses carry even when it is the finding file, requiring both seats.
  const i1R1Comments = page(
    marker(SHA1, 'https://example.test/m-sec-gk', 'gatekeeper'),
    marker(SHA1, 'https://example.test/m-sec-rv', 'reviewer'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'PASS', 'different-family', [], 20),
    ...mkPair('reviewer', 'claude', models.claude, SHA1, 1, 'FAIL', 'same-family', fI1, 21),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'PASS', 'same-family', [], 22),
  );
  const i1Read = { state: 'open', head_sha: SHA2, comments: i1R1Comments } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(i1Read, 'dual', ['src/core/security/credentials.ts']), check, ['high']).status).toBe('not_accepted');
  expect(secondReview(reviewForRule(i1Read, 'dual', ['src/core/security/credentials.ts']))).toBe('recorded'); // reviewer recorded R2, gatekeeper missing
  const [i1Start] = planReview({
    board: { ...board([pr(1, { head_sha: SHA2, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'none', second_review: 'pending', carried_fix_confined: false })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, page(...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'PASS', 'different-family', [], 23), ...mkPair('reviewer', 'claude', models.claude, SHA1, 1, 'FAIL', 'same-family', fI1, 24))]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(seatsOf(i1Start)).toEqual(['gatekeeper', 'reviewer']);

  // 4) Negative: both seats failing Round 2 carry nothing to Round 3; single-seat Round-3 PASS fails closed.
  // On a dual head with an observed Round-2->3 delta (even touching I1/I2 or both-fail), zero-carry dual Round 3
  // runs both seats in parallel and accepts ONLY when BOTH distinct seats record fresh Round-3 PASS on SHA3.
  // Missing/unobserved delta (null) and Medium unconfined deltas still fail closed.
  const bothFailR2 = {
    state: 'open',
    head_sha: SHA3,
    comments: page(
      ...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'PASS', 'different-family', [], 30),
      ...mkPair('reviewer', 'claude', models.claude, SHA1, 1, 'FAIL', 'same-family', fA, 31),
      ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'FAIL', 'different-family', fB, 32),
      ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fA, 33),
      ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'PASS', 'same-family', [], 34),
    ),
  } as unknown as BoardPullRequestReadV1;
  expect(carriedPassContext(bothFailR2).rows).toEqual([]);
  expect(acceptance(reviewForRule(bothFailR2, 'medium', ['src/a.ts']), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(bothFailR2, 'dual', ['src/a.ts']), check, ['high']).status).toBe('not_accepted');
  const bothFailR3BothPass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(
      ...bothFailR2.comments.comments,
      ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'PASS', 'different-family', [], 37),
    ),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(bothFailR3BothPass, 'dual', ['src/a.ts', 'src/b.ts']), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(bothFailR3BothPass, 'dual', null), check, ['high']).status).toBe('not_accepted');
  const manualBothR3Pass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(
      ...directR2Pending.comments,
      ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'PASS', 'different-family', [], 35),
      ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'PASS', 'same-family', [], 36),
    ),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(manualBothR3Pass, 'dual', ['src/b.ts', 'src/core/security/credentials.ts']), check, ['high']).status).toBe('accepted');
  expect(acceptance(reviewForRule(manualBothR3Pass, 'dual', null), check, ['high']).status).toBe('not_accepted');
  // Two distinct gatekeeper Round-3 PASS claims without a reviewer Round-3 PASS fail closed on zero-carry dual Round 3.
  const twoGatekeeperR3Pass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(
      ...directR2Pending.comments,
      ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'PASS', 'different-family', [], 38),
      ...mkPair('gatekeeper', 'pi', models.deepseek, SHA3, 3, 'PASS', 'different-family', [], 39),
    ),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(twoGatekeeperR3Pass, 'dual', ['src/b.ts', 'src/core/security/credentials.ts']), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(manualBothR3Pass, 'medium', ['src/b.ts', 'src/core/security/credentials.ts']), check, ['high']).status).toBe('not_accepted');
  expect(acceptance(reviewForRule(manualBothR3Pass, 'medium', null), check, ['high']).status).toBe('not_accepted');
  const [unconfinedR3Skip] = planReview({
    board: { ...board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'none', second_review: 'pending', carried_fix_confined: false, round3_dual_eligible: false })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, directR2Pending]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(unconfinedR3Skip).toMatchObject({ pr: 1, action: 'skip', reason: 'review_round_cap' });
  const [dualR3Start] = planReview({
    board: { ...board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'openai', gatekeeper_review: 'none', second_review: 'pending', carried_fix_confined: false, round3_fix_confined: false, round3_dual_eligible: true })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, directR2Pending]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(dualR3Start).toEqual({
    pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA3, base_ref: 'main', base_sha: SHA, tier: 'high', round: 3,
    writer_models: [], writer_family: 'openai',
    seats: [
      { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: SHA2 },
      { seat: 'reviewer', reviewer_family: 'anthropic', delta_from: SHA2 },
    ],
  });
  // reviewPacket carries worktree containment + minimal-probe rules on all tiers, and synthetic placeholder guidance on high tier.
  const highPacket = reviewPacket(dualR3Start as Extract<ReviewDecisionV1, { action: 'start' }>, dualR3Start.action === 'start' ? dualR3Start.seats[0]! : { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: SHA2 }, 'pi');
  expect(highPacket).toContain('Stay strictly inside this PR worktree');
  expect(highPacket).toContain('never rerun passing CI checks or write large fuzz suites');
  expect(highPacket).toContain('clearly synthetic non-secret placeholders');
  const medPacket = reviewPacket({ pr: 1, action: 'start', head_ref: 'feat/1', head_sha: SHA3, base_ref: 'main', base_sha: SHA, tier: 'medium', round: 1, writer_models: [], writer_family: 'anthropic', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: null }] }, { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: null }, 'pi');
  expect(medPacket).toContain('Stay strictly inside this PR worktree');
  expect(medPacket).not.toContain('clearly synthetic non-secret placeholders');

  // 5) Negative: no round-3 row ever carries to a later head (SHA4), and round 4 skips as review_round_cap.
  const afterR3Read = { state: 'open', head_sha: SHA4, comments: directR3Pass.comments } as unknown as BoardPullRequestReadV1;
  expect(carriedPassContext(afterR3Read).rows).toEqual([]);
  expect(acceptance(reviewForRule(afterR3Read, 'dual', ['src/b.ts']), check, ['high']).status).toBe('not_accepted');
  const [round4Skip] = planReview({
    board: board([pr(1, { head_sha: SHA4, tier: 'high', writer_family: 'anthropic', second_review: 'pending' })]),
    comments: new Map([[1, directR3Pass.comments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(round4Skip).toMatchObject({ pr: 1, action: 'skip', reason: 'review_round_cap' });

  // 6) F4: Single-seat Medium R1 FAIL -> R2 FAIL -> confined R3 fix schedules gatekeeper (delta_from: SHA2), accepts matching seat only.
  const medR2PendingComments = page(
    marker(SHA1, 'https://example.test/m1-med', 'gatekeeper'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'FAIL', 'different-family', fA, 40),
    marker(SHA2, 'https://example.test/m2-med', 'gatekeeper'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'FAIL', 'different-family', fB, 41),
  );
  const medR2Read = { state: 'open', head_sha: SHA3, comments: medR2PendingComments } as unknown as BoardPullRequestReadV1;
  expect(round3FixCheckContext(medR2Read)).toMatchObject({ source_sha: SHA2, target_sha: SHA3, fail_seat: 'gatekeeper' });
  expect(isRound3FixCheckConfined(round3FixCheckContext(medR2Read), ['src/b.ts', 'tests/b.test.ts'])).toBe(true);
  expect(isRound3FixCheckConfined(round3FixCheckContext(medR2Read), ['src/b.ts', 'src/outside.ts'])).toBe(true);
  expect(isRound3FixCheckConfined(round3FixCheckContext(medR2Read), ['src/b.ts', 'src/core/security/credentials.ts'])).toBe(false);
  expect(isRound3FixCheckConfined(round3FixCheckContext(medR2Read), null)).toBe(false);
  const [medR3Start] = planReview({
    board: board([pr(1, { head_sha: SHA3, tier: 'medium', writer_family: 'anthropic', round3_fix_confined: true })]),
    comments: new Map([[1, medR2PendingComments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(medR3Start).toMatchObject({ action: 'start', tier: 'medium', round: 3, seats: [{ seat: 'gatekeeper', delta_from: SHA2 }] });
  const [medR3Unconfined] = planReview({
    board: board([pr(1, { head_sha: SHA3, tier: 'medium', writer_family: 'anthropic', round3_fix_confined: false })]),
    comments: new Map([[1, medR2PendingComments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(medR3Unconfined).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  const medR3PassRightSeat = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...medR2PendingComments.comments, ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'PASS', 'different-family', [], 42)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(medR3PassRightSeat, 'medium', ['src/b.ts']), check, ['medium']).status).toBe('accepted');
  const medR3PassWrongSeat = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...medR2PendingComments.comments, ...mkPair('reviewer', 'pi', models.deepseek, SHA3, 3, 'PASS', 'different-family', [], 43)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(medR3PassWrongSeat, 'medium', ['src/b.ts']), check, ['medium']).status).toBe('not_accepted');

  // 7) F4: High `--gatekeeper-light` multi-hop R1->R2->R3 keeps R1 reviewer PASS across gatekeeper family switches, and rejects wrong-seat R3 PASS.
  const lightModel = 'gemini-4-neon-xhigh';
  const lightGkConfig: SeatRouteV1 = { id: 'gatekeeper-light', seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: lightModel }, line: 'gatekeeper: gatekeeper-light (pi gemini-4-neon-xhigh)' };
  const lightMultiComments = page(
    marker(SHA1, 'https://example.test/ml-1-gk', 'gatekeeper'),
    marker(SHA1, 'https://example.test/ml-1-rv', 'reviewer'),
    ...mkPair('reviewer', 'claude', models.claude, SHA1, 1, 'PASS', 'same-family', [], 50),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'FAIL', 'different-family', fA, 51),
    marker(SHA2, 'https://example.test/ml-2-gk', 'gatekeeper'),
    ...mkPair('gatekeeper', 'pi', lightModel, SHA2, 2, 'FAIL', 'different-family', fB, 52),
  );
  const lightMultiRead = { state: 'open', head_sha: SHA3, comments: lightMultiComments } as unknown as BoardPullRequestReadV1;
  expect(carriedPassContext(lightMultiRead)).toMatchObject({
    source_round: 1,
    target_round: 3,
    hops: [{ from: SHA1, to: SHA2 }, { from: SHA2, to: SHA3 }],
  });
  const [lightR3Start] = planReview({
    board: board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'none', second_review: 'recorded', carried_fix_confined: true, round3_fix_confined: true })]),
    comments: new Map([[1, lightMultiComments]]),
    gatekeeper: lightGkConfig,
    reviewer: claudeReviewer,
  });
  expect(lightR3Start).toMatchObject({ action: 'start', round: 3, seats: [{ seat: 'gatekeeper', reviewer_family: 'google', delta_from: SHA2 }] });
  const lightMultiPass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...lightMultiComments.comments, ...mkPair('gatekeeper', 'pi', lightModel, SHA3, 3, 'PASS', 'different-family', [], 53)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(lightMultiPass, 'dual', goodHops), check, ['high']).status).toBe('accepted');
  const directWrongSeatR3Pass = {
    state: 'open',
    head_sha: SHA3,
    comments: page(...directR2Pending.comments, ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'PASS', 'different-family', [], 54)),
  } as unknown as BoardPullRequestReadV1;
  expect(acceptance(reviewForRule(directWrongSeatR3Pass, 'dual', ['src/b.ts']), check, ['high']).status).toBe('not_accepted');

  // 8) F4: Manual R1/R2 reviews without start markers still provide SHA1/SHA2 as delta_from when Seat: attributes the row.
  const manualR1Comments = page(...mkPair('gatekeeper', 'codex', models.codex, SHA1, 1, 'FAIL', 'different-family', fA, 61));
  expect(planReview({
    board: board([pr(1, { head_sha: SHA2, tier: 'medium', writer_family: 'anthropic' })]),
    comments: new Map([[1, manualR1Comments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  })[0]).toMatchObject({ action: 'start', round: 2, seats: [{ seat: 'gatekeeper', delta_from: SHA1 }] });
  const manualR2Comments = page(...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'FAIL', 'different-family', fB, 60));
  const [manualR3Start] = planReview({
    board: board([pr(1, { head_sha: SHA3, tier: 'medium', writer_family: 'anthropic', round3_fix_confined: true })]),
    comments: new Map([[1, manualR2Comments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(manualR3Start).toMatchObject({ action: 'start', round: 3, seats: [{ seat: 'gatekeeper', delta_from: SHA2 }] });

  // 9) F6: Live Round: 3 start marker binds Round 3 to SHA3 (blocks SHA4 as review_round_cap), while released marker allows retry on SHA3.
  const liveR3Marker = comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: reviewer\nRound: 3\nPR: #1\nReading: fix check since ${SHA2}`, 'https://example.test/m3-rv-live');
  const [r3MarkerBlocksNewHead] = planReview({
    board: board([pr(1, { head_sha: SHA4, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'pass', second_review: 'pending', carried_fix_confined: true, round3_fix_confined: true })]),
    comments: new Map([[1, page(...directR2Pending.comments, liveR3Marker)]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(r3MarkerBlocksNewHead).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  const releasedR3Marker = comment('repo-harness review start status\nClaim: https://example.test/m3-rv-live\nStatus: released', 'https://example.test/m3-rv-rel');
  const [r3ReleasedAllowsSameHeadRetry] = planReview({
    board: board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'pass', second_review: 'pending', carried_fix_confined: true, round3_fix_confined: true })]),
    comments: new Map([[1, page(...directR2Pending.comments, liveR3Marker, releasedR3Marker)]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  });
  expect(r3ReleasedAllowsSameHeadRetry).toMatchObject({ action: 'start', head_sha: SHA3, round: 3, seats: [{ seat: 'reviewer', delta_from: SHA2 }] });

  // 10) PRRT_kwDORrcbFc6_Z3Kk: Manual claimed Round-3 FAIL on SHA3 (without start marker) never relaunches Round 3.
  const medR3GkFailComments = page(...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'FAIL', 'different-family', fB, 70), ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'FAIL', 'different-family', fB, 71));
  const medR3RvFailComments = page(...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'different-family', fB, 72), ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'FAIL', 'different-family', fB, 73));
  for (const [comments, extra] of [
    [medR3GkFailComments, { review_fail: { url: ghUrl(2071), recorded_at: '2026-12-04T05:00:00Z' } }],
    [medR3GkFailComments, { review_fail: null }],
    [medR3RvFailComments, { review_fail: { url: ghUrl(2073), recorded_at: '2026-12-04T05:00:00Z' } }],
    [medR3RvFailComments, { review_fail: null }],
  ] as const) {
    expect(planReview({
      board: board([pr(1, { head_sha: SHA3, tier: 'medium', writer_family: 'anthropic', round3_fix_confined: true, ...extra })]),
      comments: new Map([[1, comments]]),
      gatekeeper: gkConfig,
      reviewer: claudeReviewer,
    })[0]).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  }

  const highR3RvFailComments = page(...directR2Pending.comments, ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'FAIL', 'same-family', fB, 74));
  const highR3GkFailComments = page(
    marker(SHA2, 'https://example.test/m2-gk-only', 'gatekeeper'),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'PASS', 'same-family', [], 75),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'FAIL', 'different-family', fA, 76),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA3, 3, 'FAIL', 'different-family', fA, 77),
  );
  for (const [comments, extra] of [
    [highR3RvFailComments, { gatekeeper_review: 'pass' as const, second_review: 'recorded' as const, review_fail: { url: ghUrl(2074), recorded_at: '2026-12-04T05:00:00Z' } }],
    [highR3RvFailComments, { gatekeeper_review: 'pass' as const, second_review: 'pending' as const, review_fail: null }],
    [highR3GkFailComments, { gatekeeper_review: 'none' as const, second_review: 'pending' as const, review_fail: { url: ghUrl(2077), recorded_at: '2026-12-04T05:00:00Z' } }],
    [highR3GkFailComments, { gatekeeper_review: 'none' as const, second_review: 'pending' as const, review_fail: null }],
  ] as const) {
    expect(planReview({
      board: board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', carried_fix_confined: true, round3_fix_confined: true, ...extra })]),
      comments: new Map([[1, comments]]),
      gatekeeper: gkConfig,
      reviewer: claudeReviewer,
    })[0]).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  }

  // 11) PRRT_kwDORrcbFc6_bZtW (F3): carry blocks only I1/I2, `high_security_uncertain` and I3 paths, while effectiveTier keeps .github/** and i3_paths as 'high'.
  const parentRef = { parent: { number: 99 } } as never;
  const mediumTiers = new Map([[10, 'medium' as const]]);
  expect(effectiveTier(
    { ...medR2Read, number: 1, files: ['.github/workflows/check.yml'], comments: page() },
    [10], [], parentRef, mediumTiers,
    { i3_paths: [], pull_requests: new Map([[1, { rename_sources: [], cleared_paths: [] }]]) },
  )).toBe('high');
  expect(effectiveTier(
    { ...medR2Read, number: 1, files: ['src/core/other/rule.ts'], comments: page() },
    [10], [], parentRef, mediumTiers,
    { i3_paths: ['src/core/other/**'], pull_requests: new Map([[1, { rename_sources: [], cleared_paths: [] }]]) },
  )).toBe('high');

  for (const allowedPath of ['.github/workflows/check.yml', 'src/core/other/rule.ts']) {
    const fAllowed: ReviewPublishReceipt['findings'] = [
      { id: 'FW', severity: 'P1', path: allowedPath, line: 5, trigger: 'Run check.', evidence: 'Bug.', fix: 'Fix.' },
    ];
    const r2AllowedComments = page(
      marker(SHA2, 'https://example.test/f3-2-gk', 'gatekeeper'),
      marker(SHA2, 'https://example.test/f3-2-rv', 'reviewer'),
      ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'PASS', 'different-family', [], 80),
      ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fAllowed, 81),
    );
    const r3AllowedPending = { state: 'open', head_sha: SHA3, comments: r2AllowedComments } as unknown as BoardPullRequestReadV1;
    expect(confinedCarriedPasses(carriedPassContext(r3AllowedPending), [allowedPath])).toHaveLength(1);
    expect(isRound3FixCheckConfined(round3FixCheckContext(r3AllowedPending), [allowedPath])).toBe(true);
    const r3AllowedPass = {
      state: 'open',
      head_sha: SHA3,
      comments: page(...r2AllowedComments.comments, ...mkPair('reviewer', 'claude', models.claude, SHA3, 3, 'PASS', 'same-family', [], 82)),
    } as unknown as BoardPullRequestReadV1;
    expect(acceptance(reviewForRule(r3AllowedPass, 'dual', [allowedPath]), check, ['high']).status).toBe('accepted');
  }
  const fI2: ReviewPublishReceipt['findings'] = [
    { id: 'FI2', severity: 'P1', path: 'src/effects/board/closeout.ts', line: 5, trigger: 'Run delete.', evidence: 'Bug.', fix: 'Fix.' },
  ];
  const r2I2Comments = page(
    marker(SHA2, 'https://example.test/f3-i2-gk', 'gatekeeper'),
    marker(SHA2, 'https://example.test/f3-i2-rv', 'reviewer'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'PASS', 'different-family', [], 83),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fI2, 84),
  );
  const r3I2Read = { state: 'open', head_sha: SHA3, comments: r2I2Comments } as unknown as BoardPullRequestReadV1;
  expect(confinedCarriedPasses(carriedPassContext(r3I2Read), ['src/effects/board/closeout.ts'])).toEqual([]);
  expect(confinedCarriedPasses(carriedPassContext(r3I2Read), ['src/core/other/rule.ts'], { i3_paths: ['src/core/other/**'] })).toEqual([]);
  expect(confinedCarriedPasses(carriedPassContext(r3I2Read), ['src/core/other/rule.ts'], { touches_credentials: true })).toEqual([]);
  expect(isRound3FixCheckConfined(round3FixCheckContext(r3I2Read), ['src/effects/board/closeout.ts'])).toBe(false);

  // 12) PRRT_kwDORrcbFc6_bZtf (F4): Round-2 FAIL finding IDs with spaces/colons still start Round-3 fix checks.
  const fComplexIds: ReviewPublishReceipt['findings'] = [
    { id: 'missing output', severity: 'P1', path: 'src/b.ts', line: 10, trigger: 'Run 1.', evidence: 'Bug 1.', fix: 'Fix 1.' },
    { id: 'authorization:missing', severity: 'P1', path: 'src/b.ts', line: 11, trigger: 'Run 2.', evidence: 'Bug 2.', fix: 'Fix 2.' },
    { id: 'bug at foo', severity: 'P1', path: 'src/b.ts', line: 12, trigger: 'Run 3.', evidence: 'Bug 3.', fix: 'Fix 3.' },
    { id: 'nit: bar', severity: 'P1', path: 'src/b.ts', line: 13, trigger: 'Run 4.', evidence: 'Bug 4.', fix: 'Fix 4.' },
  ];
  const r2ComplexFailComments = page(
    marker(SHA2, 'https://example.test/f4-2-gk', 'gatekeeper'),
    marker(SHA2, 'https://example.test/f4-2-rv', 'reviewer'),
    ...mkPair('gatekeeper', 'codex', models.codex, SHA2, 2, 'PASS', 'different-family', [], 90),
    ...mkPair('reviewer', 'claude', models.claude, SHA2, 2, 'FAIL', 'same-family', fComplexIds, 91),
  );
  const r3ComplexRead = { state: 'open', head_sha: SHA3, comments: r2ComplexFailComments } as unknown as BoardPullRequestReadV1;
  expect(round3FixCheckContext(r3ComplexRead)).toMatchObject({ source_sha: SHA2, target_sha: SHA3 });
  expect(isRound3FixCheckConfined(round3FixCheckContext(r3ComplexRead), ['src/b.ts'])).toBe(true);
  expect(planReview({
    board: { ...board([pr(1, { head_sha: SHA3, tier: 'high', writer_family: 'anthropic', gatekeeper_review: 'pass', second_review: 'pending', carried_fix_confined: true, round3_fix_confined: true })]), autopilot: { low_tier_skip: true } },
    comments: new Map([[1, r2ComplexFailComments]]),
    gatekeeper: gkConfig,
    reviewer: claudeReviewer,
  })[0]).toMatchObject({ action: 'start', round: 3, seats: [{ seat: 'reviewer', delta_from: SHA2 }] });
});

test('planReview does not stall on missing ## Acceptance check bullets while still skipping Low PRs', () => {
  const issue10 = [
    '## Do',
    '- Update review gate.',
    '## Acceptance',
    '- First bullet works.',
    '- Second bullet works.',
  ].join('\n');
  const makeBoard = (
    prs: BoardPullRequestV1[],
    issue_bodies: BoardV1['issue_bodies'],
  ): BoardV1 => ({
    ...board(prs),
    path_owners: { status: 'observed', owners: [] },
    review_scope_line_limit: 1500,
    review_i3_paths: [],
    issue_bodies,
  }) as unknown as BoardV1;
  const planWith = (prExtra: Partial<BoardPullRequestV1>, issue_bodies: BoardV1['issue_bodies']) =>
    planReview({
      board: makeBoard([pr(1, { closes: [10], ...prExtra })], issue_bodies),
      comments: new Map([[1, page()]]),
      gatekeeper: GATEKEEPER,
      reviewer: DEFAULT_SEATS_CONFIG.reviewer,
    })[0]!;

  // Missing ## Acceptance check or unchecked bullets without deferred text no longer block review.
  expect(planWith({ body: 'Closes #10\n## Goal\nDone.' }, { '10': { status: 'observed', body: issue10 } }))
    .toMatchObject({ action: 'start' });
  expect(planWith({ body: '## Acceptance check\n- [ ] First bullet works.' }, { '10': { status: 'observed', body: issue10 } }))
    .toMatchObject({ action: 'start' });
  // Non-high-risk PR with unavailable issue body is not blocked by checklist parsing.
  expect(planWith({ body: 'Closes #10', files: ['src/core/board/review.ts'] }, { '10': { status: 'unavailable', reason: 'gh api issue #10 failed (exit 1)' } }))
    .toMatchObject({ action: 'start' });
  // Low PR still skips as accepted.
  expect(planWith({ tier: 'low', dual_review: false, body: 'Closes #10' }, { '10': { status: 'observed', body: issue10 } }))
    .toMatchObject({ action: 'skip', reason: 'accepted' });
});

test('planReview flags scope_growth only for unlisted high-risk paths and incomplete high-risk evidence while allowing ordinary cross-module and large diffs', () => {
  const itemWithLabels = (number: number, labels: readonly string[]) => ({ number, labels, merge_hold: { status: 'none' as const } });
  const owner = (path: string, capability: string | null) => capability === null
    ? { path, status: 'unowned' as const }
    : { path, status: 'owned' as const, capability };
  const makeScopeBoard = (
    prs: BoardPullRequestV1[],
    extra: {
      readonly repository?: string;
      readonly items?: readonly { readonly number: number; readonly labels: readonly string[]; readonly merge_hold: { readonly status: 'none' } }[];
      readonly owners?: readonly ReturnType<typeof owner>[];
      readonly path_owners?: BoardV1['path_owners'];
      readonly issue_bodies?: BoardV1['issue_bodies'];
      readonly review_scope_line_limit?: number | null;
      readonly review_i3_paths?: readonly string[] | null;
      readonly generated_artifact_paths?: readonly string[];
    } = {},
  ): BoardV1 => ({
    ...board(prs),
    repository: extra.repository ?? 'o/r',
    items: extra.items ?? [itemWithLabels(10, ['module:capability.organization.board', 'tier:medium'])],
    path_owners: extra.path_owners ?? { status: 'observed', owners: extra.owners ?? [] },
    review_scope_line_limit: extra.review_scope_line_limit === undefined ? 1500 : extra.review_scope_line_limit,
    review_i3_paths: extra.review_i3_paths === undefined ? [] : extra.review_i3_paths,
    ...(extra.generated_artifact_paths === undefined ? {} : { generated_artifact_paths: extra.generated_artifact_paths }),
    issue_bodies: extra.issue_bodies ?? { '10': { status: 'observed', body: '## Goal\nBoard change.' } },
  }) as unknown as BoardV1;
  const runPlan = (
    prExtra: Partial<BoardPullRequestV1>,
    boardExtra: Parameters<typeof makeScopeBoard>[1] = {},
    prComments: BoardCommentPageV1 = page(),
    receipt?: VerifiedScopeCosign,
  ) => {
    const current = pr(prExtra.number ?? 1, { closes: [10], tier: 'medium', writer_family: 'anthropic', ...prExtra });
    return planReview({
      board: makeScopeBoard([current], boardExtra),
      comments: new Map([[current.number, prComments]]),
      scope_cosigns: receipt && new Map([[current.number, receipt]]),
      gatekeeper: GATEKEEPER,
      reviewer: DEFAULT_SEATS_CONFIG.reviewer,
    })[0]!;
  };

  // Ordinary cross-module edits, large diffs, missing file_additions, unavailable path_owners, and invalid scope_line_limit all pass without scope_growth.
  expect(runPlan({
    files: ['src/core/board/review.ts', 'src/effects/terminal/runtime-closeout.ts'],
    file_additions: { 'src/core/board/review.ts': 2500, 'src/effects/terminal/runtime-closeout.ts': 500 },
  }, {
    owners: [
      owner('src/core/board/review.ts', 'capability.organization.board'),
      owner('src/effects/terminal/runtime-closeout.ts', 'capability.runtime-harness.task-agent-host'),
    ],
    review_scope_line_limit: null,
  })).toMatchObject({ action: 'start' });

  expect(runPlan({
    files: ['src/core/board/review.ts'],
    file_additions: null,
  }, {
    path_owners: { status: 'unavailable', reason: 'archctx unavailable' },
  })).toMatchObject({ action: 'start' });

  // Unlisted I1/I2/review-high-list path -> scope_growth; naming it in issue body clears; naming only in Out of scope still skips.
  for (const highPath of ['src/core/security/secret-patterns.ts', 'src/effects/board/closeout.ts', 'deploy/sql/0001_init.sql']) {
    expect(runPlan({
      files: [highPath],
      file_additions: { [highPath]: 50 },
    }, {
      owners: [owner(highPath, 'capability.organization.board')],
      issue_bodies: { '10': { status: 'observed', body: '## Do\nUpdate board review.' } },
    })).toMatchObject({ action: 'skip', reason: 'scope_growth' });

    expect(runPlan({
      files: [highPath],
      file_additions: { [highPath]: 50 },
    }, {
      owners: [owner(highPath, 'capability.organization.board')],
      issue_bodies: { '10': { status: 'observed', body: `## Out of scope\n- ${highPath}` } },
    })).toMatchObject({ action: 'skip', reason: 'scope_growth' });

    expect(runPlan({
      files: [highPath],
      file_additions: { [highPath]: 50 },
    }, {
      owners: [owner(highPath, 'capability.organization.board')],
      issue_bodies: { '10': { status: 'observed', body: `## Do\nUpdate \`${highPath}\`.` } },
    })).toMatchObject({ action: 'start' });
  }

  // Multi-issue bundle unions named high-risk paths across closed issues.
  expect(runPlan({
    closes: [10, 11],
    files: ['src/core/board/review.ts', 'src/effects/terminal/runtime-closeout.ts', 'src/core/security/credentials.ts'],
    file_additions: {
      'src/core/board/review.ts': 1200,
      'src/effects/terminal/runtime-closeout.ts': 1200,
      'src/core/security/credentials.ts': 200,
    },
  }, {
    items: [
      itemWithLabels(10, ['module:capability.organization.board', 'tier:high']),
      itemWithLabels(11, ['module:capability.runtime-harness.task-agent-host', 'tier:high']),
    ],
    owners: [
      owner('src/core/board/review.ts', 'capability.organization.board'),
      owner('src/effects/terminal/runtime-closeout.ts', 'capability.runtime-harness.task-agent-host'),
      owner('src/core/security/credentials.ts', 'capability.organization.board'),
    ],
    issue_bodies: {
      '10': { status: 'observed', body: '## Do\nBoard update.' },
      '11': { status: 'observed', body: '## Do\nUpdate `src/core/security/credentials.ts`.' },
    },
  })).toMatchObject({ action: 'start' });

  // Even a write-access author's affirmative comment cannot sign a scope change.
  const scopeFailPr: Partial<BoardPullRequestV1> = {
    number: 42,
    files: ['src/effects/terminal/runtime-closeout.ts', 'src/core/security/secret-patterns.ts'],
    file_additions: { 'src/effects/terminal/runtime-closeout.ts': 1000, 'src/core/security/secret-patterns.ts': 700 },
  };
  const scopeFailBoard = {
    owners: [
      owner('src/effects/terminal/runtime-closeout.ts', 'capability.runtime-harness.task-agent-host'),
      owner('src/core/security/secret-patterns.ts', 'capability.organization.board'),
    ],
  };
  const validJoint = comment(
    'Joint decision (orchestrator + gatekeeper): include src/core/security/secret-patterns.ts.',
  );
  expect(runPlan(scopeFailPr, scopeFailBoard, page(validJoint))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const cloudJoint = { ...validJoint, performed_via_github_app: { slug: 'claude' } };
  expect(runPlan(scopeFailPr, scopeFailBoard, page(cloudJoint))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const nonWriteJoint: BoardCommentV1 = { ...validJoint, author_association: 'CONTRIBUTOR' };
  expect(runPlan(scopeFailPr, scopeFailBoard, page(nonWriteJoint))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const partialJoint = comment('Joint decision (orchestrator + gatekeeper): include capability.runtime-harness.task-agent-host.');
  expect(runPlan(scopeFailPr, scopeFailBoard, page(partialJoint))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const suffixMismatchJoint = comment('Joint decision (orchestrator + gatekeeper): approve src/core/security/secret-patterns.ts.bak');
  expect(runPlan(scopeFailPr, scopeFailBoard, page(suffixMismatchJoint))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const path = 'src/core/security/secret-patterns.ts';
  const sourcePath = 'deploy/sql/.gitkeep';
  const cosign = (
    scope: readonly string[],
    kind: Parameters<typeof serializeCosignProposal>[0]['kind'] = 'scope_growth',
    verdict: 'COSIGNED' | 'REJECTED' = 'COSIGNED',
  ) => {
    const body = serializeCosignProposal({ ...cosignFields, decision: 'Include the listed paths.', kind, scope });
    const { subject } = resolveCosignProposal(cosignSource({ page: page(cosignComment(1, body), ...cosignEvidence) }));
    const request = createCosignRequest({
      request_id: 'scope-1', subject, review: { mode: 'standalone' },
      initiator: { session_id: 'orch', harness: 'codex', actual_model: 'gpt-6.3-astra' },
    });
    return attestCosign(request, subject, {
      signer: { session_id: 'gate', harness: 'claude', actual_model: 'claude-opus-4-6' }, matching_prompts: 1,
      answer: { protocol: 1, kind: 'repo-harness-cosign-answer', request_id: request.request_id, subject_sha256: request.subject_sha256, verdict, reason: 'Reviewed the scope.' },
    });
  };
  const signed = cosign([path]);
  expect(runPlan(scopeFailPr, scopeFailBoard, page(), signed)).toMatchObject({ action: 'start' });
  const projection = { request: { subject: signed.request.subject }, answer: { verdict: signed.answer.verdict } };
  expect(runPlan(scopeFailPr, scopeFailBoard, page(), projection)).toMatchObject({ action: 'start' });
  const blocked = { action: 'skip', reason: 'scope_growth' };
  for (const receipt of [
    cosign([path], 'scope_growth', 'REJECTED'),
    cosign([path], 'review_row_skip'),
    cosign([path], 'invariant_residual'),
    cosign(['src/core/security/**']),
    cosign([path + '.bak']),
  ]) expect(runPlan(scopeFailPr, scopeFailBoard, page(), receipt)).toMatchObject(blocked);
  expect(runPlan({ ...scopeFailPr, head_sha: OLD }, scopeFailBoard, page(), signed)).toMatchObject(blocked);
  expect(runPlan({ ...scopeFailPr, number: 43 }, scopeFailBoard, page(), signed)).toMatchObject(blocked);
  expect(runPlan(scopeFailPr, { repository: 'o/other' }, page(), signed)).toMatchObject(blocked);
  expect(runPlan(scopeFailPr, { issue_bodies: { '10': { status: 'unavailable', reason: 'read failed' } } }, page(), signed)).toMatchObject(blocked);
  expect(runPlan(scopeFailPr, { review_i3_paths: null }, page(), signed)).toMatchObject(blocked);

  const renamed = { ...scopeFailPr, rename_sources: [sourcePath], tier: 'high', second_review: 'pending' } as const;
  expect(runPlan(renamed, scopeFailBoard, page(), signed)).toMatchObject(blocked);
  expect(seatsOf(runPlan(renamed, scopeFailBoard, page(), cosign([path, sourcePath])))).toEqual(['gatekeeper', 'reviewer']);

  // Incomplete files, rename_sources, or review_i3_paths fail closed with scope_growth.
  expect(runPlan({ files: null })).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  expect(runPlan({ files: ['src/core/board/review.ts'], rename_sources: null })).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  expect(runPlan({ files: ['src/core/board/review.ts'] }, { review_i3_paths: null })).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  // Declared I3 paths outside fixed prefixes pass when named in issue body and skip when unlisted or only in Out of scope.
  for (const i3Path of ['package.json', '.ai/harness/policy.json']) {
    expect(runPlan({
      files: [i3Path],
      file_additions: { [i3Path]: 5 },
    }, {
      review_i3_paths: [i3Path],
      owners: [owner(i3Path, null)],
      issue_bodies: { '10': { status: 'observed', body: `## Do\nUpdate \`${i3Path}\`.` } },
    })).toMatchObject({ action: 'start' });

    expect(runPlan({
      files: [i3Path],
      file_additions: { [i3Path]: 5 },
    }, {
      review_i3_paths: [i3Path],
      owners: [owner(i3Path, null)],
      issue_bodies: { '10': { status: 'observed', body: `## Out of scope\n- \`${i3Path}\`` } },
    })).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  }

  // Formatted exclusion headings and negative boundary bullets never authorize high-risk paths.
  for (const excludedBody of [
    '## **Out of scope**\n- `deploy/sql/.gitkeep`',
    '## Out of scope / 不做\n- `deploy/sql/.gitkeep`',
    '## Boundaries\n- Do not change: `deploy/sql/.gitkeep`\n- 禁止修改：`deploy/sql/.gitkeep`',
  ]) {
    expect(runPlan({
      files: ['deploy/sql/.gitkeep'],
      file_additions: { 'deploy/sql/.gitkeep': 1 },
    }, {
      owners: [owner('deploy/sql/.gitkeep', null)],
      issue_bodies: { '10': { status: 'observed', body: excludedBody } },
    })).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  }

  // A negated comment and a rename of an unlisted high-risk source both leave growth blocked.
  expect(runPlan({
    files: ['src/effects/terminal/runtime-closeout.ts', 'deploy/sql/.gitkeep'],
    file_additions: { 'src/effects/terminal/runtime-closeout.ts': 10, 'deploy/sql/.gitkeep': 1 },
  }, {
    owners: [
      owner('src/effects/terminal/runtime-closeout.ts', 'capability.runtime-harness.task-agent-host'),
      owner('deploy/sql/.gitkeep', 'capability.organization.board'),
    ],
  }, page(comment('Joint decision (orchestrator + gatekeeper): approve src/effects/terminal/runtime-closeout.ts; do not add `deploy/sql/.gitkeep`.')))).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  expect(runPlan({
    files: ['docs/retired-migrations/.gitkeep'],
    rename_sources: ['deploy/sql/.gitkeep'],
    file_additions: { 'docs/retired-migrations/.gitkeep': 1 },
  }, {
    owners: [owner('docs/retired-migrations/.gitkeep', null), owner('deploy/sql/.gitkeep', null)],
  })).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  // Non-final `Refs #n`-only PR binds high-risk scope to referenced issue (excluding parent #1).
  const refIssueBody = '## Do\nUpdate `deploy/sql/.gitkeep`.\n## Acceptance\n- Must finish later.';
  expect(runPlan({
    closes: [],
    refs: [1, 10],
    body: 'Refs #1\nRefs #10\n## Goal\nNon-final slot.',
    files: ['deploy/sql/.gitkeep'],
    file_additions: { 'deploy/sql/.gitkeep': 5 },
  }, {
    owners: [owner('deploy/sql/.gitkeep', 'capability.organization.board')],
    issue_bodies: { '10': { status: 'observed', body: refIssueBody } },
  })).toMatchObject({ action: 'start' });

  // A PR closing #10 while referencing unrelated `Refs #1498` keeps high-risk scope tied only to #10.
  const unrelatedRefBodies = {
    '10': { status: 'observed' as const, body: '## Goal\nBoard fix.' },
    '1498': { status: 'observed' as const, body: '## Do\nAllow `deploy/sql/.gitkeep`.' },
  };
  expect(runPlan({
    closes: [10],
    refs: [1498],
    body: 'Closes #10\nRefs #1498\n## Goal\nClose #10 only.',
    files: ['deploy/sql/.gitkeep'],
    file_additions: { 'deploy/sql/.gitkeep': 5 },
  }, {
    owners: [owner('deploy/sql/.gitkeep', 'capability.organization.board')],
    issue_bodies: unrelatedRefBodies,
  })).toMatchObject({ action: 'skip', reason: 'scope_growth' });
});

test('readGhPullRequestBody and readGhIssueBody normalize null REST bodies to empty strings and reject missing or malformed bodies', () => {
  const withPayload = (payload: unknown) => ({
    repo_root: '/tmp/unused',
    gh_runner: () => ({ status: 0, stdout: JSON.stringify(payload), stderr: '' }),
  });

  expect(readGhPullRequestBody(withPayload({ body: null }), 42)).toEqual({ status: 'observed', text: '' });
  expect(readGhPullRequestBody(withPayload({ body: 'Closes #10' }), 42)).toEqual({ status: 'observed', text: 'Closes #10' });
  expect(readGhPullRequestBody(withPayload({}), 42)).toMatchObject({ status: 'unavailable' });
  expect(readGhPullRequestBody(withPayload({ body: 123 }), 42)).toMatchObject({ status: 'unavailable' });

  expect(readGhIssueBody(withPayload({ title: 'Empty issue', body: null }), 10)).toEqual({ status: 'observed', issue: 10, title: 'Empty issue', body: '' });
  expect(readGhIssueBody(withPayload({ title: 'Filled', body: 'Details' }), 10)).toEqual({ status: 'observed', issue: 10, title: 'Filled', body: 'Details' });
  expect(readGhIssueBody(withPayload({ title: 'Missing' }), 10)).toMatchObject({ status: 'unavailable', issue: 10 });
  expect(readGhIssueBody(withPayload({ title: 'Bad', body: ['nope'] }), 10)).toMatchObject({ status: 'unavailable', issue: 10 });
});

test('redactReviewInputText and renderReviewInputDocument enforce narrowed #4213 secret-patterns hardening without truncating Markdown Acceptance sections', () => {
  const proseDoc = [
    'Set `PASSWORD=` locally before testing.',
    'Set ``PASSWORD=`` and `PASSWORD= ` locally too.',
    'Run `bun run check:type` and check `NODE_ENV=test`.',
    'const value = useEnv ? process.env["PASSWORD"] : "" // Leave empty',
    'if (process.env["PASSWORD"] === undefined) return;',
    'if os.environ["PASSWORD"] == "": pass',
    '',
    '    const PASSWORD = ""',
    '      + ""',
    '',
    '- Restart',
    '+ Enable logging; keep defaults',
    '+ "quoted text"',
    '+ `bun run check:type`',
    'curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status',
    '',
    '## Acceptance',
    '`bun run check:type`',
  ].join('\n');
  const redactedProse = redactReviewInputText(proseDoc);
  expect(redactedProse).toContain('Set ``PASSWORD=`` [REDACTED]');
  expect(redactedProse).toContain('Run `bun run check:type` and check `NODE_ENV=test`.');
  expect(redactedProse).toContain('process.env["PASSWORD"] : ""');
  expect(redactedProse).toContain('- Restart');
  expect(redactedProse).toContain('+ Enable logging; keep defaults');
  expect(redactedProse).toContain('+ "quoted text"');
  expect(redactedProse).toContain('curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status');
  expect(redactedProse).toContain('## Acceptance\n`bun run check:type`');

  const secretBody = [
    'Use `PASSWORD=`**demo_sec_review** and `PASSWORD="a"`demo_sec_review',
    'PASSWORD=prefix\\\r\ndemo_sec_review',
    'PASS\\\nWORD=demo_sec_review',
    'os.environ["PASSWORD"] = "demo_sec_review"',
    "process.env['PASSWORD'] = 'demo_sec_review'",
    "PASSWORD = (\n  'prefix'\n  'demo_sec_review'\n)",
    'PASSWORD = ""\n  + "ghp_abcdef1234567890demo_sec_review"',
    'API_TOKEN = "ghp_"\n  + "abcdef1234567890demo_sec_review"',
    'curl --proxy-\\\nuser $(printf %s u:demo_sec_review) https://svc.example/',
    'curl $(curl --user $(printf %s user:demo_sec_review) ...) https://b.example/',
    'curl $(echo --user admin:demo_sec_review) https://x',
    'curl $( --user admin:demo_sec_review https://x',
    "curl '--user'=$(printf %s user:demo_sec_review) https://svc.example/",
    `curl $(echo x) -d 'curl --user user:demo_sec_review https://a' https://b`,
    `curl -${'v'.repeat(128)}u user:demo_sec_review https://svc.example/`,
    '',
    '## Acceptance',
    '`bun run check:type`',
  ].join('\n');
  expect(redactReviewInputText(secretBody)).not.toContain('demo_sec_review');
  expect(redactReviewInputText(secretBody)).toContain('## Acceptance\n`bun run check:type`');

  const rendered = renderReviewInputDocument({
    pr: 4227,
    round: 1,
    head_sha: SHA,
    closed_issues: [4213],
    issue_reads: [{ status: 'observed', issue: 4213, title: 'Harden secret-patterns', body: `${proseDoc}\n\n${secretBody}` }],
    pr_body: { status: 'observed', text: `${proseDoc}\n\n${secretBody}` },
    required_check: { status: 'success', completed_at: '', contexts: [] },
  });
  expect(rendered).not.toContain('demo_sec_review');
  expect(rendered).toContain('## Acceptance\n`bun run check:type`');
  expect(rendered).toContain('curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status');

  // Unterminated triple-quoted values fail closed through EOF (or the next digest boundary).
  expect(redactReviewInputText('PASSWORD = """\ndemo_sec_eof')).toBe('PASSWORD = [REDACTED]');
  expect(redactReviewInputText("PASSWORD = '''\ndemo_sec_eof")).toBe('PASSWORD = [REDACTED]');
  expect(redactReviewInputText('PASSWORD = """\ndemo_sec_eof\n   Recommendation: ok')).toBe('PASSWORD = [REDACTED]\n   Recommendation: ok');

  // Round-1 gatekeeper P1 regressions: shell-quoted backticks, attached `//` suffix, and structured JS RHS continuations.
  for (const [label, body, checkAccept] of [
    ['inline-backtick-boundary whole value', "```sh\nprintf '%s' '`'; SAMPLE_PASSWORD=` printf %s demo_sec_r2`\n```\n\n## Acceptance\nVerify startup.", true],
    ['inline-backtick-boundary quoted prefix', "```sh\nprintf '%s' '`'; SAMPLE_PASSWORD=\"a\"` printf %s demo_sec_r2`\n```\n\n## Acceptance\nVerify startup.", true],
    ['shell-slash-suffix', '```sh\nexport SAMPLE_PASSWORD="prefix""part"//demo_sec_r2\n```', false],
    ['shell-continuation-comment', '```sh\nexport SAMPLE_CREDENTIALS="prefix""part".path\\\n//demo_sec_r2\n```', false],
    ['operator-adjacent-comment-continuation paren', '```js\nconst PASSWORD = ("a")+//\n  "demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
    ['operator-adjacent-comment-continuation string', '```js\nconst PASSWORD = "a"+//\n  "demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
    ['structured-rhs-continuation .concat', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  .concat("demo_sec_r2");\n```\n\n## Acceptance\nVerify startup.', true],
    ['structured-rhs-continuation + array/call/comment/logical/ternary', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n\n  // join\n  + getSecret("demo_sec_r2")\n  || ["demo_sec_r2"].join("");\n```\n\n## Acceptance\nVerify startup.', true],
  ] as const) {
    const rText = redactReviewInputText(body);
    const rDoc = renderReviewInputDocument({
      pr: 4227,
      round: 2,
      head_sha: SHA,
      closed_issues: [4213],
      issue_reads: [{ status: 'observed', issue: 4213, title: label, body }],
      pr_body: { status: 'observed', text: body },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    expect(rText, label).not.toContain('demo_sec_r2');
    expect(rDoc, label).not.toContain('demo_sec_r2');
    if (checkAccept) {
      expect(rText, label).toContain('Verify startup.');
      expect(rDoc, label).toContain('Verify startup.');
    }
  }
  const nullishBody = '```js\nconst SAMPLE_PASSWORD = "prefix"\n  ?? "demo_sec_r2"\ninitApp()\nrunChecks()\n```\n\n## Acceptance\nVerify startup.';
  const nullishText = redactReviewInputText(nullishBody);
  expect(nullishText).not.toContain('demo_sec_r2');
  expect(nullishText).toContain('initApp()\nrunChecks()\n```');
  expect(nullishText).toContain('Verify startup.');

  // PR #4228 P1-multiline-redaction-crosses-markdown-fences: unfinished in-fence constructs never consume Acceptance or PR Body sections.
  const prTail = 'Finish with `)` and `"`.\n\nVerification completed locally.';
  for (const [label, issueBody] of [
    ['balanced paren in python fence', '## Do\n```python\nPASSWORD = (\n```\n\n## Acceptance\nRun the smoke test.'],
    ['leading + paren in fence', '## Do\n```python\nPASSWORD = "a"\n  + (\n  "demo_fence_sec"\n```\n\n## Acceptance\nRun the smoke test.'],
    ['js method continuation unclosed quote', '## Do\n```js\nconst PASSWORD = "a" + "b"\n  .concat("demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ['shell assignment $() in fence', '## Do\n```sh\nPASSWORD=$(echo demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ['curl separated --user $( in fence', '## Do\n```sh\ncurl --user $(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ['curl inline --user=$( in fence', '## Do\n```sh\ncurl --user=$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ['curl short -u$( in fence', '## Do\n```sh\ncurl -u$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ["curl quoted '--user'=$( in fence", "## Do\n```sh\ncurl '--user'=$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test."],
    ['curl double-quoted "$( in fence', '## Do\n```sh\ncurl --user "$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.'],
    ['curl backtick \\ before closing ```', '## Do\n```sh\ncurl --user `echo demo_fence_sec \\\n```\n\n## Acceptance\nRun the smoke test.'],
  ] as const) {
    const pkt = renderReviewInputDocument({
      pr: 4228,
      round: 2,
      head_sha: SHA,
      closed_issues: [4213],
      issue_reads: [{ status: 'observed', issue: 4213, title: label, body: issueBody }],
      pr_body: { status: 'observed', text: prTail },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    expect(pkt, label).not.toContain('demo_fence_sec');
    expect(pkt, label).toContain('\n```\n');
    expect(pkt, label).toContain('Run the smoke test.');
    expect(pkt, label).toContain('## 2. PR Body');
    expect(pkt, label).toContain('Verification completed locally.');
  }
  // Tab-indented / 4-space inner `~~~` does not close a 0-indent fence; 4-space list-nested fences stay tracked.
  for (const [label, body, expectedKeep] of [
    ['tab-indented ~~~ inside curl password', "~~~sh\ncurl --user 'user:prefix\n\t~~~\nfixture_value' https://example.invalid\n~~~", 'https://example.invalid'],
    ['4-space ~~~ inside 0-indent curl password', "~~~sh\ncurl --user 'user:prefix\n    ~~~\nfixture_value' https://example.invalid\n~~~", 'https://example.invalid'],
    ['4-space list-nested js fence fallback', '## Do\n- Config example:\n\n    ```js\n    PASSWORD = "base"\n      || "fixture_value"\n    ```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
  ] as const) {
    const pkt = renderReviewInputDocument({
      pr: 4229,
      round: 1,
      head_sha: SHA,
      closed_issues: [4213],
      issue_reads: [{ status: 'observed', issue: 4213, title: label, body }],
      pr_body: { status: 'observed', text: body },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    expect(pkt, label).not.toContain('fixture_value');
    expect(pkt, label).toContain(expectedKeep);
  }
  // Empty inline-code assignment followed by an HTML comment never skips scanning credentials inside the comment.
  for (const [label, body] of [
    ['inline empty assignment + secret in HTML comment', '## Do\nSet `PASSWORD=`<!-- API_KEY=fixture_value -->\n\n## Acceptance\nRun the smoke test.'],
    ['inline empty assignment + secret in HTML comment with tail', '## Do\nSet `PASSWORD=`<!-- API_KEY=fixture_value --> tail\n\n## Acceptance\nRun the smoke test.'],
    ['inline empty assignment + multiline secret in HTML comment', '## Do\nSet `PASSWORD=`<!--\nAPI_KEY=fixture_value\n-->\n\n## Acceptance\nRun the smoke test.'],
  ] as const) {
    expect(redactReviewInputText(body), label).not.toContain('fixture_value');
    const pkt = renderReviewInputDocument({
      pr: 4229,
      round: 1,
      head_sha: SHA,
      closed_issues: [4213],
      issue_reads: [{ status: 'observed', issue: 4213, title: label, body }],
      pr_body: { status: 'observed', text: body },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    expect(pkt, label).not.toContain('fixture_value');
    expect(pkt, label).toContain('Run the smoke test.');
  }
  expect(redactReviewInputText('Set `PASSWORD=`<!-- note -->\n## Acceptance\n`bun run check:type`'))
    .toBe('Set `PASSWORD=`<!-- note -->\n## Acceptance\n`bun run check:type`');

  // PR #4229 Round-1 P1 regressions: container-relative fence indent, word-attached shell single quotes, JS context gate for shell suffixes, fence-bounded quoted assignments/continuations, and fail-closed inline empty-value detection.
  for (const [label, body, keep] of [
    ['2-space root ~~~sh ignores 4-space inner ~~~', "## Do\nExample\n\n  ~~~sh\n  curl --user 'u:prefix\n    ~~~\n  fixture_value' https://example.invalid\n  ~~~\n\n## Acceptance\nRun the smoke test.", 'https://example.invalid'],
    ['4-space indented code block not a fence opener', "## Do\nIndented example:\n\n    ~~~sh\n    curl --user 'u:prefix\n    ~~~\n    fixture_value' https://example.invalid\n\n## Acceptance\nRun the smoke test.", 'https://example.invalid'],
    ['word-attached shell single-quoted backtick', "## Do\nprintf '%s' x'`'; PASSWORD=` printf %s fixture_value`\n\n## Acceptance\nRun the smoke test.", 'Run the smoke test.'],
    ['word-attached shell quote + quoted prefix', "## Do\nprintf '%s' x'`'; PASSWORD=\"prefix\"` printf %s fixture_value`\n\n## Acceptance\nRun the smoke test.", 'Run the smoke test.'],
    ['blockquoted fence word-attached shell quote', "## Do\n> ```sh\n> printf '%s' x'`'; PASSWORD=` printf %s fixture_value`\n> ```\n\n## Acceptance\nRun the smoke test.", 'Run the smoke test.'],
    ['sh fence escaped semicolon suffix', '## Do\n```sh\nPASSWORD="prefix".segment\\;fixture_value\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['python subscript # comment stays in fence', '## Do\n```python\nos.environ["PASSWORD"] = "fixture_value"  # local test account\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['python prefixed r literal # comment stays in fence', '## Do\n```python\nPASSWORD = r"fixture_value"  # local test account\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['js subscript // comment stays in fence', '## Do\n```js\nprocess.env["PASSWORD"] = "fixture_value" // local test account\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['js subscript /* */ comment stays in fence', '## Do\n```js\nprocess.env["PASSWORD"] = "fixture_value" /* local test account */\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['split shell key # comment stays in fence', '## Do\n```sh\nPASS\\\nWORD="fixture_value"  # local test account\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['unclosed sh backslash quote LF stays in fence', '## Do\n```sh\nPASSWORD="fixture_value\\\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['unclosed sh backslash quote CRLF stays in fence', '## Do\r\n```sh\r\nPASSWORD="fixture_value\\\r\n```\r\n\r\n## Acceptance\r\nRun the smoke test.', 'Run the smoke test.'],
    ['double-backtick inline empty assignment value', '## Do\nSet ``PASSWORD=`` fixture_value\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['double-backtick inline empty before multiline PASSPHRASE', '## Do\nSet ``PASSWORD=`` and set PASSPHRASE="line1_val\nfixture_value"\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['double-backtick inline empty before multiline curl', "## Do\nSet ``PASSWORD=`` and run curl --user 'u:line1_val\nfixture_value' https://example.invalid\n\n## Acceptance\nRun the smoke test.", 'Run the smoke test.'],
    ['sh fence next-line .concat continuation', '## Do\n```sh\nPASSWORD = "prefix"\n  .concat("fixture_value")\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['bash fence next-line || continuation', '## Do\n```bash\nPASSWORD = "prefix"\n  || "fixture_value"\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['console fence next-line ?? continuation', '## Do\n```console\nPASSWORD = "prefix"\n  ?? "fixture_value"\n```\n\n## Acceptance\nRun the smoke test.', 'Run the smoke test.'],
    ['sh fence node heredoc || continuation', "## Do\n```sh\nnode <<'JS'\nconst PASSWORD = \"\"\n  || \"fixture_value\";\nJS\n```\n\n## Acceptance\nRun the smoke test.", 'Run the smoke test.'],
  ] as const) {
    const pkt = renderReviewInputDocument({
      pr: 4229,
      round: 2,
      head_sha: SHA,
      closed_issues: [4213],
      issue_reads: [{ status: 'observed', issue: 4213, title: label, body }],
      pr_body: { status: 'observed', text: 'Verification completed locally.' },
      required_check: { status: 'success', completed_at: '', contexts: [] },
    });
    expect(pkt, label).not.toContain('fixture_value');
    expect(pkt, label).toContain(keep);
    expect(pkt, label).toContain('## 2. PR Body');
    expect(pkt, label).toContain('Verification completed locally.');
  }
  for (const inlineLine of ['Set `PASSWORD=` hunter2', 'Set ``PASSWORD=`` hunter2']) {
    expect(redactReviewInputText(inlineLine)).not.toContain('hunter2');
    expect(redactSeatTextLines(inlineLine)).toEqual([SEAT_TEXT_LINE_WITHHELD]);
  }
});

const cosignUrl = (id: number) => `https://github.com/o/r/pull/42#issuecomment-${id}`;
const cosignComment = (id: number, body: string, extra: Partial<BoardCommentV1> = {}): BoardCommentV1 =>
  ({ ...comment(body, cosignUrl(id)), author_login: 'owner', performed_via_github_app: null, ...extra });
const cosignFields = { head_sha: SHA, kind: 'scope_growth', decision: 'Include both paths.\nKeep the gate.', scope: ['src/b.ts', 'src/a.ts'], evidence: [cosignUrl(3), cosignUrl(2)] } as const;
const cosignProposalBody = serializeCosignProposal(cosignFields);
const jointDecision = 'Joint decision (orchestrator + gatekeeper)';
const cosignEvidence = [cosignComment(2, jointDecision + '\r\nReason: The type check needs both paths.'), cosignComment(3, 'Tests\r\npassed.')];
const cosignSource = (extra: Partial<CosignProposalSourceV1> = {}): CosignProposalSourceV1 => ({
  repository: 'o/r', repository_id: '101', pr: 42, head_sha: SHA, decision_url: cosignUrl(1), writer: () => true,
  page: page(cosignComment(1, cosignProposalBody), ...cosignEvidence, cosignComment(4, 'Unrelated.', { author_association: 'NONE' })), ...extra,
});
function cosignRefusal(source: CosignProposalSourceV1): string {
  try { resolveCosignProposal(source); } catch (error) {
    if (!(error instanceof CosignProposalError)) throw error;
    expect(error.message).toBe(`cosign proposal refused: ${error.code}`);
    expect(error.cause).toBeUndefined();
    return error.code;
  }
  return 'resolved';
}

test('only an author with observed repository write access can propose, cite or compete', () => {
  const reader = (login: string) => login === 'owner';
  expect(cosignRefusal(cosignSource({ writer: () => false }))).toBe('comment_write_access');
  expect(cosignRefusal(cosignSource({ writer: () => undefined }))).toBe('comment_write_access');
  const cited = page(cosignComment(1, cosignProposalBody), cosignEvidence[0]!, cosignComment(3, 'Tests\r\npassed.', { author_login: 'member' }));
  expect(cosignRefusal(cosignSource({ page: cited, writer: reader }))).toBe('comment_write_access');
  const rival = (login: string) => page(cosignComment(1, cosignProposalBody), ...cosignEvidence, cosignComment(5, cosignProposalBody, { author_login: login }));
  expect(cosignRefusal(cosignSource({ page: rival('member'), writer: login => login === 'owner' ? true : login === 'member' ? false : undefined }))).toBe('resolved');
  expect(cosignRefusal(cosignSource({ page: rival('unknown'), writer: login => login === 'owner' ? true : undefined }))).toBe('proposal_ambiguous');
  const chatter = page(cosignComment(1, cosignProposalBody), ...cosignEvidence, cosignComment(5, 'Looks good.', { author_login: 'chatter' }));
  expect(cosignRefusal(cosignSource({ page: chatter, writer: login => { if (login !== 'owner') throw new Error(login); return true; } }))).toBe('resolved');
});

test('seat scope replay accepts only the authenticated digest of the current proposal and never reads local evidence', () => {
  const { decision_url, ...source } = cosignSource();
  const { subject } = resolveCosignProposal({ ...source, decision_url });
  const subject_sha256 = cosignSubjectDigest(subject);
  const env = { HOME: process.env.HOME };
  const worktree = mock(() => ({ refusal: 'seat cannot replay locally' }));
  const input = { ...source, env, parent: 7, parent_repository: 'o/plans', worktree };
  const result = { kind: 'scope', subject_sha256 };
  const client = spyOn(mailbox, 'mailboxClientRequest').mockReturnValue({ ok: true, result });
  try {
    expect(readScopeCosign({ ...input, env: { ...env, [SEAT_ENV]: 'orchestrator' } })).toBeUndefined();
    expect(client).not.toHaveBeenCalled();
    takeSeatMailboxKey({ [SEAT_MAILBOX_KEY_ENV]: 'fixture-binding' });
    expect(readScopeCosign(input)).toEqual({ request: { subject }, answer: { verdict: 'COSIGNED' } });
    expect(client).toHaveBeenCalledExactlyOnceWith(env, 'fixture-binding', {
      op: 'board_cosign', action: 'scope', parent: 7, parent_repository: 'o/plans', pr: 42, decision_url, head_sha: SHA, subject_sha256,
    }, { timeoutMs: expect.any(Number) });

    const changed = page(cosignComment(1, cosignProposalBody), cosignEvidence[0]!, cosignComment(3, 'Updated.'));
    expect(readScopeCosign({ ...input, page: changed })).toBeUndefined();
    expect(client).toHaveBeenCalledTimes(2);
    for (const reply of [{ kind: 'unknown', subject_sha256 }, { ...result, extra: true }]) {
      client.mockReturnValue({ ok: true, result: reply });
      expect(readScopeCosign(input)).toBeUndefined();
    }
    client.mockReturnValue({ ok: false, error: 'mailbox_client_timeout' });
    expect(readScopeCosign(input)).toBeUndefined();
    expect(worktree).not.toHaveBeenCalled();
  } finally {
    takeSeatMailboxKey({});
    client.mockRestore();
  }
});

test('cosign proposal binds the whole proposal and evidence bodies, and any live drift voids the request', () => {
  const resolved = resolveCosignProposal(cosignSource());
  expect(resolved).toEqual({
    subject: {
      repository_id: '101', pr: 42, head_sha: SHA, kind: 'scope_growth', scope: ['src/a.ts', 'src/b.ts'],
      decision: { url: cosignUrl(1), body_sha256: cosignBodyDigest(cosignProposalBody) },
      evidence: cosignEvidence.map(({ url, body }) => ({ url, body_sha256: cosignBodyDigest(body) })),
    },
    decision_text: cosignFields.decision,
    evidence_text: cosignEvidence.map(({ url, body }) => ({ url, body })),
  });
  expect(resolveCosignProposal(cosignSource({ page: page(cosignComment(1, cosignProposalBody.replace('\n', '\r\n')), ...cosignEvidence) })).subject).toEqual(resolved.subject);

  const request = createCosignRequest({
    request_id: 'request-1', subject: resolved.subject, review: { mode: 'standalone' },
    initiator: { session_id: 'orch', harness: 'codex', actual_model: 'gpt-6.3-astra' },
  });
  const attest = (source: CosignProposalSourceV1) => attestCosign(request, resolveCosignProposal(source).subject, {
    signer: { session_id: 'gate', harness: 'claude', actual_model: 'claude-opus-4-6' }, matching_prompts: 1,
    answer: { protocol: 1, kind: 'repo-harness-cosign-answer', request_id: 'request-1', subject_sha256: request.subject_sha256, verdict: 'COSIGNED', reason: 'In scope.' },
  });
  expect(attest(cosignSource()).answer.verdict).toBe('COSIGNED');
  const edited = (change: Partial<Parameters<typeof serializeCosignProposal>[0]>, evidence = cosignEvidence, head_sha = SHA) =>
    cosignSource({ head_sha, page: page(cosignComment(1, serializeCosignProposal({ ...cosignFields, ...change })), ...evidence) });
  for (const [source, field] of [
    [edited({ decision: 'Include one path.' }), 'decision'],
    [edited({ scope: ['src/a.ts'] }), 'decision'],
    [edited({ kind: 'review_row_skip' }), 'kind'],
    [edited({ head_sha: OLD }, cosignEvidence, OLD), 'head_sha'],
    [edited({}, [cosignComment(2, jointDecision + ': The tests need both paths.'), cosignEvidence[1]!]), 'evidence'],
    [edited({}, [cosignEvidence[0]!, cosignComment(3, 'Tests failed.')]), 'evidence'],
  ] as const) expect(() => attest(source)).toThrow(`live subject changed at ${field}`);
});

test('only a cited joint decision with a reason satisfies the record requirement for each kind', () => {
  for (const kind of ['scope_growth', 'review_row_skip', 'invariant_residual'] as const) {
    const proposal = cosignComment(1, serializeCosignProposal({ ...cosignFields, kind, evidence: [cosignUrl(3)] }));
    for (const body of [
      'Tests passed.', jointDecision, jointDecision + ':  ', jointDecision + '\nReason:  \nSeat: orchestrator t1',
      'Please post ' + jointDecision + ': the tests need both paths.',
      // The marker of a release with an advisor seat no longer counts.
      'Joint decision (orchestrator + advisor): the tests need both paths.',
    ]) {
      const source = cosignSource({ page: page(proposal, cosignEvidence[0]!, cosignComment(3, body)) });
      expect(cosignRefusal(source)).toBe('joint_decision_required');
    }
  }
});

test('cosign proposal refuses drifted, deleted, ambiguous or unproven live comments with a fixed code', () => {
  const [typeCheck, tests] = cosignEvidence as [BoardCommentV1, BoardCommentV1];
  const proposal = cosignComment(1, cosignProposalBody);
  const thread = (...comments: BoardCommentV1[]) => cosignSource({ page: page(...comments) });
  for (const [name, source, code] of [
    ['truncated page', cosignSource({ page: { ...cosignSource().page, truncated: true } }), 'page_truncated'],
    ['moved head', cosignSource({ head_sha: OLD }), 'head_drift'],
    ['missing live head', cosignSource({ head_sha: undefined as unknown as string }), 'head_drift'],
    ['deleted proposal', thread(typeCheck, tests), 'comment_missing'],
    ['deleted evidence', thread(proposal, typeCheck), 'comment_missing'],
    ['joint decision posted later', thread(proposal, { ...typeCheck, created_at: '2026-11-10T00:00:00Z' }, tests), 'joint_decision_required'],
    ['repeated evidence entry', thread(proposal, typeCheck, tests, { ...tests, url: tests.url.replace('/pull/', '/issues/') }), 'comment_ambiguous'],
    ['second proposal on the head', thread(proposal, typeCheck, tests, cosignComment(5, cosignProposalBody)), 'proposal_ambiguous'],
    ['second proposal on an old head', thread(proposal, typeCheck, tests, cosignComment(5, serializeCosignProposal({ ...cosignFields, head_sha: OLD }))), 'resolved'],
    ['second proposal without write access', thread(proposal, typeCheck, tests, cosignComment(5, cosignProposalBody, { author_association: 'CONTRIBUTOR' })), 'resolved'],
    ['second proposal from the cloud', thread(proposal, typeCheck, tests, cosignComment(5, cosignProposalBody, { performed_via_github_app: { slug: 'claude' } })), 'resolved'],
    ['another repository', cosignSource({ repository: 'o/other' }), 'comment_reference_invalid'],
    ['another pull request', cosignSource({ pr: 43 }), 'comment_reference_invalid'],
    ['alias URL', cosignSource({ decision_url: proposal.url.replace('/pull/', '/issues/') }), 'comment_reference_invalid'],
    ['invalid repository ID', cosignSource({ repository_id: 'o/r' }), 'subject_invalid'],
    ['ordinary comment', cosignSource({ decision_url: typeCheck.url }), 'proposal_malformed'],
  ] as const) expect(cosignRefusal(source), name).toBe(code);
  for (const [extra, code] of [
    [{ author_association: 'CONTRIBUTOR' }, 'comment_write_access'],
    [{ performed_via_github_app: undefined }, 'comment_provenance_unobserved'],
    [{ performed_via_github_app: { slug: 'claude' } }, 'comment_cloud_origin'],
  ] as const) {
    expect(cosignRefusal(thread({ ...proposal, ...extra }, typeCheck, tests))).toBe(code);
    expect(cosignRefusal(thread(proposal, { ...typeCheck, ...extra }, tests))).toBe(code);
    expect(cosignRefusal(thread(proposal, typeCheck, { ...tests, ...extra }))).toBe(code);
  }
});

test('cosign proposal accepts only one strict JSON object and leaves subject rules to the core validator', () => {
  const refusal = (body: string) => cosignRefusal(cosignSource({ page: page(cosignComment(1, body), ...cosignEvidence) }));
  const header = 'repo-harness cosign proposal\n';
  const json = JSON.stringify(cosignFields);
  const { head_sha: _head, ...withoutHead } = cosignFields;
  const changed = (change: object) => header + JSON.stringify({ ...cosignFields, ...change });
  for (const body of [
    json, ` ${header}${json}`, `repo-harness cosign proposal \n${json}`, `${header}${json}\nApproved.`, `${header}{"secret`, `${header}null`,
    `${header}${json.replace('{', `{"head_sha":"${OLD}",`)}`, header + JSON.stringify(withoutHead), changed({ approved: true }),
    changed({ decision: '' }), changed({ decision: ' padded' }), changed({ decision: 'nul\0' }), changed({ decision: 'x'.repeat(4097) }), changed({ evidence: cosignUrl(2) }),
  ]) expect(refusal(body), body.slice(0, 80)).toBe('proposal_malformed');
  for (const change of [{ kind: 'approval' }, { scope: [] }, { scope: ['src/a.ts', 'src/a.ts'] }, { evidence: [] }, { evidence: [cosignUrl(2), cosignUrl(2)] }, { evidence: [cosignUrl(1)] }]) {
    expect(refusal(changed(change)), JSON.stringify(change)).toBe('subject_invalid');
  }
  expect(refusal(changed({ evidence: ['https://github.com/o/r/pull/42'] }))).toBe('comment_reference_invalid');
  expect(() => serializeCosignProposal({ ...cosignFields, decision: ' ' })).toThrow(CosignProposalError);
});
