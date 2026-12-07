import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { CODEX_CONFIG_FRAGMENTS, codexConfigFragment, isCodexConfigSelector, namingTomlFile, tomlFragment, type CodexConfigSelector } from '../../core/host-config/toml-fragment';
import { HostConfigError, type FragmentRecord } from '../../core/host-config/types';
import { openHostConfigGate, planAdoptedRevert, type HostConfigAdoption, type HostConfigRevertEntry } from '../../effects/host-config/gate';
import { installProfileStatePath } from '../../effects/host-config/install-state';
import { codegraphRetirementGateError, configurationReceiptPath, hostConfigurationRoot, readRawConfigurationReceipt, saveConfigurationReceipt, type ConfigurationReceipt } from './configuration-ownership';

/**
 * One-shot migration of `~/.codex/config.toml` into the host-config ledger.
 * Earlier rh versions recorded its fragments in `configuration-restore.json`.
 * Each such record becomes a fragment record of one adopted file; the file's
 * backup is the current file with every intact rh fragment set back to its old
 * text, the state that the old receipt uninstall restored. Then the old
 * records go.
 */
export interface CodexConfigMigration {
  readonly path: string;
  /** Null when no old record is still active: only the old records go. */
  readonly adoption: HostConfigAdoption | null;
  readonly receipt: ConfigurationReceipt | null;
  /** Active legacy CodeGraph receipt entries preserved when `allowUnmigratedCodegraph` is enabled (uninstall). */
  readonly unmigratedCodegraph?: readonly { readonly path: string; readonly selector: string; readonly host: 'codex' }[];
}

export interface CodexConfigMigrationOptions {
  /** Preserve active legacy CodeGraph receipt entries as unresolved instead of throwing (for uninstall). */
  readonly allowUnmigratedCodegraph?: boolean;
}

interface OldFragment {
  readonly selector: CodexConfigSelector;
  readonly before: string | null;
  readonly installed: string | null;
}

function invalid(message: string): HostConfigError {
  return new HostConfigError('host_config_invalid_state', message);
}

function isFragmentText(value: unknown, selector: CodexConfigSelector): value is string | null {
  if (value === null) return true;
  // Recorded text that does not parse is an invalid receipt entry, not an error of config.toml.
  try { return typeof value === 'string' && codexConfigFragment(value, selector) === value; } catch (error) {
    if (error instanceof SyntaxError || error instanceof HostConfigError) return false;
    throw error;
  }
}

/** The receipt's entries of the Codex file as written, and the receipt without them for the JSON reader to validate. */
export function splitCodexReceiptEntries(raw: any, path: string): { entries: any[]; rest: any } {
  if (raw === null || !Array.isArray(raw?.changes)) return { entries: [], rest: raw };
  const entries = raw.changes.filter((entry: any) => entry?.path === path);
  return { entries, rest: entries.length ? { ...raw, changes: raw.changes.filter((entry: any) => !entries.includes(entry)) } : raw };
}

/** The receipt's TOML entries; every other entry stays for the JSON reader to validate. */
function receiptFragments(
  raw: any,
  path: string,
  receiptPath: string,
  hasInstallState: boolean,
  options: CodexConfigMigrationOptions,
): { fragments: OldFragment[]; rest: ConfigurationReceipt | null; unmigratedCodegraph: { path: string; selector: string; host: 'codex' }[] } {
  if (raw === null || !Array.isArray(raw?.changes)) return { fragments: [], rest: null, unmigratedCodegraph: [] };
  const pending = Array.isArray(raw.pending?.before) ? raw.pending.before.filter((entry: any) => entry?.path === path) : [];
  if (pending.length) {
    const selectors = pending.map((entry: any) => String(entry.selector)).join(', ');
    throw invalid(`interrupted Codex configuration change (${selectors}) in ${path}. Restore each fragment in that file from its value in the "pending" block of ${receiptPath}, then remove those entries from the block`);
  }
  const { entries, rest } = splitCodexReceiptEntries(raw, path);
  if (!entries.length) return { fragments: [], rest: null, unmigratedCodegraph: [] };
  const fragments: OldFragment[] = [];
  const kept: any[] = [];
  const unmigratedCodegraph: { path: string; selector: string; host: 'codex' }[] = [];
  for (const entry of entries) {
    if (typeof entry.selector === 'string' && entry.selector.startsWith('mcp_servers.') && entry.selector !== 'mcp_servers.repo_harness') {
      if (typeof entry.active !== 'boolean') throw invalid(`invalid Codex configuration receipt entry: ${receiptPath}`);
      if (entry.active) {
        if (options.allowUnmigratedCodegraph) {
          kept.push(entry);
          unmigratedCodegraph.push({ path, selector: entry.selector, host: 'codex' });
          continue;
        }
        throw codegraphRetirementGateError(['codex'], `unmigrated CodeGraph receipt (${entry.selector} in ${path})`, receiptPath, hasInstallState);
      }
      continue;
    }
    if (!isCodexConfigSelector(entry.selector) || typeof entry.active !== 'boolean'
      || !isFragmentText(entry.before, entry.selector) || !isFragmentText(entry.installed, entry.selector)) throw invalid(`invalid Codex configuration receipt entry: ${receiptPath}`);
    if (entry.active) fragments.push({ selector: entry.selector, before: entry.before, installed: entry.installed });
  }
  const nextRest = kept.length === entries.length
    ? null
    : { ...rest, changes: [...rest.changes, ...kept] };
  return { fragments, rest: nextRest, unmigratedCodegraph };
}

function setFragment(content: string, selector: CodexConfigSelector, text: string | null): string {
  const edit = tomlFragment.apply(content, selector, text ?? '');
  return content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
}

function adoption(content: string, fragments: readonly OldFragment[]): HostConfigAdoption | null {
  if (!fragments.length) return null;
  let backup = content;
  let externalChange = false;
  const adopted: Omit<FragmentRecord, 'file'>[] = [];
  for (const fragment of fragments) {
    const current = codexConfigFragment(content, fragment.selector);
    const inserted = fragment.installed ?? '';
    if (current === fragment.installed) backup = setFragment(backup, fragment.selector, fragment.before);
    else externalChange = true;
    adopted.push({ owner: CODEX_CONFIG_FRAGMENTS[fragment.selector], selector: fragment.selector, kind: fragment.before === null ? 'add' : 'override', inserted });
  }
  const keepBackup = backup.trim() !== '';
  return { backup: keepBackup ? Buffer.from(backup, 'utf8') : null, fragments: adopted, externalChange };
}

/** Plan the migration without writing; null when no old record names the file. */
export function planCodexConfigMigration(env: NodeJS.ProcessEnv, options: CodexConfigMigrationOptions = {}): CodexConfigMigration | null {
  const home = hostConfigurationRoot(env);
  const path = join(home, '.codex', 'config.toml');
  const receipt = receiptFragments(readRawConfigurationReceipt(home), path, configurationReceiptPath(home), existsSync(installProfileStatePath(env)), options);
  const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
  // The file's own spelling errors name the file.
  try {
    if (!receipt.rest && receipt.unmigratedCodegraph.length === 0) return null;
    return {
      path,
      adoption: adoption(content, receipt.fragments),
      receipt: receipt.rest,
      ...(receipt.unmigratedCodegraph.length ? { unmigratedCodegraph: receipt.unmigratedCodegraph } : {}),
    };
  } catch (error) {
    if (!(error instanceof HostConfigError)) throw namingTomlFile(path, error);
    throw new HostConfigError(error.code, `${path}: ${error.message}`, { cause: error });
  }
}

/** Run the migration once: the ledger records come first, then the old records go. A later run finds none. */
export function migrateCodexConfigRecords(env: NodeJS.ProcessEnv, options: CodexConfigMigrationOptions = {}): void {
  const migration = planCodexConfigMigration(env, options);
  if (!migration) return;
  if (migration.adoption) openHostConfigGate({ env }).adopt(migration.path, migration.adoption);
  const home = hostConfigurationRoot(env);
  if (migration.receipt) saveConfigurationReceipt(migration.receipt, home);
}

/** What a revert of the adopted file would report, for a dry run before the migration: the gate's plan of the record that `adopt` writes. */
export function previewAdoptedRevert(env: NodeJS.ProcessEnv, migration: CodexConfigMigration): HostConfigRevertEntry[] {
  return migration.adoption ? [planAdoptedRevert(env, migration.path, migration.adoption)] : [];
}
