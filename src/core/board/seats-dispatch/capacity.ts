/**
 * Private-repository capacity snapshot model (`repo-harness.capacity.v1`, #3976).
 *
 * Pure allowlist projection, strict decoder/encoder, freshness classification,
 * and config validation. No emails, account names, tokens, file paths, IP
 * addresses, hostnames, tunnel addresses, or terminal text can enter or pass
 * the schema.
 */
import { isRecord } from '../../evidence/is-record';
import { sha256Prefixed } from '../../evidence/sha256';
import { modelFamily } from '../../review/model-family';
import { hcStatusClass, isBusySeat, type HcStatusClass, type SeatBusyInput } from './desk';
import { GITHUB_REPOSITORY } from '../github-repository';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../google-ai-ultra-models';
import type { ModelVendorFamily } from '../model-catalog';
import {
  QUOTA_STATE_ORDER,
  type QuotaAccount,
  type QuotaAccountReport,
  type QuotaReport,
  type QuotaState,
  type QuotaWindowState,
} from './quota';
import { SEAT_RECOMMENDED_MODELS, SHIPPED_MODEL_IDS } from '../recommended-models';
import { emptySeatPoolProbe, type SeatPoolProbe } from './seat-pool';
import { SEAT_RUNTIMES, unavailablePiSeat, type SeatRuntime, type SeatsConfigV1 } from '../seats-settings';

export const CAPACITY_PROTOCOL = 'repo-harness.capacity.v1' as const;
/** Hourly resident publish cadence (ms). */
export const CAPACITY_PUBLISH_INTERVAL_MS = 60 * 60_000;
/** Snapshot older than 2 hours is classified as `unknown` (#3976). */
export const CAPACITY_STALE_MS = 2 * 60 * 60_000;
/** Refresh unchanged snapshots before they cross the 2-hour freshness boundary. */
export const CAPACITY_UNCHANGED_REFRESH_MS = 90 * 60_000;

const WEEKLY_WINDOW_MINUTES = 10_080;
const FIVE_HOUR_WINDOW_MINUTES = 300;

/** Strict ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`). */
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/u;

/**
 * Strict machine alias grammar: lowercase letters, digits, hyphens only (1..32 chars).
 * Excludes `.`, `@`, `/`, `\`, `:`, whitespace, IP addresses, FQDNs, emails, paths, and tunnel URLs.
 */
export const CAPACITY_ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/**
 * Strict space slug grammar: lowercase letters, digits, hyphens, underscores only (1..32 chars).
 * Excludes paths, emails, IPs, hostnames, tunnel addresses, URLs, and free text.
 */
export const CAPACITY_SPACE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

/** Reject token-shaped prefixes even when characters fall inside the slug alphabet. */
const SECRET_SLUG_PREFIX = /^(?:sk|pk|rk|xox[baprs]|aiza|akia|ya29|bearer|token|secret|passwd|password)[-_]|^(?:gh[pousr]|github_pat)_/iu;

const MODEL_VENDOR_FAMILIES: readonly ModelVendorFamily[] = ['anthropic', 'google', 'openai', 'zhipu', 'deepseek'];

export const CAPACITY_ACCOUNT_ORDER: readonly QuotaAccount[] = Object.freeze([
  'claude',
  'chatgpt',
  'agy_gemini',
  'agy_other',
  'google_ai_ultra',
  'gemini_app',
]);

export const CAPACITY_ACCOUNT_MODEL_FAMILIES: Readonly<Record<QuotaAccount, readonly ModelVendorFamily[]>> = Object.freeze({
  claude: Object.freeze(['anthropic'] as const),
  chatgpt: Object.freeze(['openai'] as const),
  agy_gemini: Object.freeze(['google'] as const),
  agy_other: Object.freeze(['anthropic', 'openai'] as const),
  google_ai_ultra: Object.freeze(['google'] as const),
  gemini_app: Object.freeze(['google'] as const),
});

const HC_STATUS_CLASSES: readonly HcStatusClass[] = ['working', 'blocked', 'error', 'done', 'idle', 'unreported', 'other'];

export type CapacityErrorCode =
  | 'capacity_config_invalid'
  | 'capacity_target_unset'
  | 'capacity_public_repo_refused'
  | 'capacity_visibility_check_failed'
  | 'capacity_target_not_issue'
  | 'capacity_snapshot_invalid'
  | 'capacity_github_failed';

export class CapacityError extends Error {
  constructor(readonly code: CapacityErrorCode, message: string) {
    super(message);
    this.name = 'CapacityError';
  }
}

export interface CapacityConfigV1 {
  readonly repository: string | null;
  readonly issue: number | null;
  readonly machine_alias: string;
  readonly allowed_machine_aliases: readonly string[];
  /** Owner-declared purpose labels, not observed capability or permission. */
  readonly machine_tags: Readonly<Record<string,readonly string[]>>;
  readonly allowed_spaces: readonly string[] | null;
}

export interface CapacityFiveHourWindowV1 {
  readonly state: QuotaWindowState;
  readonly used_percent: number | null;
  readonly resets_at: string | null;
  readonly pace: number | null;
}

export interface CapacityAccountV1 {
  readonly account: QuotaAccount;
  readonly model_families: readonly ModelVendorFamily[];
  readonly state: QuotaState;
  readonly weekly_used_percent: number | null;
  readonly weekly_resets_at: string | null;
  readonly weekly_pace: number | null;
  readonly five_hour: CapacityFiveHourWindowV1;
}

export interface CapacityRuntimeV1 {
  readonly id: SeatRuntime;
  readonly installed: boolean;
  readonly signed_in: boolean | null;
  readonly models: readonly string[];
}

export interface CapacityMachineV1 {
  readonly alias: string;
  readonly online: boolean;
  readonly runtimes: readonly SeatRuntime[];
  readonly free_slots: number | null;
}

export interface CapacityActiveWorkerV1 {
  readonly machine: string;
  readonly space: string | null;
  readonly model: string | null;
  readonly issue: number | null;
  readonly state: HcStatusClass;
  readonly last_activity_at: string | null;
}

export interface CapacitySnapshotV1 {
  readonly protocol: typeof CAPACITY_PROTOCOL;
  readonly observed_at: string;
  readonly accounts: readonly CapacityAccountV1[];
  readonly runtimes: readonly CapacityRuntimeV1[];
  readonly machines: readonly CapacityMachineV1[];
  readonly active_workers: readonly CapacityActiveWorkerV1[];
}

export interface CapacityReadResultV1 {
  readonly protocol: typeof CAPACITY_PROTOCOL;
  readonly repository: string;
  readonly issue: number;
  readonly status: 'fresh' | 'unknown';
  readonly stale: boolean;
  readonly reason: string | null;
  readonly read_at: string;
  readonly observed_at: string;
  readonly age_ms: number;
  readonly snapshot: CapacitySnapshotV1;
}

export interface CapacityHerdrMachineInput {
  readonly name: string;
  readonly online: boolean;
}

export interface CapacityHerdrWorkerInput extends SeatBusyInput {
  readonly machine: string | null;
  /** The terminal and repository that find the execution slot of a local worker; neither enters the snapshot. */
  readonly address?: string;
  readonly repository_id?: string;
  readonly space_id: string | null;
  readonly space_name: string | null;
  readonly issue: string | null;
  readonly status: string | null;
  readonly status_ms: number | null;
}

export interface CapacityHerdrObservationInput {
  readonly local_inventory_complete: boolean;
  readonly machines: readonly CapacityHerdrMachineInput[];
  readonly workers: readonly CapacityHerdrWorkerInput[];
}

export interface BuildCapacitySnapshotInput {
  readonly observed_at: string;
  readonly quota: QuotaReport;
  readonly probes: readonly SeatPoolProbe[];
  readonly seats: SeatsConfigV1;
  readonly config: CapacityConfigV1;
  readonly herdr: CapacityHerdrObservationInput | null;
  /** Explicit managed-worker capacity for this local machine; the per-parent dispatch limit is not a machine cap. */
  readonly worker_slot_limit?: number;
}

export type CapacityPublishOutcome = 'published' | 'skipped_unchanged' | 'dry_run';

export interface CapacityPublishResultV1 {
  readonly outcome: CapacityPublishOutcome;
  readonly repository: string;
  readonly issue: number;
  readonly observed_at: string;
  readonly content_sha256: string;
  readonly snapshot: CapacitySnapshotV1;
  readonly body?: string;
}

export function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function isSafeCapacityAlias(value: unknown): value is string {
  return typeof value === 'string' && CAPACITY_ALIAS_PATTERN.test(value) && !SECRET_SLUG_PREFIX.test(value);
}

export function isSafeCapacitySpace(value: unknown): value is string {
  return typeof value === 'string' && CAPACITY_SPACE_PATTERN.test(value) && !SECRET_SLUG_PREFIX.test(value);
}

/** Reject Claude models, and Google models outside the google-ai-ultra provider, routed through Pi (native-route rule). */
export function isForbiddenPiGatewayModel(model: string): boolean {
  const firstSlash = model.indexOf('/');
  const lastSlash = model.lastIndexOf('/');
  if (firstSlash <= 0) return true;
  const provider = model.slice(0, firstSlash).toLowerCase();
  const routePrefix = model.slice(0, lastSlash).toLowerCase();
  const family = modelFamily(model);
  if (family === 'anthropic' || routePrefix.includes('anthropic') || routePrefix.includes('claude')) return true;
  if (family === 'google' || routePrefix.includes('agy') || routePrefix.includes('antigravity') || routePrefix.includes('gemini')) {
    return provider !== PI_GOOGLE_AI_ULTRA_PROVIDER;
  }
  return false;
}

function isAllowedSnapshotModel(runtime: SeatRuntime | null, model: unknown): model is string {
  if (typeof model !== 'string' || !SHIPPED_MODEL_IDS.has(model)) return false;
  if (runtime === 'pi') return !isForbiddenPiGatewayModel(model);
  if (runtime !== null && model.includes('/')) return false;
  if (runtime === null && model.includes('/') && isForbiddenPiGatewayModel(model)) return false;
  return true;
}

export function sanitizeCapacitySpace(
  candidates: readonly (string | null | undefined)[],
  allowedSpaces: readonly string[] | null,
): string | null {
  for (const raw of candidates) {
    if (typeof raw === 'string' && allowedSpaces?.includes(raw)) return raw;
  }
  return null;
}

const CONFIG_KEYS = new Set(['repository', 'issue', 'machine_alias', 'allowed_machine_aliases', 'machine_tags', 'allowed_spaces']);

function decodeSlugList(value: unknown, field: string, validator: (item: unknown) => item is string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new CapacityError('capacity_config_invalid', `capacity.${field} must be an array of allowlisted slugs.`);
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const entry of value) {
    if (!validator(entry)) {
      throw new CapacityError('capacity_config_invalid', `capacity.${field} contains a disallowed value.`);
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      items.push(entry);
    }
  }
  return Object.freeze(items.sort((left, right) => left.localeCompare(right)));
}

/** Decode and strictly validate the optional `capacity` section of `~/.repo-harness/config.json`. */
export function decodeCapacityConfig(raw: unknown): CapacityConfigV1 {
  if (raw === undefined) {
    return Object.freeze({
      repository: null,
      issue: null,
      machine_alias: 'local',
      allowed_machine_aliases: Object.freeze([]),
      machine_tags: Object.freeze({}),
      allowed_spaces: null,
    });
  }
  if (!isRecord(raw)) {
    throw new CapacityError('capacity_config_invalid', 'The capacity section of ~/.repo-harness/config.json must be a JSON object.');
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new CapacityError('capacity_config_invalid', `Unknown capacity config field: ${key}.`);
    }
  }
  let repository: string | null = null;
  if (raw.repository !== undefined && raw.repository !== null) {
    if (typeof raw.repository !== 'string' || !GITHUB_REPOSITORY.test(raw.repository.trim())) {
      throw new CapacityError('capacity_config_invalid', 'capacity.repository must be a GitHub owner/repo string.');
    }
    repository = raw.repository.trim();
  }
  let issue: number | null = null;
  if (raw.issue !== undefined && raw.issue !== null) {
    if (typeof raw.issue !== 'number' || !Number.isSafeInteger(raw.issue) || raw.issue < 1) {
      throw new CapacityError('capacity_config_invalid', 'capacity.issue must be a positive integer.');
    }
    issue = raw.issue;
  }
  let machineAlias = 'local';
  if (raw.machine_alias !== undefined) {
    if (!isSafeCapacityAlias(raw.machine_alias)) {
      throw new CapacityError(
        'capacity_config_invalid',
        'capacity.machine_alias must be a lowercase allowlisted alias (^[a-z0-9][a-z0-9-]{0,31}$) without dots, paths, hostnames, emails, or token prefixes.',
      );
    }
    machineAlias = raw.machine_alias;
  }
  const allowedMachineAliases = raw.allowed_machine_aliases === undefined
    ? Object.freeze([])
    : decodeSlugList(raw.allowed_machine_aliases, 'allowed_machine_aliases', isSafeCapacityAlias);
  const allowedSpaces = raw.allowed_spaces === undefined || raw.allowed_spaces === null
    ? null
    : decodeSlugList(raw.allowed_spaces, 'allowed_spaces', isSafeCapacitySpace);
  const tags = raw.machine_tags === undefined ? {} : raw.machine_tags;
  if (!isRecord(tags)) throw new CapacityError('capacity_config_invalid', 'capacity.machine_tags must map configured machine aliases to tag slugs.');
  const aliases = new Set([machineAlias,...allowedMachineAliases]);
  const machineTags = Object.freeze(Object.fromEntries(Object.entries(tags).sort(([a],[b])=>a.localeCompare(b)).map(([alias,values])=>{
    if (!aliases.has(alias)) throw new CapacityError('capacity_config_invalid', 'capacity.machine_tags contains an alias outside the configured machine scope.');
    return [alias,decodeSlugList(values,'machine_tags',isSafeCapacityAlias)];
  })));

  return Object.freeze({
    repository,
    issue,
    machine_alias: machineAlias,
    allowed_machine_aliases: allowedMachineAliases,
    machine_tags: machineTags,
    allowed_spaces: allowedSpaces,
  });
}

function projectUsedPercent(value: number | null | undefined): number | null {
  return value == null ? null : Math.min(100, Math.max(0, value));
}

function projectAccount(report: QuotaAccountReport): CapacityAccountV1 {
  const weekly = report.windows.find(window => window.window_minutes === WEEKLY_WINDOW_MINUTES);
  const fiveHour = report.windows.find(window => window.window_minutes === FIVE_HOUR_WINDOW_MINUTES);
  return Object.freeze({
    account: report.account,
    model_families: CAPACITY_ACCOUNT_MODEL_FAMILIES[report.account],
    state: report.state,
    weekly_used_percent: projectUsedPercent(weekly?.used_percent),
    weekly_resets_at: weekly !== undefined && isValidIsoUtc(weekly.resets_at) ? weekly.resets_at : null,
    weekly_pace: weekly?.pace ?? null,
    five_hour: Object.freeze({
      state: fiveHour?.state ?? 'absent',
      used_percent: projectUsedPercent(fiveHour?.used_percent),
      resets_at: fiveHour !== undefined && isValidIsoUtc(fiveHour.resets_at) ? fiveHour.resets_at : null,
      pace: fiveHour?.pace ?? null,
    }),
  });
}

function projectRuntime(id: SeatRuntime, probes: readonly SeatPoolProbe[], seats: SeatsConfigV1): CapacityRuntimeV1 {
  const probe = probes.find(entry => entry.id === id) ?? emptySeatPoolProbe(id, 'unknown');
  const installed = probe.installation === 'available';
  let signedIn: boolean | null;
  if (probe.installation === 'not_installed') signedIn = false;
  else if (!installed) signedIn = null;
  else if (probe.sign_in === 'logged_in' && probe.models !== 'unauthenticated') signedIn = true;
  else if (probe.sign_in === 'logged_out' || probe.models === 'unauthenticated') signedIn = false;
  else signedIn = null;

  const modelSet = new Set<string>();
  if (installed) {
    if (id === 'pi') {
      for (const entry of Object.values(SEAT_RECOMMENDED_MODELS).flat()) {
        if (entry.runtime !== 'pi') continue;
        if (!isAllowedSnapshotModel('pi', entry.model)) continue;
        if (unavailablePiSeat(entry, seats.routing) !== null) continue;
        const provider = entry.model.split('/', 1)[0];
        if (provider !== undefined && probe.piProviders?.[provider] === 'available') {
          modelSet.add(entry.model);
        }
      }
    } else if (probe.models === 'ok') {
      for (const item of probe.listed) {
        if (!item.disabled && isAllowedSnapshotModel(id, item.id)) {
          modelSet.add(item.id);
        }
      }
    }
  }

  return Object.freeze({
    id,
    installed,
    signed_in: signedIn,
    models: Object.freeze([...modelSet].sort((left, right) => left.localeCompare(right))),
  });
}

function parseIssueNumber(raw: string | null): number | null {
  if (raw === null || !/^[1-9][0-9]*$/u.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function formatActivityIso(statusMs: number | null): string | null {
  if (statusMs === null || typeof statusMs !== 'number' || !Number.isFinite(statusMs) || statusMs < 0) return null;
  const iso = new Date(statusMs).toISOString();
  return isValidIsoUtc(iso) ? iso : null;
}

/**
 * Project local quota, runtime probes, and Herdr state into a strict field-allowlisted
 * `repo-harness.capacity.v1` snapshot, then validate the result through `decodeCapacitySnapshot`.
 */
export function buildCapacitySnapshot(input: BuildCapacitySnapshotInput): CapacitySnapshotV1 {
  const accountById = new Map<QuotaAccount, QuotaAccountReport>();
  for (const entry of input.quota.accounts) {
    if (Object.hasOwn(CAPACITY_ACCOUNT_MODEL_FAMILIES, entry.account) && !accountById.has(entry.account)) {
      accountById.set(entry.account, entry);
    }
  }
  const accounts = CAPACITY_ACCOUNT_ORDER
    .filter(account => accountById.has(account))
    .map(account => projectAccount(accountById.get(account)!));

  const runtimes = SEAT_RUNTIMES.map(id => projectRuntime(id, input.probes, input.seats));
  const installedRuntimes = runtimes.filter(runtime => runtime.installed).map(runtime => runtime.id);

  const localAlias = input.config.machine_alias;
  const allowedRemoteAliases = new Set(
    input.config.allowed_machine_aliases.filter(alias => alias !== localAlias && isSafeCapacityAlias(alias)),
  );

  const rawWorkers = input.herdr?.workers ?? [];
  const localWorkers = rawWorkers.filter(worker => worker.machine === null);
  const localBusyWorkers = localWorkers.filter(isBusySeat).length;
  const localSlotsKnown = input.herdr?.local_inventory_complete === true && localWorkers.every(worker => worker.execution_slot !== 'unknown');
  const slotLimit = input.worker_slot_limit !== undefined && Number.isSafeInteger(input.worker_slot_limit) && input.worker_slot_limit >= 0
    ? input.worker_slot_limit : null;

  const remoteMachines: CapacityMachineV1[] = [];
  const seenRemote = new Set<string>();
  for (const machine of input.herdr?.machines ?? []) {
    if (!allowedRemoteAliases.has(machine.name) || seenRemote.has(machine.name)) continue;
    seenRemote.add(machine.name);
    remoteMachines.push(Object.freeze({
      alias: machine.name,
      online: machine.online === true,
      runtimes: Object.freeze([]),
      free_slots: null,
    }));
  }
  remoteMachines.sort((left, right) => left.alias.localeCompare(right.alias));

  const machines: CapacityMachineV1[] = [
    Object.freeze({
      alias: localAlias,
      online: true,
      runtimes: Object.freeze(installedRuntimes),
      free_slots: localSlotsKnown && slotLimit !== null ? Math.max(0, slotLimit - localBusyWorkers) : null,
    }),
    ...remoteMachines,
  ];
  const activeWorkers: CapacityActiveWorkerV1[] = [];
  for (const worker of rawWorkers) {
    if (worker.machine !== null && !seenRemote.has(worker.machine)) continue;
    const machineAlias = worker.machine === null ? localAlias : worker.machine;
    const space = sanitizeCapacitySpace([worker.space_name, worker.space_id], input.config.allowed_spaces);
    activeWorkers.push(Object.freeze({
      machine: machineAlias,
      space,
      model: null, // Herdr's worker metadata has no launch-time model.
      issue: parseIssueNumber(worker.issue),
      state: hcStatusClass(worker.status),
      last_activity_at: formatActivityIso(worker.status_ms),
    }));
  }
  activeWorkers.sort((left, right) =>
    left.machine.localeCompare(right.machine)
    || (left.space ?? '').localeCompare(right.space ?? '')
    || (left.issue ?? 0) - (right.issue ?? 0)
    || (left.model ?? '').localeCompare(right.model ?? '')
    || left.state.localeCompare(right.state)
    || (left.last_activity_at ?? '').localeCompare(right.last_activity_at ?? ''),
  );

  return decodeCapacitySnapshot({
    protocol: CAPACITY_PROTOCOL,
    observed_at: input.observed_at,
    accounts,
    runtimes,
    machines,
    active_workers: activeWorkers,
  });
}

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label} must be an object.`);
  }
  const actualKeys = Object.keys(value);
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) {
      throw new CapacityError('capacity_snapshot_invalid', `${label} is missing required field ${key}.`);
    }
  }
  for (const key of actualKeys) {
    if (!keys.includes(key)) {
      throw new CapacityError('capacity_snapshot_invalid', `${label} contains disallowed field ${key}.`);
    }
  }
  return value;
}

function nullablePercent(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new CapacityError('capacity_snapshot_invalid', `${label} must be null or a percent between 0 and 100.`);
  }
  return value;
}

function nullableFiniteNumber(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label} must be null or a finite number.`);
  }
  return value;
}

function nullableIsoUtc(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (!isValidIsoUtc(value)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label} must be null or ISO-8601 UTC.`);
  }
  return value;
}

function decodeFiveHourWindow(value: unknown, label: string): CapacityFiveHourWindowV1 {
  const row = exactObject(value, ['state', 'used_percent', 'resets_at', 'pace'], label);
  if (row.state !== 'absent' && !QUOTA_STATE_ORDER.includes(row.state as QuotaState)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.state is invalid.`);
  }
  return Object.freeze({
    state: row.state as QuotaWindowState,
    used_percent: nullablePercent(row.used_percent, `${label}.used_percent`),
    resets_at: nullableIsoUtc(row.resets_at, `${label}.resets_at`),
    pace: nullableFiniteNumber(row.pace, `${label}.pace`),
  });
}

function decodeAccount(value: unknown, index: number): CapacityAccountV1 {
  const label = `accounts[${index}]`;
  const row = exactObject(
    value,
    ['account', 'model_families', 'state', 'weekly_used_percent', 'weekly_resets_at', 'weekly_pace', 'five_hour'],
    label,
  );
  if (typeof row.account !== 'string' || !Object.hasOwn(CAPACITY_ACCOUNT_MODEL_FAMILIES, row.account)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.account is invalid.`);
  }
  if (!Array.isArray(row.model_families) || row.model_families.length === 0) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.model_families must be a non-empty array.`);
  }
  const seenFamilies = new Set<string>();
  const families: ModelVendorFamily[] = [];
  for (const family of row.model_families) {
    if (typeof family !== 'string' || !MODEL_VENDOR_FAMILIES.includes(family as ModelVendorFamily) || seenFamilies.has(family)) {
      throw new CapacityError('capacity_snapshot_invalid', `${label}.model_families contains an invalid or duplicate family.`);
    }
    seenFamilies.add(family);
    families.push(family as ModelVendorFamily);
  }
  if (!QUOTA_STATE_ORDER.includes(row.state as QuotaState)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.state is invalid.`);
  }
  return Object.freeze({
    account: row.account as QuotaAccount,
    model_families: Object.freeze(families),
    state: row.state as QuotaState,
    weekly_used_percent: nullablePercent(row.weekly_used_percent, `${label}.weekly_used_percent`),
    weekly_resets_at: nullableIsoUtc(row.weekly_resets_at, `${label}.weekly_resets_at`),
    weekly_pace: nullableFiniteNumber(row.weekly_pace, `${label}.weekly_pace`),
    five_hour: decodeFiveHourWindow(row.five_hour, `${label}.five_hour`),
  });
}

function decodeRuntime(value: unknown, index: number): CapacityRuntimeV1 {
  const label = `runtimes[${index}]`;
  const row = exactObject(value, ['id', 'installed', 'signed_in', 'models'], label);
  if (typeof row.id !== 'string' || !SEAT_RUNTIMES.includes(row.id as SeatRuntime)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.id is invalid.`);
  }
  const id = row.id as SeatRuntime;
  if (typeof row.installed !== 'boolean') {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.installed must be a boolean.`);
  }
  if (row.signed_in !== null && typeof row.signed_in !== 'boolean') {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.signed_in must be a boolean or null.`);
  }
  if (!Array.isArray(row.models)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.models must be an array.`);
  }
  const seen = new Set<string>();
  const models: string[] = [];
  for (const model of row.models) {
    if (!isAllowedSnapshotModel(id, model) || seen.has(model)) {
      throw new CapacityError('capacity_snapshot_invalid', `${label}.models contains a disallowed or duplicate model id.`);
    }
    seen.add(model);
    models.push(model);
  }
  return Object.freeze({
    id,
    installed: row.installed,
    signed_in: row.signed_in,
    models: Object.freeze(models),
  });
}

function decodeMachine(value: unknown, index: number): CapacityMachineV1 {
  const label = `machines[${index}]`;
  const row = exactObject(value, ['alias', 'online', 'runtimes', 'free_slots'], label);
  if (!isSafeCapacityAlias(row.alias)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.alias is not an allowlisted machine alias.`);
  }
  if (typeof row.online !== 'boolean') {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.online must be a boolean.`);
  }
  if (!Array.isArray(row.runtimes)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.runtimes must be an array.`);
  }
  const seenRuntimes = new Set<string>();
  const runtimes: SeatRuntime[] = [];
  for (const runtime of row.runtimes) {
    if (typeof runtime !== 'string' || !SEAT_RUNTIMES.includes(runtime as SeatRuntime) || seenRuntimes.has(runtime)) {
      throw new CapacityError('capacity_snapshot_invalid', `${label}.runtimes contains an invalid or duplicate runtime.`);
    }
    seenRuntimes.add(runtime);
    runtimes.push(runtime as SeatRuntime);
  }
  if (row.free_slots !== null && (typeof row.free_slots !== 'number' || !Number.isSafeInteger(row.free_slots) || row.free_slots < 0)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.free_slots must be null or a non-negative integer.`);
  }
  return Object.freeze({
    alias: row.alias,
    online: row.online,
    runtimes: Object.freeze(runtimes),
    free_slots: row.free_slots,
  });
}

function decodeActiveWorker(value: unknown, index: number, machineAliases: ReadonlySet<string>): CapacityActiveWorkerV1 {
  const label = `active_workers[${index}]`;
  const row = exactObject(value, ['machine', 'space', 'model', 'issue', 'state', 'last_activity_at'], label);
  if (!isSafeCapacityAlias(row.machine) || !machineAliases.has(row.machine)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.machine must match an allowlisted machine alias.`);
  }
  if (row.space !== null && !isSafeCapacitySpace(row.space)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.space is not an allowlisted space slug.`);
  }
  if (row.model !== null && !isAllowedSnapshotModel(null, row.model)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.model is not an allowlisted shipped model id.`);
  }
  if (row.issue !== null && (typeof row.issue !== 'number' || !Number.isSafeInteger(row.issue) || row.issue < 1)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.issue must be null or a positive integer.`);
  }
  if (typeof row.state !== 'string' || !HC_STATUS_CLASSES.includes(row.state as HcStatusClass)) {
    throw new CapacityError('capacity_snapshot_invalid', `${label}.state is invalid.`);
  }
  return Object.freeze({
    machine: row.machine,
    space: row.space,
    model: row.model,
    issue: row.issue,
    state: row.state as HcStatusClass,
    last_activity_at: nullableIsoUtc(row.last_activity_at, `${label}.last_activity_at`),
  });
}

/** Strict allowlist decoder shared by publisher and `rh capacity show`. Rejects any unknown or disallowed field. */
export function decodeCapacitySnapshot(value: unknown): CapacitySnapshotV1 {
  const root = exactObject(value, ['protocol', 'observed_at', 'accounts', 'runtimes', 'machines', 'active_workers'], 'snapshot');
  if (root.protocol !== CAPACITY_PROTOCOL) {
    throw new CapacityError('capacity_snapshot_invalid', `Unsupported capacity snapshot protocol: ${String(root.protocol)}.`);
  }
  if (!isValidIsoUtc(root.observed_at)) {
    throw new CapacityError('capacity_snapshot_invalid', 'snapshot.observed_at must be ISO-8601 UTC.');
  }
  if (!Array.isArray(root.accounts) || !Array.isArray(root.runtimes) || !Array.isArray(root.machines) || !Array.isArray(root.active_workers)) {
    throw new CapacityError('capacity_snapshot_invalid', 'snapshot collections must be arrays.');
  }

  const seenAccounts = new Set<QuotaAccount>();
  const accounts = root.accounts.map((entry, index) => {
    const decoded = decodeAccount(entry, index);
    if (seenAccounts.has(decoded.account)) {
      throw new CapacityError('capacity_snapshot_invalid', `Duplicate account in snapshot: ${decoded.account}.`);
    }
    seenAccounts.add(decoded.account);
    return decoded;
  });

  const seenRuntimes = new Set<SeatRuntime>();
  const runtimes = root.runtimes.map((entry, index) => {
    const decoded = decodeRuntime(entry, index);
    if (seenRuntimes.has(decoded.id)) {
      throw new CapacityError('capacity_snapshot_invalid', `Duplicate runtime in snapshot: ${decoded.id}.`);
    }
    seenRuntimes.add(decoded.id);
    return decoded;
  });

  const machineAliases = new Set<string>();
  const machines = root.machines.map((entry, index) => {
    const decoded = decodeMachine(entry, index);
    if (machineAliases.has(decoded.alias)) {
      throw new CapacityError('capacity_snapshot_invalid', `Duplicate machine alias in snapshot: ${decoded.alias}.`);
    }
    machineAliases.add(decoded.alias);
    return decoded;
  });

  const activeWorkers = root.active_workers.map((entry, index) => decodeActiveWorker(entry, index, machineAliases));

  return Object.freeze({
    protocol: CAPACITY_PROTOCOL,
    observed_at: root.observed_at,
    accounts: Object.freeze(accounts),
    runtimes: Object.freeze(runtimes),
    machines: Object.freeze(machines),
    active_workers: Object.freeze(activeWorkers),
  });
}

const SNAPSHOT_BODY_PATTERN = /^repo-harness\.capacity\.v1\r?\n\r?\n```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\r?\n?$/u;

/** Encode a validated snapshot into the single canonical fixed-issue Markdown body format. */
export function encodeCapacitySnapshotBody(snapshot: CapacitySnapshotV1): string {
  const validated = decodeCapacitySnapshot(snapshot);
  return `${CAPACITY_PROTOCOL}\n\n\`\`\`json\n${JSON.stringify(validated, null, 2)}\n\`\`\`\n`;
}

/** Decode the fixed-issue body with the single canonical format and strict allowlist decoder. */
export function decodeCapacitySnapshotBody(body: string): CapacitySnapshotV1 {
  const match = SNAPSHOT_BODY_PATTERN.exec(body);
  if (match === null) {
    throw new CapacityError('capacity_snapshot_invalid', `Issue body does not contain a valid ${CAPACITY_PROTOCOL} JSON block.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    throw new CapacityError('capacity_snapshot_invalid', 'Capacity snapshot JSON block is malformed.');
  }
  return decodeCapacitySnapshot(parsed);
}

/** Deterministic content digest excluding `observed_at` so unchanged ticks skip PATCHes. */
export function capacitySnapshotContentDigest(snapshot: CapacitySnapshotV1): string {
  const validated = decodeCapacitySnapshot(snapshot);
  return sha256Prefixed(JSON.stringify({
    protocol: validated.protocol,
    accounts: validated.accounts,
    runtimes: validated.runtimes,
    machines: validated.machines,
    active_workers: validated.active_workers,
  }));
}

/**
 * True when `next` has the same content digest as `existing` and `existing` is still
 * inside the refresh horizon through the next scheduled check. The horizon leaves
 * time before the stale threshold for collection and the GitHub write.
 */
export function shouldSkipUnchangedCapacitySnapshot(
  existing: CapacitySnapshotV1 | null,
  next: CapacitySnapshotV1,
  nowMs: number,
  force = false,
  nextCheckInMs = 0,
): boolean {
  if (force || existing === null) return false;
  if (capacitySnapshotContentDigest(existing) !== capacitySnapshotContentDigest(next)) return false;
  const ageMs = nowMs - Date.parse(existing.observed_at);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs + nextCheckInMs < CAPACITY_UNCHANGED_REFRESH_MS;
}

/**
 * Classify snapshot freshness at `nowMs`. Any snapshot older than 2 hours (`CAPACITY_STALE_MS`)
 * or with a future timestamp fails closed as `status: 'unknown'` with unknown account states
 * and offline/unknown machine availability.
 */
export function classifyCapacitySnapshot(
  snapshot: CapacitySnapshotV1,
  repository: string,
  issue: number,
  nowMs: number,
): CapacityReadResultV1 {
  const validated = decodeCapacitySnapshot(snapshot);
  const observedMs = Date.parse(validated.observed_at);
  const ageMs = nowMs - observedMs;
  const future = !Number.isFinite(ageMs) || ageMs < 0;
  const stale = future || ageMs > CAPACITY_STALE_MS;
  const reason = future
    ? 'snapshot observed_at is in the future'
    : stale
      ? 'snapshot older than 2 hours'
      : null;

  const effectiveSnapshot: CapacitySnapshotV1 = !stale
    ? validated
    : Object.freeze({
        ...validated,
        accounts: Object.freeze(validated.accounts.map(account => Object.freeze({
          ...account,
          state: 'unknown' as const,
          weekly_pace: null,
          five_hour: Object.freeze({
            ...account.five_hour,
            state: account.five_hour.state === 'absent' ? 'absent' as const : 'unknown' as const,
            pace: null,
          }),
        }))),
        machines: Object.freeze(validated.machines.map(machine => Object.freeze({
          ...machine,
          online: false,
          free_slots: null,
        }))),
      });

  return Object.freeze({
    protocol: CAPACITY_PROTOCOL,
    repository,
    issue,
    status: stale ? 'unknown' : 'fresh',
    stale,
    reason,
    read_at: new Date(nowMs).toISOString(),
    observed_at: validated.observed_at,
    age_ms: Number.isFinite(ageMs) ? ageMs : 0,
    snapshot: effectiveSnapshot,
  });
}

function formatAge(ageMs: number): string {
  const seconds = Math.floor(Math.abs(ageMs) / 1000);
  let text: string;
  if (seconds < 60) {
    text = `${seconds}s`;
  } else {
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) text = `${minutes}m`;
    else {
      const hours = Math.floor(minutes / 60);
      const rem = minutes % 60;
      text = rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
    }
  }
  return ageMs < 0 ? `${text} ahead` : `${text} ago`;
}

export function formatCapacityReadResult(result: CapacityReadResultV1): string {
  const header = result.stale
    ? `capacity: unknown (${result.reason}; observed ${result.observed_at}, ${formatAge(result.age_ms)}) [${result.repository}#${result.issue}]`
    : `capacity: fresh (observed ${result.observed_at}, ${formatAge(result.age_ms)}) [${result.repository}#${result.issue}]`;
  const lines = [header];
  for (const account of result.snapshot.accounts) {
    const weekly = account.weekly_used_percent === null
      ? 'weekly n/a'
      : `weekly ${account.weekly_used_percent}% used${account.weekly_pace === null ? '' : ` (pace ${account.weekly_pace > 0 ? '+' : ''}${account.weekly_pace})`}${account.weekly_resets_at === null ? '' : ` resets ${account.weekly_resets_at}`}`;
    const fiveHour = account.five_hour.state === 'absent'
      ? '5h absent'
      : `5h ${account.five_hour.state}${account.five_hour.used_percent === null ? '' : ` ${account.five_hour.used_percent}%`}`;
    lines.push(`account ${account.account} [${account.model_families.join(',')}]: ${account.state} | ${weekly} | ${fiveHour}`);
  }
  for (const runtime of result.snapshot.runtimes) {
    const auth = runtime.signed_in === null ? 'unknown' : runtime.signed_in ? 'signed_in' : 'signed_out';
    lines.push(`runtime ${runtime.id}: ${runtime.installed ? 'installed' : 'not_installed'}, ${auth}, models=[${runtime.models.join(', ')}]`);
  }
  for (const machine of result.snapshot.machines) {
    lines.push(`machine ${machine.alias}: ${machine.online ? 'online' : 'offline'}, runtimes=[${machine.runtimes.join(', ')}], free_slots=${machine.free_slots ?? 'unknown'}`);
  }
  if (result.snapshot.active_workers.length === 0) {
    lines.push('active_workers: none');
  } else {
    for (const worker of result.snapshot.active_workers) {
      lines.push(
        `worker ${worker.machine} space=${worker.space ?? 'none'} model=${worker.model ?? 'unknown'} issue=${worker.issue === null ? 'none' : `#${worker.issue}`} state=${worker.state} last_activity=${worker.last_activity_at ?? 'unknown'}`,
      );
    }
  }
  return lines.join('\n');
}

export function formatCapacityPublishResult(result: CapacityPublishResultV1): string {
  return `capacity publish: ${result.outcome} (${result.repository}#${result.issue}, observed ${result.observed_at}, digest ${result.content_sha256})`;
}
