// Public contracts for the agent settings (G6, G9): the `agents` section of
// `~/.repo-harness/config.json`, the installation probe the setup collector
// runs, and GET/POST /api/v1/settings/agents. The server and the browser use
// these decoders; each one rejects unknown fields.

export const AGENT_USES = ['review'] as const;
export type AgentUse = typeof AGENT_USES[number];

const RUNTIME_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const REVISION = /^(?:absent|sha256:[0-9a-f]{64})$/u;

/** The `agents` section. Absent means nothing is enabled. */
export interface AgentsConfigV1 {
  readonly enabled: readonly string[];
  readonly uses: { readonly review: readonly string[] };
}

export const EMPTY_AGENTS_CONFIG: AgentsConfigV1 = Object.freeze({
  enabled: Object.freeze([]),
  uses: Object.freeze({ review: Object.freeze([]) }),
});

/**
 * Where a runtime comes from. `default`: a runtime that repo-harness can start.
 */
export const AGENT_RUNTIME_GROUPS = ['default'] as const;
export type AgentRuntimeGroup = typeof AGENT_RUNTIME_GROUPS[number];

/**
 * The public installation reading. The probed command path and shadowed copies
 * are never published.
 */
export type AgentRuntimeInstallationV1 =
  | { readonly kind: 'available'; readonly via: 'executable'; readonly version: string | null }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | { readonly kind: 'probe_failed' };

export interface AgentRuntimeProbeEntryV1 {
  readonly id: string;
  readonly group: AgentRuntimeGroup;
  readonly installation: AgentRuntimeInstallationV1;
}

/** One probe cycle, written by the setup collector's probe child. */
export interface AgentRuntimeProbeV1 {
  readonly protocol: 1;
  readonly kind: 'agent_runtime_probe';
  readonly collected_at: string;
  readonly entries: readonly AgentRuntimeProbeEntryV1[];
}

export interface AgentRuntimeSettingsEntryV1 extends AgentRuntimeProbeEntryV1 {
  readonly review_supported: boolean;
}

export const AGENT_RUNTIMES_STATUSES = ['ready', 'stale', 'unavailable'] as const;
export type AgentRuntimesStatus = typeof AGENT_RUNTIMES_STATUSES[number];
export const AGENT_RUNTIMES_REASONS = ['collection_pending', 'probe_timeout', 'probe_failed', 'probe_invalid'] as const;
export type AgentRuntimesReason = typeof AGENT_RUNTIMES_REASONS[number];

/** The probe cache as the collector holds it: the last good probe, or why there is none. */
export type AgentRuntimesCacheV1 =
  | { readonly status: 'ready'; readonly probe: AgentRuntimeProbeV1 }
  | { readonly status: 'stale'; readonly reason: AgentRuntimesReason; readonly probe: AgentRuntimeProbeV1 }
  | { readonly status: 'unavailable'; readonly reason: AgentRuntimesReason };

/** GET /api/v1/settings/agents. */
export interface AgentsSettingsV2 {
  readonly protocol: 2;
  readonly kind: 'operator_agents_settings';
  readonly config: AgentsConfigV1 & { readonly revision: string };
  readonly runtimes: {
    readonly status: AgentRuntimesStatus;
    readonly reason: AgentRuntimesReason | null;
    readonly collected_at: string | null;
    readonly entries: readonly AgentRuntimeSettingsEntryV1[];
  };
}

/** One runtime's new state in a POST. `uses` replaces that runtime's uses. */
export interface AgentsSettingsChangeV1 {
  readonly runtime: string;
  readonly enabled: boolean;
  readonly uses: readonly AgentUse[];
}

/** POST /api/v1/settings/agents without `request_id`. */
export interface AgentsSettingsRequestV1 {
  readonly expected_revision: string;
  readonly changes: readonly AgentsSettingsChangeV1[];
}

/** POST success. `changed_keys` names the config keys whose value changed. */
export interface AgentsSettingsResultV1 {
  readonly config_revision: string;
  readonly changed_keys: readonly string[];
}

function invalid(code: string): never {
  throw new Error(code);
}

function object(value: unknown, keys: readonly string[], optional: readonly string[] = [], code = 'agents_settings_invalid'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(code);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!keys.includes(key) && !optional.includes(key)) invalid(code);
  for (const key of keys) if (!(key in record)) invalid(code);
  return record;
}

function text(value: unknown, code: string): string {
  return typeof value === 'string' ? value : invalid(code);
}

export function isAgentRuntimeId(value: unknown): value is string {
  return typeof value === 'string' && RUNTIME_ID.test(value);
}

function runtimeId(value: unknown, code: string): string {
  return isAgentRuntimeId(value) ? value : invalid(code);
}

/** A sorted list of distinct runtime ids. Sorted order keeps the config bytes, and so the revision, stable. */
function runtimeIds(value: unknown, code: string): readonly string[] {
  if (!Array.isArray(value)) invalid(code);
  const ids = value.map(item => runtimeId(item, code));
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) invalid(code);
  return ids;
}

export function decodeAgentsConfig(value: unknown): AgentsConfigV1 {
  const code = 'agents_config_invalid';
  const record = object(value, ['enabled', 'uses'], [], code);
  const enabled = runtimeIds(record.enabled, code);
  const uses = object(record.uses, ['review'], [], code);
  const review = runtimeIds(uses.review, code);
  if (review.some(id => !enabled.includes(id))) invalid(code);
  return { enabled, uses: { review } };
}

/** The one read of the `agents` section of the global configuration. A section of an older release names the update that migrates it. */
export function readAgentsSection(config: Readonly<Record<string, unknown>>): AgentsConfigV1 {
  if (config.agents === undefined) return EMPTY_AGENTS_CONFIG;
  try {
    return decodeAgentsConfig(config.agents);
  } catch (error) {
    throw new Error('The agents section is invalid. Run rh update to migrate retired docs settings.', { cause: error });
  }
}

/** Only rh update admits the retired docs host fields. Reject incomplete or malformed sections before removing anything. */
export function migrateDocsHostSettings(value: unknown): AgentsConfigV1 | null {
  const code = 'agents_config_invalid';
  const record = object(value, ['enabled', 'uses'], ['default_docs'], code);
  if (!Object.hasOwn(record, 'default_docs')) {
    decodeAgentsConfig(value);
    return null;
  }
  const uses = object(record.uses, ['docs', 'review'], [], code);
  const next = decodeAgentsConfig({ enabled: record.enabled, uses: { review: uses.review } });
  const docs = runtimeIds(uses.docs, code);
  if (docs.some(id => !next.enabled.includes(id))) invalid(code);
  if (record.default_docs !== null && !docs.includes(runtimeId(record.default_docs, code))) invalid(code);
  return next;
}

function decodeInstallation(value: unknown): AgentRuntimeInstallationV1 {
  const code = 'agent_runtime_probe_invalid';
  const kind = object(value, ['kind'], ['via', 'version', 'reason'], code).kind;
  switch (kind) {
    case 'available': {
      const record = object(value, ['kind', 'via', 'version'], [], code);
      if (record.via !== 'executable') invalid(code);
      return { kind, via: record.via, version: record.version === null ? null : text(record.version, code) };
    }
    case 'unsupported':
      return { kind, reason: text(object(value, ['kind', 'reason'], [], code).reason, code) };
    case 'not_found':
    case 'probe_failed':
      object(value, ['kind'], [], code);
      return { kind };
    default:
      return invalid(code);
  }
}

function decodeProbeEntry(value: unknown, extra: readonly string[] = []): AgentRuntimeProbeEntryV1 & Record<string, unknown> {
  const code = 'agent_runtime_probe_invalid';
  const record = object(value, ['id', 'group', 'installation', ...extra], [], code);
  if (!AGENT_RUNTIME_GROUPS.includes(record.group as AgentRuntimeGroup)) invalid(code);
  return { ...record, id: runtimeId(record.id, code), group: record.group as AgentRuntimeGroup, installation: decodeInstallation(record.installation) };
}

function distinctIds(entries: readonly { readonly id: string }[], code: string): void {
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) invalid(code);
}

export function decodeAgentRuntimeProbe(value: unknown): AgentRuntimeProbeV1 {
  const code = 'agent_runtime_probe_invalid';
  const record = object(value, ['protocol', 'kind', 'collected_at', 'entries'], [], code);
  if (record.protocol !== 1 || record.kind !== 'agent_runtime_probe' || !Array.isArray(record.entries)) invalid(code);
  const entries = record.entries.map(entry => {
    const { id, group, installation } = decodeProbeEntry(entry);
    return { id, group, installation };
  });
  distinctIds(entries, code);
  return { protocol: 1, kind: 'agent_runtime_probe', collected_at: text(record.collected_at, code), entries };
}

export function decodeAgentsSettings(value: unknown): AgentsSettingsV2 {
  const code = 'agents_settings_invalid';
  const record = object(value, ['protocol', 'kind', 'config', 'runtimes'], [], code);
  if (record.protocol !== 2 || record.kind !== 'operator_agents_settings') invalid(code);
  const config = object(record.config, ['revision', 'enabled', 'uses'], [], code);
  const revision = text(config.revision, code);
  if (!REVISION.test(revision)) invalid(code);
  const { revision: _revision, ...section } = config;
  const runtimes = object(record.runtimes, ['status', 'reason', 'collected_at', 'entries'], [], code);
  if (!AGENT_RUNTIMES_STATUSES.includes(runtimes.status as AgentRuntimesStatus)) invalid(code);
  if (runtimes.reason !== null && !AGENT_RUNTIMES_REASONS.includes(runtimes.reason as AgentRuntimesReason)) invalid(code);
  if ((runtimes.status === 'ready') !== (runtimes.reason === null)) invalid(code);
  if (runtimes.collected_at !== null && typeof runtimes.collected_at !== 'string') invalid(code);
  if (!Array.isArray(runtimes.entries)) invalid(code);
  const entries = runtimes.entries.map((entry) => {
    const decoded = decodeProbeEntry(entry, ['review_supported']);
    if (typeof decoded.review_supported !== 'boolean') invalid(code);
    return { id: decoded.id, group: decoded.group, installation: decoded.installation, review_supported: decoded.review_supported };
  });
  distinctIds(entries, code);
  return {
    protocol: 2,
    kind: 'operator_agents_settings',
    config: { revision, ...decodeAgentsConfig(section) },
    runtimes: {
      status: runtimes.status as AgentRuntimesStatus,
      reason: runtimes.reason as AgentRuntimesReason | null,
      collected_at: runtimes.collected_at as string | null,
      entries,
    },
  };
}

/** The closed POST body without `request_id`. A runtime may appear in one change only. */
export function decodeAgentsSettingsRequest(fields: Readonly<Record<string, unknown>>): AgentsSettingsRequestV1 {
  const code = 'agents_settings_request_invalid';
  const record = object(fields, ['expected_revision', 'changes'], [], code);
  const expected = text(record.expected_revision, code);
  if (!REVISION.test(expected) || !Array.isArray(record.changes)) invalid(code);
  const changes = record.changes.map((value) => {
    const change = object(value, ['runtime', 'enabled', 'uses'], [], code);
    if (typeof change.enabled !== 'boolean' || !Array.isArray(change.uses)) invalid(code);
    const uses = change.uses.map(use => (AGENT_USES.includes(use as AgentUse) ? use as AgentUse : invalid(code)));
    if (new Set(uses).size !== uses.length) invalid(code);
    return { runtime: runtimeId(change.runtime, code), enabled: change.enabled, uses };
  });
  if (new Set(changes.map(change => change.runtime)).size !== changes.length) invalid(code);
  return { expected_revision: expected, changes };
}

export function decodeAgentsSettingsResult(value: unknown): AgentsSettingsResultV1 {
  const code = 'agents_settings_result_invalid';
  const record = object(value, ['config_revision', 'changed_keys'], [], code);
  const revision = text(record.config_revision, code);
  if (!REVISION.test(revision) || !Array.isArray(record.changed_keys)) invalid(code);
  return { config_revision: revision, changed_keys: record.changed_keys.map(key => text(key, code)) };
}
