/**
 * Replace secret spans in the original text with SHA-256 digests.
 * This module is pure. The caller supplies `knownSecretValues` from the
 * environment. This module never reads `process.env`.
 */
import { sha256Prefixed } from "./sha256";
import type { JsonValue } from "./types";
import { mapStringLeaves } from "./json-walk";

/** Env var NAMES whose present VALUES must never appear raw in a payload. */
export const SECRET_DENYLIST_ENV_KEYS: readonly string[] = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "SSH_AUTH_SOCK",
];

const HIGH_ENTROPY_TOKEN_SOURCE = "[A-Za-z0-9+/_-]{32,}";

/** Preserve whole hash values and Git SHAs to avoid double-hashing.
 * Hashes embedded in free text still undergo entropy matching. */
const DECLARED_HASH_PATTERN = /^(sha256:)?[0-9a-f]{40,64}$/;

export function isDeclaredHashValue(value: string): boolean {
  return DECLARED_HASH_PATTERN.test(value);
}

/**
 * Keep the `isPathFieldKey` convention local so core stays independent of effects.
 * This rule only exempts path fields from entropy matching. The event writer
 * uses `src/effects/path-safety.ts` to validate those fields and fail closed.
 */
export function isPathConventionKey(key: string | undefined): boolean {
  if (key === undefined) return false;
  return key === "path" || key.endsWith("_path") || key.endsWith("Path");
}

/** This entropy-only heuristic preserves whole repo-relative paths under
 * keys such as `run_file`, where hashing a long path would break the reference. */
export function looksLikeSafeRepoRelativePath(value: string): boolean {
  if (value.length === 0) return false;
  if (value.startsWith("/")) return false;
  if (!value.includes("/")) return false;
  if (value.split("/").includes("..")) return false;
  return /\.[^./]+$/.test(value);
}

const REPO_HARNESS_PROTOCOL_IDENTIFIERS = new Set([
  "repo-harness-change-assessment-evidence.v1",
  "repo-harness-review-selection-packet",
]);

/** Preserve the exact allowlisted `repo-harness-*` discriminants to keep
 * nested evidence fingerprints valid after ledger materialization. */
export function isRepoHarnessProtocolIdentifier(key: string | undefined, value: string): boolean {
  if (key !== "schema" && key !== "kind") return false;
  return REPO_HARNESS_PROTOCOL_IDENTIFIERS.has(value);
}

/** Preserve contract oracle IDs at `required_oracles/<index>/id` to keep Change
 * Assessment, selection packet, and evidence fingerprints valid. The exemption
 * requires a numeric index segment. */
export function isChangeAssessmentOracleIdPath(path: readonly string[]): boolean {
  if (path.length < 3) return false;
  const idKey = path[path.length - 1];
  const arrayIndex = path[path.length - 2];
  const collection = path[path.length - 3];
  return idKey === "id"
    && collection === "required_oracles"
    && typeof arrayIndex === "string"
    && /^(?:0|[1-9][0-9]*)$/.test(arrayIndex);
}

/** Preserve contract check IDs so consumers can look up verification results. */
function isVerificationCheckIdPath(path: readonly string[]): boolean {
  if (path.length === 1 && path[0] === "check_id") return true;
  if (path.length === 2 && path[0] === "result" && path[1] === "id") return true;
  const index = path.at(-1);
  if (path.at(-2) === "unmet_check_ids" && index !== undefined && /^(?:0|[1-9][0-9]*)$/.test(index)) return true;
  const resultIndex = path.at(-2);
  return path.at(-3) === "results" && path.at(-1) === "id"
    && resultIndex !== undefined && /^(?:0|[1-9][0-9]*)$/.test(resultIndex);
}

/** Typed path collections also contain extensionless files such as Dockerfile.
 * A long token inside a segment must still take the existing entropy pass. */
function isDeclaredPathArrayEntry(path: readonly string[], value: string): boolean {
  const index = path.at(-1), collection = path.at(-2);
  return typeof index === 'string' && /^(?:0|[1-9][0-9]*)$/.test(index)
    && typeof collection === 'string'
    && ['paths', 'subject_paths', 'selected_paths', 'allowed_paths', 'files_changed', 'reviewed_paths'].includes(collection)
    && !value.startsWith('/') && value.includes('/') && !/[\\\s]/.test(value)
    && value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'
      && !new RegExp(HIGH_ENTROPY_TOKEN_SOURCE).test(segment));
}

export function isEntropyExemptLeaf(
  key: string | undefined,
  value: string,
  path: readonly string[] = [],
): boolean {
  return isDeclaredHashValue(value)
    || isPathConventionKey(key)
    || isDeclaredPathArrayEntry(path, value)
    || looksLikeSafeRepoRelativePath(value)
    || isRepoHarnessProtocolIdentifier(key, value)
    || isChangeAssessmentOracleIdPath(path)
    || isVerificationCheckIdPath(path);
}

interface Span {
  readonly start: number;
  readonly end: number;
}

function hashSecret(secret: string): string {
  return sha256Prefixed(secret);
}

function findKnownSecretSpans(text: string, knownSecretValues: readonly string[]): Span[] {
  const spans: Span[] = [];
  for (const secret of knownSecretValues) {
    if (secret.length === 0) continue;
    let fromIndex = 0;
    while (fromIndex <= text.length) {
      const index = text.indexOf(secret, fromIndex);
      if (index === -1) break;
      spans.push({ start: index, end: index + secret.length });
      fromIndex = index + secret.length;
    }
  }
  return spans;
}

function findHighEntropySpans(text: string): Span[] {
  const spans: Span[] = [];
  const pattern = new RegExp(HIGH_ENTROPY_TOKEN_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/** Sort and union overlapping/adjacent spans so no original byte is hashed twice. */
function mergeSpans(spans: readonly Span[]): Span[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const merged: Span[] = [sorted[0]!];
  for (const span of sorted.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (span.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      merged.push(span);
    }
  }
  return merged;
}

/**
 * I1 requires `findKnownSecretSpans` to run unconditionally on every string
 * field. Structural exemptions skip only the entropy pattern.
 * Match both sources against the original text so replacement digests are
 * never scanned and hashed again.
 */
export function redactSecretValue(
  text: string,
  knownSecretValues: readonly string[],
  opts: { readonly entropyExempt?: boolean } = {},
): string {
  const spans = mergeSpans([
    ...findKnownSecretSpans(text, knownSecretValues),
    ...(opts.entropyExempt ? [] : findHighEntropySpans(text)),
  ]);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += hashSecret(text.slice(span.start, span.end));
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

/** Classify each string leaf before redaction, while its structure and text are intact. */
export function redactPayloadStrings(value: JsonValue, knownSecretValues: readonly string[]): JsonValue {
  return mapStringLeaves(value, (path, leaf) => {
    const key = path[path.length - 1];
    const exempt = isEntropyExemptLeaf(key, leaf, path);
    return redactSecretValue(leaf, knownSecretValues, { entropyExempt: exempt });
  });
}
