import { isGitOid } from '../evidence/git-oid';
import { isRecord } from '../evidence/is-record';
import {
  AUTOPILOT_OWNER_PARK_PATHS,
  isAutopilotParkCategory,
  matchedOwnerParkPaths,
  type AutopilotParkCategory,
  type AutopilotParkedItemV1,
} from './autopilot';
import { GITHUB_REPOSITORY, formatIssueRef, parseIssueRef, type IssueRefV1 } from './github-repository';
import { BoardSourceError, field, newestProtocolComment, protocolComments, type BoardCommentPageV1, type BoardIssueDependencyV1 } from './source';

export { AUTOPILOT_OWNER_PARK_PATHS };

export const MERGE_HOLD_HEADER = 'repo-harness merge hold';
export const MERGE_HOLD_RELEASED_HEADER = 'repo-harness merge hold released';

/** The fields of one `merge hold` comment, as `templates.md` names them. `rh board post hold` renders them. */
export interface MergeHoldCommentFieldsV1 {
  /** The issues that the hold narrows to; null holds every item of the thread. Only a parent hold carries the line. */
  readonly issues: readonly IssueRefV1[] | null;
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

export const OWNER_QUESTION_RELEASE_ACTIONS: ReadonlySet<string> = new Set(['proceed', 'release']);
export const OWNER_QUESTION_DECISION_ACTIONS: ReadonlySet<string> = new Set(['defer', 'shelve', 'keep_held']);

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
  /** Optional full PR head SHA bound to this park release; must be paired with `category`. */
  readonly subject?: string | null;
  /** The release decision, and who made it. */
  readonly reason: string;
}

export interface ParsedMergeHoldReleaseV1 {
  readonly category: AutopilotParkCategory | null;
  readonly subject: string | null;
  readonly reason: string;
}

export const normalizeFullSha = (value: string | null): string | null => {
  const sha = value?.trim().toLowerCase() ?? null;
  return isGitOid(sha) ? sha : null;
};

function uniqueField(lines: readonly string[], name: string): { readonly present: boolean; readonly value: string | null } {
  const matches = lines.filter(line => line.startsWith(`${name}:`));
  if (matches.length === 0) return { present: false, value: null };
  if (matches.length > 1 || !matches[0]!.startsWith(`${name}: `)) return { present: true, value: null };
  const trimmed = matches[0]!.slice(name.length + 2).trim();
  return { present: true, value: trimmed === '' ? null : trimmed };
}

/** Repository context for resolving and matching a parent-scoped merge hold. */
export interface MergeHoldRepositoryContextV1 {
  /** Repository of the parent issue that holds the comment. */
  readonly parentRepository: string;
  /** Repository of the board or pull request evaluated against the hold; defaults to `parentRepository`. */
  readonly boardRepository?: string;
}

/**
 * Parse one issue reference from a merge hold (`#<n>`, `<n>`, or `<owner>/<repo>#<n>`).
 * Reuses `parseIssueRef` as the single parser authority.
 */
export function parseHoldIssueRef(text: string): IssueRefV1 | null {
  if (text.startsWith('#')) {
    const parsed = parseIssueRef(text.slice(1));
    return parsed !== null && parsed.repository === null ? Object.freeze(parsed) : null;
  }
  const parsed = parseIssueRef(text);
  return parsed === null ? null : Object.freeze(parsed);
}

/** Canonical case-insensitive key for one hold issue ref. */
export function holdIssueKey(ref: IssueRefV1): string {
  return ref.repository === null ? `#${ref.number}` : blockerKey({ repository: ref.repository, number: ref.number });
}

function validatedHoldIssueRef(ref: IssueRefV1): IssueRefV1 {
  const text = ref.repository === null ? String(ref.number) : `${ref.repository}#${ref.number}`;
  const parsed = parseIssueRef(text);
  if (parsed === null) throw new Error(`invalid hold issue ref: ${JSON.stringify(ref)}`);
  return Object.freeze(parsed);
}

/**
 * Resolve one hold issue ref to an explicit `{ repository, number }` key.
 * A bare `<n>` names an issue in the parent's own repository when the parent is in the board repository,
 * and fails closed with `BoardSourceError` when the parent lives in another repository than the board/PR.
 */
export function resolveHoldIssueRef(
  ref: IssueRefV1,
  context: MergeHoldRepositoryContextV1 & { readonly commentUrl?: string },
): BoardBlockerRefV1 {
  const { parentRepository } = context;
  const boardRepository = context.boardRepository ?? parentRepository;
  const where = context.commentUrl === undefined ? '' : ` (${context.commentUrl})`;
  if (!GITHUB_REPOSITORY.test(parentRepository) || !GITHUB_REPOSITORY.test(boardRepository)) {
    throw new BoardSourceError(`scoped merge hold${where} requires valid <owner>/<repo> parent and board repositories`);
  }
  if (ref.repository !== null) {
    const validated = parseIssueRef(`${ref.repository}#${ref.number}`);
    if (validated === null || validated.repository === null) {
      throw new BoardSourceError(`scoped merge hold${where} has invalid issue ref ${formatIssueRef(ref)}`);
    }
    return Object.freeze({ repository: validated.repository, number: validated.number });
  }
  if (parentRepository.toLowerCase() !== boardRepository.toLowerCase()) {
    throw new BoardSourceError(
      `scoped merge hold${where} on cross-repository parent ${parentRepository} contains unqualified issue ref #${ref.number}; qualify each issue as <owner>/<repo>#<n> (cannot assume ${boardRepository})`,
    );
  }
  const validated = parseIssueRef(String(ref.number));
  if (validated === null) {
    throw new BoardSourceError(`scoped merge hold${where} has invalid issue number ${ref.number}`);
  }
  return Object.freeze({ repository: parentRepository, number: validated.number });
}

/** True when a merge hold record covers any issue in `issues` of `context.boardRepository` (always matching repository + number). */
export function holdRecordMatchesIssues(
  record: Pick<BoardMergeHoldRecordV1, 'issues' | 'comment_url'>,
  issues: readonly number[],
  context: MergeHoldRepositoryContextV1,
): boolean {
  if (record.issues === null) return true;
  const boardRepository = context.boardRepository ?? context.parentRepository;
  // Resolve every ref before checking targets so an unqualified ref on a cross-repository parent always fails closed.
  const resolved = record.issues.map(ref => resolveHoldIssueRef(ref, { ...context, commentUrl: record.comment_url }));
  const targets = new Set(issues.map(number => blockerKey({ repository: boardRepository, number })));
  return resolved.some(ref => targets.has(blockerKey(ref)));
}

function parseHoldIssuesLine(rawValue: string, commentUrl: string): readonly IssueRefV1[] {
  const normalized = rawValue.replace(/,\s*$/u, '').trimEnd();
  if (normalized === '') {
    throw new BoardSourceError(
      `merge hold (${commentUrl}) has invalid issue ref ${JSON.stringify(rawValue)} in Issues: line; expected #<n>, <n>, or <owner>/<repo>#<n>`,
    );
  }
  const tokens = normalized.split(/(?:\s*,\s*|\s+)/u);
  const refs: IssueRefV1[] = [];
  for (const token of tokens) {
    const parsed = parseHoldIssueRef(token);
    if (parsed === null) {
      throw new BoardSourceError(
        `merge hold (${commentUrl}) has invalid issue ref ${JSON.stringify(token)} in Issues: line; expected #<n>, <n>, or <owner>/<repo>#<n>`,
      );
    }
    refs.push(parsed);
  }
  return Object.freeze(refs);
}

/** One `merge hold` comment: the header, optional `Issues:`, optional park lines, optional owner-question default/after lines, the reason, and optional owner inbox metadata. */
export function renderMergeHoldComment(fields: MergeHoldCommentFieldsV1): string {
  const defaultPair = validateHoldDefaultPair(fields.park, fields.default_action, fields.after);
  let issuesLine: string | null = null;
  if (fields.issues !== null) {
    if (fields.issues.length === 0) throw new Error('issues must be non-empty when present');
    issuesLine = `Issues: ${fields.issues.map(ref => formatIssueRef(validatedHoldIssueRef(ref))).join(' ')}`;
  }
  return [
    MERGE_HOLD_HEADER,
    ...(issuesLine === null ? [] : [issuesLine]),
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
  readonly issues: readonly IssueRefV1[] | null;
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
export function readMergeHold(
  page: BoardCommentPageV1,
  scoped: boolean,
  headSha?: string | null,
  context?: MergeHoldRepositoryContextV1,
): BoardMergeHoldV1 {
  const released = newestPlainReleaseTime(page);
  const boundary = page.comments.map(comment => comment.created_at).sort()[0];
  if (page.truncated && (released === undefined || boundary === undefined || released <= boundary)) return { status: 'unknown', reason: 'comments_truncated' };
  const boundTimes = scoped ? new Map<AutopilotParkCategory, number>() : boundParkReleaseTimes(page, normalizeFullSha(headSha ?? null));
  const holds = activeMergeHolds(page, released)
    .flatMap((record) => {
      const lines = record.body.replace(/\r\n/gu, '\n').split('\n').slice(1);
      const issuesField = uniqueField(lines, 'Issues');
      let issues: readonly IssueRefV1[] | null = null;
      if (scoped && issuesField.present) {
        if (issuesField.value === null) {
          throw new BoardSourceError(`merge hold (${record.url}) has empty or duplicated Issues: line`);
        }
        const parsed = parseHoldIssuesLine(issuesField.value, record.url);
        issues = context === undefined
          ? parsed
          : Object.freeze(parsed.map(ref => resolveHoldIssueRef(ref, { ...context, commentUrl: record.url })));
      }
      const park = !issuesField.present ? parseParkFields(record.body) : undefined;
      if (park !== undefined) {
        const boundSec = boundTimes.get(park.category);
        const holdSec = commentSecond(record.created_at);
        if (boundSec !== undefined && holdSec !== null && boundSec > holdSec) return [];
      }
      return [Object.freeze({
        comment_url: record.url,
        issues,
        ...(park === undefined ? {} : { created_at: record.created_at, park }),
      })];
    });
  return holds.length === 0 ? { status: 'none' } : { status: 'held', holds: Object.freeze(holds) };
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

export const commentSecond = (createdAt: string): number | null => {
  const ms = Date.parse(createdAt);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
};

/**
 * True only when the thread is complete (`truncated === false`), a prior valid write-access park hold matching `category` exists,
 * and a strictly newer (`releaseTime > parkTime`, never same-second) write-access release matches `Category:` and normalized full `Subject: <headSha>`.
 */
export function isAutopilotParkReleased(page: BoardCommentPageV1, category: AutopilotParkCategory, headSha: string): boolean {
  const normalizedHeadSha = page.truncated || !isAutopilotParkCategory(category) ? null : normalizeFullSha(headSha);
  if (normalizedHeadSha === null) return false;
  let latestParkSec: number | null = null;
  for (const record of protocolComments(page, MERGE_HOLD_HEADER)) {
    const lines = record.body.replace(/\r\n/gu, '\n').split('\n').slice(1);
    if (uniqueField(lines, 'Issues').present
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
/** The newest active park on this thread, using the same release and write-access rules as merge. */
export function readParkedItem(kind: AutopilotParkedItemV1['kind'], number: number, comments: BoardCommentPageV1): AutopilotParkedItemV1 | null {
  const hold = readMergeHold(comments, false);
  if (hold.status !== 'held') return null;
  const park = hold.holds.filter(record => record.park !== undefined).at(-1)?.park;
  return park === undefined ? null : { kind, number, ...park };
}
