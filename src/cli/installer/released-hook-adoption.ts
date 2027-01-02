import { POLICY_PATH } from '../../core/workflow/policy-schema';
import { existsSync, lstatSync, readFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'path';
import {
  MANAGED_TAG,
  isRepoHarnessManagedHookCommand,
} from '../../core/adoption/managed-hook-config';
import { SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { claudeFragmentOwner } from '../../core/host-config/claude-config';
import { jsonFragment, jsonFragmentValue, managedHookSelectors, removeJsonFragment } from '../../core/host-config/json-fragment';
import type { FragmentEdit } from '../../core/host-config/types';
import { openHostConfigGate, resolveUserConfigFile, type AdoptedFragment, type HostConfigAdoption } from '../../effects/host-config/gate';
import { hostConfigPaths, readLedger } from '../../effects/host-config/store';
import { seatHookShellGuard } from '../hook/host-adapter';
import type { HookEvent, RouteId } from '../hook/route-registry';
import { hostConfigurationRoot } from './configuration-ownership';
import type { HookHost } from './managed-entries';

/**
 * Adoption of released hook entries that the host-config ledger does not
 * record, such as those of a settings file that the user restored or copied
 * from another machine. Each one becomes a fragment record of one adopted
 * file; the backup is the file without them. The adoption records only what it
 * can prove: a tagged hook entry with exactly the writer's shape and a command
 * that a release wrote, and a status line whose text is exactly a rendering
 * that a release wrote. Each one keeps its adopted text as `preimage`. Any
 * other tagged fragment is still recorded, with no text: it stays and is
 * reported, and rh does not refresh it. No container and no file is recorded
 * as created; only a later gate write proves that.
 */
export interface ReleasedHookAdoption {
  readonly path: string;
  readonly adoption: HostConfigAdoption;
}

/** A tagged rh fragment; `installed` is undefined when its text is not known to be rh's. */
interface TaggedFragment {
  readonly selector: string;
  readonly installed: unknown;
}

function hookFiles(home: string, only?: readonly string[]): ReadonlyMap<string, HookHost> {
  const files: readonly (readonly [string, HookHost])[] = [[join(home, '.codex', 'hooks.json'), 'codex'], [join(home, '.claude', 'settings.json'), 'claude']];
  return new Map(files.filter(([path]) => !only || only.includes(path)));
}

const ONLY = (value: object, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const isObjectValue = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A path as `shellQuote` quotes it; the group is the quoted text. */
const QUOTED = String.raw`'((?:[^'\n]|'\\'')*)'`;
/** `exec <Bun> <bundle>`, with the machine's resolved paths. */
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

/** True when the command is one that a release wrote with this tail. */
function isReleasedExec(command: string, head: string, tail: string): boolean {
  const [, bun, bundle] = new RegExp(`^${escapeRegExp(head)}${MACHINE_EXEC}${escapeRegExp(tail)}$`).exec(command) ?? [];
  return bun !== undefined && isReleasedPath(bun, ['bun', 'bun.exe']) && isReleasedPath(bundle!, ['hook-entry.js'], 'dist');
}

/**
 * Every route that the route registry of a release since the upgrade floor held. The
 * event and route id of a selector come from the command itself, so they
 * prove nothing until they are one of these.
 */
const RELEASED_ROUTES: ReadonlySet<string> = new Set([
  'PostToolBatch mail-hint', 'PreToolUse bash', 'PreToolUse edit', 'PreToolUse question', 'PreToolUse subagent',
  'SessionStart default', 'Stop default', 'SubagentStart context', 'UserPromptSubmit inbox',
]);

/**
 * True when the command is a tagged command that a release wrote for one
 * released route of a host. Earlier releases had no seat guard; the seat
 * guard shipped only with the policy-or-former marker check.
 */
// Historical command fingerprints are cleanup evidence only, never opt-in.
const FORMER_OPT_IN_MARKER_PATH = ".ai/harness/workflow-contract.json";
const FORMER_MARKER_TEST = `[ -f "$repo/${FORMER_OPT_IN_MARKER_PATH}" ]`;
const BRIDGE_MARKER_TEST = `{ [ -f "$repo/${POLICY_PATH}" ] || [ -f "$repo/${FORMER_OPT_IN_MARKER_PATH}" ]; }`;

const CURRENT_MARKER_TEST = `[ -f "$repo/${POLICY_PATH}" ]`;

function isReleasedHookCommand(command: string, host: HookHost, event: string, routeId: string): boolean {
  if (!RELEASED_ROUTES.has(`${event} ${routeId}`)) return false;
  const tail = ` ${event} --route ${routeId}`;
  if (event === 'PostToolBatch' && routeId === 'mail-hint') {
    return host === 'claude' && isReleasedExec(
      command,
      `${TAGGED}[ -n "\${${SEAT_MAILBOX_KEY_ENV}:-}" ] || exit 0; repo=$(git rev-parse --show-toplevel 2>/dev/null) && [ -f "$repo/${POLICY_PATH}" ] || exit 0; export HOOK_REPO_ROOT="$repo"; HOOK_HOST=${host} `,
      tail,
    );
  }
  const guard = event === 'PreToolUse' && routeId === 'question'
    ? '[ "${REPO_HARNESS_SEAT-}" = orchestrator ] || exit 0; '
    : seatHookShellGuard(event as HookEvent, routeId as RouteId, 'posix');
  const forms: readonly (readonly [string, string])[] = [
    ['', FORMER_MARKER_TEST],
    ['', BRIDGE_MARKER_TEST],
    ['', CURRENT_MARKER_TEST],
    ...(guard ? [[guard, BRIDGE_MARKER_TEST] as const, [guard, CURRENT_MARKER_TEST] as const] : []),
  ];
  return forms.some(([prefix, test]) => isReleasedExec(
    command,
    `${TAGGED}${prefix}repo=$(git rev-parse --show-toplevel 2>/dev/null) && ${test} || exit 0; export HOOK_REPO_ROOT="$repo"; HOOK_HOST=${host} `,
    tail,
  ));
}

/**
 * True when a tagged hook entry has exactly the shape that the old writer
 * wrote, keys within {matcher, hooks} and one hook with keys within {type,
 * command, timeout}, type `command`, and its command is one that a release
 * wrote for the selector's route on this host. A user's segment anywhere in a tagged command fails the
 * proof (I1, #3237).
 */
function isReleasedHookEntry(selector: string, value: unknown, host: HookHost): boolean {
  if (!isObjectValue(value)) return false;
  const hooks = value.hooks;
  if (!ONLY(value, ['matcher', 'hooks']) || (value.matcher !== undefined && typeof value.matcher !== 'string') || !Array.isArray(hooks) || hooks.length !== 1) return false;
  const hook = hooks[0];
  if (!isObjectValue(hook) || !ONLY(hook, ['type', 'command', 'timeout']) || hook.type !== 'command' || typeof hook.command !== 'string'
    || (hook.timeout !== undefined && typeof hook.timeout !== 'number')) return false;
  if (!hook.command.startsWith(TAGGED)) return false;
  const [, event, routeId] = /^hooks\.([^.[\]]+)\[([^[\]]+)\]$/.exec(selector) ?? [];
  return event !== undefined && isReleasedHookCommand(hook.command, host, event, routeId!);
}

/** True when the status line is one that a release wrote: with the same `exec` as the hook commands. */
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

function taggedFragments(content: string, host: HookHost): TaggedFragment[] {
  // managedHookSelectors validates the file first: its error never quotes the file's text (I1, #3164).
  const selectors = managedHookSelectors(content);
  const statusLine = jsonFragmentValue(content, 'statusLine') as { command?: unknown } | undefined;
  if (statusLine && isRepoHarnessManagedHookCommand(statusLine.command)) selectors.push('statusLine');
  return selectors.map((selector) => {
    const value = jsonFragmentValue(content, selector);
    const range = jsonFragment.locate(content, selector);
    const proved = range !== null && textIsValue(content.slice(range.start, range.end), selector, value)
      && (selector === 'statusLine' ? isReleasedStatusLine(value) : isReleasedHookEntry(selector, value, host));
    return { selector, installed: proved ? value : undefined };
  });
}

function applyEdit(content: string, edit: FragmentEdit): string {
  return content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
}

/**
 * The adoption of one file. The backup is the file without each proved
 * fragment; the containers around it stay. An unproved fragment keeps its
 * current text in the backup and gets a record with no text, so a revert keeps
 * and reports it.
 */
function adoption(content: string, fragments: readonly TaggedFragment[]): HostConfigAdoption | null {
  let backup = content;
  let externalChange = false;
  const adopted: AdoptedFragment[] = [];
  for (const fragment of fragments) {
    const range = jsonFragment.locate(content, fragment.selector);
    const record = { owner: claudeFragmentOwner(fragment.selector), selector: fragment.selector, kind: 'add' as const };
    if (!range || fragment.installed === undefined) {
      externalChange = true;
      if (range) adopted.push({ ...record, inserted: '' });
      continue;
    }
    const text = content.slice(range.start, range.end);
    backup = applyEdit(backup, removeJsonFragment(backup, fragment.selector));
    adopted.push({ ...record, inserted: text, preimage: text });
  }
  if (!adopted.length && !externalChange) return null;
  return { kind: 'text_block', backup: Buffer.from(backup, 'utf8'), fragments: adopted, externalChange };
}

/** Plan the adoption without writing. `only` limits it to some of the files. */
export function planReleasedHookAdoption(env: NodeJS.ProcessEnv, only?: readonly string[]): ReleasedHookAdoption[] {
  const ledgerPaths = hostConfigPaths(env);
  const ledger = readLedger(ledgerPaths);
  return [...hookFiles(hostConfigurationRoot(env), only)].flatMap(([path, host]) => {
    if (ledger.files[resolveUserConfigFile(env, path, ledgerPaths)]) return [];
    const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const adopted = adoption(content, taggedFragments(content, host));
    return adopted ? [{ path, adoption: adopted }] : [];
  });
}

/** Record the released hook entries of each unrecorded hook file. A later run finds the file recorded. */
export function adoptReleasedHooks(env: NodeJS.ProcessEnv, only?: readonly string[]): void {
  const files = planReleasedHookAdoption(env, only);
  const gate = openHostConfigGate({ env });
  for (const file of files) gate.adopt(file.path, file.adoption);
}
