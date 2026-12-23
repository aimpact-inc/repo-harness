// The one-shot migration of a stored `seats` section and its `seat_overrides`. This file is the only one that knows a
// retired shape. A read runs the same function to tell a section that `rh update` can migrate from an invalid one.
import { isRecord } from '../../evidence/is-record';
import { modelFamily } from '../../review/model-family';
import { PI_GOOGLE_AI_ULTRA_MODELS, PI_GOOGLE_AI_ULTRA_PREFIX, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../google-ai-ultra-models';
import { EFFORT_LEVELS, ASTRA_MODEL, PI_ASTRA_MODEL, RETIRED_SEAT_MODELS } from '../seat-model-ids';
import { workerSeatId } from '../worker-seat-id';
import type { RouteEntryV1, SeatConfigV1, SeatsConfigV1 } from '../seats-settings';

export const SEATS_CONFIG_UPDATE_ACTION = 'rh update';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';
/** Retired by the owner on 2026-12-11: the provider puts the Google account at risk of a ban. */
const RETIRED_ANTIGRAVITY_ACP_PROVIDER = 'antigravity-acp';
const RETIRED_GEMINI_PI_PROVIDERS = [RETIRED_AGY_PI_PROVIDER, RETIRED_ANTIGRAVITY_ACP_PROVIDER] as const;

export class SeatsConfigMigrationRequiredError extends Error {
  readonly code = 'seats_config_migration_required';
  readonly next_action = SEATS_CONFIG_UPDATE_ACTION;
  readonly field: string | null;
  constructor(field?: string, reason?: string) {
    super(field === undefined
      ? `The stored seats section needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`
      : `The stored route at ${field} needs a one-shot migration${reason === undefined ? '' : `: ${reason}`}. Run ${SEATS_CONFIG_UPDATE_ACTION}.`);
    this.field = field ?? null;
  }
}

/** The stored values stop the migration, and the user must change one of them. `rh update` writes nothing. */
export class SeatsConfigMigrationBlockedError extends Error {
  readonly code = 'seats_config_migration_blocked';
}

/** A Pi model of a retired Gemini provider: `magpie/agy-cli/<model>` or `antigravity-acp/<model>`. */
export function isRetiredGeminiPiModel(model: unknown): boolean {
  return typeof model === 'string' && RETIRED_GEMINI_PI_PROVIDERS.some(provider => model.startsWith(`${provider}/`));
}

/** A retired Gemini Pi provider or one of its models, as `seats.routing.unavailable_pi_providers` can hold it. */
export function isRetiredGeminiPiProvider(value: unknown): boolean {
  return RETIRED_GEMINI_PI_PROVIDERS.some(provider => value === provider) || isRetiredGeminiPiModel(value);
}

function retiredGeminiPiReason(model: string): string | undefined {
  return model === RETIRED_ANTIGRAVITY_ACP_PROVIDER || model.startsWith(`${RETIRED_ANTIGRAVITY_ACP_PROVIDER}/`)
    ? `${model} uses the retired ${RETIRED_ANTIGRAVITY_ACP_PROVIDER} Pi provider; Pi reaches Gemini only through ${PI_GOOGLE_AI_ULTRA_PROVIDER}`
    : undefined;
}

/** `replacement` is the model in place of a retired one, when the seat cannot take the one in `RETIRED_SEAT_MODELS`. */
export type ReplaceRoute = (model: string, field: string, replacement?: string | null) => string;
/** Takes one sentence for the user about a change that is not a model id. */
export type NoteChange = (change: string) => void;

export const migrateRoute: ReplaceRoute = (model, field, replacement) => {
  const current = RETIRED_SEAT_MODELS.get(model);
  if (current !== undefined) return replacement ?? current;
  if (RETIRED_GEMINI_PI_PROVIDERS.some(provider => model === provider)) return PI_GOOGLE_AI_ULTRA_PROVIDER;
  if (model === 'gemini-app/gemini-neon' || model === 'magpie/google/gemini-4-neon') return PI_GOOGLE_AI_ULTRA_MODELS.neon;
  const provider = RETIRED_GEMINI_PI_PROVIDERS.find(retired => model.startsWith(`${retired}/`));
  if (provider === undefined) return model;
  const target = `${PI_GOOGLE_AI_ULTRA_PREFIX}${model.slice(provider.length + 1)}`;
  if (!Object.values(PI_GOOGLE_AI_ULTRA_MODELS).some(id => id === target)) {
    throw new Error(`No ${PI_GOOGLE_AI_ULTRA_PROVIDER} model maps to ${field} (${model}). Select a supported model in that field, then retry ${SEATS_CONFIG_UPDATE_ACTION}.`);
  }
  return target;
};

export const requireCurrentRoute: ReplaceRoute = (model, field) => {
  if (RETIRED_SEAT_MODELS.has(model)) throw new SeatsConfigMigrationRequiredError(field, `the model ${model} is retired`);
  if (isRetiredGeminiPiProvider(model)) throw new SeatsConfigMigrationRequiredError(field, retiredGeminiPiReason(model));
  return model;
};

export const RETIRED_SEAT_FLEET_ROLES = Object.freeze(['deep-worker', 'fast-worker', 'gatekeeper', 'root-cause-prover'] as const);

export const isWorkerKey = (id: string): boolean => id === 'worker' || id.startsWith('worker-');
const isReviewKey = (id: string): boolean => id === 'reviewer' || id.startsWith('gatekeeper');

/** A sub-agent that a stored seat can still name and that its seat can no longer call. */
export function isRetiredFleetRole(id: string, role: unknown): boolean {
  return RETIRED_SEAT_FLEET_ROLES.some(retired => retired === role)
    || (role === 'harness-evaluator' && isWorkerKey(id))
    || (role === 'deep-reasoner' && !isReviewKey(id));
}

const TOKEN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const RETIRED_WORKER_IDS = ['worker', 'worker-deep', 'worker-opus', 'worker-neon', 'worker-neon-deep', 'worker-light'] as const;
/** The five route classes before the tiers, with the lists that a section without `routing` used. */
const RETIRED_ROUTES = Object.freeze({
  important_deep: ['worker-opus', 'worker-deep', 'worker-neon-deep'],
  simple_deep: ['worker-neon-deep', 'worker-opus', 'worker-deep'],
  important_fast: ['worker', 'worker-neon'],
  simple_fast: ['worker-light', 'worker'],
  frontend: ['worker-neon', 'worker-opus'],
} as const satisfies Record<string, readonly typeof RETIRED_WORKER_IDS[number][]>);
type RetiredRoute = keyof typeof RETIRED_ROUTES;
const TIER_SOURCES = { deep: ['important_deep', 'simple_deep'], normal: ['important_fast'], fast: ['simple_fast'], frontend: ['frontend'] } as const satisfies Record<string, readonly RetiredRoute[]>;
const RETIRED_SEAT_RENAMES = { planner: 'council', 'worker-important': 'worker-opus', 'worker-important-fast': 'worker-neon' } as const;
const RETIRED_ROUTING_KEYS = ['codex_hyper_at_or_above_remaining', 'agy_saving_below_remaining'] as const;
/** The keys that a stored section can hold and a current one cannot. */
export const RETIRED_SECTION_KEYS: readonly string[] = [...RETIRED_WORKER_IDS, ...Object.keys(RETIRED_SEAT_RENAMES), 'custom', 'gatekeeper-deep', 'advisor'];

const refuse = (field: string): never => { throw new Error(`seats_config_invalid: ${field}`); };

/** Map each entry of the seats in this record. The result is the record itself when no entry changes. */
function mapSeats(record: Record<string, unknown>, map: (seat: Record<string, unknown>, id: string) => Record<string, unknown>): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  for (const [id, seat] of Object.entries(record)) {
    if (!isRecord(seat) || !('runtime' in seat)) continue;
    const mapped = map(seat, id);
    if (mapped !== seat) (next ??= { ...record })[id] = mapped;
  }
  return next ?? record;
}

/** Map the role seats, the retired worker keys, and the seats under `custom` or `workers`. */
function mapSectionSeats(section: Record<string, unknown>, map: (seat: Record<string, unknown>, id: string, field: string) => Record<string, unknown>): Record<string, unknown> {
  let next = mapSeats(section, (seat, id) => map(seat, id, `seats.${id}`));
  for (const group of ['custom', 'workers']) {
    const seats = next[group];
    if (!isRecord(seats)) continue;
    const mapped = mapSeats(seats, (seat, id) => map(seat, id, `seats.${group}.${id}`));
    if (mapped !== seats) next = { ...next, [group]: mapped };
  }
  return next;
}

function replaceSeatRoute(seat: Record<string, unknown>, field: string, replace: ReplaceRoute): Record<string, unknown> {
  if ((seat.runtime !== 'pi' && seat.runtime !== 'codex') || typeof seat.model !== 'string' || seat.model === RETIRED_AGY_PI_PROVIDER) return seat;
  // A retired Gemini provider is a Pi route. The same text on a Codex seat is a custom model id.
  if (seat.runtime === 'codex' && !RETIRED_SEAT_MODELS.has(seat.model)) return seat;
  const model = replace(seat.model, `${field}.model`);
  return model === seat.model ? seat : { ...seat, model };
}

/** The orchestrator seat cannot run Astra, so a retired model there gets the default route. */
function replaceOrchestratorRoute(seat: Record<string, unknown>, field: string, replace: ReplaceRoute, note: NoteChange, { runtime, model, effort }: SeatConfigV1): Record<string, unknown> {
  if (typeof seat.model !== 'string' || !RETIRED_SEAT_MODELS.has(seat.model)) return replaceSeatRoute(seat, field, replace);
  const next = { ...seat, runtime, model: replace(seat.model, `${field}.model`, model), effort };
  if (seat.runtime !== runtime) note(`${field}.runtime: ${seat.runtime} is now ${runtime}.`);
  if (seat.effort !== effort) note(`${field}.effort: ${seat.effort ?? 'the model default'} is now ${effort ?? 'the model default'}.`);
  return next;
}

function replaceRoutes(section: Record<string, unknown>, replace: ReplaceRoute, note: NoteChange, defaults: SeatsConfigV1): Record<string, unknown> {
  let next = mapSectionSeats(section, (seat, id, field) => id === 'orchestrator' ? replaceOrchestratorRoute(seat, field, replace, note, defaults.orchestrator) : replaceSeatRoute(seat, field, replace));
  if (isRecord(next.pi_sub_agent_models)) {
    const entries = Object.entries(next.pi_sub_agent_models);
    const mapped = entries.map(([role, model]) => [role, typeof model !== 'string' || model === RETIRED_AGY_PI_PROVIDER ? model
      : replace(model, `seats.pi_sub_agent_models.${role}`)] as const);
    if (mapped.some(([, model], index) => model !== entries[index]![1])) next = { ...next, pi_sub_agent_models: Object.fromEntries(mapped) };
  }
  const explorer = isRecord(next.routing) ? next.routing.low_quota_explorer : undefined;
  if (isRecord(explorer) && typeof explorer.model === 'string' && RETIRED_SEAT_MODELS.has(explorer.model)) {
    // The explorer is a Claude sub-agent, so it gets its default model.
    const model = replace(explorer.model, 'seats.routing.low_quota_explorer.model', defaults.routing.low_quota_explorer.model);
    next = { ...next, routing: { ...next.routing as Record<string, unknown>, low_quota_explorer: { ...explorer, model } } };
  }
  const routing = next.routing;
  if (isRecord(routing) && Array.isArray(routing.unavailable_pi_providers) && routing.unavailable_pi_providers.some(isRetiredGeminiPiProvider)) {
    const field = 'seats.routing.unavailable_pi_providers';
    const providers = routing.unavailable_pi_providers.map(provider => typeof provider === 'string' ? provider : refuse(field));
    const updated = providers.map(provider => isRetiredGeminiPiProvider(provider) ? replace(provider, field) : provider);
    next = { ...next, routing: { ...routing, unavailable_pi_providers: [...new Set(updated)].sort() } };
  }
  return next;
}

/** The council model of a stored `planner` seat, which could run a model that the council does not have. */
function councilSeat(planner: unknown): unknown {
  if (planner === null) return null;
  if (!isRecord(planner)) return refuse('seats.planner');
  const models: Readonly<Record<string, readonly string[]>> = { claude: ['fable'], pi: [PI_GOOGLE_AI_ULTRA_MODELS.carbon, PI_ASTRA_MODEL], agy: ['gemini-4-carbon-high'], codex: [ASTRA_MODEL] };
  const allowed = models[String(planner.runtime)] ?? refuse('seats.planner.runtime');
  if (planner.model !== null && typeof planner.model !== 'string') return refuse('seats.planner.model');
  return planner.model !== null && allowed.includes(planner.model) ? planner : { ...planner, model: allowed[0]! };
}

function renameRetiredSeats(section: Record<string, unknown>): Record<string, unknown> {
  if (!['advisor', 'gatekeeper-deep', ...Object.keys(RETIRED_SEAT_RENAMES)].some(id => Object.hasOwn(section, id))) return section;
  const { advisor: _advisor, 'gatekeeper-deep': _gatekeeperDeep, ...next } = section;
  for (const [id, current] of Object.entries(RETIRED_SEAT_RENAMES)) {
    if (!Object.hasOwn(next, id)) continue;
    if (Object.hasOwn(next, current)) refuse(`seats.${id}`);
    next[current] = id === 'planner' ? councilSeat(next[id]) : next[id];
    delete next[id];
  }
  return next;
}

/** `mode` and `hyper` held one model for each runtime. The weekly quota decides the mode now. */
function checkRetiredHyper(routing: Record<string, unknown>): void {
  const hyper = routing.hyper;
  const targets = ['claude', 'advisor', 'codex'];
  if ((routing.mode !== 'standard' && routing.mode !== 'hyper') || !isRecord(hyper) || Object.keys(hyper).sort().join() !== [...targets].sort().join()) return refuse('seats.routing.hyper');
  for (const target of targets) {
    const value = hyper[target];
    if (!isRecord(value) || Object.keys(value).sort().join() !== 'effort,model'
      || value.model !== null && !(typeof value.model === 'string' && TOKEN.test(value.model))
      || value.effort !== null && !EFFORT_LEVELS.includes(value.effort as string)) refuse(`seats.routing.hyper.${target}`);
  }
}

function migrateRoutingLimits(section: Record<string, unknown>, defaults: SeatsConfigV1): Record<string, unknown> {
  const { deep: _deep, normal: _normal, fast: _fast, frontend: _frontend, low_quota_explorer, claude_saving_below_remaining, ...introduced } = defaults.routing;
  const stored = section.routing;
  if (stored === undefined) return { ...section, routing: { ...introduced, low_quota_explorer, claude_saving_below_remaining } };
  if (!isRecord(stored)) return refuse('seats.routing');
  let routing = stored;
  if ('mode' in routing || 'hyper' in routing) {
    checkRetiredHyper(routing);
    const { mode: _mode, hyper: _hyper, ...kept } = routing;
    routing = { claude_saving_below_remaining, ...kept };
  }
  for (const key of RETIRED_ROUTING_KEYS) {
    if (!(key in routing)) continue;
    const { [key]: value, ...kept } = routing;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) refuse(`seats.routing.${key}`);
    routing = kept;
  }
  if (Object.keys(introduced).some(key => !(key in routing))) routing = { ...introduced, ...routing };
  return routing === stored ? section : { ...section, routing };
}

export interface WorkerSeatRename {
  readonly from: string;
  readonly to: string;
}

/** An active owner route of a retired worker id becomes the route of the seat itself, because the new id states its route. */
function withWorkerOverride(seat: Record<string, unknown>, override: unknown): Record<string, unknown> {
  if (!isRecord(override) || override.active === false) return seat;
  const agy = override.runtime === 'agy';
  return { ...seat, runtime: override.runtime, model: override.model, effort: override.effort, advisor_model: override.runtime === 'claude' ? seat.advisor_model ?? null : null,
    tools: agy && Array.isArray(seat.tools) ? seat.tools.filter(tool => ['edit', 'gh', 'net', 'read', 'shell'].includes(tool)) : seat.tools, fleet: agy ? [] : seat.fleet };
}

const seatContent = (seat: Record<string, unknown>): string =>
  JSON.stringify(Object.entries({ advisor_model: null, ...seat }).sort(([a], [b]) => a < b ? -1 : 1));

function migrateWorkers(section: Record<string, unknown>, overrides: Record<string, unknown>): { section: Record<string, unknown>; renames: readonly WorkerSeatRename[] } {
  const routing = section.routing as Record<string, unknown>;
  const retired = [...RETIRED_WORKER_IDS, 'custom'].some(key => Object.hasOwn(section, key))
    || Object.keys(RETIRED_ROUTES).some(key => key !== 'frontend' && Object.hasOwn(routing, key));
  if (!retired) return { section, renames: [] };
  if (Object.hasOwn(section, 'workers')) refuse('seats.workers');
  if (section.custom !== undefined && !isRecord(section.custom)) refuse('seats.custom');
  const stored: Record<string, unknown> = { ...Object.fromEntries(RETIRED_WORKER_IDS.map(id => [id, section[id] ?? null])), ...section.custom as Record<string, unknown> | undefined };
  const ids = new Map<string, string>();
  const workers: Record<string, Record<string, unknown>> = {};
  for (const [id, value] of Object.entries(stored)) {
    if (value === null) continue;
    if (!isRecord(value) || !['claude', 'codex', 'pi', 'agy'].includes(value.runtime as string) || ![value.model, value.effort].every(item => item === null || typeof item === 'string')) return refuse(`seats.${id}`);
    const seat = withWorkerOverride(value, overrides[id]);
    const next = workerSeatId(seat as unknown as SeatConfigV1);
    const same = workers[next];
    if (same !== undefined && seatContent(same) !== seatContent(seat)) {
      const other = [...ids].find(([, to]) => to === next)![0];
      throw new SeatsConfigMigrationBlockedError(`The stored worker seats ${other} and ${id} both become ${next}, but their settings differ. Make the two seats equal, or remove one of them, then run ${SEATS_CONFIG_UPDATE_ACTION} again.`);
    }
    workers[next] = seat;
    ids.set(id, next);
  }
  const routes = Object.fromEntries(Object.entries(RETIRED_ROUTES).map(([task, fallback]) => {
    const list = Object.keys(RETIRED_ROUTES).some(key => Object.hasOwn(routing, key)) ? routing[task] : fallback.filter(id => ids.has(id));
    if (!Array.isArray(list)) return refuse(`seats.routing.${task}`);
    return [task, list.map(id => ids.get(String(Object.hasOwn(stored, id) || !Object.hasOwn(RETIRED_SEAT_RENAMES, id) ? id : RETIRED_SEAT_RENAMES[id as 'planner'])) ?? refuse(`seats.routing.${task}`))];
  })) as Record<RetiredRoute, string[]>;
  // The retired ranking used a GLM seat only after every other seat of its list. The priority keeps that order.
  const isLast = (id: string): boolean => typeof workers[id]!.model === 'string' && modelFamily(workers[id]!.model as string) === 'zhipu';
  const tiers = Object.fromEntries(Object.entries(TIER_SOURCES).map(([tier, sources]) =>
    [tier, [...new Set(sources.flatMap(source => routes[source]))].sort((a, b) => Number(isLast(a)) - Number(isLast(b)))
      .map((seat, index) => ({ seat, priority: index + 1 }) as RouteEntryV1)]));
  const limits = Object.fromEntries(Object.entries(routing).filter(([key]) => !Object.hasOwn(RETIRED_ROUTES, key)));
  const kept = Object.fromEntries(Object.entries(section).filter(([key]) => key !== 'custom' && !(RETIRED_WORKER_IDS as readonly string[]).includes(key)));
  return { section: { ...kept, workers: Object.fromEntries(Object.entries(workers).sort(([a], [b]) => a < b ? -1 : 1)), routing: { ...tiers, ...limits } },
    renames: [...ids].filter(([from, to]) => from !== to).map(([from, to]) => ({ from, to })) };
}

/** The id of a worker states its model, so a replaced model changes the id. The first worker with the new id keeps its settings, and a note names each other one that had different settings. A list that names both keeps one entry with the better priority. */
function renameReplacedWorkers(section: Record<string, unknown>, stored: Record<string, unknown>, note: NoteChange): { section: Record<string, unknown>; renames: readonly WorkerSeatRename[] } {
  if (section.workers === stored.workers || !isRecord(section.workers) || !isRecord(stored.workers)) return { section, renames: [] };
  const workers = { ...section.workers };
  const ids = new Map<string, string>();
  for (const [id, seat] of Object.entries(section.workers)) {
    if (!isRecord(seat) || seat.model === (stored.workers[id] as Record<string, unknown>).model) continue;
    const next = workerSeatId(seat as unknown as SeatConfigV1);
    if (next === id) continue;
    ids.set(id, next);
    delete workers[id];
    const same = workers[next];
    if (same === undefined) workers[next] = seat;
    else if (seatContent(same as Record<string, unknown>) !== seatContent(seat)) note(`Worker seat ${id} had other settings than ${next}. ${next} keeps its own tools and sub-agents.`);
  }
  if (ids.size === 0) return { section, renames: [] };
  const routing = isRecord(section.routing) ? Object.fromEntries(Object.entries(section.routing).map(([key, list]) => {
    if (!Object.hasOwn(TIER_SOURCES, key) || !Array.isArray(list)) return [key, list];
    const routes = list.map(entry => isRecord(entry) && ids.has(entry.seat as string) ? { ...entry, seat: ids.get(entry.seat as string) } : entry);
    const replaced = new Set(ids.values());
    return [key, routes.filter((entry, index) => !isRecord(entry) || !replaced.has(entry.seat as string)
      || !routes.some((other, at) => isRecord(other) && other.seat === entry.seat
        && ((other.priority as number) < (entry.priority as number) || (other.priority === entry.priority && at < index))))];
  })) : section.routing;
  return { section: { ...section, workers: Object.fromEntries(Object.entries(workers).sort(([a], [b]) => a < b ? -1 : 1)), ...(routing === undefined ? {} : { routing }) },
    renames: [...ids].map(([from, to]) => ({ from, to })) };
}

/**
 * Migrate a stored section to the current shape. The result holds the input itself when the section is current, and the
 * caller must decode it before use. A role seat that the section does not name gets its default.
 */
export function migrateStoredSeats(stored: Record<string, unknown>, overrides: Record<string, unknown>, defaults: SeatsConfigV1, replace: ReplaceRoute, note: NoteChange = () => {}): { section: Record<string, unknown>; renames: readonly WorkerSeatRename[] } {
  const { section: renamed, renames } = renameReplacedWorkers(replaceRoutes(stored, replace, note, defaults), stored, note);
  const routed = renameRetiredSeats(renamed);
  const cleaned = mapSectionSeats(routed, (seat, id) => Array.isArray(seat.fleet) && seat.fleet.some(role => isRetiredFleetRole(id, role))
    ? { ...seat, fleet: seat.fleet.filter(role => !isRetiredFleetRole(id, role)) } : seat);
  const { workers: _workers, routing: _routing, orchestrator: _orchestrator, ...roles } = defaults;
  const complete = Object.keys(roles).every(id => Object.hasOwn(cleaned, id)) ? cleaned : { ...roles, ...cleaned };
  const workerOverrides = Object.fromEntries(Object.entries(overrides).filter(([id]) => isWorkerKey(id))
    .map(([id, override]) => [id, isRecord(override) ? replaceSeatRoute(override, `seat_overrides.${id}`, replace) : override]));
  const migrated = migrateWorkers(migrateRoutingLimits(complete, defaults), workerOverrides);
  return { section: migrated.section, renames: [...renames, ...migrated.renames] };
}

/** A route change needs no note. `rh update` drops a stored one from each `seat_overrides` entry; a read refuses it. */
export function hasRetiredOverrideNote(override: unknown): override is Record<string, unknown> {
  return isRecord(override) && Object.hasOwn(override, 'instruction');
}

/** Only a role seat has an owner route. The result is the input itself when no entry changes. */
export function migrateStoredOverrides(overrides: Record<string, unknown>, replace: ReplaceRoute): Record<string, unknown> {
  const kept = Object.entries(overrides).filter(([id]) => id !== 'advisor' && !isWorkerKey(id));
  const next = kept.map(([id, override]) => {
    if (!isRecord(override)) return [id, override] as const;
    const { instruction, ...route } = override;
    return [id, replaceSeatRoute(instruction === undefined ? override : route, `seat_overrides.${id}`, replace)] as const;
  });
  return kept.length === Object.keys(overrides).length && next.every(([id, override]) => override === overrides[id]) ? overrides : Object.fromEntries(next);
}
