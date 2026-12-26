// The worker lists as `rh seats tiers` prints and reads them: routes with a priority and no seat id, because the id follows from the route.
import { isRecord } from '../../evidence/is-record';
import { isWorkerModel } from '../recommended-models';
import { EFFORT_LEVELS } from '../seat-model-ids';
import {
  ROUTING_CLASSES, SEAT_RUNTIMES, getSeatConfig, isWorkerHarness, newWorkerSeat, routesOfSeat, seatModelShapeValid, workerSeatIds,
  type RouteEntryV1, type RoutingClass, type SeatConfigV1, type SeatsConfigV1, type WorkerHarness, type WorkerSeatId,
} from '../seats-settings';
import { workerSeatId } from '../worker-seat-id';

export type SeatTierRoute = Pick<SeatConfigV1, 'runtime' | 'model' | 'effort' | 'harness'>;
export interface SeatTierEntry extends SeatTierRoute { readonly priority: number }
/** `unrouted` seats start only by name. A worker seat that the file does not state is removed. */
export type SeatTiersV1 = Readonly<Record<RoutingClass, readonly SeatTierEntry[]>> & { readonly unrouted: readonly SeatTierRoute[] };

export class SeatTiersInvalidError extends Error {}

const refuse = (message: string): never => { throw new SeatTiersInvalidError(message); };

/** The messages name the position and never the value, which is user text. */
function decodeRoute(value: unknown, at: string, ranked: boolean): { route: SeatTierRoute; priority: unknown } {
  if (!isRecord(value)) return refuse(`${at} is not an object.`);
  const keys = ['runtime', 'model', 'effort', 'harness', ...(ranked ? ['priority'] : [])];
  const unknown = Object.keys(value).some(key => !keys.includes(key));
  if (unknown) return refuse(`${at} takes only the keys ${keys.join(', ')}.`);
  const { runtime, model, effort = null, harness, priority } = value;
  const known = SEAT_RUNTIMES.find(id => id === runtime) ?? refuse(`${at}.runtime must be one of ${SEAT_RUNTIMES.join(', ')}.`);
  if (model !== null && !seatModelShapeValid(known, model)) return refuse(`${at}.model must be a model id of the runtime, or null for the default of the runtime.`);
  if (effort !== null && !EFFORT_LEVELS.includes(effort as string)) return refuse(`${at}.effort must be null or one of ${EFFORT_LEVELS.join(', ')}.`);
  if (harness !== undefined && !isWorkerHarness(harness)) return refuse(`${at}.harness must be lean or guided.`);
  return { route: { runtime: known, model, effort: effort as string | null, ...(harness === undefined ? {} : { harness }) }, priority };
}

export function decodeSeatTiers(value: unknown): SeatTiersV1 {
  if (!isRecord(value)) return refuse('The tiers file is not a JSON object.');
  const keys = [...ROUTING_CLASSES, 'unrouted'];
  if (Object.keys(value).some(key => !keys.includes(key)) || ROUTING_CLASSES.some(task => !Object.hasOwn(value, task))) {
    return refuse(`The tiers file states the lists ${ROUTING_CLASSES.join(', ')}, and can state unrouted. A list can be empty.`);
  }
  const list = (key: string): readonly unknown[] => Array.isArray(value[key]) ? value[key] : refuse(`${key} is not a list.`);
  const lists = Object.fromEntries(ROUTING_CLASSES.map(task => [task, list(task).map((entry, index): SeatTierEntry => {
    const at = `${task}[${index}]`;
    const { route, priority } = decodeRoute(entry, at, true);
    if (!Number.isInteger(priority) || (priority as number) < 1) return refuse(`${at}.priority must be a whole number of 1 or more.`);
    return { ...route, priority: priority as number };
  })])) as unknown as Record<RoutingClass, SeatTierEntry[]>;
  const unrouted = value.unrouted === undefined ? [] : list('unrouted').map((entry, index) =>
    decodeRoute(entry, `unrouted[${index}]`, false).route);
  return { ...lists, unrouted };
}

/** Replace all worker seats and the four lists. A seat that stays keeps its tools, sub-agents and advisor model. */
export function withSeatTiers(seats: SeatsConfigV1, tiers: SeatTiersV1): SeatsConfigV1 {
  const workers: Record<string, SeatConfigV1> = {};
  // Only explicit choices in the file can conflict. An omitted key leaves the seat's choice alone.
  const choices = new Map<WorkerSeatId, WorkerHarness>();
  const place = (route: SeatTierRoute, at: string): WorkerSeatId => {
    const id = workerSeatId(route);
    const seat = workers[id] ?? getSeatConfig(seats, id);
    const same = (other: SeatTierRoute): boolean => other.runtime === route.runtime && other.model === route.model && other.effort === route.effort;
    if (workers[id] !== undefined && !same(workers[id])) refuse(`${at} gives the seat id ${id}, and another entry gives the same id for a different route.`);
    if (seat !== null && same(seat)) workers[id] = seat;
    else if (isWorkerModel(route)) workers[id] = newWorkerSeat(route);
    else refuse(`${at}.model is not in the model catalog for ${route.runtime}. Take a model that rh seats pool --json lists with known: true.`);
    if (route.harness !== undefined) {
      if (choices.has(id) && choices.get(id) !== route.harness) refuse(`${at}.harness conflicts with another entry for ${id}.`);
      choices.set(id, route.harness);
      workers[id] = { ...workers[id]!, harness: route.harness };
    }
    return id;
  };
  const lists = Object.fromEntries(ROUTING_CLASSES.map(task => {
    const entries = tiers[task].map((entry, index): RouteEntryV1 => ({ seat: place(entry, `${task}[${index}]`), priority: entry.priority }));
    const repeated = entries.findIndex((entry, index) => entries.findIndex(other => other.seat === entry.seat) !== index);
    if (repeated >= 0) refuse(`${task}[${repeated}] states ${entries[repeated]!.seat} a second time.`);
    return [task, entries];
  })) as unknown as Record<RoutingClass, RouteEntryV1[]>;
  tiers.unrouted.forEach((route, index) => {
    const at = `unrouted[${index}]`;
    const id = place(route, at);
    if (ROUTING_CLASSES.some(task => lists[task].some(entry => entry.seat === id))) refuse(`${at} states ${id}, which a list already has.`);
  });
  return { ...seats, workers, routing: { ...seats.routing, ...lists } };
}

export function seatTiers(seats: SeatsConfigV1): SeatTiersV1 {
  const route = (id: string): SeatTierRoute => {
    const { runtime, model, effort, harness } = seats.workers[id]!;
    return { runtime, model, effort, ...(harness === undefined ? {} : { harness }) };
  };
  const lists = Object.fromEntries(ROUTING_CLASSES.map(task => [task, seats.routing[task].map(({ seat, priority }) => ({ ...route(seat), priority }))])) as unknown as Record<RoutingClass, SeatTierEntry[]>;
  return { ...lists, unrouted: workerSeatIds(seats).filter(id => routesOfSeat(seats.routing, id).length === 0).map(route) };
}
