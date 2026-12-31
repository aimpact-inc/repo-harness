import { resolveUserConfigFile } from "../../../effects/host-config/gate";
import { bunGlobalPackageRoot } from "../../installer/skill-projection";
import { revertItem } from '../../installer/uninstall';
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from "fs";
import { join } from "path";
import { HOST_RULES_SELECTORS, markedBlockLayout } from "../../../core/host-config/marked-block";
import { globalContextPath, type GlobalContextRefreshPlan } from "../../installer/global-context";
import { CLI_NAME, namesRetiredCli, RETIRED_CLI_NAME } from "../../../core/skill-surface/cli-name";
import { shellQuote } from "../../../core/shell-quote";
import type { InstallTargetSpec } from "../install";
import { formatRetiredWazaHostSurfaceEntry, retireAgentFleet, retirePluginSkills, retireWazaHostSurfaces } from "../../installer/install-profile";
import { homeDir, hostIds } from './shared';
import type { GlobalRuntimeStep } from './types';

export const RETIRED_CLI_LINK_STEP = `retire the ${RETIRED_CLI_NAME} command link`;
export const RETIRED_CLI_REFERENCES_STEP = `find ${RETIRED_CLI_NAME} command calls in user files`;

/**
 * Bun keeps the bin launcher of a name that the new package version no longer declares, and that
 * launcher runs the new package. Update removes only what an exact proof shows as the package's:
 * a symlink whose realpath equals the installed CLI entry. Every other file at the launcher paths,
 * the Windows .exe/.bunx pair included, gets a notice with its removal command and no change.
 */
export function retireCliLink(env: NodeJS.ProcessEnv): GlobalRuntimeStep {
  const step = RETIRED_CLI_LINK_STEP;
  const bin = join(env.BUN_INSTALL ?? join(homeDir(env), '.bun'), 'bin');
  const link = join(bin, RETIRED_CLI_NAME);
  const windows = [`${RETIRED_CLI_NAME}.exe`, `${RETIRED_CLI_NAME}.bunx`].map(name => join(bin, name))
    .filter(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  const linkStat = lstatSync(link, { throwIfNoEntry: false });
  if (!linkStat && windows.length === 0) return { step, status: 'skipped', detail: 'No retired command launcher.' };
  const details: string[] = [];
  if (linkStat) {
    const packageRoot = bunGlobalPackageRoot(env);
    const entry = packageRoot === null ? null : join(packageRoot, 'src', 'cli', 'index.ts');
    let proved = false;
    try { proved = linkStat.isSymbolicLink() && entry !== null && realpathSync(link) === realpathSync(entry); } catch { /* A dangling link or a missing entry is no proof. */ }
    if (!proved) details.push(`${link} is not proved to be this package's launcher; it stays. Remove it by hand when you do not need it: rm ${shellQuote(link)}.`);
    else {
      try {
        unlinkSync(link);
        details.push(`Removed ${link}.`);
      } catch (error) {
        details.push(`${link} could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}); it stays. Remove it by hand: rm ${shellQuote(link)}.`);
      }
    }
  }
  // Bun on Windows writes a .exe launcher and a .bunx record. No exact proof exists for them, so they stay.
  if (windows.length > 0) {
    details.push(`${windows.join(', ')} stays: update does not remove Windows launchers. Remove them in PowerShell: Remove-Item -LiteralPath ${windows.map(path => `'${path.replaceAll("'", "''")}'`).join(', ')}.`);
  }
  return { step, status: 'ok', detail: `${details.join(' ')} The command is ${CLI_NAME}.` };
}

/** Update rewrites only the files that it manages; a user-owned call of the retired command gets a notice. */
export function findRetiredCliCalls(env: NodeJS.ProcessEnv, target: InstallTargetSpec, globalRules: GlobalContextRefreshPlan): GlobalRuntimeStep {
  const step = RETIRED_CLI_REFERENCES_STEP;
  const home = homeDir(env);
  const piRules = globalContextPath(home, 'pi');
  const files = [
    ...globalRules.files.map(file => file.path),
    ...(hostIds(target).includes('claude') ? [join(home, '.claude', 'settings.json')] : []),
  ];
  const unread: string[] = [];
  const calls = files.flatMap((path) => {
    let text: string;
    try {
      if (path === piRules) resolveUserConfigFile(env, path);
      if (!existsSync(path)) return [];
      text = readFileSync(path, 'utf8');
    } catch (error) {
      unread.push(`${path} (${(error as NodeJS.ErrnoException).code ?? 'unreadable'})`);
      return [];
    }
    // Mask only managed ranges. Preserve line numbers for the user's calls.
    if (globalRules.files.some(file => file.path === path && file.outcome !== 'skipped')) {
      for (const selector of HOST_RULES_SELECTORS) {
        const layout = markedBlockLayout(text, selector);
        if (layout.kind !== 'balanced') continue;
        text = text.slice(0, layout.start) + text.slice(layout.start, layout.end).replace(/[^\n]/g, '') + text.slice(layout.end);
      }
    }
    return text.split('\n').flatMap((line, index) => {
      return namesRetiredCli(line) ? [`${path}:${index + 1}`] : [];
    });
  });
  const notRead = unread.length > 0 ? ` Not read: ${unread.join(', ')}.` : '';
  if (calls.length === 0) return { step, status: 'skipped', detail: `No user file names ${RETIRED_CLI_NAME}.${notRead}` };
  return {
    step, status: 'ok',
    detail: `${calls.length} line(s) in files that you own name ${RETIRED_CLI_NAME}; update does not change them. Change each line that calls it to ${CLI_NAME}: ${calls.join(', ')}.${notRead}`,
  };
}
export const RETIRED_AGENT_FLEET_STEP = 'retire former fleet agents';
export function retireFleet(env: NodeJS.ProcessEnv, transaction: string): GlobalRuntimeStep | null {
  const step = RETIRED_AGENT_FLEET_STEP;
  try {
    const entries = retireAgentFleet(env, transaction);
    if (!entries.length) return null;
    const detail = entries.map(entry => {
      if (entry.action === 'kept_edited') {
        return `${entry.path}: ${revertItem(entry).reason}${entry.vault ? '' : '. Ownership record released'}.`;
      }
      const action = entry.action === 'restored' ? 'restored the original from the vault'
        : entry.action === 'removed' ? 'removed the unchanged managed file' : 'released the ownership record';
      return `${entry.path}: ${action}.`;
    }).join(' ');
    return { step, status: 'ok', detail };
  } catch (error) {
    return { step, status: 'failed', detail: (error as Error).message };
  }
}
export const RETIRED_PLUGIN_SKILLS_STEP = 'retire skills of removed plugins';
export function retirePluginSkillsStep(env: NodeJS.ProcessEnv, transaction: string): GlobalRuntimeStep | null {
  const step = RETIRED_PLUGIN_SKILLS_STEP;
  try {
    const entries = retirePluginSkills(env, transaction);
    if (!entries.length) return null;
    const detail = entries.map(entry => {
      if (entry.action === 'kept_edited') return `${entry.path}: kept, because it is not the copy that rh wrote. rh no longer ships this skill. Delete the copy if you do not need it.`;
      return `${entry.path}: ${entry.action === 'removed' ? 'removed' : 'already absent, released the ownership record'}.`;
    }).join(' ');
    return { step, status: 'ok', detail };
  } catch (error) {
    return { step, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}
export const RETIRED_WAZA_HOST_SURFACES_STEP = 'retire Waza host surfaces';

export function retireWazaHostSurfacesStep(env: NodeJS.ProcessEnv, transaction: string, target: InstallTargetSpec): GlobalRuntimeStep | null {
  const step = RETIRED_WAZA_HOST_SURFACES_STEP;
  try {
    const entries = retireWazaHostSurfaces(env, transaction, target);
    if (!entries.length) return null;
    const detail = entries.map(formatRetiredWazaHostSurfaceEntry).join('; ');
    return { step, status: 'ok', detail };
  } catch (error) {
    return { step, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}
