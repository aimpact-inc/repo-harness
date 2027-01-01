import { SEAT_RECOMMENDED_MODELS, WORKER_MODELS } from '../../../core/board/recommended-models';
import {
  ALLOWED_SEAT_FLEET_ROLES, REVIEW_TOOLS, CURRENT_ROLE_SEAT_IDS, ROUTING_KEYS, SEAT_SCAFFOLD_SUB_AGENTS, SEAT_TOOLS, WORKER_FLEET,
  allSeatIds, changedSeatFields, getSeatConfig, isCurrentRoleSeatId, isWorkerSeat, seatConfigField,
  type CurrentRoleSeatId, type SeatId, type SeatRangeV1, type SeatRuntime, type SeatRuntimeRangeV1, type SeatsConfigV1, type SeatsRangesV1, type SeatTool,
} from '../../../core/board/seats-settings';


/** The tool grants of each role seat (ADR-0006 §3). The orchestrator does not edit (#1472). */
const ROLE_TOOLS: Readonly<Record<CurrentRoleSeatId, readonly SeatTool[]>> = {
  gatekeeper: REVIEW_TOOLS,
  'gatekeeper-fallback': REVIEW_TOOLS,
  'gatekeeper-light': REVIEW_TOOLS,
  reviewer: REVIEW_TOOLS,
};
export const SEAT_RANGES = Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id =>
  [id, { models: SEAT_RECOMMENDED_MODELS[id], fleet: ALLOWED_SEAT_FLEET_ROLES[id], tools: ROLE_TOOLS[id] }])) as SeatsRangesV1['seats'];
/** One range for all worker seats: the tiers differ by model and effort, not by access. */
export const WORKER_RANGE: SeatRangeV1 = Object.freeze({ models: WORKER_MODELS, fleet: WORKER_FLEET, tools: SEAT_TOOLS });

export function seatRangeFor(id: SeatId): SeatRangeV1 {
  if (isCurrentRoleSeatId(id)) return SEAT_RANGES[id];
  if (isWorkerSeat(id)) return WORKER_RANGE;
  throw new Error("retired_seat");
}

export const RUNTIME_RANGES: Readonly<Record<SeatRuntime, Omit<SeatRuntimeRangeV1, 'id' | 'enabled'>>> = {
  claude: { effort: true, fleet: true },
  codex: { effort: true, fleet: true },
  pi: { effort: true, fleet: true },
  agy: { effort: true, fleet: false },
};

export function changedKeys(current: SeatsConfigV1, next: SeatsConfigV1): string[] {
  return [...new Set([...allSeatIds(current), ...allSeatIds(next)])].flatMap(id => {
    const before = getSeatConfig(current, id), after = getSeatConfig(next, id);
    if (before === null || after === null) return before === after ? [] : [seatConfigField(id)];
    return changedSeatFields(before, after).map(field => seatConfigField(id, field));
  }).concat(ROUTING_KEYS
    .filter(field => JSON.stringify(current.routing[field]) !== JSON.stringify(next.routing[field]))
    .map(field => `seats.routing.${field}`), SEAT_SCAFFOLD_SUB_AGENTS
    .filter(role => current.pi_sub_agent_models?.[role] !== next.pi_sub_agent_models?.[role])
    .map(role => `seats.pi_sub_agent_models.${role}`));
}
