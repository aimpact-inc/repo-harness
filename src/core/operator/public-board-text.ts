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

// The shared rules read the `//` of a link as a local path and `task-` as the start of a key. So the chat holds back a link
// without a credential and a name such as `task-4687-pm-chat`: signs of the private use area with the same length stand for it.
const CHAT_LINK = `(?<![A-Za-z0-9])https:\\/\\/${closed('[^\\x00-\\x20<>"\'`()\\[\\]{}\\x7f-\\u{10ffff}]')}`;
const HELD_BACK = new RegExp(`${CHAT_LINK}|(?<![A-Za-z0-9\\\\])(?:a|de|di|ma|ri|ta)sk(?:-(?!proj-|ant-|or-)[a-z0-9]{1,15})+(?![\\w-])(?:\\/[\\w.-]+)*`, 'gu');
const FIRST_SIGN = 0xe000;
const LAST_SIGN = 0xf8ff;
const SIGNS = /([\ue000-\uf8ff])\1*/gu;

function hold(text: string): { readonly held: string; readonly release: (shown: string) => string } {
  const parts: string[] = [];
  const held = text.replace(HELD_BACK, (part) => {
    if (holdsSecret(part) || FIRST_SIGN + parts.length > LAST_SIGN) return part;
    parts.push(part);
    return String.fromCharCode(FIRST_SIGN + parts.length - 1).repeat(part.length);
  });
  return { held, release: shown => shown.replace(SIGNS, (run, sign: string) => {
    const part = parts[sign.charCodeAt(0) - FIRST_SIGN];
    return part?.length === run.length ? part : '[REDACTED]';
  }) };
}

export function publicPmText(text: string, home: string | null): string {
  const { held, release } = hold(text.replace(SIGNS, ''));
  // A mask can make the text after it look like a path, so that text goes too.
  const shown = release(publicEnvironmentChatText(held, home).replace(TOKEN, '[REDACTED]').replace(/(?<=REDACTED\])[\\/][^\s"'`)\]>}]*/gu, ''));
  return isPublicPmText(shown) ? shown : ENVIRONMENT_CHAT_WITHHELD;
}

export const isPublicPmText = (value: unknown): value is string =>
  typeof value === 'string' && isPublicEnvironmentChatText(hold(value).held) && !holdsSecret(value);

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

const SECRET_NAME = '(?:token|secret|pass(?:word|wd|phrase)|api[ _-]?key|credentials?|密码|口令|密钥|令牌)';
const PRIVATE_FORMS = [
  // A link that is no plain page, and one that goes on after its end. `#12` is an issue.
  /[:\u02d0]\/\//u, /\ue000\S*?(?:[?&=@]|#(?!\d{1,6}(?![\w-])))[^\s\ue000\ue001]/u, /\ue001\)+[*_]*(?:[?&=@/\\:]|#(?!\d{1,6}(?![\w-])))\S/u,
  // A query, and an address without its scheme that has a fragment.
  /[?&#;][^\s=?&#;]{1,200}=\S/u, /(?<![\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s?#]*[?#][^\s\p{P}]/iu,
  // Home paths, network paths and email addresses.
  /(?<![\w./~-])(?:~(?:[a-z_][\w.-]*)?|\$HOME|\$\{HOME\}|%[a-z_]+%)[\\/]/iu, /(?<![\w\\])\\\\[\w.-]+\\/u,
  /[\p{L}\p{N}_+-]@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}/u,
  // Chinese text has no space before a path. `前端/后端` and `设计/UI/交互` are words.
  /(?![\x00-\x7f])[\p{L}\p{N}\p{M}](?:[a-z]:[\\/]|\/(?:[\w.-]+\/[\w.-]|(?:users|home|root|private|tmp|var|etc|opt|usr|mnt|srv|volumes)\/))/iu,
  // The shared assignment rule knows neither a Chinese name, nor a full-width sign, nor the two lines of a name and its value.
  new RegExp(`${SECRET_NAME}["'\`*_]*\\s*[:：=＝]\\s*["'\`*_]*[\\x21-\\x7e]{4}`, 'iu'),
  new RegExp(`\\bname:[ \\t]*["']?[\\w-]*${SECRET_NAME}[\\w-]*["']?[ \\t]*\\n[ \\t]*value:`, 'iu'),
  // The quoted value of a flag or a header goes on in the next line.
  new RegExp(`(?<![\\w-])-(?:[a-z]*H|-?[\\w-]{0,40}${SECRET_NAME})[ \\t=]*\\\\?["'][^"'\\n]*\\n`, 'iu'),
];

const ASSIGNMENTS = { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true };

/**
 * True for a text that cannot go on the public whiteboard: a credential, a local or network path, an email address or a
 * link that can hold one. It reads the whole text and each line. The limit: it knows a credential by its form or by the
 * name beside it. No rule can tell a credential that looks like a plain word, or a part of a plain path, from one.
 */
export const isPrivateBoardText = (text: string): boolean => [...new Set([text, ...text.split('\n')])].some((part) => {
  // The address of a clone is no email address.
  const rest = withoutPages(part).replace(/(?<![\w.+-])git@github\.com(?=:[\w-]+\/)/gu, 'git');
  return part.search(SIGNS) >= 0 || holdsSecret(part) || redactSecretAssignments(part, ASSIGNMENTS) !== part
    || publicEnvironmentChatText(rest, null) !== rest || PRIVATE_FORMS.some(form => form.test(rest));
});
