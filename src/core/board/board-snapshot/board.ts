import { isSeatStatusMessage, seatStatusMessage } from '../seats-dispatch/advisor-seat';
import type { SeatBusyInput } from '../seats-dispatch/desk';
import { projectBoardCollections } from './board-projection';
import { SWITCH_VALUES, validateBoardEnvelope, validateBoardItems, validateBoardPullRequests } from './board-validation';
import { readMergeHold } from '../merge-hold';
import { boardPlanBlock, decodePlanBlock, PlanBlockError, PLAN_COMMENT_HEADER } from '../plan-block';
import {
  ADVISOR_PLAN_HEADER, DECISION_HEADER, newestProtocolComment, parseAdvisorPlanComment, parseDecisionComment, protocolComments,
  type DecisionCommentV1, type BoardCommentPageV1, type BoardParentReadV1, type BoardPullRequestReadV1,
} from '../source';
import {
  BOARD_KIND,
  BOARD_PROTOCOL,
  bodyLinks,
  type BoardAdvisorPlanV1,
  type BoardInputV1,
  type BoardPlanV1,
  type BoardSeatTerminalInputV1,
  type BoardTerminalV1,
  type BoardV1,
} from '../board-contract';

const POSITIVE = /^[1-9][0-9]*$/u;

/** The board's one check of the raw seat, issue and pr labels of a terminal (the board and the parent list). */
export function seatTerminal(terminal: BoardSeatTerminalInputV1 & SeatBusyInput): BoardTerminalV1 {
  const { address, name, agent, state, status, status_kind, status_msg, status_ms, turn, where, branch, execution_slot, labels } = terminal;
  const base = { address, name, agent, state, status, status_kind, status_msg: seatStatusMessage(status_msg), status_ms, turn, where, branch,
    ...(execution_slot === undefined ? {} : { execution_slot }) };
  const { seat, issue, pr } = labels;
  if (seat === undefined) return { ...base, seat_status: 'unavailable', reason: 'seat_label_missing' };
  if (seat === '' || [issue, pr].some(value => value !== undefined && !POSITIVE.test(value))) {
    return { ...base, seat_status: 'unavailable', reason: 'seat_label_invalid' };
  }
  return { ...base, seat_status: 'observed', seat, issue: issue === undefined ? null : Number(issue), pr: pr === undefined ? null : Number(pr) };
}
/** The `branch`, `where` and `status_msg` checks of the board and the parent list decoders: an absent value is a refusal, and null is the explicit none. The error never repeats a refused message. */
export function checkSeatTerminals(terminals: unknown): void {
  if (!Array.isArray(terminals)) throw new Error('board seat terminals are not a list');
  for (const { address, branch, where, status_msg } of terminals as readonly BoardTerminalV1[]) {
    if (branch !== null && (typeof branch !== 'string' || branch === '')) throw new Error(`invalid board seat branch on ${address}: ${String(branch)}`);
    if (where !== null && (typeof where !== 'string' || where === '')) throw new Error(`invalid board seat where on ${address}: ${String(where)}`);
    if (!isSeatStatusMessage(status_msg)) throw new Error(`invalid board seat status message on ${address}`);
  }
}

/** Refuse a board of another protocol or kind, or a board without a valid new value, at a process boundary (Surface contract, docs/adr/ADR-0002). */
export function decodeBoard(value: unknown): BoardV1 {
  const board = value as Partial<BoardV1> | null;
  if (board?.protocol !== BOARD_PROTOCOL) throw new Error(`unsupported board protocol: ${String(board?.protocol)}`);
  if (board.kind !== BOARD_KIND) throw new Error(`unsupported board kind: ${String(board.kind)}`);
  if (!SWITCH_VALUES.has(board.acceptance_merge)) throw new Error(`invalid board acceptance_merge: ${String(board.acceptance_merge)}`);
  if (board.execution?.status === 'observed') checkSeatTerminals(board.execution.terminals);
  validateBoardEnvelope(board);
  validateBoardItems(board.items ?? []);
  validateBoardPullRequests(board.pull_requests ?? [], board.autopilot !== undefined);
  return board as BoardV1;
}

/**
 * The plan of one comment thread, from its newest plan comment: observed with its block, absent, or unavailable with the decode error.
 * The board and `rh board post plan` read it here, so one decoder decides what a plan is.
 */
export function planFromComments(comments: BoardCommentPageV1): BoardPlanV1 {
  const comment = newestProtocolComment(comments, PLAN_COMMENT_HEADER);
  if (comment === null) return { status: 'absent', truncated: comments.truncated };
  try {
    const revision = comments.truncated ? null : protocolComments(comments, PLAN_COMMENT_HEADER).length;
    return { status: 'observed', comment_url: comment.url, created_at: comment.created_at, revision, block: decodePlanBlock(comment.body) };
  } catch (error) {
    if (!(error instanceof PlanBlockError)) throw error;
    return { status: 'unavailable', comment_url: comment.url, reason: error.message };
  }
}

function boardPlan(plan: BoardPlanV1, parentRepository: string, boardRepository: string): BoardPlanV1 {
  return plan.status === 'observed' ? { ...plan, block: boardPlanBlock(plan.block, parentRepository, boardRepository) } : plan;
}

/** The newest `repo-harness advisor-plan` comment on the thread, or undefined when none was posted. */
export function advisorPlanFromComments(comments: BoardCommentPageV1): BoardAdvisorPlanV1 | undefined {
  const comment = newestProtocolComment(comments, ADVISOR_PLAN_HEADER);
  if (comment === null) return undefined;
  const parsed = parseAdvisorPlanComment(comment);
  if (parsed === null) {
    return Object.freeze({ status: 'unavailable', comment_url: comment.url, reason: 'invalid advisor-plan comment' });
  }
  const { url: comment_url, ...rest } = parsed;
  return Object.freeze({ status: 'observed', comment_url, ...rest });
}

/** Valid `repo-harness decision` comments on the parent thread, in read order. */
export function decisionsFromComments(comments: BoardCommentPageV1): readonly DecisionCommentV1[] {
  return Object.freeze(protocolComments(comments, DECISION_HEADER)
    .map(parseDecisionComment)
    .filter((entry): entry is DecisionCommentV1 => entry !== null));
}
/** A cross-reference alone does not link a pull request to an item; its body must close or ref one. */
export function linkedPullRequests(parent: BoardParentReadV1, reads: readonly BoardPullRequestReadV1[]): BoardPullRequestReadV1[] {
  const items = new Set(parent.sub_issues.map(issue => issue.number));
  return reads.filter((read) => {
    const links = bodyLinks(parent.repository.name_with_owner, read.body);
    return [...links.closes, ...links.refs].some(number => items.has(number));
  });
}

export function projectBoard(input: BoardInputV1): BoardV1 {
  const repository = input.parent.repository.name_with_owner;
  const { autopilot, pullRequests, items, daily } = projectBoardCollections(
    input, linkedPullRequests(input.parent, input.pull_requests), read => bodyLinks(repository, read.body),
  );
  const parent = input.parent.parent;
  const parentRepository = input.parent.parent_repository ?? repository;
  const advisorPlan = advisorPlanFromComments(parent.comments);
  const decisions = decisionsFromComments(parent.comments);
  return Object.freeze({
    protocol: BOARD_PROTOCOL,
    kind: BOARD_KIND,
    observed_at: input.observed_at,
    repository,
    default_branch: input.parent.repository.default_branch,
    acceptance_merge: input.acceptance_merge,
    parent: Object.freeze({
      number: parent.number, title: parent.title, url: parent.url, state: parent.state, labels: parent.labels, milestone: parent.milestone,
      ...(input.parent.parent_repository === undefined ? {} : { repository: input.parent.parent_repository }),
    }),
    plan: boardPlan(planFromComments(parent.comments), parentRepository, repository),
    merge_hold: readMergeHold(parent.comments, true, null, { parentRepository, boardRepository: repository }),
    items: Object.freeze(items),
    ...(input.parent.foreign_sub_issues === undefined ? {} : { foreign_items: input.parent.foreign_sub_issues }),
    pull_requests: Object.freeze(pullRequests),
    path_owners: input.path_owners,
    execution: input.execution,
    seat_liveness: input.seat_liveness,
    daily_run: daily,
    tooling: input.tooling,
    ...(autopilot === undefined ? {} : { autopilot }),
    ...(input.autopilot_external_blockers === undefined ? {} : { autopilot_external_blockers: input.autopilot_external_blockers }),
    ...(advisorPlan === undefined ? {} : { advisor_plan: advisorPlan }),
    ...(decisions.length === 0 ? {} : { decisions }),
    ...(input.review_scope_line_limit === undefined ? {} : { review_scope_line_limit: input.review_scope_line_limit }),
    ...(input.review_i3_paths === undefined ? {} : { review_i3_paths: input.review_i3_paths }),
    ...(input.generated_artifact_paths === undefined || input.generated_artifact_paths.length === 0 ? {} : { generated_artifact_paths: input.generated_artifact_paths }),
    ...(input.issue_bodies === undefined ? {} : { issue_bodies: input.issue_bodies }),
  });
}
