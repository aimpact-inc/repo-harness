import { dayCardsWithAgent, type BoardDayV1, type DayCardV1 } from './day';

export const LINE_STAGES = ['build', 'test', 'review', 'merged'] as const;
export type LineStage = (typeof LINE_STAGES)[number];

export interface LineCard extends DayCardV1 {
  readonly stage: LineStage;
  /** The title of now. */
  readonly title: string;
  readonly issues: readonly number[];
  /** The failed checks of a card that a check blocks. */
  readonly checks: string | null;
  /** The runtime or model that a record of this stage names; null when no record names one. */
  readonly agent: string | null;
}

/** How many events happened at `at`. The cards change only when this number changes. */
export function eventsUntil(day: Pick<BoardDayV1, 'events'>, at: number): number {
  let low = 0, high = day.events.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (Date.parse(day.events[middle]!.at) <= at) low = middle + 1; else high = middle;
  }
  return low;
}

/** The cards of the Line after the first `count` events: blocked cards first, then the newest change. A pull request that merged before the day or closed without a merge has no card. */
export function dayLine(day: Pick<BoardDayV1, 'events' | 'pull_requests'>, count: number): readonly LineCard[] {
  const events = day.events.slice(0, count);
  const last = events.at(-1);
  if (last === undefined) return [];
  const pulls = new Map(day.pull_requests.map(pr => [pr.number, pr]));
  return dayCardsWithAgent(events, last.at).flatMap(({ agentEvent, ...card }): LineCard[] => {
    const pr = pulls.get(card.pull_request);
    if (pr === undefined || card.stage === 'closed') return [];
    const own = events.filter(event => event.pull_request === card.pull_request);

    return [{ ...card, stage: card.stage, title: pr.title, issues: pr.issues, checks: card.blocked === 'check_failed' ? own.find(event => event.id === card.blocked_by)?.detail ?? null : null, agent: agentEvent?.detail ?? null }];
  }).sort((a, b) => Number(b.blocked !== null) - Number(a.blocked !== null) || Date.parse(b.since) - Date.parse(a.since) || b.pull_request - a.pull_request);
}
