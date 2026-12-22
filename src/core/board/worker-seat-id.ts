import { MODEL_CATALOG, type LogicalModelRoute, type TransportPreset } from './model-catalog';
import { splitAgyModel } from './seat-model-ids';
import type { SeatConfigV1, SeatRuntime, WorkerSeatId } from './seats-settings';

const PATHS: readonly TransportPreset[] = ['native', 'google-ai-ultra', 'magpie'];
const VERSION = /^v?\d+(?:\.\d+)*$/u;

const words = (value: string): string => value.toLowerCase().split(/[^a-z0-9.]+/u)
  .filter(word => word !== '' && !VERSION.test(word)).join('-').replaceAll('.', '-');

const baseModel = (runtime: SeatRuntime, model: string): string => runtime === 'agy' ? splitAgyModel(model).model : model;

/** A stable short code (FNV-1a) for user text that must not show in a seat id. */
function code(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

/**
 * The model line, after the runtime when the line can also run on an earlier path. A model outside the catalog is user
 * text, and the seat id goes into GitHub comments, labels and errors, so the id has a code in place of its name.
 */
function modelLine(runtime: SeatRuntime, model: string): string {
  const base = baseModel(runtime, model);
  for (const entry of Object.values(MODEL_CATALOG)) {
    const routes = PATHS.map(path => entry[path]).filter((route): route is LogicalModelRoute => route !== null);
    const index = routes.findIndex(route => route.runtime === runtime && baseModel(runtime, route.model) === base);
    if (index >= 0) return index === 0 ? words(entry.id) : `${runtime}-${words(entry.id)}`;
  }
  return `${runtime}-custom-${code(base)}`;
}

/**
 * The id of a worker seat: `worker-<model line>-<effort>`, without a version number. It is derived from the seat, so a name
 * cannot disagree with its model. `default` stands for a model or an effort that the runtime selects.
 */
export function workerSeatId(seat: Pick<SeatConfigV1, 'runtime' | 'model' | 'effort'>): WorkerSeatId {
  const effort = seat.effort ?? (seat.runtime === 'agy' && seat.model !== null ? splitAgyModel(seat.model).effort : null);
  const line = seat.model === null ? `${seat.runtime}-default` : modelLine(seat.runtime, seat.model);
  return `worker-${line}-${effort?.replaceAll('.', '-') ?? 'default'}`;
}
