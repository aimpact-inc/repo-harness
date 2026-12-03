import type { Nodes, Paragraph } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { isRecord } from '../evidence/is-record';
import { isAutopilotParkCategory, type AutopilotParkCategory, type AutopilotParkedItemV1 } from './autopilot';
import type { BoardPullRequestV1, BoardRequiredCheckV1, BoardV1 } from './board';
import { commentHoldRefusal, mergeOrderRefusal, prHoldThreads } from './merge-order';
import { planOrderUnits } from './plan-block';
import { commentId, DECISION_HEADER, field, newestProtocolComment, protocolComments, WRITE_ACCESS, type BoardCommentPageV1, type BoardIssueDependencyV1 } from './source';

/**
 * `rh board merge` eligibility. A GitHub comment is a record, never
 * an instruction: the orchestrator starts the command locally after a joint
 * decision for the batch, and the command reads the plan, acceptance and hold
 * records as data. A hold record only narrows what may merge.
 */
export const MERGE_HOLD_HEADER = 'repo-harness merge hold';
export const MERGE_HOLD_RELEASED_HEADER = 'repo-harness merge hold released';

/** The fields of one `merge hold` comment, as `templates.md` names them. `rh board post hold` renders them. */
export interface MergeHoldCommentFieldsV1 {
  /** The issues that the hold narrows to; null holds every item of the thread. Only a parent hold carries the line. */
  readonly issues: readonly number[] | null;
  /** Optional typed non-blocking park category; absent or null renders a regular blocking hold. */
  readonly park?: AutopilotParkCategory | null;
  /** Optional default action executed after `after` elapses; allowed only when `park === 'owner_question'`. */
  readonly default_action?: string | null;
  /** Optional relative timeout duration (`<n>m`, `<n>h`, `<n>d`) paired with `default_action`; allowed only when `park === 'owner_question'`. */
  readonly after?: string | null;
  /** The stop decision, or the one-line owner decision needed when parked. */
  readonly reason: string;
  /** Optional one-line recommendation for owner inbox projection. */
  readonly recommendation?: string | null;
  /** Optional explicit ISO-8601 deadline (allowed only on `owner_question` parks). */
  readonly deadline?: string | null;
}

const HOLD_DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

const OWNER_QUESTION_RELEASE_ACTIONS: ReadonlySet<string> = new Set(['proceed', 'release']);
const OWNER_QUESTION_DECISION_ACTIONS: ReadonlySet<string> = new Set(['defer', 'shelve', 'keep_held']);

/** Closed set of canonical `owner_question` default action tokens (#3820). Free-form prose belongs in `Reason:`. */
export const OWNER_QUESTION_DEFAULT_ACTIONS = Object.freeze([
  'proceed',
  'release',
  'defer',
  'shelve',
  'keep_held',
] as const);
export type OwnerQuestionDefaultActionV1 = typeof OWNER_QUESTION_DEFAULT_ACTIONS[number];

/** True only for an exact canonical `owner_question` default action token (single source of truth across post/parse/runtime). */
export function isOwnerQuestionDefaultAction(raw: unknown): raw is OwnerQuestionDefaultActionV1 {
  if (typeof raw !== 'string' || /[\r\n]/u.test(raw)) return false;
  const trimmed = raw.trim();
  return OWNER_QUESTION_RELEASE_ACTIONS.has(trimmed) || OWNER_QUESTION_DECISION_ACTIONS.has(trimmed);
}

/** Parse a relative hold timeout duration (`<n>m`, `<n>h`, or `<n>d`); returns null on invalid values. */
export function parseHoldDurationMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || /[\r\n]/u.test(raw)) return null;
  const match = /^([1-9][0-9]{0,4})([mhd])$/u.exec(raw.trim());
  return match === null ? null : Number(match[1]) * HOLD_DURATION_MS[match[2] as keyof typeof HOLD_DURATION_MS];
}

function validateHoldDefaultPair(
  park: AutopilotParkCategory | null | undefined,
  defaultAction: unknown,
  after: unknown,
): { readonly default_action: OwnerQuestionDefaultActionV1; readonly after: string } | null {
  const hasDefault = defaultAction !== undefined && defaultAction !== null;
  const hasAfter = after !== undefined && after !== null;
  if (!hasDefault && !hasAfter) return null;
  if (park !== 'owner_question') {
    throw new Error('default_action and after are allowed only when park is owner_question');
  }
  if (!hasDefault || !hasAfter) {
    throw new Error('default_action and after must be provided together');
  }
  if (!isOwnerQuestionDefaultAction(defaultAction)) {
    throw new Error(`default_action must be one of ${OWNER_QUESTION_DEFAULT_ACTIONS.join(', ')}`);
  }
  if (typeof after !== 'string' || parseHoldDurationMs(after) === null) {
    throw new Error('after must be a relative duration such as 30m, 24h or 7d');
  }
  return { default_action: defaultAction.trim() as OwnerQuestionDefaultActionV1, after: after.trim() };
}

/** The fields of one `merge hold released` comment. `rh board post release` renders them. */
export interface MergeHoldReleaseCommentFieldsV1 {
  /** Optional park category cleared by this release; must be paired with `subject`. */
  readonly category?: AutopilotParkCategory | null;
  /** Optional 40-hex PR head SHA bound to this park release; must be paired with `category`. */
  readonly subject?: string | null;
  /** The release decision, and who made it. */
  readonly reason: string;
}

export interface ParsedMergeHoldReleaseV1 {
  readonly category: AutopilotParkCategory | null;
  readonly subject: string | null;
  readonly reason: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/iu;
const normalizeFullSha = (value: string | null): string | null =>
  (value !== null && FULL_SHA.test(value.trim()) ? value.trim().toLowerCase() : null);

function uniqueField(lines: readonly string[], name: string): { readonly present: boolean; readonly value: string | null } {
  const matches = lines.filter(line => line.startsWith(`${name}:`));
  if (matches.length === 0) return { present: false, value: null };
  if (matches.length > 1 || !matches[0]!.startsWith(`${name}: `)) return { present: true, value: null };
  const trimmed = matches[0]!.slice(name.length + 2).trim();
  return { present: true, value: trimmed === '' ? null : trimmed };
}

/** One `merge hold` comment: the header, optional `Issues:`, optional park lines, optional owner-question default/after lines, the reason, and optional owner inbox metadata. */
export function renderMergeHoldComment(fields: MergeHoldCommentFieldsV1): string {
  const defaultPair = validateHoldDefaultPair(fields.park, fields.default_action, fields.after);
  return [
    MERGE_HOLD_HEADER,
    ...(fields.issues === null ? [] : [`Issues: ${fields.issues.map(issue => `#${issue}`).join(' ')}`]),
    ...(fields.park != null ? [`Category: ${fields.park}`, 'Non-blocking: true'] : []),
    ...(defaultPair === null ? [] : [`Default: ${defaultPair.default_action}`, `After: ${defaultPair.after}`]),
    `Reason: ${fields.reason}`,
    ...(fields.recommendation != null ? [`Recommendation: ${fields.recommendation}`] : []),
    ...(fields.deadline != null ? [`Deadline: ${fields.deadline}`] : []),
  ].join('\n');
}

/** One `merge hold released` comment. It ends every older hold on the same thread that it is strictly newer than. */
export function renderMergeHoldReleaseComment(fields: MergeHoldReleaseCommentFieldsV1): string {
  return [
    MERGE_HOLD_RELEASED_HEADER,
    ...(fields.category != null ? [`Category: ${fields.category}`] : []),
    ...(fields.subject != null ? [`Subject: ${fields.subject.toLowerCase()}`] : []),
    `Reason: ${fields.reason}`,
  ].join('\n');
}

/** Parse one `repo-harness merge hold released` body; returns null on header/field errors, duplicates, or half-bound category/subject. */
export function parseMergeHoldRelease(body: string): ParsedMergeHoldReleaseV1 | null {
  const [header, ...fields] = body.replace(/\r\n/gu, '\n').split('\n');
  if (header!.trim() !== MERGE_HOLD_RELEASED_HEADER) return null;
  const reason = uniqueField(fields, 'Reason');
  if (!reason.present || reason.value === null) return null;
  const category = uniqueField(fields, 'Category');
  const subject = uniqueField(fields, 'Subject');
  if (!category.present && !subject.present) return Object.freeze({ category: null, subject: null, reason: reason.value });
  const normalizedSubject = category.present && subject.present && isAutopilotParkCategory(category.value) ? normalizeFullSha(subject.value) : null;
  return normalizedSubject === null ? null : Object.freeze({ category: category.value as AutopilotParkCategory, subject: normalizedSubject, reason: reason.value });
}

/** The refusal detail of a required check that is not `success`: the reason of an unavailable read, or each context that is not `success`. */
export function requiredCheckDetail(check: BoardRequiredCheckV1): string {
  if (check.status === 'unavailable') return `required contexts unavailable: ${check.reason}`;
  return check.contexts.filter(context => context.status !== 'success').map(context => `${context.name} is ${context.status}`).join(', ');
}

export interface BoardMergeHoldParkV1 {
  readonly category: AutopilotParkCategory;
  readonly reason: string;
  readonly default_action?: string | null;
  readonly after?: string | null;
}

export function isMergePark(value: unknown): value is BoardMergeHoldParkV1 {
  if (!isRecord(value) || !isAutopilotParkCategory(value.category) || typeof value.reason !== 'string' || value.reason.trim() === '') {
    return false;
  }
  const hasDefault = value.default_action !== undefined && value.default_action !== null;
  const hasAfter = value.after !== undefined && value.after !== null;
  if (!hasDefault && !hasAfter) return true;
  return value.category === 'owner_question'
    && isOwnerQuestionDefaultAction(value.default_action)
    && parseHoldDurationMs(value.after) !== null;
}

export interface BoardMergeHoldRecordV1 {
  readonly comment_url: string;
  /** The `Issues:` line of a parent hold; null holds every item of the thread. Always null on an issue or a PR thread. */
  readonly issues: readonly number[] | null;
  /** Comment creation timestamp (ISO 8601), populated on parked hold records for timeout evaluation. */
  readonly created_at?: string;
  /** Present only when the hold is a valid typed non-blocking park (`Category:` + `Non-blocking: true` + `Reason:`). */
  readonly park?: BoardMergeHoldParkV1;
}

export type BoardMergeHoldV1 =
  | { readonly status: 'none' }
  | { readonly status: 'held'; readonly holds: readonly BoardMergeHoldRecordV1[] }
  /** The read is truncated and no release in it is strictly newer than its oldest comment: an omitted hold can still be in force. */
  | { readonly status: 'unknown'; readonly reason: 'comments_truncated' };

function parseParkFields(body: string): BoardMergeHoldParkV1 | undefined {
  const category = field(body, 'Category');
  const nonBlocking = field(body, 'Non-blocking');
  const reason = field(body, 'Reason');
  if (!isAutopilotParkCategory(category) || nonBlocking !== 'true' || reason === null || reason === '') return undefined;
  if (category === 'owner_question') {
    const lines = body.replace(/\r\n/gu, '\n').split('\n').slice(1);
    const defaultField = uniqueField(lines, 'Default');
    const afterField = uniqueField(lines, 'After');
    if (defaultField.present && afterField.present
      && defaultField.value !== null && afterField.value !== null
      && isOwnerQuestionDefaultAction(defaultField.value)
      && parseHoldDurationMs(afterField.value) !== null) {
      return Object.freeze({ category, reason, default_action: defaultField.value, after: afterField.value });
    }
  }
  return Object.freeze({ category, reason });
}

function activeMergeHolds(page: BoardCommentPageV1, released: string | undefined) {
  return protocolComments(page, MERGE_HOLD_HEADER).filter(record => released === undefined || record.created_at >= released);
}

const hasBoundReleaseField = (body: string): boolean => body.replace(/\r\n/gu, '\n').split('\n').slice(1)
  .some(line => line.startsWith('Category:') || line.startsWith('Subject:'));

const newestPlainReleaseTime = (page: BoardCommentPageV1): string | undefined =>
  newestProtocolComment(page, MERGE_HOLD_RELEASED_HEADER, comment => !hasBoundReleaseField(comment.body))?.created_at;

function boundParkReleaseTimes(page: BoardCommentPageV1, headSha: string | null): ReadonlyMap<AutopilotParkCategory, number> {
  const times = new Map<AutopilotParkCategory, number>();
  if (page.truncated || headSha === null) return times;
  for (const record of protocolComments(page, MERGE_HOLD_RELEASED_HEADER)) {
    const parsed = parseMergeHoldRelease(record.body);
    if (parsed === null || parsed.category === null || parsed.subject !== headSha) continue;
    const sec = commentSecond(record.created_at);
    if (sec === null) continue;
    const prior = times.get(parsed.category);
    if (prior === undefined || sec > prior) times.set(parsed.category, sec);
  }
  return times;
}

/** A visible active hold needs the older page to rule out another hold on the same thread. */
export function mergeHoldNeedsFullThread(page: BoardCommentPageV1): boolean {
  if (!page.truncated) return false;
  return activeMergeHolds(page, newestPlainReleaseTime(page)).length > 0;
}

/**
 * Every hold of one thread stays in force until a strictly newer plain release on
 * that thread. A bound release (`Category:` + `Subject:`) applies only to a matching
 * park on a complete PR thread at the current `headSha` (never an ordinary stop,
 * another park category, an issue/parent hold, or a truncated thread). `scoped`
 * reads the `Issues:` line (the parent).
 */
export function readMergeHold(page: BoardCommentPageV1, scoped: boolean, headSha?: string | null): BoardMergeHoldV1 {
  const released = newestPlainReleaseTime(page);
  const boundary = page.comments.map(comment => comment.created_at).sort()[0];
  if (page.truncated && (released === undefined || boundary === undefined || released <= boundary)) return { status: 'unknown', reason: 'comments_truncated' };
  const boundTimes = scoped ? new Map<AutopilotParkCategory, number>() : boundParkReleaseTimes(page, normalizeFullSha(headSha ?? null));
  const holds = activeMergeHolds(page, released)
    .flatMap((record) => {
      const line = record.body.replace(/\r\n/gu, '\n').split('\n').find(entry => entry.startsWith('Issues: '));
      const issues = !scoped || line === undefined ? [] : [...line.matchAll(/#([1-9][0-9]*)/gu)].map(match => Number(match[1]));
      const park = line === undefined ? parseParkFields(record.body) : undefined;
      if (park !== undefined) {
        const boundSec = boundTimes.get(park.category);
        const holdSec = commentSecond(record.created_at);
        if (boundSec !== undefined && holdSec !== null && boundSec > holdSec) return [];
      }
      return [Object.freeze({
        comment_url: record.url,
        issues: issues.length === 0 ? null : Object.freeze(issues),
        ...(park === undefined ? {} : { created_at: record.created_at, park }),
      })];
    });
  return holds.length === 0 ? { status: 'none' } : { status: 'held', holds: Object.freeze(holds) };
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

export interface BoardBlockerRefV1 {
  readonly repository: string;
  readonly number: number;
}

type BoardBlockerNode = { readonly state: 'open' | 'closed'; readonly blocked_by: readonly BoardIssueDependencyV1[] };

export interface BoardExternalBlockerV1 extends BoardBlockerRefV1, BoardBlockerNode {
  readonly parked: boolean;
}

export function blockerKey(ref: BoardBlockerRefV1): string {
  return `${ref.repository.toLowerCase()}#${ref.number}`;
}

/** Visit each reachable open dependency once, even if the graph crosses repositories or has a cycle. */
export function reachableOpenBlockers(
  repository: string,
  seeds: readonly number[],
  lookup: (ref: BoardBlockerRefV1) => BoardBlockerNode | undefined,
): ReadonlyMap<string, BoardBlockerRefV1> {
  const seen = new Set<string>();
  const blockers = new Map<string, BoardBlockerRefV1>();
  const follow = (ref: BoardBlockerRefV1, node: BoardBlockerNode | undefined): BoardBlockerRefV1[] =>
    (node?.blocked_by ?? []).filter(edge => edge.state === 'open').map(edge => ({ repository: edge.repository ?? ref.repository, number: edge.number }));
  const pending = seeds.flatMap(number => {
    const ref = { repository, number };
    return follow(ref, lookup(ref));
  });
  while (pending.length > 0) {
    const ref = pending.pop()!;
    const key = blockerKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const node = lookup(ref);
    if (node?.state === 'closed') continue;
    blockers.set(key, ref);
    pending.push(...follow(ref, node));
  }
  return blockers;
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

/** Explicit auto-pilot owner-park boundary: strictly I1 credentials, I2 irreversible deletion, and production deployment. */
export const AUTOPILOT_OWNER_PARK_PATHS = Object.freeze({
  high_security_uncertain: Object.freeze([
    'src/core/security/**', 'src/effects/evidence/secret-env.ts', 'src/effects/host-config/gate.ts',
    'src/cli/installer/uninstall.ts', 'src/effects/operator/worktree-cleanup-removal.ts',
    'scripts/ship-worktrees.sh', 'scripts/worktree-merge-lib.sh',
  ]),
  deployment_request: Object.freeze(['scripts/release-owner-steps.sh', 'deploy/sql/**']),
} as const);

const matchesOwnerParkPath = (path: string, pattern: string): boolean => (pattern.endsWith('/**')
  ? path.startsWith(pattern.slice(0, -2)) && path.length > pattern.length - 2 : path === pattern);
const matchedOwnerParkPaths = (paths: readonly string[], patterns: readonly string[]): string[] =>
  [...new Set(paths.filter(path => patterns.some(pattern => matchesOwnerParkPath(path, pattern))))];

/** All distinct owner-park categories required by a PR's changed/renamed paths and credential label. */
export function autopilotParkRequirements(paths: readonly string[] | null, touchesCredentials: boolean): readonly BoardMergeHoldParkV1[] {
  const parks: BoardMergeHoldParkV1[] = [];
  if (touchesCredentials) parks.push({ category: 'high_security_uncertain', reason: 'Decide the I1 scope for this credential item.' });
  else if (paths === null) parks.push({ category: 'high_security_uncertain', reason: 'Confirm the changed paths and their owner boundary.' });
  else {
    const security = matchedOwnerParkPaths(paths, AUTOPILOT_OWNER_PARK_PATHS.high_security_uncertain);
    if (security.length > 0) parks.push({ category: 'high_security_uncertain', reason: `Decide the I1/I2 scope for ${security.join(', ')}.` });
  }
  const deployment = paths === null ? [] : matchedOwnerParkPaths(paths, AUTOPILOT_OWNER_PARK_PATHS.deployment_request);
  if (deployment.length > 0) parks.push({ category: 'deployment_request', reason: `Decide production publication for ${deployment.join(', ')}.` });
  return parks;
}

/** Auto-pilot parking reads both sides of renames and applies only `AUTOPILOT_OWNER_PARK_PATHS`, `touches:credentials`, and incomplete paths. */
export function autopilotParkRequirement(paths: readonly string[] | null, touchesCredentials: boolean): BoardMergeHoldParkV1 | null {
  return autopilotParkRequirements(paths, touchesCredentials)[0] ?? null;
}

const commentSecond = (createdAt: string): number | null => {
  const ms = Date.parse(createdAt);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
};

/**
 * True only when the thread is complete (`truncated === false`), a prior valid write-access park hold matching `category` exists,
 * and a strictly newer (`releaseTime > parkTime`, never same-second) write-access release matches `Category:` and normalized 40-hex `Subject: <headSha>`.
 */
export function isAutopilotParkReleased(page: BoardCommentPageV1, category: AutopilotParkCategory, headSha: string): boolean {
  const normalizedHeadSha = page.truncated || !isAutopilotParkCategory(category) ? null : normalizeFullSha(headSha);
  if (normalizedHeadSha === null) return false;
  let latestParkSec: number | null = null;
  for (const record of protocolComments(page, MERGE_HOLD_HEADER)) {
    if (record.body.replace(/\r\n/gu, '\n').split('\n').some(entry => entry.startsWith('Issues: '))
      || parseParkFields(record.body)?.category !== category) continue;
    const parkSec = commentSecond(record.created_at);
    if (parkSec === null) return false;
    if (latestParkSec === null || parkSec > latestParkSec) latestParkSec = parkSec;
  }
  if (latestParkSec === null) return false;
  return protocolComments(page, MERGE_HOLD_RELEASED_HEADER).some((record) => {
    const releaseSec = commentSecond(record.created_at);
    if (releaseSec === null || releaseSec <= latestParkSec) return false;
    const parsed = parseMergeHoldRelease(record.body);
    return parsed !== null && parsed.category === category && parsed.subject === normalizedHeadSha;
  });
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

/** The newest active park on this thread, using the same release and write-access rules as merge. */
export function readParkedItem(kind: AutopilotParkedItemV1['kind'], number: number, comments: BoardCommentPageV1): AutopilotParkedItemV1 | null {
  const hold = readMergeHold(comments, true);
  if (hold.status !== 'held') return null;
  const park = hold.holds.filter(record => record.park !== undefined).at(-1)?.park;
  return park === undefined ? null : { kind, number, ...park };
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
