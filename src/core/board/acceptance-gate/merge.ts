import type { Nodes, Paragraph } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { BoardPullRequestV1, BoardRequiredCheckV1, BoardV1 } from '../board-contract';
import {
  MERGE_HOLD_HEADER,
  MERGE_HOLD_RELEASED_HEADER,
  OWNER_QUESTION_DECISION_ACTIONS,
  OWNER_QUESTION_RELEASE_ACTIONS,
  blockerKey,
  isOwnerQuestionDefaultAction,
  normalizeFullSha,
  parseHoldDurationMs,
  reachableOpenBlockers,
  readMergeHold,
  type BoardMergeHoldRecordV1,
  type BoardMergeHoldV1,
} from '../merge-hold';
import { commentHoldRefusal, mergeOrderRefusal, prHoldThreads } from './merge-order';
import { planOrderUnits } from '../plan-block';
import { commentId, DECISION_HEADER, field, protocolComments, WRITE_ACCESS, type BoardCommentPageV1 } from '../source';

export {
  AUTOPILOT_OWNER_PARK_PATHS,
  MERGE_HOLD_HEADER,
  MERGE_HOLD_RELEASED_HEADER,
  OWNER_QUESTION_DEFAULT_ACTIONS,
  autopilotParkRequirement,
  autopilotParkRequirements,
  blockerKey,
  isAutopilotParkReleased,
  isMergePark,
  isOwnerQuestionDefaultAction,
  mergeHoldNeedsFullThread,
  parseHoldDurationMs,
  parseMergeHoldRelease,
  reachableOpenBlockers,
  readMergeHold,
  readParkedItem,
  renderMergeHoldComment,
  renderMergeHoldReleaseComment,
  type BoardBlockerRefV1,
  type BoardExternalBlockerV1,
  type BoardMergeHoldParkV1,
  type BoardMergeHoldRecordV1,
  type BoardMergeHoldV1,
  type MergeHoldCommentFieldsV1,
  type MergeHoldReleaseCommentFieldsV1,
  type OwnerQuestionDefaultActionV1,
  type ParsedMergeHoldReleaseV1,
} from '../merge-hold';
/**
 * `rh board merge` eligibility. A GitHub comment is a record, never
 * an instruction: the orchestrator starts the command locally after a joint
 * decision for the batch, and the command reads the plan, acceptance and hold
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
  | 'autopilot_park_required'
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
 * The plan's refusal of a pull request, shared by `board merge` and `board review`: the plan does not decode, the plan is
 * absent on a parent with more than two children, or the plan holds an issue that the pull request links. A parent with two
 * children or fewer needs no plan (`orchestrator.md` §4), so its absent plan refuses nothing.
 */
export function planRefusal(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: 'plan_unavailable' | 'plan_hold'; readonly detail: string } | null {
  // An unavailable plan keeps the decode error of its newest plan comment, so the reader
  // learns why the block does not decode without a second read of that comment.
  if (board.plan.status === 'unavailable') return { reason: 'plan_unavailable', detail: `the plan is unavailable: ${board.plan.reason}` };
  if (board.plan.status === 'absent') {
    // `items` holds every sub-issue of the parent, open and closed.
    const children = board.items.length;
    if (children <= 2) return null;
    return { reason: 'plan_unavailable', detail: `the plan is absent and #${board.parent.number} has ${children} children; a parent with more than two children needs a plan` };
  }
  const linked = new Set([...pr.closes, ...pr.refs]);
  const hold = board.plan.block.holds.find(entry => entry.issue !== board.parent.number && linked.has(entry.issue));
  return hold === undefined ? null : { reason: 'plan_hold', detail: `the plan holds #${hold.issue}: ${hold.reason}` };
}
function inlineText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  return 'children' in node ? node.children.map(inlineText).join('') : '';
}

function rollbackInstruction(text: string, section: string): boolean {
  const explicit = /(?:^|\n)[ \t]*Rollback:[ \t]*([^\n]*)/iu.exec(text)?.[1];
  const inline = section === 'risk and rollback' ? /\bRollback:[ \t]*([^\n]*)/iu.exec(text)?.[1] : undefined;
  const instruction = (explicit ?? inline ?? (section === 'rollback' ? text : '')).trim();
  return /[\p{L}\p{N}]/u.test(instruction)
    && !/^(?:<[^>]+>[.!]?$|(?:tbd|none|n\/?a|todo|not applicable|no rollback)\b)/iu.test(instruction);
}

function executedVerification(paragraph: Paragraph): boolean {
  const at = paragraph.children.findIndex(child => child.type === 'inlineCode' && child.value.trim() !== '');
  if (at < 0) return false;
  const outcome = paragraph.children.slice(at + 1).map(inlineText).join('').trimStart().replace(/^[:–—-]\s*/u, '');
  return /^(?:pass(?:ed)?\b|success(?:ful)?\b|succeeded\b|ok\b|exit(?: code| status)?[: ]+0\b|[1-9][0-9]*\s+(?:tests?\s+)?pass(?:ed)?\b|[1-9][0-9]*\/[1-9][0-9]*\b)/iu.test(outcome);
}

/** Read the rollback instruction and recorded successful commands from the PR body template. */
export function prMergeNotes(body: string): { readonly rollback: boolean; readonly verification: boolean } {
  let section = '';
  let rollback = false;
  let verification = false;
  for (const node of fromMarkdown(body).children) {
    if (node.type === 'heading' && node.depth <= 2) section = inlineText(node).trim().toLowerCase();
    if (node.type === 'paragraph') rollback ||= rollbackInstruction(inlineText(node), section);
    if (section === 'verification' && node.type === 'list') {
      verification ||= node.children.some(item => item.children.some(paragraph => paragraph.type === 'paragraph' && executedVerification(paragraph)));
    }
  }
  return { rollback, verification };
}
function refusal(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: BoardMergeRefusalV1; readonly detail: string } | null {
  if (board.acceptance_merge !== 'on') return { reason: 'acceptance_merge_off', detail: `publication.acceptance_merge is ${board.acceptance_merge} on ${board.default_branch}` };
  if (board.plan.status !== 'observed') {
    const refused = planRefusal(board, pr);
    if (refused !== null) return refused;
  }
  if (pr.is_draft) return { reason: 'draft', detail: `#${pr.number} is a draft` };
  const onBoard = new Map(board.items.map(item => [item.number, item] as const));
  const linked = [...new Set([...pr.closes, ...pr.refs])].filter(number => number !== board.parent.number).sort((left, right) => left - right);
  // An issue outside the board has no observed state, holds or plan position, so it fails closed.
  const offBoard = linked.filter(number => !onBoard.has(number));
  if (offBoard.length > 0) return { reason: 'item_off_board', detail: `${offBoard.map(number => `#${number}`).join(' ')} not a sub-issue of #${board.parent.number}` };
  // A board PR always links an item of the parent (`linkedPullRequests`), so `items` is never empty.
  const items = linked;
  const holdRefusal = commentHoldRefusal(board, pr, items);
  if (holdRefusal !== null) return holdRefusal;
  if (board.autopilot !== undefined) {
    const park = pr.autopilot_merge?.required_park;
    if (park !== undefined && park !== null) return { reason: 'autopilot_park_required', detail: `Park #${pr.number} [${park.category}]. ${park.reason}` };
  }
  const orderRefusal = mergeOrderRefusal(board, pr, items, onBoard, { planRefusal, blockerKey, reachableOpenBlockers });
  if (orderRefusal !== null) return orderRefusal;
  const lowSkipAllowed = board.autopilot?.low_tier_skip === true && pr.tier === 'low';
  if (pr.acceptance.status !== 'accepted' || (pr.acceptance.via === 'tier_low' && !lowSkipAllowed)) {
    return { reason: 'not_accepted', detail: `#${pr.number} has no PASS acceptance record for ${pr.head_sha.slice(0, 9)} (${pr.acceptance.status === 'accepted' ? pr.acceptance.via : pr.acceptance.status})` };
  }
  if (board.autopilot !== undefined && pr.autopilot_merge?.rollback !== true) {
    return { reason: 'not_ready', detail: `#${pr.number} has no rollback instruction in its PR body` };
  }
  if (pr.required_check.status !== 'success') return { reason: 'required_check', detail: requiredCheckDetail(pr.required_check) };
  if (pr.merge_readiness?.ready !== true) {
    return { reason: 'not_ready', detail: `readiness blockers: ${pr.merge_readiness?.blockers.map(blocker => blocker.code).join(', ') || 'none observed'}` };
  }
  return null;
}

export interface ExpiredOwnerQuestionDefaultV1 {
  readonly target_kind: 'parent' | 'issue' | 'pull_request';
  readonly target_number: number;
  readonly comment_url: string;
  readonly created_at: string;
  readonly due_at: string;
  readonly default_action: string;
  readonly after: string;
  readonly reason: string;
}

function openBoardHoldThreads(board: BoardV1): readonly {
  readonly target_kind: ExpiredOwnerQuestionDefaultV1['target_kind'];
  readonly target_number: number;
  readonly hold: BoardMergeHoldV1;
}[] {
  return [
    ...(board.parent.state === 'open' ? [{ target_kind: 'parent' as const, target_number: board.parent.number, hold: board.merge_hold }] : []),
    ...board.items.filter(item => item.state === 'open').map(item => ({ target_kind: 'issue' as const, target_number: item.number, hold: item.merge_hold })),
    ...board.pull_requests.filter(pr => pr.state === 'open').map(pr => ({ target_kind: 'pull_request' as const, target_number: pr.number, hold: pr.merge_hold })),
  ];
}

function isSupersededByNewerPark(holds: readonly BoardMergeHoldRecordV1[], record: BoardMergeHoldRecordV1, createdMs: number): boolean {
  return holds.some((other) => {
    if (other === record || other.park === undefined || typeof other.created_at !== 'string') return false;
    const otherMs = Date.parse(other.created_at);
    return !Number.isNaN(otherMs) && otherMs > createdMs;
  });
}

/**
 * Pure projection of active `owner_question` holds whose `After:` timeout has elapsed at `nowIso`.
 * Never returns `high_security_uncertain`, `deployment_request`, non-parked holds, unknown holds,
 * holds superseded by a strictly newer park on the same thread, or entries with missing/invalid timestamps or durations.
 */
export function expiredOwnerQuestionDefaults(board: BoardV1, nowIso: string): readonly ExpiredOwnerQuestionDefaultV1[] {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) throw new Error(`invalid nowIso timestamp: ${String(nowIso)}`);
  const expired: ExpiredOwnerQuestionDefaultV1[] = [];
  for (const thread of openBoardHoldThreads(board)) {
    if (thread.hold.status !== 'held') continue;
    for (const record of thread.hold.holds) {
      const park = record.park;
      if (park === undefined || park.category !== 'owner_question') continue;
      const defaultAction = typeof park.default_action === 'string' && !/[\r\n]/u.test(park.default_action) ? park.default_action.trim() : '';
      const durationMs = parseHoldDurationMs(park.after);
      const createdMs = typeof record.created_at === 'string' ? Date.parse(record.created_at) : Number.NaN;
      if (defaultAction === '' || durationMs === null || Number.isNaN(createdMs)) continue;
      if (isSupersededByNewerPark(thread.hold.holds, record, createdMs)) continue;
      const dueMs = createdMs + durationMs;
      if (nowMs < dueMs) continue;
      expired.push(Object.freeze({
        target_kind: thread.target_kind,
        target_number: thread.target_number,
        comment_url: record.comment_url,
        created_at: record.created_at!,
        due_at: new Date(dueMs).toISOString(),
        default_action: defaultAction,
        after: park.after!.trim(),
        reason: park.reason,
      }));
    }
  }
  return Object.freeze(expired.sort((left, right) => left.due_at.localeCompare(right.due_at)
    || left.target_kind.localeCompare(right.target_kind)
    || left.target_number - right.target_number
    || left.comment_url.localeCompare(right.comment_url)));
}

/** Earliest strictly-future `due_at` epoch ms among active non-superseded canonical `owner_question` defaults on `board`, or null. */
export function nextOwnerQuestionDefaultDueMs(board: BoardV1, nowMs: number): number | null {
  let earliest: number | null = null;
  for (const thread of openBoardHoldThreads(board)) {
    if (thread.hold.status !== 'held') continue;
    for (const record of thread.hold.holds) {
      const park = record.park;
      if (park === undefined || park.category !== 'owner_question') continue;
      const defaultAction = typeof park.default_action === 'string' && !/[\r\n]/u.test(park.default_action) ? park.default_action.trim() : '';
      const durationMs = parseHoldDurationMs(park.after);
      const createdMs = typeof record.created_at === 'string' ? Date.parse(record.created_at) : Number.NaN;
      if (!isOwnerQuestionDefaultAction(defaultAction) || durationMs === null || Number.isNaN(createdMs)) continue;
      if (isSupersededByNewerPark(thread.hold.holds, record, createdMs)) continue;
      const dueMs = createdMs + durationMs;
      if (dueMs > nowMs && (earliest === null || dueMs < earliest)) earliest = dueMs;
    }
  }
  return earliest;
}

export type OwnerQuestionDefaultActionClassV1 =
  | { readonly kind: 'release_hold' }
  | { readonly kind: 'record_decision' }
  | { readonly kind: 'unsupported'; readonly reason: 'unsafe_or_unrecognized_default_action' };

/**
 * Bounded classifier for `owner_question` default actions (#3820).
 * Accepts only exact canonical tokens (`proceed`, `release`, `defer`, `shelve`, `keep_held`);
 * rejects free-form phrases, negated wording, shell metacharacters, and unknown tokens.
 */
export function classifyOwnerQuestionDefaultAction(action: string): OwnerQuestionDefaultActionClassV1 {
  if (typeof action !== 'string' || /[\r\n]/u.test(action)) {
    return Object.freeze({ kind: 'unsupported', reason: 'unsafe_or_unrecognized_default_action' });
  }
  const trimmed = action.trim();
  if (OWNER_QUESTION_RELEASE_ACTIONS.has(trimmed)) return Object.freeze({ kind: 'release_hold' });
  if (OWNER_QUESTION_DECISION_ACTIONS.has(trimmed)) return Object.freeze({ kind: 'record_decision' });
  return Object.freeze({ kind: 'unsupported', reason: 'unsafe_or_unrecognized_default_action' });
}

export type OwnerQuestionDefaultSkipReasonV1 =
  | 'already_executed'
  | 'comments_truncated'
  | 'hold_not_found'
  | 'already_released'
  | 'hold_not_due'
  | 'protected_or_blocking_hold_active'
  | 'superseded_by_newer_park'
  | 'owner_replied'
  | 'unsupported_default_action'
  | 'pr_head_sha_unavailable';

export type OwnerQuestionDefaultDecisionV1 =
  | {
    readonly execute: true;
    readonly kind: 'release_hold';
    readonly post_kind: 'release';
    readonly fields: { readonly category?: 'owner_question'; readonly subject?: string; readonly reason: string };
  }
  | {
    readonly execute: true;
    readonly kind: 'record_decision';
    readonly post_kind: 'decision';
    readonly fields: { readonly re: string; readonly decision: string; readonly why: string; readonly applies_to: readonly [number] };
  }
  | { readonly execute: false; readonly reason: OwnerQuestionDefaultSkipReasonV1 };

const AUTOMATED_PROTOCOL_HEADERS: ReadonlySet<string> = new Set([
  'repo-harness plan',
  'repo-harness advisor-plan',
  'repo-harness issue claim',
  'repo-harness issue claim status',
  'repo-harness boundary question',
  'repo-harness scope change',
  'repo-harness handoff',
  'repo-harness unblocked',
  'repo-harness integration status',
  'repo-harness refactor binding',
  'repo-harness review reply',
  MERGE_HOLD_HEADER,
  MERGE_HOLD_RELEASED_HEADER,
  'repo-harness review start',
  'repo-harness review start status',
  'repo-harness acceptance claim',
  'repo-harness acceptance record',
  'repo-harness acceptance disposition',
]);

/**
 * Pure live-thread guard for executing one expired `owner_question` default (#3820).
 * Re-checks the freshly read thread so owner replies, releases, blocking holds, I1/I2/deployment parks,
 * newer parks, truncated reads, duplicate runs, and unsupported actions fail closed without writing.
 */
export function evaluateOwnerQuestionDefaultExecution(input: {
  readonly candidate: ExpiredOwnerQuestionDefaultV1;
  readonly thread: BoardCommentPageV1;
  readonly now_iso: string;
  readonly head_sha?: string | null;
  readonly executed_hold_urls?: ReadonlySet<string>;
}): OwnerQuestionDefaultDecisionV1 {
  const { candidate, thread } = input;
  const nowMs = Date.parse(input.now_iso);
  if (Number.isNaN(nowMs)) throw new Error(`invalid nowIso timestamp: ${String(input.now_iso)}`);
  if (input.executed_hold_urls?.has(candidate.comment_url) === true) {
    return Object.freeze({ execute: false, reason: 'already_executed' });
  }
  const action = classifyOwnerQuestionDefaultAction(candidate.default_action);
  if (action.kind === 'unsupported') {
    return Object.freeze({ execute: false, reason: 'unsupported_default_action' });
  }
  if (thread.truncated) return Object.freeze({ execute: false, reason: 'comments_truncated' });
  const holdComment = protocolComments(thread, MERGE_HOLD_HEADER).find(comment => comment.url === candidate.comment_url);
  if (holdComment === undefined) return Object.freeze({ execute: false, reason: 'hold_not_found' });
  const holdMs = Date.parse(holdComment.created_at);
  if (Number.isNaN(holdMs)) return Object.freeze({ execute: false, reason: 'hold_not_due' });
  const normalizedHeadSha = candidate.target_kind === 'pull_request' ? normalizeFullSha(input.head_sha ?? null) : null;
  const liveHold = readMergeHold(thread, candidate.target_kind === 'parent', normalizedHeadSha);
  if (liveHold.status === 'unknown') return Object.freeze({ execute: false, reason: 'comments_truncated' });
  if (liveHold.status !== 'held') return Object.freeze({ execute: false, reason: 'already_released' });
  const liveRecord = liveHold.holds.find(record => record.comment_url === candidate.comment_url);
  if (liveRecord === undefined) return Object.freeze({ execute: false, reason: 'already_released' });
  const livePark = liveRecord.park;
  const durationMs = livePark === undefined ? null : parseHoldDurationMs(livePark.after);
  if (livePark === undefined || livePark.category !== 'owner_question'
    || livePark.default_action !== candidate.default_action
    || livePark.after !== candidate.after
    || durationMs === null
    || nowMs < holdMs + durationMs) {
    return Object.freeze({ execute: false, reason: 'hold_not_due' });
  }
  if (liveHold.holds.some(record => record.park === undefined
    || record.park.category === 'high_security_uncertain'
    || record.park.category === 'deployment_request')) {
    return Object.freeze({ execute: false, reason: 'protected_or_blocking_hold_active' });
  }
  if (isSupersededByNewerPark(liveHold.holds, liveRecord, holdMs)) {
    return Object.freeze({ execute: false, reason: 'superseded_by_newer_park' });
  }
  const holdIndex = thread.comments.findIndex(comment => comment.url === candidate.comment_url);
  const holdId = commentId(candidate.comment_url);
  for (let index = 0; index < thread.comments.length; index += 1) {
    const comment = thread.comments[index]!;
    if (comment.url === candidate.comment_url || !WRITE_ACCESS.has(comment.author_association)) continue;
    const atMs = Date.parse(comment.created_at);
    if (Number.isNaN(atMs) || atMs < holdMs || (atMs === holdMs && index <= holdIndex)) continue;
    const header = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
    if (header === DECISION_HEADER) {
      const reValue = field(comment.body, 'Re');
      if (reValue === candidate.comment_url || (holdId !== null && reValue !== null && commentId(reValue) === holdId)) {
        return Object.freeze({ execute: false, reason: 'already_executed' });
      }
      // Unrelated board decisions (e.g., `Re: parent` or another question) do not answer this owner_question.
      continue;
    }
    if (header === MERGE_HOLD_RELEASED_HEADER) {
      const reasonValue = field(comment.body, 'Reason') ?? '';
      if (reasonValue.includes(candidate.comment_url) || (holdId !== null && reasonValue.includes(`#issuecomment-${holdId}`))) {
        return Object.freeze({ execute: false, reason: 'already_executed' });
      }
      continue;
    }
    // Routine automated bookkeeping/protocol comments do not answer an owner_question.
    if (AUTOMATED_PROTOCOL_HEADERS.has(header)) continue;
    return Object.freeze({ execute: false, reason: 'owner_replied' });
  }
  if (action.kind === 'release_hold') {
    const reason = `owner_question default (${candidate.after}) executed for ${candidate.comment_url}: ${candidate.default_action}`;
    if (candidate.target_kind === 'pull_request') {
      if (normalizedHeadSha === null) return Object.freeze({ execute: false, reason: 'pr_head_sha_unavailable' });
      return Object.freeze({
        execute: true,
        kind: 'release_hold',
        post_kind: 'release',
        fields: Object.freeze({ category: 'owner_question', subject: normalizedHeadSha, reason }),
      });
    }
    return Object.freeze({
      execute: true,
      kind: 'release_hold',
      post_kind: 'release',
      fields: Object.freeze({ reason }),
    });
  }
  return Object.freeze({
    execute: true,
    kind: 'record_decision',
    post_kind: 'decision',
    fields: Object.freeze({
      re: candidate.comment_url,
      decision: `Execute timed owner_question default: ${candidate.default_action}`,
      why: `No owner reply arrived within ${candidate.after} (due ${candidate.due_at}) for ${candidate.comment_url}.`,
      applies_to: Object.freeze([candidate.target_number] as const),
    }),
  });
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
