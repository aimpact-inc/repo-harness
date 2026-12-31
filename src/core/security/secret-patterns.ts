import {
  ABSENT_ASSIGNMENT_VALUE,
  isSecretFieldName,
  KEY_BEGIN,
  KEY_END,
  SECRET_ASSIGNMENT_HEADER,
  SECRET_TOKEN_PATTERNS,
} from './secret-tokens';
import { applyRedactionSpans, type RedactionSpan } from './secret-text-utils';
import { collectCurlAuthSpans, visitCurlBasicAuth } from './secret-shell-curl';
import {
  collectSecretAssignmentSpans,
  visitSecretAssignments,
  type RedactSecretAssignmentsOptions,
} from './secret-assignments';

export {
  ABSENT_ASSIGNMENT_VALUE,
  isSecretFieldName,
  KEY_BEGIN,
  KEY_END,
  SECRET_TOKEN_PATTERNS,
  type RedactSecretAssignmentsOptions,
};

/**
 * Redact complete credential assignment values (`KEY=value`, `KEY: "my secret pass"`,
 * `PASSWORD=none#S3cret!`, `PASSWORD=foo\ #bar`, `PASSWORD='my #secret pass'`, and optionally
 * lowercase/quoted YAML/JSON/Authorization/markdown keys and multiline prose values) while
 * preserving empty/absent placeholder values (`""`, `''`, `` `` ``, `null`, `none`, `<unset>`,
 * `redacted`, `[REDACTED]`, `sha256:<64hex>`).
 */
export function redactSecretAssignments(text: string, options: RedactSecretAssignmentsOptions = {}): string {
  return applyRedactionSpans(text, collectSecretAssignmentSpans(text, options));
}

/** Assignment detection is case-sensitive. Empty and explicit absent values are safe. */
export function containsSecret(text: string): boolean {
  if (SECRET_TOKEN_PATTERNS.some(({ pattern }) => text.search(pattern) >= 0)) return true;
  let found = false;
  visitCurlBasicAuth(text, () => {
    found = true;
    return false;
  });
  if (found) return true;
  visitSecretAssignments(text, new RegExp(SECRET_ASSIGNMENT_HEADER.source, 'g'), false, () => {
    found = true;
    return false;
  });
  return found;
}

/** The token rules in their order. Each one reads the text that the rule before it returns. */
export const SECRET_STEPS: readonly ((text: string) => readonly RedactionSpan[])[] = [
  ...SECRET_TOKEN_PATTERNS.map(({ pattern, replacement }) => (text: string) =>
    Array.from(text.matchAll(new RegExp(pattern.source, pattern.flags)), match => ({ start: match.index, end: match.index + match[0].length, replacement }))),
  collectCurlAuthSpans,
];

/** Replace each token rule match with the rule's replacement. */
export function replaceSecrets(text: string): string {
  return SECRET_STEPS.reduce((out, spans) => applyRedactionSpans(out, spans(out)), text);
}

// Some replacements still match their own rule (`Authorization: Bearer [REDACTED]`),
// so the check runs on the text with the replacement strings taken out.
export function hasUnredactedSecret(text: string): boolean {
  let rest = text;
  for (const { replacement } of SECRET_TOKEN_PATTERNS) rest = rest.split(replacement).join('');
  return containsSecret(rest);
}

/**
 * Tokens that the shared rules do not know. They run after the shared rules, so they never cut a text that one of those
 * hides whole. A letter after a backslash is an escape of JSON text and no part of a word.
 */
export const ADDITIONAL_PUBLIC_TOKEN_PATTERN = /(?<!(?<!\\)[A-Za-z0-9])(?:gh[ousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36,}|AIza[A-Za-z0-9_-]{35,}|ya29\.[A-Za-z0-9_-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|ASIA(?=[A-Z]*[0-9])[0-9A-Z]{16}(?![A-Za-z0-9]))/gu;

export const holdsSecret = (text: string): boolean => hasUnredactedSecret(text) || text.search(ADDITIONAL_PUBLIC_TOKEN_PATTERN) >= 0;
