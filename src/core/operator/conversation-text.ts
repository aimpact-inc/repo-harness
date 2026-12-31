/** The local reader and its decoder share the credential and terminal-control rules. */
import { privateKeyLines } from '../board/seats-dispatch/seat-text-redaction';
import { redactReviewInputText } from '../security/review-input-redaction';
import { hasUnredactedSecret } from '../security/secret-patterns';
import { hasCredentialCarrier } from './agent-config';
import { withoutSecrets } from './public-board-text';

export const WITHHELD_LINE = '[withheld]';
/** Longer text is cut at a line end before the filters run. */
const RAW_MAX_CHARS = 64 * 1024;

const TERMINAL_SEQUENCE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/gu;
// C0 and C1 controls, invisible and direction marks, the private use area and lone surrogates.
const UNSAFE_CHARACTER = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ue000-\uf8ff\ufeff\p{Surrogate}]/gu;

const UNSAFE_LINK = /(?<![\w-])(?:javascript|vbscript|data|blob):\S+/giu;
/** Links that grant access by themselves. A repository page can have a `hook` directory, so GitHub pages are no such link. */
const PRIVATE_URL = /https?:\/\/(?:api\.telegram\.org\/(?:file\/)?bot|(?:[\w-]+\.)*(?:web)?hooks?\.|(?!github\.com\/)[^\s"'<>]*\/(?:(?:incoming)?webhook\w*|hooks?|trigger)\/)|[?&][\w-]*(?:pwd|pass|passwd|password|credential)=/iu;
/** User information that is more than an account name. Without a scheme, a package version or an image digest is none. */
const USER_INFO = /:\/\/(?:[^\s/@:]*:[^\s/@]*|[^\s/@:]{20,})@|(?<![\w:/.-])(?!(?:npm|jsr|workspace):)[A-Za-z][\w.-]*:[^\s/@:"'`]+@(?!sha\d+:)[A-Za-z\[]/iu;
/** The shared rules already hid this value, so its label can show when nothing follows. A plain password line can continue below, so it stays withheld. */
const HIDDEN_ASSIGNMENT = /\b(?!password\b)[\w-]+["']?\s*[:=]\s*["']?\[REDACTED\]\s*$/giu;
const ENCODED_RUN = /[A-Za-z0-9+/]{40,}={0,2}|[A-Za-z0-9_-]{40,}/gu;
/** The shared credential-label rule is quadratic on one unbroken run, so a longer run never reaches it. */
const RUN_MAX_CHARS = 200;
/** Commit hashes and UUIDs use one case, and a path has a separator. A random key has neither. */
const opaque = (run: string): boolean => !run.includes('/') && /\d/u.test(run) && /[a-z]/u.test(run) && /[A-Z]/u.test(run);

function plain(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(TERMINAL_SEQUENCE, '').replace(UNSAFE_CHARACTER, '');
}

/** The public form of one complete text. A line that can still hold a credential becomes `[withheld]`. */
export function publicConversationText(text: string): string {
  const out = withoutSecrets(redactReviewInputText(plain(text))).replace(UNSAFE_LINK, '[link]').replace(ENCODED_RUN, run =>
    run.length > RUN_MAX_CHARS || run.endsWith('=') || opaque(run) ? '[data]' : run);
  const lines = out.split('\n');
  const keys = privateKeyLines(lines);
  return lines.map((line, at) => keys[at] || PRIVATE_URL.test(line) || USER_INFO.test(line) || hasUnredactedSecret(line)
    || hasCredentialCarrier(line.replace(HIDDEN_ASSIGNMENT, ''))
    ? WITHHELD_LINE : line).join('\n');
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

/** Keep opaque binding identifiers private without erasing file paths or URLs around them. */
export function privateLiterals(values: readonly string[]): readonly string[] {
  const forms = values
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

export function publicConversationField(text: string, max: number, literals: readonly string[]): PublicFieldResult {
  const raw = cut(text, RAW_MAX_CHARS);
  if (raw === null) return { ok: false, reason: 'too_large' };
  const filtered = publicConversationText(raw);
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
