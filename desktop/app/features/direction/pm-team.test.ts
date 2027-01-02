import { expect, test } from "nsh/test";
import { CURRENT_ROLE_SEAT_IDS, DEFAULT_SEATS_CONFIG, ROUTING_CLASSES, SEAT_TOOLS, currentSeatsConfig, newWorkerSeat, withSeatConfig, type SeatRuntime, type SeatsSettingsV1 } from "@rh/core/board/seats-settings";
import { workerSeatId } from "@rh/core/board/worker-seat-id";
import { enabledRoutes, routeOf, seatBlocked, suggestedPicks, teamWith, workerFits, type TeamRoute } from "./pm-team";

const fresh = currentSeatsConfig(DEFAULT_SEATS_CONFIG);
const ranges = (...on: SeatRuntime[]): SeatsSettingsV1["ranges"] => {
  const range = { models: [{ runtime: "claude" as const, model: "opus" }], tools: SEAT_TOOLS };
  return {
    runtimes: (["claude", "codex", "pi", "agy"] as const).map((id) => ({ id, enabled: on.includes(id), effort: true })), efforts: [], agy_models: null,
    seats: Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map((id) => [id, { models: [], tools: SEAT_TOOLS }])) as unknown as SeatsSettingsV1["ranges"]["seats"], worker: range,
  };
};
const opus: TeamRoute = { runtime: "claude", model: "opus" };
const sonnet: TeamRoute = { runtime: "claude", model: "sonnet" };
const astra: TeamRoute = { runtime: "codex", model: "gpt-6.3-astra" };

test("only models of a runtime that is on can take a seat", () => {
  const found = [{ harness: "claude", model: "opus", preferred: false }, { harness: "codex", model: "gpt-6.3-astra", preferred: false }, { harness: "grok", model: "grok-5", preferred: false }];
  expect(enabledRoutes(found, ranges("claude"))).toEqual([opus]);
});
test("a fresh team gets one writer for each tier, and a reviewer moves only when its runtime is off", () => {
  const on = ranges("claude", "codex");
  const team = teamWith(fresh, on, suggestedPicks(fresh, on, [sonnet, opus, astra]));
  for (const tier of ROUTING_CLASSES) expect(routeOf(team, tier)).toEqual(opus);
  expect(team.gatekeeper).toEqual(fresh.gatekeeper);
  const claudeOnly = ranges("claude");
  expect(seatBlocked(fresh, claudeOnly, "gatekeeper")).toBe(true);
  const moved = teamWith(fresh, claudeOnly, suggestedPicks(fresh, claudeOnly, [opus]));
  expect(routeOf(moved, "gatekeeper")).toEqual(opus);
  expect(CURRENT_ROLE_SEAT_IDS.some((id) => seatBlocked(moved, claudeOnly, id))).toBe(false);
});
test("a saved team gets no suggestion, and a pick goes first without losing the others", () => {
  const on = ranges("claude", "codex");
  const saved = teamWith(fresh, on, { deep: astra, normal: opus, fast: opus, frontend: opus });
  expect(suggestedPicks(saved, on, [opus, astra])).toEqual({});
  const changed = teamWith(saved, on, { deep: opus });
  expect(changed.routing.deep).toEqual([
    { seat: workerSeatId({ ...opus, effort: null }), priority: 1 }, { seat: workerSeatId({ ...astra, effort: null }), priority: 2 },
  ]);
  expect(changed.routing.normal).toEqual(saved.routing.normal);
});
test("a worker id that already holds another model keeps it", () => {
  const on = ranges("codex");
  const id = workerSeatId({ ...astra, effort: null });
  const saved = withSeatConfig(fresh, id, newWorkerSeat({ runtime: "codex", model: "gpt-5.0-astra", effort: null }));
  expect(workerFits(saved, astra)).toBe(false);
  expect(suggestedPicks(saved, on, [astra]).normal).toBe(undefined);
  expect(teamWith(saved, on, { normal: astra })).toEqual(saved);
});
