import { BOARD_DAY_KIND, BOARD_DAY_PROTOCOL, DAY_EVENT_KINDS, DAY_ROLES, type BoardDayV2 } from '../board/day';
import { decodeReaders } from '../evidence/decode-readers';

/** Every refusal code of `GET /api/v1/repositories/<id>/board/day?date=<day>`. */
export const BOARD_DAY_READ_FAILURES = [
  'day_date_invalid',
  'registry_unavailable',
  'repository_not_found',
  'day_read_failed',
  'day_invalid',
  'day_pending',
] as const;
export type BoardDayReadFailure = typeof BOARD_DAY_READ_FAILURES[number];

const d = decodeReaders((what: string): never => { throw new Error(`board day invalid: ${what}`); });
const text = (value: unknown): string => d.match(value, /^/u, 'text');
const instant = (value: unknown): string => d.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u, 'time');
const STAGES = ['build', 'test', 'review', 'merged', 'closed'] as const;

function coverage(value: unknown): BoardDayV2['coverage'] {
  if (value !== null && typeof value === 'object' && (value as { status?: unknown }).status === 'unmeasurable') {
    const v = d.obj(value, ['status', 'reason'], 'coverage');
    return { status: 'unmeasurable', reason: d.oneOf(v.reason, ['day_not_finished', 'truncated', 'no_merges'], 'coverage reason') };
  }
  const v = d.obj(value, ['status', 'merged', 'github_facts', 'work_start', 'complete'], 'coverage');
  const work_start = d.nullable(v.work_start, x => d.count(x, 'starts'));
  const complete = d.nullable(v.complete, x => d.count(x, 'complete'));
  if ((work_start === null) !== (complete === null)) throw new Error('board day invalid: inconsistent writer coverage');
  return {
    status: d.oneOf(v.status, ['measured'], 'coverage status'), merged: d.count(v.merged, 'merged'), github_facts: d.count(v.github_facts, 'facts'),
    work_start, complete,
  };
}

/** The one decoder of the day document that the operator serves. */
export function decodeBoardDay(value: unknown): BoardDayV2 {
  const v = d.obj(value, ['kind', 'protocol', 'repository', 'from', 'to', 'observed_at', 'pull_requests', 'events', 'cards', 'coverage', 'missing'], 'document');
  if (v.kind !== BOARD_DAY_KIND || v.protocol !== BOARD_DAY_PROTOCOL) throw new Error('board day invalid: protocol');
  return {
    kind: BOARD_DAY_KIND, protocol: BOARD_DAY_PROTOCOL, repository: text(v.repository), from: instant(v.from), to: instant(v.to), observed_at: instant(v.observed_at),
    pull_requests: d.array(v.pull_requests, 'pull requests').map((entry) => {
      const pr = d.obj(entry, ['number', 'title', 'issues'], 'pull request');
      return { number: d.count(pr.number, 'number'), title: text(pr.title), issues: d.array(pr.issues, 'issues').map(issue => d.count(issue, 'issue')) };
    }),
    events: d.array(v.events, 'events').map((entry) => {
      const event = d.obj(entry, ['id', 'at', 'kind', 'pull_request', 'source_ref', 'head_sha', 'commit_time', 'detail', 'role', 'model'], 'event');
      return {
        id: text(event.id), at: instant(event.at), kind: d.oneOf(event.kind, DAY_EVENT_KINDS, 'event kind'), pull_request: d.count(event.pull_request, 'number'),
        source_ref: text(event.source_ref), head_sha: d.nullable(event.head_sha, text), commit_time: d.nullable(event.commit_time, instant), detail: d.nullable(event.detail, text),
        role: d.nullable(event.role, x => d.oneOf(x, DAY_ROLES, 'role')),
        model: d.nullable(event.model, text),
      };
    }),
    cards: d.array(v.cards, 'cards').map((entry) => {
      const card = d.obj(entry, ['pull_request', 'stage', 'since', 'blocked', 'blocked_by'], 'card');
      return {
        pull_request: d.count(card.pull_request, 'number'), stage: d.oneOf(card.stage, STAGES, 'stage'), since: instant(card.since),
        blocked: d.nullable(card.blocked, x => d.oneOf(x, ['check_failed', 'review_returned'], 'blocked')),
        blocked_by: d.nullable(card.blocked_by, text),
      };
    }),
    coverage: coverage(v.coverage),
    missing: d.array(v.missing, 'missing').map((entry) => {
      const gap = d.obj(entry, ['source', 'pull_request', 'reason'], 'missing');
      return {
        source: d.oneOf(gap.source, ['commits', 'checks', 'reviews', 'pull_requests', 'owner_waits', 'writers'], 'source'),
        pull_request: d.nullable(gap.pull_request, x => d.count(x, 'number')), reason: d.oneOf(gap.reason, ['truncated', 'not_read', 'no_record'], 'reason'),
      };
    }),
  };
}

/** The operator view, distinct from the CLI day document. A stale value is a last successful same-scope read. */
export interface BoardDayView {
  readonly state: 'ready' | 'stale';
  readonly day: BoardDayV2;
}

export function decodeBoardDayView(value: unknown): BoardDayView {
  const v = d.obj(value, ['state', 'day'], 'view');
  return { state: d.oneOf(v.state, ['ready', 'stale'], 'view state'), day: decodeBoardDay(v.day) };
}
