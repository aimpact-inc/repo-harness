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

const PRIVATE_PATH = '[private path]';
/** Each mask hides one form of private text. The local view then shows the ones that `shows` accepts. */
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
/** Links that grant access by themselves. A repository page can have a `hook` directory, so GitHub pages are no such link. */
const PRIVATE_URL = /^https?:\/\/(?:api\.telegram\.org\/(?:file\/)?bot|(?:[\w-]+\.)*(?:web)?hooks?\.|(?!github\.com\/)\S*\/(?:(?:incoming)?webhook\w*|hooks?|trigger)\/)|[?&;][\w-]*(?:pwd|pass|credential)\w*=/iu;
const LINK_SCHEME = /^(?:https?|ssh|git|file):\/\/|^mailto:/iu;
/** A link user that is more than an account name: it has a password, or it is a token. */
const LINK_USER = /:\/\/(?:[^\s/@:]*:[^\s/]*|[^\s/@:]{20,})@/u;
/** `user:password@host` without a scheme. A package version or an image digest is none. */
const USER_PASSWORD = /(?<![\w:/.-])(?!(?:npm|jsr|workspace|mailto):)[A-Za-z][\w.-]*:[^\s/@:"'`]+@(?!sha\d+:)[A-Za-z\[]/iu;
/** The shared rules already hid this value, so its label can show when nothing follows. A plain password line can continue below, so it stays withheld. */
const HIDDEN_ASSIGNMENT = /\b(?!password\b)[\w-]+["']?\s*[:=]\s*["']?\[REDACTED\]\s*$/giu;
const ENCODED_RUN = /[A-Za-z0-9+/]{40,}={0,2}|[A-Za-z0-9_-]{40,}/gu;
/** The shared credential-label rule is quadratic on one unbroken run, so a longer run never reaches it. */
const RUN_MAX_CHARS = 200;
const encoded = (run: string): boolean => run.length > RUN_MAX_CHARS
  || (/\d/u.test(run) && /[a-z]/u.test(run) && /[A-Z]/u.test(run));
// These marks are in the stripped private use area, so input cannot hold them.
const HELD = /\[[a-z ]+\]\ue001(\d+)\ue002/gu;
const HELD_MARK = /\ue001\d+\ue002/gu;

function shows(mask: string, value: string, before: string): boolean {
  if (value.length > RAW_MAX_CHARS) return false;
  if (mask === '[link]') {
    return LINK_SCHEME.test(value) && !PRIVATE_URL.test(value) && !LINK_USER.test(value) && !hasCredentialCarrier(value)
      && !(value.match(ENCODED_RUN) ?? []).some(run => !run.includes('/') && encoded(run));
  }
  // After a colon or a slash, the text before `@` can be a password.
  return mask !== '[account]' || !/[:/]/u.test(before);
}

function plain(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(TERMINAL_SEQUENCE, '').replace(UNSAFE_CHARACTER, '');
}

/**
 * The public form of one complete text. A line that can hold a credential
 * becomes `[withheld]`. That decision reads the line with every mask in place,
 * so a path, link, account or id that shows never weakens it.
 */
export function publicConversationText(text: string): string {
  const held: string[] = [];
  let out = withoutSecrets(redactReviewInputText(plain(text)));
  for (const [pattern, mask] of MASKS) {
    out = out.replace(pattern, (...found: unknown[]) => {
      const value = found[0] as string;
      const at = found.at(-2) as number;
      if (!shows(mask, value.replace(HELD_MARK, ''), (found.at(-1) as string).charAt(at - 1))) return mask;
      return `${mask}\ue001${held.push(value) - 1}\ue002`;
    });
  }
  // A path mask can start before an earlier mask and end inside it, so that one is complete again only after a pass.
  const restore = (line: string): string => {
    for (let shown = line; ; line = shown) {
      shown = line.replace(HELD, (_, index: string) => held[Number(index)]!);
      // A mask that stays can cover the start of an earlier one. Its rest is no text.
      if (shown === line) return shown.replace(HELD_MARK, '');
    }
  };
  const lines = out.replace(ENCODED_RUN, run => encoded(run) ? '[data]' : run).split('\n');
  const keys = privateKeyLines(lines);
  return lines.map((line, at) => {
    const shown = restore(line);
    return keys[at] || USER_PASSWORD.test(shown) || hasUnredactedSecret(shown)
      || hasCredentialCarrier(line.replace(HELD_MARK, '').replace(HIDDEN_ASSIGNMENT, '')) ? WITHHELD_LINE : shown;
  }).join('\n');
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
