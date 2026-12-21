/**
 * The display filter of the Desktop conversation. It composes the shared
 * output filters and adds only the shapes that they leave: home paths, links,
 * accounts, native ids and encoded data. The projector and the wire decoder
 * use the same function, so text that the filter would change never renders.
 */
import { privateKeyLines } from '../board/seats-dispatch/advisor-seat-redaction';
import { redactReviewInputText } from '../security/review-input-redaction';
import { publicAgentConfigText } from './agent-config';

export const WITHHELD_LINE = '[withheld]';
const PRIVATE_PATH = '[private path]';
/** Longer text is cut at a line end before the filters run. */
const RAW_MAX_CHARS = 64 * 1024;

const TERMINAL_SEQUENCE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/gu;
// C0 and C1 controls, invisible and direction marks, the private use area and lone surrogates.
const UNSAFE_CHARACTER = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ue000-\uf8ff\ufeff\p{Surrogate}]/gu;

const MASKS: readonly (readonly [RegExp, string])[] = [
  [/(?<![a-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/|(?:data|blob|file|javascript|vbscript|mailto):(?=\S))[^\s<>"'`)\]]*/giu, '[link]'],
  [/(?<![\w./:~-])\/\/[\w-]+\.[^\s<>"'`)\]]*/gu, '[link]'],
  // A quoted path can hold spaces.
  [/(["'`])(?:~|\$\{?HOME\}?|\/[\w.@+-]+|[a-z]:[\\/])[\\/][^\n"'`]*\1/giu, PRIVATE_PATH],
  [/(?:(?<![\p{L}\p{N}_./~-])|(?<=(?:^|\s)-[A-Za-z]))(?:(?:~[\w.-]*|\$\{?HOME\}?)[\\/]|\/(?=[\w.@+-]+\/)|[A-Za-z]:[\\/]|\\\\(?=[\w.-]+\\))(?:\\ |[^\s"'`)\]>}])*/gu, PRIVATE_PATH],
  // Claude Code names a project directory after its absolute path.
  [/(?<![\w/])-(?:Users|home|private|tmp)-[\w.-]+/gu, PRIVATE_PATH],
  [/(?<![\w.%+-])[\w.%+-]+@(?!v?\d)[A-Za-z][\w-]*(?:\.[\w-]+)*(?::[\w./-]+)?/gu, '[account]'],
  [/(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/giu, '[id]'],
];
const ENCODED_RUN = /[A-Za-z0-9+/]{40,}={0,2}|[A-Za-z0-9_-]{40,}/gu;
/** The shared credential-label rule is quadratic on one unbroken run, so a longer run never reaches it. */
const RUN_MAX_CHARS = 200;
// A code comment is not a path. The placeholder is in the stripped private use area, so input cannot hold it.
const COMMENT_MARK = /\/\/(?=\s|$)/gmu;
const COMMENT_HOLD = '\ue000';

function plain(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(TERMINAL_SEQUENCE, '').replace(UNSAFE_CHARACTER, '');
}

/** The public form of one complete text. A line that can still hold a credential becomes `[withheld]`. */
export function publicConversationText(text: string): string {
  let out = redactReviewInputText(plain(text));
  for (const [pattern, mask] of MASKS) out = out.replace(pattern, mask);
  out = out.replace(ENCODED_RUN, run =>
    run.length > RUN_MAX_CHARS || (/\d/u.test(run) && /[a-z]/u.test(run) && /[A-Z]/u.test(run)) ? '[data]' : run);
  const lines = out.replace(COMMENT_MARK, COMMENT_HOLD).split('\n');
  const keys = privateKeyLines(lines);
  return lines.map((line, at) => {
    const shown = keys[at] ? '[configured]' : publicAgentConfigText(line);
    return shown === '[configured]' || shown === '[unavailable]' ? WITHHELD_LINE : shown;
  }).join('\n').replaceAll(COMMENT_HOLD, '//');
}

/** True when the filter keeps the text as it is. */
export function isPublicConversationText(value: string): boolean {
  return publicConversationText(value) === value;
}

const PRIVATE_VALUE = '[private]';
/** The masks of this filter. A literal inside one of them stays, so a mask never nests. */
const PLACEHOLDER = '\\[(?:private|private path|link|account|id|data|configured|withheld|REDACTED)\\]';
/** A cased letter or a digit continues a short token. Scripts without word spaces, such as Han, do not. */
const TOKEN_CHARACTER = '\\p{Lu}\\p{Ll}\\p{Lt}\\p{N}';

/** A path, link or account mask ends at these characters, also when they are inside a private value. */
const MASK_STOP = /[\s"'`)>}]/gu;
const joined = (literal: string): string => literal.replace(MASK_STOP, '_');

/**
 * The literals to mask, longest first. The shared filters run before the
 * literals, so the joined form of a value and the form that the filters leave
 * are literals too. One character cannot be told from prose, so it is no literal.
 */
export function privateLiterals(values: readonly string[]): readonly string[] {
  const forms = values.flatMap(value => [value, joined(value), publicConversationText(joined(value))])
    .filter(value => value.length >= 2 && value.replace(new RegExp(PLACEHOLDER, 'gu'), '').trim() !== '');
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}

/** A literal of two characters matches only as a complete token; a longer one matches anywhere. */
export function maskPrivateLiterals(text: string, literals: readonly string[]): string {
  let out = text;
  for (const literal of literals) {
    if (!out.includes(literal)) continue;
    const exact = literal.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
    const pattern = literal.length > 2 ? exact : `(?<![${TOKEN_CHARACTER}])${exact}(?![${TOKEN_CHARACTER}\\p{M}])`;
    out = out.replace(new RegExp(`(${pattern})|${PLACEHOLDER}`, 'gu'), (shown, hit?: string) => hit === undefined ? shown : PRIVATE_VALUE);
  }
  return out;
}

/** Cut at the last line end, then at the last space. A cut never splits a token. Null: no safe cut exists. */
export function cut(text: string, max: number): string | null {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const line = head.lastIndexOf('\n');
  const at = line > 0 ? line : head.lastIndexOf(' ');
  return at > 0 ? head.slice(0, at) : null;
}

export type PublicFieldResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: 'sensitive' | 'too_large' };

/**
 * Filter a text of any length, then bound it. `literals` come from
 * `privateLiterals`. The filters see the complete text first: a literal masked
 * before them can split a path, an account or a token, and its rest then shows.
 * A literal with a space is joined first, so that a mask cannot end inside it.
 */
export function publicConversationField(text: string, max: number, literals: readonly string[]): PublicFieldResult {
  const raw = cut(text, RAW_MAX_CHARS);
  if (raw === null) return { ok: false, reason: 'too_large' };
  let known = plain(raw);
  for (const literal of literals) known = known.replaceAll(literal, joined);
  const filtered = publicConversationText(known);
  const masked = maskPrivateLiterals(filtered, literals);
  const full = masked === filtered ? filtered : publicConversationText(masked);
  const shown = cut(full, max);
  if (shown === null) return { ok: false, reason: 'too_large' };
  const lines = shown.split('\n').filter(line => line.trim() !== '');
  if (!isPublicConversationText(shown) || (lines.length > 0 && lines.every(line => line === WITHHELD_LINE))) {
    return { ok: false, reason: 'sensitive' };
  }
  return { ok: true, text: shown, truncated: raw.length < text.length || shown.length < full.length };
}

/**
 * A terminal can wrap one long line, so a secret can continue below the line
 * that shows its label. Withhold the line after a masked line end, and go on
 * while a line is one unbroken run.
 */
export function withholdWrappedLines(shown: string): string {
  let open = false;
  return shown.split('\n').map(line => {
    const held = open && line.trim() !== '';
    open = /\[[A-Za-z ]+\]$/u.test(line) || (held && !/\s/u.test(line.trim()));
    return held ? WITHHELD_LINE : line;
  }).join('\n');
}
