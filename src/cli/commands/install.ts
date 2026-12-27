import { runUserUninstall } from '../installer/uninstall';
/**
 * `rh install|uninstall --target codex|claude|both --location global`
 *
 * Resolves --target to AgentTarget list for install. Uninstall restores
 * owned user configuration. Idempotent: re-run with no diff returns
 * `action: 'unchanged'` or `action: 'not-found'` (verified by
 * tests/cli/install.test.ts).
 *
 * Target/location matrix:
 *   - codex + global → writes ~/.codex/hooks.json
 *   - claude + global → writes ~/.claude/settings.json
 *   - both + global   → codex + claude
 */

import { existsSync, readFileSync } from 'fs';
import type { DefaultTargetId, InstallOptions, Location, TargetId } from '../installer/types';
import { globalRuntimeContextHosts, preflightGlobalContextRefresh, type ReportLanguageFlag } from '../installer/global-context';
import { retireUserExcludesBlock, writeRepositoryExcludes } from '../installer/repository-excludes';
import { PACKAGE_ROOT } from '../installer/package-root';
import { hasRecordedAntigravityState, recordedAntigravityHooks, planAntigravityRules } from '../installer/targets/antigravity';
import { ALL_TARGETS, getTarget, listTargetIds } from '../installer/targets/registry';
import { planReleasedHookAdoption } from '../installer/released-hook-adoption';
import { planFile } from '../../core/host-config/plan';
import { NO_OVERRIDES, formatOverride, parseOverride, unmatchedOverrides, type OverrideSelection } from '../../core/host-config/override';
import type { FragmentRecord, SkippedOverride } from '../../core/host-config/types';
import { openHostConfigGate, resolveUserConfigFile, type HostConfigFileChange, type HostConfigGate } from '../../effects/host-config/gate';
import { hostConfigPaths, resolveHostPath } from '../../effects/host-config/store';
import { requireHome } from '../../effects/repo-harness-home';

export { hasRecordedAntigravityState, recordedAntigravityHooks };

export type InstallTargetSpec = DefaultTargetId | 'both';
export type AdapterTargetSpec = TargetId | 'both';

export interface InstallCommandOptions {
  target: AdapterTargetSpec;
  location: Location;
  overrides?: OverrideSelection;
  reportLanguage?: ReportLanguageFlag;
  updateMode?: boolean;
  hooks?: boolean;
  transaction?: string;
  syncSkill?: boolean;
  platform?: NodeJS.Platform;
}

export interface UninstallCommandOptions {
  target: AdapterTargetSpec;
  location: Location;
  dryRun?: boolean;
  withTools?: boolean;
  withRepositories?: boolean;
}

export interface InstallCommandResult {
  exitCode: number;
  lines: string[];
}

function resolveTargets(spec: AdapterTargetSpec) {
  if (spec === 'both') return [...ALL_TARGETS];
  const t = getTarget(spec);
  if (!t) {
    throw new Error(
      `rh install: unknown --target "${spec}" (known: ${listTargetIds().join(', ')}, both, antigravity)`,
    );
  }
  return [t];
}

export function runInstall(opts: InstallCommandOptions): InstallCommandResult {
  if (opts.location !== 'global') {
    return { exitCode: 2, lines: [`rh install: invalid --location "${opts.location}" (expected: global)`] };
  }
  const targets = resolveTargets(opts.target);
  const lines: string[] = [];
  let exitCode = 0;

  for (const target of targets) {
    try {
      const result = target.install(opts.location, {
        overrides: opts.overrides ?? NO_OVERRIDES,
        reportLanguage: opts.reportLanguage,
        updateMode: opts.updateMode,
        hooks: opts.hooks,
        transaction: opts.transaction,
        syncSkill: opts.syncSkill,
        platform: opts.platform,
      });
      for (const file of result.files) {
        lines.push(`[${target.id}] ${file.action}: ${file.detail ?? file.path}`);
      }
      for (const note of result.notes ?? []) {
        lines.push(`[${target.id}] note: ${note}`);
      }
    } catch (err) {
      lines.push(`[${target.id}] error: ${(err as Error).message}`);
      if (exitCode === 0) exitCode = 1;
    }
  }

  return { exitCode, lines };
}

/** Parses each `--override` once and resolves its path with the user's links followed. */
export function resolveOverrides(raw: readonly string[], env: NodeJS.ProcessEnv): OverrideSelection {
  if (!raw.length) return NO_OVERRIDES;
  const paths = hostConfigPaths(env);
  return raw.map(parseOverride).map((entry) => ({ path: resolveUserConfigFile(env, entry.path, paths), selector: entry.selector }));
}

/** The host-config changes of each target that the run installs; null `spec` when the run installs no host adapters. */
function targetChanges(spec: AdapterTargetSpec | null, opts: InstallOptions, env: NodeJS.ProcessEnv) {
  return (spec === null ? [] : resolveTargets(spec)).map((target) => ({
    target,
    changes: () => target.hostConfigChanges?.('global', opts, env) ?? null,
  }));
}

/**
 * Refuses, before any write, an override that no request of the run carries:
 * no writer of this run builds the fragment, or its writer takes no selection
 * yet. The check builds the same requests that the install applies.
 */
export function assertOverridesCarried(spec: InstallTargetSpec | null, overrides: OverrideSelection, env: NodeJS.ProcessEnv): void {
  if (!overrides.length) return;
  const paths = hostConfigPaths(env);
  const offered = targetChanges(spec, { overrides }, env).flatMap(({ changes }) => changes() ?? [])
    .map((change) => ({ path: resolveHostPath(paths, change.path), selectors: change.fragments.map((fragment) => fragment.selector) }));
  const missing = unmatchedOverrides(overrides, offered);
  if (missing.length) {
    throw new Error(`--override: no host-config write of this run can take ${missing.map(formatOverride).join(', ')}; check the path, the selector, --target and --no-hooks`);
  }
}

export interface HostConfigPreviewItem {
  readonly path: string;
  readonly selector: string;
  readonly action: 'replace-edited' | 'remove-edited' | 'add' | 'refresh' | 'override' | 'create' | 'update' | 'remove' | 'record' | 'mark-external-change' | SkippedOverride['code'];
}

export interface HostConfigPreview {
  readonly items: readonly HostConfigPreviewItem[];
  /** A target whose items are not listed, and why. */
  readonly unplanned: readonly { readonly target: TargetId; readonly reason: string }[];
  /** Host-config writers of the run whose items no dry run lists yet, so the list is not taken as complete. */
  readonly notListed: readonly string[];
}

export function previewRuntimeBlocks(target: InstallTargetSpec, piSelected: boolean, env: NodeJS.ProcessEnv,
  update: boolean, flag?: ReportLanguageFlag): HostConfigPreviewItem[] {
  const items: HostConfigPreviewItem[] = [];
  const plan = preflightGlobalContextRefresh(PACKAGE_ROOT, requireHome(env), globalRuntimeContextHosts(target, piSelected), flag, update);
  const antigravity = update && target === 'both' && hasRecordedAntigravityState(env)
    ? planAntigravityRules(env, { updateMode: true, reportLanguage: flag }) : null;
  const seen = new Set<string>();
  for (const file of [...plan.files, ...(antigravity?.files ?? [])]) {
    if (!file.synced?.editedSelectors.length) continue;
    const path = resolveUserConfigFile(env, file.path);
    if (seen.has(path)) continue;
    for (const selector of file.synced.editedSelectors) items.push({ path, selector, action: 'replace-edited' });
    seen.add(path);
  }
  const replaced: string[] = [];
  const repositories = writeRepositoryExcludes(env, replaced);
  for (const path of replaced) items.push({ path, selector: 'runtime-state', action: 'replace-edited' });
  if (update) {
    const removed: string[] = [];
    retireUserExcludesBlock(env, repositories, removed);
    for (const path of removed) items.push({ path, selector: 'runtime-state', action: 'remove-edited' });
  }
  return items;
}

/** The records that the install plans against: the ledger, or for an unrecorded hook file the adoption that the install runs first. */
function previewRecords(gate: HostConfigGate, env: NodeJS.ProcessEnv, requested: string, path: string, migrate: boolean): readonly FragmentRecord[] {
  const recorded = gate.recorded(requested);
  if (recorded.length || !migrate) return recorded;
  const adoption = planReleasedHookAdoption(env, [requested])[0]?.adoption;
  return (adoption?.fragments ?? []).map((fragment) => ({ file: path, ...fragment }));
}

function previewFile(gate: HostConfigGate, env: NodeJS.ProcessEnv, change: HostConfigFileChange, migrate: boolean): HostConfigPreviewItem[] {
  const path = resolveUserConfigFile(env, change.path);
  const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const plan = planFile(path, content, change.fragments, previewRecords(gate, env, change.path, path, migrate));
  return [
    ...plan.fragments.filter((fragment) => fragment.edit.removed !== fragment.edit.inserted)
      .map(({ selector, action, editedBlock }) => ({ path, selector,
        action: editedBlock && change.editedSelectors?.includes(selector) ? 'replace-edited' as const : action })),
    ...plan.skipped.map((skip) => ({ path, selector: skip.selector, action: skip.code })),
  ];
}

/**
 * The host-config items that the install would write or skip, from the same
 * requests and the same planner as the apply. It writes nothing. A target that
 * cannot be planned is listed with the reason, never with a guessed value.
 */
export function previewHostConfig(
  spec: AdapterTargetSpec | null,
  overrides: OverrideSelection,
  env: NodeJS.ProcessEnv,
  options: Omit<InstallOptions, 'overrides'> = {},
): HostConfigPreview {
  const gate = openHostConfigGate({ env, preview: true });
  const items: HostConfigPreviewItem[] = [];
  const unplanned: { target: TargetId; reason: string }[] = [];
  for (const { target, changes } of targetChanges(spec, { overrides, ...options }, env)) {
    try {
      const built = changes();
      if (built === null) unplanned.push({ target: target.id, reason: 'its host-config writer lists no items yet' });
      else items.push(...built.flatMap((change) => previewFile(gate, env, change, target.id !== 'antigravity')));
      if (target.hostConfigPathPreview) {
        const pathPreview = target.hostConfigPathPreview('global', { overrides, ...options }, env);
        items.push(...pathPreview.items);
        for (const reason of pathPreview.refusals) {
          unplanned.push({ target: target.id, reason });
        }
      }
    } catch (error) {
      unplanned.push({ target: target.id, reason: (error as Error).message });
    }
  }
  return { items, unplanned, notListed: [] };
}

export function formatHostConfigPreview(preview: HostConfigPreview): string[] {
  return [
    ...preview.items.map((item) => `[host-config] ${item.action}: ${formatOverride(item)}`),
    ...preview.unplanned.map((entry) => `[host-config] not planned for ${entry.target}: ${entry.reason}`),
    ...preview.notListed.map((writer) => `[host-config] not planned: ${writer}; its writer lists no items yet`),
  ];
}

export function runUninstall(opts: UninstallCommandOptions): InstallCommandResult {
  if (opts.location !== 'global') {
    return { exitCode: 2, lines: [`rh uninstall: invalid --location "${opts.location}" (expected: global)`] };
  }
  return runUserUninstall(opts);
}
