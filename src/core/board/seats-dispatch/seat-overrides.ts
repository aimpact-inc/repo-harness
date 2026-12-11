// Owner-authorized seat route overrides (#3641): stored in `~/.repo-harness/config.json#seat_overrides`
// beside `seats`. Base catalog routes stay in `seats`; active overrides overlay runtime, model and effort
// in the single seat resolver without widening tool or fleet authority.
import { isRecord } from '../../evidence/is-record';
import { CLI_NAME } from '../../skill-surface/cli-name';
import { mapLegacyAgySeatModels, requireCurrentAgyRoute, SeatsConfigMigrationRequiredError } from './seats-settings-migration';
import {
  AGY_ADVISOR_ALLOWED_SEAT_TOOLS,
  AGY_WORKER_SEAT_TOOLS,
  AgySeatSettingsError,
  DEFAULT_SEATS_CONFIG,
  SEAT_IDS,
  SEAT_RUNTIMES,
  SeatsDecodeError,
  agyEffortValid,
  agySeatTools,
  decodeSeatsConfig,
  isAgyToolsValid,
  isBuiltinSeatId,
  isCouncilSeat,
  isCustomWorkerSeatId,
  isRetiredSeatModel,
  isReviewSeat,
  isSeatId as isValidSeatId,
  isWorkerSeat,
  seatModelShapeValid,
  seatsConfigInvalidMessage,
  type BuiltinSeatId,
  type CustomWorkerSeatId,
  type OptionalSeatId,
  type SeatConfigV1,
  type SeatId,
  type SeatRuntime,
  type SeatTool,
  type SeatsConfigV1,
} from '../seats-settings';

export const SEAT_OVERRIDES_PROTOCOL = 1 as const;
export const SEAT_OVERRIDES_KIND = 'operator_seat_overrides' as const;
export const SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH = 280;
const EFFORT_LEVEL_NAMES = 'low, medium, high, xhigh, max';

const TOKEN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const REVISION = /^(?:absent|sha256:[0-9a-f]{64})$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

export interface SeatRouteOverrideV1 {
  readonly runtime: SeatRuntime;
  readonly model: string | null;
  readonly effort: string | null;
  readonly authorized_at: string;
  readonly instruction: string;
  readonly active?: false;
}

export type SeatOverridesV1 = Readonly<Partial<Record<SeatId, SeatRouteOverrideV1>>>;

export interface SeatOverridesResponseV1 {
  readonly protocol: typeof SEAT_OVERRIDES_PROTOCOL;
  readonly kind: typeof SEAT_OVERRIDES_KIND;
  readonly config_revision: string;
  readonly overrides: SeatOverridesV1;
}

export interface SeatOverrideSetRequestV1 {
  readonly expected_revision: string;
  readonly seat: SeatId;
  readonly runtime: SeatRuntime;
  readonly model: string | null;
  readonly effort: string | null;
  readonly instruction: string;
  readonly owner_approved: true;
}

export interface SeatOverrideRevokeRequestV1 {
  readonly expected_revision: string;
  readonly seat: SeatId;
  readonly owner_approved: true;
}

export interface SeatOverrideResultV1 {
  readonly config_revision: string;
  readonly seat: SeatId;
  readonly active: boolean;
  readonly authorized_at: string | null;
  readonly changed_keys: readonly string[];
}

export interface SeatLaunchOverrideV1 {
  readonly seat: SeatId;
  readonly runtime: SeatRuntime;
  readonly model: string;
  readonly effort: string | null;
  readonly authorized_at: string;
}

export type SeatOverrideValidationCode =
  | 'owner_approval_required'
  | 'seat_override_instruction_invalid'
  | 'seat_model_invalid'
  | 'seat_model_retired'
  | 'seat_effort_invalid'
  | 'seat_tool_not_allowed'
  | 'seat_fleet_not_allowed';

/** Structured validation failure for override write requests. Never includes submitted free-text values. */
export class SeatOverrideValidationError extends Error {
  constructor(
    readonly code: SeatOverrideValidationCode,
    readonly field: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'SeatOverrideValidationError';
  }
}

/** Closed decoder refusal for stored or wire `seat_overrides` documents. */
export class SeatOverridesDecodeError extends Error {
  constructor(readonly code: string, readonly field: string | null = null) {
    super(field === null ? code : `${code}: ${field}`);
    this.name = 'SeatOverridesDecodeError';
  }
}

export function seatOverridesInvalidMessage(error: unknown): string {
  const field = error instanceof SeatOverridesDecodeError || error instanceof AgySeatSettingsError ? error.field : null;
  return `The seat_overrides section of the repo-harness configuration is not valid${field === null ? '' : ` at ${field}`}.`;
}

export function effectiveSeatsInvalidMessage(error: unknown): string {
  if (error instanceof SeatOverrideValidationError) return error.message;
  if (error instanceof SeatOverridesDecodeError || (error instanceof AgySeatSettingsError && error.section === 'seat_overrides')) {
    return seatOverridesInvalidMessage(error);
  }
  return seatsConfigInvalidMessage(error);
}

export type SeatsConfigSection = 'seats' | 'seat_overrides';

export interface EffectiveSeatsDecodeFailure {
  readonly section: SeatsConfigSection;
  readonly code: string;
  readonly field: string | null;
  readonly seat: SeatId | null;
  readonly message: string;
  readonly repair_command: string;
}

function seatIdFromConfigField(field: string | null): SeatId | null {
  if (field === null) return null;
  const parts = field.split('.');
  if (parts[0] === 'seats') {
    if (parts[1] === 'custom' && parts[2] !== undefined && isCustomWorkerSeatId(parts[2])) return parts[2];
    if (parts[1] !== undefined && isBuiltinSeatId(parts[1])) return parts[1];
    return null;
  }
  if (parts[0] === 'seat_overrides' && parts[1] !== undefined && isValidSeatId(parts[1])) return parts[1];
  return null;
}

function canEditSeats(config: Readonly<Record<string, unknown>> | undefined): boolean {
  if (config === undefined) return false;
  try {
    decodeEffectiveSeats(config, true);
    return true;
  } catch {
    return false;
  }
}

function canRevokeOverride(config: Readonly<Record<string, unknown>> | undefined, seat: SeatId | null): boolean {
  if (config === undefined || seat === null) return false;
  try {
    return decodeEffectiveSeats(config, true).pool_overrides[seat] !== undefined;
  } catch {
    return false;
  }
}

function seatRepairCommand(
  section: SeatsConfigSection,
  field: string | null,
  seat: SeatId | null,
  config?: Readonly<Record<string, unknown>>,
): string {
  if (section === 'seat_overrides') {
    if (seat === null) {
      return `Fix ${field ?? 'the seat_overrides section'} in ~/.repo-harness/config.json`;
    }
    if (canRevokeOverride(config, seat)) {
      return `Revoke the ${seat} override in Settings or remove seat_overrides.${seat} from ~/.repo-harness/config.json`;
    }
    return `remove seat_overrides.${seat} from ~/.repo-harness/config.json`;
  }
  if (seat !== null && canEditSeats(config)) {
    return `${CLI_NAME} seats set ${seat} --runtime <runtime> --model <model>`;
  }
  return `Fix ${field ?? 'the seats section'} in ~/.repo-harness/config.json`;
}

/**
 * Describe a refusal thrown by `decodeEffectiveSeats` without creating a second parser.
 * Returns `null` when `error` is not a seats or seat_overrides decode error.
 */
export function describeEffectiveSeatsFailure(
  error: unknown,
  config?: Readonly<Record<string, unknown>>,
): EffectiveSeatsDecodeFailure | null {
  if (error instanceof SeatsConfigMigrationRequiredError) {
    const section: SeatsConfigSection = error.field?.startsWith('seat_overrides.') ? 'seat_overrides' : 'seats';
    return {
      section,
      code: error.code,
      field: error.field,
      seat: seatIdFromConfigField(error.field),
      message: error.message,
      repair_command: error.next_action,
    };
  }
  if (error instanceof SeatsDecodeError) {
    const section: SeatsConfigSection = error instanceof AgySeatSettingsError ? error.section : 'seats';
    const seat = seatIdFromConfigField(error.field);
    return {
      section,
      code: error.code,
      field: error.field,
      seat,
      message: section === 'seat_overrides' ? seatOverridesInvalidMessage(error) : seatsConfigInvalidMessage(error),
      repair_command: seatRepairCommand(section, error.field, seat, config),
    };
  }
  if (error instanceof SeatOverridesDecodeError) {
    const seat = seatIdFromConfigField(error.field);
    return {
      section: 'seat_overrides',
      code: error.code,
      field: error.field,
      seat,
      message: seatOverridesInvalidMessage(error),
      repair_command: seatRepairCommand('seat_overrides', error.field, seat, config),
    };
  }
  if (error instanceof SeatOverrideValidationError) {
    const seat = seatIdFromConfigField(error.field);
    return {
      section: 'seat_overrides',
      code: error.code,
      field: error.field,
      seat,
      message: error.message,
      repair_command: seatRepairCommand('seat_overrides', error.field, seat, config),
    };
  }
  return null;
}

function invalid(code: string, field: string | null = null): never {
  throw new SeatOverridesDecodeError(code, field);
}

function exactObject(value: unknown, keys: readonly string[], code: string, field: string | null = null): Record<string, unknown> {
  if (!isRecord(value)) invalid(code, field);
  for (const key of Object.keys(value)) if (!keys.includes(key)) invalid(code, field);
  for (const key of keys) if (!Object.hasOwn(value, key)) invalid(code, field);
  return value;
}

function isSeatId(value: unknown): value is SeatId {
  return typeof value === 'string' && isValidSeatId(value);
}

function isSeatRuntime(value: unknown): value is SeatRuntime {
  return typeof value === 'string' && (SEAT_RUNTIMES as readonly string[]).includes(value);
}

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  const iso = parsed.toISOString();
  return iso === value || iso.replace(/\.000Z$/u, 'Z') === value || iso.replace(/0+Z$/u, 'Z') === value;
}

export function normalizeOverrideInstruction(value: unknown): string | null {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH) return null;
  return trimmed;
}

const OVERRIDE_KEYS = ['runtime', 'model', 'effort', 'authorized_at', 'instruction'] as const;

/**
 * The owner approval (`authorized_at` plus the instruction) lifts the #3970 native-route rule for one seat route:
 * a Pi model is checked by shape only. The default catalog, pools, fallback and unapproved writes keep the rule.
 */
export function overrideModelShapeValid(runtime: SeatRuntime, model: unknown): model is string {
  return seatModelShapeValid(runtime, model, true);
}

function decodeOverrideModel(id: SeatId, runtime: SeatRuntime, raw: unknown, code: string, prefix: string): string | null {
  if (runtime === 'agy') {
    if (!seatModelShapeValid('agy', raw)) throw new AgySeatSettingsError('seat_model_invalid', id, 'model', 'seat_overrides');
    return raw;
  }
  if (raw === null) return null;
  if (overrideModelShapeValid(runtime, raw)) return raw;
  invalid(code, `${prefix}.model`);
}

function decodeOverrideEffort(id: SeatId, runtime: SeatRuntime, model: string | null, raw: unknown, code: string, prefix: string): string | null {
  let effort: string | null;
  if (raw === null) {
    effort = null;
  } else if (typeof raw === 'string' && TOKEN.test(raw)) {
    effort = raw;
  } else {
    invalid(code, `${prefix}.effort`);
  }
  if (runtime === 'agy' && (model === null || !agyEffortValid(model, effort))) {
    throw new AgySeatSettingsError('seat_effort_invalid', id, 'effort', 'seat_overrides');
  }
  return effort;
}

function decodeSeatOverrideEntry(id: SeatId, value: unknown, code: string): SeatRouteOverrideV1 {
  const prefix = `seat_overrides.${id}`;
  const record = isRecord(value) && Object.hasOwn(value, 'active')
    ? exactObject(value, [...OVERRIDE_KEYS, 'active'], code, prefix)
    : exactObject(value, OVERRIDE_KEYS, code, prefix);
  if (record.active !== undefined && record.active !== false) invalid(code, `${prefix}.active`);
  if (!isSeatRuntime(record.runtime)) invalid(code, `${prefix}.runtime`);
  const runtime = record.runtime;
  const model = decodeOverrideModel(id, runtime, record.model, code, prefix);
  const effort = decodeOverrideEffort(id, runtime, model, record.effort, code, prefix);
  if (!isValidIsoUtc(record.authorized_at)) invalid(code, `${prefix}.authorized_at`);
  const normalizedInstruction = normalizeOverrideInstruction(record.instruction);
  if (normalizedInstruction === null || normalizedInstruction !== record.instruction) {
    invalid(code, `${prefix}.instruction`);
  }
  return Object.freeze({
    runtime,
    model,
    effort,
    authorized_at: record.authorized_at,
    instruction: normalizedInstruction,
    ...(record.active === false ? { active: false as const } : {}),
  });
}

/** Decode stored or wire `seat_overrides`. Absent (`undefined`) reads as no active overrides. */
export function decodeSeatOverrides(value: unknown, code = 'seat_overrides_invalid'): SeatOverridesV1 {
  if (value === undefined) return Object.freeze({});
  if (!isRecord(value)) invalid(code, 'seat_overrides');
  mapLegacyAgySeatModels(value, 'seat_overrides', Object.keys(value).filter(isValidSeatId), requireCurrentAgyRoute);
  const overrides: Partial<Record<SeatId, SeatRouteOverrideV1>> = {};
  for (const key of Object.keys(value)) {
    if (!isSeatId(key)) invalid(code, 'seat_overrides');
    overrides[key] = decodeSeatOverrideEntry(key, value[key], code);
  }
  return Object.freeze(overrides);
}

export function decodeSeatOverridesResponse(value: unknown): SeatOverridesResponseV1 {
  const code = 'seat_overrides_response_invalid';
  const record = exactObject(value, ['protocol', 'kind', 'config_revision', 'overrides'], code);
  if (record.protocol !== SEAT_OVERRIDES_PROTOCOL || record.kind !== SEAT_OVERRIDES_KIND) invalid(code);
  if (typeof record.config_revision !== 'string' || !REVISION.test(record.config_revision)) invalid(code, 'config_revision');
  return Object.freeze({
    protocol: SEAT_OVERRIDES_PROTOCOL,
    kind: SEAT_OVERRIDES_KIND,
    config_revision: record.config_revision,
    overrides: decodeSeatOverrides(record.overrides, code),
  });
}

const SET_REQUEST_KEYS = ['expected_revision', 'seat', 'runtime', 'model', 'effort', 'instruction', 'owner_approved'] as const;
const REVOKE_REQUEST_KEYS = ['expected_revision', 'seat', 'owner_approved'] as const;

/** Closed decoder for `POST /api/v1/settings/seats/overrides` without `request_id`. */
export function decodeSeatOverrideSetRequest(fields: Readonly<Record<string, unknown>>): SeatOverrideSetRequestV1 {
  const code = 'seat_override_request_invalid';
  const record = exactObject(fields, SET_REQUEST_KEYS, code);
  if (typeof record.expected_revision !== 'string' || !REVISION.test(record.expected_revision)) invalid(code, 'expected_revision');
  if (!isSeatId(record.seat)) invalid(code, 'seat');
  if (!isSeatRuntime(record.runtime)) invalid(code, 'runtime');
  if (typeof record.owner_approved !== 'boolean') invalid(code, 'owner_approved');
  if (typeof record.instruction !== 'string') invalid(code, 'instruction');
  if (record.model !== null && typeof record.model !== 'string') invalid(code, 'model');
  if (record.effort !== null && typeof record.effort !== 'string') invalid(code, 'effort');

  const seat = record.seat;
  const runtime = record.runtime;
  if (!record.owner_approved) {
    throw new SeatOverrideValidationError(
      'owner_approval_required',
      'owner_approved',
      'Explicit owner approval is required to authorize a seat route override.',
    );
  }
  const instruction = normalizeOverrideInstruction(record.instruction);
  if (instruction === null) {
    throw new SeatOverrideValidationError(
      'seat_override_instruction_invalid',
      'instruction',
      `Provide a single-line owner instruction between 1 and ${SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH} characters.`,
    );
  }
  if (runtime === 'agy' ? !seatModelShapeValid('agy', record.model) : (record.model !== null && !overrideModelShapeValid(runtime, record.model))) {
    throw new SeatOverrideValidationError(
      'seat_model_invalid',
      `seat_overrides.${seat}.model`,
      `The model at seat_overrides.${seat}.model is not valid for ${runtime}.`,
    );
  }
  if (isRetiredSeatModel(record.model)) {
    throw new SeatOverrideValidationError(
      'seat_model_retired',
      `seat_overrides.${seat}.model`,
      `The model at seat_overrides.${seat}.model is retired. Choose another model.`,
    );
  }
  if (record.effort !== null && !TOKEN.test(record.effort)) {
    throw new SeatOverrideValidationError(
      'seat_effort_invalid',
      `seat_overrides.${seat}.effort`,
      `The effort at seat_overrides.${seat}.effort is not valid for ${runtime}. Allowed values: ${EFFORT_LEVEL_NAMES}.`,
    );
  }
  if (runtime === 'agy' && typeof record.model === 'string' && !agyEffortValid(record.model, record.effort)) {
    throw new SeatOverrideValidationError(
      'seat_effort_invalid',
      `seat_overrides.${seat}.effort`,
      `The effort at seat_overrides.${seat}.effort is not valid for agy. Allowed values: ${EFFORT_LEVEL_NAMES}.`,
    );
  }
  return Object.freeze({
    expected_revision: record.expected_revision,
    seat,
    runtime,
    model: record.model,
    effort: record.effort,
    instruction,
    owner_approved: true,
  });
}

/** Closed decoder for `POST /api/v1/settings/seats/overrides/revoke` without `request_id`. */
export function decodeSeatOverrideRevokeRequest(fields: Readonly<Record<string, unknown>>): SeatOverrideRevokeRequestV1 {
  const code = 'seat_override_request_invalid';
  const record = exactObject(fields, REVOKE_REQUEST_KEYS, code);
  if (typeof record.expected_revision !== 'string' || !REVISION.test(record.expected_revision)) invalid(code, 'expected_revision');
  if (!isSeatId(record.seat)) invalid(code, 'seat');
  if (typeof record.owner_approved !== 'boolean') invalid(code, 'owner_approved');
  if (!record.owner_approved) {
    throw new SeatOverrideValidationError(
      'owner_approval_required',
      'owner_approved',
      'Explicit owner approval is required to revoke a seat route override.',
    );
  }
  return Object.freeze({
    expected_revision: record.expected_revision,
    seat: record.seat,
    owner_approved: true,
  });
}

export function decodeSeatOverrideResult(value: unknown): SeatOverrideResultV1 {
  const code = 'seat_override_result_invalid';
  const record = exactObject(value, ['config_revision', 'seat', 'active', 'authorized_at', 'changed_keys'], code);
  if (typeof record.config_revision !== 'string' || !REVISION.test(record.config_revision)) invalid(code, 'config_revision');
  if (!isSeatId(record.seat)) invalid(code, 'seat');
  if (typeof record.active !== 'boolean') invalid(code, 'active');
  let authorizedAt: string | null;
  if (record.active) {
    if (!isValidIsoUtc(record.authorized_at)) invalid(code, 'authorized_at');
    authorizedAt = record.authorized_at;
  } else {
    if (record.authorized_at !== null) invalid(code, 'authorized_at');
    authorizedAt = null;
  }
  if (!Array.isArray(record.changed_keys) || !record.changed_keys.every(key => typeof key === 'string')) invalid(code, 'changed_keys');
  return Object.freeze({
    config_revision: record.config_revision,
    seat: record.seat,
    active: record.active,
    authorized_at: authorizedAt,
    changed_keys: Object.freeze([...record.changed_keys]),
  });
}

function agyAllowedToolsForSeat(id: SeatId): readonly SeatTool[] {
  if (id === 'advisor') return AGY_ADVISOR_ALLOWED_SEAT_TOOLS;
  if (isWorkerSeat(id)) return AGY_WORKER_SEAT_TOOLS;
  return agySeatTools(id);
}

/**
 * Narrow base seat tools to the target agy seat cap without ever adding a tool
 * that the base seat lacks. Fails closed with `seat_tool_not_allowed` when the
 * narrowed grants do not cover the capabilities that agy requires for the seat.
 */
function agyOverrideTools(id: SeatId, baseTools: readonly SeatTool[]): readonly SeatTool[] {
  const allowed = agyAllowedToolsForSeat(id);
  const narrowed = Object.freeze(baseTools.filter(tool => allowed.includes(tool)));
  if (!isAgyToolsValid(id, narrowed) || (isWorkerSeat(id) && !narrowed.includes('edit'))) {
    throw new SeatOverrideValidationError(
      'seat_tool_not_allowed',
      `seat_overrides.${id}.runtime`,
      `The ${id} seat base tool grants do not cover the tools required to run on agy. Update the seat tools in Settings before authorizing an agy override.`,
    );
  }
  return narrowed;
}

/**
 * Reject a runtime override when the target launcher cannot enforce a restriction
 * that the base seat's launcher enforces (#3641).
 */
function assertRuntimePreservesRestrictions(id: SeatId, base: SeatConfigV1, targetRuntime: SeatRuntime): void {
  if (targetRuntime === base.runtime) return;

  // Claude enforces shell-off (omits Bash/Monitor/TaskStop) and empty fleet (omits Agent).
  // Codex and Pi downgrade both to instructions_only.
  if (base.runtime === 'claude' && (targetRuntime === 'codex' || targetRuntime === 'pi')) {
    if (!base.tools.includes('shell')) {
      throw new SeatOverrideValidationError(
        'seat_tool_not_allowed',
        `seat_overrides.${id}.runtime`,
        `The ${id} seat enforces shell off on claude, which ${targetRuntime} cannot enforce. Keep claude or update the seat tools in Settings before authorizing a ${targetRuntime} override.`,
      );
    }
    if (base.fleet.length === 0) {
      throw new SeatOverrideValidationError(
        'seat_fleet_not_allowed',
        `seat_overrides.${id}.runtime`,
        `The ${id} seat enforces an empty sub-agent fleet on claude, which ${targetRuntime} cannot enforce. Keep claude before authorizing a ${targetRuntime} override.`,
      );
    }
  }

  // Claude, Codex, and agy block direct Edit/Write tools when `edit` is omitted.
  // Pi passes `--exclude-tools edit,write` only for review and council seats.
  if (targetRuntime === 'pi' && !base.tools.includes('edit') && !isReviewSeat(id) && !isCouncilSeat(id)) {
    throw new SeatOverrideValidationError(
      'seat_tool_not_allowed',
      `seat_overrides.${id}.runtime`,
      `The ${id} seat omits edit, which pi does not block with --exclude-tools outside review and council seats. Choose a runtime that blocks direct edits or update the seat tools in Settings.`,
    );
  }
}

/** Overlay one owner-authorized route override onto a configured base seat without widening tool or fleet grants. */
export function applySeatOverrideToConfig(id: SeatId, base: SeatConfigV1, override: Pick<SeatRouteOverrideV1, 'runtime' | 'model' | 'effort'>): SeatConfigV1 {
  assertRuntimePreservesRestrictions(id, base, override.runtime);
  const tools = override.runtime === 'agy' ? agyOverrideTools(id, base.tools) : base.tools;
  return Object.freeze({
    runtime: override.runtime,
    model: override.model,
    advisor_model: override.runtime === 'claude' ? base.advisor_model : null,
    effort: override.effort,
    tools,
    fleet: override.runtime === 'agy' ? Object.freeze([]) : base.fleet,
  });
}

function resolveRequiredSeat(id: Exclude<BuiltinSeatId, OptionalSeatId>, seats: SeatsConfigV1, overrides: SeatOverridesV1): SeatConfigV1 {
  const override = overrides[id];
  return override === undefined || override.active === false ? seats[id] : applySeatOverrideToConfig(id, seats[id], override);
}

function resolveOptionalSeat(id: OptionalSeatId, seats: SeatsConfigV1, overrides: SeatOverridesV1): SeatConfigV1 | null {
  const base = seats[id];
  const override = overrides[id];
  if (override === undefined || override.active === false) return base;
  if (base === null) invalid('seat_overrides_invalid', `seat_overrides.${id}`);
  return applySeatOverrideToConfig(id, base, override);
}

/** Project effective seats by overlaying active owner overrides onto decoded base catalog seats. */
export function applySeatOverrides(seats: SeatsConfigV1, overrides: SeatOverridesV1): SeatsConfigV1 {
  const overrideIds = seatOverrideIds(overrides);
  if (overrideIds.length === 0) return seats;
  const customOverrides = overrideIds.filter((id): id is CustomWorkerSeatId => !isBuiltinSeatId(id) && overrides[id]?.active !== false);
  let nextCustom = seats.custom;
  if (customOverrides.length > 0) {
    const resolvedCustom: Record<string, SeatConfigV1> = { ...(seats.custom ?? {}) };
    for (const id of customOverrides) {
      const base = seats.custom?.[id];
      if (base === undefined) invalid('seat_overrides_invalid', `seat_overrides.${id}`);
      resolvedCustom[id] = applySeatOverrideToConfig(id, base, overrides[id]!);
    }
    nextCustom = Object.freeze(resolvedCustom);
  }
  return Object.freeze({
    ...seats,
    orchestrator: resolveRequiredSeat('orchestrator', seats, overrides),
    advisor: resolveRequiredSeat('advisor', seats, overrides),
    council: resolveOptionalSeat('council', seats, overrides),
    worker: resolveRequiredSeat('worker', seats, overrides),
    'worker-deep': resolveOptionalSeat('worker-deep', seats, overrides),
    'worker-opus': resolveRequiredSeat('worker-opus', seats, overrides),
    'worker-neon': resolveRequiredSeat('worker-neon', seats, overrides),
    'worker-neon-deep': resolveOptionalSeat('worker-neon-deep', seats, overrides),
    'worker-light': resolveOptionalSeat('worker-light', seats, overrides),
    gatekeeper: resolveRequiredSeat('gatekeeper', seats, overrides),
    'gatekeeper-fallback': resolveOptionalSeat('gatekeeper-fallback', seats, overrides),
    'gatekeeper-light': resolveRequiredSeat('gatekeeper-light', seats, overrides),
    reviewer: resolveRequiredSeat('reviewer', seats, overrides),
    ...(nextCustom === undefined ? {} : { custom: nextCustom }),
  });
}

export interface EffectiveSeatsDocumentV1 {
  /** Effective seats with active owner overrides applied. */
  readonly seats: SeatsConfigV1;
  /** Stored base catalog seats (before overrides). */
  readonly base_seats: SeatsConfigV1;
  /** Active owner-authorized route overrides. */
  readonly overrides: SeatOverridesV1;
  readonly pool_overrides: SeatOverridesV1;
}

/**
 * Overlay decoded `config.seat_overrides` onto an already-resolved base `SeatsConfigV1`
 * (either decoded from `config.seats` or resolved from detected hosts when `config.seats` is absent).
 * When `overrideBase` is supplied (absent `config.seats`), active overrides apply against that preset seat
 * so runtime grant and restriction checks match what Settings authorized against (#4031).
 */
export function decodeEffectiveSeatsWithBase(
  config: Readonly<Record<string, unknown>>,
  base_seats: SeatsConfigV1,
  overrideBase?: SeatsConfigV1,
): EffectiveSeatsDocumentV1 {
  const pool_overrides = decodeSeatOverrides(config.seat_overrides, 'seat_overrides_invalid');
  const overrides: SeatOverridesV1 = Object.freeze(Object.fromEntries(
    Object.entries(pool_overrides).filter(([, route]) => route !== undefined && route.active !== false),
  ));
  const activeBuiltinOverrides = SEAT_IDS.filter(id => overrides[id] !== undefined);
  const needsBasePatch = activeBuiltinOverrides.length > 0
    && (overrideBase !== undefined || (config.seats === undefined && overrides['worker-deep'] !== undefined));
  const resolvedBase: SeatsConfigV1 = !needsBasePatch
    ? base_seats
    : Object.freeze({
      ...base_seats,
      ...Object.fromEntries(activeBuiltinOverrides.map((id): [BuiltinSeatId, SeatConfigV1 | null] => [
        id,
        // Preserve existing active `worker-deep` overrides saved against the pre-#4181 default layout when no `seats` section exists.
        id === 'worker-deep' && config.seats === undefined
          ? DEFAULT_SEATS_CONFIG.worker
          : (overrideBase ?? base_seats)[id],
      ])),
    }) as SeatsConfigV1;
  const seats = applySeatOverrides(resolvedBase, overrides);
  return Object.freeze({ seats, base_seats: resolvedBase, overrides, pool_overrides });
}

/**
 * Single authoritative seat resolver (#3641): decodes `config.seats` with `decodeSeatsConfig`
 * and overlays valid `config.seat_overrides` without creating a second seat parser.
 */
export function decodeEffectiveSeats(config: Readonly<Record<string, unknown>>, forEditing = false): EffectiveSeatsDocumentV1 {
  return decodeEffectiveSeatsWithBase(config, decodeSeatsConfig(config.seats, forEditing));
}

export function seatOverrideIds(overrides: SeatOverridesV1): readonly SeatId[] {
  const builtin = SEAT_IDS.filter(id => overrides[id] !== undefined);
  const custom = Object.keys(overrides)
    .filter((id): id is CustomWorkerSeatId => isCustomWorkerSeatId(id) && overrides[id] !== undefined)
    .sort();
  return [...builtin, ...custom];
}
