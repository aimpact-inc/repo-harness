import { declareArchitectureAbsent, registerArchitecturePorts, type ArchitecturePorts } from '../../core/architecture/contracts';
import { installSelectionCommand, PLUGIN_IDS, UPDATE_COMMAND, type PluginId, type PluginSelection } from '../../core/skill-surface/plugin-manifest';
import { requireHome } from '../../effects/repo-harness-home';
import { enabledPlugins, installProfileStatePath, InstallStateError, readRecordedInstallState, type InstallProfile } from '../../effects/host-config/install-state';

/**
 * The recorded install selection as one process root reads it, once. No
 * install state is "not selected": a source checkout or a fresh HOME runs
 * core only until `rh install` records a selection.
 */
export type RecordedSelection =
  | { readonly status: 'recorded'; readonly selection: PluginSelection; readonly plugins: readonly PluginId[]; readonly profile: InstallProfile }
  | { readonly status: 'none' }
  | { readonly status: 'unreadable'; readonly error: InstallStateError };

/**
 * The selection read of a process root. It reads the install-state read model
 * only: the host-path check of the ownership surfaces runs in the installer
 * commands (install, update, doctor, status), not in a hook or command root.
 */
export function readRecordedSelection(env: NodeJS.ProcessEnv = process.env): RecordedSelection {
  // A root without an account home still starts (`--version`, `--help`); a command that needs the selection fails closed with this error.
  try {
    requireHome(env);
  } catch (error) {
    return { status: 'unreadable', error: new InstallStateError('install_state_home_missing', '', (error as Error).message) };
  }
  try {
    const state = readRecordedInstallState(env);
    return state === null ? { status: 'none' } : { status: 'recorded', selection: state.selection, plugins: enabledPlugins(state), profile: state.profile };
  } catch (error) {
    if (error instanceof InstallStateError) return { status: 'unreadable', error };
    throw error;
  }
}

/** The recorded profile; null when no state is recorded or it cannot be read. */
export function recordedProfile(selection: RecordedSelection): InstallProfile | null {
  return selection.status === 'recorded' ? selection.profile : null;
}

export function pluginSelected(selection: RecordedSelection, id: PluginId): boolean {
  return selection.status === 'recorded' && selection.plugins.includes(id);
}

/** The recorded plugins; an unreadable selection fails closed with its own error. */
export function recordedPlugins(selection: RecordedSelection): readonly PluginId[] {
  if (selection.status === 'unreadable') throw selection.error;
  return selection.status === 'recorded' ? selection.plugins : [];
}

/**
 * The command that adds `added` and keeps this selection: `update` grows `all`,
 * because an explicit list would end it. A list stays that list plus `added`;
 * with no recorded state, the default install.
 */
export function pluginRepair(added: PluginId, selection: PluginSelection | null): string {
  if (selection === null) return installSelectionCommand('all');
  if (selection === 'all') return UPDATE_COMMAND;
  return installSelectionCommand(PLUGIN_IDS.filter(id => selection.includes(id) || id === added));
}

function notSelectedMessage(selection: RecordedSelection, id: PluginId): string {
  return `the ${id} plugin is not selected; run: ${pluginRepair(id, selection.status === 'recorded' ? selection.selection : null)}`;
}

export type ArchitectureSelectionReport =
  | { readonly status: 'selected'; readonly message: '' }
  | { readonly status: 'not-selected' | 'unreadable'; readonly message: string };

/** The gate outcome with its reason; the shell gate (scripts/lib/architecture-plugin.sh) prints this. */
export function architectureSelectionReport(selection: RecordedSelection): ArchitectureSelectionReport {
  if (pluginSelected(selection, 'architecture')) return { status: 'selected', message: '' };
  if (selection.status === 'unreadable') return { status: 'unreadable', message: `the install selection cannot be read: ${selection.error.message}` };
  return { status: 'not-selected', message: notSelectedMessage(selection, 'architecture') };
}

/** A root that registers no architecture provider records why, so each port reports it. */
export function declareArchitectureSelection(selection: RecordedSelection): void {
  const report = architectureSelectionReport(selection);
  if (report.status === 'selected') return;
  declareArchitectureAbsent(report.status === 'unreadable' ? 'ARCHITECTURE_PROVIDER_UNAVAILABLE' : 'ARCHITECTURE_PLUGIN_NOT_SELECTED', report.message);
}

/**
 * The selection-checked loading of a process entry: `load` imports the
 * providers only for a selected plugin. The caller owns the import, so the
 * plugin edge stays in the entry.
 */
export async function registerSelectedArchitecturePorts(selection: RecordedSelection, load: () => Promise<Partial<ArchitecturePorts>>): Promise<void> {
  if (pluginSelected(selection, 'architecture')) registerArchitecturePorts(await load());
  else declareArchitectureSelection(selection);
}

/** The guard of each plugin command: it runs before any probe or write. */
export function assertPluginCommandSelected(selection: RecordedSelection, id: PluginId, command: string, env: NodeJS.ProcessEnv = process.env): void {
  if (pluginSelected(selection, id)) return;
  if (selection.status === 'unreadable') throw selection.error;
  throw new InstallStateError('install_plugin_unavailable', installProfileStatePath(env), `install_plugin_unavailable: rh ${command} needs the ${id} plugin: ${notSelectedMessage(selection, id)}`);
}
