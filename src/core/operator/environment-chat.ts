import { MODEL_FAMILY_LABELS } from '../board/seats-settings';
import { hasUnredactedSecret, SECRET_STEPS, SECRET_TOKEN_PATTERNS } from '../security/secret-patterns';
import type { RedactionSpan } from '../security/secret-text-utils';
import { collectCurlAuthSpans } from '../security/secret-shell-curl';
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
export const ENVIRONMENT_CHAT_SOURCES = Object.freeze(['typed', 'repair_prefill'] as const);
export type EnvironmentChatSource = typeof ENVIRONMENT_CHAT_SOURCES[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const RUNTIME_ID = /^[a-z][a-z0-9-]{0,63}$/u;
/** A setup check id, for example `status.adapter.claude`. */
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
// C0 controls except tab and newline, and DEL.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/u;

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
// Text redaction

/** The one text of a withheld field. */
export const ENVIRONMENT_CHAT_WITHHELD = '[withheld]';
const PUBLIC_TEXT_MAX_CHARS = 20_000;
// A `/` starts an absolute path unless a word character, `.`, `-`, `/` or `~` precedes it. `~/x` stays a home path.
const ABSOLUTE_PATH = /(?<![\p{L}\p{N}\p{M}_./~-])\/[^\s"'`)\]>}]+|(?<![\p{L}\p{N}\p{M}_])[A-Za-z]:[\\/][^\s"'`)\]>}]*/gu;
const PRIVATE_PATH = '[private path]';
// `--token x`, `--api-key="x"`, also with the escaped quotes of JSON text. A variable, a `<placeholder>` and a mask stay readable.
const SECRET_FLAG = /(?<![\w-])(--?(?:[a-z0-9]+[-_])*(?:token|secret|password|passwd|passphrase|api[-_]?key|credentials?)(?:=|[ \t]+(?!-)))(?!(?:\\?")?\$[a-z_{(]|[<[])(?:\\"(?:(?!\\")[^\r\n])*\\"|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|(?:[^\s"'`\\]|\\[^"\s])+)/giu;
// The value of a curl credential header, for example `-H "x-api-key: x"`, `-sH "X-Auth-Token: Bearer x"` or `-H x-api-key:"x"`.
const HEADER_FLAG = String.raw`(?<![\w-])(?:-[a-z0-9]*H|--(?:proxy-)?header)(?:=|(?:[ \t]|\\\n)*)`;
const HEADER_NAME = String.raw`(?:[a-z0-9]+[-_])*(?:[a-z0-9]*(?:token|secret|password|passwd|passphrase|key|credentials?|authorization|auth|jwt)|pat)[ \t]*`;
// The names of the later scans, which can only add masks: the header names and these stores of a credential.
const ENTRY_NAME = String.raw`(?:${HEADER_NAME}|(?:[a-z0-9]+[-_])*(?:[a-z0-9]*(?:cookies?|connection[-_. ]?string)|bearer)[ \t]*)`;
// The rest of a shell word. A `"` before `,`, `}`, `]` or the end of the text ends a JSON string and opens no segment.
const HEADER_SEGMENT = String.raw`(?:\$\([^)\n]*\)|\\"(?:(?!\\")[^\n])*(?:\\")?|"(?!\s*(?:[,}\]]|$))(?:\\.|[^"\\\n])*"?|'[^'\n]*'?|\\[^\n]|[^\s"'\\])`;
const HEADER_QUOTED = new RegExp(String.raw`(${HEADER_FLAG}\$?(\\?["'])${HEADER_NAME}:[ \t]*)((?:(?!\2)(?:\\.|[^\n]))*)(\2?)(${HEADER_SEGMENT}*)`, 'giu');
const HEADER_BARE = new RegExp(String.raw`(${HEADER_FLAG}(?:\$?(\\?["'])${HEADER_NAME}\2|${HEADER_NAME}):[ \t]*)(${HEADER_SEGMENT}+)`, 'giu');
const HEADER_SCHEME = /^(?:token|bearer|basic)[ \t]+(?=\S)/iu;
// A value that is only a variable, a `<placeholder>` or a mask stays readable.
const HEADER_REFERENCE = /^(?:(?:token|bearer|basic)[ \t]+)?(?:\$[a-z_]\w*|\$\{[a-z_]\w*\}|\$\([^)]*\)|<[^<>]*>|\[[^[\]]*\])$/iu;

const readableHeader = (value: string) => /^\s*$/u.test(value) || HEADER_REFERENCE.test(value.replace(/^(?:\\?["'])+|(?:\\?["'])+$/gu, ''));
const HEADER_STEPS: readonly ((text: string) => readonly RedactionSpan[])[] = [
  text => matchSpans(text, HEADER_QUOTED, ([all, head, quote, value, close, tail]) => readableHeader(tail === '' ? value! : value! + close + tail) ? all
    : `${head}${HEADER_SCHEME.exec(value!)?.[0] ?? ''}[REDACTED]${tail === '' ? close : quote}`),
  text => matchSpans(text, HEADER_BARE, ([all, head, , value]) => readableHeader(value!) ? all : `${head}[REDACTED]`),
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// JSON text and a nested `bash -c` put more backslashes and quotes before a value. An argument list has the flag and the
// value in two strings.
const FLAG_START = String.raw`(?:(?<![\w-])|(?<=\\[nrt]))`;
const FLAG_ITEM = String.raw`(?<item>\\*["']\s*,\s*)`;
const QUOTES = String.raw`(?:\\*["'])+`;
// The start of the value in `--token x` or `--api-key="x"`.
const FLAG_VALUE = new RegExp(String.raw`${FLAG_START}--?(?:[a-z0-9]+[-_])*(?:token|secret|password|passwd|passphrase|api[-_]?key|credentials?)`
  + String.raw`(?:${FLAG_ITEM}(?<open>\\*["'])|(?:=|(?=(?<gap>(?:[ \t]|\\+[\nnt])+))\k<gap>(?<![ \t](?=-)))(?<open>(?:\\*\$)?${QUOTES})?)`, 'giu');
// The start of the value in a curl header, for example `-H "x-api-key: ` or `-sH "X-Auth-Token: `.
const HEADER_VALUE = new RegExp(String.raw`${FLAG_START}(?:-[a-z0-9]{0,64}H|--(?:proxy-)?header)(?:=|${FLAG_ITEM}|(?:[ \t]|\\+[\nnt])*)`
  + String.raw`(?:(?:\\*\$)?(?<open>${QUOTES})[ \t]*${HEADER_NAME}(?<shut>\k<open>)?|${HEADER_NAME}):[ \t]*`, 'giu');
// The first part of a bare value, and the parts without a space that a shell joins to a value. The lookahead takes a whole run of quotes.
const VALUE_FIRST = new RegExp(String.raw`^(?:\$\([^)]*\)|(?=(${QUOTES}))\1(?:(?!\1)(?:\\[^\n]|[^\\\n]))*\1|\\+[^ \t\n"'\\]|\\+ |[^ \t\n"'\\])`, 'u');
// `stop` is the end of the string around the command.
const valueParts = (stop: string) => ({
  joined: new RegExp(String.raw`^(?:\$\([^)]*\)|(?!${stop})(?=(${QUOTES}))\1(?:(?!\1)[^ \t\n\\])*\1|\\+[^ \t\n"'\\]|\\+ |[^ \t\n"'\\])*`, 'u'),
  end: new RegExp(String.raw`^(?:[ \t\n]|$|${stop})`, 'u'),
});
const STRING_END = String.raw`(?:[ \t]*$|\s*[,}\]])`;
const VALUE_PARTS = new Map([
  ['', valueParts('(?!)')],
  ['"', valueParts(String.raw`(?:\\+["']|')*"${STRING_END}`)],
  ["'", valueParts(String.raw`(?:\\+["']|")*'${STRING_END}`)],
]);
// A value with a flag or an open command substitution in it: the end of the value is not certain.
const NEXT_FLAG = /(?:^|[^\w:-]|\\[nrt])-|:--|^(?:\\*["'])*`[^`]*$/u;
// `$'a\'b'`: a backslash can hide the closing quote, so the end of the value is not certain.
const ANSI_ESCAPE = /\$\\*'.*\\/su;
// A flag value in single quotes, for example `'$x'`, and `"<x>"` or `"[x]"` are not references.
const FLAG_LITERAL = /^(?:\\*")*(?:\\*'|(?<=")[<[])/u;
// A value that is only a variable, a `<placeholder>` or a mask stays readable. The quotes next to it are a pair.
// A header can have a scheme before it.
const REFERENCE_BODY = String.raw`(?:\$[a-z_]\w*|\$\{[a-z_]\w*\}|\$\([^)]*\)|<[^<>"'\\]*>|\[[^[\]"'\\]*\])`;
const reference = (body: string) => new RegExp(String.raw`^(?:\\*["'])*?(?:(\\*["'])${body}\1(?:\\*["'])*|${body})$`, 'iu');
const FLAG_REFERENCE = reference(REFERENCE_BODY);
const HEADER_VALUE_REFERENCE = reference(String.raw`(?:(?:token|bearer|basic)[ \t]+)?${REFERENCE_BODY}`);

/** Finds the value after each start. When the end of a value is not certain, the span covers the rest of the line. */
function valueSpans(text: string, starts: RegExp): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  // The quote of the string that is open at `seen`, on its own line.
  let around = '';
  let seen = 0;
  starts.lastIndex = 0;
  for (let start = starts.exec(text); start !== null; start = starts.exec(text)) {
    const { open = '', shut, item } = start.groups ?? {};
    const at = starts.lastIndex;
    const line = /^(?:\\\n|[^\n])*/u.exec(text.slice(at))![0];
    for (; seen < start.index; seen++) {
      const char = text[seen]!;
      if (char === '\n') around = '';
      else if (char === '\\' && around !== "'" && text[seen + 1] !== '\n') seen++;
      else if (around === '' ? char === '"' || char === "'" : char === around) around = around === '' ? char : '';
    }
    const { joined, end: valueEnd } = VALUE_PARTS.get(around)!;
    const quote = shut === undefined ? open.replace(/^\\*\$/u, '') : '';
    const depth = quote.search(/[^\\]/u);
    let end = 0;
    while (quote !== '' && end < line.length && !line.startsWith(quote, end)) {
      // A backslash is literal in single quotes. In double quotes, the number of backslashes tells if a quote is part of the value.
      const run = quote.endsWith("'") ? 0 : /^\\*/u.exec(line.slice(end, end + 256))![0].length;
      end += run === 0 ? 1 : run % (2 * depth + 2) === depth && line.startsWith(quote, end + run - depth) ? run - depth : run + 1;
    }
    end = Math.min(end, line.length);
    const value = line.slice(0, end);
    const close = quote !== '' && end < line.length ? quote : '';
    end = value.length + close.length;
    const listed = item !== undefined && close !== '';
    if (value === '' && !listed) end += VALUE_FIRST.exec(line.slice(end))?.[0].length ?? 0;
    if (listed && value.startsWith('-')) {
      starts.lastIndex = at;
      continue;
    }
    if (!listed) end += joined.exec(line.slice(end))?.[0].length ?? 0;
    const word = line.slice(0, end);
    // An odd number of `'` can leave a quoted part open.
    const paired = (quote + word).split("'").length % 2 === 1;
    const certain = listed || paired && !NEXT_FLAG.test(word) && !ANSI_ESCAPE.test(text.slice(start.index, at) + word) && valueEnd.test(line.slice(end));
    const literal = starts === FLAG_VALUE && FLAG_LITERAL.test(quote + word);
    if (certain && (/^\s*$/u.test(listed ? value : word) || !literal && (starts === FLAG_VALUE ? FLAG_REFERENCE : HEADER_VALUE_REFERENCE).test(quote + word))) {
      starts.lastIndex = at + end;
      continue;
    }
    // The quotes of a header and of a list item stay.
    const keeps = starts === HEADER_VALUE || item !== undefined;
    const kept = keeps && certain && close !== '' && word.endsWith(close) ? close.length : 0;
    const scheme = starts === HEADER_VALUE ? HEADER_SCHEME.exec(value)?.[0].length ?? 0 : 0;
    const next = at + (certain ? end : line.length);
    spans.push({ start: keeps ? at + scheme : at - open.length, end: next - kept });
    starts.lastIndex = next;
  }
  return spans;
}

// A secret name in JSON, YAML, TOML, code or a header line. These names with `key` are not secret.
const SECRET_NAME = new RegExp(String.raw`(?:^|[^a-z0-9])${ENTRY_NAME}$`, 'iu');
const KEY_ALONE = /(?:^|[^a-z0-9_-])[_-]*key$/iu;
const KEY_OF_SECRET = /(?:api|secret|private|access|auth|signing|encryption|master|service|session|deploy|ssh|openai|anthropic)[^a-z0-9]+key$/iu;
// The word before `key` must be complete, and an ordinary word such as `monkey` has no separator. So `CACHE_KEY` and
// `hotkey` are open, but `CONVERSION_KEY` and `DAEMON_KEY` are not.
const WORD_START = String.raw`(?:^|[^A-Za-z0-9]|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))`;
const anyCase = (words: string) => words.replace(/[a-z]/gu, letter => `[${letter}${letter.toUpperCase()}]`);
const OPEN_KEY = new RegExp(`${WORD_START}(?:${anyCase('(?:pub|public|foreign|cache|env|sort|stable|idempotency|journal|partition|theme|version)[-_]?key|(?:hot|shortcut)key')}|${anyCase('(?:turn|mon|don|tur|whis|joc|hoc)')}(?:key|KEY))$`, 'u');
const NAME_PLACE = /\s+(?:(?:at|for|from|in|of|on)\s|\()/giu;
/** In a name with spaces, the secret name can also stand before a place, for example `secret access key for s3`. */
const anyName = (name: string, test: (end: string) => boolean) => {
  const end = name.slice(-128);
  return test(end) || Array.from(end.matchAll(NAME_PLACE)).some(({ index }) => test(end.slice(0, index)));
};
const secretName = (name: string) => anyName(name, end => SECRET_NAME.test(end) && !(KEY_ALONE.test(end) && !KEY_OF_SECRET.test(end)) && !OPEN_KEY.test(end));
// A list can also have a plural name. `keys` alone is a usual word.
const SECRET_NAMES = /(?:passwords|passphrases|secrets|connection[-_. ]?strings|(?:api|secret|access|private|auth|signing|encryption)[-_. ]?keys|(?:api|access|auth|refresh|bearer|bot|session)[-_. ]?tokens)$/iu;
// `tokens` alone can also be a count or an object, for example of a design system.
const TOKENS = /^tokens$/iu;
const TOKEN_COUNT = /^\s*(["']?)\d[\d.,_]*[ \t]*(?:[kmb]|tokens?)?\1[\s,;)\]}]*(?:[ \t]#.*)?$/iu;
const secretObject = (name: string) => secretName(name) || anyName(name, end => SECRET_NAMES.test(end));
const secretList = (name: string) => secretObject(name) || TOKENS.test(name);
/** `secrets: inherit` is a word of a workflow file. */
const secretEntry = (name: string, value: string) => secretName(name)
  || secretList(name) && !/^[\s,;)\]}]*(?:[ \t]#.*)?$/u.test(value) && !(/(?:^|\.)secrets$/iu.test(name) && /^\s*(["']?)inherit\1[\s,;)\]}]*(?:[ \t]#.*)?$/u.test(value)) && !(TOKENS.test(name) && TOKEN_COUNT.test(value));
// A flag with one of these words can stand alone, for example `--ask-password`.
const FLAG_ALONE = /^--?(?:ask|get|no|print|prompt|read|require|reset|show|skip|use|with|without)[-_]/iu;
const FLAG_NAME = String.raw`--?(?:[a-z0-9]+[-_])*(?:token|secret|password|passwd|passphrase|api[-_]?key|credentials?)`;
const LISTED_FLAG = new RegExp(`^${FLAG_NAME}$`, 'iu');
const INLINE_FLAG = new RegExp(`^${FLAG_NAME}=`, 'iu');
// `token="$(cat "$file")"` in a shell command: the inner quotes are not the end of the value.
const SHELL_COMMAND = /^"\$\((?:[^()"\n]|(?<=[ =])"[^"\n]*"(?=[ )]))*\)"/u;
// A header or a YAML entry in backticks.
const HEADER_TICK = /(?<=^|[\s,[({=:"'])`[ \t]*(?<name>[\w-]+)[ \t]*:[ \t]*/gmu;
// A header flag in an argument list, and the item with its header.
const LISTED_HEADER = /^(?:-[a-z0-9]{0,64}H|--(?:proxy-)?header)$/iu;
const HEADER_ITEM = new RegExp(String.raw`^(?<flag>-[a-z0-9]{0,64}H|--(?:proxy-)?header=)?[ \t]*${ENTRY_NAME}:[ \t]*`, 'iu');
const HEADER_WORD = /^(?:(?:token|bearer|basic|digest|apikey)[ \t]+)?\S+$/iu;
// A number, a boolean or a workflow expression in a header line stays readable, and in an authorization header a scheme that is alone.
const HEADER_PLAIN = /^(?:true|false|null|\d+|\$\{\{[^{}]*\}\})$/iu;
const SCHEME_NAME = /auth(?:orization)?$/iu;
const schemeAlone = (name: string, value: string) => SCHEME_NAME.test(name) && /^(?:bearer|basic|token)$/iu.test(value);
// A name and a colon in a line. A YAML value has a space before it.
const LINE_ENTRY = /(?:"(?<double>(?:[^"\\\n]|\\[^\n]){1,256})"|'(?<single>[^'\n]{1,256})'|(?<bare>(?=[\d_.$/@-]*[a-z])[\w.$/@-]+))[ \t]*:(?<gap>[ \t]*)/iuy;
// A part of a line before a name: a list, quote or diff marker, a bracket, a place in a file, a time or a log level.
const LINE_PREFIX = /[ \t]*(?:[-*+<>|→•]|\[(?=[\w-]+:[ \t])|\[[^[\]\n]{0,64}\]|[^\s:"'[\]{}]{1,256}:\d+[:-]|\d[\dTZ:.,+-]*[)→|]?|(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR)\b:?)[ \t]*/uy;
// The line number or diff marker before the indentation of a quoted file.
const LINE_GUTTER = /[ \t]*\d+(?:→|\t|:|-(?=[ \t]|$)|[ \t]*\|)|[\w./-]{1,256}\.\w+:\d+[:-]|[+>]/uym;
const LINE_LABEL_TEXT = String.raw`[ \t]*(?:#+|\/\/+|\*|;+|(?:(?:\[[^[\]\n]{0,64}\]|\d[\dTZ:.,+-]*)[ \t]+){0,3}(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR)\b:?)(?=[ \t])`;
const LINE_INDENT = new RegExp(String.raw`^([ \t]*\d+(?:→|\t|:|-(?=[ \t])|[ \t]*\|)|[\w./-]{1,256}\.\w+:\d+[:-]|[-+>]|${LINE_LABEL_TEXT})?([ \t]*)(\S?)`, 'u');
// A line of a diff in an object that starts on a line without a mark.
const DIFF_INDENT = /^([-+](?=[ \t]))?([ \t]*)(\S?)/u;
// The same text at the start of each line of a comment or a log.
const LINE_LABEL = new RegExp(`^${LINE_LABEL_TEXT}`, 'u');
// The entries that describe an object, for example `{name: x, value: y}`. They are labels, not credentials.
const PLAIN_ENTRY = /^(?:name|id|type|kind|title|description)$/iu;
// `type: "Bearer x"` holds a credential.
const SCHEME_VALUE = /^\s*(["']?)(?:bearer|basic|token|digest|apikey)[ \t]+[^\s"',}]+\1[ \t]*(?:[,}\]\n#]|$)/iu;
const plainEntry = (name: string, value: string) => PLAIN_ENTRY.test(name) && !SCHEME_VALUE.test(value);
// An object with only plain values and strings, and its entries.
const FLAT_VALUE = String.raw`(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'|[^\s,:#{}[\]"'&*!|>%@\x60][^,:#{}[\]"'\n]*)`;
const FLAT_ENTRY = new RegExp(String.raw`["']?(?<key>[\w.$-]+)(?:["'][ \t]*:|:(?=[ \t]))[ \t]*(?<value>${FLAT_VALUE})`, 'gu');
const FLAT_OBJECT = new RegExp(String.raw`^\{[ \t]*(?:${FLAT_ENTRY.source.replace(/\?<\w+>/gu, '?:')}(?:(?<=["'])[ \t]*)?(?:,[ \t]*|(?=\})))+\}$`, 'u');
// A template with only names, for example `{{ .Values.token | quote }}`.
const TEMPLATE = /^\{\{-?\s*[\w.$]+(?:\s*\|\s*\w+)*\s*-?\}\}[,;]?$/u;
// `ApiKey` and `db_password` are names. `Password` can also start a sentence.
const COMPOUND = /[._$/@-]|[a-z\d][A-Z]/u;
// A value without quotes that is not a credential: an empty value, a workflow expression, an environment variable of code, or a type.
const PLAIN_VALUE = /^(?:~|null|none|(?:[a-z]+ ){0,2}redacted|private path|true|false|yes|no|on|off|undefined|\d{1,3}|\$\{\{[^{}]*\}\}|(?:process\.|import\.meta\.)?env\.\w+|(?:readonly )?(?:string|number|boolean|unknown|object|any|str|String)(?:\[\])?(?: \| (?:string|number|null|undefined|None))*)[,;]?$/iu;
// JSON text has no other values without quotes.
const JSON_PLAIN = /^(?:-?\d[\d.e+-]*|true|false|null)[\s,}\]]*$/iu;
// An explanation after a usual word, for example `password: the password of the account`.
const PROSE = /^(?:[Aa]n?|any|each|for|from|if|in|is|it|must|no|not|only|see|set|that|[Tt]he|this|to|use|when|which|with|your)(?:[ \t]+(?:\p{Lu}?[\p{Ll}'’-]+|\p{Lu}{1,4}|\d+(?:\.\d+)+)[,)]*){2,}[.:;]?$/u;
// The first line of an HTTP request or response, also in the output of `curl -v`.
const HTTP_START = /^(?:[<>*][ \t]*)?(?:[A-Z]{3,10}[ \t]+\S+[ \t]+HTTP\/[\d.]+|HTTP\/[\d.]+[ \t]+\d{3})/u;
// A header such as `Content-Type: x`. The lines after it can also be headers.
const HTTP_FIELD = /^(?:[<>*][ \t]*)?(?<name>[A-Z][a-z]+(?:-[A-Z][A-Za-z]*)+):[ \t]/u;
// The tags and anchors before a YAML value.
const PROPERTIES = /^(?:[!&][^\s,[\]{}]*(?:[ \t]+|$))+/u;
const QUOTED_KEY = String.raw`"(?:[^"\\\n]|\\.)*"[ \t]*:`;
const ANY_KEY = String.raw`(?:${QUOTED_KEY}|'[^'\n]*'[ \t]*:|[\w$.-]+[ \t]*:)`;
// The text after a complete value: brackets that close, a comment, or the next pair, also in the next object.
const valueEnd = (key: string) => new RegExp(String.raw`^[ \t]*(?:[;)\]}, \t]*(?:$|(?<=[ \t])(?:#|//|/\*))|[)\]}]*[ \t]*,[ \t]*${key}|[)\]}]+[ \t]*,[{[ \t]*${key})`, 'u');
const QUOTED_END = valueEnd(QUOTED_KEY);
const ENCLOSED_END = valueEnd(ANY_KEY);
const PLAIN_END = /^[;)\]}, \t]*(?:$|(?<=[ \t])(?:#|\/\/|\/\*))/u;
const nextKey = (key: string) => new RegExp(String.raw`^[ \t]*[)\]}]*[ \t]*,[ \t]*(?=${key})`, 'u');
const NEXT_QUOTED_KEY = nextKey(QUOTED_KEY);
const NEXT_KEY = nextKey(ANY_KEY);
const MARK_AT_END = /(?<=[\s:=])[!&][^\s,[\]{}]*(?<!:)$/u;
const BLOCK_SCALAR = /^(?:[!&][\w!:/.-]*[ \t]+)*[|>][-+\d]{0,2}(?:[ \t]+#[^\\]*)?$/u;
// A mask of an earlier redaction, also one that keeps a prefix such as `sk-[REDACTED]`, and the end of its sentence, for example `token=[redacted]. Run: x`.
const MASK = `(?:${['[REDACTED]', ...SECRET_TOKEN_PATTERNS.map(({ replacement }) => replacement)].map(escapeRegExp).join('|')})`;
const MASKED = new RegExp(String.raw`^${MASK}(?:\.(?=\s)|\.?\s*$)`, 'iu');
const FLOW_MASK = /^\[(?:redacted|private path)\]/iu;
/** True for a value that holds only masks, so a second redaction does not change it. */
const isMasked = (value: string) => ONLY_MASKS.test(value);
const ONLY_MASKS = new RegExp(String.raw`^[\s[({<]*(?:(?:token|bearer|basic)[ \t]+)?${MASK}(?:[\s"',]+${MASK})*[\])}>]*[.,;]?\s*$`, 'iu');
// Lines that an earlier redaction masked one by one: the names in them and the comments after the first line stay, and each value is a mask.
const MASKED_NOTE = String.raw`(?<=(?:\n|^[ \t]*(?:\{|\[(?=[ \t]*["'{[])))[^\n]*)(?<=\s)#[^\n]*`;
const MASKED_NAME = new RegExp(String.raw`(?:"[^"\n]{1,64}"|'[^'\n]{1,64}'|[\p{L}\p{N}_.$/@+~-][\p{L}\p{N}_.$/@+~ -]{0,63})[ \t]*:(?=(?:[\s"'{[|>+-]|(?:token|bearer|basic) |(?<=\s)#[^\n]*\n)*${MASK})`, 'giu');
const MASKED_PART = new RegExp(String.raw`(?:\b(?:token|bearer|basic) )?${MASK}|\[private path\]|<[^<>\d=\n]+>|${MASKED_NOTE}`, 'giu');
const masksOnly = (value: string) => {
  if (!/(?:REDACTED|private path)\]/u.test(value)) return false;
  // Each step removes the names next to a mask, so a name can also hold other names.
  let rest = value;
  for (let step = 0, before = ''; step < 8 && rest !== before; step++) [before, rest] = [rest, rest.replace(MASKED_NAME, '')];
  return /^[\s"'{}[\],|>+-]*$/u.test(rest.replace(MASKED_PART, ''));
};
const ESCAPE = /^\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|([nrtbf"'\\/]))/u;
const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\n', t: '\t', b: ' ', f: ' ' };

/** A string in a text. `start` and `end` are the places of its content, and `size` is the length of each quote. */
interface TextString {
  readonly start: number;
  readonly end: number;
  readonly size: number;
}

/** The end of the content of the string that opens at `from`, or -1 when the line or the text ends first. */
function stringEnd(text: string, from: number, quote: string): number {
  const start = from + quote.length;
  if (quote.length === 3) {
    let end = start;
    while (end < text.length && !text.startsWith(quote, end)) end += text[end] === '\\' && quote === '"""' ? 2 : 1;
    if (end >= text.length) return -1;
    while (text[end + 3] === quote[0]) end++;
    return end;
  }
  for (let end = start; end < text.length && text[end] !== '\n'; end++) {
    if (text[end] === quote) return end;
    if (text[end] !== '\\') continue;
    // The first of two backslashes escapes the second, and in TOML and a shell both are literal.
    if (text[end + 1] === '\\') {
      end++;
      continue;
    }
    // A backslash is literal in single quotes of TOML and of a shell, but not of code. So `\'` ends the string only before the end of the entry.
    if (quote === '"' || text[end + 1] === "'" && !/^'[ \t]*(?:$|[\n#}\]]|,\s*(?:$|["'[{\]}\d#+-]|(?:true|false)\b|[\w."'-]+\s*[=:]))/u.test(text.slice(end + 1, end + 160))) end++;
  }
  return -1;
}

const YAML_PLACE = /(?:(?::|(?:^|\n)[ \t]*-)[ \t]+(?:[!&]\S*[ \t]+)*|([[,]\s*))$/u;
const YAML_SINGLE = /'(?:[^'\\\n]|\\(?!'')|'')*'(?=[ \t]*(?:$|[\n,#}\]]))/uy;

/** Finds each string of a text, and the lines where the quotes do not make pairs, so the place of a string is not certain. */
function textStrings(text: string, toml: boolean): { strings: TextString[]; unsure: { start: number; end: number }[]; comments: { start: number; end: number }[] } {
  const strings: TextString[] = [];
  const unsure: { start: number; end: number }[] = [];
  const comments: { start: number; end: number }[] = [];
  const lineAt = (at: number) => {
    const end = text.indexOf('\n', at);
    if (at < (unsure.at(-1)?.end ?? -1)) return;
    unsure.push({ start: text.lastIndexOf('\n', at - 1) + 1, end: end === -1 ? text.length : end });
  };
  // In a complete TOML text, each `#` outside a string starts a comment, and each quote there opens a string.
  for (let at = 0; toml && at < text.length; at++) {
    const char = text[at]!;
    if (char === '#') {
      const next = text.indexOf('\n', at);
      comments.push({ start: at + 1, end: next === -1 ? text.length : next });
      if (next === -1) break;
      at = next;
    } else if (char === '"' || char === "'") {
      const quote = text.startsWith(char.repeat(3), at) ? char.repeat(3) : char;
      const start = at + quote.length;
      const end = quote === "'" ? text.indexOf(quote, start) : stringEnd(text, at, quote);
      strings.push({ start, end, size: quote.length });
      at = end + quote.length - 1;
    }
  }
  if (toml) return { strings, unsure, comments };
  let triples = true;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    // A quote in a comment is not a part of the text around it.
    const mark = char === '#' ? 1 : text.startsWith('//', at) ? 2 : 0;
    const last = strings.at(-1);
    if (mark > 0 && (/^\s?$/u.test(text[at - 1] ?? '') || char === '#' && last !== undefined && last.end + last.size === at && /^#(?:[ \t][^"'\n]*)?(?:\n|$)/u.test(text.slice(at)))) {
      const next = text.indexOf('\n', at);
      comments.push({ start: at + mark, end: next === -1 ? text.length : next });
      // This quote can also open a string, for example `'# x'` in a cut text.
      if (/^["']$/u.test(text[at - 1] ?? '')) lineAt(at);
      if (next === -1) break;
      at = next;
      continue;
    }
    // An escape outside a string shows that the text is a part of a string.
    if (char === '\\') lineAt(at++);
    if (char !== '"' && (char !== "'" || /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 1), at)) && !/(?:^|[^\w'"])[bfru]{1,2}$/iu.test(text.slice(Math.max(0, at - 3), at)))) continue;
    // The `'s` after `config.toml` in backticks, brackets or bold text opens no string. After a quote it can be a part of a value.
    if (char === "'" && /^[`"'*)\]}]'s(?![\w'])/u.test(text.slice(Math.max(0, at - 1), at + 3))) {
      lineAt(at);
      if (!/["']/u.test(text[at - 1]!)) continue;
    }
    // In a YAML value, `''` in single quotes is one quote.
    YAML_SINGLE.lastIndex = at;
    const place = char === "'" ? YAML_PLACE.exec(text.slice(Math.max(0, at - 64), at)) : null;
    const yaml = place === null || place[1] !== undefined && /^'{3}[^\n]*?'{3}/u.test(text.slice(at)) ? 0 : YAML_SINGLE.exec(text)?.[0].length ?? 0;
    if (yaml > 0) {
      // In a cut text, `'''` can also be the end of a TOML string.
      if (text.startsWith("'''", at)) lineAt(at);
      strings.push({ start: at + 1, end: at + yaml - 1, size: 1 });
      at += yaml - 1;
      continue;
    }
    let quote = triples && text.startsWith(char.repeat(3), at) ? char.repeat(3) : char;
    let end = stringEnd(text, at, quote);
    if (end === -1 && quote.length === 3) {
      triples = false;
      lineAt(at);
      quote = char;
      end = stringEnd(text, at, quote);
    }
    if (end === -1) {
      lineAt(at);
      const next = text.indexOf('\n', at);
      if (next === -1) break;
      at = next;
      continue;
    }
    const after = end + quote.length;
    if (/^\w$/u.test(text[after] ?? '') || char === '"' && /\w/u.test(text[at - 1] ?? '')) lineAt(at);
    strings.push({ start: at + quote.length, end, size: quote.length });
    at = after - 1;
  }
  return { strings, unsure: triples ? unsure : [{ start: 0, end: text.length }], comments };
}

/** Decodes the escapes of a part of a text, with the place of each character. */
function unescaped(text: string, start: number, end: number): [string, number[]] {
  let out = '';
  const places: number[] = [];
  for (let at = start; at < end; at++) {
    places.push(at);
    const escape = text[at] === '\\' ? ESCAPE.exec(text.slice(at, Math.min(end, at + 10))) : null;
    const code = escape?.[1] ?? escape?.[2] ?? escape?.[3];
    // Each character keeps one place, also one of two code units.
    // `\r\n` is the end of one line.
    out += escape === null ? text[at]! : escape[4] === 'r' && text.startsWith('\\n', at + 2) ? ' ' : code === undefined ? ESCAPES[escape[4]!] ?? escape[4]! : String.fromCharCode(Math.min(Number.parseInt(code, 16), 0xffff));
    if (escape !== null) at += escape[0].length - 1;
  }
  return [out, places];
}

/** The bare name before the end of a text, for example `env.api_key`. */
function bareName(text: string): string {
  let start = text.length;
  while (start > 0 && /[\w.$-]/u.test(text[start - 1]!)) start--;
  return text.slice(start);
}

/** True for a value that is only a reference or a placeholder. `[a` and `b]` on two lines are not a placeholder. */
// A placeholder such as `<your-key>` has text, no digit and no `=`.
const isReference = (value: string) => HEADER_VALUE_REFERENCE.test(value) && !/^(?:\\*["'])*(?:(?:token|bearer|basic)[ \t]+)?[<[](?:\s*[\]>]|[^\]>]*[\d=])/iu.test(value) && !/[<[][^\]>]*\n/u.test(value);
/** The same for a value with certain ends: a quote is then a part of the value. */
const isExactReference = (value: string) => isReference(value) && !/["']/u.test(value);
const MEMBER = /^(?:[a-z_$][\w$]*\??\.)+(?<last>[a-z_$][\w$]*)[,;)]*$/iu;
/** True for a value without quotes that is not a credential: also a bracket that opens a block. In code, `options.token` is a name. */
const readable = (value: string) => /^(?:[[{(|>]|\[\s*\])?$/u.test(value) || PLAIN_VALUE.test(value) || TEMPLATE.test(value) || isReference(value.replace(/[,;]$/u, '')) || secretName(MEMBER.exec(value)?.groups!.last ?? '');

/** The path mask takes the backslash of `\\"/a/b\\" -u user:x`, so the curl rule also reads each such command in the first text. */
function curlSpans(text: string): RedactionSpan[] {
  return Array.from(text.matchAll(/(?:\\\n|[^\n])+/gu)).filter(([command]) => /curl/iu.test(command) && /[\\/][^\s"'`)\]>}]*\\["']/u.test(command))
    .flatMap(command => collectCurlAuthSpans(command[0]).map(({ start, end }) => ({ start: command.index + start, end: command.index + end })));
}

/** The part of a line that a reader sees as the value: without a comment after it. */
const withoutComment = (value: string) => value.replace(/(?:^|[ \t]+)#(?:[ \t].*)?$/u, '').trimEnd();

/** The same, also without a comment that has no space after its `#`, but not after a comma or an open bracket. */
const withoutNote = (value: string) => {
  const plain = value.replace(/(?:^|[ \t]+)#.*$/u, '').trimEnd();
  return /[,;[{(|>]$/u.test(plain) ? withoutComment(value) : plain;
};
/** A list with only references, for example `[$a, "${b}"]`, or an empty list. */
const REFERENCES = /^\[\s*(?:(["']?)(?:\$\w+|\$\{\w+\}|<[^<>"'\n]*>)\1\s*(?:,\s*|(?=\])))*\]$/u;

const LIST_OR_OBJECT = /^(?:\[|\{(?:$|[\s"'}]|[\w.$-]+[ \t]*:))/u;
/** The length of the string, list, object or JSON literal at the start of a value, or -1 when it does not end there. */
function closedLength(value: string): number {
  if (value.startsWith("'")) return /^'(?:[^']|'')*'/u.exec(value)?.[0].length ?? -1;
  if (value.startsWith('"')) return stringEnd(value, 0, '"') + 1 || -1;
  if (!LIST_OR_OBJECT.test(value)) return /^(?:true|false|null|-?\d[\d.eE+-]*)(?=[ \t]*[,;)\]}])/u.exec(value)?.[0].length ?? -1;
  let depth = 0;
  for (const { 0: part, index } of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[[\]{}]/gu)) {
    if (part === '[' || part === '{') depth++;
    else if (part.length === 1 && --depth === 0) return index + 1;
  }
  return -1;
}

// The text after a string or a bracket pair that ends a value: the end, or the next pair of compact JSON.
const WORD_END = /^[;)\]}]*(?:$|,(?:$|["'[{]|[\w$.-]+:))/u;
const WORD_PART = /"(?:[^"\\]|\\.)*"|'[^']*'|[[\]{},:]|\$\w+|\$\{\w+\}|[\w.+-]+/uy;
/** True for a value of one word that starts with a bracket or a quote but is no list, object or string, for example `[{x` or `""x`. */
function oddWord(value: string): boolean {
  const word = withoutComment(value);
  // In `"a # b"`, the `#` starts no comment.
  if (/\s/u.test(word) || MASKED.test(word) || word !== value.trimEnd() && /["']/u.test(value.slice(word.length))) return false;
  if (/^["']/u.test(word)) {
    const end = word.startsWith("'") ? /^'(?:[^']|'')*'/u.exec(word)?.[0].length ?? 0 : stringEnd(word, 0, '"') + 1;
    return end === 0 ? word.length > 1 : !WORD_END.test(word.slice(end));
  }
  if (!/^[[{]/u.test(word) || word.startsWith('{') && readable(word)) return false;
  const stack: string[] = [];
  let reference = false;
  let previous = '';
  WORD_PART.lastIndex = 0;
  for (let part = WORD_PART.exec(word)?.[0]; part !== undefined; part = WORD_PART.exec(word)?.[0]) {
    const next = word[WORD_PART.lastIndex];
    if (part === '[' || part === '{') {
      if (/[^[{,:]$/u.test(previous)) return true;
      stack.push(part);
    } else if (part === ']' || part === '}') {
      if (stack.pop() !== (part === ']' ? '[' : '{')) return true;
      if (stack.length === 0) return !WORD_END.test(word.slice(WORD_PART.lastIndex));
    } else if (part !== ',' && part !== ':') {
      if (/[^[{,:]$/u.test(previous)) return true;
      const key = stack.at(-1) === '{' && previous !== ':';
      if (key ? next !== ':' || part.startsWith('$') : !/^["'$]/u.test(part) && stack.includes('{') && !JSON_PLAIN.test(part)) return true;
      if (part.startsWith('$')) reference = true;
    }
    previous = part;
    if (next === undefined) return reference;
  }
  return true;
}

/** A value with its name. `start` and `end` are places in the text. A `literal` value is not a reference. */
interface NamedValue {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly literal?: boolean;
}

/** Finds each value without quotes that a line gives to a secret name, as in YAML and in a header, with the lines that continue it. */
const isHeader = (name: string) => name.includes('-') || /^(?:authorization|cookie)$/iu.test(name);
const headerPlain = (name: string, value: string) => schemeAlone(name, value) || HEADER_PLAIN.test(value) && !/^\d{4}/u.test(value);
const readableField = (value: string) => PLAIN_VALUE.test(value) || TEMPLATE.test(value) || !oddWord(value) && isReference(value);
function lineValues(text: string, { strings, comments }: ReturnType<typeof textStrings>, inside: (place: number) => boolean): NamedValue[] {
  const values: NamedValue[] = [];
  interface Line { readonly start: number; readonly body: number; readonly end: number; readonly http: '' | 'request' | 'field'; readonly enclosed: boolean }
  const lines: Line[] = [];
  // The number of open brackets before each line. A name in brackets can have other names after its value.
  let [depth, bracketAt, string, comment] = [0, 0, 0, 0];
  const depthAt = (place: number) => {
    for (; bracketAt < place; bracketAt++) {
      while (strings[string] !== undefined && strings[string]!.end <= bracketAt) string++;
      while (comments[comment] !== undefined && comments[comment]!.end <= bracketAt) comment++;
      if (strings[string] !== undefined && strings[string]!.start <= bracketAt) bracketAt = strings[string]!.end - 1;
      else if (comments[comment] !== undefined && comments[comment]!.start <= bracketAt) bracketAt = comments[comment]!.end - 1;
      else if (/[[{(]/u.test(text[bracketAt]!)) depth++;
      else if (/[\]})]/u.test(text[bracketAt]!)) depth = Math.max(0, depth - 1);
    }
    return depth;
  };
  let http: Line['http'] = '';
  // `-password:` is a removed line of a diff. The next lines with `-` are then no list.
  let [removed, label] = [false, ''];
  for (let start = 0; start <= text.length;) {
    const next = text.indexOf('\n', start);
    const end = next === -1 ? text.length : next;
    LINE_GUTTER.lastIndex = start;
    const line = text.slice(start, Math.min(end, start + 4096));
    removed = line.startsWith('-') && (removed || text[end + 1] === '-' && /^-["'\w][^:]*["'\w]:(?:\s|$)/u.test(line));
    if (label === '' || !line.startsWith(label) || /^\S/u.test(line.slice(label.length))) {
      label = LINE_LABEL.exec(line)?.[0] ?? '';
      if (!text.startsWith(label, end + 1) || /\S/u.test(text[end + 1 + label.length] ?? '')) label = '';
    }
    const body = Math.min(end, start + (label.length || (removed ? 1 : LINE_GUTTER.exec(text)?.[0].length ?? 0)));
    if (HTTP_START.test(line)) http = 'request';
    else if (!/\S/u.test(text.slice(body, end))) http = '';
    lines.push({ start, body, end, http, enclosed: depthAt(start) > 0 });
    if (http === '' && !secretName(HTTP_FIELD.exec(line)?.groups!.name ?? 'token')) http = 'field';
    start = end + 1;
  }
  // A line number belongs to the text only when the line of the name has one too: `12:x` can also be a part of a value.
  // A line with less indentation than the name is no part of the value, so there it is a line number again.
  const baseOf = (line: Line, gutter: boolean, column: number) => {
    const indent = /^[ \t]*/u.exec(text.slice(line.start, line.end))![0].length;
    return gutter || indent <= column ? line.body : line.start;
  };
  const firstOf = (line: Line, gutter: boolean, column: number) => {
    const base = baseOf(line, gutter, column);
    return base + /^[ \t]*/u.exec(text.slice(base, line.end))![0].length;
  };
  const entryAt = (place: number, end: number) => {
    LINE_ENTRY.lastIndex = place;
    const match = LINE_ENTRY.exec(text);
    if (match === null) return null;
    const { double, single, bare, gap } = match.groups!;
    const value = place + match[0].length;
    return { name: double === undefined ? single ?? bare! : unescaped(double, 0, double.length)[0].trim(), quoted: bare === undefined, spaced: gap !== '' || value >= end, value };
  };
  /** The last line of a value: each later line with more indentation than its name belongs to it. */
  const lastLine = (index: number, column: number, gutter: boolean) => {
    let last = index;
    for (let next = index + 1; next < lines.length; next++) {
      const first = firstOf(lines[next]!, gutter, column);
      if (first === lines[next]!.end) continue;
      if (first - baseOf(lines[next]!, gutter, column) <= column) break;
      last = next;
    }
    return last;
  };
  const add = (name: string, start: number, end: number, header = false) => {
    if (header) {
      values.push({ name, start, end, literal: oddWord(text.slice(start, end)) });
      return;
    }
    // The quotes of a value stay.
    const quote = /^["']/u.exec(text.slice(start, end))?.[0] ?? '';
    const close = quote !== '' && end - start > 1 && text[end - 1] === quote ? 1 : 0;
    const from = start + quote.length;
    const to = end - close;
    const value = quote === '' ? withoutNote(text.slice(from, to)) : text.slice(from, to).trim();
    // In `"$x`, the quote has no pair, so the value is not a reference.
    const literal = quote !== '' && close === 0 && value !== '';
    if (!literal && readable(value) && (value !== '' || withoutComment(text.slice(from, to)) === '')) return;
    values.push({ name, start: from, end: to, literal: literal || value === '' });
  };
  // A last comma stays.
  const odd = (name: string, start: number, word: string) => {
    values.push({ name, start, end: start + word.length - (word.endsWith(',') ? 1 : 0), literal: true });
  };
  /** Adds the value of a list item, or a value below its name, which goes to the end of the line `last`. */
  const addBelow = (name: string, start: number, at: number, last: number) => {
    const line = text.slice(start, lines[at]!.end);
    // A `#` in a list can be a part of a string.
    const item = line.replace(PROPERTIES, '').startsWith('[') ? line.trimEnd() : withoutComment(line);
    const content = item.replace(PROPERTIES, '');
    if (entryAt(start, lines[at]!.end)?.spaced === true || TOKENS.test(name) && (content.startsWith('{') || TOKEN_COUNT.test(content))) return;
    const end = last > at ? lines[last]!.end : start + item.length;
    const object = last === at && FLAT_OBJECT.test(content) ? start + item.length - content.length : -1;
    if (object !== -1) {
      for (const { 0: entry, index, groups } of content.matchAll(FLAT_ENTRY)) {
        const to = object + index + entry.length;
        if (!plainEntry(groups!.key!, groups!.value!)) add(name, to - groups!.value!.length, to);
      }
      return;
    }
    if (LIST_OR_OBJECT.test(content)) {
      if (last > at || !REFERENCES.test(content) && !MASKED.test(content)) values.push({ name, start, end, literal: true });
      return;
    }
    if (last === at && oddWord(line) && !(/^["']/u.test(line) && closedLength(line) === -1)) odd(name, start, item);
    else add(name, start, last > at ? end : lines[at]!.end);
  };
  // The lines of an object below a secret name. An entry such as `name` stays.
  const scopes: { name: string; last: number }[] = [];
  /** Finds the items of a list below its name, or the text of a value that starts below its name. The result is the last line, or -1. */
  const below = (name: string, index: number, column: number, gutter: boolean, prose: boolean) => {
    // An empty line or a comment can stand before the value and between the items.
    const filled = (at: number) => {
      while (at < lines.length && /^(?:#+(?:\s|$)|$)/u.test(text.slice(firstOf(lines[at]!, gutter, column), lines[at]!.end))) at++;
      return at;
    };
    let at = filled(index + 1);
    const head = lines[at];
    if (head === undefined) return -1;
    const dash = firstOf(head, gutter, column) - baseOf(head, gutter, column);
    const listed = (line: Line) => firstOf(line, gutter, column) - baseOf(line, gutter, column) === dash && /^-(?:[ \t]|$)/u.test(text.slice(firstOf(line, gutter, column), line.end));
    if (!listed(head)) {
      if (dash <= column) return -1;
      const start = firstOf(head, gutter, column);
      const last = lastLine(index, column, gutter);
      if (entryAt(start, head.end)?.spaced === true) {
        if (secretObject(name)) scopes.push({ name, last });
        return index;
      }
      if (!secretEntry(name, text.slice(start, lines[last]!.end)) || prose && PROSE.test(text.slice(start, head.end))) return index;
      addBelow(name, start, at, last);
      return last;
    }
    if (dash < column) return -1;
    while (at < lines.length && listed(lines[at]!)) {
      const { end } = lines[at]!;
      const first = firstOf(lines[at]!, gutter, column);
      const start = first + /^(?:-(?:[ \t]+|$))*/u.exec(text.slice(first, end))![0].length;
      const last = lastLine(at, dash, gutter);
      if (withoutComment(text.slice(start, end)) === '') {
        if (start < end) values.push({ name, start, end, literal: true });
        // The value of `-` is on the next line.
        const next = filled(at + 1);
        if (next <= last) addBelow(name, firstOf(lines[next]!, gutter, column), next, last);
      } else if (!(prose && PROSE.test(text.slice(start, end)))) addBelow(name, start, at, last);
      at = filled(last + 1);
    }
    if (secretObject(name)) scopes.push({ name, last: at - 1 });
    return index;
  };

  for (let index = 0; index < lines.length; index++) {
    const { start: raw, body, end, http, enclosed } = lines[index]!;
    const gutter = body > raw;
    const first = firstOf(lines[index]!, true, 0);
    let place = first;
    let bracket = false;
    let base = first;
    let labelled = false;
    while (scopes.length > 0 && scopes.at(-1)!.last < index) scopes.pop();
    const scope = scopes.at(-1);
    for (let step = 0; step < 8 && place < end; step++) {
      const entry = entryAt(place, end);
      const scoped = entry?.spaced === true && !secretObject(entry.name) && scope !== undefined && !plainEntry(entry.name, text.slice(entry.value, end));
      if (entry === null || !scoped && !secretList(entry.name)) {
        LINE_PREFIX.lastIndex = place;
        // A name that is not secret can also be a label before the entry, for example `header: x-api-key: x`.
        const label = entry?.spaced === true ? entry.value - place : LINE_PREFIX.exec(text)?.[0].length ?? 0;
        if (label === 0) break;
        // The lines below `INFO token:` have more indentation than the line, not than the name.
        labelled ||= !/^(?:[-*+>]|\d+[.:→|]?)?$/u.test(text.slice(place, place + label).trim());
        bracket = text.slice(place, place + label).trim() === '[';
        place += label;
        if (!labelled) base = place;
        continue;
      }
      const { quoted, spaced, value: start } = entry;
      const name = scoped ? scope!.name : entry.name;
      if (start > end || inside(start - 1)) break;
      const column = (labelled ? base : place) - body;
      const compound = quoted || COMPOUND.test(name);
      let value = text.slice(start, end).trimEnd();
      const alone = bracket && value.endsWith(']');
      if (alone) value = value.slice(0, -1);
      const shown = withoutComment(value);
      const plain = withoutNote(value);
      const header = !quoted && !scoped && isHeader(name);
      const last = alone || !header && !spaced ? index : lastLine(index, column, gutter);
      if (http !== '' && !quoted && !scoped && secretName(name)) {
        // The whole line is the value of a header.
        const field = http === 'field' ? value.replace(/[,;]$/u, '') : value;
        if (last > index) add(name, value === '' ? firstOf(lines[index + 1]!, gutter, column) : start, lines[last]!.end, true);
        else if (value !== '' && !headerPlain(name, field) && !(http === 'field' && readableField(field))) add(name, start, start + value.length, true);
        // With only a comment, a tag or an anchor on this line, a list can stand below it.
        index = spaced && plain.replace(PROPERTIES, '') === '' ? Math.max(last, below(name, index, column, gutter, false)) : last;
        break;
      }
      if (plain.replace(PROPERTIES, '') === '') {
        // The value starts below its name. In a header, a `#` starts no comment.
        const next = spaced ? below(name, index, column, gutter, !compound) : -1;
        if ((scoped || secretEntry(name, value)) && value !== '' && (header || !spaced || shown !== '' && (next === -1 || !/^!!(?:str|seq|map)$/u.test(plain)))) {
          // The lines after `#x` can also be a part of the value.
          const through = value.startsWith('#') && shown !== '' || header && next === -1 ? last : index;
          values.push({ name, start, end: through > index ? lines[through]!.end : start + value.length, literal: true });
        }
        index = Math.max(index, next);
        break;
      }
      if (!scoped && !secretEntry(name, value)) break;
      if (BLOCK_SCALAR.test(value) && spaced) {
        const last = lastLine(index, column, gutter);
        if (header && !/^[|>][-+\d]{0,2}$/u.test(value)) add(name, start, start + value.length, true);
        if (last > index) values.push({ name, start: firstOf(lines.slice(index + 1).find(line => firstOf(line, gutter, column) < line.end)!, gutter, column), end: lines[last]!.end, literal: true });
        index = last;
        break;
      }
      let to = start + value.length;
      if (header) {
        const field = value.replace(/[,;]$/u, '');
        // In an HTTP header, a `#` starts no comment.
        const literal = /^(?:x|proxy|set)-|^(?:authorization|cookie)$/iu.test(name) ? field : shown.replace(/[,;]$/u, '');
        if (last === index && (headerPlain(name, field) || readableField(literal))
          || !name.includes('-') && first !== place && PROSE.test(value)) break;
      } else {
        if (MASKED.test(shown)) break;
        // `check:token` is not an entry. A line such as `apikey:x` is a header.
        const whole = /^[\w-]+$/u.test(name);
        const length = closedLength(shown);
        const rest = length === -1 ? '' : value.slice(length);
        const inQuotes = /^["']/u.test(shown);
        const literal = /^[-\dtfn]/u.test(shown);
        // `apikey: [], user:x` is one value in a header line, so only a quoted name, or a string between brackets, can have a next pair.
        const pair = enclosed && inQuotes ? { next: NEXT_KEY, end: ENCLOSED_END } : quoted ? { next: NEXT_QUOTED_KEY, end: QUOTED_END } : { next: null, end: PLAIN_END };
        const next = length === -1 ? null : pair.next?.exec(rest) ?? null;
        const closed = length !== -1 && (next !== null || (inQuotes ? pair.end.test(rest) : /^[;)\]}, \t]*$/u.test(shown.slice(length))));
        if (closed && inQuotes) values.push({ name, start: start + 1, end: start + length - 1 });
        if (closed && !literal && last > index && !/,\s*$/u.test(rest)) {
          // Text below a string or a list that has more indentation.
          const from = firstOf(lines.slice(index + 1).find(line => firstOf(line, gutter, column) < line.end)!, gutter, column);
          const below = text.slice(from, lines[last]!.end);
          if (/[\p{L}\p{N}]/u.test(below) && entryAt(from, lines[last]!.end)?.spaced !== true && !/^(?:#|\/[/*])/u.test(below)) values.push({ name, start: from, end: lines[last]!.end, literal: true });
        }
        if (closed && next !== null) {
          place = start + length + next[0].length;
          continue;
        }
        if (!(closed && inQuotes) && (spaced || whole) && oddWord(value) && !(inQuotes && length === -1)) {
          odd(name, start, shown);
          break;
        }
        if (scoped && LIST_OR_OBJECT.test(shown)) {
          addBelow(name, start, index, last);
          break;
        }
        if (closed && !literal || length === -1 && LIST_OR_OBJECT.test(shown)) break;
        if (length !== -1 && !literal && (spaced || whole)) {
          // Text after a string or a list: the string is only a part of the value.
          values.push({ name, start, end: last > index ? lines[last]!.end : to, literal: true });
          index = last;
          break;
        }
        if (quoted && JSON_PLAIN.test(value) || !spaced && !whole || !compound && PROSE.test(shown)) break;
        if (value.endsWith(',')) to--;
      }
      add(name, start, last > index ? lines[last]!.end : to, header);
      index = last;
      break;
    }
  }
  return values;
}

/** Finds the lists with a secret name, for example `"db_password": ["x"]`, and the values without quotes in lists and in `{name: x}`. */
function flowValues(text: string, { strings, unsure, comments }: ReturnType<typeof textStrings>, complete: boolean): { items: Set<number>; values: NamedValue[] } {
  const items = new Set<number>();
  const values: NamedValue[] = [];
  // The open brackets. A list has the secret name that it belongs to, or `''`. `owner` is the secret name before the bracket.
  // An object below a secret name has that name in `object`, and each value in it is secret. `indent` is the indentation of its line.
  let stack: { list: boolean; name: string; owner: string; object: string; gutter: boolean; indent: number }[] = [];
  let [string, comment, from] = [0, 0, 0];
  // The text before the last comments, which can hold a name, and the place where it starts.
  let [carry, origin] = ['', 0];
  // The value without quotes that is open, and its name.
  let name = '';
  let value = -1;
  // In an object, the name of the open entry was read.
  let keyed = false;
  const close = (at: number) => {
    const shown = value === -1 ? '' : text.slice(value, at).trimEnd();
    const start = value + /^\s*/u.exec(shown)![0].length;
    if (!readable(shown.trim()) && !complete && secretEntry(name, shown)) values.push({ name, start, end: value + shown.length });
    value = -1;
  };
  const uncertain = (at: number) => unsure.some(({ start, end }) => start <= at && at <= end);
  /** The end of a line without the brackets and commas that close it. */
  const lineRest = (at: number) => at + Math.max(1, /^[^\n]*/u.exec(text.slice(at))![0].replace(/[\]},\s]+$/u, '').length);
  const named = (at: number) => {
    let before = (carry + text.slice(Math.max(from, at - 256), at)).trimEnd();
    // A YAML tag or anchor can stand between the name and the value.
    for (let mark = MARK_AT_END.exec(before); mark !== null; mark = MARK_AT_END.exec(before)) before = before.slice(0, mark.index).trimEnd();
    const separator = /(?::=|=>|[:=])$/u.exec(before)?.[0];
    if (separator === undefined) return '';
    const rest = before.slice(0, -separator.length).trimEnd();
    const previous = strings[string - 1];
    return rest === '' && previous !== undefined && previous.end + previous.size === origin ? unescaped(text, previous.start, previous.end)[0].trim() : bareName(rest);
  };
  for (let at = 0; at < text.length;) {
    while (strings[string] !== undefined && strings[string]!.start - strings[string]!.size < at) string++;
    while (comments[comment] !== undefined && comments[comment]!.start < at) comment++;
    const top = stack.at(-1);
    const next = strings[string];
    if (next !== undefined && next.start - next.size === at) {
      if (value !== -1 && /\S/u.test(text.slice(value, at))) {
        // The string is a part of the value, for example after a tag. In `x"y`, the end of the value is not certain.
        origin = from = at = uncertain(at) ? lineRest(at) : next.end + next.size;
        carry = '';
        string++;
        continue;
      }
      const waits = value !== -1;
      close(at);
      origin = from = at = next.end + next.size;
      carry = '';
      if (top?.list === true && top.name !== '') {
        // A list has no pairs, so the end of this list was not found.
        if (/^\s*:/u.test(text.slice(at, at + 64))) stack = [];
        else {
          items.add(string);
          [name, value] = [top.name, at];
        }
      } else if (top !== undefined && top.object !== '' && (waits || !keyed) && !/^\s*[:=]/u.test(text.slice(at, at + 64))) {
        items.add(string);
        [name, value] = [top.object, at];
      }
      string++;
      continue;
    }
    // In a list where the quotes do not make pairs, a `#` can be a part of a value.
    if (comments[comment]?.start === at && !(top?.list === true && top.name !== '' && uncertain(at))) {
      const mark = at - (text[at - 1] === '#' ? 1 : 2);
      const waits = value !== -1 && !/\S/u.test(text.slice(value, mark));
      if (!waits) close(mark);
      carry = (carry + text.slice(Math.max(from, mark - 256), mark)).slice(-256);
      const { end } = comments[comment++]!;
      // In a YAML list, `//x` is a value.
      if (top?.list === true && top.name !== '' && text[mark] === '/') values.push({ name: top.name, start: mark, end: Math.max(at, Math.min(end, lineRest(mark))), literal: true });
      from = at = end;
      if (waits) value = at;
      else if (top?.list === true && top.name !== '') [name, value] = [top.name, at];
      continue;
    }
    const char = text[at]!;
    if ((char === '"' || char === "'" && !/[\p{L}\p{N}]/u.test(text[at - 1] ?? '')) && (value !== -1 || top?.list === true && top.name !== '')) {
      // This quote has no pair, so each later value of the line can be a part of the list.
      if (value === -1) [name, value] = [top!.name, at];
      at = lineRest(at);
      continue;
    }
    if (char === '\n' && top?.list === true && top.name !== '' && /^\n[ \t]*[\w.-]+(?::[ \t\n]|[ \t]+=[ \t])/u.test(text.slice(at, at + 256))) {
      close(at);
      stack = [];
    } else if (char === '\n' && keyed && top !== undefined && top.object !== '' && (/["'][ \t]*:\s*$/u.test(text.slice(Math.max(0, at - 64), at))
      || value !== -1 && !/\S/u.test(text.slice(value, at)) && !/^\s*[\w"'.$-]+[ \t]*:/u.test(text.slice(at, at + 256)))) {
      // The value can stand on the line below its name.
    } else if (char === '\n' && top !== undefined && top.object !== '') {
      close(at);
      const [, gutter = '', indent, first] = (top.gutter ? LINE_INDENT : DIFF_INDENT).exec(text.slice(at + 1, at + 257))!;
      // The end of the object was not found.
      const column = indent!.length + (top.gutter ? 0 : gutter.length);
      if (first !== '' && (column < top.indent || column === top.indent && !/["'}\])]/u.test(first!))) stack[stack.length - 1] = { ...top, object: '' };
      else [name, value, keyed] = [top.object, at + 1 + gutter.length, false];
    } else if (char === '{' && TEMPLATE.test(/^\{\{[^{}\n]*\}\}/u.exec(text.slice(at, at + 256))?.[0] ?? '')) {
      at = text.indexOf('}}', at) + 2;
      continue;
    } else if (char === '{' && value !== -1 && text[at - 1] === '$') {
      // `${PW}` is a part of the value. Without its end, the value takes the rest of the line.
      const rest = /^\{[^{}\n]*\}/u.exec(text.slice(at))?.[0].length;
      at = rest === undefined ? lineRest(at) : at + rest;
      continue;
    } else if (char === '[' && FLOW_MASK.test(text.slice(at, at + 16))) {
      // A mask is no list.
      at = text.indexOf(']', at) + 1;
      continue;
    } else if (char === '[' || char === '{') {
      const list = named(at);
      close(at);
      const secret = secretObject(list) || char === '[' && !top?.object && TOKENS.test(list) ? list : top?.object ?? '';
      const inner = char === '{' ? '' : secret !== '' ? secret : top?.list === true ? top.name : '';
      // `token => {` starts a function.
      const listed = char === '{' && secret === '' && top?.list === true && secretObject(top.name);
      const object = listed ? top!.name : char === '{' && !/=>\s*$/u.test(text.slice(Math.max(0, at - 16), at)) ? secret : '';
      const [, gutter, indent] = LINE_INDENT.exec(text.slice(text.lastIndexOf('\n', at) + 1, at))!;
      stack.push({ list: char === '[', name: inner, owner: secretName(list) ? list : top?.list === true ? top.name : inner, object, gutter: gutter !== undefined, indent: indent!.length });
      if (inner + object !== '') [name, value, keyed] = [inner + object, at + 1, false];
    } else if (char === '}' && top !== undefined && top.object !== '' && value !== -1 && /[^\s{]$/u.test(text.slice(value, at)) && /[\p{L}\p{N}]/u.test(text[at + 1] ?? '')) {
      // In `a}b`, the bracket is a part of the value.
      at++;
      continue;
    } else if (char === ']' || char === '}') {
      close(at);
      const owner = stack.pop()?.owner ?? '';
      // In `[a]b`, the brackets are only a part of the value.
      if (owner !== '' && /^(?:[^\s,;:)\]}]|:\S)/u.test(text.slice(at + 1, at + 3))) [name, value] = [owner, at + 1];
    } else if (char === ',') {
      close(at);
      if (top?.list === true && top.name !== '') [name, value] = [top.name, at + 1];
      else if (top !== undefined && top.object !== '') [name, value, keyed] = [top.object, at + 1, false];
    } else if (/[:=]/u.test(char) && top !== undefined && top.object !== '' && !keyed && (value === -1 || /^\s*[\w.$/@-]*\??\s*$/u.test(text.slice(value, at)))) {
      // The text before is the name of an entry.
      if (plainEntry(named(at + 1), text.slice(at + 1, at + 257))) {
        [value, keyed] = [-1, true];
        at++;
        continue;
      }
      [name, value, keyed] = [top.object, at + (text.startsWith('=>', at) ? 2 : 1), true];
      at = value;
      continue;
    } else if (char === ':' && top?.list === false && /\s/u.test(text[at + 1] ?? '')) {
      const entry = named(at + 1);
      if (secretName(entry)) [name, value] = [entry, at + 1];
      else if (secretEntry(entry, /^[^\n,}]*/u.exec(text.slice(at + 1, at + 257))![0])) [name, value] = [entry, at + 1];
    } else if (char === '\n' && top?.list !== true && (text[at - 1] === ';' || !/^\s*\n[ \t]+(?![^\n,]*[\w"'?][ \t]*:(?:\s|$))[^\s}\]]/u.test(text.slice(at, at + 256)))) {
      // A value goes on in the next line, unless that line has its own entry.
      close(at);
    }
    at++;
  }
  close(text.length);
  return { items, values };
}

/** The parsers of the operator server. The desktop page imports this module for its decoders only and has no `Bun`. */
interface TextParsers {
  readonly TOML: { parse(text: string): unknown };
  readonly YAML: { parse(text: string): unknown };
}

/** This read is outside each `try`, so a runtime without the parsers cannot give a text. */
const textParsers = (): TextParsers => {
  const { TOML, YAML } = (globalThis as unknown as { Bun: TextParsers }).Bun;
  return { TOML, YAML };
};

const FIRST_MARK = 0xf0000;
const MARKS = /[\u{f0000}-\u{10fffd}]/gu;
const MARKS_START = /^[\u{f0000}-\u{10fffd}]/u;
const JSON_STRING = /"(?:[^"\\\n]|\\.)*"/gu;
type Range = readonly [start: number, end: number];
/** The parts of a text between the lines that match. */
const between = (lines: RegExp) => (text: string): Range[] => {
  const ranges: Range[] = [];
  let start = 0;
  for (const { index, 0: line } of text.matchAll(lines)) {
    if (index > start) ranges.push([start, index]);
    start = index + line.length;
  }
  return [...ranges, [start, text.length]];
};
/** The parts in and between fences. A fence ends with a line of the same sign that has at least its length. */
function fencedParts(text: string): Range[] {
  const ranges: Range[] = [];
  let start = 0;
  let open: string | null = null;
  for (const { index, 0: line, 1: fence, 2: info } of text.matchAll(/^[ \t]*(`{3,}|~{3,})(.*)$/gmu)) {
    if (open !== null && !(fence![0] === open[0] && fence!.length >= open.length && info!.trim() === '')) continue;
    open = open === null ? fence! : null;
    if (index > start) ranges.push([start, index]);
    start = index + line.length;
  }
  return [...ranges, [start, text.length]];
}
// The places where a text can change from prose to a document: a fence, also in a fence, a document marker, an empty line
// before a line without indentation, and each empty line.
const DOCUMENT_PARTS = Object.freeze([fencedParts, between(/^---[ \t]*$/gmu), between(/^[ \t]*\n(?=[^\s\-\]}])/gmu), between(/^[ \t]*$/gmu)]);
const PARAGRAPHS = DOCUMENT_PARTS.length - 1;
const PLAIN_NAME = /[{,]\s*[\p{L}_$][^\s:,{}[\]"]*\s*:/u;

/** Finds the end of each bracket that has one. A bracket in a string starts a reading of its own. */
function bracketEnds(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  const read = new Set<number>();
  let budget = 32 * (text.length + 1024);
  for (const { index: first } of text.matchAll(/[[{]/gu)) {
    if (read.has(first)) continue;
    const open: number[] = [];
    let quote = '';
    let before = '';
    for (let at = first; at < text.length && --budget > 0; at++) {
      const char = text[at]!;
      if (quote !== '') {
        if (char === '\\' && quote === '"') at++;
        else if (char === quote) quote = '';
        continue;
      }
      // In YAML an apostrophe can also stand in a word.
      if (char === '"' || char === "'" && /[[{,:]/u.test(before)) quote = char;
      else if (char === '[' || char === '{') {
        open.push(at);
        read.add(at);
      } else if ((char === ']' || char === '}') && open.length > 0) ends.set(open.pop()!, at + 1);
      if (/\S/u.test(char)) before = char;
    }
  }
  return ends;
}

function parsedObject(parse: (text: string) => unknown, text: string): object | null {
  try {
    const value = parse(text);
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}

/** A complete document in a text, and the place where it starts. */
interface TextDocument {
  readonly part: string;
  readonly offset: number;
  readonly format: 'json' | 'toml' | 'yaml';
  readonly value: object;
  /** An object in a text that has a name without quotes can be code. It gets masks, but it is never written again. */
  readonly code?: boolean;
}

/**
 * Finds the complete documents of a text: the text itself, or its parts between fences and empty lines. In a part that
 * is no document, each object or list in brackets can be one, for example JSON after a log time.
 */
function documents(text: string, { TOML, YAML }: TextParsers): TextDocument[] {
  const found: TextDocument[] = [];
  const inBrackets = (from: number, to: number, accepts: RegExp): Range[] => {
    const part = text.slice(from, to);
    const rest: Range[] = [];
    let start = 0;
    // The objects around this place that are no document. Below 32 of them only a short object is tried, so the time stays linear.
    const around: number[] = [];
    for (const [open, end] of [...bracketEnds(part)].sort(([a], [b]) => a - b)) {
      const object = part.slice(open, end);
      while (around.length > 0 && around.at(-1)! <= open) around.pop();
      if (open < start || !object.includes(':') || !accepts.test(object) || around.length >= 32 && object.length > 256) continue;
      const json = parsedObject(JSON.parse, object);
      const value = json ?? parsedObject(YAML.parse, object);
      if (value === null) {
        around.push(end);
        continue;
      }
      found.push({ part: object, offset: from + open, format: json === null ? 'yaml' : 'json', value, code: json === null && PLAIN_NAME.test(object.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/gsu, '""')) });
      rest.push([from + start, from + open]);
      start = end;
    }
    return [...rest, [from + start, to]];
  };
  const split = (from: number, to: number, level: number, parsed = false) => {
    const part = text.slice(from, to);
    if (!/[:=]/u.test(part)) return;
    if (!parsed) for (const [format, parse] of [['json', JSON.parse], ['toml', TOML.parse], ['yaml', YAML.parse]] as const) {
      const value = parsedObject(parse, part);
      if (value === null) continue;
      found.push({ part, offset: from, format, value });
      return;
    }
    if (level > PARAGRAPHS) {
      inBrackets(from, to, /:/u);
      return;
    }
    // An object with an empty line in it is no paragraph.
    const places = level < PARAGRAPHS ? [[from, to] as const] : inBrackets(from, to, /\n[ \t]*\n/u);
    for (const [start, end] of places) {
      for (const [first, last] of DOCUMENT_PARTS[level]!(text.slice(start, end))) {
        const whole = last - first === to - from;
        split(start + first, start + last, level === 0 && !whole ? 0 : level + 1, whole);
      }
    }
  };
  split(0, text.length, 0);
  return found.sort((a, b) => a.offset - b.offset);
}

/** The one rule for an entry `own` below `name`: `value` is its text when it is a string, with the quotes that are certain. */
const secretItem = (name: string, secret: boolean, own: string, item: unknown, value: string) => secret && !TOKENS.test(name) && !plainEntry(own, value)
  || [own, `${name}.${own}`].some(path => secretName(path) || (typeof item === 'string' ? secretEntry(path, value) : (Array.isArray(item) ? secretList : secretObject)(path)));
/** `tokens` in an object with a secret name has no rule of its own. */
const itemName = (name: string, secret: boolean, own: string) => secret && TOKENS.test(own) ? name : own;
/** The one list of the strings that stay readable below a secret name, whatever quotes they have. */
const readableLeaf = (name: string, value: string) => value === '' || isMasked(value) || /^\$\{?\d\}?$/u.test(value) || schemeAlone(name, value) || TOKENS.test(name) && TOKEN_COUNT.test(value) || isExactReference(value);
// The state of a credential in a report, for example `GitHub token: missing`. The list is closed.
const STATE = /^(?:(?:not |un)?(?:available|authenticated|authorized|configured|connected|found|required|set|verified)|(?:not )?(?:logged in|present|signed in|valid)|logged out|signed out|absent|active|disabled|empty|enabled|expired|failed|inactive|invalid|(?:found |saved |stored )?in the keychain|missing|none|needs (?:login|refresh|renewal)|ok|okay|optional|pending|ready|revoked|unknown|已?过期|缺失|未设置|已设置|未配置|已配置|未登录|已登录|有效|无效|正常|未知)[.。]?$/iu;
const SENTENCE = /^\p{L}[\p{L}'’-]*(?:,? \p{L}[\p{L}'’-]*){2,}[.!?]?$/u;
/** `Rotated the GitHub token` reads as a part of a sentence. `AWS Secret Access Key` and `API key for the db` are labels. */
const sentenceName = (name: string) => {
  const place = Array.from(name.matchAll(NAME_PLACE)).map(({ index }) => name.slice(0, index)).find(secretName) ?? name;
  return name.split(/\s+/u).length > 3 && /(?:^|\s)(?:an?|and|for|from|in|its|my|of|on|our|that|the|their|this|to|with|your)\s/u.test(place);
};
/** A value without quotes can also be a type, a template or a sentence, and in a report the state of a credential. */
const readablePlain = (name: string, value: string) => readable(value) || !COMPOUND.test(name) && PROSE.test(value)
  || /\s/u.test(name) && STATE.test(value) || SENTENCE.test(value) && sentenceName(name);
// `curl -H "token: x"` and `let token: string` are lines that YAML also reads.
const isPlainKey = (name: string) => !/^(?:const|export|let|var)\s|["`]|(?<!\p{L})'/u.test(name);

/** Finds the values of secret names with the parser of each format. The scans read a text that is no valid document. */
function parsedValues(text: string, parsers: TextParsers, depth = 0): NamedValue[] {
  return documents(text, parsers).flatMap(document => {
    const { part, offset, format, value } = document;
    const located = locatedTree(document, parsers);
    // A document whose values have no certain place is masked whole.
    if (located === null) return document.code !== true && secretLeaves(value, format).some(isSecretLeaf) ? [{ name: '', start: offset, end: offset + part.length, literal: true }] : [];
    const { tree, tokens } = located;
    const values = secretLeaves(tree, format, tokens).flatMap(({ name, token }) => token === undefined || readableToken(name, token) ? [] : [{ name, start: offset + token.start, end: offset + token.end, literal: true }]);
    // The text of a scalar without quotes can have a document in it too. The scan reads the strings with quotes.
    for (const token of depth < 4 ? tokens : []) {
      if (token.kind === 'string' || !/[:=]/u.test(token.text)) continue;
      const places: number[] = [];
      let content = '';
      for (const line of part.slice(token.start, token.end).matchAll(/([ \t]*)([^\n]*\n?)/gu)) {
        const cut = line.index === 0 ? 0 : Math.min(line[1]!.length, token.indent);
        content += line[0].slice(cut);
        for (let at = cut; at < line[0].length; at++) places.push(offset + token.start + line.index + at);
      }
      for (const { name, start, end, literal } of parsedValues(content, parsers, depth + 1)) values.push({ name, start: places[start]!, end: places[end - 1]! + 1, literal: literal ?? false });
    }
    return values;
  });
}

/** One string of a document. `kind` tells if it has quotes, and `text` is its value. */
interface DocumentToken {
  readonly start: number;
  readonly end: number;
  readonly kind: 'string' | 'plain' | 'block';
  readonly text: string;
  /** The indentation of a block scalar. */
  readonly indent: number;
}

const COLLAPSED = /\s+/gu;
/** Finds each scalar of a complete YAML text. `locatedTree` compares the result with the parser. */
function yamlTokens(text: string, parse: (text: string) => unknown): DocumentToken[] {
  const tokens: DocumentToken[] = [];
  const add = (start: number, end: number, kind: DocumentToken['kind'], indent = 0) => {
    const raw = text.slice(start, end);
    let value = kind === 'plain' ? raw.trim().replace(COLLAPSED, ' ') : raw;
    if (kind === 'string') {
      const quote = text[start - 1]!;
      if (/[\\\n]/u.test(raw)) {
        const decoded = parsedObject(source => [parse(source)], quote + raw + quote) as [unknown] | null;
        value = typeof decoded?.[0] === 'string' ? decoded[0] : raw;
      } else if (quote === "'") value = raw.replaceAll("''", "'");
    }
    if (start < end) tokens.push({ start, end, kind, text: value, indent });
  };
  const lineEnd = (at: number) => {
    const end = text.indexOf('\n', at);
    return end === -1 ? text.length : end;
  };
  const columnOf = (at: number) => at - (text.lastIndexOf('\n', at - 1) + 1);
  const ends = (at: number) => at >= text.length || /\s/u.test(text[at]!);
  // The number of open brackets, the column of the last name or list mark, and the start of the node, which can be its anchor.
  let [flow, parent, node] = [0, -1, -1];
  // After a quote or a bracket, a colon needs no space.
  let [closed, typed] = [false, false];
  for (let at = 0; at < text.length;) {
    const char = text[at]!;
    if (/\s/u.test(char)) {
      if (char === '\n' && flow === 0) node = -1;
      at++;
      continue;
    }
    if (char === '#' && (at === 0 || /\s/u.test(text[at - 1]!)) || char === '%' && columnOf(at) === 0 && flow === 0) {
      at = lineEnd(at);
      continue;
    }
    if (flow === 0 && columnOf(at) === 0 && /^(?:---|\.\.\.)(?=\s|$)/u.test(text.slice(at, at + 4))) {
      at += 3;
      parent = -1;
      continue;
    }
    if (/[[\]{},]/u.test(char) && (flow > 0 || /[[{]/u.test(char))) {
      if (/[[{]/u.test(char)) {
        flow++;
        if (node === -1) node = at;
      } else if (char !== ',') flow--;
      closed = /[\]}]/u.test(char);
      typed = false;
      at++;
      continue;
    }
    if (/[-?]/u.test(char) && ends(at + 1)) {
      if (flow === 0) [parent, node] = [columnOf(at), -1];
      at++;
      continue;
    }
    if (char === ':' && (ends(at + 1) || flow > 0 && (closed || /[,[\]{}]/u.test(text[at + 1]!)))) {
      if (flow === 0 && node !== -1) parent = columnOf(node);
      [node, closed, typed] = [-1, false, false];
      at++;
      continue;
    }
    if (node === -1) node = at;
    if (/[!&*]/u.test(char)) {
      const mark = (flow > 0 ? /^[^\s,[\]{}]+/u : /^\S+/u).exec(text.slice(at, at + 1024))![0];
      typed ||= /^!!(?:int|float|bool|null|binary|timestamp)$/u.test(mark);
      at += mark.length;
      continue;
    }
    if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < text.length && (text[end] !== char || char === "'" && text[end + 1] === "'")) end += text[end] === char || char === '"' && text[end] === '\\' ? 2 : 1;
      add(at + 1, Math.min(end, text.length), 'string');
      at = end + 1;
      [closed, typed] = [true, false];
      continue;
    }
    const block = flow === 0 ? /^[|>](?:[-+]?([1-9])?[-+]?)[ \t]*(?:(?<=[ \t])#[^\n]*)?(?:\n|$)/u.exec(text.slice(at, lineEnd(at) + 1)) : null;
    if (block !== null) {
      let [start, end, indent] = [-1, -1, block[1] === undefined ? 0 : Math.max(parent, 0) + Number(block[1])];
      for (at += block[0].length; at < text.length;) {
        const stop = lineEnd(at);
        const spaces = /^ */u.exec(text.slice(at, stop))![0].length;
        if (at + spaces < stop) {
          if (spaces <= parent || spaces < indent) break;
          if (indent === 0) indent = spaces;
          if (start === -1) start = at + spaces;
          end = stop;
        }
        at = Math.min(stop + 1, text.length);
      }
      if (start !== -1) add(start, end, 'block', indent);
      [node, typed] = [-1, false];
      continue;
    }
    // A scalar without quotes goes on in each next line with more indentation than its name.
    const start = at;
    let end = at;
    for (;;) {
      const stop = lineEnd(at);
      while (at < stop && !(text[at] === ':' && (ends(at + 1) || flow > 0 && /[,[\]{}]/u.test(text[at + 1]!))) && !(text[at] === '#' && /\s/u.test(text[at - 1] ?? ' ')) && !(flow > 0 && /[,[\]{}]/u.test(text[at]!))) at++;
      if (at > start && /\S/u.test(text.slice(end, at))) end = start + text.slice(start, at).trimEnd().length;
      if (at < stop) break;
      const next = at + /^\s*/u.exec(text.slice(at))![0].length;
      if (next >= text.length || text[next] === '#' || flow === 0 && (columnOf(next) <= parent || columnOf(next) === 0 && /^(?:---|\.\.\.)(?=\s|$)/u.test(text.slice(next, next + 4)))) break;
      at = next;
    }
    // `<<` merges an object into this one.
    if (!typed && !(text.slice(start, end) === '<<' && text[at] === ':')) add(start, end, 'plain');
    [closed, typed] = [false, false];
  }
  return tokens;
}

/** The parsed document with one private-use character for each string, so each string shows its place, or null when a place is not certain. */
function locatedTree({ part, format, value }: TextDocument, { TOML, YAML }: TextParsers): { tree: object; tokens: readonly DocumentToken[] } | null {
  const quoted = (places: readonly { start: number; end: number }[]) => places.filter(({ start, end }) => start < end)
    .map(({ start, end }): DocumentToken => ({ start, end, kind: 'string', text: part[start - 1] === '"' ? unescaped(part, start, end)[0] : part.slice(start, end), indent: 0 }));
  const tokens = format === 'yaml' ? yamlTokens(part, YAML.parse)
    : quoted(format === 'toml' ? textStrings(part, true).strings : Array.from(part.matchAll(JSON_STRING), ({ index, 0: string }) => ({ start: index + 1, end: index + string.length - 1 })));
  if (FIRST_MARK + tokens.length > 0x10fffd) return null;
  let marked = '';
  let from = 0;
  tokens.forEach(({ start, end }, index) => {
    marked += part.slice(from, start) + String.fromCodePoint(FIRST_MARK + index);
    from = end;
  });
  const tree = parsedObject(format === 'json' ? JSON.parse : format === 'toml' ? TOML.parse : YAML.parse, marked + part.slice(from));
  if (tree === null || format !== 'yaml') return tree === null ? null : { tree, tokens };
  // The scan of YAML is right only when each value is the value of the parser.
  const seen = new Set<object>();
  const agrees = (located: unknown, item: unknown): boolean => {
    if (typeof located === 'string') {
      const token = tokenOf(located, tokens);
      return typeof item !== 'string' ? typeof item !== 'object' || item === null : (token?.text ?? located).replace(COLLAPSED, '') === item.replace(COLLAPSED, '');
    }
    if (typeof located !== 'object' || located === null) return typeof item !== 'object' || item === null;
    if (typeof item !== 'object' || item === null || Array.isArray(located) !== Array.isArray(item)) return false;
    if (seen.has(located)) return true;
    seen.add(located);
    if (Array.isArray(located)) return located.length === (item as unknown[]).length && located.every((entry, index) => agrees(entry, (item as unknown[])[index]));
    // The last one of two equal names counts.
    const entries = new Map(Object.entries(located).map(([key, entry]) => [(tokenOf(key, tokens)?.text ?? key).replace(COLLAPSED, ''), entry]));
    const names = Object.entries(item).map(([key, entry]) => [key.replace(COLLAPSED, ''), entry] as const);
    return names.length === entries.size && names.every(([key, entry]) => !entries.has(key) ? /^-?[\d.]+(?:e[+-]?\d+)?$|^(?:null|true|false|NaN|-?Infinity)$/u.test(key) : agrees(entries.get(key), entry));
  };
  return agrees(tree, value) ? { tree, tokens } : null;
}

/** Finds the token of a marked string. A folded block scalar can have line ends before its text. */
const tokenOf = (marked: string, tokens: readonly DocumentToken[]) => MARKS_START.test(marked.trimStart()) ? tokens[marked.trimStart().codePointAt(0)! - FIRST_MARK] : undefined;

/**
 * The name that counts for each entry of one object. In `{name: DB_PASSWORD, value: x}` the string under `name` or `key`
 * is the name of `value`. `pass` and `pwd` are secret names only beside a user name.
 */
function entryNames(entries: readonly (readonly [own: string, text: string | null])[]): (own: string) => string {
  const label = entries.find(([own, text]) => /^(?:name|key)$/iu.test(own) && text !== null && (secretName(text) || secretList(text) || secretObject(text)))?.[1] ?? null;
  const user = entries.some(([own]) => /^(?:user(?:[-_ ]?name)?|login|uid|email)$/iu.test(own));
  return own => label !== null && /^value$/iu.test(own) ? label : user && /^(?:pass|pwd)$/iu.test(own) ? 'password' : own;
}

/** A value below a secret name. The place of the value is known only with its token. */
interface SecretLeaf {
  readonly name: string;
  readonly value: string;
  readonly token?: DocumentToken;
}

/** Finds the strings below a secret name in a parsed document, and in YAML also the numbers. */
function secretLeaves(tree: unknown, format: TextDocument['format'], tokens?: readonly DocumentToken[]): SecretLeaf[] {
  const leaves: SecretLeaf[] = [];
  // An alias gives the same object again.
  const seen = new Map<object, Set<string>>();
  const walk = (value: unknown, name: string, secret: boolean) => {
    if (typeof value !== 'object' || value === null) {
      if (!secret || typeof value !== 'string' && (format !== 'yaml' || typeof value !== 'number' || Math.abs(value) < 1_000)) return;
      const token = tokens === undefined ? undefined : tokenOf(String(value), tokens);
      leaves.push({ name, value: (token?.text ?? String(value)).trim(), ...token === undefined ? {} : { token } });
      return;
    }
    const names = seen.get(value) ?? new Set();
    const reading = `${secret} ${name}`;
    if (names.has(reading)) return;
    seen.set(value, names.add(reading));
    if (Array.isArray(value)) {
      // Each item has the name of the list.
      for (const item of value) walk(item, name, secret);
      return;
    }
    const read = (marked: string) => ((tokens === undefined ? undefined : tokenOf(marked, tokens))?.text ?? marked).trim();
    const nameOf = entryNames(Object.entries(value).map(([key, item]) => [read(key), typeof item === 'string' ? read(item) : null]));
    for (const [key, item] of Object.entries(value)) {
      const token = tokens === undefined ? undefined : tokenOf(key, tokens);
      const own = nameOf(read(key));
      if (token?.kind === 'plain' && !isPlainKey(read(key))) {
        walk(item, '', secret);
        continue;
      }
      const entry = typeof item === 'string' && tokens !== undefined ? tokenOf(item, tokens) : undefined;
      const shown = typeof item !== 'string' ? '' : entry?.kind === 'plain' ? entry.text : `"${entry?.text ?? item}"`;
      walk(item, itemName(name, secret, own), secretItem(name, secret, own, item, shown));
    }
  };
  walk(tree, '', false);
  return leaves;
}

/** The text of a block scalar is never a reference, and only a value without quotes can be a type or a sentence. */
const readableToken = (name: string, { kind, text }: DocumentToken) => {
  const value = text.trim();
  return kind === 'block' ? value === '' || isMasked(value) : readableLeaf(name, value) || kind === 'plain' && readablePlain(name, value);
};

const isSecretLeaf = ({ name, value, token }: SecretLeaf) => token === undefined ? !readableLeaf(name, value) : !readableToken(name, token);

/** A mask is no value of YAML everywhere, for example `[private path] --flag`. The check reads it as a word. */
const maskWords = (shown: string) => shown.replace(/\[((?:[A-Z]+ ){0,2}REDACTED|private path)\]/gu, (mask, words: string) => ` ${words}`.padEnd(mask.length));
const MASK_WORD = /^(?:[A-Z]+ ){0,2}REDACTED$/u;

/** The place of each character of `shown` in `text`: the parts between the masks stand in `text` in the same order. */
function aligned(text: string, shown: string): Redaction {
  const origin: number[] = [];
  let from = 0;
  for (const part of shown.split(/(\[(?:(?:[A-Z]+ ){0,2}REDACTED|private path|withheld)\])/u)) {
    const place = text.indexOf(part, from);
    for (let at = 0; at < part.length; at++) origin.push(place === -1 ? -1 : place + at);
    if (place !== -1) from = place + part.length;
  }
  return { text: shown, origin };
}

/** The part of a redacted text that shows the characters from `start` to `end`, with the masks for the hidden ones. */
function shownPart({ text, origin }: Redaction, start: number, end: number): string {
  let first = origin.findIndex(place => place >= start);
  if (first === -1 || origin[first]! >= end) return '';
  let last = origin.length - 1;
  while (origin[last] === -1 || origin[last]! >= end) last--;
  if (origin[first]! > start) while (origin[first - 1] === -1) first--;
  if (origin[last]! < end - 1) while (origin[last + 1] === -1) last++;
  return text.slice(first, last + 1);
}

/** True when a reader of a document finds a value below a secret name. */
const showsSecret = (document: TextDocument, parsers: TextParsers): boolean => {
  const located = locatedTree(document, parsers);
  return secretLeaves(located?.tree ?? document.value, document.format, located?.tokens).some(leaf => !MASK_WORD.test(leaf.value) && isSecretLeaf(leaf));
};

/**
 * The last check: finds the documents of `first` that still show a value below a secret name in `shown`. It reads the
 * output of each document as a reader does. The masks must not break a document that has a secret value.
 */
function exposedDocuments(first: string, shown: Redaction, parsers: TextParsers, depth = 0): TextDocument[] {
  return documents(first, parsers).filter(document => {
    const { value, format, part, offset, code } = document;
    if (code) return false;
    const output = shownPart(shown, offset, offset + part.length);
    if (output.trim() === '') return false;
    const [other] = [output, maskWords(output)].flatMap(text => documents(text, parsers).filter(({ part: found }) => found.trim().length === text.trim().length));
    const located = locatedTree(document, parsers);
    const secrets = secretLeaves(located?.tree ?? value, format, located?.tokens).filter(isSecretLeaf).map(({ value: leaf }) => leaf);
    const nested = (text: string) => depth < 4 && exposedDocuments(text, aligned(text, text), parsers, depth + 1).length > 0;
    if (other === undefined) return secrets.length > 0 || nestedTexts(value, value).some(([text]) => nested(text));
    if (showsSecret(other, parsers)) return true;
    // The value of an alias can also stand at its anchor.
    if (secrets.length > 0 && format === 'yaml' && /[&*]/u.test(part) && scalars(other.value).some(text => secrets.includes(text.trim()))) return true;
    return nestedTexts(value, other.value).some(([text, next]) => nested(next) || depth < 4 && text !== next && exposedDocuments(text, aligned(text, next), parsers, depth + 1).length > 0);
  });
}

/** Each string of a parsed value. */
function scalars(root: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  const walk = (value: unknown) => {
    if (typeof value === 'string' || typeof value === 'number') found.push(String(value));
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    Object.values(value).forEach(walk);
  };
  walk(root);
  return found;
}

/** The strings at the same path of two parsed values that can hold a document. */
function nestedTexts(root: unknown, shown: unknown): [string, string][] {
  const found: [string, string][] = [];
  const seen = new Set<object>();
  const walk = (value: unknown, other: unknown) => {
    if (typeof value === 'string' && typeof other === 'string' && value.length > 3 && /[:=]/u.test(value)) found.push([value, other]);
    if (typeof value !== 'object' || value === null || typeof other !== 'object' || other === null || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) walk(item, (other as Record<string, unknown>)[key]);
  };
  walk(root, shown);
  return found;
}

/**
 * Writes a document that shows a value again as JSON, with a mask for each secret value. `read` applies the normal
 * rules to each other string. A word that `shown` does not have was hidden before, so it stays hidden. The result is
 * null for a document with a cycle or too many values.
 */
function rebuiltDocument({ value, format, part }: TextDocument, shown: string, read: (text: string) => string): string | null {
  let budget = 20_000;
  const secrets = new Set(secretLeaves(value, format).filter(isSecretLeaf).map(({ value: leaf }) => leaf));
  const aliases = format === 'yaml' && /[&*]/u.test(part);
  const words = new Set(shown.match(WORD));
  const known = (text: string) => (text.match(WORD) ?? []).every(word => words.has(word) || shown.includes(word)) ? text : '[REDACTED]';
  const open = new Set<object>();
  const build = (item: unknown, name: string, secret: boolean): unknown => {
    if (--budget < 0) throw new Error('environment_chat_document_size');
    if (typeof item === 'string' || typeof item === 'number' && Math.abs(item) >= 1_000) {
      const text = String(item).trim();
      if ((format === 'yaml' || typeof item === 'string') && (secret && !readableLeaf(name, text) || aliases && secrets.has(text))) return '[REDACTED]';
      if (typeof item === 'number') return known(text) === text ? item : '[REDACTED]';
      const next = read(item);
      return known(next.replaceAll(/REDACTED|private path|withheld/gu, '')) === '[REDACTED]' ? '[REDACTED]' : next;
    }
    if (typeof item !== 'object' || item === null) return item;
    if (open.has(item)) throw new Error('environment_chat_document_cycle');
    open.add(item);
    const nameOf = entryNames(Object.entries(item).map(([key, entry]) => [key.trim(), typeof entry === 'string' ? entry.trim() : null]));
    const field = (own: string, entry: unknown) => build(entry, itemName(name, secret, own), secretItem(name, secret, own, entry, typeof entry === 'string' ? `"${entry}"` : ''));
    const built = Array.isArray(item) ? item.map(entry => build(entry, name, secret))
      : Object.fromEntries(Object.entries(item).map(([key, entry]) => [known(key), field(nameOf(key.trim()), entry)]));
    open.delete(item);
    return built;
  };
  try {
    return JSON.stringify(build(value, '', false), null, part.trim().includes('\n') ? 2 : 0);
  } catch {
    return null;
  }
}
const WORD = /[\p{L}\p{N}]+/gu;

/** The redacted text with each of `parts` written again, or null. The masks in the other parts stay. */
function rebuiltText({ text, origin }: Redaction, parts: readonly TextDocument[], read: (text: string) => string): string | null {
  let out = '';
  let from = 0;
  for (const document of parts) {
    const built = rebuiltDocument(document, text, read);
    if (built === null) return null;
    const { part, offset } = document;
    let next = from;
    for (; next < text.length && origin[next]! < offset + part.length; next++) {
      if (origin[next] === -1 || origin[next]! >= offset) continue;
      out += text.slice(from, next + 1);
      from = next + 1;
    }
    out += /^\s*/u.exec(part)![0].replace(/[^\n]/gu, '') + built + /\n?\s*$/u.exec(part)![0];
    from = next;
  }
  return out + text.slice(from);
}

/** True when a complete document in `first` has a value below a secret name that `shown` still shows. */
export function environmentChatShowsSecret(first: string, shown: string): boolean {
  return exposedDocuments(first, aligned(first, shown), textParsers()).length > 0;
}

/**
 * Finds the value of each secret name and header line. It reads the content of each string as a text of its own, so each
 * JSON level has the same rules. In a line where the quotes do not make pairs, it hides each value that is possible.
 */
function entrySpans(text: string): RedactionSpan[] {
  const parsers = textParsers();
  const parsed: RedactionSpan[] = [];
  const spans: RedactionSpan[] = [];
  let budget = 64 * (text.length + 1024);
  // `at` holds the place of each character in the first text, and the end.
  const read = (view: string, at: readonly number[]) => {
    if (view.length < 4) return;
    budget -= view.length;
    if (budget < 0) return;
    // `exact` is a value with certain ends, so its quotes are a part of it.
    // The two quotes of an empty value are no value. More than three quotes in a row are one, unless it is an empty string of TOML.
    const hide = (name: string, start: number, value: string, literal = false, exact = false, into = spans) => {
      if ((exact ? /^\s*$/u : toml ? /^["'\s]*$/u : /^(?!.*["']{4})["'\s]*$/su).test(value) || (exact ? isMasked : masksOnly)(value) || !literal && (exact ? isExactReference : isReference)(value)) return;
      const scheme = /auth|^x-/iu.test(name) ? HEADER_SCHEME.exec(value)?.[0].length ?? 0 : 0;
      into.push({ start: at[start + scheme]!, end: at[start + value.length]! });
    };
    const part = (start: number, end: number) => read(view.slice(start, end), at.slice(start, end + 1));
    const decoded = (start: number, end: number) => {
      const [out, places] = unescaped(view, start, end);
      if (out.length < end - start) read(out, [...places, end].map(place => at[place]!));
      else if (start > 0 || end < view.length) part(start, end);
    };
    // In a complete JSON text, each value is a string, a list or an object, or a number that must stay, as in TOML, because a mask is no value there.
    const json = parsedObject(JSON.parse, view) !== null;
    const toml = !json && view.includes('=') && parsedObject(parsers.TOML.parse, view) !== null;
    const complete = json || toml;
    const found = textStrings(view, toml);
    const { strings, unsure, comments } = found;
    const { items, values } = flowValues(view, found, complete);
    for (const { name, start, end, literal } of parsedValues(view.replace(MARKS, 'xx'), parsers)) hide(name, start, view.slice(start, end), literal, true, parsed);
    for (const { start, end } of comments) part(start + /^[#/\s]*/u.exec(view.slice(start, end))![0].length, end);
    const around = (place: number) => {
      let [low, high] = [0, strings.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (strings[middle]!.end + strings[middle]!.size <= place) low = middle + 1;
        else high = middle;
      }
      return low < strings.length && strings[low]!.start <= place ? strings[low]!.size : 0;
    };

    for (const { name, start, end, literal } of [...values, ...json ? [] : lineValues(view, found, place => around(place) === 3).filter(({ start }) => !toml || comments.some(comment => comment.start <= start && start < comment.end))]) hide(name, start, view.slice(start, end), literal);

    let last = 0;
    let hidden = false;
    let shell = 0;
    let noted = 0;
    strings.forEach((string, index) => {
      const open = string.start - string.size;
      // A name in a comment does not name the string after it.
      let before = '';
      for (; noted < comments.length && comments[noted]!.end <= open; noted++) {
        if (comments[noted]!.start < last) continue;
        before += view.slice(last, comments[noted]!.start).replace(/(?:#|\/[/*])$/u, '');
        last = comments[noted]!.end;
      }
      const next = view.slice(last, open);
      before += next;
      const previous = strings[index - 1];
      const value = view.slice(string.start, string.end);
      last = string.end + string.size;
      const separator = /(?::=|=>|[:=,])$/u.exec(before.trimEnd())?.[0] ?? '';
      const rest = before.trimEnd().slice(0, before.trimEnd().length - separator.length).trimEnd();
      const quoted = rest === '' && previous !== undefined;
      // The first part of a TOML name such as `aws.secret."key"`.
      const prefix = quoted ? /[\w.-]{1,128}\.$/u.exec(view.slice(Math.max(0, previous.start - previous.size - 129), previous.start - previous.size))?.[0] ?? '' : '';
      const name = quoted ? prefix + unescaped(view, previous.start, previous.end)[0].trim() : separator === ',' ? '' : bareName(rest);
      if (open < shell) return;
      // `$1` is an argument of a shell script.
      if (separator === '=' && /=$/u.test(before) && view[open] === '"') {
        shell = open + (SHELL_COMMAND.exec(view.slice(open))?.[0].length ?? 0);
        if (shell > open || /^\$\{?\d\}?$/u.test(value)) return;
      }
      const inline = /^\s*[,\])]/u.test(view.slice(last, last + 64)) ? INLINE_FLAG.exec(value.slice(0, 256))?.[0].length ?? 0 : 0;
      const flag = separator === ',' && quoted && LISTED_FLAG.test(name.slice(0, 256)) && !(FLAG_ALONE.test(name) && value.startsWith('-'));
      // `"a"'b'c"d"` is one value in a shell command.
      const joined = !complete && hidden && previous !== undefined && /^[^\s"',;:)}\]]*$/u.test(next);
      hidden = joined || flag || items.has(index) || separator !== '' && separator !== ',' && secretEntry(name, `"${value}"`);
      if (hidden) {
        // No shell reads an argument list, so `$x` in it is not a variable.
        hide(name, string.start, value, flag);
        // A shell also joins the word next to the string. A `#` there stays, because it starts a comment in TOML.
        const rest = last + (view[last] === '#' ? 1 : 0);
        if (!complete) hide('', rest, /^(?:\[REDACTED\])?[^\s"',;:)}\]]*/u.exec(view.slice(rest, rest + 256))![0]);
      }
      const header = HEADER_ITEM.exec(value.slice(0, 256));
      if (header !== null && (header.groups!.flag !== undefined || separator === ',' && quoted && LISTED_HEADER.test(name))) {
        hide('authorization', string.start + header[0].length, value.slice(header[0].length));
      }
      if (!hidden && inline > 0) hide('', string.start + inline, value.slice(inline), true);
      if (view[open] === '"') decoded(string.start, string.end);
      else part(string.start, string.end);
    });

    for (const match of view.matchAll(HEADER_TICK)) {
      const name = match.groups!.name!;
      const start = match.index + match[0].length;
      if (!secretName(name) || around(start - 1) > 0) continue;
      const value = view.slice(start).split('`', 1)[0]!.split('\n', 1)[0]!.trimEnd();
      if (headerPlain(name, value)) continue;
      if (/-|^authorization$/iu.test(name) || !readable(value) && HEADER_WORD.test(value) || /^[^A-Z].*:[ \t]+$/u.test(match[0].slice(1).trimStart()) && !readable(value) && !PROSE.test(value)) hide(name, start, value, oddWord(value));
    }

    for (const { start, end } of unsure) {
      const entries = /(?:(["'])(?<quoted>[^"'\\\n]+)\1|(?<![\w.$-])(?<bare>[\w.$-]+))[ \t]*(?::=|=>|[:=])[ \t]*(?<list>\[\s*)?(?<open>"""|'''|["'])/gu;
      const line = view.slice(start, end);
      for (let match = entries.exec(line); match !== null; match = entries.exec(line)) {
        const from = entries.lastIndex;
        const quote = match.groups!.open!;
        entries.lastIndex = from - quote.length;
        const name = (match.groups!.quoted ?? match.groups!.bare)!;
        if (match.groups!.list !== undefined) {
          // The last quote before the end of the list is certain only when the quotes make pairs.
          if (secretList(name)) hide('', start + from, /^(?:(?!["']\s*\]\s*(?:[,}\]]|$))[^\n])*/u.exec(line.slice(from))![0]);
          continue;
        }
        if (!secretList(name) || SHELL_COMMAND.test(line.slice(from - 1))) continue;
        if (quote.length === 3) {
          hide('', start + from, view.slice(start + from).split(quote, 1)[0]!);
          continue;
        }
        const value = (quote === '"' ? /^(?:\\[^]|[^"\\\n])*/u : /^(?:'\\''|\\[^]|[^'\\\n])*/u).exec(line.slice(from))![0];
        hide('', start + from, value.trimEnd());
      }
      for (const match of line.matchAll(/(?<=["'])\s*(?:(?:[-*<>+]|\d+\.)[ \t]+)*(?<name>[\w-]+)[ \t]*:[ \t]*/gu)) {
        const name = match.groups!.name!;
        if (!/-|^authorization$/iu.test(name) || !secretName(name)) continue;
        const from = match.index + match[0].length;
        let value = /^["'\\]*[^"'\n]*/u.exec(line.slice(from))![0];
        while (value.endsWith('\\') && /["']/u.test(line[from + value.length] ?? '')) value = value.slice(0, -1);
        hide(name, start + from, value.trimEnd());
      }
      // Each part between two quotes can be a string.
      let from = start;
      for (let index = start; index <= end; index++) {
        if (index < end && view[index] === '\\') index++;
        else if (index === end || view[index] === '"') {
          if (from > start || index < end) decoded(from, index);
          from = index + 1;
        }
      }
      decoded(start, end);
    }
  };
  read(text, Array.from({ length: text.length + 1 }, (_, index) => index));
  // A text with too many levels is hidden whole.
  if (budget < 0) return [{ start: 0, end: text.length }];
  const hidden = new Uint8Array(text.length);
  for (const { start, end } of spans) hidden.fill(1, start, end);
  // The parsers add a mask only where the scans leave a character of the value.
  return [...spans, ...parsed.filter(({ start, end }) => Array.from(text.slice(start, end).matchAll(/\S+/gu)).some(({ index, 0: word }) => hidden.subarray(start + index, start + index + word.length).includes(0)))];
}

/** A text during redaction. `origin` holds the index of each character in the first text, or -1 for a character of a mask. */
interface Redaction {
  readonly text: string;
  readonly origin: readonly number[];
}

/** Replaces spans. The text that a replacement has before and after its mask keeps its origin. */
function redact(redaction: Redaction, spans: readonly RedactionSpan[]): Redaction {
  if (spans.length === 0) return redaction;
  const { text, origin } = redaction;
  let out = '';
  const kept: number[] = [];
  let from = 0;
  const copy = (end: number) => {
    out += text.slice(from, end);
    for (; from < end; from++) kept.push(origin[from]!);
  };
  for (const { start, end, replacement = '[REDACTED]' } of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const found = text.slice(start, end);
    if (end <= from || found === replacement) continue;
    let head = 0;
    const [before, after] = [replacement.lastIndexOf('['), replacement.length - 1 - replacement.lastIndexOf(']')];
    while (head < found.length && head < before && found[head] === replacement[head]) head++;
    let tail = 0;
    while (tail < found.length - head && tail < after && found.at(-1 - tail) === replacement.at(-1 - tail)) tail++;
    copy(Math.max(from, start + head));
    const mask = replacement.slice(head, replacement.length - tail);
    out += mask;
    for (let at = 0; at < mask.length; at++) kept.push(-1);
    from = Math.max(from, end - tail);
  }
  copy(text.length);
  return { text: out, origin: kept };
}

const matchSpans = (text: string, pattern: RegExp, replacement: (match: RegExpMatchArray) => string): RedactionSpan[] =>
  Array.from(text.matchAll(pattern), match => ({ start: match.index!, end: match.index! + match[0].length, replacement: replacement(match) }));

/** Hides also the characters of `spans`, which are places in the first text. One hidden part shows one mask. */
function hideAlso({ text, origin }: Redaction, spans: readonly RedactionSpan[], first: string): Redaction {
  const json = parsedObject(JSON.parse, first) !== null;
  const hidden = new Uint8Array(spans.reduce((length, span) => Math.max(length, span.end), 0));
  for (const { start, end } of spans) hidden.fill(1, start, end);
  let out = '';
  const kept: number[] = [];
  for (let at = 0; at < text.length;) {
    let end = at;
    let mask = '';
    let hides = false;
    while (end < text.length && (origin[end] === -1 || hidden[origin[end]!] === 1)) {
      if (origin[end] !== -1) hides = true;
      else if (!hides || mask === '') {
        const first = end;
        while (origin[end + 1] === -1) end++;
        if (mask === '') mask = text.slice(first, end + 1);
      }
      end++;
    }
    if (end > at) {
      // A mask such as `sk-[REDACTED]` is complete.
      const shown = text.slice(at, end);
      out += hides && !SECRET_TOKEN_PATTERNS.some(({ replacement }) => replacement === shown) ? mask || '[REDACTED]' : shown;
      at = end;
      // A mask of the shared rules can take the backslash before a quote. Without it, the JSON text is not valid.
      const escape = json && text[at] === '"' ? /\\+$/u.exec(first.slice(Math.max(0, origin[at]! - 64), origin[at]))?.[0] ?? '' : '';
      if (escape.length % 2 === 1 && !out.endsWith('\\')) out += escape;
      while (kept.length < out.length) kept.push(-1);
    } else {
      kept.push(origin[at]!);
      out += text[at++];
    }
  }
  return { text: out, origin: kept };
}

/**
 * The public form of a chat text: home paths become `~` paths, every other
 * absolute path is masked, and credential tokens are replaced. A text that
 * still holds a secret, or is too long, is withheld whole.
 */
export function publicEnvironmentChatText(text: string, home: string | null): string {
  return publicText(text, home, 3);
}

function publicText(text: string, home: string | null, rebuilds: number): string {
  let out = text.replace(/\r\n?/gu, '\n').replace(new RegExp(CONTROL.source, 'gu'), '');
  if (home !== null && home.length > 1 && home.startsWith('/')) {
    const root = home.endsWith('/') ? home.slice(0, -1) : home;
    out = out.replace(new RegExp(`${escapeRegExp(root)}(?=/|$|[\\s"'\`)\\]>}])`, 'gu'), '~');
  }
  const first = { text: out, origin: Array.from({ length: out.length }, (_, at) => at) };
  const steps = (redaction: Redaction, all: readonly ((text: string) => readonly RedactionSpan[])[]) => all.reduce((state, spans) => redact(state, spans(state.text)), redaction);
  const shared = [(value: string) => matchSpans(value, ABSOLUTE_PATH, () => PRIVATE_PATH), ...SECRET_STEPS];
  const flags = redact(first, matchSpans(out, SECRET_FLAG, match => `${match[1]}[REDACTED]`));
  // A header mask never makes a text readable that the shared rules withhold.
  if (hasUnredactedSecret(steps(flags, shared).text)) return ENVIRONMENT_CHAT_WITHHELD;
  const shown = steps(flags, [...HEADER_STEPS, ...shared]);
  if (hasUnredactedSecret(shown.text) || [...shown.text].length > PUBLIC_TEXT_MAX_CHARS) return ENVIRONMENT_CHAT_WITHHELD;
  // The scan reads the first text, so it can only hide more than the rules above.
  const masked = hideAlso(shown, [...valueSpans(first.text, FLAG_VALUE), ...valueSpans(first.text, HEADER_VALUE), ...curlSpans(first.text), ...entrySpans(first.text)], first.text);
  out = masked.text;
  if (hasUnredactedSecret(out) || [...out].length > PUBLIC_TEXT_MAX_CHARS) return ENVIRONMENT_CHAT_WITHHELD;
  const parsers = textParsers();
  const exposed = exposedDocuments(first.text, masked, parsers);
  if (exposed.length === 0) return out;
  // The masks are not complete, so each of these documents is written again from its parsed value.
  const rebuilt = rebuilds === 0 ? null : rebuiltText(masked, exposed, value => publicText(value, home, rebuilds - 1));
  if (rebuilt === null) return ENVIRONMENT_CHAT_WITHHELD;
  return isPublicEnvironmentChatText(rebuilt) && !environmentChatShowsSecret(rebuilt, rebuilt) ? rebuilt : publicText(rebuilt, home, rebuilds - 1);
}

/** True when the text passes the view decoder: no absolute path, no control character and no unredacted secret. */
export function isPublicEnvironmentChatText(value: unknown): value is string {
  if (typeof value !== 'string' || CONTROL.test(value) || [...value].length > PUBLIC_TEXT_MAX_CHARS) return false;
  ABSOLUTE_PATH.lastIndex = 0;
  const hasPath = ABSOLUTE_PATH.test(value);
  ABSOLUTE_PATH.lastIndex = 0;
  return !hasPath && !hasUnredactedSecret(value);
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
  /** The scan only reads: the owner confirms which findings are reviewed, through the security review tools. */
  | { readonly kind: 'security_review' }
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
  if (command === 'rh security scan --json') return { kind: 'security_review' };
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
}

export interface EnvironmentChatTurnV1 {
  readonly turn_id: string;
  readonly source: EnvironmentChatSource;
  readonly action_id: string | null;
  readonly prompt: string;
  readonly state: EnvironmentChatTurnState;
  readonly reply: string;
  readonly tools: readonly EnvironmentChatToolV1[];
  readonly recheck: EnvironmentChatRecheckV1 | null;
}

export interface EnvironmentChatViewV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly kind: typeof ENVIRONMENT_CHAT_VIEW_KIND;
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly active_turn: string | null;
  readonly turns: readonly EnvironmentChatTurnV1[];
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
  exactKeys(turn, ['turn_id', 'source', 'action_id', 'prompt', 'state', 'reply', 'tools', 'recheck']);
  if (!isEnvironmentChatSessionId(turn.turn_id)) throw new Error('environment_chat_invalid');
  const source = oneOf(turn.source, ENVIRONMENT_CHAT_SOURCES);
  if (source === 'repair_prefill' ? typeof turn.action_id !== 'string' || !ACTION_ID.test(turn.action_id) : turn.action_id !== null) throw new Error('environment_chat_invalid');
  if (!isPublicEnvironmentChatText(turn.prompt) || !isPublicEnvironmentChatText(turn.reply)) throw new Error('environment_chat_invalid');
  if (!Array.isArray(turn.tools)) throw new Error('environment_chat_invalid');
  let recheck: EnvironmentChatRecheckV1 | null = null;
  if (turn.recheck !== null) {
    const value = record(turn.recheck);
    exactKeys(value, ['action_id', 'state']);
    if (value.action_id !== turn.action_id) throw new Error('environment_chat_invalid');
    recheck = Object.freeze({ action_id: value.action_id as string, state: oneOf(value.state, ENVIRONMENT_CHAT_RECHECK_STATES) });
  }
  return Object.freeze({
    turn_id: turn.turn_id,
    source,
    action_id: turn.action_id as string | null,
    prompt: turn.prompt,
    state: oneOf(turn.state, ENVIRONMENT_CHAT_TURN_STATES),
    reply: turn.reply,
    tools: Object.freeze(turn.tools.map(decodeTool)),
    recheck,
  });
}

/** The closed view decoder that the server applies before it answers and the desktop applies on read. */
export function decodeEnvironmentChatView(value: unknown): EnvironmentChatViewV1 {
  const view = record(value);
  exactKeys(view, ['protocol', 'kind', 'session_id', 'runtime', 'active_turn', 'turns']);
  if (view.protocol !== ENVIRONMENT_CHAT_PROTOCOL || view.kind !== ENVIRONMENT_CHAT_VIEW_KIND || !isEnvironmentChatSessionId(view.session_id)) throw new Error('environment_chat_invalid');
  if (typeof view.runtime !== 'string' || !isEnvironmentChatRuntimeId(view.runtime)) throw new Error('environment_chat_invalid');
  if (!Array.isArray(view.turns)) throw new Error('environment_chat_invalid');
  const turns = view.turns.map(decodeTurn);
  const running = turns.filter(turn => turn.state === 'running');
  if (view.active_turn === null ? running.length !== 0 : running.length !== 1 || running[0]!.turn_id !== view.active_turn) throw new Error('environment_chat_invalid');
  return Object.freeze({
    protocol: ENVIRONMENT_CHAT_PROTOCOL,
    kind: ENVIRONMENT_CHAT_VIEW_KIND,
    session_id: view.session_id,
    runtime: view.runtime,
    active_turn: view.active_turn as string | null,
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
