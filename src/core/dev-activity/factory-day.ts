import { DAY_EVENT_KINDS, DAY_ROLES, launchRole, type BoardDayEventV2, type BoardDayV2, type DayEventKind, type DayEventV1 } from '../board/day';
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from './types';
import { decodeReaders } from '../evidence/decode-readers';

/**
 * The day of every registered project on one page: what this machine saw while it worked. It comes from records that the
 * operator already has, so a page can ask for it at any time without a read of GitHub.
 */
export const FACTORY_DAY_KIND = 'repo-harness.factory-day';
export const FACTORY_DAY_PROTOCOL = 2 as const;

/** Stored event metadata is deliberately unchanged (FactoryRecord protocol 1). */
interface FactoryRecordedEvent extends Omit<DayEventV1, 'role' | 'model'> {
  /** False when only the state is known: the change happened before this machine looked, at an unknown time. */
  readonly timed: boolean;
}

export interface FactoryDayEventV2 extends BoardDayEventV2 {
  readonly timed: boolean;
}

/** A confirmed start of a worker that names an issue but no pull request. It is a moment: no record proves how long the work went on. */
export interface FactoryDayWorkerV1 {
  readonly id: string;
  readonly agent: string | null;
  readonly issue: number;
  readonly at: string;
}

export interface FactoryDayRepositoryV1 {
  readonly repository_id: string;
  /**
   * True when an answer of GitHub proves that `events` holds each merge of the owner's own pull requests: in the whole shown
   * time, or up to `merges_read_at` while the day still runs. It says nothing about checks, reviews, starts or the work of
   * other authors.
   */
  readonly merges_complete: boolean;
  /** While the day still runs: the time of the answer of GitHub that the merges rest on. Null for a finished day and without an answer. */
  readonly merges_read_at: string | null;
  readonly pull_requests: BoardDayV2['pull_requests'];
  readonly events: readonly FactoryDayEventV2[];
  readonly workers: readonly FactoryDayWorkerV1[];
}

export interface FactoryDayV2 {
  readonly kind: typeof FACTORY_DAY_KIND;
  readonly protocol: typeof FACTORY_DAY_PROTOCOL;
  /** The local calendar day, `YYYY-MM-DD`. */
  readonly date: string;
  readonly from: string;
  /** The end of the day, or the time of this answer. */
  readonly to: string;
  /** The newest earlier day with a timed record. */
  readonly previous: string | null;
  readonly repositories: readonly FactoryDayRepositoryV1[];
}

/** What the last observation said about one pull request. */
export interface FactoryPullSeen {
  readonly title: string;
  readonly state: DevActivityPullRequest['state'];
  readonly head: string | null;
  readonly ci: DevActivityPullRequest['ci'];
  readonly review: DevActivityPullRequest['review'];
  readonly at: string;
}

export interface FactoryRecord {
  /** By registry id, then by pull request number. */
  readonly repositories: Readonly<Record<string, {
    readonly pulls: Readonly<Record<string, FactoryPullSeen>>;
    readonly events: readonly FactoryRecordedEvent[];
  }>>;
}

export const EMPTY_FACTORY_RECORD: FactoryRecord = { repositories: {} };

const time = (at: string): number => Date.parse(at);
const order = (a: DayEventV1, b: DayEventV1): number => time(a.at) - time(b.at) || a.pull_request - b.pull_request
  || DAY_EVENT_KINDS.indexOf(a.kind) - DAY_EVENT_KINDS.indexOf(b.kind);

const CHECK_KIND = { success: 'check_passed', failure: 'check_failed', pending: 'check_started', none: null } as const;
const REVIEW_KIND = { approved: 'review_passed', changes_requested: 'review_returned', review_required: null, none: null } as const;

/** The changes between the last observation of one pull request and this one. */
function pullEvents(pr: DevActivityPullRequest, created: string | null, before: FactoryPullSeen | undefined, observed: string): FactoryRecordedEvent[] {
  const event = (kind: DayEventKind, at: string, timed: boolean, ref: string): FactoryRecordedEvent => ({
    id: `${pr.number}:${kind}:${ref}`, at, kind, pull_request: pr.number, head_sha: pr.head_sha, source_ref: ref, commit_time: null, detail: null, timed,
  });
  const events: FactoryRecordedEvent[] = [];
  if (before === undefined && created !== null) events.push(event('opened', created, true, 'pull_request'));
  if (pr.state === 'open') {
    // GitHub names the time of a check. It counts when it is after all that the record already holds of this pull request.
    // A review and a commit have no time here: the observation proves the state, never when it changed.
    const floor = before?.at ?? created;
    const reopened = before?.state === 'closed';
    const checked = !reopened && pr.ci_at !== null && time(pr.ci_at) <= time(observed) && (floor === null || time(pr.ci_at) > time(floor)) ? pr.ci_at : null;
    const ref = `${pr.head_sha ?? 'unknown'}:${observed}`;
    // The new state proves reopening, but does not establish its exact time.
    if (reopened) events.push(event('opened', observed, false, `reopened:${observed}`));
    const moved = before !== undefined && pr.head_sha !== null && before.head !== pr.head_sha;
    // A check of the new commit proves that the commit was there by then.
    if (moved) events.push(event('commit_observed', checked ?? observed, false, ref));
    const check = pr.ci === null ? null : CHECK_KIND[pr.ci];
    // The time of GitHub names the check, so two observers of the same check keep one event.
    if (check !== null && (reopened || moved || before?.ci !== pr.ci || checked !== null)) events.push(event(check, checked ?? observed, checked !== null, `${pr.head_sha ?? 'unknown'}:${checked ?? observed}`));
    const review = REVIEW_KIND[pr.review];
    if (review !== null && (reopened || before?.review !== pr.review)) events.push(event(review, observed, false, ref));
  } else if (before?.state !== pr.state) {
    const end = pr.state === 'merged' ? pr.merged_at : pr.closed_at;
    if (end !== null) events.push(event(pr.state, end, true, pr.state === 'closed' ? `pull_request:${end}` : 'pull_request'));
  }
  return events;
}

/** Adds one observation of the pull requests to the record. The same observation again changes nothing. */
export function recordFactoryObservation(record: FactoryRecord, activity: DevActivitySnapshotV2, keepFrom: string): FactoryRecord {
  if (activity.status === 'unavailable') return record;
  // A project that this snapshot could not read keeps its record until it is too old to show.
  const repositories: Record<string, FactoryRecord['repositories'][string]> = Object.fromEntries(Object.entries(record.repositories)
    .filter(([id, own]) => activity.repositories.some(repo => repo.repository_id === id)
      || [...own.events, ...Object.values(own.pulls)].some(({ at }) => time(at) >= time(keepFrom))));
  for (const { repository_id: id, sources } of activity.repositories) {
    const before = record.repositories[id] ?? { pulls: {}, events: [] };
    // The time of the answer of GitHub. The snapshot itself is newer, because it repeats the last answer.
    const observed = sources.find(source => source.kind === 'github')?.observed_at ?? null;
    if (observed === null) { repositories[id] = before; continue; }
    const pulls: Record<string, FactoryPullSeen> = { ...before.pulls };
    const added: FactoryRecordedEvent[] = [];
    for (const item of activity.items) {
      const pr = item.pull_request;
      if (item.repository_id !== id || pr === null) continue;
      const seen = pulls[pr.number];
      // An older answer, or an answer that this record already holds.
      if (seen !== undefined && time(seen.at) >= time(observed)) continue;
      added.push(...pullEvents(pr, pr.state === 'open' ? item.column_since : null, seen, observed));
      pulls[pr.number] = { title: pr.title, state: pr.state, head: pr.head_sha ?? seen?.head ?? null, ci: pr.ci ?? seen?.ci ?? null, review: pr.review, at: observed };
    }
    const known = new Set(before.events.map(event => event.id));
    const events = [...before.events, ...added.filter(event => !known.has(event.id))]
      .filter(event => time(event.at) >= time(keepFrom) || pulls[event.pull_request]?.state === 'open').sort(order);
    const used = new Set(events.map(event => String(event.pull_request)));
    repositories[id] = { pulls: Object.fromEntries(Object.entries(pulls).filter(([number, pull]) => pull.state === 'open' || used.has(number))), events };
  }
  return { repositories };
}

/** Union independently retained observations without losing either operator's
 * events. The latest observed pull state wins; event IDs are immutable facts. */
export function mergeFactoryRecords(saved: FactoryRecord, memory: FactoryRecord): FactoryRecord {
  const repositories = { ...saved.repositories };
  for (const [id, own] of Object.entries(memory.repositories)) {
    const other = repositories[id];
    if (other === undefined) { repositories[id] = own; continue; }
    const pulls = { ...other.pulls };
    for (const [number, pull] of Object.entries(own.pulls)) {
      if (pulls[number] === undefined || time(pull.at) > time(pulls[number]!.at)) pulls[number] = pull;
    }
    const events = [...new Map([...other.events, ...own.events].map(event => [event.id, event] as const)).values()].sort(order);
    repositories[id] = { pulls, events };
  }
  return { repositories };
}

/** A start that the lifecycle index of this machine holds. */
export interface FactoryLaunch {
  readonly id: string;
  readonly kind: 'work_started' | 'review_started';
  readonly at: string;
  readonly seat: string;
  readonly agent: string | null;
  /** Explicit model from lifecycle evidence, not inferred from the seat. */
  readonly model: string | null;
  readonly issue: number | null;
  readonly pull_request: number | null;
  /** When the pull request of an issue start became known. */
  readonly linked_at?: string;
}

/** The workers whose start names only an issue. */
const issueWorkers = (launches: readonly FactoryLaunch[], from: number, to: number): FactoryDayWorkerV1[] =>
  launches.flatMap((start): FactoryDayWorkerV1[] => (start.kind !== 'work_started' || start.pull_request !== null || start.issue === null
    || time(start.at) < from || time(start.at) > to ? [] : [{ id: start.id, agent: start.agent, issue: start.issue, at: start.at }]))
    .sort((a, b) => time(a.at) - time(b.at));

export function projectFactoryDay(input: {
  readonly date: string; readonly from: string; readonly to: string; readonly previous: string | null;
  readonly record: FactoryRecord;
  /** The registered projects, in the order of the registry. */
  readonly repositories: readonly (Pick<FactoryDayRepositoryV1, 'repository_id' | 'merges_complete' | 'merges_read_at'> & { readonly launches: readonly FactoryLaunch[] })[];
}): FactoryDayV2 {
  const from = time(input.from), to = time(input.to);
  return {
    kind: FACTORY_DAY_KIND, protocol: FACTORY_DAY_PROTOCOL, date: input.date, from: input.from, to: input.to, previous: input.previous,
    repositories: input.repositories.map(({ repository_id, merges_complete, merges_read_at, launches: recorded }) => {
      const own = input.record.repositories[repository_id] ?? { pulls: {}, events: [] };
      // A link that came after the merge, or to an unknown pull request, proves the work on the issue only.
      const launches = recorded.map((launch) => {
        if (launch.linked_at === undefined) return launch;
        const late = own.events.some(event => event.pull_request === launch.pull_request && (event.kind === 'merged' || event.kind === 'closed') && time(event.at) >= time(launch.at) && time(event.at) < time(launch.linked_at!));
        return late || own.pulls[launch.pull_request!] === undefined ? { ...launch, pull_request: null } : launch;
      });
      // Only a previously terminal pull with no later observed activity belongs
      // entirely to an earlier day. A merge after a previous close is real
      // evidence even if there was no snapshot of the reopening.
      const ended = new Set<number>();
      for (const event of own.events) {
        if (time(event.at) > to) break;
        if ((event.kind === 'merged' || event.kind === 'closed') && time(event.at) < from) ended.add(event.pull_request);
        else ended.delete(event.pull_request);
      }
      const starts = launches.flatMap((launch): FactoryDayEventV2[] => launch.pull_request === null || own.pulls[launch.pull_request] === undefined ? [] : [{
        id: `${launch.pull_request}:${launch.kind}:${launch.id}`, at: launch.at, kind: launch.kind, pull_request: launch.pull_request,
        source_ref: launch.id, head_sha: null, commit_time: null, detail: launch.agent, timed: true,
        role: launchRole({ kind: launch.kind === 'work_started' ? 'worker' : 'review', seat: launch.seat }), model: launch.model,
      }]);
      const events: FactoryDayEventV2[] = [...own.events.map(event => ({ ...event, role: null, model: null })), ...starts].filter(event => time(event.at) <= to && !ended.has(event.pull_request)).sort(order);
      const numbers = [...new Set(events.map(event => event.pull_request))].sort((a, b) => a - b);
      return {
        repository_id, merges_complete, merges_read_at, events,
        pull_requests: numbers.map(number => ({ number, title: own.pulls[number]!.title, issues: [] })),
        workers: issueWorkers(launches, from, to),
      };
    }),
  };
}

const d = decodeReaders((what: string): never => { throw new Error(`factory day invalid: ${what}`); });
const text = (value: unknown): string => d.match(value, /^/u, 'text');
const instant = (value: unknown): string => d.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u, 'time');
const day = (value: unknown): string => d.match(value, /^\d{4}-\d{2}-\d{2}$/u, 'date');

const EVENT_FIELDS = ['id', 'at', 'kind', 'pull_request', 'source_ref', 'head_sha', 'commit_time', 'detail', 'timed'] as const;
function eventFields(v: Record<string, unknown>): FactoryRecordedEvent {
  return {
    id: text(v.id), at: instant(v.at), kind: d.oneOf(v.kind, DAY_EVENT_KINDS, 'event kind'), pull_request: d.count(v.pull_request, 'number'),
    source_ref: text(v.source_ref), head_sha: d.nullable(v.head_sha, text), commit_time: d.nullable(v.commit_time, instant),
    detail: d.nullable(v.detail, text), timed: d.bool(v.timed, 'timed'),
  };
}

function decodeRecordedEvent(value: unknown): FactoryRecordedEvent {
  return eventFields(d.obj(value, EVENT_FIELDS, 'record event'));
}

function decodeEvent(value: unknown): FactoryDayEventV2 {
  const v = d.obj(value, [...EVENT_FIELDS, 'role', 'model'], 'event');
  return { ...eventFields(v), role: d.nullable(v.role, x => d.oneOf(x, DAY_ROLES, 'role')), model: d.nullable(v.model, text) };
}

export function decodeFactoryDay(value: unknown): FactoryDayV2 {
  const v = d.obj(value, ['kind', 'protocol', 'date', 'from', 'to', 'previous', 'repositories'], 'document');
  if (v.kind !== FACTORY_DAY_KIND || v.protocol !== FACTORY_DAY_PROTOCOL) throw new Error('factory day invalid: protocol');
  return {
    kind: FACTORY_DAY_KIND, protocol: FACTORY_DAY_PROTOCOL, date: day(v.date), from: instant(v.from), to: instant(v.to), previous: d.nullable(v.previous, day),
    repositories: d.array(v.repositories, 'repositories').map((entry) => {
      const repo = d.obj(entry, ['repository_id', 'merges_complete', 'merges_read_at', 'pull_requests', 'events', 'workers'], 'repository');
      return {
        repository_id: text(repo.repository_id), merges_complete: d.bool(repo.merges_complete, 'merges complete'), merges_read_at: d.nullable(repo.merges_read_at, instant),
        pull_requests: d.array(repo.pull_requests, 'pull requests').map((raw) => {
          const pr = d.obj(raw, ['number', 'title', 'issues'], 'pull request');
          return { number: d.count(pr.number, 'number'), title: text(pr.title), issues: d.array(pr.issues, 'issues').map(issue => d.count(issue, 'issue')) };
        }),
        events: d.array(repo.events, 'events').map(decodeEvent),
        workers: d.array(repo.workers, 'workers').map((raw) => {
          const worker = d.obj(raw, ['id', 'agent', 'issue', 'at'], 'worker');
          return { id: text(worker.id), agent: d.nullable(worker.agent, text), issue: d.count(worker.issue, 'issue'), at: instant(worker.at) };
        }),
      };
    }),
  };
}

/** The record file. It is read back strictly: a file that another program changed is not evidence. */
export function decodeFactoryRecord(value: unknown): FactoryRecord {
  const root = d.obj(value, ['protocol', 'repositories'], 'record');
  if (root.protocol !== 1) throw new Error('factory day invalid: record protocol');
  const entries = (raw: unknown, what: string): [string, unknown][] => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`factory day invalid: ${what}`);
    return Object.entries(raw);
  };
  return {
    repositories: Object.fromEntries(entries(root.repositories, 'repositories').map(([id, raw]) => {
      const repo = d.obj(raw, ['pulls', 'events'], 'repository');
      return [id, {
        events: d.array(repo.events, 'events').map(decodeRecordedEvent),
        pulls: Object.fromEntries(entries(repo.pulls, 'pulls').map(([number, entry]) => {
          const pull = d.obj(entry, ['title', 'state', 'head', 'ci', 'review', 'at'], 'pull');
          return [d.match(number, /^[1-9]\d*$/u, 'number'), {
            title: text(pull.title), state: d.oneOf(pull.state, ['open', 'merged', 'closed'], 'state'), head: d.nullable(pull.head, text),
            ci: d.nullable(pull.ci, x => d.oneOf(x, ['success', 'failure', 'pending', 'none'], 'ci')),
            review: d.oneOf(pull.review, ['approved', 'changes_requested', 'review_required', 'none'], 'review'), at: instant(pull.at),
          }];
        })),
      }];
    })),
  };
}
