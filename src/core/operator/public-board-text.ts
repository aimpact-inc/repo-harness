/**
 * What the PM chat may show and what may go on the whiteboard. The whiteboard
 * and its reports are as public as the repository. The path rule of the
 * environment chat reads the `//` of a link as a local path, and the PM needs
 * links to its evidence, so a link without a credential is held back from it.
 */
import { hasUnredactedSecret } from '../security/secret-patterns';
import { ENVIRONMENT_CHAT_WITHHELD, isPublicEnvironmentChatText, publicEnvironmentChatText } from './environment-chat';

const LINK = /\bhttps:\/\/[A-Za-z0-9][^\s<>"'`]*/gu;
// U+02D0 is a letter, so the slashes after it start no path.
const HELD = 'https\u02d0//';
const hold = (text: string) => text.replace(LINK, link => (hasUnredactedSecret(link) ? link : HELD + link.slice('https://'.length)));

export function publicPmText(text: string, home: string | null): string {
  const shown = publicEnvironmentChatText(hold(text), home).replaceAll(HELD, 'https://');
  return hasUnredactedSecret(shown) ? ENVIRONMENT_CHAT_WITHHELD : shown;
}

export const isPublicPmText = (value: unknown): value is string =>
  typeof value === 'string' && isPublicEnvironmentChatText(hold(value)) && !hasUnredactedSecret(value);

const NETWORK_PATH = /(?<![\w\\])\\\\[\w.-]+\\/u;
const EMAIL = /(?<![\w.+/:-])[\w.+-]+@(?!github\.com\b)(?:[\w-]+\.)+[a-z]{2,}\b/iu;

/** True for a text that cannot go on the public whiteboard: a credential, a local or network path, or an email address. */
export const isPrivateBoardText = (text: string): boolean =>
  hasUnredactedSecret(text) || NETWORK_PATH.test(text) || EMAIL.test(text) || text.split('\n').some(line => !isPublicPmText(line));
