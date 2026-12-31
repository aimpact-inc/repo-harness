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
/** A name of a branch or a file with a word such as `task-` in it, and the path after it. No part is as long as a key. */
const TASK_NAME = '(?<![A-Za-z0-9\\\\])(?:a|de|di|ma|ri|ta)sk(?:-(?!proj-|ant-|or-)[a-z0-9]{1,15})+(?![\\w-])(?:\\/[\\w.-]+)*';
const HELD_BACK = new RegExp(`${CHAT_LINK}|${TASK_NAME}`, 'gu');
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
  const shown = release(publicEnvironmentChatText(held, home).replace(TOKEN, '[REDACTED]').replace(/(?<=REDACTED\])\/[^\s"'`)\]>}]*/gu, ''));
  return isPublicPmText(shown) ? shown : ENVIRONMENT_CHAT_WITHHELD;
}

export const isPublicPmText = (value: unknown): value is string =>
  typeof value === 'string' && isPublicEnvironmentChatText(hold(value).held) && !holdsSecret(value);

/** The sign that stands for a plain page. */
const LINK = '\ue000';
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
  return [TARGET_PAGE, LINK_PAGE].reduce((rest, page) => rest.replace(page, (link, host: string, _path: string, fragment?: string) =>
    (LOCAL_HOST.test(host) || HIDDEN_SIGN.test(link) || (fragment !== undefined && host.toLowerCase() !== 'github.com') ? link : LINK)), text);
}

const SECRET_NAME = '(?:token|secret(?:[ _-]?key)?|pass(?:word|wd|phrase|code)|pwd|(?:api|access|private)[ _-]?key|credentials?|密[码碼钥鑰匙]|口令|令牌|私[钥鑰]|金鑰|[凭憑][证證据據]|授权码)';
/** The forms of a name with its value, for the text of `plain`. The shared assignment rule knows no Chinese name. */
const NAMED_VALUES = [
  new RegExp(`${SECRET_NAME}[^\\p{L}\\p{N}\\n]{0,12}[:=](?![^\\p{L}\\p{N}\\n#]{0,12}#\\d{1,6}(?!\\w))[^\\p{L}\\p{N}\\n]{0,12}(?:\\n[ \\t]+)?[\\x21-\\x7e]{4}`, 'iu'),
  new RegExp(`${SECRET_NAME}[^\\p{L}\\p{N}\\n]{0,12}(?:[是为為]|is\\b)[^\\p{L}\\p{N}\\n]{0,12}(?=[a-z][\\x21-\\x7e]*\\d)[\\x21-\\x7e]{4}`, 'iu'),
  new RegExp(`\\bname:[ \\t]*["']?[\\w-]*${SECRET_NAME}[\\w-]*["']?[ \\t]*\\n[ \\t]*value:`, 'iu'),
  // The quoted value of a flag or a header goes on in the next line.
  new RegExp(`(?<![\\w-])-(?:[a-z]*H|-?[\\w-]{0,40}${SECRET_NAME})[ \\t=]*\\\\?["'][^"'\\n]*\\n`, 'iu'),
];
/** The text with ASCII signs for full-width signs and quotation marks, without emphasis and signs that nobody sees. */
const plain = (text: string): string => text.normalize('NFKC').replace(/[\ua789\u2236\u02d0]/gu, ':').replace(/[\p{Pi}\p{Pf}「」『』【】〈〉《》〝〞〟]/gu, '"').replace(/\p{Cf}|[*`]|(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/gu, '');

const PRIVATE_FORMS = [
  // A link that is no plain page, and one that goes on after its end. `#12` is an issue.
  /[:\u02d0]\/\//u, /\ue000\S*?(?:[?&=@＃＆＝＠]|%[\da-f]{2}|#(?!\d{1,6}(?![\w-])))[^\s\ue000]/iu,
  // A query, and an address without its scheme that has a fragment.
  /[?&#;][^\s=?&#;]{1,200}=\S/u, /(?<![\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s?#]*[?#][^\s\p{P}]/iu,
  // Home paths, network paths and email addresses.
  /(?:(?<![A-Za-z0-9./~])~(?:[a-z_][\w.-]*)?|\$HOME|\$\{HOME\}|%[a-z_]+%)[\\/]/iu, /(?<![A-Za-z0-9\\])\\\\[\w.-]+\\/u,
  /[\p{L}\p{N}_+-]@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}/u,
  // Chinese text has no space before a path, and a dash or an emphasis sign can stand there. `前端/后端` and `桌面端/web/CLI` are words.
  /(?:(?![\x00-\x7f])[\p{L}\p{N}\p{M}]|[_~-])(?:[a-z]:[\\/]|\/(?:[\w.-]+\/[\w-]+(?:\/|\.[a-z])|(?:users|home|root|private|tmp|var|etc|opt|usr|mnt|srv|volumes)\/))/iu,
];

const ASSIGNMENTS = { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true };

/**
 * True for a text that cannot go on the public whiteboard: a credential, a local or network path, an email address or a
 * link that can hold one. It reads the whole text and each line. The limit: it knows a credential by its form or by a
 * name and `:` or `=` before it. No rule can tell a credential that looks like a plain word, or a part of a plain path,
 * from one.
 */
export const isPrivateBoardText = (text: string): boolean => [...new Set([text, ...text.split('\n')])].some((part) => {
  // The address of a clone is no email address.
  const rest = withoutPages(part).replace(/(?<![\w.+-])git@github\.com(?=:[\w-]+\/)/gu, 'git').replace(new RegExp(TASK_NAME, 'gu'), 'name');
  const words = plain(part);
  return part.search(SIGNS) >= 0 || [part, words].some(each => holdsSecret(each) || redactSecretAssignments(each, ASSIGNMENTS) !== each)
    || NAMED_VALUES.some(form => form.test(words))
    || publicEnvironmentChatText(rest, null) !== rest || PRIVATE_FORMS.some(form => form.test(rest));
});
