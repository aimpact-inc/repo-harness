// Pure projection of one setup check build into the public setup snapshot.
// Callers supply already-read inputs; this module has no filesystem or process
// access. Machine-state text (check title, detail, command, hook mismatch
// event) passes through `publicAgentConfigText`. Package-owned text (catalog
// summaries, route ids and matchers) is public and is copied
// verbatim; the decoder still rejects a path-like value there.

import type { SetupNativeTools } from './native-tools';
import { publicAgentConfigText } from '../operator/agent-config';
import {
  SETUP_HOOK_EVENTS,
  SETUP_HOSTS,
  SETUP_PROJECTION,
  type SetupCheck,
  type SetupCheckStatus,
  type SetupHookEvent,
  type SetupHookMismatch,
  type SetupHookUsage,
  type SetupHost,
  type SetupHostFacts,
  type SetupHostSkillRoot,
  type SetupOtherSkill,
  type SetupOverallStatus,
  type SetupSkill,
  type SetupSnapshotV4,
  type SetupSummary,
} from './types';
import type { SkillProjectionRow } from '../skill-surface/projection-state';

export interface SetupRawCheck {
  readonly id: string;
  readonly title: string;
  readonly status: SetupCheckStatus;
  readonly detail: string;
}

/** One `StatusReport.targets` entry. */
export interface SetupRawAdapter {
  readonly id: string;
  readonly installed: boolean;
  readonly alreadyConfigured: boolean;
  readonly managedEntryCount: number;
  readonly expectedEntryCount: number;
  readonly projection?: {
    readonly status: 'consistent' | 'drift';
    readonly error?: string;
    readonly mismatches: readonly { readonly kind: SetupHookMismatch['kind']; readonly event: string; readonly routeId?: string; readonly field?: SetupHookMismatch['field'] }[];
  };
}

/** One catalog package: its summary and the hosts it supports. */
export interface SetupRawCatalogPackage {
  readonly summary: string;
  readonly hosts: readonly string[];
}

/** One host skill root as the collector read it. */
export interface SetupRawSkillRoot {
  readonly host: SetupHost;
  /** Entries in the standard global root; null when not inspectable. */
  readonly entries: readonly SetupOtherSkill[] | null;
}

/** One `ROUTES` entry. Route hosts can include hosts outside SETUP_HOSTS; the projection reads only SETUP_HOSTS. */
export interface SetupRawRoute {
  readonly event: string;
  readonly routeId: string;
  readonly matcher?: string;
  readonly hosts?: readonly string[];
}

export interface SetupProjectionInput {
  readonly collected_at: string;
  readonly setup_status: SetupOverallStatus;
  readonly summary: SetupSummary;
  readonly checks: readonly SetupRawCheck[];
  /** Check id -> command of the action the builder attached to it. */
  readonly check_commands: ReadonlyMap<string, string | undefined>;
  readonly adapters: readonly SetupRawAdapter[];
  readonly cli_versions: Partial<Record<SetupHost, string>>;
  readonly skill_rows: readonly SkillProjectionRow[];
  /** Catalog packages by name; null when the catalog is unreadable. */
  readonly skill_catalog: ReadonlyMap<string, SetupRawCatalogPackage> | null;
  /** One root per SETUP_HOSTS entry, in that order. */
  readonly skill_roots: readonly SetupRawSkillRoot[];
  readonly huacnlee_cargo?: SetupSnapshotV4['huacnlee_cargo'];
  readonly native_tools: SetupNativeTools;
  /** The install ledger selection; null when the ledger is missing or invalid. */
  readonly install_selection: 'all' | readonly string[] | null;
  readonly routes: readonly SetupRawRoute[];
  /** `summarizeHookUsage` output; null when the collector found no repository root. */
  readonly hook_usage: SetupHookUsage | null;
}

const redact = (text: string): string => publicAgentConfigText(text);
/** Package-owned text: verbatim, trimmed, null when absent. */
const packageText = (text: string | undefined): string | null =>
  (text === undefined || text.trim() === '' ? null : text.trim());

function hostFacts(host: SetupHost, input: SetupProjectionInput, checks: ReadonlyMap<string, SetupRawCheck>): SetupHostFacts {
  if (host === 'pi') {
    const check = checks.get('doctor.pi-path');
    return check === undefined
      ? { host, reported: false, adapter_check: null, detected: null, adapter: null, cli_version: null, package_check: null }
      : { host, reported: true, adapter_check: null, detected: check.status !== 'na', adapter: null, cli_version: input.cli_versions.pi ?? null,
        package_check: checks.get('doctor.pi-package')?.status ?? null };
  }
  const check = checks.get(`status.adapter.${host}`);
  const entry = input.adapters.find(adapter => adapter.id === host);
  if (check === undefined || entry === undefined) {
    return { host, reported: false, adapter_check: null, detected: null, adapter: null, cli_version: null };
  }
  const optedOut = host === 'antigravity' && check.status === 'na';
  const detected = entry.installed && !optedOut;
  return {
    host,
    reported: true,
    adapter_check: check.status,
    detected,
    adapter: detected
      ? {
        configured: entry.alreadyConfigured && entry.projection?.error === undefined,
        managed_entries: entry.managedEntryCount,
        expected_entries: entry.expectedEntryCount,
        projection: entry.projection?.status ?? null,
        projection_error: entry.projection?.error === undefined ? null : redact(entry.projection.error),
        mismatches: (entry.projection?.mismatches ?? []).map(mismatch => ({
          kind: mismatch.kind,
          event: redact(mismatch.event),
          route_id: mismatch.routeId ?? null,
          field: mismatch.field ?? null,
        })),
      }
      : null,
    cli_version: optedOut ? null : input.cli_versions[host] ?? null,
  };
}

function skills(input: SetupProjectionInput): SetupSkill[] {
  const byName = new Map<string, { -readonly [H in SetupHost]: SetupSkill['hosts'][H] }>();
  for (const row of input.skill_rows) {
    const hosts = byName.get(row.name) ?? { claude: null, codex: null, pi: null, antigravity: null };
    hosts[row.host] = { state: row.state, ok: row.ok };
    byName.set(row.name, hosts);
  }
  return [...byName].map(([name, hosts]) => {
    const entry = input.skill_catalog?.get(name);
    return { name, summary: packageText(entry?.summary), catalog_hosts: entry ? SETUP_HOSTS.filter(host => entry.hosts.includes(host)) : null, hosts };
  });
}

/** Directory identifiers, not prose or a synthetic redacted skill. */
function publicSkillName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) && redact(name) === name;
}

/**
 * Without a readable catalog no entry can be told apart from a repo-harness
 * skill, so no root is listed rather than listing managed skills as other.
 */
function skillRoots(input: SetupProjectionInput): SetupHostSkillRoot[] {
  const catalog = input.skill_catalog;
  if (catalog === null) return [];
  return input.skill_roots.map(({ host, entries }) => {
    if (entries === null) return { host, other_skills: null };
    const byName = new Map<string, SetupOtherSkill>();
    for (const entry of entries) {
      if (catalog.has(entry.name) || !publicSkillName(entry.name)) continue;
      const previous = byName.get(entry.name);
      byName.set(entry.name, { name: entry.name, source: previous && previous.source !== entry.source ? 'unknown' : entry.source });
    }
    return { host, other_skills: [...byName.keys()].sort().map(name => byName.get(name)!) };
  });
}

function hooks(routes: readonly SetupRawRoute[]): SetupHookEvent[] {
  return SETUP_HOOK_EVENTS
    .map(event => ({
      event,
      routes: routes.filter(route => route.event === event).map(route => ({
        route_id: route.routeId,
        matcher: route.matcher ?? null,
        hosts: SETUP_HOSTS.filter(host => route.hosts === undefined || route.hosts.includes(host)),
      })),
    }))
    .filter(event => event.routes.length > 0);
}

export function projectSetupSnapshot(input: SetupProjectionInput): SetupSnapshotV4 {
  const checks = new Map(input.checks.map(check => [check.id, check]));
  const problems: SetupCheck[] = [];
  for (const check of input.checks) {
    if (check.status === 'ok' || check.status === 'na') continue;
    const command = input.check_commands.get(check.id);
    problems.push({
      id: check.id,
      status: check.status,
      title: redact(check.title),
      detail: redact(check.detail),
      command: command === undefined || command.trim() === '' ? null : redact(command.trim()),
    });
  }
  return {
    projection_version: SETUP_PROJECTION,
    status: 'ready',
    reason: null,
    collected_at: input.collected_at,
    setup_status: input.setup_status,
    summary: { ...input.summary },
    checks: problems,
    hosts: SETUP_HOSTS.map(host => hostFacts(host, input, checks)),
    skills: skills(input),
    skill_roots: skillRoots(input),
    huacnlee_cargo: input.huacnlee_cargo ?? null,
    native_tools: input.native_tools,
    install_selection: input.install_selection === null || input.install_selection === 'all' ? input.install_selection : [...input.install_selection],
    hooks: hooks(input.routes),
    hook_usage: input.hook_usage,
  };
}
