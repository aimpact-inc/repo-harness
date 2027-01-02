import type { BoardDayV1, DayEventV1 } from "@rh/core/board/day";
import { dayLine, eventsUntil, type LineCard } from "@rh/core/board/day-line";
import type { BoardRepositoryOption } from "./board-api";
import type { DayRead } from "./day-api";
import { agentOf } from "./factory-agents";
import type { Station } from "./campus-layout";

export function stationOf(card: LineCard): Station | null {
  if (card.stage === "merged") return "dock";
  if (card.stage === "test") return "test";
  const agent = agentOf(card.agent);
  return agent ? (agent.art ?? "other") : null;
}

/** The records of one project that a picture of a day needs. */
export type CampusDay = {
  readonly from: string;
  readonly events: readonly DayEventV1[];
  readonly pull_requests: BoardDayV1["pull_requests"];
};

/** One project in the picture. `day` is null while nothing was read. */
export type CampusScene = BoardRepositoryOption & {
  color: string;
  day: CampusDay | null;
  cards: readonly LineCard[];
  active: number;
  blocked: number;
  merged: number;
  recent: readonly DayEventV1[];
  paths: ReadonlySet<Station>;
};

export type CampusRepo = CampusScene & { read: DayRead };

/** Reuse the line projection between events, including while seeking backward. */
export function campusProjection() {
  const cache = new WeakMap<
    CampusDay,
    { count: number; cards: readonly LineCard[]; recent: DayEventV1[]; paths: Set<Station> }
  >();
  return (repo: BoardRepositoryOption, color: string, day: CampusDay | null, at: number): CampusScene => {
    if (day === null)
      return { ...repo, color, day, cards: [], active: 0, blocked: 0, merged: 0, recent: [], paths: new Set() };
    const count = eventsUntil(day, at);
    let frame = cache.get(day);
    if (frame?.count !== count) {
      const start = Date.parse(day.from);
      const cards = dayLine(day, count).filter((c) => c.stage !== "merged" || Date.parse(c.since) >= start);
      const recent = day.events.slice(0, count).filter((e) => Date.parse(e.at) >= start);
      const paths = new Set<Station>();
      for (const event of recent) {
        if (event.kind === "check_started") paths.add("test");
        if (event.kind === "merged") paths.add("dock");
        if (event.kind === "work_started" || event.kind === "review_started") {
          const agent = agentOf(event.detail);
          if (agent) paths.add(agent.art ?? "other");
        }
      }
      frame = { count, cards, recent, paths };
      cache.set(day, frame);
    }
    const { cards, recent, paths } = frame;
    const merged = cards.filter((c) => c.stage === "merged").length;
    return {
      ...repo,
      color,
      day,
      cards,
      recent,
      paths,
      merged,
      active: cards.length - merged,
      blocked: cards.filter((c) => c.blocked !== null && c.stage !== "merged").length,
    };
  };
}
