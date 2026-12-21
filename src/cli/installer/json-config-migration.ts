import { parseJsonText } from '../../core/evidence/file-syntax';
import { FORMER_OPT_IN_MARKER_PATH } from '../../core/adoption/minimum-harness-version';
import { POLICY_PATH } from '../../core/workflow/policy-schema';
import { existsSync, lstatSync, readFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'path';
import { isDeepStrictEqual } from 'node:util';
import {
  MANAGED_TAG,
  isRepoHarnessLegacyTypedHookCommand,
  isRepoHarnessManagedHookCommand,
  retiredHookCommands,
} from '../../core/adoption/managed-hook-config';
import { CLAUDE_ROOT_CONFIG_BACKUP, claudeFragmentOwner } from '../../core/host-config/claude-config';
import { jsonFragment, jsonFragmentValue, managedHookSelectors, removeJsonFragment } from '../../core/host-config/json-fragment';
import { HostConfigError, type FragmentEdit } from '../../core/host-config/types';
import { openHostConfigGate, planFileRevert, resolveUserConfigFile, type AdoptedFragment, type HostConfigAdoption, type HostConfigRevertEntry } from '../../effects/host-config/gate';
import { hostConfigPaths, readProjectedLedger } from '../../effects/host-config/store';
import { codegraphRetirementGateError, configurationReceiptPath, hostConfigurationRoot, readRawConfigurationReceipt, saveConfigurationReceipt, type ConfigurationReceipt } from './configuration-ownership';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { installProfileStatePath, readLegacyManifest } from '../../effects/host-config/install-state';
import { canonicalManagedHookProjection, type HookHost } from './managed-entries';

/**
 * One-shot migration of the JSON host files into the host-config ledger.
 * Earlier rh versions tagged their hook entries and status line, and recorded
 * the files in `configuration-restore.json` and the install-state ownership
 * manifest. Each intact rh fragment becomes a fragment record of one adopted
 * file; the backup is the file with those fragments set back to their text
 * before rh, the state that the old uninstall left. The migration records only
 * what it can prove: a receipt fragment whose value equals its `installed`, a
 * tagged hook entry with exactly the old writer's shape and a command that a
 * release wrote (and the manifest hash when one exists), and a status line
 * whose text is exactly a rendering that a release wrote. Each one
 * keeps its adopted text as `preimage`. Any other fragment is still recorded,
 * with no text: it stays and is reported, and rh does not refresh it. No
 * container and no file is recorded as created; only a later gate write
 * proves that. Then the old records go, and the receipt file goes with its
 * last entry.
 */
export interface JsonConfigMigration {
  readonly files: readonly { readonly path: string; readonly adoption: HostConfigAdoption }[];
  readonly receipt: ConfigurationReceipt | null;
  /** Active legacy CodeGraph receipt entries preserved when `allowUnmigratedCodegraph` is enabled (uninstall). */
  readonly unmigratedCodegraph?: readonly { readonly path: string; readonly selector: string; readonly host: 'claude' }[];
}

/** An rh fragment of the old records: `before` undefined when rh added it; `installed` undefined when its text is not known to be rh's. */
interface OldFragment {
  readonly selector: string;
  readonly before: unknown;
  readonly installed: unknown;
  readonly historical_ownership?: AdoptedFragment['historical_ownership'];
}

export interface JsonConfigMigrationOptions {
  readonly adoptHooks?: false | 'receipt-only';
  /** Preserve active legacy CodeGraph receipt entries as unresolved instead of throwing (for uninstall). */
  readonly allowUnmigratedCodegraph?: boolean;
}

function invalid(message: string): HostConfigError {
  return new HostConfigError('host_config_invalid_state', message);
}

function jsonPaths(home: string, only?: readonly string[]): { hooks: ReadonlyMap<string, HookHost>; root: string; all: readonly string[] } {
  const hooks = new Map<string, HookHost>([[join(home, '.codex', 'hooks.json'), 'codex'], [join(home, '.claude', 'settings.json'), 'claude']]);
  const root = join(home, '.claude.json');
  return { hooks, root, all: [...hooks.keys(), root].filter((path) => !only || only.includes(path)) };
}

function parseOld(value: unknown, receiptPath: string): unknown {
  if (value === null) return undefined;
  try { return JSON.parse(String(value)) as unknown; } catch { throw invalid(`invalid configuration receipt entry: ${receiptPath}`); }
}

function claudeHookReceiptSelector(host: HookHost | undefined, selector: unknown): selector is string {
  return host === 'claude' && typeof selector === 'string'
    && (selector === 'statusLine' || /^hooks\.[A-Za-z]+\[[A-Za-z0-9_-]+\]$/.test(selector));
}

/** The receipt's JSON entries per file; every other entry stays for its own reader. */
function receiptFragments(raw: any, paths: ReturnType<typeof jsonPaths>, receiptPath: string,
  options: JsonConfigMigrationOptions, hasInstallState: boolean): { byPath: Map<string, OldFragment[]>; rest: ConfigurationReceipt | null; unmigratedCodegraph: { path: string; selector: string; host: 'claude' }[] } {
  const byPath = new Map<string, OldFragment[]>();
  const unmigratedCodegraph: { path: string; selector: string; host: 'claude' }[] = [];
  if (raw === null) return { byPath, rest: null, unmigratedCodegraph };
  if (raw?.protocol !== 1 || !Array.isArray(raw.changes)) throw invalid(`invalid configuration receipt: ${receiptPath}`);
  const selected = (entry: any) => paths.all.includes(entry?.path)
    && (options.adoptHooks !== false || !claudeHookReceiptSelector(paths.hooks.get(entry.path), entry.selector));
  const pending = Array.isArray(raw.pending?.before) ? raw.pending.before.filter(selected) : [];
  if (pending.length) {
    const named = pending.map((entry: any) => `${String(entry.selector)} in ${String(entry.path)}`).join(', ');
    throw invalid(`interrupted configuration change (${named}). Restore each fragment from its value in the "pending" block of ${receiptPath}, then remove those entries from the block`);
  }
  const entries = raw.changes.filter(selected);
  if (!entries.length) return { byPath, rest: null, unmigratedCodegraph };
  const kept: any[] = [];
  for (const entry of entries) {
    if (typeof entry.selector === 'string' && (entry.selector.startsWith('mcpServers.') || entry.selector.startsWith('allowedTools.'))) {
      if (typeof entry.active !== 'boolean') throw invalid(`invalid configuration receipt entry: ${receiptPath}`);
      if (entry.active) {
        if (options.allowUnmigratedCodegraph) {
          kept.push(entry);
          unmigratedCodegraph.push({ path: entry.path, selector: entry.selector, host: 'claude' });
          continue;
        }
        throw codegraphRetirementGateError(['claude'], `unmigrated CodeGraph receipt (${entry.selector} in ${entry.path})`, receiptPath, hasInstallState);
      }
      continue;
    }
    const hook = claudeHookReceiptSelector(paths.hooks.get(entry.path), entry.selector) ? entry.selector as string : undefined;
    if (!hook || typeof entry.active !== 'boolean') throw invalid(`invalid configuration receipt entry: ${receiptPath}`);
    if (!entry.active || entry.installed === null) continue;
    const list = byPath.get(entry.path) ?? [];
    const installed = parseOld(entry.installed, receiptPath);
    if (!(hook === 'statusLine' ? isReleasedStatusLine(installed) : isReleasedHookEntry(hook, installed, 'claude'))) {
      throw invalid(`invalid Claude hook receipt entry: ${receiptPath}`);
    }
    if (list.some(fragment => fragment.selector === hook)) throw invalid(`duplicate configuration receipt entry: ${receiptPath}`);
    list.push({ selector: hook, before: parseOld(entry.before, receiptPath), installed, historical_ownership: 'receipt' });
    byPath.set(entry.path, list);
  }
  const rest = kept.length === entries.length
    ? null
    : { ...raw, changes: [...raw.changes.filter((entry: any) => !entries.includes(entry)), ...kept] };
  return { byPath, rest, unmigratedCodegraph };
}

type LegacyManifest = ReturnType<typeof readLegacyManifest>;

const ONLY = (value: object, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const isObjectValue = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A path as `shellQuote` quotes it; the group is the quoted text. */
const QUOTED = String.raw`'((?:[^'\n]|'\\'')*)'`;
/** `exec <Bun> <bundle>` as v0.26.6 and later wrote it, with the machine's resolved paths. */
const MACHINE_EXEC = `exec ${QUOTED} ${QUOTED}`;
const TAGGED = `: ${MANAGED_TAG}; `;

/**
 * True when a quoted path of a released command is, by this platform's path
 * rules, the path of an existing regular file with the released name (and
 * parent directory), and no segment of it is option-shaped. The text inside
 * the quotes is proved by the file system, not by its shape: any other text
 * gets a record with no text (I1, #3237).
 */
function isReleasedPath(quoted: string, names: readonly string[], parent?: string): boolean {
  const path = quoted.replaceAll(String.raw`'\''`, "'");
  if (!isAbsolute(path) || !names.includes(basename(path)) || (parent !== undefined && basename(dirname(path)) !== parent)
    || normalize(path).split(sep).some((segment) => /(?:^|\s)-/.test(segment))) return false;
  // Any failed lookup is a failed proof; its error would name the path, which can hold a user's text (I1).
  try { return lstatSync(path).isFile(); } catch { return false; }
}

/** True when the command is one that a release wrote with this tail: `exec repo-harness-hook` before v0.26.6, `MACHINE_EXEC` since. */
function isReleasedExec(command: string, head: string, tail: string): boolean {
  if (command === `${head}exec repo-harness-hook${tail}`) return true;
  const [, bun, bundle] = new RegExp(`^${escapeRegExp(head)}${MACHINE_EXEC}${escapeRegExp(tail)}$`).exec(command) ?? [];
  return bun !== undefined && isReleasedPath(bun, ['bun', 'bun.exe']) && isReleasedPath(bundle!, ['hook-entry.js'], 'dist');
}

/**
 * Every route that a release's route registry held, v0.10.0 to HEAD. The
 * event and route id of a selector come from the command itself, so they
 * prove nothing until they are one of these.
 */
const RELEASED_ROUTES: ReadonlySet<string> = new Set([
  'PostToolUse always', 'PostToolUse bash', 'PostToolUse edit', 'PreToolUse bash', 'PreToolUse edit', 'PreToolUse question', 'PreToolUse subagent', 'SessionStart default',
  'Stop default', 'SubagentStart context', 'SubagentStop quality', 'UserPromptSubmit default', 'UserPromptSubmit delegation', 'UserPromptSubmit inbox',
]);

/**
 * True when the command is a tagged command that a release wrote for one
 * released route of a host: v0.10.0 to v0.22.x fell back to
 * `repo-harness hook`; v0.23.0 and later checked the opt-in marker first:
 * `workflow-contract.json`, then `policy.json` or the former marker.
 */
const RELEASED_MARKER_TESTS: readonly string[] = [
  '[ -f "$repo/.ai/harness/workflow-contract.json" ]',
  `{ [ -f "$repo/${POLICY_PATH}" ] || [ -f "$repo/${FORMER_OPT_IN_MARKER_PATH}" ]; }`,
];

function isReleasedHookCommand(command: string, host: HookHost, event: string, routeId: string): boolean {
  if (!RELEASED_ROUTES.has(`${event} ${routeId}`)) return false;
  const tail = ` ${event} --route ${routeId}`;
  return command === `${TAGGED}repo=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; export HOOK_REPO_ROOT="$repo"; if command -v repo-harness-hook >/dev/null 2>&1; then HOOK_HOST=${host} exec repo-harness-hook${tail}; fi; command -v repo-harness >/dev/null 2>&1 || exit 0; HOOK_HOST=${host} exec repo-harness hook${tail}`
    || RELEASED_MARKER_TESTS.some((test) => isReleasedExec(command,
      `${TAGGED}repo=$(git rev-parse --show-toplevel 2>/dev/null) && ${test} || exit 0; export HOOK_REPO_ROOT="$repo"; HOOK_HOST=${host} `, tail));
}

/**
 * True when a tagged hook entry has exactly the shape that the old writer
 * wrote, keys within {matcher, hooks} and one hook with keys within {type,
 * command, timeout}, type `command`, and its command is one that a release
 * wrote for the selector's route on this host. `managedHookSelectors` already
 * proved that an untagged command is a legacy typed or retired command, each
 * an exact text. A user's segment anywhere in a tagged command fails the
 * proof (I1, #3237).
 */
function isReleasedHookEntry(selector: string, value: unknown, host: HookHost): boolean {
  if (!isObjectValue(value)) return false;
  const hooks = value.hooks;
  if (!ONLY(value, ['matcher', 'hooks']) || (value.matcher !== undefined && typeof value.matcher !== 'string') || !Array.isArray(hooks) || hooks.length !== 1) return false;
  const hook = hooks[0];
  if (!isObjectValue(hook) || !ONLY(hook, ['type', 'command', 'timeout']) || hook.type !== 'command' || typeof hook.command !== 'string'
    || (hook.timeout !== undefined && typeof hook.timeout !== 'number')) return false;
  if (isRepoHarnessLegacyTypedHookCommand(hook.command) || retiredHookCommands().has(hook.command)) return true;
  if (!hook.command.startsWith(TAGGED)) return false;
  const [, event, routeId] = /^hooks\.([^.[\]]+)\[([^[\]]+)\]$/.exec(selector) ?? [];
  return event !== undefined && isReleasedHookCommand(hook.command, host, event, routeId!);
}

/** True when the status line is one that a release wrote: v0.26.2 and later, with the same `exec` as the hook commands. */
function isReleasedStatusLine(value: unknown): boolean {
  return isObjectValue(value) && ONLY(value, ['type', 'command']) && value.type === 'command' && typeof value.command === 'string'
    && isReleasedExec(value.command, TAGGED, ' statusline');
}

/** The JSON text without the whitespace between its tokens. */
function compactJson(text: string): string {
  let out = '';
  let inString = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (inString) {
      out += char;
      if (char === '\\') out += text[++at] ?? '';
      else if (char === '"') inString = false;
    } else if (!' \t\n\r'.includes(char)) {
      out += char;
      inString = char === '"';
    }
  }
  return out;
}

/**
 * True when the fragment text is its parsed value written out, whitespace
 * aside. The proofs read the parsed value, and the ledger stores the text:
 * a repeated key parses to its last value and would hide the first (I1).
 * A member (`statusLine`) carries its key; an array element does not.
 */
function textIsValue(text: string, selector: string, value: unknown): boolean {
  const written = JSON.stringify(value);
  return compactJson(text) === (selector.includes('[') ? written : `${JSON.stringify(selector.split('.').at(-1))}:${written}`);
}

/** The hash that the old manifest recorded for the managed hook entries of a hook file, as one. */
function managedAdapterHash(content: string): string | null {
  // A blank file has no hook entries, as managedHookSelectors reads it.
  const hooks = content.trim() === '' ? undefined : (parseJsonText(content, null) as { hooks?: unknown }).hooks;
  const projection = canonicalManagedHookProjection(hooks);
  return Object.keys(projection).length ? sha256Prefixed(JSON.stringify(projection)) : null;
}

/**
 * A released rendering can be adopted for refresh. A mismatched legacy
 * projection hash blocks refresh. Shape and hash carry no write proof.
 */
function taggedFragments(manifest: LegacyManifest, path: string, content: string, host: HookHost | undefined): OldFragment[] {
  if (!host) return [];
  const surfaces = manifest?.current.filter(surface => surface.path === path && surface.managed_marker === MANAGED_TAG) ?? [];
  const hash = surfaces.length > 0 ? managedAdapterHash(content) : null;
  // managedHookSelectors validates the file first: its error never quotes the file's text (I1, #3164).
  const selectors = managedHookSelectors(content);
  const statusLine = jsonFragmentValue(content, 'statusLine') as { command?: unknown } | undefined;
  if (statusLine && isRepoHarnessManagedHookCommand(statusLine.command)) selectors.push('statusLine');
  return selectors.map((selector) => {
    const value = jsonFragmentValue(content, selector);
    const range = jsonFragment.locate(content, selector);
    const proved = range !== null && textIsValue(content.slice(range.start, range.end), selector, value) && (selector === 'statusLine'
      ? isReleasedStatusLine(value)
      : isReleasedHookEntry(selector, value, host) && (surfaces.length === 0 || surfaces.some(surface => surface.content_hash === hash)));
    return { selector, before: undefined, installed: proved ? value : undefined };
  });
}

function applyEdit(content: string, edit: FragmentEdit): string {
  return content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
}

function locateAdoption(content: string, fragment: OldFragment) {
  try { return jsonFragment.locate(content, fragment.selector); }
  catch (error) {
    // A receipt must identify a standalone command block. Shared and duplicate blocks stay intact.
    if (fragment.historical_ownership === 'receipt' && error instanceof HostConfigError && error.code === 'host_config_invalid_state') return null;
    throw error;
  }
}

/**
 * The adoption of one file. The backup is the file with each proved fragment
 * set back to its text before rh; the containers around it stay. An unproved
 * fragment keeps its current text in the backup and gets a record with no
 * text, so a revert keeps and reports it.
 */
function adoption(path: string, content: string, fragments: readonly OldFragment[], changed: boolean, root: string): HostConfigAdoption | null {
  let backup = content;
  let externalChange = changed;
  let override = false;
  const adopted: AdoptedFragment[] = [];
  for (const fragment of fragments) {
    const range = locateAdoption(content, fragment);
    const record = { owner: claudeFragmentOwner(fragment.selector), selector: fragment.selector, kind: fragment.before === undefined ? 'add' as const : 'override' as const };
    if (!range) {
      externalChange ||= fragment.historical_ownership !== 'receipt';
      continue;
    }
    const text = content.slice(range.start, range.end);
    if (fragment.installed === undefined || !isDeepStrictEqual(jsonFragmentValue(content, fragment.selector), fragment.installed)
      || (fragment.historical_ownership === 'receipt' && !textIsValue(text, fragment.selector, fragment.installed))) {
      externalChange = true;
      adopted.push({ ...record, inserted: '' });
      continue;
    }
    const restored = fragment.before === undefined
      ? applyEdit(backup, removeJsonFragment(backup, fragment.selector))
      : applyEdit(backup, jsonFragment.apply(backup, fragment.selector, fragment.before));
    if (fragment.historical_ownership === 'receipt' && fragment.before !== undefined && !locateAdoption(restored, fragment)) {
      externalChange = true;
      continue;
    }
    backup = restored;
    override ||= fragment.before !== undefined;
    adopted.push({ ...record, inserted: text, preimage: text,
      ...(fragment.historical_ownership ? { historical_ownership: fragment.historical_ownership } : {}) });
  }
  if (!adopted.length && !externalChange) return null;
  const keepsNoCopy = path === root && CLAUDE_ROOT_CONFIG_BACKUP === 'overrides-only' && !override;
  return { kind: 'text_block', backup: keepsNoCopy ? null : Buffer.from(backup, 'utf8'), fragments: adopted, externalChange };
}

/** Plan the migration without writing; null when no old record is left. `only` limits it to some of the files. */
export function planJsonConfigMigration(env: NodeJS.ProcessEnv, only?: readonly string[], options: JsonConfigMigrationOptions = {}): JsonConfigMigration | null {
  const home = hostConfigurationRoot(env);
  const paths = jsonPaths(home, only);
  const receipt = receiptFragments(readRawConfigurationReceipt(home), paths, configurationReceiptPath(home), options, existsSync(installProfileStatePath(env)));
  const manifest = readLegacyManifest(env);
  // A planner writes nothing, so a dry run before the ledger schema move can use it.
  const ledgerPaths = hostConfigPaths(env);
  const ledger = readProjectedLedger(ledgerPaths);
  const files: JsonConfigMigration['files'][number][] = [];
  for (const path of paths.all) {
    if (ledger.files[resolveUserConfigFile(env, path, ledgerPaths)]) continue;
    const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const fromReceipt = receipt.byPath.get(path) ?? [];
    // A receipt entry is the older and more exact record of its fragment.
    const hooks = options.adoptHooks === undefined ? taggedFragments(manifest, path, content, paths.hooks.get(path)) : [];
    const old = [...fromReceipt, ...hooks.filter(fragment => !fromReceipt.some(entry => entry.selector === fragment.selector))];
    const adopted = adoption(path, content, old, false, paths.root);
    if (adopted) files.push({ path, adoption: adopted });
  }
  if (!files.length && !receipt.rest && receipt.unmigratedCodegraph.length === 0) return null;
  return {
    files,
    receipt: receipt.rest,
    ...(receipt.unmigratedCodegraph.length ? { unmigratedCodegraph: receipt.unmigratedCodegraph } : {}),
  };
}

/** Run the migration once: the ledger records come first, then the old records go. A later run finds none. */
export function migrateJsonConfigRecords(env: NodeJS.ProcessEnv, only?: readonly string[], options?: JsonConfigMigrationOptions): void {
  const migration = planJsonConfigMigration(env, only, options);
  if (!migration) return;
  const gate = openHostConfigGate({ env });
  for (const file of migration.files) gate.adopt(file.path, file.adoption);
  if (migration.receipt) saveConfigurationReceipt(migration.receipt, hostConfigurationRoot(env));
}

/** What a revert of the adopted files would report, for a dry run before the migration: the gate's own revert plan of each adopted record. */
export function previewJsonAdoptedRevert(migration: JsonConfigMigration): HostConfigRevertEntry[] {
  return migration.files.map(({ path, adoption: adopted }) => {
    const bytes = existsSync(path) ? readFileSync(path) : null;
    const records = adopted.fragments.map((fragment) => ({ file: path, ...fragment }));
    return planFileRevert({
      path, kind: adopted.kind ?? (adopted.backup === null ? 'created' : 'text_block'), hasBackup: adopted.backup !== null, externalChange: adopted.externalChange,
      committed: true, existed: bytes !== null, bytes, backup: () => adopted.backup!, own: records, all: records, filtered: false,
    }).entry;
  });
}
