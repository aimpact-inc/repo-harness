import {
  ARCHCTX_CAPABILITIES_SCHEMA_VERSION,
  INDEX_SEED_SCHEMA_VERSION,
  NATIVE_CONTEXT_PROFILE,
  NATIVE_CONTEXT_SCHEMA_VERSION,
  type ArchContextError,
  type IndexSeedResultV1,
  type NativeContextExportV2,
  architectureDebtReportIssues,
  docsAnchorsReportIssues,
  type ArchitectureDebtDeltaReportV1,
  type ArchitectureDebtReportV1,
  type ArchitectureFlowSelectorCheckV2,
  type DependencyConstraintEvaluationV1,
  type DocsAnchorsReportV2,
  type RefImpactV1,
  type RefImpactBatchV1,
  type RuntimeVerifyV2,
} from 'archctx-contracts';
import { dependencies } from '../../../package.json';
import type { ArchitectureProjectionPolicy } from './contracts';
import {
  ARCHCTX_PROJECTION_SUBCOMMAND_DISPOSITIONS,
  ARCHCTX_DOCS_SUBCOMMAND_DISPOSITIONS,
  buildArchctxCommandDispositions,
} from './archctx-command-policy';
import {
  ARCHCTX_SCHEMAS,
  decodeArchctxSchema,
  record,
  validateNativeContextPayload,
} from './projection-schemas';

export const ARCHCTX_REQUIRED_VERSION = dependencies.archctx;

export class ArchctxClientError extends Error {
  readonly code: string;
  readonly action: string;
  readonly reasonCode?: string;
  readonly details?: ArchContextError['details'];
  readonly retryable?: boolean;
  readonly providerMessage: string;

  constructor(error: Pick<ArchContextError, 'message' | 'action'> & { code: string } & Partial<Omit<ArchContextError, 'code' | 'message' | 'action'>>) {
    super(`${error.code}: ${error.message}${error.reasonCode ? ` (reasonCode: ${error.reasonCode})` : ''}; action: ${error.action}`);
    this.name = 'ArchctxClientError';
    this.code = error.code;
    this.action = error.action;
    this.reasonCode = error.reasonCode;
    this.details = error.details;
    this.retryable = error.retryable;
    this.providerMessage = error.message;
  }
}

/** The archctx model entry. archctx 0.9.1 checkpoint refuses a repository without it. */
export const ARCHCONTEXT_MANIFEST = '.archcontext/manifest.yaml';

export type NativeContextSource = { readonly kind: 'worktree' } | { readonly kind: 'ref'; readonly commit: string };

/** Validate the provider contract and bind its snapshot to the requested source. */
export function decodeNativeContextExport(value: unknown, source: NativeContextSource): NativeContextExportV2 {
  try {
    validateNativeContextPayload(value);
    const context = value as NativeContextExportV2;
    if (context.schemaVersion !== NATIVE_CONTEXT_SCHEMA_VERSION || context.profile !== NATIVE_CONTEXT_PROFILE) throw new Error('schema version or profile mismatch');
    if (source.kind === 'ref') {
      if (context.snapshot.source !== 'ref' || context.snapshot.commitSha !== source.commit) throw new Error('ref snapshot mismatch');
    } else if (context.snapshot.source !== 'worktree') throw new Error('worktree snapshot mismatch');
    return context;
  } catch (error) {
    throw new ArchctxClientError({ code: 'RH_ARCHCTX_NATIVE_CONTEXT_INVALID', action: 'update-repo-harness', message: `native context invalid: ${error instanceof Error ? error.message : String(error)}` });
  }
}

export function readArchitectureProjectionPolicy(value: unknown): ArchitectureProjectionPolicy {
  const root = record(value, 'policy');
  const architecture = root.architecture === undefined ? {} : record(root.architecture, 'policy.architecture');
  const provider = architecture.projection_provider ?? 'disabled';
  const requiredVersion = ARCHCTX_REQUIRED_VERSION;
  const timeoutMs = architecture.projection_timeout_ms ?? 120_000;
  if (provider !== 'disabled' && provider !== 'archctx') throw new Error('policy.architecture.projection_provider must be disabled|archctx');
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1_000 || (timeoutMs as number) > 600_000) throw new Error('policy.architecture.projection_timeout_ms must be 1000..600000');
  return { provider, requiredVersion, timeoutMs: timeoutMs as number };
}

/** The exact package pin is the whole compatibility contract: one archctx version owns one wire protocol. */
export function assertArchctxVersion(value: unknown, requiredVersion: string = ARCHCTX_REQUIRED_VERSION): void {
  const input = record(value, 'archctx capabilities');
  const pkg = record(input.package, 'archctx capabilities.package');
  if (input.schemaVersion !== ARCHCTX_CAPABILITIES_SCHEMA_VERSION || pkg.name !== 'archctx' || pkg.version !== requiredVersion) {
    throw new Error(`archctx package mismatch: expected archctx@${requiredVersion}, got ${String(pkg.name)}@${String(pkg.version)}`);
  }
}

/** ArchContext owns the result contract; repo-harness applies its published schema and invariants. */
export function decodeIndexSeedResult(value: unknown): IndexSeedResultV1 {
  const result = decodeArchctxSchema<IndexSeedResultV1>(ARCHCTX_SCHEMAS.indexSeed, value, 'index seed result');
  if (result.schemaVersion !== INDEX_SEED_SCHEMA_VERSION) throw new Error('index seed result schema mismatch');
  return result;
}

/** ArchContext owns the `docs anchors` report contract; this applies its schema and invariants. */
export function decodeDocsAnchorsReport(value: unknown): DocsAnchorsReportV2 {
  const report = decodeArchctxSchema<DocsAnchorsReportV2>(ARCHCTX_SCHEMAS.docsAnchors, value, 'docs anchors report');
  const issues = docsAnchorsReportIssues(report);
  if (issues.length > 0) throw new Error(`docs anchors report invalid: ${issues.join('; ')}`);
  return report;
}

/**
 * ArchContext owns the architecture debt report contract; this applies its
 * schema and invariants. The digest binds the whole report, so any change fails.
 */
export function decodeArchitectureDebtReport(value: unknown): ArchitectureDebtReportV1 {
  const report = decodeArchctxSchema<ArchitectureDebtReportV1>(ARCHCTX_SCHEMAS.architectureDebt, value, 'architecture debt report');
  assertArchitectureDebtReport(report);
  return report;
}

/** Validate the native delta and bind its snapshots to the requested commits. */
export function decodeArchitectureDebtDelta(value: unknown, baseSha: string, headSha: string): ArchitectureDebtDeltaReportV1 {
  const report = decodeArchctxSchema<ArchitectureDebtDeltaReportV1>(ARCHCTX_SCHEMAS.architectureDebtDelta, value, 'architecture debt delta');
  if (report.base.ref !== baseSha || report.base.sha !== baseSha || report.head.sha !== headSha) throw new Error('architecture debt delta snapshot mismatch');
  assertArchitectureDebtReport(report.head.debt);
  return report;
}

function assertArchitectureDebtReport(report: ArchitectureDebtReportV1): void {
  const issues = architectureDebtReportIssues(report);
  if (issues.length > 0) throw new Error(`architecture debt report invalid: ${issues.join('; ')}`);
}

export function decodeRuntimeVerify(value: unknown, base: string, head: string): RuntimeVerifyV2 {
  const report = decodeArchctxSchema<RuntimeVerifyV2>(ARCHCTX_SCHEMAS.runtimeVerify, value, 'runtime verify report');
  if (report.base !== base || report.baseSha !== base || report.headSha !== head) throw new Error('runtime verify report snapshot mismatch');
  return report;
}

export function decodeFlowSelectorCheck(value: unknown): ArchitectureFlowSelectorCheckV2 {
  return decodeArchctxSchema<ArchitectureFlowSelectorCheckV2>(ARCHCTX_SCHEMAS.flowSelectorCheck, value, 'flows check report');
}

/** ArchContext owns the `constraints check` report contract; this applies its published schema. */
export function decodeConstraintEvaluation(value: unknown): DependencyConstraintEvaluationV1 {
  return decodeArchctxSchema<DependencyConstraintEvaluationV1>(ARCHCTX_SCHEMAS.dependencyConstraintEvaluation, value, 'constraints check report');
}

/** `refs` reads commits. `paths` reads the worktree model at `head`. */
export type RefImpactSource =
  | { readonly kind: 'refs'; readonly base: string; readonly head: string }
  | { readonly kind: 'paths'; readonly head: string };

/** ArchContext owns the `impact` report contract; this applies its published schema and binds the snapshots to the request. */
export function decodeRefImpact(value: unknown, source: RefImpactSource): RefImpactV1 {
  const report = decodeArchctxSchema<RefImpactV1>(ARCHCTX_SCHEMAS.refImpact, value, 'impact report');
  bindRefImpact(report, source);
  return report;
}

function bindRefImpact(report: RefImpactV1, source: RefImpactSource): void {
  const bound = source.kind === 'refs'
    ? report.base?.source === 'ref' && report.base.commitSha === source.base && report.head.source === 'ref' && report.head.commitSha === source.head
    : report.base === null && report.head.source === 'worktree' && report.head.headSha === source.head;
  if (!bound) throw new Error('impact report snapshot mismatch');
}

export function decodeRefImpactBatch(value: unknown, ids: readonly string[], head: string): ReadonlyMap<string, RefImpactBatchV1['items'][number]> {
  const report = decodeArchctxSchema<RefImpactBatchV1>(ARCHCTX_SCHEMAS.refImpactBatch, value, 'impact batch');
  const remaining = new Set(ids);
  const items = new Map<string, RefImpactBatchV1['items'][number]>();
  for (const item of report.items) {
    if (!remaining.delete(item.id)) throw new Error('impact batch returned an unexpected or duplicate ID');
    if ('impact' in item) bindRefImpact(item.impact, { kind: 'paths', head });
    items.set(item.id, item);
  }
  if (remaining.size > 0) throw new Error('impact batch omitted a requested ID');
  return items;
}

export const ARCHITECTURE_DEBT_COMMAND = 'rh arch debt --json';
// archctx names its own CLI in item actions, but a global install has no archctx
// on PATH. Name the repo-harness command that runs the same report. An archctx
// action without one points to the full debt report instead.
export const MANAGED_ARCHCTX_ACTIONS: ReadonlyMap<string, string> = new Map([['archctx docs anchors --json', 'rh arch projection anchors --json']]);

export function managedArchctxAction(raw: string): string {
  const action = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return MANAGED_ARCHCTX_ACTIONS.get(action) ?? (/^archctx(\s|$)/.test(action) ? ARCHITECTURE_DEBT_COMMAND : action);
}

export type ArchctxDisposition = 'pass' | 'owned' | 'refused';
export interface ArchctxCommandDisposition { readonly disposition: ArchctxDisposition; readonly use?: string }

/**
 * One entry for each command of the pinned archctx help envelope, plus `docs`.
 * `rh arch` starts archctx only for `pass`; a
 * test fails when the help list and these keys differ.
 */
export const ARCHCTX_COMMAND_DISPOSITIONS: Readonly<Record<string, ArchctxCommandDisposition>> = buildArchctxCommandDispositions();

/** The refusal text for a command that `rh arch` does not start, or null when it starts. */
export function archctxRefusal(args: readonly string[]): string | null {
  const [command = '', sub = ''] = args;
  const nested = command === 'projection' || command === 'docs';
  const table = command === 'projection' ? ARCHCTX_PROJECTION_SUBCOMMAND_DISPOSITIONS : command === 'docs' ? ARCHCTX_DOCS_SUBCOMMAND_DISPOSITIONS : ARCHCTX_COMMAND_DISPOSITIONS;
  const key = nested ? sub : command;
  const name = nested ? `${command} ${sub}` : command;
  const entry = Object.hasOwn(table, key) ? table[key] : undefined;
  if (!entry) return `arch_command_unknown: ${name}`;
  if (entry.disposition === 'pass') return null;
  return `arch_command_${entry.disposition}: ${name}. Use: ${entry.use}`;
}
