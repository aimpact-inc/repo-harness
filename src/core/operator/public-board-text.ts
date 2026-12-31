/**
 * What the PM chat may show and what may go on the whiteboard. The whiteboard
 * and its reports are as public as the repository, so the board refuses what
 * the chat would only mask, and each link that is not a plain public page.
 */
import { hasUnredactedSecret, redactSecretAssignments, replaceSecrets } from '../security/secret-patterns';
import { ENVIRONMENT_CHAT_WITHHELD, isPublicEnvironmentChatText, publicEnvironmentChatText } from './environment-chat';

/**
 * Tokens that the shared rules do not know. They run after the shared rules, so they never cut a text that one of those
 * hides whole. A letter after a backslash is an escape of JSON text and no part of a word.
 */
const TOKEN = /(?<!(?<!\\)[A-Za-z0-9])(?:gh[ousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36,}|AIza[A-Za-z0-9_-]{35,}|ya29\.[A-Za-z0-9_-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|ASIA(?=[A-Z]*[0-9])[0-9A-Z]{16}(?![A-Za-z0-9]))/gu;

export const holdsSecret = (text: string): boolean => hasUnredactedSecret(text) || text.search(TOKEN) >= 0;
/** The text without the credentials that a rule knows. */
export const withoutSecrets = (text: string): string => replaceSecrets(text).replace(TOKEN, '[REDACTED]');

const PATH_CHARS = '[\\w.~%+-]';
/** Closed brackets, so a link ends before the bracket that is not its own. `[[...slug]]` is one level deeper. */
const closed = (chars: string): string => `(?:${chars}|\\(${chars}*\\)|\\[(?:${chars}|\\[${chars}*\\])*\\])*`;

export function publicPmText(text: string, home: string | null): string {
  const shown = publicEnvironmentChatText(text, home).replace(TOKEN, '[REDACTED]');
  return isPublicPmText(shown) ? shown : ENVIRONMENT_CHAT_WITHHELD;
}

export const isPublicPmText = (value: unknown): value is string =>
  isPublicEnvironmentChatText(value) && !holdsSecret(value);

/** Signs that stand for a plain page: a bare link, and the target of a Markdown link. */
const LINK = '\ue000';
const TARGET = '\ue001';
/** One plain page: a domain name, a path, a fragment. No port, no query, no user name, no letter outside ASCII. */
const PAGE = `https:\\/\\/((?:[a-z0-9-]+\\.)+[a-z]{2,})((?:\\/@?${closed(PATH_CHARS)})*)(#[\\w%.-]+)?`;
const TARGET_PAGE = new RegExp(`(?<=\\]\\()${PAGE}(?=\\))`, 'giu');
/** A bare link ends at closing signs and then a space or the end, at a Chinese closing sign or at the border of a table cell. */
const LINK_PAGE = new RegExp(`(?<![A-Za-z0-9])${PAGE}(?=[)\\]}>"'\`*_.,:;!?]{0,12}(?:\\s|$|[|）】」』》〉］｝”、。，；：！？…]))`, 'giu');
const LOCAL_HOST = /\.(?:arpa|corp|home|internal|intranet|lan|local|localdomain|localhost|ts\.net)$/iu;
/** Percent signs that hide a path, a query, a fragment or an address. */
const HIDDEN_SIGN = /%(?:2[356f]|3[df]|40|5c)/iu;

function withoutPages(text: string): string {
  // GitHub uses fragments for comments, headings and lines. Elsewhere one can hold a credential.
  const sign = (stand: string) => (link: string, host: string, _path: string, fragment?: string) =>
    (LOCAL_HOST.test(host) || HIDDEN_SIGN.test(link) || (fragment !== undefined && host.toLowerCase() !== 'github.com') ? link : stand);
  return text.replace(TARGET_PAGE, sign(TARGET)).replace(LINK_PAGE, sign(LINK));
}

const SECRET_NAME = '(?:token|secret(?:[ _-]?key)?|pass(?:word|wd|phrase|code)|pwd|(?:api|access|private)[ _-]?key|credentials?|密[码碼钥鑰匙]|口令|令牌|私[钥鑰]|金鑰|[凭憑][证證据據]|授权码)';
/** What can stand between a name and its value: signs, a word in brackets before `:` (not the target of a link), and line breaks before no new list entry or heading. */
const NAME_END = `${SECRET_NAME}[^\\p{L}\\p{N}\\n(]{0,12}(?:(?<!\\])\\([^()\\n]{0,40}\\)[^\\p{L}\\p{N}\\n]{0,12})?[^\\p{L}\\p{N}\\n]{0,12}[:=]`;
const ENTRY = '[ \\t]*(?:[-+>|]|#{1,6}|\\d{1,3}[.)])[ \\t]';
const NAMED_VALUES = [
  // The forms are for the text of `plain`. The shared assignment rule knows no Chinese name. `#12` is an issue.
  new RegExp(`${NAME_END}(?![^\\p{L}\\p{N}#]*#\\d{1,5}(?!\\w))(?:[^\\p{L}\\p{N}\\n]|\\n(?!${ENTRY}))*?[\\x21-\\x7e]{4}`, 'iu'),
  new RegExp(`${NAME_END}\\s*\\n${ENTRY}+(?=[\\x21-\\x7e]*[a-z])(?=[\\x21-\\x7e]*\\d)[\\x21-\\x7e]{6,}[ \\t]*(?:\\n|$)`, 'iu'),
  new RegExp(`\\bname:[ \\t]*["']?[\\w-]*${SECRET_NAME}[\\w-]*["']?[ \\t]*\\n[ \\t]*value:`, 'iu'),
];
/** The text with ASCII signs for full-width signs and quotation marks, without emphasis and signs that nobody sees. */
const plain = (text: string): string => text.normalize('NFKC').replace(/[\ua789\u2236\u02d0]/gu, ':').replace(/[\p{Pi}\p{Pf}「」『』【】〈〉《》〝〞〟]/gu, '"').replace(/\p{Cf}|[*`]|(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/gu, '');

const PRIVATE_FORMS = [
  // A link that is no plain page, and one that goes on after its end. `#12` is an issue.
  /[:\u02d0]\/\//u, /\ue000[^\s|]*?\|*(?:[?&=@＃＆＝＠]|%[\da-f]{2}|#(?!\d{1,6}(?![\w-])))[^\s\ue000\ue001]/iu, /\ue001[)*_]+(?:[?&=@＃＆＝＠]|%[\da-f]{2}|#(?!\d{1,6}(?![\w-])))\S/iu,
  // A query, and an address without its scheme that has a fragment.
  /[?&#;][^\s=?&#;]{1,200}=\S/u, /(?<![\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s?#]*[?#][^\s\p{P}]/iu,
  // Home paths, network paths and email addresses.
  /(?:(?<![A-Za-z0-9./~])~(?:[a-z_][\w.-]*)?|\$HOME|\$\{HOME\}|%[a-z_]+%)[\\/]/iu, /(?<![A-Za-z0-9\\])\\\\[\w.-]+\\/u,
  /[\p{L}\p{N}_+-]@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}/u,
  // Chinese text has no space before a path, and a dash or an emphasis sign can stand there. `前端/后端` and `桌面端/web/CLI` are words.
  /(?:(?![\x00-\x7f])[\p{L}\p{N}\p{M}]|[_~-])(?:[a-z]:[\\/]|\/(?:[\w.-]+\/[\w-]+(?:\/|\.[a-z])|(?:users|home|root|private|tmp|var|etc|opt|usr|mnt|srv|volumes)\/))/iu,
];

/** The text without plain pages, the address of a clone, which is no email address. */
const withoutNames = (text: string): string => withoutPages(text)
  .replace(/(?<![\w.+-])git@github\.com(?=:[\w-]+\/)/gu, 'git');

const ASSIGNMENTS = { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true };

const CHUNK_CHARS = 16_000;
/** The shared chat rule takes no longer text, so it reads whole lines in parts. Each part starts in the middle of the last one. */
function chunks(text: string): readonly string[] {
  if (text.length <= CHUNK_CHARS) return [text];
  const lines = text.split('\n');
  const out: string[] = [];
  for (let from = 0; from < lines.length;) {
    let to = from;
    let middle = from + 1;
    for (let size = 0; to < lines.length && (to === from || size + lines[to]!.length < CHUNK_CHARS); to++) {
      size += lines[to]!.length + 1;
      if (size < CHUNK_CHARS / 2) middle = to + 1;
    }
    out.push(lines.slice(from, to).join('\n'));
    if (to === lines.length) break;
    from = Math.max(middle, from + 1);
  }
  return out;
}

/** The text with each command in one line: a line that goes on after a backslash, and the quoted value of an option. */
const joined = (text: string): string => text.replace(/\\\n\s*/gu, ' ')
  .replace(/(?<![\w-])--?\w[\w-]*(?:=|[ \t]*)\\?\$?["'][^"']{0,2000}/gu, option => option.replace(/\n\s*/gu, ' '));

/**
 * True for a text that cannot go on the public whiteboard: a credential, a local or network path, an email address or a
 * link that can hold one. It reads the whole text, each line, and each command in one line. The limit: it knows a
 * credential by its form or by a name and `:` or `=` before it. No rule can tell a credential that looks like a plain
 * word, or a part of a plain path, from one.
 */
export function isPrivateBoardText(text: string): boolean {
  const lines = text.split('\n');
  const shared = (part: string) => holdsSecret(part) || redactSecretAssignments(part, ASSIGNMENTS) !== part;
  const masked = (part: string) => chunks(part).some(chunk => publicEnvironmentChatText(chunk, null) !== chunk);
  return /[\ue000\ue001]/u.test(text) || masked(joined(withoutNames(text))) || [...new Set([text, ...lines])].some((part) => {
    const rest = withoutNames(part);
    const words = plain(part);
    return shared(part) || shared(words) || NAMED_VALUES.some(form => form.test(words)) || masked(rest) || PRIVATE_FORMS.some(form => form.test(rest));
  });
}
