import { parseAcceptanceRecord, protocolComments, type BoardCommentPageV1 } from './protocol-comments';

export const BOARD_DAY_KIND = 'repo-harness.board-day';
export const BOARD_DAY_PROTOCOL = 2 as const;

export const DAY_EVENT_KINDS = [
  'opened', 'work_started', 'commit_observed', 'check_started', 'check_failed', 'check_passed',
  'review_started', 'review_returned', 'review_passed', 'merged', 'closed',
] as const;
export type DayEventKind = (typeof DAY_EVENT_KINDS)[number];

export const DAY_ROLES = ['worker', 'gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const;
export type DayRole = (typeof DAY_ROLES)[number];

/** One fact with the time at which its source recorded it. */
export interface DayEventV1 {
  readonly id: string;
  readonly at: string;
  readonly kind: DayEventKind;
  readonly pull_request: number;
  /** The exact commit of the fact; null when the source names none. */
  readonly head_sha: string | null;
  /** The record that proves the fact. Two facts of one kind never share it. */
  readonly source_ref: string;
  /** The author time of an observed commit. It is not the time of work: an old commit can arrive today. */
  readonly commit_time: string | null;
  /** The failed checks, or the model or runtime that worked. Null when the source names none. */
  readonly detail: string | null;
  /** The responsible brain role explicitly recorded by the source; null when unrecorded. */
  readonly role?: DayRole | null;
  /** The model explicitly recorded by the source; null when unrecorded. */
  readonly model?: string | null;
}

/** One BoardDay fact with explicit nullable role and model fields. */
export interface BoardDayEventV2 extends DayEventV1 {
  readonly role: DayRole | null;
  readonly model: string | null;
}

export interface DayCheckV1 {
  readonly id: string;
  readonly name: string;
  readonly started_at: string | null;
  /** Null while the check runs. */
  readonly completed_at: string | null;
  readonly result: 'passed' | 'failed' | 'inconclusive' | null;
}

export interface DayCommitV1 {
  readonly oid: string;
  readonly authored_at: string;
  /** When GitHub received the commit as a head: the time of its first check suite. Null when it has none. */
  readonly observed_at: string | null;
  readonly checks: readonly DayCheckV1[];
}

export interface DayPullRequestV1 {
  readonly number: number;
  /** The title of now, not of the day. */
  readonly title: string;
  readonly issues: readonly number[];
  readonly created_at: string;
  readonly merged_at: string | null;
  readonly closed_at: string | null;
  readonly commits: readonly DayCommitV1[];
  readonly reviews: readonly { readonly id: string; readonly state: 'approved' | 'changes_requested'; readonly submitted_at: string; readonly head_sha: string | null }[];
  readonly comments: BoardCommentPageV1;
  /** Sources that GitHub returned only in part. */
  readonly truncated: readonly ('commits' | 'checks' | 'reviews')[];
}

/** A seat that `rh` started, from the lifecycle index of this machine. */
export interface DayLaunchV1 {
  readonly kind: 'worker' | 'review';
  readonly receipt: string;
  readonly runtime: string | null;
  readonly at: string;
  readonly issues: readonly number[];
  readonly pull_request: number | null;
  /** Observation linking a prior issue start to an exact later PR. */
  readonly linked_at?: string;
  readonly seat: string;
  readonly model: string | null;
}

export type DayStage = 'build' | 'test' | 'review' | 'merged' | 'closed';

export interface DayCardV1 {
  readonly pull_request: number;
  readonly stage: DayStage;
  /** The time at which the card came to this stage. */
  readonly since: string;
  /** Why the work cannot go on. It does not move the card. */
  readonly blocked: 'check_failed' | 'review_returned' | null;
  /** The id of the event that blocks the card; null when nothing does. */
  readonly blocked_by: string | null;
}

const time = (at: string): number => Date.parse(at);
const byTime = (a: DayEventV1, b: DayEventV1): number =>
  time(a.at) - time(b.at) || a.pull_request - b.pull_request || DAY_EVENT_KINDS.indexOf(a.kind) - DAY_EVENT_KINDS.indexOf(b.kind);

function makeEvent(pr: number, kind: DayEventKind, at: string, source_ref: string, rest: Partial<Pick<BoardDayEventV2, 'head_sha' | 'commit_time' | 'detail' | 'role' | 'model'>> = {}): BoardDayEventV2 {
  return { id: `${pr}:${kind}:${source_ref}`, at, kind, pull_request: pr, source_ref, head_sha: null, commit_time: null, detail: null, role: null, model: null, ...rest };
}

/** The checks of one commit are one test round: it starts with the first check and ends with the first failure or the last pass. */
function checkEvents(pr: number, commit: DayCommitV1): BoardDayEventV2[] {
  const started = commit.checks.flatMap(check => check.started_at ?? check.completed_at ?? []).sort((a, b) => time(a) - time(b))[0];
  if (started === undefined) return [];
  const round = `${commit.oid}:${commit.checks.map(check => check.id).sort().join(',')}`;
  const event = (kind: DayEventKind, at: string, detail: string | null = null): BoardDayEventV2 => makeEvent(pr, kind, at, round, { head_sha: commit.oid, detail });
  const events = [event('check_started', started)];
  const failed = commit.checks.filter(check => check.result === 'failed' && check.completed_at !== null)
    .sort((a, b) => time(a.completed_at!) - time(b.completed_at!));
  if (failed.length > 0) return [...events, event('check_failed', failed[0]!.completed_at!, failed.map(check => check.name).join(', '))];
  if (commit.checks.some(check => check.result !== 'passed' || check.completed_at === null)) return events;
  return [...events, event('check_passed', commit.checks.map(check => check.completed_at!).sort((a, b) => time(b) - time(a))[0]!)];
}

/** A claim comment is often published with its record, so it does not prove when a review started. */
function reviewEvents(pr: DayPullRequestV1): BoardDayEventV2[] {
  return [
    ...pr.reviews.map(review => makeEvent(pr.number, review.state === 'approved' ? 'review_passed' : 'review_returned', review.submitted_at, review.id, { head_sha: review.head_sha })),
    ...protocolComments(pr.comments, 'repo-harness acceptance record').flatMap(comment => (parseAcceptanceRecord(comment) ?? []).map((row, index) => makeEvent(
      pr.number, row.verdict === 'PASS' ? 'review_passed' : 'review_returned', comment.created_at, `${comment.url}:${index}`, { head_sha: row.subject_sha, detail: row.harness ?? row.model, role: row.seat, model: row.model }))),
  ];
}

const REVIEW_ROLES: ReadonlySet<string> = new Set(['gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer']);
export function launchRole(launch: Pick<DayLaunchV1, 'kind' | 'seat'>): DayRole | null {
  if (launch.kind === 'worker') return 'worker';
  return REVIEW_ROLES.has(launch.seat) ? (launch.seat as DayRole) : null;
}

/**
 * A start belongs to the explicitly named pull request. An issue-only receipt
 * proves local work began, but a day-filtered list cannot establish its PR.
 * Keep it out of PR coverage until actual linkage is observed.
 */
function launchEvents(pulls: readonly DayPullRequestV1[], launches: readonly DayLaunchV1[]): BoardDayEventV2[] {
  return launches.flatMap((launch) => {
    if (launch.pull_request === null) return [];
    const matches = pulls.filter(pr => pr.number === launch.pull_request
      && (launch.kind === 'review' || launch.issues.length === 0 || pr.issues.some(issue => launch.issues.includes(issue))));
    const pr = matches.length === 1 ? matches[0]! : null;
    const end = pr?.merged_at ?? pr?.closed_at ?? null;
    if (pr === null || (end !== null && (time(launch.at) > time(end) || (launch.linked_at !== undefined && time(launch.linked_at) > time(end))))) return [];
    return [makeEvent(pr.number, launch.kind === 'worker' ? 'work_started' : 'review_started', launch.at, launch.receipt, { detail: launch.runtime ?? launch.model, role: launchRole(launch), model: launch.model })];
  });
}

export function dayEvents(pulls: readonly DayPullRequestV1[], launches: readonly DayLaunchV1[]): BoardDayEventV2[] {
  return [
    ...launchEvents(pulls, launches),
    ...pulls.flatMap(pr => [
      makeEvent(pr.number, 'opened', pr.created_at, 'pull_request'),
      ...pr.commits.flatMap(commit => [
        ...(commit.observed_at === null ? [] : [makeEvent(pr.number, 'commit_observed', commit.observed_at, commit.oid, { head_sha: commit.oid, commit_time: commit.authored_at })]),
        ...checkEvents(pr.number, commit),
      ]),
      ...reviewEvents(pr),
      ...(pr.merged_at !== null ? [makeEvent(pr.number, 'merged', pr.merged_at, 'pull_request')]
        : pr.closed_at !== null ? [makeEvent(pr.number, 'closed', pr.closed_at, 'pull_request')] : []),
    ]),
  ].sort(byTime);
}

/**
 * Where each pull request stands at `at`. Live and replay use this one rule. A failed check or a returned review
 * marks the card in its place; only a new worker or a new commit moves it back to build.
 */
interface DayCardEvidence extends DayCardV1 {
  readonly agentEvent: DayEventV1 | null;
  readonly activityEvent: DayEventV1 | null;
  readonly makerEvent: DayEventV1 | null;
}

export function dayCardsWithAgent(events: readonly DayEventV1[], at: string): DayCardEvidence[] {
  const cards = new Map<number, DayCardEvidence & { readonly head: string | null; readonly heads: readonly string[]; readonly checkFailed: string | null; readonly reviewReturned: string | null }>();
  for (const event of [...events].sort(byTime)) {
    if (time(event.at) > time(at)) break;
    const card = cards.get(event.pull_request);
    // A merge is terminal; a closed PR may be reopened or merged later.
    // Only that explicit GitHub evidence revives it, not an old check or commit.
    if (card?.stage === 'merged' || (card?.stage === 'closed' && event.kind !== 'opened' && event.kind !== 'merged')) continue;
    const head = card?.head ?? null;
    const replaced = event.head_sha !== null && event.head_sha !== head && (card?.heads.includes(event.head_sha) ?? false);
    const named = event.head_sha ?? head;
    const same = named === head;
    const failed = same ? card?.checkFailed ?? null : null;
    const returned = same ? card?.reviewReturned ?? null : null;
    const put = (stage: DayStage, nextHead = head, checkFailed = failed, reviewReturned = returned): void => {
      const namesAgent = (stage === 'build' && event.kind === 'work_started')
        || (stage === 'review' && ['review_started', 'review_returned', 'review_passed'].includes(event.kind));
      const sameStation = card?.stage === stage && nextHead === head;
      const agentEvent = namesAgent ? event : sameStation ? card.agentEvent : null;
      const starts = (stage === 'build' && event.kind === 'work_started')
        || (stage === 'test' && event.kind === 'check_started') || (stage === 'review' && event.kind === 'review_started');
      const ends = (stage === 'build' && (event.kind === 'opened' || event.kind === 'commit_observed'))
        || (stage === 'test' && (event.kind === 'check_failed' || event.kind === 'check_passed'))
        || (stage === 'review' && (event.kind === 'review_returned' || event.kind === 'review_passed'));
      const activityEvent = starts ? event : ends || !sameStation ? null : card?.activityEvent ?? null;
      const makerEvent = event.kind === 'work_started' ? event : card?.makerEvent ?? null;
      cards.set(event.pull_request, {
        pull_request: event.pull_request, stage, blocked: reviewReturned !== null ? 'review_returned' : checkFailed !== null ? 'check_failed' : null, blocked_by: reviewReturned ?? checkFailed,
        head: nextHead, heads: nextHead === null || card?.heads.includes(nextHead) ? card?.heads ?? [] : [...card?.heads ?? [], nextHead],
        checkFailed, reviewReturned, agentEvent, activityEvent, makerEvent, since: card?.stage === stage ? card.since : event.at,
      });
    };
    // Only a previously observed, replaced head is known to be old.
    // Results on a previously unnamed head are actual observations, not fabricated commits.
    switch (event.kind) {
      case 'opened': if (card === undefined || card.stage === 'closed') put('build', event.head_sha ?? head, null, null); break;
      case 'work_started': if (!replaced) put('build', named, null, null); break;
      case 'commit_observed': if (!replaced && (!same || !card)) put('build', named, null, null); break;
      case 'check_started': if (!replaced) put(same && card?.stage === 'review' ? 'review' : 'test', named); break;
      case 'check_failed': if (!replaced) put(same ? card?.stage ?? 'test' : 'test', named, event.id, returned); break;
      case 'check_passed': if (!replaced) put(same ? card?.stage ?? 'test' : 'test', named, null, returned); break;
      case 'review_started': if (!replaced) put('review', named); break;
      case 'review_returned': if (!replaced) put('review', named, failed, event.id); break;
      case 'review_passed': if (!replaced) put('review', named, failed, null); break;
      case 'merged': case 'closed': put(event.kind, head, null, null); break;
    }
  }
  return [...cards.values()].map(({ head: _head, heads: _heads, checkFailed: _failed, reviewReturned: _returned, ...card }) => card).sort((a, b) => a.pull_request - b.pull_request);
}

export function dayCards(events: readonly DayEventV1[], at: string): DayCardV1[] {
  return dayCardsWithAgent(events, at).map(({ agentEvent: _agent, activityEvent: _activity, makerEvent: _maker, ...card }) => card);
}

/**
 * How much of the merged work the events prove. The merged pull requests come from a separate search, never from the
 * pull requests that this read already has. Without a full count there is no number.
 */
export type DayCoverageV1 =
  | { readonly status: 'unmeasurable'; readonly reason: 'day_not_finished' | 'truncated' | 'no_merges' }
  | {
    readonly status: 'measured';
    readonly merged: number;
    /** An observed commit and a completed check result no later than the merge. */
    readonly github_facts: number;
    /** A recorded start of a worker. A commit is not a start. */
    readonly work_start: number | null;
    /** All of them, or null if the local worker source could not be read. */
    readonly complete: number | null;
  };

export interface BoardDayV2 {
  readonly kind: typeof BOARD_DAY_KIND;
  readonly protocol: typeof BOARD_DAY_PROTOCOL;
  readonly repository: string;
  readonly from: string;
  readonly to: string;
  readonly observed_at: string;
  readonly pull_requests: readonly { readonly number: number; readonly title: string; readonly issues: readonly number[] }[];
  /** Events up to `to`. Those before `from` give the state at the start of the day. */
  readonly events: readonly BoardDayEventV2[];
  /** The cards at `to`. */
  readonly cards: readonly DayCardV1[];
  readonly coverage: DayCoverageV1;
  readonly missing: readonly { readonly source: 'commits' | 'checks' | 'reviews' | 'pull_requests' | 'owner_waits' | 'writers'; readonly pull_request: number | null; readonly reason: 'truncated' | 'not_read' | 'no_record' }[];
}

export function projectBoardDay(input: {
  readonly repository: string; readonly from: string; readonly to: string; readonly observed_at: string;
  readonly pulls: readonly DayPullRequestV1[]; readonly pulls_truncated: boolean; readonly launches: readonly DayLaunchV1[];
  /** A failed local receipt read does not invalidate independent GitHub facts. */
  readonly writers_unavailable?: boolean;
  /** The pull requests of the separate search, or null when it was cut. */
  readonly merged: readonly number[] | null;
  readonly day_finished: boolean;
}): BoardDayV2 {
  const from = time(input.from), to = time(input.to);
  const pulls = input.pulls.filter((pr) => {
    const end = pr.merged_at ?? pr.closed_at;
    return time(pr.created_at) <= to && (end === null || time(end) >= from);
  });
  const events = dayEvents(pulls, input.launches).filter(event => time(event.at) <= to);
  const has = (pr: number, ...kinds: DayEventKind[]): boolean => events.some(event => event.pull_request === pr && kinds.includes(event.kind));
  const coverage = (): DayCoverageV1 => {
    if (!input.day_finished) return { status: 'unmeasurable', reason: 'day_not_finished' };
    if (input.merged === null) return { status: 'unmeasurable', reason: 'truncated' };
    if (input.merged.length === 0) return { status: 'unmeasurable', reason: 'no_merges' };
    const facts = (pr: number): boolean => {
      const merge = events.find(event => event.pull_request === pr && event.kind === 'merged');
      if (!merge) return false;
      // Post-merge facts remain on the historical timeline, but cannot prove
      // the manufacturing/testing that preceded that merge.
      const before = (kind: DayEventKind): boolean => events.some(event =>
        event.pull_request === pr && event.kind === kind && time(event.at) <= time(merge.at));
      return before('commit_observed') && (before('check_failed') || before('check_passed'));
    };
    // A missing fact of a cut source can exist on GitHub, so its absence proves nothing.
    const cut = new Set(pulls.filter(pr => pr.truncated.length > 0).map(pr => pr.number));
    if (input.merged.some(pr => !facts(pr) && (input.pulls_truncated || cut.has(pr)))) return { status: 'unmeasurable', reason: 'truncated' };
    return {
      status: 'measured', merged: input.merged.length, github_facts: input.merged.filter(facts).length,
      work_start: input.writers_unavailable ? null : input.merged.filter(pr => has(pr, 'work_started')).length,
      complete: input.writers_unavailable ? null : input.merged.filter(pr => facts(pr) && has(pr, 'work_started')).length,
    };
  };
  return {
    kind: BOARD_DAY_KIND, protocol: BOARD_DAY_PROTOCOL, repository: input.repository, from: input.from, to: input.to, observed_at: input.observed_at,
    pull_requests: pulls.map(({ number, title, issues }) => ({ number, title, issues })).sort((a, b) => a.number - b.number),
    events, cards: dayCards(events, input.to),
    coverage: coverage(),
    missing: [
      { source: 'owner_waits', pull_request: null, reason: 'not_read' }, 
      ...(input.writers_unavailable ? [{ source: 'writers', pull_request: null, reason: 'not_read' } as const]
        : events.some(event => event.kind === 'work_started') ? [] : [{ source: 'writers', pull_request: null, reason: 'no_record' } as const]),
      ...(input.pulls_truncated ? [{ source: 'pull_requests', pull_request: null, reason: 'truncated' } as const] : []),
      ...pulls.flatMap(pr => pr.truncated.map(source => ({ source, pull_request: pr.number, reason: 'truncated' } as const))),
    ],
  };
}
