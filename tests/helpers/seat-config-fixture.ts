import { DEFAULT_SEATS_CONFIG, newWorkerSeat, type RouteEntryV1, type SeatConfigV1, type SeatsConfigV1, type WorkerSeatId } from '../../src/core/board/seats-settings';
import { workerSeatId } from '../../src/core/board/worker-seat-id';

export type WorkerRoute = Pick<SeatConfigV1, 'runtime' | 'model' | 'effort'>;

/** A `seats.workers` map of these routes, each under the id that the product derives. */
export const workerSeats = (...routes: readonly WorkerRoute[]): Record<string, SeatConfigV1> =>
  Object.fromEntries(routes.map(route => [workerSeatId(route), newWorkerSeat(route)]));

/** A route list in this order: the first seat has priority 1. */
export const routeList = (...ids: readonly WorkerSeatId[]): readonly RouteEntryV1[] => ids.map((seat, index) => ({ seat, priority: index + 1 }));

/** A fixed seats section for tests of the routing rules. The product ships no worker seat. */
export const FIXED_SEATS: SeatsConfigV1 = Object.freeze({
  ...DEFAULT_SEATS_CONFIG,
  workers: workerSeats(
    { runtime: 'claude', model: 'opus', effort: 'high' },
    { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
    { runtime: 'agy', model: 'gemini-4-neon-high', effort: null },
    { runtime: 'agy', model: 'gemini-4-neon-xhigh', effort: null },
    { runtime: 'agy', model: 'gemini-helium-xhigh', effort: null },
  ),
  routing: {
    ...DEFAULT_SEATS_CONFIG.routing,
    deep: routeList('worker-opus-high', 'worker-neon-xhigh'),
    normal: routeList('worker-astra-medium', 'worker-neon-high', 'worker-opus-high'),
    fast: routeList('worker-helium-xhigh', 'worker-astra-medium'),
    frontend: routeList('worker-opus-high', 'worker-neon-high'),
  },
});
