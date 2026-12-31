import { ISSUE_FLOW_LIVE_WORKER_LIMIT, ISSUE_FLOW_WORKER_LIMIT, isBusySeat, parentWorkerCounts, type SeatBusyInput } from './desk';
import { readParkedItem } from '../merge-hold';
import { PLAN_BLOCK_KIND, PLAN_BLOCK_PROTOCOL, PLAN_COMMENT_HEADER, PlanBlockError, boardPlanBlock, canonicalSubjectKey, decodePlanBlock, planOrderUnits, type PlanBlockV3 } from '../plan-block';
import { activeCloudIssueClaim } from '../protocol-comments';
import type { QuotaAccount } from './quota';
import { tierOf, type BoardTier } from '../tier';
import { effectiveSeatConfig, namedSeatBlock, seatAccount, selectSeatRoute, type RunningWorkersByAccount, type SeatAccountQuotas, type SeatModelCheck, type SeatRouteOptions } from './seat-routing';
import { ROUTING_CLASSES, isWorkerSeat, type RoutingClass, type SeatConfigV1, type SeatId, type SeatsConfigV1, type WorkerSeatId } from '../seats-settings';
import { closedClaimUrls, commentId, field, issueClaim, newestProtocolComment, protocolComments, type BoardCommentPageV1, type BoardCommentV1, type BoardParentReadV1, type BoardSubIssueReadV1, type IssueClaimV1 } from '../source';

/** Dispatch (#2004): which sub-issues are ready and which seat each one gets. Planning writes nothing. */
const CLAIM_HEADER = 'repo-harness issue claim';

/** An issue states its task class by one `route:<class>` label. */
export const ROUTE_LABEL_PREFIX = 'route:';
/** Work that touches credentials never goes to a Pi seat, which runs without a sandbox. */
export const CREDENTIALS_LABEL = 'touches:credentials';

export class DispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispatchError';
  }
}

/** No route list has a seat: the setup did not sort the models yet. The product has no default route. */
export class SeatTiersMissingError extends DispatchError {
  readonly code = 'seat_tiers_not_configured';
  constructor() {
    super('seats.routing has no worker seat, so there is nothing to dispatch to. Read the usable models with rh seats pool --json, sort them into deep, normal, fast and frontend, and write them with rh seats tiers --file <json>.');
    this.name = this.code;
  }
}

/** `--seat` and `--reason`: the caller starts this seat in place of the selected one. */
export interface DispatchSeatChoiceV1 {
  readonly seat: WorkerSeatId;
  readonly reason: string;
}

export type DispatchSkipReason = 'not_sub_issue' | 'closed' | 'held' | 'parked' | 'blocked' | 'claimed' | 'kind_label_invalid' | 'tier_invalid' | 'tier_mixed' | 'route_conflict' | 'no_route' | 'over_limit';

export type DispatchDecisionV1 =
  | {
    readonly issue: number;
    readonly action: 'dispatch';
    readonly title: string;
    readonly route_class: RoutingClass;
    readonly tier?: BoardTier | null;
    readonly modules?: readonly string[];
    readonly credentials: boolean;
    readonly seat: WorkerSeatId;
    readonly route_line: string;
    /** Set when the caller named the seat: the seat that the selection returned, and why the caller took another one. */
    readonly choice?: { readonly selected: WorkerSeatId | null; readonly reason: string };
  }
  | { readonly issue: number; readonly action: 'skip'; readonly reason: DispatchSkipReason; readonly detail: string };

/** A live terminal with its hc status and raw labels, as the board host reads it. */
export interface DispatchTerminalV1 extends SeatBusyInput {
  readonly state: 'live' | 'finished';
  readonly labels: { readonly seat?: string; readonly issue?: string; readonly parent?: string };
}

export interface DispatchInputV1 {
  readonly parent: BoardParentReadV1;
  readonly terminals: readonly DispatchTerminalV1[];
  readonly seats: SeatsConfigV1;
  readonly quota: SeatAccountQuotas;
  readonly modelBlock?: SeatModelCheck;
  /** `--issues`: the member set of one plan unit; absent dispatches every unit of the plan. */
  readonly bundle?: readonly number[];
  /** Only with `bundle`: one unit, one named seat. */
  readonly choice?: DispatchSeatChoiceV1;
  /** Allow the selected bundle to start before its unparked blockers close. */
  readonly earlyStart?: boolean;
  /** Read the full thread when the parent snapshot cannot establish an issue's park state. */
  readonly readIssueThread?: (repository: string, number: number) => BoardCommentPageV1;
}

export interface DispatchPlanV1 {
  readonly plan: PlanBlockV3;
  readonly plan_comment_url?: string | null;
  /** The `--issues` set of the input. Its decisions follow the order of its plan unit. */
  readonly bundle: readonly number[] | null;
  /** The ready units in plan order, each its open members: one seat, one worktree and one pull request for each. */
  readonly units: readonly (readonly number[])[];
  /** Live worker seats that carry this parent's label before this dispatch. */
  readonly live_workers: number;
  readonly coordinator: string | null;
  readonly parent_comments_truncated: boolean;
  readonly decisions: readonly DispatchDecisionV1[];
}

export function dispatchPlanComment(parent: BoardParentReadV1): BoardCommentV1 | null {
  return newestProtocolComment(parent.parent.comments, PLAN_COMMENT_HEADER);
}

function planCommentOf(parent: BoardParentReadV1): { readonly comment: BoardCommentV1 | null; readonly plan: PlanBlockV3 } {
  const comment = dispatchPlanComment(parent);
  if (comment === null) {
    if (parent.parent.comments.truncated) {
      throw new DispatchError(`#${parent.parent.number} has no plan comment in the comments that were read`);
    }
    const mergeOrder = Object.freeze([...new Set(parent.sub_issues.map(issue => issue.number))].sort((a, b) => a - b));
    return {
      comment: null,
      plan: Object.freeze({
        protocol: PLAN_BLOCK_PROTOCOL,
        kind: PLAN_BLOCK_KIND,
        merge_order: mergeOrder,
        holds: Object.freeze([]),
        seat_limits: Object.freeze({ worker: ISSUE_FLOW_WORKER_LIMIT }),
      }),
    };
  }
  try {
    const repository = parent.repository.name_with_owner;
    return { comment, plan: boardPlanBlock(decodePlanBlock(comment.body), parent.parent_repository ?? repository, repository) };
  } catch (error) {
    if (error instanceof PlanBlockError) throw new DispatchError(error.message);
    throw error;
  }
}

function claimOrder(a: BoardCommentV1, b: BoardCommentV1): number {
  const time = a.created_at.localeCompare(b.created_at);
  if (time !== 0) return time;
  const aId = commentId(a.url) ?? a.url;
  const bId = commentId(b.url) ?? b.url;
  return aId.length - bId.length || aId.localeCompare(bId);
}

/** Claimed: the newest claim is active, or the comments are cut and a claim cannot be ruled out. */
function claimHolder(claim: IssueClaimV1): string | null {
  if (claim.status === 'unknown') return 'older comments were not read, so a claim cannot be ruled out';
  return claim.status === 'active' ? `active claim ${claim.url}` : null;
}

/** The one route class that the labels name, or the reason that they do not. */
function routeClass(labels: readonly string[]): { readonly kind: RoutingClass } | { readonly error: string } {
  const names = labels.filter(label => label.startsWith(ROUTE_LABEL_PREFIX)).map(label => label.slice(ROUTE_LABEL_PREFIX.length));
  if (names.length !== 1) return { error: names.length === 0 ? 'the issue has no route label' : `the issue has several route labels: ${names.join(', ')}` };
  const kind = ROUTING_CLASSES.find(candidate => candidate === names[0]);
  return kind === undefined ? { error: `${names[0]} is not a route class (${ROUTING_CLASSES.join(', ')})` } : { kind };
}

/** `--issues` that is not the member set of one plan unit: the plan block is the only authority for bundle membership. */
const NOT_A_PLAN_UNIT = 'not a plan unit; post the plan again with rh board post plan';

const TIERS = ['deep', 'normal', 'fast'] as const satisfies readonly RoutingClass[];

/** The route class of a bundle unit: frontend only with frontend, otherwise the hardest tier of the members. */
export function bundleRouteClass(classes: readonly RoutingClass[]): { readonly kind: RoutingClass } | { readonly error: string } {
  if (classes.every(kind => kind === 'frontend')) return { kind: 'frontend' };
  if (classes.includes('frontend')) return { error: 'cannot mix frontend and non-frontend route classes in one bundle' };
  return { kind: TIERS.find(tier => classes.includes(tier))! };
}

/** Work that touches credentials never goes to a Pi seat. */
export const dispatchSeatAllowed = (credentials: boolean): NonNullable<SeatRouteOptions['allow']> =>
  (_id: SeatId, seat: SeatConfigV1) => !credentials || seat.runtime !== 'pi';

type Failure = { readonly reason: DispatchSkipReason; readonly detail: string };

function earlyStartBlockerFailure(
  blockers: BoardSubIssueReadV1['blocked_by'],
  issueThread: (number: number, repository?: string) => BoardCommentPageV1 | undefined,
): Failure | null {
  for (const { number, repository } of blockers) {
    const name = `${repository ?? ''}#${number}`;
    const page = issueThread(number, repository);
    if (page === undefined) return { reason: 'blocked', detail: `could not determine whether blocker ${name} is parked` };
    if (readParkedItem('issue', number, page) !== null) return { reason: 'blocked', detail: `blocked by parked issue ${name}` };
  }
  return null;
}

const CLOSED: Failure = { reason: 'closed', detail: 'the issue is closed' };
/** One member of a unit after the per-issue checks. */
type CheckedMember =
  | { readonly number: number; readonly closed: true }
  | { readonly number: number; readonly failure: Failure }
  | { readonly number: number; readonly issue: BoardSubIssueReadV1; readonly kind: RoutingClass };

/** The tier guard of a bundle unit: every present tier label is valid, unlabeled defaults to low, and High never shares a unit with a lower tier. */
function unitTierFailure(members: readonly { readonly issue: BoardSubIssueReadV1 }[]): Failure | null {
  const tiers: { readonly number: number; readonly tier: BoardTier; readonly labeled: boolean }[] = [];
  for (const { issue } of members) {
    const unknown = issue.labels.filter(label => label.startsWith('tier:') && label !== 'tier:low' && label !== 'tier:medium' && label !== 'tier:high');
    if (unknown.length > 0) {
      return { reason: 'tier_invalid', detail: `#${issue.number}: unknown tier label ${unknown.join(', ')}` };
    }
    let tier: BoardTier | null;
    try {
      tier = tierOf(issue.labels);
    } catch (error) {
      return { reason: 'tier_invalid', detail: `#${issue.number}: ${(error as Error).message}` };
    }
    tiers.push({ number: issue.number, tier: tier ?? 'low', labeled: tier !== null });
  }
  const high = tiers.find(entry => entry.tier === 'high');
  const lower = tiers.find(entry => entry.tier !== 'high');
  return high !== undefined && lower !== undefined
    ? {
      reason: 'tier_mixed',
      detail: `#${high.number} is tier:high and #${lower.number} is ${lower.labeled ? `tier:${lower.tier}` : 'unlabeled (low)'}; a High unit holds only High issues`,
    }
    : null;
}

/** Busy workers for each account: the live terminals, and the seats that this run started after it read the terminals. */
export function runningWorkersByAccount(
  terminals: readonly DispatchTerminalV1[],
  startedSeats: readonly WorkerSeatId[],
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
): Partial<Record<QuotaAccount, number>> {
  const counts: Partial<Record<QuotaAccount, number>> = {};
  const busy = terminals.flatMap(terminal => (terminal.state === 'live' && isBusySeat(terminal) && terminal.labels.seat !== undefined ? [terminal.labels.seat] : []));
  for (const seatId of [...busy, ...startedSeats]) {
    if (!isWorkerSeat(seatId)) continue;
    const seat = effectiveSeatConfig(seatId, seats, quota);
    const account = seat === null ? null : seatAccount(seat);
    if (account !== null) counts[account] = (counts[account] ?? 0) + 1;
  }
  return counts;
}

function issueModules(labels: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(
    labels
      .filter(label => label.startsWith('module:'))
      .map(label => label.slice('module:'.length).trim())
      .filter(Boolean),
  )].sort());
}

function issueTier(labels: readonly string[]): BoardTier | null {
  try {
    return tierOf(labels);
  } catch {
    return null;
  }
}

/** The words of the refusal of a dispatch without a coordinator; the PM chat posts its claim on them. */
export const NO_COORDINATOR_CLAIM = 'has no active coordinator claim';

export function missingDispatchCoordinator(plan: DispatchPlanV1): boolean {
  return plan.coordinator === null && plan.decisions.some(decision => decision.action === 'dispatch');
}

export type NextDispatchV1 =
  | { readonly parent: number; readonly unit: readonly number[] }
  | { readonly parent: number; readonly unit: null; readonly reason: DispatchSkipReason | 'plan_absent' | 'plan_unavailable' | 'no_coordinator' | 'no_eligible_unit' };

/** Only a recorded plan can supply a next unit. Dispatch itself also supports parents without a plan. */
export function nextDispatchUnit(parent: number, plan: DispatchPlanV1): NextDispatchV1 {
  if (plan.plan_comment_url == null) return { parent, unit: null, reason: 'plan_absent' };
  if (missingDispatchCoordinator(plan)) return { parent, unit: null, reason: 'no_coordinator' };
  const unit = plan.units[0];
  if (unit !== undefined) return { parent, unit };
  const skipped = plan.decisions.find(entry => entry.action === 'skip' && entry.reason !== 'closed');
  return { parent, unit: null, reason: skipped?.action === 'skip' ? skipped.reason : 'no_eligible_unit' };
}

export function planDispatch(input: DispatchInputV1): DispatchPlanV1 {
  const { parent, seats, quota, choice } = input;
  if (ROUTING_CLASSES.every(task => seats.routing[task].length === 0)) throw new SeatTiersMissingError();
  if (choice !== undefined && input.bundle == null) throw new DispatchError('a named seat starts one plan unit, so it needs its issues');
  const bundle = input.bundle ?? null;
  const earlyStart = input.earlyStart === true && bundle !== null;
  const { comment: planComment, plan } = planCommentOf(parent);
  const comments = parent.parent.comments;
  const closed = closedClaimUrls(comments);
  const claims = protocolComments(comments, CLAIM_HEADER)
    .filter(comment => field(comment.body, 'Role') === 'coordinator' && field(comment.body, 'Status') === 'active');
  const coordinator = claims.filter(claim => !closed.has(claim.url) && !claims.some(next =>
    field(next.body, 'Prior claim') === claim.url && claimOrder(claim, next) < 0)).sort(claimOrder)[0];
  const parentLabel = String(parent.parent.number);
  const counts = parentWorkerCounts(
    input.terminals.map(({ state, status, execution_slot, labels }) => ({ state, status, execution_slot, seat: labels.seat, parent: labels.parent ?? null })),
    parentLabel,
  );
  // A seat started without a parent label still occupies its issue, so occupancy reads every live worker of the repository.
  const liveIssues = new Set(input.terminals.filter(({ state, labels }) => state === 'live' && labels.seat !== undefined && isWorkerSeat(labels.seat as SeatId))
    .map(({ labels }) => labels.issue));
  const held = new Map(plan.holds.map(hold => [hold.issue, hold.reason]));
  const issues = new Map(parent.sub_issues.map(issue => [issue.number, issue]));
  const issueThread = (number: number, repository?: string): BoardCommentPageV1 | undefined => {
    const local = repository === undefined ? issues.get(number)?.comments : undefined;
    const page = local?.truncated === false ? local : input.readIssueThread?.(repository ?? parent.repository.name_with_owner, number);
    return page?.truncated === false ? page : undefined;
  };
  let selected = planOrderUnits(plan);
  if (bundle !== null) {
    const wanted = canonicalSubjectKey(bundle);
    // The caller may name the whole unit or only its open members.
    const match = new Set(bundle).size !== bundle.length ? undefined : selected.find(unit => canonicalSubjectKey(unit) === wanted
      || canonicalSubjectKey(unit.filter(number => issues.get(number)?.state === 'open')) === wanted);
    if (match === undefined) throw new DispatchError(NOT_A_PLAN_UNIT);
    selected = [match];
  }
  let busy = counts.busy;
  let live = counts.live;
  const runningWorkers = runningWorkersByAccount(input.terminals, [], seats, quota);
  const decisions: DispatchDecisionV1[] = [];
  const ready: (readonly number[])[] = [];
  for (const unit of selected) {
    const members = new Set(unit);
    // A closed member is not work: it keeps its own skip and neither stops the unit nor joins its claim.
    const checked = unit.map((number): CheckedMember => {
      const issue = issues.get(number);
      if (issue === undefined) return { number, failure: { reason: 'not_sub_issue', detail: `#${number} is not a sub-issue of #${parent.parent.number}` } };
      if (issue.state === 'closed') return { number, closed: true };
      const hold = held.get(number);
      if (hold !== undefined) return { number, failure: { reason: 'held', detail: hold } };
      // A local blocker inside the unit lands in the same pull request. Its park is checked as a member.
      const blockers = issue.blocked_by.filter(blocker => blocker.state === 'open'
        && (blocker.repository !== undefined || !members.has(blocker.number)));
      if (!earlyStart && blockers.length > 0) {
        return { number, failure: { reason: 'blocked', detail: `blocked by ${blockers.map(blocker => `#${blocker.number}`).join(', ')}` } };
      }
      const cloudClaim = activeCloudIssueClaim(issue.comments);
      const claim = claimHolder(issueClaim(issue.comments, number))
        ?? (cloudClaim === null ? null : `active cloud claim ${cloudClaim.url}`)
        ?? (liveIssues.has(String(number)) ? 'a live worker seat carries the issue label' : null);
      if (claim !== null) return { number, failure: { reason: 'claimed', detail: claim } };
      const thread = issueThread(number);
      if (thread === undefined) return { number, failure: { reason: 'claimed', detail: 'older issue comments were not read, so a park cannot be ruled out' } };
      const park = readParkedItem('issue', number, thread);
      if (park !== null) return { number, failure: { reason: 'parked', detail: `[${park.category}] ${park.reason}` } };
      if (earlyStart) {
        const blocker = earlyStartBlockerFailure(blockers, issueThread);
        if (blocker !== null) return { number, failure: blocker };
      }
      const kind = routeClass(issue.labels);
      if ('error' in kind) return { number, failure: { reason: 'kind_label_invalid', detail: kind.error } };
      return { number, issue, kind: kind.kind };
    });
    // All or nothing: a member with its own failure keeps it, and every other open member skips with the unit's failure.
    const skipAll = (failure: Failure): void => {
      for (const entry of checked) decisions.push({ issue: entry.number, action: 'skip', ...('closed' in entry ? CLOSED : 'failure' in entry ? entry.failure : failure) });
    };
    const failed = checked.find((entry): entry is Extract<CheckedMember, { readonly failure: Failure }> => 'failure' in entry);
    if (failed !== undefined) {
      skipAll({ reason: failed.failure.reason, detail: `unit member #${failed.number}: ${failed.failure.detail}` });
      continue;
    }
    const open = checked.filter((entry): entry is Extract<CheckedMember, { readonly issue: BoardSubIssueReadV1 }> => 'issue' in entry);
    if (open.length === 0) {
      skipAll(CLOSED);
      continue;
    }
    let kind: RoutingClass = open[0]!.kind;
    if (unit.length >= 2) {
      const tier = unitTierFailure(open);
      if (tier !== null) {
        skipAll(tier);
        continue;
      }
      const joined = bundleRouteClass(open.map(entry => entry.kind));
      if ('error' in joined) {
        skipAll({ reason: 'route_conflict', detail: joined.error });
        continue;
      }
      kind = joined.kind;
    }
    const credentials = open.some(entry => entry.issue.labels.includes(CREDENTIALS_LABEL));
    const gates: SeatRouteOptions = { allow: dispatchSeatAllowed(credentials), modelBlock: input.modelBlock, runningWorkers: { ...runningWorkers } };
    const route = selectSeatRoute(kind, seats, quota, gates);
    const block = choice === undefined ? null : namedSeatBlock(choice.seat, seats, quota, gates);
    const seat = choice?.seat ?? route.id;
    if (seat === null || block !== null) {
      skipAll({ reason: 'no_route', detail: block === null ? route.line : `${choice!.seat} cannot start: ${block}` });
      continue;
    }
    if (busy >= plan.seat_limits.worker) {
      skipAll({
        reason: 'over_limit',
        detail: `${busy} of ${plan.seat_limits.worker} busy worker seats run (${planComment === null ? 'default limit' : 'plan limit'})`,
      });
      continue;
    }
    if (live >= ISSUE_FLOW_LIVE_WORKER_LIMIT) {
      skipAll({ reason: 'over_limit', detail: `${live} of ${ISSUE_FLOW_LIVE_WORKER_LIMIT} live worker seats run (ISSUE_FLOW_LIVE_WORKER_LIMIT)` });
      continue;
    }
    busy += 1;
    live += 1;
    const selectedAccount = seatAccount(effectiveSeatConfig(seat, seats, quota)!);
    if (selectedAccount !== null) runningWorkers[selectedAccount] = (runningWorkers[selectedAccount] ?? 0) + 1;
    const route_line = earlyStart ? `${route.line} (early start)` : route.line;
    for (const entry of checked) {
      decisions.push('issue' in entry
        ? {
          issue: entry.number,
          action: 'dispatch',
          title: entry.issue.title,
          route_class: kind,
          tier: issueTier(entry.issue.labels),
          modules: issueModules(entry.issue.labels),
          credentials,
          seat,
          route_line,
          ...(choice === undefined ? {} : { choice: { selected: route.id, reason: choice.reason } }),
        }
        : { issue: entry.number, action: 'skip', ...CLOSED });
    }
    ready.push(Object.freeze(open.map(entry => entry.number)));
  }
  return Object.freeze({
    plan,
    plan_comment_url: planComment?.url ?? null,
    bundle,
    units: Object.freeze(ready),
    live_workers: counts.live,
    coordinator: coordinator?.url ?? null,
    parent_comments_truncated: comments.truncated,
    decisions: Object.freeze(decisions),
  });
}
