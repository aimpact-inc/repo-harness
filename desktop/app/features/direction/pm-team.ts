import {
  CURRENT_ROLE_SEAT_IDS, ROUTING_CLASSES, SEAT_RUNTIMES, getSeatConfig, seatRequiresEnabledHost,
  type CurrentRoleSeatId, type CurrentSeatsConfigV1, type RoutingClass, type SeatConfigV1, type SeatModelEntryV1,
  type SeatRuntime, type SeatsSettingsV1,
} from "@rh/core/board/seats-settings";
import { workerSeatId } from "@rh/core/board/worker-seat-id";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import type { PmAgentBrainInventory } from "@rh/core/operator/pm-default-brain";
import { addWorker, byPriority, setSeatModel, setSeatRuntime } from "../board/seats-api";

/** A place in the team: a tier of work, or a reviewer seat. */
export type TeamSlot = RoutingClass | CurrentRoleSeatId;
export interface TeamRoute { readonly runtime: SeatRuntime; readonly model: string }
export type TeamPicks = Readonly<Partial<Record<TeamSlot, TeamRoute>>>;
type Ranges = SeatsSettingsV1["ranges"];

export const isTier = (slot: TeamSlot): slot is RoutingClass => (ROUTING_CLASSES as readonly string[]).includes(slot);
export const sameRoute = (a: TeamRoute | null, b: TeamRoute | null): boolean => a?.runtime === b?.runtime && a?.model === b?.model;
const hostEnabled = (ranges: Ranges, runtime: string) => ranges.runtimes.some((row) => row.enabled && row.id === runtime);

export const enabledRoutes = (choices: readonly PmBrainChoice[], ranges: Ranges): readonly TeamRoute[] =>
  choices.flatMap((choice) => {
    const runtime = SEAT_RUNTIMES.find((id) => id === choice.harness);
    return runtime !== undefined && hostEnabled(ranges, runtime) ? [{ runtime, model: choice.model }] : [];
  });

/** The seat can be saved only after it moves to a runtime that is on. */
export function seatBlocked(seats: CurrentSeatsConfigV1, ranges: Ranges, id: CurrentRoleSeatId): boolean {
  const seat = getSeatConfig(seats, id);
  return seat !== null && seatRequiresEnabledHost(id, seat) && !hostEnabled(ranges, seat.runtime);
}

/** The id of a worker seat groups model versions, so a new version never replaces the saved model of that id. */
export function workerFits(saved: CurrentSeatsConfigV1, route: TeamRoute): boolean {
  const seat = getSeatConfig(saved, workerSeatId({ ...route, effort: null }));
  return seat === null || seat.runtime === route.runtime && seat.model === route.model;
}

const known = (entries: readonly SeatModelEntryV1[], routes: readonly TeamRoute[]): TeamRoute | undefined =>
  entries.map((entry) => routes.find((route) => route.runtime === entry.runtime && route.model === entry.model)).find((route) => route !== undefined);

/** Saved preferences stay. Only a tier without a worker, or a reviewer on a runtime that is off, gets a suggestion. */
export function suggestedPicks(saved: CurrentSeatsConfigV1, ranges: Ranges, routes: readonly TeamRoute[]): TeamPicks {
  const workers = routes.filter((route) => workerFits(saved, route));
  const worker = known(ranges.worker.models, workers) ?? workers[0];
  const picks: Partial<Record<TeamSlot, TeamRoute>> = {};
  for (const tier of ROUTING_CLASSES) if (worker && saved.routing[tier].length === 0) picks[tier] = worker;
  for (const id of CURRENT_ROLE_SEAT_IDS) {
    if (!seatBlocked(saved, ranges, id)) continue;
    // Another family than the writer reads with other eyes.
    const reviewer = known(ranges.seats[id].models, routes) ?? routes.find((route) => route.runtime !== worker?.runtime) ?? routes[0];
    if (reviewer) picks[id] = reviewer;
  }
  return picks;
}

/** The chosen worker goes first in its tier, and the saved ones keep their order after it. */
function putFirst(draft: CurrentSeatsConfigV1, tier: RoutingClass, route: TeamRoute): CurrentSeatsConfigV1 {
  const config = { ...route, effort: null };
  const seat = workerSeatId(config);
  const others = byPriority(draft.routing[tier]).filter((entry) => entry.seat !== seat);
  const step = others.some((entry) => entry.priority <= 1) ? 1 : 0;
  const routing = { ...draft.routing, [tier]: others.map((entry) => ({ ...entry, priority: entry.priority + step })) };
  return addWorker({ ...draft, routing }, tier, config, 1);
}

/** The saved team with the picks in it. Nothing is written here. */
export function teamWith(saved: CurrentSeatsConfigV1, ranges: Ranges, picks: TeamPicks): CurrentSeatsConfigV1 {
  let draft = saved;
  for (const tier of ROUTING_CLASSES) {
    const route = picks[tier];
    if (route && workerFits(saved, route) && !sameRoute(routeOf(saved, tier), route)) draft = putFirst(draft, tier, route);
  }
  for (const id of CURRENT_ROLE_SEAT_IDS) {
    const route = picks[id];
    if (route && getSeatConfig(saved, id) !== null && !sameRoute(routeOf(saved, id), route))
      draft = setSeatModel(setSeatRuntime(draft, id, route.runtime, ranges), id, route.model, ranges.agy_models);
  }
  return draft;
}

/** Who holds the place now: the first worker of a tier, or the reviewer. */
export function seatOf(seats: CurrentSeatsConfigV1, slot: TeamSlot): SeatConfigV1 | null {
  if (!isTier(slot)) return getSeatConfig(seats, slot);
  const first = byPriority(seats.routing[slot])[0];
  return first === undefined ? null : getSeatConfig(seats, first.seat);
}
export function routeOf(seats: CurrentSeatsConfigV1, slot: TeamSlot): TeamRoute | null {
  const seat = seatOf(seats, slot);
  return seat === null || seat.model === null ? null : { runtime: seat.runtime, model: seat.model };
}

/** What each installed agent can run in a seat. */
export const seatChoices = (found: PmAgentBrainInventory | null): readonly PmBrainChoice[] =>
  (found?.runtimes ?? []).flatMap((row) => row.seat_runtime === null ? [] : row.seat_models.map((model) => ({ harness: row.seat_runtime!, model, preferred: false })));
