import { MODEL_FAMILY_LABELS } from '../board/seats-settings';
import { hasUnredactedSecret } from '../security/secret-patterns';
import { CHAT_CONTROL as CONTROL, ENVIRONMENT_CHAT_WITHHELD, PRIVATE_PATH, isLocalEnvironmentChatText } from '../security/chat-text';
import { restrictedClaudeLaunchArgs } from './restricted-claude-launch';

/**
 * The environment chat (G40): one Claude session on the Environment page that
 * repairs the local agent environment through rh's own tools. This module holds
 * the pure rules: the request and view contracts, the runtime allowlist, the
 * doc write whitelist, the repair command rule and the text redaction. The
 * effects host owns sessions, processes and files.
 */
export const ENVIRONMENT_CHAT_PROTOCOL = 1 as const;
export const ENVIRONMENT_CHAT_VIEW_KIND = 'repo-harness.environment-chat' as const;
export const ENVIRONMENT_CHAT_ACCEPTED_KIND = 'repo-harness.environment-chat-accepted' as const;

/**
 * The runtimes that a chat can open. A runtime joins only when it can run with
 * no built-in tool and only the served rh tools, with no permission bypass:
 * - claude: `--tools ""` removes every built-in tool, `--permission-mode dontAsk`
 *   denies every tool that is not pre-approved, `--allowed-tools mcp__<server>`
 *   pre-approves only the served server, and OAR's `userConfiguration: "exclude"`
 *   drops user hooks, plugins, skills and MCP servers.
 * - codex: refused. Its app-server has no deny channel for built-in tools, and
 *   OAR opens it with the `danger-full-access` sandbox.
 * - pi: refused. Its SDK accepts unmatched tool names without disabling anything,
 *   so a restriction cannot be verified.
 * - every other runtime: refused, because no restriction is verified.
 * The message route reads this list; there is no other source.
 */
export const ENVIRONMENT_CHAT_RUNTIME_IDS = Object.freeze(['claude'] as const);
export type EnvironmentChatRuntimeId = typeof ENVIRONMENT_CHAT_RUNTIME_IDS[number];

export function isEnvironmentChatRuntimeId(value: string): value is EnvironmentChatRuntimeId {
  return (ENVIRONMENT_CHAT_RUNTIME_IDS as readonly string[]).includes(value);
}

/** The models that a new chat can name, with their labels. A chat without a model uses the runtime default. */
export const ENVIRONMENT_CHAT_MODELS: Readonly<Record<EnvironmentChatRuntimeId, Readonly<Record<string, string>>>> = Object.freeze({
  claude: MODEL_FAMILY_LABELS,
});

export function isEnvironmentChatModel(runtime: string, model: unknown): model is string {
  return isEnvironmentChatRuntimeId(runtime) && typeof model === 'string' && Object.hasOwn(ENVIRONMENT_CHAT_MODELS[runtime], model);
}

/** The name of the served MCP server; claude names its tools `mcp__<name>__<tool>`. */
export const ENVIRONMENT_CHAT_MCP_SERVER = 'rh_environment' as const;

/** The claude launch arguments: no built-in tool, no prompt, no bypass, and only the served server pre-approved. */
export function environmentChatClaudeLaunchArgs(): readonly string[] {
  return restrictedClaudeLaunchArgs({ builtInTools: [], allowedTools: [`mcp__${ENVIRONMENT_CHAT_MCP_SERVER}`] });
}

export const ENVIRONMENT_CHAT_TEXT_MAX_CHARS = 8000;
/** The setup check whose proposed table the owner confirms in a later typed turn. */
export const ENVIRONMENT_SEAT_TIERS_ACTION = 'doctor.seat-tiers' as const;
export const ENVIRONMENT_CHAT_SOURCES = Object.freeze(['typed', 'repair_prefill'] as const);
export type EnvironmentChatSource = typeof ENVIRONMENT_CHAT_SOURCES[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const RUNTIME_ID = /^[a-z][a-z0-9-]{0,63}$/u;
/** A setup check id, for example `status.adapter.claude`. */
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
// C0 controls except tab and newline, and DEL.

export function isEnvironmentChatSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export interface EnvironmentChatMessageRequestV1 {
  /** Set to continue a session; null opens a new one. */
  readonly session_id: string | null;
  /** Set only when a new session opens. */
  readonly runtime: string | null;
  /** The model of a new session; null uses the runtime default. */
  readonly model: string | null;
  readonly text: string;
  readonly source: EnvironmentChatSource;
  /** The setup check that the prefill came from; set only for `repair_prefill`. */
  readonly action_id: string | null;
}

const MESSAGE_FIELDS = new Set(['session_id', 'runtime', 'model', 'text', 'source', 'action_id']);

/**
 * The closed message decoder. It throws on an unknown field, on a request that
 * names both or neither of `session_id` and `runtime`, on a `model` that the
 * named runtime does not list, and on an `action_id` that does not match the
 * source. The text length is a separate 422 rule.
 */
export function decodeEnvironmentChatMessageRequest(fields: Readonly<Record<string, unknown>>): EnvironmentChatMessageRequestV1 {
  for (const key of Object.keys(fields)) if (!MESSAGE_FIELDS.has(key)) throw new Error('environment_chat_request_invalid');
  const { session_id: sessionId, runtime, model, text, source, action_id: actionId } = fields;
  if ((sessionId === undefined) === (runtime === undefined)) throw new Error('environment_chat_request_invalid');
  if (sessionId !== undefined && !isEnvironmentChatSessionId(sessionId)) throw new Error('environment_chat_request_invalid');
  if (runtime !== undefined && (typeof runtime !== 'string' || !RUNTIME_ID.test(runtime))) throw new Error('environment_chat_request_invalid');
  if (model !== undefined && (runtime === undefined || !isEnvironmentChatModel(runtime, model))) throw new Error('environment_chat_request_invalid');
  if (typeof text !== 'string' || text.trim().length === 0 || CONTROL.test(text)) throw new Error('environment_chat_request_invalid');
  if (source !== 'typed' && source !== 'repair_prefill') throw new Error('environment_chat_request_invalid');
  if (source === 'repair_prefill' ? typeof actionId !== 'string' || !ACTION_ID.test(actionId) : actionId !== undefined) {
    throw new Error('environment_chat_request_invalid');
  }
  return Object.freeze({
    session_id: sessionId ?? null,
    runtime: runtime ?? null,
    model: model ?? null,
    text,
    source,
    action_id: source === 'repair_prefill' ? actionId as string : null,
  });
}

/** The abort body holds only `request_id`, which the write channel removes. */
export function decodeEnvironmentChatAbortRequest(fields: Readonly<Record<string, unknown>>): Readonly<Record<string, never>> {
  if (Object.keys(fields).length !== 0) throw new Error('environment_chat_request_invalid');
  return Object.freeze({});
}

export function environmentChatTextTooLong(text: string): boolean {
  return [...text].length > ENVIRONMENT_CHAT_TEXT_MAX_CHARS;
}

export interface EnvironmentChatAcceptedV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly kind: typeof ENVIRONMENT_CHAT_ACCEPTED_KIND;
  readonly session_id: string;
  readonly turn_id: string;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('environment_chat_invalid');
  return value as Readonly<Record<string, unknown>>;
}

function exactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) throw new Error('environment_chat_invalid');
}

export function decodeEnvironmentChatAccepted(value: unknown): EnvironmentChatAcceptedV1 {
  const body = record(value);
  exactKeys(body, ['protocol', 'kind', 'session_id', 'turn_id']);
  if (body.protocol !== ENVIRONMENT_CHAT_PROTOCOL || body.kind !== ENVIRONMENT_CHAT_ACCEPTED_KIND
    || !isEnvironmentChatSessionId(body.session_id) || !isEnvironmentChatSessionId(body.turn_id)) throw new Error('environment_chat_invalid');
  return Object.freeze({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_ACCEPTED_KIND, session_id: body.session_id, turn_id: body.turn_id });
}

// ---------------------------------------------------------------------------
// Doc write whitelist

export interface EnvironmentDocZone {
  readonly id: string;
  /** The runtime whose config the zone holds; null for rh's own state. */
  readonly runtime: 'claude' | 'codex' | 'pi' | null;
  /** The home-relative path, with no leading or trailing `/`. */
  readonly path: string;
  /** True for a directory tree; false for one file. */
  readonly tree: boolean;
  /** For a JSON file: the only top-level keys that a write may change. Null allows the whole file. */
  readonly json_keys: readonly string[] | null;
  /** For a JSON file: the top-level keys that only a confirmed rh command may change. */
  readonly confirmed_keys?: readonly string[];
}

/**
 * The files the agent may write: rh's own state and each runtime's hooks and
 * skills. Excluded on purpose: `~/.claude.json` holds Claude's credentials next
 * to its MCP servers, `~/.codex/config.toml` holds Codex's sandbox and approval
 * policy next to its MCP servers, and `~/.claude/settings.json` holds
 * permissions, so a write there may change only `hooks`.
 */
export const ENVIRONMENT_DOC_ZONES: readonly EnvironmentDocZone[] = Object.freeze([
  // The first match wins. `security` holds the findings that the owner reviewed, so a file tool may not change it.
  { id: 'repo_harness_config', runtime: null, path: '.repo-harness/config.json', tree: false, json_keys: null, confirmed_keys: Object.freeze(['security']) },
  { id: 'repo_harness', runtime: null, path: '.repo-harness', tree: true, json_keys: null },
  { id: 'claude_settings', runtime: 'claude', path: '.claude/settings.json', tree: false, json_keys: Object.freeze(['hooks']) },
  { id: 'claude_hooks', runtime: 'claude', path: '.claude/hooks', tree: true, json_keys: null },
  { id: 'claude_skills', runtime: 'claude', path: '.claude/skills', tree: true, json_keys: null },
  { id: 'codex_hooks', runtime: 'codex', path: '.codex/hooks.json', tree: false, json_keys: null },
  { id: 'codex_skills', runtime: 'codex', path: '.codex/skills', tree: true, json_keys: null },
  { id: 'agents_skills', runtime: 'codex', path: '.agents/skills', tree: true, json_keys: null },
  { id: 'pi_extensions', runtime: 'pi', path: '.pi/agent/extensions', tree: true, json_keys: null },
  { id: 'pi_skills', runtime: 'pi', path: '.pi/agent/skills', tree: true, json_keys: null },
].map(zone => Object.freeze(zone)) as EnvironmentDocZone[]);

/** rh's operator state (audit log, chat sessions, locks) stays out of the agent's reach. */
const EXCLUDED_TREES = Object.freeze(['.repo-harness/operator']);
const CREDENTIAL_NAME = /(?:^|[._-])(?:credentials?|auth|tokens?|secrets?|passwords?|passwd|api[_-]?keys?|private[_-]?key)(?:[._-]|$)|^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|keychain)$/iu;
export const ENVIRONMENT_DOC_PATH_MAX_CHARS = 1024;
export const ENVIRONMENT_DOC_CONTENT_MAX_BYTES = 256 * 1024;

export type EnvironmentDocRefusal =
  | 'path_invalid'
  | 'outside_whitelist'
  | 'operator_state'
  | 'credential_file'
  | 'code_repository';

export type EnvironmentDocPlace =
  | { readonly ok: true; readonly zone: EnvironmentDocZone; readonly display: string; readonly relative: string }
  | { readonly ok: false; readonly code: EnvironmentDocRefusal };

function within(relative: string, base: string): boolean {
  return relative === base || relative.startsWith(`${base}/`);
}

/** Splits a home-relative path; null when a segment is empty, `.` or `..`. */
function segments(relative: string): readonly string[] | null {
  const parts = relative.split('/');
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..' && !part.includes('\\')) ? parts : null;
}

// An absolute path in `/` form: POSIX `/...` or a Windows drive `C:/...`. The host turns native `\\` separators into `/` first.
const SLASH_ABSOLUTE = /^(?:\/|[A-Za-z]:\/)/u;

function isSlashAbsolute(path: string): boolean {
  return SLASH_ABSOLUTE.test(path);
}

/**
 * Where one requested path falls. `requested` is the agent's path: `~/...` or
 * an absolute path. Every path is in `/` form, also on Windows. `resolved` is the real absolute path that the host found
 * after it resolved every link; both must name the same home-relative place.
 * `code_roots` are the registered repositories and `in_git_work_tree` says
 * whether git finds a work tree at the file's directory. A code repository
 * refuses every write, whatever zone holds it.
 */
export function placeEnvironmentDoc(input: {
  readonly home: string;
  readonly requested: string;
  readonly resolved: string;
  readonly code_roots: readonly string[];
  readonly in_git_work_tree: boolean;
}): EnvironmentDocPlace {
  const home = input.home.replace(/\/+$/u, '');
  if (!isSlashAbsolute(home) || input.requested.length === 0 || input.requested.length > ENVIRONMENT_DOC_PATH_MAX_CHARS
    || CONTROL.test(input.requested)) return { ok: false, code: 'path_invalid' };
  const relativeOf = (path: string): string | null => {
    if (path.startsWith('~/')) return path.slice(2);
    if (path.startsWith(`${home}/`)) return path.slice(home.length + 1);
    return null;
  };
  const requested = relativeOf(input.requested);
  const resolved = relativeOf(input.resolved);
  if (requested === null) return isSlashAbsolute(input.requested) || input.requested.startsWith('~') ? { ok: false, code: 'outside_whitelist' } : { ok: false, code: 'path_invalid' };
  const parts = segments(requested);
  if (parts === null) return { ok: false, code: 'path_invalid' };
  // A link that leaves the requested place is outside the whitelist, wherever it points.
  if (resolved === null || resolved !== requested) return { ok: false, code: 'outside_whitelist' };
  if (EXCLUDED_TREES.some(tree => within(requested, tree))) return { ok: false, code: 'operator_state' };
  // On a case-insensitive disk another spelling of a new file is the same file, so it may not reach a wider zone.
  if (ENVIRONMENT_DOC_ZONES.some(candidate => candidate.confirmed_keys !== undefined
    && requested !== candidate.path && requested.toLowerCase() === candidate.path)) return { ok: false, code: 'outside_whitelist' };
  const zone = ENVIRONMENT_DOC_ZONES.find(candidate => candidate.tree ? within(requested, candidate.path) && requested !== candidate.path : requested === candidate.path);
  if (zone === undefined) return { ok: false, code: 'outside_whitelist' };
  if (parts.some(part => CREDENTIAL_NAME.test(part))) return { ok: false, code: 'credential_file' };
  const absolute = `${home}/${requested}`;
  if (input.in_git_work_tree || input.code_roots.some(root => {
    const base = root.replace(/\/+$/u, '');
    return base.length > 0 && (absolute === base || absolute.startsWith(`${base}/`) || base.startsWith(`${absolute}/`));
  })) return { ok: false, code: 'code_repository' };
  return { ok: true, zone, display: `~/${requested}`, relative: requested };
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as unknown[];
    return left.length === other.length && left.every((item, index) => sameJson(item, other[index]));
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.hasOwn(right, key) && sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export type EnvironmentDocContentRefusal =
  | 'content_too_large'
  | 'content_has_secret'
  | 'existing_has_secret'
  | 'content_has_redaction'
  | 'json_invalid'
  | 'json_key_not_allowed'
  | 'confirmation_required';

// The masks that a read puts in place of a path or a secret. A write that adds one would put the mask on disk.
const REDACTION_MARKS = Object.freeze([PRIVATE_PATH, ENVIRONMENT_CHAT_WITHHELD, 'REDACTED]']);

/** True when the public form of a text hides a part of it. */
export function hasEnvironmentChatMask(publicText: string): boolean {
  return REDACTION_MARKS.some(mark => publicText.includes(mark));
}

/**
 * The content rule of one write. Credentials are a hard boundary: new content
 * that holds a secret is refused, and so is a file that already holds one,
 * because a rewrite could move or drop it. New content may not add a read
 * mask (`[private path]`, `[withheld]`, `[REDACTED]`). A JSON zone with
 * `json_keys` may change only those top-level keys, and a zone with
 * `confirmed_keys` may change every key but those.
 */
export function checkEnvironmentDocContent(zone: EnvironmentDocZone, before: string | null, after: string): EnvironmentDocContentRefusal | null {
  if (new TextEncoder().encode(after).length > ENVIRONMENT_DOC_CONTENT_MAX_BYTES) return 'content_too_large';
  if (hasUnredactedSecret(after)) return 'content_has_secret';
  if (before !== null && hasUnredactedSecret(before)) return 'existing_has_secret';
  if (REDACTION_MARKS.some(mark => after.includes(mark) && !(before ?? '').includes(mark))) return 'content_has_redaction';
  const { json_keys: allowed, confirmed_keys: confirmed = [] } = zone;
  if (allowed === null && confirmed.length === 0) return null;
  const next = jsonObject(after);
  const previous = before === null ? {} : jsonObject(before);
  if (next === null || previous === null) return 'json_invalid';
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (allowed === null ? !confirmed.includes(key) : allowed.includes(key)) continue;
    if (Object.hasOwn(previous, key) !== Object.hasOwn(next, key) || !sameJson(previous[key], next[key])) {
      return allowed === null ? 'confirmation_required' : 'json_key_not_allowed';
    }
  }
  return null;
}

/**
 * The content of a key update in a JSON zone with `json_keys`: the file on disk
 * with the given top-level keys replaced and every other key kept as it is.
 * The agent never sends the other keys, so a value that a read masked stays
 * on disk unchanged. The result passes the same content rule as a whole write.
 */
export function mergeEnvironmentDocKeys(
  zone: EnvironmentDocZone,
  before: string | null,
  values: unknown,
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly code: EnvironmentDocContentRefusal } {
  if (zone.json_keys === null) return { ok: false, code: 'json_key_not_allowed' };
  if (typeof values !== 'object' || values === null || Array.isArray(values) || Object.keys(values).length === 0) return { ok: false, code: 'json_invalid' };
  const allowed = zone.json_keys;
  if (Object.keys(values).some(key => !allowed.includes(key))) return { ok: false, code: 'json_key_not_allowed' };
  const previous = before === null ? {} : jsonObject(before);
  if (previous === null) return { ok: false, code: 'json_invalid' };
  // The file keeps its own indent; a new file takes two spaces.
  const indent = /\n([ \t]+)"/u.exec(before ?? '')?.[1] ?? '  ';
  const content = `${JSON.stringify({ ...previous, ...values }, null, indent)}\n`;
  const refusal = checkEnvironmentDocContent(zone, before, content);
  return refusal === null ? { ok: true, content } : { ok: false, code: refusal };
}

// ---------------------------------------------------------------------------
// Repair actions

export type EnvironmentRepairPlan =
  | { readonly kind: 'run'; readonly argv: readonly string[] }
  /** The worker tiers have no repair command: the owner confirms a table that the seat tier tools propose. */
  | { readonly kind: 'seat_tiers' }
  | { readonly kind: 'command_only'; readonly reason: 'hard_boundary' | 'not_allowed' | 'no_command' };

const INSTALL_HOST = /^rh install --target (claude|codex|pi|antigravity) --location global$/u;
// Credentials, login, permissions and deletion stay with the user.
const HARD_BOUNDARY = /\b(?:login|logout|auth|credentials?|tokens?|secrets?|keys?|passwords?|permissions?|sandbox|approval|rm|del|delete|remove|uninstall|clean|prune|purge|reset|revoke)\b/iu;

/**
 * The setup repair commands the agent may run, with fixed argv and no shell:
 * the user-level adapter install of one host and the install of both default
 * hosts. Every other command, for example
 * `rh init --repo <path>` (a repository write), comes back as the command for
 * the user to run.
 */
export function environmentRepairPlan(command: string | null): EnvironmentRepairPlan {
  if (command === null) return { kind: 'command_only', reason: 'no_command' };
  const host = INSTALL_HOST.exec(command);
  if (host !== null) return { kind: 'run', argv: Object.freeze(['install', '--target', host[1]!, '--location', 'global']) };
  if (command === 'rh install --target both') return { kind: 'run', argv: Object.freeze(['install', '--target', 'both']) };
  if (command === 'rh seats pool --json') return { kind: 'seat_tiers' };
  return { kind: 'command_only', reason: HARD_BOUNDARY.test(command) ? 'hard_boundary' : 'not_allowed' };
}

// ---------------------------------------------------------------------------
// The public view

export const ENVIRONMENT_CHAT_TOOL_CATEGORIES = Object.freeze(['check', 'repair', 'read', 'write', 'other'] as const);
export type EnvironmentChatToolCategory = typeof ENVIRONMENT_CHAT_TOOL_CATEGORIES[number];
export const ENVIRONMENT_CHAT_TOOL_STATES = Object.freeze(['running', 'ok', 'failed', 'refused'] as const);
export type EnvironmentChatToolState = typeof ENVIRONMENT_CHAT_TOOL_STATES[number];
export const ENVIRONMENT_CHAT_TURN_STATES = Object.freeze(['running', 'completed', 'aborted', 'failed'] as const);
export type EnvironmentChatTurnState = typeof ENVIRONMENT_CHAT_TURN_STATES[number];
export const ENVIRONMENT_CHAT_CLEANUP_STATES = Object.freeze(['pending','confirmed','unknown'] as const);
export type EnvironmentChatCleanupState = typeof ENVIRONMENT_CHAT_CLEANUP_STATES[number];
export const ENVIRONMENT_CHAT_LAUNCH_STATES=Object.freeze(['pending','confirmed','not_started','unknown'] as const);
export type EnvironmentChatLaunchState=typeof ENVIRONMENT_CHAT_LAUNCH_STATES[number];
export const ENVIRONMENT_CHAT_RECHECK_STATES = Object.freeze(['running', 'passed', 'still_failing', 'unavailable'] as const);
export type EnvironmentChatRecheckState = typeof ENVIRONMENT_CHAT_RECHECK_STATES[number];

export interface EnvironmentChatToolV1 {
  readonly name: string;
  readonly category: EnvironmentChatToolCategory;
  readonly state: EnvironmentChatToolState;
  /** The `~` path of the file that the call wrote; null for every other call. */
  readonly file: string | null;
  /** The refusal code when the rh tool refused the call; null otherwise. */
  readonly refusal: string | null;
}

export interface EnvironmentChatRecheckV1 {
  readonly action_id: string;
  readonly state: EnvironmentChatRecheckState;
  /** Timestamp of the ready setup observation, not when the UI first saw it. */
  readonly collected_at: string | null;
}

export interface EnvironmentChatTurnV1 {
  readonly turn_id: string;
  readonly source: EnvironmentChatSource;
  readonly action_id: string | null;
  readonly prompt: string;
  readonly state: EnvironmentChatTurnState;
  /** Owned native process and served tools are separate from the turn result. */
  readonly cleanup: EnvironmentChatCleanupState;
  readonly launch:EnvironmentChatLaunchState;
  readonly reply: string;
  readonly tools: readonly EnvironmentChatToolV1[];
  readonly recheck: EnvironmentChatRecheckV1 | null;
}

/** A completed answer can only offer confirmation when its preview tool succeeded. */
export function isEnvironmentSeatTiersPreview(turn: EnvironmentChatTurnV1): boolean {
  return turn.state === 'completed' && turn.reply.trim() !== ''
    && turn.tools.some(tool => tool.name === 'preview_seat_tiers' && tool.category === 'read' && tool.state === 'ok');
}

export interface EnvironmentChatViewV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly kind: typeof ENVIRONMENT_CHAT_VIEW_KIND;
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly active_turn: string | null;
  /** The completed turn whose seat-tier preview is still available for owner confirmation. */
  readonly pending_seat_tiers_turn: string | null;
  readonly turns: readonly EnvironmentChatTurnV1[];
}

export const ENVIRONMENT_CHAT_HISTORY_KIND = 'repo-harness.environment-chat-history' as const;
export const ENVIRONMENT_CHAT_HISTORY_LIMIT = 100;
export interface EnvironmentChatHistoryV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly kind: typeof ENVIRONMENT_CHAT_HISTORY_KIND;
  /** False means the bounded current-profile observation was incomplete. */
  readonly complete: boolean;
  readonly sessions: readonly { readonly session_id: string; readonly runtime: EnvironmentChatRuntimeId }[];
}

export function decodeEnvironmentChatHistory(value: unknown): EnvironmentChatHistoryV1 {
  const data = record(value);
  exactKeys(data, ['protocol', 'kind', 'complete', 'sessions']);
  if (data.protocol !== ENVIRONMENT_CHAT_PROTOCOL || data.kind !== ENVIRONMENT_CHAT_HISTORY_KIND
    || typeof data.complete !== 'boolean' || !Array.isArray(data.sessions) || data.sessions.length > ENVIRONMENT_CHAT_HISTORY_LIMIT) throw new Error('environment_chat_invalid');
  const ids = new Set<string>();
  const sessions = data.sessions.map(raw => {
    const item = record(raw);
    exactKeys(item, ['session_id', 'runtime']);
    if (!isEnvironmentChatSessionId(item.session_id) || ids.has(item.session_id)
      || typeof item.runtime !== 'string' || !isEnvironmentChatRuntimeId(item.runtime)) throw new Error('environment_chat_invalid');
    ids.add(item.session_id);
    return Object.freeze({ session_id: item.session_id, runtime: item.runtime });
  });
  return Object.freeze({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_HISTORY_KIND,
    complete: data.complete, sessions: Object.freeze(sessions) });
}

export const ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND = 'repo-harness.environment-chat-draft-scope' as const;
export interface EnvironmentChatDraftScopeV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly kind: typeof ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND;
  readonly profile: string;
  readonly thread: string | null;
  readonly session_id: string | null;
}

export function decodeEnvironmentChatDraftScope(value: unknown): EnvironmentChatDraftScopeV1 {
  const data = record(value);
  exactKeys(data, ['protocol', 'kind', 'profile', 'thread', 'session_id']);
  const digest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
  if (data.protocol !== ENVIRONMENT_CHAT_PROTOCOL || data.kind !== ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND
    || !digest(data.profile) || (data.session_id === null ? data.thread !== null
      : !isEnvironmentChatSessionId(data.session_id) || !digest(data.thread))) throw new Error('environment_chat_invalid');
  return Object.freeze({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND,
    profile: data.profile, thread: data.thread as string | null, session_id: data.session_id as string | null });
}

/** The served rh tools by name, with their category. */
export const ENVIRONMENT_CHAT_TOOLS: Readonly<Record<string, EnvironmentChatToolCategory>> = Object.freeze({
  setup_check: 'check',
  run_repair_action: 'repair',
  read_config_file: 'read',
  write_config_file: 'write',
  update_config_keys: 'write',
  read_seat_tiers: 'read',
  preview_seat_tiers: 'read',
  apply_seat_tiers: 'repair',
  read_security_findings: 'read',
  preview_security_review: 'read',
  apply_security_review: 'repair',
});

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
const SERVED_PREFIX = `mcp__${ENVIRONMENT_CHAT_MCP_SERVER}__`;

/** The public name of a native tool: the served rh tool name, or `tool` for a name that is not plain. */
export function environmentChatToolName(native: string): { readonly name: string; readonly category: EnvironmentChatToolCategory } {
  const bare = native.startsWith(SERVED_PREFIX) ? native.slice(SERVED_PREFIX.length) : native;
  if (Object.hasOwn(ENVIRONMENT_CHAT_TOOLS, bare)) return { name: bare, category: ENVIRONMENT_CHAT_TOOLS[bare]! };
  return { name: TOOL_NAME.test(bare) ? bare : 'tool', category: 'other' };
}

const DISPLAY_FILE = /^~\/[^\0\r\n]{1,1024}$/u;
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/u;

function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) throw new Error('environment_chat_invalid');
  return value as T;
}

function decodeTool(value: unknown): EnvironmentChatToolV1 {
  const tool = record(value);
  exactKeys(tool, ['name', 'category', 'state', 'file', 'refusal']);
  if (typeof tool.name !== 'string' || !TOOL_NAME.test(tool.name)) throw new Error('environment_chat_invalid');
  if (tool.file !== null && (typeof tool.file !== 'string' || !DISPLAY_FILE.test(tool.file) || tool.file.includes('/../'))) throw new Error('environment_chat_invalid');
  if (tool.refusal !== null && (typeof tool.refusal !== 'string' || !REFUSAL_CODE.test(tool.refusal))) throw new Error('environment_chat_invalid');
  return Object.freeze({
    name: tool.name,
    category: oneOf(tool.category, ENVIRONMENT_CHAT_TOOL_CATEGORIES),
    state: oneOf(tool.state, ENVIRONMENT_CHAT_TOOL_STATES),
    file: tool.file as string | null,
    refusal: tool.refusal as string | null,
  });
}

function decodeTurn(value: unknown): EnvironmentChatTurnV1 {
  const turn = record(value);
  exactKeys(turn, ['turn_id', 'source', 'action_id', 'prompt', 'state', 'reply', 'tools', 'recheck', ...(Object.hasOwn(turn,'cleanup')?['cleanup']:[]),...(Object.hasOwn(turn,'launch')?['launch']:[])]);
  const state=oneOf(turn.state,ENVIRONMENT_CHAT_TURN_STATES);
  const cleanup=Object.hasOwn(turn,'cleanup')?oneOf(turn.cleanup,ENVIRONMENT_CHAT_CLEANUP_STATES):'unknown';
  const launch=Object.hasOwn(turn,'launch')?oneOf(turn.launch,ENVIRONMENT_CHAT_LAUNCH_STATES):'unknown';
  if(state==='running'&&(cleanup==='confirmed'||launch==='not_started')||state!=='running'&&launch==='pending')throw new Error('environment_chat_invalid');
  if (!isEnvironmentChatSessionId(turn.turn_id)) throw new Error('environment_chat_invalid');
  const source = oneOf(turn.source, ENVIRONMENT_CHAT_SOURCES);
  if (source === 'repair_prefill' ? typeof turn.action_id !== 'string' || !ACTION_ID.test(turn.action_id) : turn.action_id !== null) throw new Error('environment_chat_invalid');
  if (!isLocalEnvironmentChatText(turn.prompt) || !isLocalEnvironmentChatText(turn.reply)) throw new Error('environment_chat_invalid');
  if (!Array.isArray(turn.tools)) throw new Error('environment_chat_invalid');
  let recheck: EnvironmentChatRecheckV1 | null = null;
  if (turn.recheck !== null) {
    const value = record(turn.recheck);
    // Old persisted receipts have no observation timestamp and cannot hide a current failure.
    exactKeys(value, Object.hasOwn(value, 'collected_at') ? ['action_id', 'state', 'collected_at'] : ['action_id', 'state']);
    if (value.action_id !== turn.action_id || typeof value.action_id !== 'string') throw new Error('environment_chat_invalid');
    const state = oneOf(value.state, ENVIRONMENT_CHAT_RECHECK_STATES);
    const collectedAt = Object.hasOwn(value, 'collected_at') ? value.collected_at : null;
    if (collectedAt !== null && (typeof collectedAt !== 'string' || !Number.isFinite(Date.parse(collectedAt))
      || state === 'running' || state === 'unavailable')) throw new Error('environment_chat_invalid');
    recheck = Object.freeze({ action_id: value.action_id, state, collected_at: collectedAt });
  }
  return Object.freeze({
    turn_id: turn.turn_id,
    source,
    action_id: turn.action_id as string | null,
    prompt: turn.prompt,
    state, cleanup, launch,
    reply: turn.reply,
    tools: Object.freeze(turn.tools.map(decodeTool)),
    recheck,
  });
}

/** The closed view decoder that the server applies before it answers and the desktop applies on read. */
export function decodeEnvironmentChatView(value: unknown): EnvironmentChatViewV1 {
  const view = record(value);
  exactKeys(view, ['protocol', 'kind', 'session_id', 'runtime', 'active_turn', 'pending_seat_tiers_turn', 'turns']);
  if (view.protocol !== ENVIRONMENT_CHAT_PROTOCOL || view.kind !== ENVIRONMENT_CHAT_VIEW_KIND || !isEnvironmentChatSessionId(view.session_id)) throw new Error('environment_chat_invalid');
  if (typeof view.runtime !== 'string' || !isEnvironmentChatRuntimeId(view.runtime)) throw new Error('environment_chat_invalid');
  if (!Array.isArray(view.turns)) throw new Error('environment_chat_invalid');
  const turns = view.turns.map(decodeTurn);
  const running = turns.filter(turn => turn.state === 'running'||turn.cleanup==='pending');
  if (view.active_turn === null ? running.length !== 0 : running.length !== 1 || running[0]!.turn_id !== view.active_turn) throw new Error('environment_chat_invalid');
  const pending = view.pending_seat_tiers_turn;
  if (pending !== null && (!isEnvironmentChatSessionId(pending) || !turns.some(turn => turn.turn_id === pending && isEnvironmentSeatTiersPreview(turn)))) throw new Error('environment_chat_invalid');
  return Object.freeze({
    protocol: ENVIRONMENT_CHAT_PROTOCOL,
    kind: ENVIRONMENT_CHAT_VIEW_KIND,
    session_id: view.session_id,
    runtime: view.runtime,
    active_turn: view.active_turn as string | null,
    pending_seat_tiers_turn: pending as string | null,
    turns: Object.freeze(turns),
  });
}

/**
 * The recheck result of one action from a fresh setup snapshot: the action
 * passes only when the snapshot is ready and no longer lists the check. A
 * snapshot that could not be read is `unavailable`, never `passed`.
 */
export function environmentRecheckState(actionId: string, snapshot: { readonly status: string; readonly checks: readonly { readonly id: string }[] } | null): Exclude<EnvironmentChatRecheckState, 'running'> {
  if (snapshot === null || snapshot.status !== 'ready') return 'unavailable';
  return snapshot.checks.some(check => check.id === actionId) ? 'still_failing' : 'passed';
}

/** Only a strictly newer, verified pass can suppress a failure from an earlier snapshot. */
export function environmentFixedChecks(rechecks: ReadonlyMap<string, EnvironmentChatRecheckV1>, collectedAt: string | null): ReadonlySet<string> {
  const out = new Set<string>();
  const shown = collectedAt === null ? NaN : Date.parse(collectedAt);
  if (!Number.isFinite(shown)) return out;
  for (const [id, receipt] of rechecks) {
    if (receipt.action_id === id && receipt.state === 'passed' && receipt.collected_at !== null && Date.parse(receipt.collected_at) > shown) out.add(id);
  }
  return out;
}

/** The prefill text of one repair action: the issue, the expected state and the suggested command. The user edits or sends it. */
export function environmentRepairPrefill(check: { readonly title: string; readonly detail: string; readonly command: string | null }, labels: {
  readonly issue: string; readonly expected: string; readonly command: string; readonly expected_text: string;
}): string {
  const clean = (text: string) => text.replace(/\r\n?/gu, '\n').replace(new RegExp(CONTROL.source, 'gu'), ' ').trim();
  const lines = [`${labels.issue}: ${clean(check.title)}`];
  const detail = clean(check.detail);
  if (detail.length > 0) lines.push(detail);
  lines.push(`${labels.expected}: ${labels.expected_text}`);
  if (check.command !== null) lines.push(`${labels.command}: ${clean(check.command)}`);
  return lines.join('\n');
}
