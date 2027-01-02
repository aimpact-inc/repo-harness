import { FileSyntaxError, parseJsonText } from '../../core/evidence/file-syntax';
import { existsSync, readFileSync } from 'fs';
import { requireHome } from '../repo-harness-home';
import { join } from 'path';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { isRecord } from '../../core/evidence/is-record';
import { beforeUpgradeFloor, STALE_RECORD_REPAIR, upgradeFloorRefusal } from '../../core/host-config/upgrade-floor';
import {
  INSTALL_PROFILES,
  isInstallProfile,
  isPluginId,
  isRetiredPluginId,
  PLUGIN_IDS,
  type InstallProfile,
  type PluginId,
  type PluginSelection,
} from '../../core/skill-surface/plugin-manifest';

/**
 * The install-state read model: the state path, the protocol, the plugins and
 * the selection. It has no package-asset and no host-path dependency, so both
 * hook processes and effects can read the recorded selection and host profile.
 * The installer (install-profile.ts) builds on this parser. Host path ownership
 * lives in the host-config ledger's path records, not here.
 */

export const INSTALL_STATE_PROTOCOL = 5 as const;

export { INSTALL_PROFILES, isInstallProfile, type InstallProfile };

/** The fixed plugin set of the cloud profile: plugins that need only `gh`, `git`, Bun and the CLI. Sorted. */
export const CLOUD_PROFILE_PLUGINS = ['architecture', 'product'] as const satisfies readonly PluginId[];

/** The one parser of `--profile`. */
export function parseInstallProfile(value: string): InstallProfile {
  if (!isInstallProfile(value)) throw new Error(`unknown install profile ${JSON.stringify(value)}; expected one of ${INSTALL_PROFILES.join(', ')}`);
  return value;
}

export interface InstalledPlugin {
  readonly id: PluginId;
  readonly version: string;
}

export interface RecordedInstallState {
  readonly protocol: typeof INSTALL_STATE_PROTOCOL;
  /** Core records only its version. The package manifest owns the plugin-to-surface map. */
  readonly core: { readonly version: string };
  /** Enabled plugins only: sorted, unique. Absence means disabled. */
  readonly plugins: readonly InstalledPlugin[];
  /** How the plugin set was chosen. An explicit list equals the plugin ids; `all` holds any subset. */
  readonly selection: PluginSelection;
  /**
   * Written by every install. A protocol 5 state from a release before the
   * cloud profile has no key, and only the local profile existed then. The
   * key does not bump the protocol: parents and candidates from 0.35.2 on
   * read and hand off the same protocol 5 file, and they ignore it.
   */
  readonly profile: InstallProfile;
  readonly transaction_id: string;
  readonly applied_at: string;
  readonly previous: RecordedInstallSnapshot | null;
}

export type RecordedInstallSnapshot = Omit<RecordedInstallState, 'previous'>;

export type InstallStateErrorCode =
  | 'install_state_missing'
  | 'install_state_home_missing'
  | 'install_state_protocol_retired'
  | 'install_state_invalid'
  | 'install_plugin_unavailable';

/** Typed failure of the install state or of a requested selection. Nothing is written before it is thrown. */
export class InstallStateError extends Error {
  constructor(readonly code: InstallStateErrorCode, readonly path: string, message: string) {
    super(message);
    this.name = 'InstallStateError';
  }
}

/** The install state's name in `~/.repo-harness`. */
export const INSTALL_STATE_FILE = 'install-state.json';

export function installProfileStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(requireHome(env), '.repo-harness', INSTALL_STATE_FILE);
}

export function enabledPlugins(state: Pick<RecordedInstallState, 'plugins'>): readonly PluginId[] {
  return state.plugins.map(plugin => plugin.id);
}

function retiredInstallState(path: string, evidence: string): InstallStateError {
  return new InstallStateError('install_state_protocol_retired', path, upgradeFloorRefusal(evidence, PACKAGE_VERSION));
}

function invalidInstallState(path: string, detail: string): InstallStateError {
  return new InstallStateError('install_state_invalid', path, `install state ${detail}; inspect: rh install --state: ${path}`);
}

/** A package version; the floor check orders it, so any other text is an invalid state. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u;

function parsePlugins(raw: unknown, coreVersion: string, path: string): readonly InstalledPlugin[] {
  if (!Array.isArray(raw)) throw invalidInstallState(path, 'has no plugins array');
  const plugins: InstalledPlugin[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== 'id,version') throw invalidInstallState(path, 'has a malformed plugin entry');
    const retired = isRetiredPluginId(entry.id);
    if (!isPluginId(entry.id) && !retired) {
      throw new InstallStateError('install_state_invalid', path, `install state names unknown plugin ${JSON.stringify(entry.id)}; expected one of ${PLUGIN_IDS.join(', ')}: ${path}`);
    }
    // Plugin versions equal the core version until plugins ship separately (#1287 step 4).
    if (entry.version !== coreVersion) throw invalidInstallState(path, `records plugin ${entry.id} at version ${String(entry.version)}, not ${coreVersion}`);
    if (!retired) plugins.push({ id: entry.id as PluginId, version: entry.version });
  }
  const ids = plugins.map(plugin => plugin.id);
  if (ids.join(',') !== PLUGIN_IDS.filter(id => ids.includes(id)).join(',')) throw invalidInstallState(path, 'plugins are not sorted and unique');
  return plugins;
}

/** `all`, or the explicit list, which must equal the recorded plugin ids after dropping retired ids. Nothing is inferred from the plugin entries. */
function parseSelection(raw: unknown, ids: readonly PluginId[], path: string, label: string): PluginSelection {
  if (raw === 'all') return 'all';
  if (!Array.isArray(raw) || !raw.every(entry => isPluginId(entry) || isRetiredPluginId(entry))) {
    throw invalidInstallState(path, `${label} has no valid selection ("all" or a list of plugin ids)`);
  }
  const active = raw.filter(isPluginId);
  if (active.join(',') !== ids.join(',')) {
    throw invalidInstallState(path, `${label} selection ${JSON.stringify(raw)} does not equal its plugins ${JSON.stringify(ids)}`);
  }
  return ids;
}

function parseSnapshot(raw: unknown, path: string, label: string): RecordedInstallSnapshot {
  if (!isRecord(raw)) throw invalidInstallState(path, `${label} is not an object`);
  if (typeof raw.protocol === 'number' && raw.protocol >= 1 && raw.protocol < INSTALL_STATE_PROTOCOL) {
    throw retiredInstallState(path, `install state ${path} is protocol ${raw.protocol}`);
  }
  if (raw.protocol !== INSTALL_STATE_PROTOCOL) throw invalidInstallState(path, `${label} has unsupported protocol ${String(raw.protocol)}`);
  if (!isRecord(raw.core) || Object.keys(raw.core).join(',') !== 'version' || typeof raw.core.version !== 'string' || !RELEASE_VERSION.test(raw.core.version)) {
    throw invalidInstallState(path, `${label} has an invalid core version`);
  }
  const plugins = parsePlugins(raw.plugins, raw.core.version, path);
  const selection = parseSelection(raw.selection, plugins.map(plugin => plugin.id), path, label);
  if (typeof raw.transaction_id !== 'string' || typeof raw.applied_at !== 'string') throw invalidInstallState(path, `${label} has invalid metadata`);
  // A state without the key predates the cloud profile.
  const profile = 'profile' in raw ? raw.profile : 'local';
  if (!isInstallProfile(profile)) throw invalidInstallState(path, `${label} has no valid profile (${INSTALL_PROFILES.join(' or ')})`);
  return {
    protocol: INSTALL_STATE_PROTOCOL,
    core: { version: raw.core.version },
    plugins,
    selection,
    profile,
    transaction_id: raw.transaction_id,
    applied_at: raw.applied_at,
  };
}

function previousOf(raw: unknown, path: string): Record<string, unknown> | null {
  const previousRaw = isRecord(raw) ? raw.previous : undefined;
  if (previousRaw === null) return null;
  if (!isRecord(previousRaw) || 'previous' in previousRaw) throw invalidInstallState(path, 'has an invalid previous state');
  return previousRaw;
}

/**
 * The strict protocol 5 reader. A state from before the direct-upgrade floor
 * fails closed with `install_state_protocol_retired`. The previous state only
 * records a switch, so its version is no evidence.
 */
export function parseRecordedInstallState(raw: unknown, path: string): RecordedInstallState {
  const current = parseSnapshot(raw, path, 'state');
  if (beforeUpgradeFloor(current.core.version)) {
    const refusal = upgradeFloorRefusal(`install state ${path} records version ${current.core.version}`, PACKAGE_VERSION);
    throw new InstallStateError('install_state_protocol_retired', path, `${refusal} ${STALE_RECORD_REPAIR}`);
  }
  const previous = previousOf(raw, path);
  return { ...current, previous: previous === null ? null : parseSnapshot(previous, path, 'previous state') };
}

/** The raw JSON of a state file, such as a transaction's backup of it. */
export function readInstallStateJson(path: string): unknown {
  let text: string;
  try { text = readFileSync(path, 'utf-8'); } catch (error) { throw invalidInstallState(path, `cannot be read (${(error as Error).message})`); }
  try { return parseJsonText(text, path); } catch (error) {
    if (!(error instanceof FileSyntaxError)) throw error;
    throw invalidInstallState(path, 'is not valid JSON');
  }
}

/** The raw JSON of the state file, or undefined when it is absent. */
export function readRawInstallState(env: NodeJS.ProcessEnv = process.env): unknown {
  const path = installProfileStatePath(env);
  return existsSync(path) ? readInstallStateJson(path) : undefined;
}

/** The recorded state at the HOME of `env`, or null when the file is absent. */
export function readRecordedInstallState(env: NodeJS.ProcessEnv = process.env): RecordedInstallState | null {
  const raw = readRawInstallState(env);
  return raw === undefined ? null : parseRecordedInstallState(raw, installProfileStatePath(env));
}

/** The recorded host profile at the HOME of `env`, defaulting to `local` when no install state exists. */
export function readRecordedInstallProfile(env: NodeJS.ProcessEnv = process.env): InstallProfile {
  return readRecordedInstallState(env)?.profile ?? 'local';
}
