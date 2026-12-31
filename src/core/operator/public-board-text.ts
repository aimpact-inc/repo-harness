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

// The path rule of the environment chat reads the `//` of a link as a local path, so the chat holds a link without a
// credential back from it. U+02D0 is a letter, so the slashes after it start no path.
const CHAT_LINK = /(?<![A-Za-z0-9])https:\/\/[^\x00-\x20<>"'`\x7f-\u{10ffff}]+/gu;
const HELD = 'https\u02d0//';
const release = (text: string) => text.replaceAll(HELD, 'https://');
const hold = (text: string) => release(text).replace(CHAT_LINK, link => (holdsSecret(link) ? link : HELD + link.slice('https://'.length)));

export function publicPmText(text: string, home: string | null): string {
  const shown = release(publicEnvironmentChatText(hold(text), home)).replace(TOKEN, '[REDACTED]');
  // A mask can make the text after it look like a path, and the view takes no such text.
  return isPublicPmText(shown) ? shown : ENVIRONMENT_CHAT_WITHHELD;
}

export const isPublicPmText = (value: unknown): value is string =>
  typeof value === 'string' && isPublicEnvironmentChatText(hold(value)) && !holdsSecret(value);

const PAGE = /https:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})((?:\/@?(?:[\w.~%+-]|\([\w.~%+-]*\)|\[[\w.~%+-]*\])*)*)(#[\w%.-]+)?/u.source;
/**
 * One plain page: a domain name, a path with closed brackets, a fragment. The link must end there, so no port, query, user
 * name or letter outside ASCII can follow the part that this rule has read: the target of a Markdown link ends at its
 * bracket, a bare link at closing signs and then a space, the end or a sign outside ASCII.
 */
const PAGES = [
  new RegExp(`(?<=\\]\\()${PAGE}(?=\\))`, 'giu'),
  new RegExp(`(?<![A-Za-z0-9])${PAGE}(?=[)\\]}>"'\`*_.,:;!?|]{0,12}(?:\\s|$|(?![\\x00-\\x7f])[\\p{P}\\p{S}]))`, 'giu'),
];
const LOCAL_HOST = /\.(?:arpa|corp|home|internal|intranet|lan|local|localdomain|localhost|ts\.net)$/iu;
/** Percent signs that hide a path, a query, a fragment or an address. */
const HIDDEN_SIGN = /%(?:2[356f]|3[df]|40|5c)/iu;
/** GitHub uses fragments for comments, headings and lines. Elsewhere one can hold a credential. */
const withoutPages = (text: string): string => PAGES.reduce((rest, page) => rest.replace(page, (link, host: string, _path: string, fragment?: string) =>
  (LOCAL_HOST.test(host) || HIDDEN_SIGN.test(link) || (fragment !== undefined && host.toLowerCase() !== 'github.com') ? link : 'link')), text);

const SECRET_NAME = '(?:token|secret|pass(?:word|wd|phrase)|api[ _-]?key|credentials?|密码|口令|密钥|令牌)';
const PRIVATE_FORMS = [
  // A link that is no plain page, and a query without its scheme.
  /[:\u02d0]\/\//u, /[?&#;][\w%.~-]+=[^\s=]/u,
  // Home paths, network paths and email addresses. `git@github.com` is the address of a clone.
  /(?<![\w./~-])(?:~(?:[a-z_][\w.-]*)?|\$HOME|\$\{HOME\}|%[a-z_]+%)[\\/]/iu, /(?<![\w\\])\\\\[\w.-]+\\/u,
  /(?<![\w.+-])(?!git@github\.com(?![\w-]|\.\w))[\w.+-]+@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}/iu,
  // Chinese text has no space before a path. `前端/后端` and `设计/UI/交互` are words.
  /(?![\x00-\x7f])[\p{L}\p{N}\p{M}](?:[a-z]:[\\/]|\/(?:[\w.-]+\/[\w.-]|(?:users|home|root|private|tmp|var|etc|opt|usr|mnt|srv|volumes)\/))/iu,
  // The shared assignment rule knows neither a Chinese name nor a full-width sign.
  new RegExp(`${SECRET_NAME}["'\`*_]*\\s*[:：=＝]\\s*["'\`*_]*[\\x21-\\x7e]{4}`, 'iu'),
];

const withoutAssignments = (text: string): string => redactSecretAssignments(text, { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true });

function isPrivatePart(text: string): boolean {
  const rest = withoutPages(text);
  return holdsSecret(text) || withoutAssignments(text) !== text || publicEnvironmentChatText(rest, null) !== rest || PRIVATE_FORMS.some(form => form.test(rest));
}

/** True for a text that cannot go on the public whiteboard: a credential, a local or network path, an email address or a link that can hold one. */
export const isPrivateBoardText = (text: string): boolean => [...new Set([text, ...text.split('\n')])].some(isPrivatePart);

const NAME_AT_END = new RegExp(`${SECRET_NAME}["'\`*_:：=＝\\\\\\s]*$`, 'iu');

/** The lines that a report must not repeat. A line below a key header, a flag or a name looks like nothing alone. */
export function privateBoardLines(text: string): ReadonlySet<string> {
  const lines = text.split('\n');
  const kept = [withoutSecrets(text), withoutAssignments(text)].map(each => new Set(each.split('\n')));
  const hidden = new Set(lines.filter(line => kept.some(each => !each.has(line))));
  for (const block of new Set(text.split(/\n(?=\s*\n|- |#)/u))) if (isPrivateBoardText(block)) for (const line of block.split('\n')) hidden.add(line);
  let named = false;
  for (const line of lines) {
    if (line.trim() === '') continue;
    if (named) hidden.add(line);
    named = NAME_AT_END.test(line);
  }
  return hidden;
}
