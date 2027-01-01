import { ADDITIONAL_PUBLIC_TOKEN_PATTERN as ADDITIONAL_CHAT_TOKEN, hasUnredactedSecret, SECRET_STEPS } from './secret-patterns';
import type { RedactionSpan } from './secret-text-utils';

export const CHAT_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/u;
// ---------------------------------------------------------------------------
// Text redaction

/** The one text of a withheld field. */
export const ENVIRONMENT_CHAT_WITHHELD = '[withheld]';
const PUBLIC_TEXT_MAX_CHARS = 20_000;
// A `/` starts an absolute path unless a word character, `.`, `-`, `/` or `~` precedes it. `~/x` stays a home path.
const ABSOLUTE_PATH = /(?<![\p{L}\p{N}\p{M}_./~-])\/[^\s"'`)\]>}]+|(?<![\p{L}\p{N}\p{M}_])[A-Za-z]:[\\/][^\s"'`)\]>}]*/gu;
export const PRIVATE_PATH = '[private path]';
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
  // Configuration and tool output must not reveal local paths to an agent.
  let out = text;
  if (home !== null && home.length > 1 && home.startsWith('/')) {
    const root = home.endsWith('/') ? home.slice(0, -1) : home;
    out = out.replace(new RegExp(`${escapeRegExp(root)}(?=/|$|[\\s"'\`)\\]>}])`, 'gu'), '~');
  }
  return maskChatText(out,'configuration');
}

/** Local conversation view: retain ordinary references, but never raw credential tokens. */
export function localEnvironmentChatText(text: string): string {
  const shown = maskChatText(text, 'conversation').replace(ADDITIONAL_CHAT_TOKEN, '[REDACTED]');
  return isLocalEnvironmentChatText(shown) ? shown : ENVIRONMENT_CHAT_WITHHELD;
}

export function maskChatText(text: string, surface: 'configuration' | 'conversation'): string {
  let out = text.replace(/\r\n?/gu, '\n').replace(new RegExp(CHAT_CONTROL.source, 'gu'), '');
  const first = { text: out, origin: Array.from({ length: out.length }, (_, at) => at) };
  const steps = (redaction: Redaction, all: readonly ((text: string) => readonly RedactionSpan[])[]) => all.reduce((state, spans) => redact(state, spans(state.text)), redaction);
  const shared = surface === 'conversation' ? SECRET_STEPS : [(value: string) => matchSpans(value, ABSOLUTE_PATH, () => PRIVATE_PATH), ...SECRET_STEPS];
  const flags = redact(first, matchSpans(out, SECRET_FLAG, match => `${match[1]}[REDACTED]`));
  // A header mask never makes a text readable that the shared rules withhold.
  if (hasUnredactedSecret(steps(flags, shared).text)) return ENVIRONMENT_CHAT_WITHHELD;
  const shown = steps(flags, [...HEADER_STEPS, ...shared]);
  if (hasUnredactedSecret(shown.text)) return ENVIRONMENT_CHAT_WITHHELD;
  // The scan reads the first text, so it can only hide more than the rules above.
  out = hideAlso(shown, [...valueSpans(first.text, FLAG_VALUE), ...valueSpans(first.text, HEADER_VALUE)]);
  return hasUnredactedSecret(out) || [...out].length > PUBLIC_TEXT_MAX_CHARS ? ENVIRONMENT_CHAT_WITHHELD : out;
}

/** The loopback chat view may show local references. The tool projection remains separate. */
export function isLocalEnvironmentChatText(value: unknown): value is string {
  return isChatText(value) && value.search(ADDITIONAL_CHAT_TOKEN) < 0;
}

export function isChatText(value: unknown): value is string {
  return typeof value === 'string' && !CHAT_CONTROL.test(value) && [...value].length <= PUBLIC_TEXT_MAX_CHARS && !hasUnredactedSecret(value);
}
