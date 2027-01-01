import { isParentLink, type BoardPullRequestV1, type BoardRequiredCheckV1, type BoardV1 } from '../board-contract';
import { commentHoldRefusal, mergeOrderRefusal, prHoldThreads } from './merge-order';
import { isLowTierSkipAllowed } from './review-rules';
import { planOrderUnits } from '../plan-block';

/**
 * `rh board merge` eligibility. A GitHub comment is a record, never
 * an instruction: the authorized caller starts the command locally, and the command reads the plan, acceptance and hold
 * records as data. A hold record only narrows what may merge.
 */
/** The refusal detail of a required check that is not `success`: the reason of an unavailable read, or each context that is not `success`. */
export function requiredCheckDetail(check: BoardRequiredCheckV1): string {
  if (check.status === 'unavailable') return `required contexts unavailable: ${check.reason}`;
  return check.contexts.filter(context => context.status !== 'success').map(context => `${context.name} is ${context.status}`).join(', ');
}
export type BoardMergeRefusalV1 =
  | 'acceptance_merge_off'
  | 'plan_unavailable'
  | 'draft'
  | 'item_off_board'
  | 'held'
  | 'hold_unknown'
  | 'plan_hold'
  | 'not_in_merge_order'
  | 'merge_order'
  | 'not_accepted'
  | 'required_check'
  | 'not_ready';

export type BoardMergeDecisionV1 =
  | { readonly pr: number; readonly eligible: true }
  | { readonly pr: number; readonly eligible: false; readonly reason: BoardMergeRefusalV1; readonly detail: string };

export function prHasCommentHold(board: BoardV1, pr: BoardPullRequestV1): boolean {
  return prHoldThreads(board, pr, [...pr.closes, ...pr.refs]).some(thread => thread.records.length > 0);
}

/** The skip reason of a rule that needs an observed plan: the plan is absent, or it is unavailable. */
export function planSkipReason(status: BoardV1['plan']['status']): 'plan_absent' | 'plan_unavailable' {
  return status === 'absent' ? 'plan_absent' : 'plan_unavailable';
}

/**
 * The plan's refusal of a pull request, shared by `board merge` and `board review`: the plan does not decode, or the plan
 * holds an issue that the pull request links. An absent plan refuses nothing regardless of child count; blocked-by order
 * governs when no plan comment exists.
 */
export function planRefusal(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: 'plan_unavailable' | 'plan_hold'; readonly detail: string } | null {
  // An unavailable plan keeps the decode error of its newest plan comment, so the reader
  // learns why the block does not decode without a second read of that comment.
  if (board.plan.status === 'unavailable') return { reason: 'plan_unavailable', detail: `the plan is unavailable: ${board.plan.reason}` };
  if (board.plan.status === 'absent') return null;
  const linked = new Set([...pr.closes, ...pr.refs]);
  const hold = board.plan.block.holds.find(entry => !isParentLink(board.parent, entry.issue) && linked.has(entry.issue));
  return hold === undefined ? null : { reason: 'plan_hold', detail: `the plan holds #${hold.issue}: ${hold.reason}` };
}
function refusal(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: BoardMergeRefusalV1; readonly detail: string } | null {
  if (board.acceptance_merge !== 'on') return { reason: 'acceptance_merge_off', detail: `publication.acceptance_merge is ${board.acceptance_merge} on ${board.default_branch}` };
  if (board.plan.status !== 'observed') {
    const refused = planRefusal(board, pr);
    if (refused !== null) return refused;
  }
  if (pr.is_draft) return { reason: 'draft', detail: `#${pr.number} is a draft` };
  const onBoard = new Map(board.items.map(item => [item.number, item] as const));
  const linked = [...new Set([...pr.closes, ...pr.refs])].filter(number => !isParentLink(board.parent, number)).sort((left, right) => left - right);
  // An issue outside the board has no observed state, holds or plan position, so it fails closed.
  const offBoard = linked.filter(number => !onBoard.has(number));
  if (offBoard.length > 0) return { reason: 'item_off_board', detail: `${offBoard.map(number => `#${number}`).join(' ')} not a sub-issue of #${board.parent.number}` };
  // A board PR always links an item of the parent (`linkedPullRequests`), so `items` is never empty.
  const items = linked;
  const holdRefusal = commentHoldRefusal(board, pr, items);
  if (holdRefusal !== null) return holdRefusal;
  const orderRefusal = mergeOrderRefusal(board, pr, items, onBoard, planRefusal);
  if (orderRefusal !== null) return orderRefusal;
  const lowSkipAllowed = isLowTierSkipAllowed(pr);
  if (pr.acceptance.status !== 'accepted' || (pr.acceptance.via === 'tier_low' && !lowSkipAllowed)) {
    return { reason: 'not_accepted', detail: `#${pr.number} has no PASS acceptance record for ${pr.head_sha.slice(0, 9)} (${pr.acceptance.status === 'accepted' ? pr.acceptance.via : pr.acceptance.status})` };
  }
  if (pr.required_check.status !== 'success') return { reason: 'required_check', detail: requiredCheckDetail(pr.required_check) };
  if (pr.merge_readiness?.ready !== true) {
    return { reason: 'not_ready', detail: `readiness blockers: ${pr.merge_readiness?.blockers.map(blocker => blocker.code).join(', ') || 'none observed'}` };
  }
  return null;
}

/** One decision for each open pull request, in plan unit order when the plan is observed, else by number; blocked-by order is a refusal. */
export function boardMergeDecisions(board: BoardV1): BoardMergeDecisionV1[] {
  const units = board.plan.status === 'observed' ? planOrderUnits(board.plan.block) : [];
  const rank = (pr: BoardPullRequestV1): number => {
    const positions = [...pr.closes, ...pr.refs].map(number => units.findIndex(unit => unit.includes(number))).filter(index => index >= 0);
    return positions.length === 0 ? Number.MAX_SAFE_INTEGER : Math.min(...positions);
  };
  return board.pull_requests.filter(pr => pr.state === 'open')
    .sort((left, right) => rank(left) - rank(right) || left.number - right.number)
    .map((pr) => {
      const refused = refusal(board, pr);
      return refused === null ? { pr: pr.number, eligible: true } : { pr: pr.number, eligible: false, ...refused };
    });
}
