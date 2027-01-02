import { dayCardsWithAgent, type BoardDayV1, type DayCardV1, type DayEventV1, type DayRole } from './day';

export const LINE_STAGES = ['build', 'test', 'review', 'merged'] as const;
export type LineStage = (typeof LINE_STAGES)[number];

/** What a record says is under way; the next record of that kind ends it. */
export type LineActivity = 'working' | 'testing' | 'reviewing';
const ACTIVITY: Readonly<Record<'build' | 'test' | 'review', LineActivity>> = {
  build: 'working', test: 'testing', review: 'reviewing',
};

export interface LineCard extends DayCardV1 {
  readonly stage: LineStage;
  /** The title of now. */
  readonly title: string;
  readonly issues: readonly number[];
  /** The failed checks of a card that a check blocks. */
  readonly checks: string | null;
  /** The runtime or model that a record of this stage names; null when no record names one. */
  readonly agent: string | null;
  /** The responsible brain role that a record of this stage names; null when no record names one. */
  readonly role: DayRole | null;
  /** The model that a record of this stage names; null when no record names one. */
  readonly model: string | null;
  /** The runtime or model of the last recorded start of work on this pull request. It stays with the card from station to station. */
  readonly maker: string | null;
  /** The responsible brain role of the last recorded start of work on this pull request. */
  readonly maker_role: DayRole | null;
  /** The model of the last recorded start of work on this pull request. */
  readonly maker_model: string | null;
  readonly activity: { readonly name: LineActivity; readonly since: string } | null;
}

/** How many events happened at `at`. The cards change only when this number changes. */
export function eventsUntil(day: { readonly events: readonly DayEventV1[] }, at: number): number {
  let low = 0, high = day.events.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (Date.parse(day.events[middle]!.at) <= at) low = middle + 1; else high = middle;
  }
  return low;
}

/** The cards of the Line after the first `count` events: blocked cards first, then the newest change. A pull request that merged before the day or closed without a merge has no card. */
export function dayLine(day: { readonly events: readonly DayEventV1[]; readonly pull_requests: BoardDayV1['pull_requests'] }, count: number): readonly LineCard[] {
  const events = day.events.slice(0, count);
  const last = events.at(-1);
  if (last === undefined) return [];
  const pulls = new Map(day.pull_requests.map(pr => [pr.number, pr]));
  return dayCardsWithAgent(events, last.at).flatMap(({ agentEvent, activityEvent, makerEvent, ...card }): LineCard[] => {
    const pr = pulls.get(card.pull_request);
    if (pr === undefined || card.stage === 'closed') return [];
    const own = events.filter(event => event.pull_request === card.pull_request);
    const rule = card.stage === 'merged' ? null : ACTIVITY[card.stage];
    return [{
      ...card, stage: card.stage, title: pr.title, issues: pr.issues,
      checks: card.blocked === 'check_failed' ? own.find(event => event.id === card.blocked_by)?.detail ?? null : null,
      agent: agentEvent?.detail ?? null,
      role: agentEvent?.role ?? null,
      model: agentEvent?.model ?? null,
      maker: makerEvent?.detail ?? null,
      maker_role: makerEvent?.role ?? null,
      maker_model: makerEvent?.model ?? null,
      activity: rule !== null && activityEvent !== null ? { name: rule, since: activityEvent.at } : null,
    }];
  }).sort((a, b) => Number(b.blocked !== null) - Number(a.blocked !== null) || Date.parse(b.since) - Date.parse(a.since) || b.pull_request - a.pull_request);
}

/** One recorded change of station. `from` is null when the work first comes onto the line. */
export interface LineMove {
  readonly id: string;
  readonly at: string;
  readonly pull_request: number;
  readonly from: LineStage | null;
  readonly to: LineStage;
}

/** Every change of station of the day, by the same rule as the cards. */
export function lineMoves(day: BoardDayV1): readonly LineMove[] {
  return day.pull_requests.flatMap((pr): LineMove[] => {
    const own = day.events.filter(event => event.pull_request === pr.number);
    const moves: LineMove[] = [];
    let from: LineStage | null = null;
    own.forEach((event, index) => {
      const stage = dayCardsWithAgent(own.slice(0, index + 1), event.at)[0]?.stage;
      if (stage === undefined || stage === 'closed' || stage === from) return;
      moves.push({ id: event.id, at: event.at, pull_request: pr.number, from, to: stage });
      from = stage;
    });
    return moves;
  }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
