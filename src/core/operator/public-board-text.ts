/**
 * What the PM chat may show and what may go on the whiteboard. The path rule of
 * the environment chat reads the `//` of a link as a local path, so a link is
 * held back from it: in the chat each link without a credential, on the board
 * only a plain evidence link. The whiteboard and its reports are as public as
 * the repository, so the board refuses what the chat would only mask.
 */
import { hasUnredactedSecret, replaceSecrets } from '../security/secret-patterns';
import { ENVIRONMENT_CHAT_WITHHELD, isPublicEnvironmentChatText, publicEnvironmentChatText } from './environment-chat';

/**
 * Tokens that the shared rules do not know. They run after the shared rules, so they never cut a text that one of those
 * hides whole. A letter after a backslash is an escape of JSON text and no part of a word.
 */
const TOKEN = /(?<!(?<!\\)[A-Za-z0-9])(?:gh[ousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36,}|AIza[A-Za-z0-9_-]{35,}|ya29\.[A-Za-z0-9_-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|ASIA(?=[A-Z]*[0-9])[0-9A-Z]{16}(?![A-Za-z0-9]))/gu;

export const holdsSecret = (text: string): boolean => hasUnredactedSecret(text) || text.search(TOKEN) >= 0;
/** The text without the credentials that a rule knows. */
export const withoutSecrets = (text: string): string => replaceSecrets(text).replace(TOKEN, '[REDACTED]');

const LINK = /\bhttps:\/\/[^\x00-\x20<>"'`\x7f-\u{10ffff}]+/gu;
// U+02D0 is a letter, so the slashes after it start no path.
const HELD = 'https\u02d0//';
const release = (text: string) => text.replaceAll(HELD, 'https://');
const hold = (text: string, open: (link: string) => boolean) => release(text).replace(LINK, link => (open(link) ? HELD + link.slice('https://'.length) : link));
const chatLink = (link: string) => !holdsSecret(link);

export function publicPmText(text: string, home: string | null): string {
  const shown = release(publicEnvironmentChatText(hold(text, chatLink), home)).replace(TOKEN, '[REDACTED]');
  return holdsSecret(shown) ? ENVIRONMENT_CHAT_WITHHELD : shown;
}

export const isPublicPmText = (value: unknown): value is string =>
  typeof value === 'string' && isPublicEnvironmentChatText(hold(value, chatLink)) && !holdsSecret(value);

const PUBLIC_HOST = /^(?:[a-z0-9-]+\.)+(?!(?:arpa|corp|home|internal|intranet|lan|local|localhost)$)[a-z]{2,}$/u;

/** A page that anybody can open. A user name, a port, a query or a fragment can hold a credential; GitHub uses fragments for comments and headings. */
function evidenceLink(link: string): boolean {
  let url: URL;
  try { url = new URL(link.replace(/[)\]*_.,:;!?]+$/u, '')); } catch { return false; }
  return !holdsSecret(link) && url.username === '' && url.password === '' && url.port === '' && url.search === ''
    && PUBLIC_HOST.test(url.hostname) && (url.hash === '' || (url.hostname === 'github.com' && /^#[\w-]+$/u.test(url.hash)));
}

const HOME_PATH = /(?<![\w./~-])(?:~[\w.-]*|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]/u;
const NETWORK_PATH = /(?<![\w\\])\\\\[\w.-]+\\/u;
// `git@github.com` is the address of a clone.
const EMAIL = /(?<![\w.+-])(?!git@github\.com\b)[\w.+-]+@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}/iu;

const isPrivatePart = (text: string): boolean =>
  release(publicEnvironmentChatText(hold(text, evidenceLink), null)) !== text || holdsSecret(text) || [HOME_PATH, NETWORK_PATH, EMAIL].some(rule => rule.test(text));

/** True for a text that cannot go on the public whiteboard: a credential, a local or network path, an email address or a link that can hold one. */
export const isPrivateBoardText = (text: string): boolean => [text, ...text.split('\n')].some(isPrivatePart);
