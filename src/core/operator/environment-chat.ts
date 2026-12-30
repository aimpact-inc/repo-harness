import { MODEL_FAMILY_LABELS } from '../board/seats-settings';
import { hasUnredactedSecret, SECRET_STEPS } from '../security/secret-patterns';
import type { RedactionSpan } from '../security/secret-text-utils';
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

// A flag with one of these words can stand alone, for example `--ask-password`.
const FLAG_ALONE = /^--?(?:ask|get|no|print|prompt|read|require|reset|show|skip|use|with|without)[-_]/iu;
// The start and the end of a list item with a flag and its value, for example `"--password=x y",`.
const INLINE_ITEM = /(?:^|[\s,[(:])(\\*["'])$/u;
const INLINE_END = /^(?:\s|\\+[nrt])*(?:[,\]}]|$)/u;

/** The place of the quote run that ends a value, or the length of the line. */
function quoteEnd(line: string, quote: string): number {
  if (quote === '') return 0;
  const depth = quote.search(/[^\\]/u);
  let end = 0;
  while (end < line.length && !line.startsWith(quote, end)) {
    // A backslash is literal in single quotes. In double quotes, the number of backslashes tells if a quote is part of the value.
    const run = quote.endsWith("'") ? 0 : /^\\*/u.exec(line.slice(end, end + 256))![0].length;
    end += run === 0 ? 1 : run % (2 * depth + 2) === depth && line.startsWith(quote, end + run - depth) ? run - depth : run + 1;
  }
  return Math.min(end, line.length);
}

/** Finds the value after each start. When the end of a value is not certain, the span covers the rest of the line. */
function valueSpans(text: string, starts: RegExp): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  // The quote of the string that is open at `seen`, on its own line.
  let around = '';
  let seen = 0;
  starts.lastIndex = 0;
  for (let start = starts.exec(text); start !== null; start = starts.exec(text)) {
    const { open: opens = '', shut, item } = start.groups ?? {};
    const from = starts.lastIndex - opens.length;
    const rest = /^(?:\\\n|[^\n])*/u.exec(text.slice(from))![0];
    for (; seen < start.index; seen++) {
      const char = text[seen]!;
      if (char === '\n') around = '';
      else if (char === '\\' && around !== "'" && text[seen + 1] !== '\n') seen++;
      else if (around === '' ? char === '"' || char === "'" : char === around) around = around === '' ? char : '';
    }
    const { joined, end: valueEnd } = VALUE_PARTS.get(around)!;
    // In a list item such as `"--password=x y"`, the value goes to the end of the item.
    const inline = starts === FLAG_VALUE && text[from - 1] === '=' ? INLINE_ITEM.exec(text.slice(Math.max(0, start.index - 64), start.index))?.[1] ?? '' : '';
    const inlineEnd = inline.length > 1 || inline === around ? quoteEnd(rest, inline) : 0;
    const whole = inlineEnd > 0 && INLINE_END.test(rest.slice(inlineEnd + inline.length));
    const open = whole ? '' : opens;
    const at = from + open.length;
    const line = rest.slice(open.length);
    const quote = whole ? inline : shut === undefined ? open.replace(/^\\*\$/u, '') : '';
    let end = quoteEnd(line, quote);
    const value = line.slice(0, end);
    const close = quote !== '' && end < line.length ? quote : '';
    end = value.length + close.length;
    const listed = (whole || item !== undefined) && close !== '';
    if (value === '' && !listed) end += VALUE_FIRST.exec(line.slice(end))?.[0].length ?? 0;
    if (listed && !whole && value.startsWith('-') && FLAG_ALONE.test(start[0])) {
      starts.lastIndex = at;
      continue;
    }
    if (!listed) end += joined.exec(line.slice(end))?.[0].length ?? 0;
    const word = line.slice(0, end);
    // An odd number of `'` can leave a quoted part open.
    const paired = (quote + word).split("'").length % 2 === 1;
    const certain = listed || paired && !NEXT_FLAG.test(word) && !ANSI_ESCAPE.test(text.slice(start.index, at) + word) && valueEnd.test(line.slice(end));
    // No shell reads an item of an argument list, so `"--password=$x"` in it is not a variable.
    const literal = starts === FLAG_VALUE && (FLAG_LITERAL.test(quote + word) || whole && /^(?:\s|\\+[nrt])*[,\]]/u.test(line.slice(end)));
    if (certain && (/^\s*$/u.test(listed ? value : word) || !literal && (starts === FLAG_VALUE ? FLAG_REFERENCE : HEADER_VALUE_REFERENCE).test(quote + word))) {
      starts.lastIndex = at + end;
      continue;
    }
    // The quotes of a header and of a list item stay.
    const keeps = starts !== FLAG_VALUE || whole || item !== undefined;
    const kept = keeps && certain && close !== '' && word.endsWith(close) ? close.length : 0;
    const scheme = starts !== FLAG_VALUE ? HEADER_SCHEME.exec(value)?.[0].length ?? 0 : 0;
    const next = at + (certain ? end : line.length);
    spans.push({ start: keeps ? at + scheme : at - open.length, end: next - kept });
    starts.lastIndex = next;
  }
  return spans;
}

// A secret name in JSON, TOML, code or a header line. It is a header name, but these names with `key` are not secret.
const SECRET_NAME = new RegExp(String.raw`(?:^|[^a-z0-9])${HEADER_NAME}$`, 'iu');
const KEY_ALONE = /(?:^|[^a-z0-9_-])[_-]*key$/iu;
const KEY_OF_SECRET = /(?:api|secret|private|access|auth|signing|encryption|master|service)[^a-z0-9]+key$/iu;
// The word before `key` must be complete, and an ordinary word such as `monkey` has no separator. So `CACHE_KEY` and
// `hotkey` are open, but `CONVERSION_KEY` and `DAEMON_KEY` are not.
const WORD_START = String.raw`(?:^|[^A-Za-z0-9]|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))`;
const anyCase = (words: string) => words.replace(/[a-z]/gu, letter => `[${letter}${letter.toUpperCase()}]`);
const OPEN_KEY = new RegExp(`${WORD_START}(?:${anyCase('(?:pub|public|foreign|cache|env|sort|stable|idempotency|journal|partition|theme|version)[-_]?key|(?:hot|shortcut)key')}|${anyCase('(?:turn|mon|don|tur|whis|joc|hoc)')}(?:key|KEY))$`, 'u');
const secretName = (name: string) => {
  const end = name.slice(-128);
  return SECRET_NAME.test(end) && !(KEY_ALONE.test(end) && !KEY_OF_SECRET.test(end)) && !OPEN_KEY.test(end);
};
const FLAG_NAME = String.raw`--?(?:[a-z0-9]+[-_])*(?:token|secret|password|passwd|passphrase|api[-_]?key|credentials?)`;
const LISTED_FLAG = new RegExp(`^${FLAG_NAME}$`, 'iu');
const INLINE_FLAG = new RegExp(`^${FLAG_NAME}=`, 'iu');
// `token="$(cat "$file")"` in a shell command: the inner quotes are not the end of the value.
const SHELL_COMMAND = /^"\$\((?:[^()"\n]|(?<=[ =])"[^"\n]*"(?=[ )]))*\)"/u;
// A header line, also after a list or quote marker or a backtick. A name without `-` needs a capital and a value of one word.
const HEADER_LINE = /(?:^[ \t]*(?<marks>(?:(?:[-*<>+]|\d+\.)[ \t]+)*)|(?<=^|[\s,[({=:"'])(?<tick>`)[ \t]*)(?<name>[\w-]+)[ \t]*:[ \t]*/gmu;
const HEADER_WORD = /^(?:(?:token|bearer|basic|digest|apikey)[ \t]+)?\S+$/iu;
// A scheme that is alone, a number, a boolean or a workflow expression in a header line stays readable.
const HEADER_PLAIN = /^(?:bearer|basic|true|false|null|\d+|\$\{\{[^{}]*\}\})$/iu;
const ESCAPE = /^\\(?:u([0-9a-f]{4})|([nrtbf"'\\/]))/iu;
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
    if (quote === '"' || text[end + 1] === "'" && !/^'[ \t]*(?:$|[\n#}\]]|,\s*(?:$|["'[{\]}\d+-]|(?:true|false)\b|[\w."'-]+\s*[=:]))/u.test(text.slice(end + 1, end + 160))) end++;
  }
  return -1;
}

/** Finds each string of a text, and the lines where the quotes do not make pairs, so the place of a string is not certain. */
function textStrings(text: string): { strings: TextString[]; unsure: { start: number; end: number }[]; comments: { start: number; end: number }[] } {
  const strings: TextString[] = [];
  const unsure: { start: number; end: number }[] = [];
  const comments: { start: number; end: number }[] = [];
  const lineAt = (at: number) => {
    const end = text.indexOf('\n', at);
    if (at < (unsure.at(-1)?.end ?? -1)) return;
    unsure.push({ start: text.lastIndexOf('\n', at - 1) + 1, end: end === -1 ? text.length : end });
  };
  let triples = true;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    // A quote in a comment is not a part of the text around it.
    const mark = char === '#' ? 1 : text.startsWith('//', at) ? 2 : 0;
    if (mark > 0 && /^\s?$/u.test(text[at - 1] ?? '')) {
      const next = text.indexOf('\n', at);
      comments.push({ start: at + mark, end: next === -1 ? text.length : next });
      if (next === -1) break;
      at = next;
      continue;
    }
    // An escape outside a string shows that the text is a part of a string.
    if (char === '\\') lineAt(at++);
    if (char !== '"' && (char !== "'" || /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 1), at)) && !/(?:^|[^\w'"])[bfru]{1,2}$/iu.test(text.slice(Math.max(0, at - 3), at)))) continue;
    // The `'s` after `config.toml` in backticks, quotes or brackets opens no string.
    if (char === "'" && /^[^\s=:,([{]'s(?![\w'])/u.test(text.slice(Math.max(0, at - 1), at + 3))) {
      lineAt(at);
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
    const escape = text[at] === '\\' ? ESCAPE.exec(text.slice(at, Math.min(end, at + 6))) : null;
    out += escape === null ? text[at]! : escape[1] === undefined ? ESCAPES[escape[2]!] ?? escape[2]! : String.fromCharCode(Number.parseInt(escape[1], 16));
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

/**
 * Finds the value of each secret name and header line. It reads the content of each string as a text of its own, so each
 * JSON level has the same rules. In a line where the quotes do not make pairs, it hides each value that is possible.
 */
function entrySpans(text: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  let budget = 64 * (text.length + 1024);
  // `at` holds the place of each character in the first text, and the end.
  const read = (view: string, at: readonly number[], nested = false) => {
    if (view.length < 4) return;
    budget -= view.length;
    if (budget < 0) return;
    const hide = (name: string, start: number, value: string) => {
      if (/^["'\s]*$/u.test(value) || HEADER_VALUE_REFERENCE.test(value)) return;
      const scheme = /auth|^x-/iu.test(name) ? HEADER_SCHEME.exec(value)?.[0].length ?? 0 : 0;
      spans.push({ start: at[start + scheme]!, end: at[start + value.length]! });
    };
    const part = (start: number, end: number) => read(view.slice(start, end), at.slice(start, end + 1), true);
    const decoded = (start: number, end: number) => {
      const [out, places] = unescaped(view, start, end);
      if (out.length < end - start) read(out, [...places, end].map(place => at[place]!), true);
      else if (start > 0 || end < view.length) part(start, end);
    };
    const { strings, unsure, comments } = textStrings(view);
    for (const { start, end } of comments) part(start + /^[#/\s]*/u.exec(view.slice(start, end))![0].length, end);
    const inside = (place: number) => {
      let [low, high] = [0, strings.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (strings[middle]!.end + strings[middle]!.size <= place) low = middle + 1;
        else high = middle;
      }
      return low < strings.length && strings[low]!.start <= place;
    };

    let last = 0;
    let hidden = false;
    let shell = 0;
    let noted = 0;
    strings.forEach((string, index) => {
      const open = string.start - string.size;
      // A name in a comment does not name the string after it.
      let comment: { end: number } | undefined;
      while (noted < comments.length && comments[noted]!.end <= open) comment = comments[noted++];
      const before = view.slice(comment?.end ?? last, open);
      const previous = strings[index - 1];
      const value = view.slice(string.start, string.end);
      last = string.end + string.size;
      const separator = /(?::=|=>|[:=,])$/u.exec(before.trimEnd())?.[0] ?? '';
      const rest = before.trimEnd().slice(0, before.trimEnd().length - separator.length).trimEnd();
      const quoted = rest === '' && previous !== undefined && comment === undefined;
      const name = quoted ? unescaped(view, previous.start, previous.end)[0].trim() : separator === ',' ? '' : bareName(rest);
      if (open < shell) return;
      // `$1` is an argument of a shell script.
      if (separator === '=' && /=$/u.test(before) && view[open] === '"') {
        shell = open + (SHELL_COMMAND.exec(view.slice(open))?.[0].length ?? 0);
        if (shell > open || /^\$\{?\d\}?$/u.test(value)) return;
      }
      const inline = /^\s*[,\])]/u.test(view.slice(last, last + 64)) ? INLINE_FLAG.exec(value.slice(0, 256))?.[0].length ?? 0 : 0;
      const flag = separator === ',' && quoted && LISTED_FLAG.test(name.slice(0, 256)) && !(FLAG_ALONE.test(name) && value.startsWith('-'));
      // `"a"'b'c"d"` is one value in a shell command.
      const joined = hidden && previous !== undefined && /^[^\s"',;:)}\]]*$/u.test(before);
      hidden = joined || flag || separator !== '' && separator !== ',' && secretName(name);
      if (hidden) {
        hide(name, string.start, value);
        // A shell also joins the word next to the string. A `#` there starts a comment in TOML.
        const next = view.slice(last, last + 256);
        if (!(/\s$/u.test(before) ? /^#/u : /^#(?:\s|$)/u).test(next)) hide('', last, /^[^\s"',;:)}\]]*/u.exec(next)![0]);
      }
      if (!hidden && inline > 0) hide('', string.start + inline, value.slice(inline));
      if (view[open] === '"') decoded(string.start, string.end);
      else part(string.start, string.end);
    });

    for (const match of view.matchAll(HEADER_LINE)) {
      const { marks, tick, name } = match.groups!;
      const start = match.index + match[0].length;
      if (!secretName(name!) || inside(start - 1)) continue;
      const value = view.slice(start).split(tick ?? '\n', 1)[0]!.split('\n', 1)[0]!.trimEnd();
      if (HEADER_PLAIN.test(value)) continue;
      const whole = name!.includes('-') || /^authorization$/iu.test(name!) && ((marks ?? '') === '' || nested && match.index === 0);
      if (whole || /^(?:[A-Z]|authorization$)/u.test(name!) && HEADER_WORD.test(value)) hide(name!, start, value);
    }

    for (const { start, end } of unsure) {
      const entries = /(?:(["'])(?<quoted>[^"'\\\n]+)\1|(?<![\w.$-])(?<bare>[\w.$-]+))[ \t]*(?::=|=>|[:=])[ \t]*(?<open>"""|'''|["'])/gu;
      const line = view.slice(start, end);
      for (let match = entries.exec(line); match !== null; match = entries.exec(line)) {
        const from = entries.lastIndex;
        const quote = match.groups!.open!;
        entries.lastIndex = from - quote.length;
        if (!secretName((match.groups!.quoted ?? match.groups!.bare)!) || SHELL_COMMAND.test(line.slice(from - 1))) continue;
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
  return budget < 0 ? [{ start: 0, end: text.length }] : spans;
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
function hideAlso({ text, origin }: Redaction, spans: readonly RedactionSpan[]): string {
  const hidden = new Uint8Array(spans.reduce((length, span) => Math.max(length, span.end), 0));
  for (const { start, end } of spans) hidden.fill(1, start, end);
  let out = '';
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
      out += hides ? mask || '[REDACTED]' : text.slice(at, end);
      at = end;
    } else out += text[at++];
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * The public form of a chat text: home paths become `~` paths, every other
 * absolute path is masked, and credential tokens are replaced. A text that
 * still holds a secret, or is too long, is withheld whole.
 */
export function publicEnvironmentChatText(text: string, home: string | null): string {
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
  out = hideAlso(shown, [...valueSpans(first.text, FLAG_VALUE), ...valueSpans(first.text, HEADER_VALUE), ...entrySpans(first.text)]);
  return hasUnredactedSecret(out) || [...out].length > PUBLIC_TEXT_MAX_CHARS ? ENVIRONMENT_CHAT_WITHHELD : out;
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
