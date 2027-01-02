import type { DayRole } from "@rh/core/board/day";
import type { LineCard } from "@rh/core/board/day-line";
import type { LiveAction, LiveArtName } from "../../theme/factory-live-art";
import { agentOf, brainLabel } from "./factory-agents";
import { FLIGHT_MS } from "./MergeRocket";

/** After this long without a new record, a start no longer proves that somebody still works. */
export const QUIET_MS = 2 * 60 * 60_000;

/**
 * Who stands on a card, and what they do at `at`. `age` is how long ago the card came to its place, in the time of the show. The worker goes with the card. A named reviewer takes the place only
 * in review, and goes again when the work is blocked. Without a record the part itself stands there, never an agent.
 */
export function castOf(card: LineCard, at: number, age: number): {
  readonly name: string | null;
  readonly role: DayRole | null;
  readonly reviews: boolean;
  readonly art: LiveArtName;
  readonly action: LiveAction;
} {
  const reviewer = card.stage === "review" ? agentOf(card.agent) : null;
  const worker = agentOf(card.maker);
  const blocked = card.blocked !== null;
  const reviews = (reviewer !== null || (card.stage === "review" && card.role !== null)) && (!blocked || worker === null);
  const who = reviews ? reviewer : worker;
  const role = reviews ? card.role : (worker !== null || card.maker_role !== null ? card.maker_role : null);
  const name = reviews ? brainLabel(card.agent, card.model) : brainLabel(card.maker, card.maker_model);
  const fresh = card.activity !== null && at - Date.parse(card.activity.since) < QUIET_MS;
  const action = (): LiveAction => {
    if (blocked) return "stuck";
    if (card.stage === "merged") return age < FLIGHT_MS ? "happy" : "idle";
    if (card.activity === null || !fresh) return "idle";
    return card.activity.name === "reviewing" && !reviews ? "idle" : card.activity.name;
  };
  // A reviewer is not the one who is stuck.
  return { name, role, reviews, art: (blocked && reviews ? null : who?.art) ?? "part", action: action() };
}
