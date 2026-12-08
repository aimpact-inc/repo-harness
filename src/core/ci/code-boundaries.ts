/**
 * Declarative `CodeBoundaries` rule: pure core configuration decoder, evaluator,
 * and report formatter for `.ai/harness/policy.json#rules.CodeBoundaries`.
 * Zero Node/Bun I/O imports (`src/core` purity invariant).
 */
import {
  POLICY_ABSENT,
  WORKFLOW_POLICY_KEYS,
  isPolicyObject,
  policyValue,
  type DecodedWorkflowPolicy,
} from '../workflow/policy-schema';
import { RULES, type CodeBoundariesForbidImportRule, type CodeBoundariesParameters } from './rules';

export const CODE_BOUNDARIES_RESULT_SCHEMA = 'repo-harness.rule-result.code-boundaries/v1' as const;
export const DEFAULT_FORBIDDEN_IMPORT_FIX = 'move or import through the owning module';

export const PURE_ROOT_FORBIDDEN_NODE_MODULES: ReadonlySet<string> = new Set([
  'fs', 'path', 'child_process', 'os', 'process', 'net', 'http', 'https', 'dgram',
]);
export const PURE_ROOT_FORBIDDEN_BUN_MODULES: ReadonlySet<string> = new Set(['bun:sqlite']);
export const PURE_ROOT_PROCESS_EXECUTION_SINKS: ReadonlySet<string> = new Set([
  'Bun.spawn', 'Bun.spawnSync', 'Bun.$', 'Deno.Command',
  'spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync',
]);

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const TS_ESM_REWRITES: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.mts', '.cts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const CONFIG_KEYS: Readonly<Record<'enabled' | keyof CodeBoundariesParameters, true>> =
  WORKFLOW_POLICY_KEYS.rules.CodeBoundaries;
const FORBID_IMPORT_RULE_KEYS = { from: true, to: true, fix: true } as const;

export interface CodeBoundariesConfig extends CodeBoundariesParameters {
  readonly enabled: boolean;
}

export type CodeBoundariesConfigRead =
  | { readonly status: 'absent' }
  | { readonly status: 'present'; readonly config: CodeBoundariesConfig }
  | { readonly status: 'invalid'; readonly code: 'policy_invalid'; readonly message: string };

export type CodeBoundariesViolationCode =
  | 'PURE_ROOT_FORBIDDEN_IMPORT'
  | 'FORBIDDEN_IMPORT'
  | 'INTRA_LAYER_CYCLE'
  | 'RETIRED_PATH_PRESENT';

export interface CodeBoundariesViolation {
  readonly code: CodeBoundariesViolationCode;
  readonly file: string;
  readonly line: number | null;
  readonly reason: string;
  readonly fix: string;
}

export interface CodeBoundariesImportEdge {
  readonly file: string;
  readonly specifier: string;
  readonly resolved_path: string | null;
  readonly line: number | null;
}

export interface CodeBoundariesProcessCall {
  readonly file: string;
  readonly sink: string;
  readonly line: number | null;
}

export interface CodeBoundariesScanInput {
  readonly files: readonly string[];
  readonly imports: readonly CodeBoundariesImportEdge[];
  readonly process_calls: readonly CodeBoundariesProcessCall[];
  readonly existing_retired_paths: readonly string[];
}

export interface CodeBoundariesErrorDetail {
  readonly code: string;
  readonly message: string;
}

interface ResultBase {
  readonly schema: typeof CODE_BOUNDARIES_RESULT_SCHEMA;
  readonly rule: typeof RULES.CodeBoundaries.id;
  readonly violations: readonly CodeBoundariesViolation[];
}

export type CodeBoundariesResult =
  | (ResultBase & { readonly status: 'pass'; readonly checked_files: number; readonly error: null })
  | (ResultBase & { readonly status: 'skipped'; readonly reason: string; readonly checked_files: 0; readonly error: null })
  | (ResultBase & { readonly status: 'violation'; readonly checked_files: number; readonly error: null })
  | (ResultBase & { readonly status: 'error'; readonly checked_files: null; readonly error: CodeBoundariesErrorDetail });

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const invalidConfig = (message: string): CodeBoundariesConfigRead => ({
  status: 'invalid',
  code: 'policy_invalid',
  message,
});

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function normalizePosixPath(raw: unknown, field: string, allowProtocolSpecifier: boolean): Checked<string> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw) {
    return { ok: false, message: `${field} must be a non-empty POSIX path without leading or trailing whitespace` };
  }
  if (/[\0\r\n\\]/.test(raw)) {
    return { ok: false, message: `${field} contains an invalid path character: ${JSON.stringify(raw)}` };
  }
  if (raw.includes('*') || raw.includes('?')) {
    return { ok: false, message: `${field} must be a literal path prefix without glob wildcards: ${JSON.stringify(raw)}` };
  }
  if (raw.startsWith('/') || /^[A-Za-z]:(?:$|\/)/.test(raw)) {
    return { ok: false, message: `${field} must be a repository-relative POSIX path, not absolute: ${JSON.stringify(raw)}` };
  }
  const normalized = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (normalized.length === 0) {
    return { ok: false, message: `${field} must be a non-empty POSIX path: ${JSON.stringify(raw)}` };
  }
  const segments = normalized.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return { ok: false, message: `${field} must be a normalized POSIX path without "." or ".." segments: ${JSON.stringify(raw)}` };
    }
    if (segment.includes(':')) {
      if (!allowProtocolSpecifier || index !== 0) {
        return { ok: false, message: `${field} contains an invalid ":" character: ${JSON.stringify(raw)}` };
      }
      const colon = segment.indexOf(':');
      const scheme = segment.slice(0, colon);
      const rest = segment.slice(colon + 1);
      if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || rest.length === 0 || rest === '.' || rest === '..' || rest.includes(':')) {
        return { ok: false, message: `${field} has an invalid module specifier: ${JSON.stringify(raw)}` };
      }
    }
  }
  return { ok: true, value: normalized };
}

function readPathArray(raw: unknown, field: string): Checked<readonly string[]> {
  if (!Array.isArray(raw)) return { ok: false, message: `${field} must be an array of POSIX paths` };
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const checked = normalizePosixPath(raw[index], `${field}[${index}]`, false);
    if (!checked.ok) return checked;
    if (seen.has(checked.value)) return { ok: false, message: `${field} contains a duplicate path ${JSON.stringify(checked.value)}` };
    seen.add(checked.value);
    normalized.push(checked.value);
  }
  return { ok: true, value: normalized };
}

function readForbidImports(raw: unknown, field: string): Checked<readonly CodeBoundariesForbidImportRule[]> {
  if (!Array.isArray(raw)) return { ok: false, message: `${field} must be an array of { from, to, fix? } rules` };
  const rules: CodeBoundariesForbidImportRule[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const itemField = `${field}[${index}]`;
    if (!isPolicyObject(entry)) return { ok: false, message: `${itemField} must be an object` };
    const unknown = Object.keys(entry).filter((key) => !Object.hasOwn(FORBID_IMPORT_RULE_KEYS, key)).sort();
    if (unknown.length > 0) return { ok: false, message: `${itemField} has unknown fields: ${unknown.join(', ')}` };
    const from = normalizePosixPath(entry.from, `${itemField}.from`, false);
    if (!from.ok) return from;
    const to = normalizePosixPath(entry.to, `${itemField}.to`, true);
    if (!to.ok) return to;
    let fix: string | undefined;
    if (Object.hasOwn(entry, 'fix') && entry.fix !== undefined) {
      if (typeof entry.fix !== 'string' || entry.fix.trim().length === 0 || /[\r\n]/.test(entry.fix)) {
        return { ok: false, message: `${itemField}.fix must be a non-empty single-line string` };
      }
      fix = entry.fix.trim();
    }
    rules.push(fix === undefined ? { from: from.value, to: to.value } : { from: from.value, to: to.value, fix });
  }
  return { ok: true, value: rules };
}

/**
 * Strictly decode `rules.CodeBoundaries` from a decoded workflow policy document.
 * Unknown fields, non-boolean `enabled`, non-normalized or `..` paths, and malformed
 * `forbid_imports` entries fail closed with `status: 'invalid'`.
 */
export function readCodeBoundariesConfig(policyDocument: DecodedWorkflowPolicy): CodeBoundariesConfigRead {
  let value: unknown;
  try {
    value = policyValue(policyDocument, 'rules.CodeBoundaries');
  } catch (error) {
    return invalidConfig((error as Error).message);
  }
  if (value === POLICY_ABSENT) return { status: 'absent' };
  if (!isPolicyObject(value)) return invalidConfig('rules.CodeBoundaries must be an object');

  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(CONFIG_KEYS, key)).sort();
  if (unknown.length > 0) return invalidConfig(`rules.CodeBoundaries has unknown fields: ${unknown.join(', ')}`);
  if (typeof value.enabled !== 'boolean') return invalidConfig('rules.CodeBoundaries.enabled must be true or false');

  const pathFields = ['pure_roots', 'retired_paths', 'no_intra_layer_cycles'] as const;
  const parsedPaths: Record<(typeof pathFields)[number], readonly string[]> = {
    pure_roots: [],
    retired_paths: [],
    no_intra_layer_cycles: [],
  };
  for (const key of pathFields) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    const checked = readPathArray(value[key], `rules.CodeBoundaries.${key}`);
    if (!checked.ok) return invalidConfig(checked.message);
    parsedPaths[key] = checked.value;
  }

  let forbidImports: readonly CodeBoundariesForbidImportRule[] = [];
  if (Object.hasOwn(value, 'forbid_imports') && value.forbid_imports !== undefined) {
    const checked = readForbidImports(value.forbid_imports, 'rules.CodeBoundaries.forbid_imports');
    if (!checked.ok) return invalidConfig(checked.message);
    forbidImports = checked.value;
  }

  return {
    status: 'present',
    config: { enabled: value.enabled, forbid_imports: forbidImports, ...parsedPaths },
  };
}

export function pathMatchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function stripSourceExtension(path: string): string {
  for (const ext of SOURCE_EXTENSIONS) {
    if (path.endsWith(ext)) return path.slice(0, -ext.length);
  }
  return path;
}

function normalizeFixText(fix: string): string {
  const trimmed = fix.trim().replace(/^fix\s*:\s*/iu, '');
  return trimmed.length > 0 ? trimmed : DEFAULT_FORBIDDEN_IMPORT_FIX;
}

/** True when `specifier` names a Node or Bun runtime I/O module forbidden under `pure_roots`. */
export function isPureRootForbiddenSpecifier(specifier: string): boolean {
  for (const bunModule of PURE_ROOT_FORBIDDEN_BUN_MODULES) {
    if (pathMatchesPrefix(specifier, bunModule)) return true;
  }
  const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  for (const nodeModule of PURE_ROOT_FORBIDDEN_NODE_MODULES) {
    if (pathMatchesPrefix(normalized, nodeModule)) return true;
  }
  return false;
}

/**
 * Pure POSIX relative import resolution against the scanned repository file set.
 * Returns null for non-relative specifiers or relative paths that escape the repository root.
 */
export function resolveRelativeImportPath(
  fromFile: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  if (specifier !== '.' && specifier !== '..' && !specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }
  const segments = fromFile.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  const joined = segments.join('/');
  if (joined.length > 0 && knownFiles.has(joined)) return joined;

  for (const [jsExt, tsCandidates] of Object.entries(TS_ESM_REWRITES)) {
    if (!joined.endsWith(jsExt)) continue;
    const stem = joined.slice(0, -jsExt.length);
    for (const candidateExt of tsCandidates) {
      if (knownFiles.has(`${stem}${candidateExt}`)) return `${stem}${candidateExt}`;
    }
  }
  if (joined.length > 0) {
    for (const ext of SOURCE_EXTENSIONS) {
      if (knownFiles.has(`${joined}${ext}`)) return `${joined}${ext}`;
    }
  }
  const indexPrefix = joined.length === 0 ? '' : `${joined}/`;
  for (const ext of SOURCE_EXTENSIONS) {
    if (knownFiles.has(`${indexPrefix}index${ext}`)) return `${indexPrefix}index${ext}`;
  }
  return joined.length > 0 ? joined : null;
}

function matchingPureRoot(file: string, pureRoots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of pureRoots) {
    if (pathMatchesPrefix(file, root) && (best === null || root.length > best.length)) best = root;
  }
  return best;
}

function importMatchesForbiddenTarget(edge: CodeBoundariesImportEdge, target: string): boolean {
  if (edge.resolved_path !== null) {
    if (pathMatchesPrefix(edge.resolved_path, target) || stripSourceExtension(edge.resolved_path) === target) return true;
  }
  return !edge.specifier.startsWith('.') && pathMatchesPrefix(edge.specifier, target);
}

function formatEdgeLocation(edge: CodeBoundariesImportEdge): string {
  return `${edge.line !== null ? `${edge.file}:${edge.line}` : edge.file} imports ${edge.specifier}`;
}

function childDirectoryUnderRoot(path: string, root: string, knownChildDirs: ReadonlySet<string>): string | null {
  if (!path.startsWith(`${root}/`)) return null;
  const rest = path.slice(root.length + 1);
  if (rest.length === 0) return null;
  const slash = rest.indexOf('/');
  const candidate = `${root}/${slash >= 0 ? rest.slice(0, slash) : rest}`;
  return slash > 0 || knownChildDirs.has(candidate) ? candidate : null;
}

const compareEdges = (a: CodeBoundariesImportEdge, b: CodeBoundariesImportEdge): number =>
  compareStrings(a.file, b.file) || ((a.line ?? 0) - (b.line ?? 0))
  || compareStrings(a.specifier, b.specifier) || compareStrings(a.resolved_path ?? '', b.resolved_path ?? '');

const compareProcessCalls = (a: CodeBoundariesProcessCall, b: CodeBoundariesProcessCall): number =>
  compareStrings(a.file, b.file) || ((a.line ?? 0) - (b.line ?? 0)) || compareStrings(a.sink, b.sink);

const compareViolations = (a: CodeBoundariesViolation, b: CodeBoundariesViolation): number =>
  compareStrings(a.file, b.file) || ((a.line ?? 0) - (b.line ?? 0))
  || compareStrings(a.code, b.code) || compareStrings(a.reason, b.reason) || compareStrings(a.fix, b.fix);

export function codeBoundariesSkipped(reason: string): CodeBoundariesResult {
  return {
    schema: CODE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.CodeBoundaries.id,
    status: 'skipped',
    reason,
    checked_files: 0,
    violations: [],
    error: null,
  };
}

export function codeBoundariesError(message: string, code = 'code_boundaries_error'): CodeBoundariesResult {
  return {
    schema: CODE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.CodeBoundaries.id,
    status: 'error',
    checked_files: null,
    violations: [],
    error: { code, message },
  };
}

/** Pure deterministic evaluation of declarative `CodeBoundaries` rules against scanned inputs. */
export function evaluateCodeBoundaries(
  config: CodeBoundariesConfig,
  scanInput: CodeBoundariesScanInput,
): CodeBoundariesResult {
  if (!config.enabled) {
    return codeBoundariesSkipped('rules.CodeBoundaries.enabled is false in .ai/harness/policy.json');
  }

  const sortedImports = [...scanInput.imports].sort(compareEdges);
  const sortedProcessCalls = [...scanInput.process_calls].sort(compareProcessCalls);
  const violations: CodeBoundariesViolation[] = [];

  if (config.pure_roots.length > 0) {
    for (const edge of sortedImports) {
      const root = matchingPureRoot(edge.file, config.pure_roots);
      if (root === null || !isPureRootForbiddenSpecifier(edge.specifier)) continue;
      violations.push({
        code: 'PURE_ROOT_FORBIDDEN_IMPORT',
        file: edge.file,
        line: edge.line,
        reason: `pure root "${root}" cannot import runtime I/O module "${edge.specifier}"`,
        fix: `move runtime I/O out of ${root} into an effect adapter and pass data as arguments`,
      });
    }
    for (const call of sortedProcessCalls) {
      const root = matchingPureRoot(call.file, config.pure_roots);
      if (root === null || !PURE_ROOT_PROCESS_EXECUTION_SINKS.has(call.sink)) continue;
      violations.push({
        code: 'PURE_ROOT_FORBIDDEN_IMPORT',
        file: call.file,
        line: call.line,
        reason: `pure root "${root}" cannot call process-execution sink "${call.sink}"`,
        fix: `move process execution out of ${root} into an effect adapter and pass results as arguments`,
      });
    }
  }

  if (config.forbid_imports.length > 0) {
    for (const edge of sortedImports) {
      for (const rule of config.forbid_imports) {
        if (!pathMatchesPrefix(edge.file, rule.from) || !importMatchesForbiddenTarget(edge, rule.to)) continue;
        const resolvedDetail = edge.resolved_path !== null && edge.resolved_path !== edge.specifier
          ? ` (resolves to "${edge.resolved_path}")`
          : '';
        violations.push({
          code: 'FORBIDDEN_IMPORT',
          file: edge.file,
          line: edge.line,
          reason: `file under "${rule.from}" cannot import "${edge.specifier}"${resolvedDetail} matching forbidden target "${rule.to}"`,
          fix: rule.fix !== undefined ? normalizeFixText(rule.fix) : DEFAULT_FORBIDDEN_IMPORT_FIX,
        });
      }
    }
  }

  for (const root of config.no_intra_layer_cycles) {
    const knownChildDirs = new Set<string>();
    for (const file of scanInput.files) {
      if (!file.startsWith(`${root}/`)) continue;
      const segments = file.slice(root.length + 1).split('/');
      if (segments.length > 1) knownChildDirs.add(`${root}/${segments[0]!}`);
    }
    const dirEdges = new Map<string, CodeBoundariesImportEdge>();
    for (const edge of sortedImports) {
      if (edge.resolved_path === null) continue;
      const fromDir = childDirectoryUnderRoot(edge.file, root, knownChildDirs);
      const toDir = childDirectoryUnderRoot(edge.resolved_path, root, knownChildDirs);
      if (fromDir === null || toDir === null || fromDir === toDir) continue;
      const key = `${fromDir}\0${toDir}`;
      if (!dirEdges.has(key)) dirEdges.set(key, edge);
    }
    for (const key of [...dirEdges.keys()].sort(compareStrings)) {
      const split = key.indexOf('\0');
      const fromDir = key.slice(0, split);
      const toDir = key.slice(split + 1);
      if (compareStrings(fromDir, toDir) >= 0) continue;
      const backward = dirEdges.get(`${toDir}\0${fromDir}`);
      if (!backward) continue;
      const forward = dirEdges.get(key)!;
      violations.push({
        code: 'INTRA_LAYER_CYCLE',
        file: forward.file,
        line: forward.line,
        reason: `intra-layer directory cycle ${fromDir} <-> ${toDir}: ${formatEdgeLocation(forward)}; ${formatEdgeLocation(backward)}`,
        fix: `break the cycle between ${fromDir} and ${toDir} by moving shared types or helpers into one owning directory`,
      });
    }
  }

  if (config.retired_paths.length > 0) {
    const existingSet = new Set(scanInput.existing_retired_paths);
    for (const retiredPath of config.retired_paths) {
      if (!existingSet.has(retiredPath) && !scanInput.files.some((file) => pathMatchesPrefix(file, retiredPath))) continue;
      violations.push({
        code: 'RETIRED_PATH_PRESENT',
        file: retiredPath,
        line: null,
        reason: `retired path "${retiredPath}" still exists in the repository tree`,
        fix: `delete "${retiredPath}" and move any remaining consumers to its replacement`,
      });
    }
  }

  const deduped: CodeBoundariesViolation[] = [];
  let prevKey = '';
  for (const item of [...violations].sort(compareViolations)) {
    const key = `${item.code}\0${item.file}\0${item.line ?? ''}\0${item.reason}\0${item.fix}`;
    if (key === prevKey) continue;
    prevKey = key;
    deduped.push(item);
  }

  return {
    schema: CODE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.CodeBoundaries.id,
    status: deduped.length > 0 ? 'violation' : 'pass',
    checked_files: new Set(scanInput.files).size,
    violations: deduped,
    error: null,
  };
}

export function describeCodeBoundaries(result: CodeBoundariesResult): string[] {
  if (result.status === 'error') return [`[CodeBoundaries] error (${result.error.code}): ${result.error.message}`];
  if (result.status === 'skipped') return [`[CodeBoundaries] skipped: ${result.reason}.`];
  if (result.status === 'pass') return [`[CodeBoundaries] pass: ${result.checked_files} file(s) checked, 0 violations.`];
  const lines = [`[CodeBoundaries] violation: ${result.checked_files} file(s) checked, ${result.violations.length} violation(s).`];
  for (const item of result.violations) {
    const location = item.line !== null ? `${item.file}:${item.line}` : item.file;
    lines.push(`[CodeBoundaries] ${item.code} ${location} ${item.reason.replace(/\.+$/u, '')}. Fix: ${item.fix}`);
  }
  if (RULES.CodeBoundaries.repair) lines.push(`[CodeBoundaries] ${RULES.CodeBoundaries.repair}`);
  return lines;
}

function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

export function renderCodeBoundariesSummary(result: CodeBoundariesResult): string {
  if (result.status === 'error') return `### CodeBoundaries: not checked (error ${result.error.code})\n\n${fenced(result.error.message)}\n`;
  if (result.status === 'skipped') return `### CodeBoundaries: skipped\n\n${result.reason}.\n`;
  if (result.status === 'pass') return `### CodeBoundaries: pass\n\nChecked ${result.checked_files} source file(s), 0 violations.\n`;
  const rows = result.violations.map((item) => {
    const location = item.line !== null ? `${item.file}:${item.line}` : item.file;
    return `| \`${item.code}\` | \`${location}\` | ${item.reason.replace(/\|/g, '\\|')} | ${item.fix.replace(/\|/g, '\\|')} |`;
  });
  return [
    '### CodeBoundaries: violation',
    '',
    `Checked ${result.checked_files} source file(s), ${result.violations.length} violation(s).`,
    '',
    '| Code | Location | Reason | Fix |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...(RULES.CodeBoundaries.repair ? [RULES.CodeBoundaries.repair, ''] : []),
  ].join('\n');
}
