/**
 * Pure core definitions and report formatters for the
 * repo-harness `StateBoundaries` rule (zero Node/Bun I/O imports).
 */
import { RULES } from './rules';

export const STATE_BOUNDARIES_RESULT_SCHEMA = 'repo-harness.rule-result.state-boundaries/v1' as const;

export const CORE_ROOTS = ['src/core'] as const;
export const INTRA_LAYER_ROOTS = ['src/cli', 'src/core', 'src/effects'] as const;
export const TIER_ROOTS = ['src', 'scripts'] as const;
export const HARNESS_TIERS: ReadonlySet<string> = new Set(['core', 'plugin', 'composition']);
export const HARNESS_CONTRACTS: ReadonlySet<string> = new Set(['Host', 'Event', 'Review', 'Surface', 'Check']);

// Keyed by "<dir> <-> <dir>" in sorted order; each value states why the cycle remains.
// Remove an entry when its cycle is gone; the checker reports a stale entry.
export const INTRA_LAYER_CYCLE_ALLOWANCES: Readonly<Record<string, string>> = {};

// Loads the Pi SDK selected on PATH at runtime.
export const RUNTIME_SDK_LOADS: Readonly<Record<string, string>> = {
  'src/effects/pi-capability-child.ts':
    "import(pathToFileURL(join(process.argv[2]!, 'dist/config.js')).href)",
  'src/effects/pi-model-child.ts':
    "import(pathToFileURL(join(root, 'dist/index.js')).href)",
};

export const CAPABILITY_SOURCE = 'src/core/capabilities/registry.ts';
export const CAPABILITY_SCRIPT = 'scripts/capability-resolver.ts';
export const CAPABILITY_PROJECTION = 'assets/templates/helpers/capability-resolver.ts';
export const OPERATOR_WRITE_RUN_SOURCE = 'src/effects/operator/write-run.ts';

export const CANONICAL_SYMBOL_OWNERS: Readonly<Record<string, string>> = {
  WorkflowProfile: 'src/core/workflow/profile.ts',
  WorkflowOperationKind: 'src/core/workflow/profile.ts',
  WorkflowProfileInput: 'src/core/workflow/profile.ts',
  WorkflowProfileSignals: 'src/core/workflow/profile.ts',
  WorkflowProfileResolution: 'src/core/workflow/profile.ts',
  WorkflowProfileError: 'src/core/workflow/profile.ts',
  WorkflowProfileResult: 'src/core/workflow/profile.ts',
  StrictRiskCategory: 'src/core/workflow/profile.ts',
  resolveWorkflowProfile: 'src/core/workflow/profile.ts',
  CAPABILITY_REGISTRY_VERSION: CAPABILITY_SOURCE,
  ContractFiles: CAPABILITY_SOURCE,
  Capability: CAPABILITY_SOURCE,
  CapabilityRegistry: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnosticCode: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnostic: CAPABILITY_SOURCE,
  CapabilityRegistryResolution: CAPABILITY_SOURCE,
  CapabilityPathMatch: CAPABILITY_SOURCE,
  CapabilityPathMatchResult: CAPABILITY_SOURCE,
  CapabilityPathResolution: CAPABILITY_SOURCE,
  normalizeCapabilityPath: CAPABILITY_SOURCE,
  validateCapabilityRegistryValue: CAPABILITY_SOURCE,
  parseCapabilityRegistry: CAPABILITY_SOURCE,
  matchCapabilityPath: CAPABILITY_SOURCE,
  resolveCapabilityPaths: CAPABILITY_SOURCE,
  CAPABILITY_SOURCE_MODES: CAPABILITY_SOURCE,
  CapabilitySourceMode: CAPABILITY_SOURCE,
  ArchcontextPathOwner: CAPABILITY_SOURCE,
  architectureModulePathFor: CAPABILITY_SOURCE,
  capabilityPathResolutionFromArchcontextOwners: CAPABILITY_SOURCE,
  stripWrappingQuotes: 'src/core/state/artifact-parsers.ts',
  markdownHeader: 'src/core/state/artifact-parsers.ts',
} as const;

export const REQUIRED_CAPABILITY_IMPORTS: ReadonlySet<string> = new Set([
  'matchCapabilityPath',
  'normalizeCapabilityPath',
  'parseCapabilityRegistry',
]);

export const FORBIDDEN_CORE_MODULES = [
  'fs',
  'path',
  'child_process',
  'process',
  'commander',
  '@modelcontextprotocol/sdk',
] as const;

export const CLI_AUTHORITY_NAME = /^(?:(?:calculate|compute|derive|parse|validate|match|resolve).*WorkflowProfile|(?:parse|validate|match|resolve).*Capability(?:Registry|Path|Paths)|(?:extract|parse).*(?:AllowedPaths|ArtifactAuthority|WorkflowArtifact)|markdownHeader)$/i;

export interface StateBoundaryViolation {
  readonly code: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface StateBoundaryCheckResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly violations: readonly StateBoundaryViolation[];
}

export interface StateBoundariesErrorDetail {
  readonly code: string;
  readonly message: string;
}

export interface StateBoundariesResult {
  readonly schema: typeof STATE_BOUNDARIES_RESULT_SCHEMA;
  readonly rule: typeof RULES.StateBoundaries.id;
  readonly status: 'pass' | 'violation' | 'error';
  readonly checked_files: number | null;
  readonly violations: readonly StateBoundaryViolation[];
  readonly error: StateBoundariesErrorDetail | null;
}

export function stateBoundaryViolation(
  code: string,
  file: string,
  message: string,
  line = 1,
  column = 1,
): StateBoundaryViolation {
  return { code, file, line, column, message };
}

export function sortedStateBoundaryViolations(violations: readonly StateBoundaryViolation[]): StateBoundaryViolation[] {
  return [...violations].sort((left, right) =>
    left.file.localeCompare(right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message));
}

export function forbiddenCoreModule(specifier: string): string | null {
  const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return FORBIDDEN_CORE_MODULES.find(
    (candidate) => normalized === candidate || normalized.startsWith(`${candidate}/`),
  ) ?? null;
}

export function stateBoundariesError(message: string, code = 'state_boundaries_error'): StateBoundariesResult {
  return {
    schema: STATE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.StateBoundaries.id,
    status: 'error',
    checked_files: null,
    violations: [],
    error: { code, message },
  };
}

export function toStateBoundariesResult(check: StateBoundaryCheckResult): StateBoundariesResult {
  return {
    schema: STATE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.StateBoundaries.id,
    status: check.ok ? 'pass' : 'violation',
    checked_files: check.filesChecked,
    violations: check.violations,
    error: null,
  };
}

export function describeStateBoundaries(result: StateBoundariesResult): string[] {
  if (result.status === 'error') {
    return [`[state-boundaries] error (${result.error?.code ?? 'error'}): ${result.error?.message ?? 'unknown error'}`];
  }
  if (result.status === 'pass') {
    return [`[state-boundaries] OK: ${result.checked_files} TypeScript files checked; canonical helper projection verified`];
  }
  const lines = result.violations.map(
    (item) => `[state-boundaries] ${item.code} ${item.file}:${item.line}:${item.column} ${item.message}`,
  );
  lines.push(`[state-boundaries] failed: ${result.violations.length} violation(s)`);
  return lines;
}

const escapeMd = (text: string): string =>
  text.replace(/[\\|`<>]/gu, (ch) => ch === '\\' ? '\\\\' : ch === '|' ? '\\|' : ch === '`' ? '\\`' : ch === '<' ? '&lt;' : '&gt;');

export function renderStateBoundariesSummary(result: StateBoundariesResult): string {
  if (result.status === 'error') {
    return `### StateBoundaries: not checked (error ${escapeMd(result.error?.code ?? 'error')})\n\n${escapeMd(result.error?.message ?? '')}\n`;
  }
  if (result.status === 'pass') {
    return `### StateBoundaries: pass\n\nChecked ${result.checked_files} source file(s), 0 violations.\n`;
  }
  const rows = result.violations.map((item) =>
    `| ${escapeMd(item.code)} | ${escapeMd(`${item.file}:${item.line}:${item.column}`)} | ${escapeMd(item.message)} |`);
  return [
    '### StateBoundaries: violation',
    '',
    `Checked ${result.checked_files} source file(s), ${result.violations.length} violation(s).`,
    '',
    '| Code | Location | Message |',
    '| --- | --- | --- |',
    ...rows,
    '',
    ...(RULES.StateBoundaries.repair ? [RULES.StateBoundaries.repair, ''] : []),
  ].join('\n');
}

export type TierOwner =
  | { readonly kind: 'owned'; readonly nodeId: string; readonly capabilityId: string; readonly candidates: readonly string[] }
  | { readonly kind: 'unowned' }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] };

export interface NodeTier {
  readonly tier: string;
  readonly contract: string | null;
}

export interface TierCheckResolution {
  readonly tiers: ReadonlyMap<string, NodeTier>;
  readonly owners: ReadonlyMap<string, TierOwner>;
  readonly modelViolations: readonly StateBoundaryViolation[];
}

export type TierCheckAuthority = (
  repoRoot: string,
  endpoints: readonly string[],
) => Promise<TierCheckResolution>;

