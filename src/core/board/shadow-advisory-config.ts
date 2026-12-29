import {
  ADVISORY_FIELD_LIMITS,
  ADVISORY_MAX_PER_SUBJECT_DIGEST,
  isAdvisoryKind,
  isAdvisoryObserverModel,
  isAdvisoryPath,
  sanitizeAdvisoryField,
  type AdvisoryKind,
} from './advisory';
import { isRecord } from '../evidence/is-record';
import { seatStatusMessage } from './seats-dispatch/seat-text-redaction';

export const SHADOW_ADVISORY_STATE_RELATIVE_PATH = 'repo-harness/shadow-advisory.json' as const;
export const SHADOW_ADVISORY_LOCK_RELATIVE_PATH = 'repo-harness/shadow-advisory.lock' as const;
export const DEFAULT_SHADOW_ADVISORY_MODEL = 'gpt-6.3-astra' as const;
export const DEFAULT_SHADOW_ADVISORY_INCLUDE_PREFIXES: readonly string[] = Object.freeze(['src/']);
export const DEFAULT_SHADOW_ADVISORY_EXCLUDE_PREFIXES: readonly string[] = Object.freeze([
  'tests/',
  '__tests__/',
  'docs/',
]);

const CONFIG_KEYS = new Set([
  'protocol',
  'enabled',
  'observer_model',
  'include_prefixes',
  'exclude_prefixes',
  'updated_at',
]);
const ISO_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f-\x9f]/u;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const RELATIVE_IMPORT_PATTERN = /(?:from\s+|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/gu;
const MAX_CANDIDATE_DEPENDENCIES = 16;

export type ShadowAdvisoryErrorCode =
  | 'shadow_advisory_invalid_state'
  | 'shadow_advisory_invalid_option'
  | 'shadow_advisory_store_failed'
  | 'shadow_advisory_caller_forbidden'
  | 'shadow_advisory_observer_failed';

export class ShadowAdvisoryError extends Error {
  constructor(readonly code: ShadowAdvisoryErrorCode, message: string) {
    super(message);
    this.name = 'ShadowAdvisoryError';
  }
}

export function formatShadowAdvisoryErrorDetail(message: string | null | undefined): string | null {
  if (typeof message !== 'string') return null;
  return seatStatusMessage(message);
}

export interface ShadowAdvisoryConfigV1 {
  readonly protocol: 1;
  readonly enabled: boolean;
  readonly observer_model: string;
  readonly include_prefixes: readonly string[];
  readonly exclude_prefixes: readonly string[];
  readonly updated_at: string | null;
}

export interface ParsedShadowAdvisoryItem {
  readonly path: string;
  readonly kind: AdvisoryKind;
  readonly invariant: string;
  readonly trigger: string;
  readonly expected: string;
  readonly observed: string;
}

export function defaultShadowAdvisoryConfig(): ShadowAdvisoryConfigV1 {
  return {
    protocol: 1,
    enabled: false,
    observer_model: DEFAULT_SHADOW_ADVISORY_MODEL,
    include_prefixes: [...DEFAULT_SHADOW_ADVISORY_INCLUDE_PREFIXES],
    exclude_prefixes: [...DEFAULT_SHADOW_ADVISORY_EXCLUDE_PREFIXES],
    updated_at: null,
  };
}

export function normalizeShadowAdvisoryPrefix(value: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'prefix must be a non-empty relative directory');
  }
  if (value.startsWith('/') || value.includes('\\') || CONTROL_CHAR_PATTERN.test(value)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', `invalid prefix: ${value}`);
  }
  const trimmed = value.endsWith('/') ? value.slice(0, -1) : value;
  if (trimmed.length === 0) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', `invalid prefix: ${value}`);
  }
  const segments = trimmed.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', `invalid prefix: ${value}`);
  }
  return `${trimmed}/`;
}

function decodePrefixList(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', `${field} must be an array of prefixes`);
  }
  const seen = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new ShadowAdvisoryError('shadow_advisory_invalid_state', `${field} entries must be strings`);
    }
    let normalized: string;
    try {
      normalized = normalizeShadowAdvisoryPrefix(entry);
    } catch {
      throw new ShadowAdvisoryError('shadow_advisory_invalid_state', `${field} contains an invalid prefix`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      prefixes.push(normalized);
    }
  }
  return prefixes;
}

export function decodeShadowAdvisoryConfig(raw: unknown): ShadowAdvisoryConfigV1 {
  if (!isRecord(raw)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', 'shadow advisory config must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new ShadowAdvisoryError('shadow_advisory_invalid_state', `unexpected config key: ${key}`);
    }
  }
  if (raw.protocol !== 1) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', 'protocol must be 1');
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', 'enabled must be a boolean');
  }
  if (!isAdvisoryObserverModel(raw.observer_model)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', 'observer_model is invalid');
  }
  const includePrefixes = decodePrefixList(raw.include_prefixes, 'include_prefixes');
  const excludePrefixes = decodePrefixList(raw.exclude_prefixes, 'exclude_prefixes');
  const updatedAt = raw.updated_at;
  if (updatedAt !== null && (typeof updatedAt !== 'string' || !ISO_UTC_INSTANT.test(updatedAt))) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', 'updated_at must be null or an ISO UTC timestamp');
  }
  return {
    protocol: 1,
    enabled: raw.enabled,
    observer_model: raw.observer_model,
    include_prefixes: includePrefixes,
    exclude_prefixes: excludePrefixes,
    updated_at: updatedAt,
  };
}

export function shouldObserveShadowAdvisoryPath(
  path: string,
  config: Pick<ShadowAdvisoryConfigV1, 'include_prefixes' | 'exclude_prefixes'>,
): boolean {
  if (!isAdvisoryPath(path) || path.endsWith('.md') || TEST_FILE_PATTERN.test(path)) return false;
  if (config.include_prefixes.length > 0 && !config.include_prefixes.some(prefix => path.startsWith(prefix))) {
    return false;
  }
  if (config.exclude_prefixes.some(prefix => path.startsWith(prefix))) return false;
  return true;
}

function resolveRelativePath(subjectPath: string, specifier: string): string | null {
  const slash = subjectPath.lastIndexOf('/');
  const baseSegments = slash >= 0 ? subjectPath.slice(0, slash).split('/') : [];
  const combined = [...baseSegments, ...specifier.split('/')];
  const resolved: string[] = [];
  for (const segment of combined) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

export function extractRelativeModuleCandidatePaths(subjectPath: string, sourceText: string): string[] {
  const candidates = new Set<string>();
  const add = (candidate: string) => {
    if (candidates.size >= MAX_CANDIDATE_DEPENDENCIES) return;
    if (candidate !== subjectPath && isAdvisoryPath(candidate)) candidates.add(candidate);
  };
  for (const match of sourceText.matchAll(RELATIVE_IMPORT_PATTERN)) {
    const specifier = match[1];
    if (!specifier) continue;
    const base = resolveRelativePath(subjectPath, specifier);
    if (base === null) continue;
    if (/\.(?:js|mjs|cjs)$/u.test(base)) {
      const stem = base.replace(/\.(?:js|mjs|cjs)$/u, '');
      add(`${stem}.ts`);
      add(`${stem}.tsx`);
      add(base);
    } else if (/\.(?:ts|tsx|mts|cts)$/u.test(base)) {
      add(base);
    } else {
      add(`${base}.ts`);
      add(`${base}.tsx`);
      add(`${base}/index.ts`);
      add(base);
    }
    if (candidates.size >= MAX_CANDIDATE_DEPENDENCIES) break;
  }
  return [...candidates];
}

export function buildShadowAdvisoryObserverPrompt(input: {
  readonly specText?: string | null;
  readonly targets: readonly { readonly path: string; readonly content: string }[];
  readonly dependencies: readonly { readonly path: string; readonly content: string }[];
  readonly maxItemsPerFile?: number;
}): string {
  const maxItems = input.maxItemsPerFile ?? ADVISORY_MAX_PER_SUBJECT_DIGEST;
  const parts: string[] = [
    'You are a silent shadow code observer reviewing changed source files for real behavioral bugs or cross-rule invariant violations.',
    `Audit each entire target file before selecting findings, then emit at most ${maxItems} high-confidence defects per target file ranked strictly by severity:`,
    '1. P1 security, authorization, scope or parser smuggling bypasses, fail-open handling of invalid input or configuration, secret leaks, or state and fence corruption.',
    '2. Core specification or dependency-contract violations reproducible via concrete inputs while preserving pure data contracts (do not require hidden module-global state).',
    '3. Rare delimiter, Unicode/BOM, or edge-case roundtrip bugs ONLY when no P1 or core-contract defect exists in that target file.',
    'Skip style nits and speculative risks. Prefer "counterexample" with a minimal concrete trigger input.',
    'Return ONLY a JSON array (no prose) where each element has:',
    '{ "path": "<target-path>", "kind": "counterexample" | "warning", "invariant": "<=160 chars", "trigger": "<=200 chars", "expected": "<=200 chars", "observed": "<=200 chars" }',
    'If no real defects exist, return [].',
  ];
  if (input.specText && input.specText.trim().length > 0) {
    parts.push('', '=== SPECIFICATION ===', input.specText.trim());
  }
  for (const dependency of input.dependencies) {
    parts.push('', `=== DEPENDENCY: ${dependency.path} ===`, dependency.content);
  }
  for (const target of input.targets) {
    parts.push('', `=== TARGET: ${target.path} ===`, target.content);
  }
  return parts.join('\n');
}

export function parseShadowAdvisoryObserverOutput(
  stdout: string,
  allowedPaths: ReadonlySet<string>,
  maxPerFile = ADVISORY_MAX_PER_SUBJECT_DIGEST,
): ParsedShadowAdvisoryItem[] {
  const fenced = stdout.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = (fenced ? fenced[1]! : stdout).trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end < start) {
    throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer output did not contain a JSON array');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer output JSON could not be parsed');
  }
  if (!Array.isArray(parsed)) {
    throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer output must be a JSON array');
  }

  const singlePath = allowedPaths.size === 1 ? [...allowedPaths][0]! : null;
  const counts = new Map<string, number>();
  const accepted: ParsedShadowAdvisoryItem[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) {
      throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer finding must be an object');
    }
    const rawPath = entry.path === undefined ? singlePath : entry.path;
    if (typeof rawPath !== 'string' || !allowedPaths.has(rawPath)) {
      throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer finding referenced an unknown target path');
    }
    if (!isAdvisoryKind(entry.kind)) {
      throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer finding kind must be warning or counterexample');
    }
    if (
      typeof entry.invariant !== 'string' ||
      typeof entry.trigger !== 'string' ||
      typeof entry.expected !== 'string' ||
      typeof entry.observed !== 'string'
    ) {
      throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'observer finding text fields must be strings');
    }
    const invariant = sanitizeAdvisoryField(entry.invariant, ADVISORY_FIELD_LIMITS.invariant);
    const trigger = sanitizeAdvisoryField(entry.trigger, ADVISORY_FIELD_LIMITS.trigger);
    const expected = sanitizeAdvisoryField(entry.expected, ADVISORY_FIELD_LIMITS.expected);
    const observed = sanitizeAdvisoryField(entry.observed, ADVISORY_FIELD_LIMITS.observed);
    if (!invariant || !trigger || !expected || !observed) continue;

    const used = counts.get(rawPath) ?? 0;
    if (used >= maxPerFile) continue;
    counts.set(rawPath, used + 1);
    accepted.push({ path: rawPath, kind: entry.kind, invariant, trigger, expected, observed });
  }
  return accepted;
}
