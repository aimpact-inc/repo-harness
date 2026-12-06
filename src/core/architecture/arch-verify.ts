// One verdict over the ArchContext checks of a change. Each check has one pure
// function here: it decodes that check's archctx report and counts its findings.
// The effects layer runs the reads; nothing here starts a process or writes a file.

import {
  validateJsonSchema,
  type ArchitectureDebtReportV1,
  type ArchitectureFlowSelectorCheckV1,
  type DependencyConstraintEvaluationV1,
  type DocsAnchorsReportV1,
  type Json,
  type NativeContextDecision,
  type NativeContextExportV1,
  type NativeContextSnapshot,
  type NativeModelRecord,
  type ProjectionPrVerificationV1,
  type StateMachineAnchorStatus,
  type StateMachineCheckReportV1,
} from 'archctx-contracts';
import projectionPrVerificationSchema from 'archctx-contracts/schemas/runtime/projection-pr-verification.schema.json';
import stateMachineCheckSchema from 'archctx-contracts/schemas/runtime/state-machine-check.schema.json';
import { canonicalize } from '../evidence/canonical-json';
import { isRecord } from '../evidence/is-record';
import {
  decodeArchitectureDebtReport,
  decodeConstraintEvaluation,
  decodeDocsAnchorsReport,
  decodeFlowSelectorCheck,
} from './projection';

export const ARCH_VERIFY_KIND = 'repo-harness.arch-verify';
export const ARCH_VERIFY_PROTOCOL = 1;

/** The checks `rh arch verify` runs, in report order. No write command is in this list. */
export const ARCH_VERIFY_CHECK_IDS = ['validate', 'flows', 'state-machines', 'constraints', 'docs', 'projection', 'debt'] as const;
export type ArchVerifyCheckId = (typeof ARCH_VERIFY_CHECK_IDS)[number];

export type ArchVerifyCheckStatus = 'pass' | 'findings' | 'error' | 'unavailable';
export type ArchVerifyVerdict = 'pass' | 'findings' | 'error';

export interface ArchVerifyCheckErrorV1 { readonly code: string; readonly message: string }

export interface ArchVerifyCheckV1 {
  readonly id: ArchVerifyCheckId;
  readonly status: ArchVerifyCheckStatus;
  /** The number of findings; 0 unless the status is `findings`. */
  readonly count: number;
  /** Present when the status is `error` or `unavailable`. */
  readonly error?: ArchVerifyCheckErrorV1;
}

export interface ArchVerifyReportV1 {
  readonly kind: typeof ARCH_VERIFY_KIND;
  readonly protocol: typeof ARCH_VERIFY_PROTOCOL;
  readonly base: string;
  readonly head: string;
  /** The pinned archctx version every check ran with. A package mismatch is an `error` check. */
  readonly archctx_version: string;
  readonly verdict: ArchVerifyVerdict;
  readonly checks: readonly ArchVerifyCheckV1[];
}

/**
 * The archctx codes that say the check could not observe its subject. Every other
 * failure, a timeout included, is an `error`: it says nothing about the change.
 */
export const ARCH_VERIFY_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'AC_MODEL_ADOPTION_REQUIRED',
  'AC_CODE_FACTS_UNAVAILABLE',
  'AC_CODE_FACTS_NOT_READY',
]);

/** The result of one archctx run: its envelope data, or the failure that stopped it. */
export type ArchVerifyCheckRead =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: ArchVerifyCheckErrorV1 };

/** One check's own answer, before a failed read or a decoder adds its status. */
type ArchVerifyFindings = { readonly status: 'pass' | 'findings' | 'unavailable'; readonly count: number; readonly error?: ArchVerifyCheckErrorV1 };

/** The code of a report that breaks the archctx contract this module decodes. */
export const ARCH_VERIFY_CONTRACT_CODE = 'RH_ARCH_VERIFY_CONTRACT_INVALID';

const findings = (count: number): ArchVerifyFindings => (count > 0 ? { status: 'findings', count } : { status: 'pass', count: 0 });
const unavailable = (code: string, message: string): ArchVerifyFindings => ({ status: 'unavailable', count: 0, error: { code, message } });

/**
 * One check's verdict from the producer's own gate and the problems this module
 * counted. A report that marks its own subject as not ok fails closed, also when
 * it names the reason in a field this module does not enumerate: `ok: false`
 * with nothing counted is one finding, never `pass`.
 */
function producerFindings(ok: boolean, counted: number): ArchVerifyFindings {
  return findings(counted > 0 ? counted : ok ? 0 : 1);
}

function decodeContract<T>(schema: unknown, value: unknown, label: string): T {
  const validation = validateJsonSchema(schema as Parameters<typeof validateJsonSchema>[0], value as Json);
  if (!validation.valid) {
    throw new Error(`${label} invalid: ${validation.issues.slice(0, 5).map((issue) => `${issue.path} ${issue.message}`).join('; ')}`);
  }
  return value as T;
}

/** Composite verify checks checkout YAML. Count one finding per model error. */
function validateFindings(data: unknown): ArchVerifyFindings {
  if (!isRecord(data) || typeof data.valid !== 'boolean' || !Array.isArray(data.errors)
    || data.errors.some((entry) => typeof entry !== 'string')) {
    throw new Error('archctx validate returned no valid flag and error list');
  }
  // A model marked invalid without a named error is still one finding.
  return producerFindings(data.valid, data.errors.length);
}

/**
 * `flows check --no-sync`: one finding per selector that is not proven and per
 * diagnostic of a capability whose P2 proof is unprovable. The capability list is
 * a second authority: a flow fails on a missing relation, a duplicate participant
 * or a missing outcome while every declared selector is proven, and `ok` is false
 * for exactly that case. A capability without a diagnostic still counts once.
 */
function flowsFindings(data: unknown): ArchVerifyFindings {
  const report: ArchitectureFlowSelectorCheckV1 = decodeFlowSelectorCheck(data);
  if (report.codeGraph.availability !== 'ready') {
    return unavailable('AC_CODE_FACTS_UNAVAILABLE', 'the flows check read no CodeGraph code facts, so no flow proof was measured');
  }
  const unproven = report.selectors.filter((selector) => selector.status !== 'proven').length;
  const diagnostics = report.capabilities
    .filter((capability) => capability.p2Status === 'unprovable')
    .reduce((total, capability) => total + Math.max(capability.diagnostics.length, 1), 0);
  return producerFindings(report.ok, unproven + diagnostics);
}

/**
 * A code anchor that the repository does not provide. A digest that is merely
 * unconfirmed or changed is model maintenance: a code edit changes it normally,
 * and the ChangeSet that confirms the new digest owns it. `unchecked` and an
 * unsupported language are observation gaps, not disagreements.
 */
const STATE_MACHINE_ANCHOR_MISMATCH: ReadonlySet<StateMachineAnchorStatus> = new Set([
  'anchor-ambiguous-symbol',
  'anchor-missing-path',
  'anchor-missing-symbol',
]);
const STATE_MACHINE_ANCHOR_GAP: ReadonlySet<StateMachineAnchorStatus> = new Set(['unchecked', 'anchor-language-unsupported']);

/** `state-machines check`: one finding per rule that does not hold, per machine break and per missing anchor. */
function stateMachineFindings(data: unknown): ArchVerifyFindings {
  const report = decodeContract<StateMachineCheckReportV1>(stateMachineCheckSchema, data, 'state machine check report');
  let count = 0;
  for (const machine of report.machines) {
    count += machine.rules.filter((rule) => rule.status === 'broken' || rule.status === 'finding-open').length;
    count += machine.breaks.length;
    count += machine.anchors.filter((anchor) => STATE_MACHINE_ANCHOR_MISMATCH.has(anchor.status)).length;
  }
  if (count > 0) return findings(count);
  const gap = report.machines.flatMap((machine) => machine.anchors).find((anchor) => STATE_MACHINE_ANCHOR_GAP.has(anchor.status));
  if (gap) return unavailable('AC_CODE_FACTS_UNAVAILABLE', `the state-machine check left the ${gap.path} anchor unmeasured (${gap.status}${gap.reason ? `: ${gap.reason}` : ''})`);
  return findings(0);
}

/**
 * `constraints check`: one finding per violation and per import that resolved to
 * no file. `violated` with neither is the producer's own gate reporting a problem
 * this module did not enumerate, so it is one finding.
 */
function constraintFindings(data: unknown): ArchVerifyFindings {
  const report: DependencyConstraintEvaluationV1 = decodeConstraintEvaluation(data);
  const count = report.violations.length + report.unresolvedImports.length;
  if (count > 0) return findings(count);
  // A model that declares no dependency constraint has nothing to violate.
  if (report.status === 'not-applicable') return findings(0);
  if (report.status === 'undetermined' || report.coverage !== 'complete') {
    return unavailable('AC_CODE_FACTS_UNAVAILABLE', `the constraint check evaluated no complete import graph (${report.reasonCodes.join(', ') || report.coverage})`);
  }
  return producerFindings(report.status !== 'violated', 0);
}

/**
 * `docs anchors`: one finding per stale citation. A citation that could not be
 * resolved is a gap, so a partial read never becomes `pass`.
 */
function docsAnchorsFindings(data: unknown): ArchVerifyFindings {
  const report: DocsAnchorsReportV1 = decodeDocsAnchorsReport(data);
  if (report.summary.findings > 0) return findings(report.summary.findings);
  if (report.summary.unchecked > 0) {
    return unavailable('AC_CODE_FACTS_UNAVAILABLE', `the anchors check left ${report.summary.unchecked} citations unchecked`);
  }
  // Without code facts the check resolved no cited symbol, so it observed nothing.
  if (report.codeGraph.availability !== 'ready') {
    return unavailable('AC_CODE_FACTS_UNAVAILABLE', 'the anchors check read no CodeGraph code facts');
  }
  return findings(0);
}

/**
 * `projection verify-pr`: one finding per generated output that differs from a
 * fresh render, and per mixed-ownership target whose human-written text changed.
 * A change that touches non-generated paths is the normal case for code.
 */
function projectionFindings(data: unknown): ArchVerifyFindings {
  const report = decodeContract<ProjectionPrVerificationV1>(projectionPrVerificationSchema, data, 'projection verification report');
  const counted = report.differingPaths.length + report.humanEditedPaths.length;
  // A diff the producer could not prove render-equivalent is one finding by itself.
  const unproven = report.renderEquivalent === false && counted === 0 ? 1 : 0;
  return producerFindings(report.renderEquivalent !== false, counted + unproven);
}

/** `debt`: one finding per measured debt item. */
function debtFindings(data: unknown): ArchVerifyFindings {
  const report: ArchitectureDebtReportV1 = decodeArchitectureDebtReport(data);
  if (report.items.length > 0) return findings(report.items.length);
  if (report.coverage === 'unknown') {
    return unavailable('AC_CODE_FACTS_UNAVAILABLE', `the architecture debt measured nothing (${report.coverageReasonCodes.join(', ') || 'no reason code'})`);
  }
  return findings(0);
}

const CHECK_FINDINGS: Readonly<Record<ArchVerifyCheckId, (data: unknown) => ArchVerifyFindings>> = {
  validate: validateFindings,
  flows: flowsFindings,
  'state-machines': stateMachineFindings,
  constraints: constraintFindings,
  docs: docsAnchorsFindings,
  projection: projectionFindings,
  debt: debtFindings,
};

/** One check's status. A failed read keeps its own code; a decoder refusal is an `error`. */
export function archVerifyCheck(id: ArchVerifyCheckId, read: ArchVerifyCheckRead): ArchVerifyCheckV1 {
  if (!read.ok) {
    return { id, status: ARCH_VERIFY_UNAVAILABLE_CODES.has(read.error.code) ? 'unavailable' : 'error', count: 0, error: read.error };
  }
  try {
    const answer = CHECK_FINDINGS[id](read.data);
    return { id, status: answer.status, count: answer.count, ...(answer.error === undefined ? {} : { error: answer.error }) };
  } catch (error) {
    return {
      id, status: 'error', count: 0,
      error: { code: ARCH_VERIFY_CONTRACT_CODE, message: error instanceof Error ? error.message : String(error) },
    };
  }
}

/**
 * `error` outranks `findings`, and one `unavailable` check never changes the
 * verdict: a mixed pass/unavailable result stays `pass`, as the issue defines.
 * A `pass` verdict needs one measured check, so a run in which every check is
 * unavailable is `error`: nothing observed the change.
 */
export function archVerifyVerdict(checks: readonly ArchVerifyCheckV1[]): ArchVerifyVerdict {
  if (checks.some((check) => check.status === 'error')) return 'error';
  if (checks.some((check) => check.status === 'findings')) return 'findings';
  return checks.some((check) => check.status === 'pass') ? 'pass' : 'error';
}

export function archVerifyExitCode(verdict: ArchVerifyVerdict): 0 | 1 | 2 {
  return verdict === 'pass' ? 0 : verdict === 'findings' ? 1 : 2;
}

export interface ArchVerifyInput {
  readonly base: string;
  readonly head: string;
  readonly archctxVersion: string;
  readonly reads: readonly { readonly id: ArchVerifyCheckId; readonly read: ArchVerifyCheckRead }[];
}

/** The one document, with the checks in report order whatever order the reads arrived in. */
export function buildArchVerifyReport(input: ArchVerifyInput): ArchVerifyReportV1 {
  const byId = new Map(input.reads.map((entry) => [entry.id, entry.read] as const));
  const checks = ARCH_VERIFY_CHECK_IDS.map((id) => archVerifyCheck(id, byId.get(id) ?? {
    ok: false,
    error: { code: ARCH_VERIFY_CONTRACT_CODE, message: `the ${id} check did not run` },
  }));
  return {
    kind: ARCH_VERIFY_KIND, protocol: ARCH_VERIFY_PROTOCOL,
    base: input.base, head: input.head, archctx_version: input.archctxVersion,
    verdict: archVerifyVerdict(checks), checks,
  };
}

/** One line per check, then the verdict. */
export function formatArchVerifyText(report: ArchVerifyReportV1): string {
  return `${[
    ...report.checks.map((check) => `${check.id}  ${check.status}  ${check.count}`),
    `verdict  ${report.verdict}`,
  ].join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Semantic Architecture Snapshot Diff & Baseline Consumer Impact
// ---------------------------------------------------------------------------

export const ARCH_SNAPSHOT_DIFF_SCHEMA = 'repo-harness.arch-snapshot-diff.v1' as const;

export const SNAPSHOT_IMPACT_KINDS = [
  'node_removed',
  'entrypoint_removed',
  'relation_removed',
  'tier_or_layer_changed',
] as const;
export type SnapshotImpactKind = (typeof SNAPSHOT_IMPACT_KINDS)[number];

export const ARCHIMAP_BOARDS = ['overview', 'dependencies', 'sequences', 'behavior'] as const;
export type ArchimapBoard = (typeof ARCHIMAP_BOARDS)[number];

export interface SnapshotRefMetadataV1 {
  readonly source: 'ref' | 'worktree';
  readonly commit: string;
  readonly input_digest: string;
}

export interface SnapshotPartyRef {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
}

export interface SnapshotFieldChangeV1 {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface SnapshotNodeChangeV1 {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly fields: readonly SnapshotFieldChangeV1[];
}

export interface SnapshotEntityChangeV1 {
  readonly id: string;
  readonly fields: readonly SnapshotFieldChangeV1[];
}

export interface SnapshotImpactV1 {
  readonly kind: SnapshotImpactKind;
  readonly subject_id: string;
  readonly subject_kind: string;
  readonly subject_name?: string;
  readonly domains: readonly string[];
  readonly detail: string;
  readonly callers: readonly SnapshotPartyRef[];
  readonly callees: readonly SnapshotPartyRef[];
  readonly flows: readonly string[];
}

export interface ArchimapRefreshAssessmentV1 {
  readonly required: boolean;
  readonly affected_boards: readonly ArchimapBoard[];
  readonly reasons: readonly string[];
}

export interface ArchitectureSnapshotDiffSummaryV1 {
  readonly has_changes: boolean;
  readonly nodes_added: number;
  readonly nodes_removed: number;
  readonly nodes_changed: number;
  readonly relations_added: number;
  readonly relations_removed: number;
  readonly relations_changed: number;
  readonly flows_added: number;
  readonly flows_removed: number;
  readonly flows_changed: number;
  readonly decisions_added: number;
  readonly decisions_removed: number;
  readonly decisions_changed: number;
  readonly impacts: number;
}

export interface ArchitectureSnapshotDiffV1 {
  readonly schema_version: typeof ARCH_SNAPSHOT_DIFF_SCHEMA;
  readonly baseline: SnapshotRefMetadataV1;
  readonly target: SnapshotRefMetadataV1;
  readonly layers: {
    readonly before: readonly string[];
    readonly after: readonly string[];
    readonly changed: boolean;
  };
  readonly nodes: {
    readonly added: readonly SnapshotPartyRef[];
    readonly removed: readonly SnapshotPartyRef[];
    readonly changed: readonly SnapshotNodeChangeV1[];
  };
  readonly relations: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly SnapshotEntityChangeV1[];
  };
  readonly flows: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly SnapshotEntityChangeV1[];
  };
  readonly decisions: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly SnapshotEntityChangeV1[];
  };
  readonly impacts: readonly SnapshotImpactV1[];
  readonly archimap_refresh: ArchimapRefreshAssessmentV1;
  readonly summary: ArchitectureSnapshotDiffSummaryV1;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalValue(value: unknown): string {
  return value === undefined ? 'null' : canonicalize(value);
}

function normalizedField(value: unknown): unknown {
  return value === undefined ? null : value;
}

function snapshotMetadata(context: NativeContextExportV1): SnapshotRefMetadataV1 {
  const snap: NativeContextSnapshot = context.snapshot;
  return {
    source: snap.source,
    commit: snap.source === 'ref' ? snap.commitSha : snap.headSha,
    input_digest: context.inputDigest,
  };
}

function recordString(record: NativeModelRecord, key: string): string {
  return typeof record[key] === 'string' ? (record[key] as string) : '';
}

function partyRefFromNode(id: string, node: NativeModelRecord | undefined): SnapshotPartyRef {
  return {
    id,
    kind: node ? (recordString(node, 'kind') || 'unknown') : 'unknown',
    name: node ? (recordString(node, 'name') || id) : id,
  };
}

function nodeFieldValue(node: NativeModelRecord, field: string): unknown {
  if (field.startsWith('source.')) {
    const source = isRecord(node.source) ? node.source : null;
    const sub = field.slice('source.'.length);
    return normalizedField(source ? source[sub] : null);
  }
  if (field.startsWith('extensions.')) {
    const ext = isRecord(node.extensions) ? node.extensions : null;
    const sub = field.slice('extensions.'.length);
    return normalizedField(ext ? ext[sub] : null);
  }
  return normalizedField(node[field]);
}

const TRACKED_NODE_FIELDS = [
  'kind',
  'name',
  'status',
  'layer',
  'parent',
  'summary',
  'responsibilities',
  'source.include',
  'source.exclude',
  'source.entrypoints',
  'extensions.harnessTier',
  'extensions.harnessContract',
  'extensions.behaviorSpecs',
] as const;

const TRACKED_RELATION_FIELDS = ['kind', 'source', 'target', 'intent'] as const;
const TRACKED_FLOW_FIELDS = ['capabilityId', 'name', 'applicability', 'participants', 'steps', 'outcomes'] as const;
const TRACKED_DECISION_FIELDS = ['title', 'status', 'appliesTo', 'supersedes'] as const;

interface ParsedEntrypointSummary {
  readonly id: string;
  readonly symbols: readonly string[];
}

function extractEntrypoints(node: NativeModelRecord): ParsedEntrypointSummary[] {
  const source = isRecord(node.source) ? node.source : null;
  if (!source || !Array.isArray(source.entrypoints)) return [];
  const result: ParsedEntrypointSummary[] = [];
  for (const entry of source.entrypoints) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    const symbols: string[] = [];
    if (Array.isArray(entry.symbols)) {
      for (const sym of entry.symbols) {
        if (isRecord(sym) && typeof sym.name === 'string') symbols.push(sym.name);
      }
    }
    result.push({ id: entry.id, symbols: [...new Set(symbols)].sort(compareText) });
  }
  return result.sort((a, b) => compareText(a.id, b.id));
}

function buildDomainLookup(context: NativeContextExportV1): ReadonlyMap<string, string> {
  const profileDomain = new Map<string, string>();
  for (const profile of context.capabilityProfiles) {
    if (profile.domain) profileDomain.set(profile.nodeId, profile.domain);
  }
  const nodesById = new Map<string, NativeModelRecord>();
  for (const node of context.model.nodes) {
    const id = recordString(node, 'id');
    if (id) nodesById.set(id, node);
  }
  const resolved = new Map<string, string>();
  for (const [id, node] of nodesById) {
    const visited = new Set<string>();
    let cursor: NativeModelRecord | undefined = node;
    while (cursor) {
      const cid = recordString(cursor, 'id');
      if (!cid || visited.has(cid)) break;
      visited.add(cid);
      const fromProfile = profileDomain.get(cid);
      if (fromProfile) {
        resolved.set(id, fromProfile);
        break;
      }
      if (recordString(cursor, 'kind') === 'capability') {
        const parts = cid.split('.');
        if (parts.length >= 3 && parts[1]) {
          resolved.set(id, parts[1]);
          break;
        }
      }
      const parentId = recordString(cursor, 'parent');
      cursor = parentId ? nodesById.get(parentId) : undefined;
    }
  }
  return resolved;
}

function hasBehaviorSpecs(node: NativeModelRecord): boolean {
  const specs = nodeFieldValue(node, 'extensions.behaviorSpecs');
  return Array.isArray(specs) && specs.length > 0;
}

/**
 * Computes a deterministic semantic diff between two NativeContextExportV1 snapshots,
 * evaluating consumer impacts strictly against the baseline graph and determining
 * which Archimap boards require refresh.
 */
export function diffArchitectureSnapshots(
  baseline: NativeContextExportV1,
  target: NativeContextExportV1,
): ArchitectureSnapshotDiffV1 {
  const baseLayers = [...(baseline.model.layers ?? [])];
  const targetLayers = [...(target.model.layers ?? [])];
  const layersChanged = canonicalValue(baseLayers) !== canonicalValue(targetLayers);

  const baseNodes = new Map<string, NativeModelRecord>();
  for (const node of baseline.model.nodes) {
    const id = recordString(node, 'id');
    if (id) baseNodes.set(id, node);
  }
  const targetNodes = new Map<string, NativeModelRecord>();
  for (const node of target.model.nodes) {
    const id = recordString(node, 'id');
    if (id) targetNodes.set(id, node);
  }

  const baseRelations = new Map<string, NativeModelRecord>();
  for (const rel of baseline.model.relations) {
    const id = recordString(rel, 'id');
    if (id) baseRelations.set(id, rel);
  }
  const targetRelations = new Map<string, NativeModelRecord>();
  for (const rel of target.model.relations) {
    const id = recordString(rel, 'id');
    if (id) targetRelations.set(id, rel);
  }

  const baseFlows = new Map<string, NativeModelRecord>();
  for (const flow of baseline.model.flows) {
    const id = recordString(flow, 'id');
    if (id) baseFlows.set(id, flow);
  }
  const targetFlows = new Map<string, NativeModelRecord>();
  for (const flow of target.model.flows) {
    const id = recordString(flow, 'id');
    if (id) targetFlows.set(id, flow);
  }

  const baseDecisions = new Map<string, NativeContextDecision>();
  for (const dec of baseline.decisions) baseDecisions.set(dec.id, dec);
  const targetDecisions = new Map<string, NativeContextDecision>();
  for (const dec of target.decisions) targetDecisions.set(dec.id, dec);

  // Node deltas (sorted by id)
  const nodesAdded: SnapshotPartyRef[] = [];
  const nodesRemoved: SnapshotPartyRef[] = [];
  const nodesChanged: SnapshotNodeChangeV1[] = [];

  for (const id of [...targetNodes.keys()].sort(compareText)) {
    if (!baseNodes.has(id)) nodesAdded.push(partyRefFromNode(id, targetNodes.get(id)));
  }
  for (const id of [...baseNodes.keys()].sort(compareText)) {
    if (!targetNodes.has(id)) {
      nodesRemoved.push(partyRefFromNode(id, baseNodes.get(id)));
      continue;
    }
    const beforeNode = baseNodes.get(id)!;
    const afterNode = targetNodes.get(id)!;
    const fields: SnapshotFieldChangeV1[] = [];
    for (const field of TRACKED_NODE_FIELDS) {
      const beforeVal = nodeFieldValue(beforeNode, field);
      const afterVal = nodeFieldValue(afterNode, field);
      if (canonicalValue(beforeVal) !== canonicalValue(afterVal)) {
        fields.push({ field, before: beforeVal, after: afterVal });
      }
    }
    if (fields.length > 0) {
      nodesChanged.push({
        id,
        kind: recordString(afterNode, 'kind') || recordString(beforeNode, 'kind') || 'unknown',
        name: recordString(afterNode, 'name') || recordString(beforeNode, 'name') || id,
        fields,
      });
    }
  }

  // Relation deltas
  const relationsAdded = [...targetRelations.keys()].filter((id) => !baseRelations.has(id)).sort(compareText);
  const relationsRemoved = [...baseRelations.keys()].filter((id) => !targetRelations.has(id)).sort(compareText);
  const relationsChanged: SnapshotEntityChangeV1[] = [];
  for (const id of [...baseRelations.keys()].sort(compareText)) {
    if (!targetRelations.has(id)) continue;
    const beforeRel = baseRelations.get(id)!;
    const afterRel = targetRelations.get(id)!;
    const fields: SnapshotFieldChangeV1[] = [];
    for (const field of TRACKED_RELATION_FIELDS) {
      const beforeVal = normalizedField(beforeRel[field]);
      const afterVal = normalizedField(afterRel[field]);
      if (canonicalValue(beforeVal) !== canonicalValue(afterVal)) {
        fields.push({ field, before: beforeVal, after: afterVal });
      }
    }
    if (fields.length > 0) relationsChanged.push({ id, fields });
  }

  // Flow deltas
  const flowsAdded = [...targetFlows.keys()].filter((id) => !baseFlows.has(id)).sort(compareText);
  const flowsRemoved = [...baseFlows.keys()].filter((id) => !targetFlows.has(id)).sort(compareText);
  const flowsChanged: SnapshotEntityChangeV1[] = [];
  for (const id of [...baseFlows.keys()].sort(compareText)) {
    if (!targetFlows.has(id)) continue;
    const beforeFlow = baseFlows.get(id)!;
    const afterFlow = targetFlows.get(id)!;
    const fields: SnapshotFieldChangeV1[] = [];
    for (const field of TRACKED_FLOW_FIELDS) {
      const beforeVal = normalizedField(beforeFlow[field]);
      const afterVal = normalizedField(afterFlow[field]);
      if (canonicalValue(beforeVal) !== canonicalValue(afterVal)) {
        fields.push({ field, before: beforeVal, after: afterVal });
      }
    }
    if (fields.length > 0) flowsChanged.push({ id, fields });
  }

  // Decision deltas
  const decisionsAdded = [...targetDecisions.keys()].filter((id) => !baseDecisions.has(id)).sort(compareText);
  const decisionsRemoved = [...baseDecisions.keys()].filter((id) => !targetDecisions.has(id)).sort(compareText);
  const decisionsChanged: SnapshotEntityChangeV1[] = [];
  for (const id of [...baseDecisions.keys()].sort(compareText)) {
    if (!targetDecisions.has(id)) continue;
    const beforeDec = baseDecisions.get(id)!;
    const afterDec = targetDecisions.get(id)!;
    const fields: SnapshotFieldChangeV1[] = [];
    for (const field of TRACKED_DECISION_FIELDS) {
      const beforeVal = normalizedField(beforeDec[field]);
      const afterVal = normalizedField(afterDec[field]);
      if (canonicalValue(beforeVal) !== canonicalValue(afterVal)) {
        fields.push({ field, before: beforeVal, after: afterVal });
      }
    }
    if (fields.length > 0) decisionsChanged.push({ id, fields });
  }

  // Baseline graph indexes for consumer impact analysis
  const baseIncoming = new Map<string, Set<string>>();
  const baseOutgoing = new Map<string, Set<string>>();
  for (const rel of baseline.model.relations) {
    const src = recordString(rel, 'source');
    const tgt = recordString(rel, 'target');
    if (!src || !tgt) continue;
    if (!baseIncoming.has(tgt)) baseIncoming.set(tgt, new Set());
    baseIncoming.get(tgt)!.add(src);
    if (!baseOutgoing.has(src)) baseOutgoing.set(src, new Set());
    baseOutgoing.get(src)!.add(tgt);
  }
  const baseFlowRefs = new Map<string, Set<string>>();
  const recordFlowRef = (nodeId: string, flowId: string) => {
    if (!nodeId || !flowId) return;
    if (!baseFlowRefs.has(nodeId)) baseFlowRefs.set(nodeId, new Set());
    baseFlowRefs.get(nodeId)!.add(flowId);
  };
  for (const flow of baseline.model.flows) {
    const flowId = recordString(flow, 'id');
    recordFlowRef(recordString(flow, 'capabilityId'), flowId);
    if (Array.isArray(flow.participants)) {
      for (const participant of flow.participants) {
        if (isRecord(participant) && typeof participant.nodeId === 'string') {
          recordFlowRef(participant.nodeId, flowId);
        }
      }
    }
  }

  const callersOf = (nodeId: string): SnapshotPartyRef[] =>
    [...(baseIncoming.get(nodeId) ?? [])].sort(compareText).map((id) => partyRefFromNode(id, baseNodes.get(id)));
  const calleesOf = (nodeId: string): SnapshotPartyRef[] =>
    [...(baseOutgoing.get(nodeId) ?? [])].sort(compareText).map((id) => partyRefFromNode(id, baseNodes.get(id)));
  const flowsOf = (nodeId: string): string[] => [...(baseFlowRefs.get(nodeId) ?? [])].sort(compareText);

  const baseDomains = buildDomainLookup(baseline);
  const targetDomains = buildDomainLookup(target);
  const domainsForNode = (nodeId: string): string[] => {
    const d = baseDomains.get(nodeId) ?? targetDomains.get(nodeId);
    return d ? [d] : [];
  };

  const impacts: SnapshotImpactV1[] = [];

  // 1. node_removed: emit ONLY when baseline callers + callees + flows > 0
  for (const removed of nodesRemoved) {
    const callers = callersOf(removed.id);
    const callees = calleesOf(removed.id);
    const flows = flowsOf(removed.id);
    if (callers.length + callees.length + flows.length === 0) continue;
    impacts.push({
      kind: 'node_removed',
      subject_id: removed.id,
      subject_kind: removed.kind,
      subject_name: removed.name,
      domains: domainsForNode(removed.id),
      detail: `removed node referenced in baseline by ${callers.length} caller(s), ${callees.length} callee(s), ${flows.length} flow(s)`,
      callers,
      callees,
      flows,
    });
  }

  // 2. entrypoint_removed & 4. tier_or_layer_changed on surviving nodes
  for (const id of [...baseNodes.keys()].sort(compareText)) {
    if (!targetNodes.has(id)) continue;
    const beforeNode = baseNodes.get(id)!;
    const afterNode = targetNodes.get(id)!;
    const nodeKind = recordString(afterNode, 'kind') || recordString(beforeNode, 'kind') || 'unknown';
    const nodeName = recordString(afterNode, 'name') || recordString(beforeNode, 'name') || id;

    const beforeEps = extractEntrypoints(beforeNode);
    const afterEps = extractEntrypoints(afterNode);
    const afterEpMap = new Map(afterEps.map((ep) => [ep.id, new Set(ep.symbols)]));
    const lostEntrypoints: string[] = [];
    const lostSymbols: string[] = [];
    for (const ep of beforeEps) {
      const targetSymbols = afterEpMap.get(ep.id);
      if (!targetSymbols) {
        lostEntrypoints.push(ep.id);
        continue;
      }
      for (const sym of ep.symbols) {
        if (!targetSymbols.has(sym)) lostSymbols.push(`${ep.id}#${sym}`);
      }
    }
    if (lostEntrypoints.length > 0 || lostSymbols.length > 0) {
      const parts: string[] = [];
      if (lostEntrypoints.length > 0) parts.push(`removed entrypoints: ${lostEntrypoints.join(', ')}`);
      if (lostSymbols.length > 0) parts.push(`removed symbols: ${lostSymbols.join(', ')}`);
      impacts.push({
        kind: 'entrypoint_removed',
        subject_id: id,
        subject_kind: nodeKind,
        subject_name: nodeName,
        domains: domainsForNode(id),
        detail: parts.join('; '),
        callers: callersOf(id),
        callees: [],
        flows: flowsOf(id),
      });
    }

    const beforeLayer = nodeFieldValue(beforeNode, 'layer');
    const afterLayer = nodeFieldValue(afterNode, 'layer');
    const beforeTier = nodeFieldValue(beforeNode, 'extensions.harnessTier');
    const afterTier = nodeFieldValue(afterNode, 'extensions.harnessTier');
    const layerChanged = canonicalValue(beforeLayer) !== canonicalValue(afterLayer);
    const tierChanged = canonicalValue(beforeTier) !== canonicalValue(afterTier);
    if (layerChanged || tierChanged) {
      const parts: string[] = [];
      if (layerChanged) parts.push(`layer ${String(beforeLayer ?? 'none')} -> ${String(afterLayer ?? 'none')}`);
      if (tierChanged) parts.push(`harnessTier ${String(beforeTier ?? 'none')} -> ${String(afterTier ?? 'none')}`);
      impacts.push({
        kind: 'tier_or_layer_changed',
        subject_id: id,
        subject_kind: nodeKind,
        subject_name: nodeName,
        domains: domainsForNode(id),
        detail: parts.join('; '),
        callers: callersOf(id),
        callees: calleesOf(id),
        flows: [],
      });
    }
  }

  // 3. relation_removed: both source and target still exist in target
  for (const relId of relationsRemoved) {
    const rel = baseRelations.get(relId)!;
    const src = recordString(rel, 'source');
    const tgt = recordString(rel, 'target');
    if (!targetNodes.has(src) || !targetNodes.has(tgt)) continue;
    const relKind = recordString(rel, 'kind') || 'relation';
    const domainSet = new Set<string>([...domainsForNode(src), ...domainsForNode(tgt)]);
    impacts.push({
      kind: 'relation_removed',
      subject_id: relId,
      subject_kind: 'relation',
      subject_name: `${src} -> ${tgt}`,
      domains: [...domainSet].sort(compareText),
      detail: `removed ${relKind} relation between surviving nodes ${src} -> ${tgt}`,
      callers: [partyRefFromNode(src, baseNodes.get(src))],
      callees: [partyRefFromNode(tgt, baseNodes.get(tgt))],
      flows: [],
    });
  }

  const kindOrder = (kind: SnapshotImpactKind): number => SNAPSHOT_IMPACT_KINDS.indexOf(kind);
  impacts.sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || compareText(a.subject_id, b.subject_id));

  // Archimap refresh assessment
  const affectedSet = new Set<ArchimapBoard>();
  const reasons: string[] = [];

  const overviewFieldSet = new Set(['parent', 'layer', 'name', 'status']);
  const overviewChangedNodes = nodesChanged.filter((change) => change.fields.some((f) => overviewFieldSet.has(f.field)));
  if (layersChanged || nodesAdded.length > 0 || nodesRemoved.length > 0 || overviewChangedNodes.length > 0) {
    affectedSet.add('overview');
    const parts: string[] = [];
    if (layersChanged) parts.push('layers changed');
    if (nodesAdded.length > 0) parts.push(`${nodesAdded.length} node(s) added`);
    if (nodesRemoved.length > 0) parts.push(`${nodesRemoved.length} node(s) removed`);
    if (overviewChangedNodes.length > 0) parts.push(`${overviewChangedNodes.length} node(s) changed parent/layer/name/status`);
    reasons.push(`overview: ${parts.join(', ')}`);
  }

  const depFieldSet = new Set(['source.include', 'source.exclude']);
  const depChangedNodes = nodesChanged.filter((change) => change.fields.some((f) => depFieldSet.has(f.field)));
  if (relationsAdded.length > 0 || relationsRemoved.length > 0 || relationsChanged.length > 0 || depChangedNodes.length > 0) {
    affectedSet.add('dependencies');
    const parts: string[] = [];
    if (relationsAdded.length > 0) parts.push(`${relationsAdded.length} relation(s) added`);
    if (relationsRemoved.length > 0) parts.push(`${relationsRemoved.length} relation(s) removed`);
    if (relationsChanged.length > 0) parts.push(`${relationsChanged.length} relation(s) changed`);
    if (depChangedNodes.length > 0) parts.push(`${depChangedNodes.length} node(s) changed source include/exclude`);
    reasons.push(`dependencies: ${parts.join(', ')}`);
  }

  if (flowsAdded.length > 0 || flowsRemoved.length > 0 || flowsChanged.length > 0) {
    affectedSet.add('sequences');
    const parts: string[] = [];
    if (flowsAdded.length > 0) parts.push(`${flowsAdded.length} flow(s) added`);
    if (flowsRemoved.length > 0) parts.push(`${flowsRemoved.length} flow(s) removed`);
    if (flowsChanged.length > 0) parts.push(`${flowsChanged.length} flow(s) changed`);
    reasons.push(`sequences: ${parts.join(', ')}`);
  }

  const behaviorChangedNodes = nodesChanged.filter((change) =>
    change.fields.some((f) => f.field === 'extensions.behaviorSpecs'));
  const behaviorAddedNodes = nodesAdded.filter((n) => hasBehaviorSpecs(targetNodes.get(n.id)!));
  const behaviorRemovedNodes = nodesRemoved.filter((n) => hasBehaviorSpecs(baseNodes.get(n.id)!));
  if (behaviorChangedNodes.length > 0 || behaviorAddedNodes.length > 0 || behaviorRemovedNodes.length > 0) {
    affectedSet.add('behavior');
    const count = behaviorChangedNodes.length + behaviorAddedNodes.length + behaviorRemovedNodes.length;
    reasons.push(`behavior: ${count} node(s) changed extensions.behaviorSpecs`);
  }

  const affectedBoards = ARCHIMAP_BOARDS.filter((board) => affectedSet.has(board));

  const hasChanges =
    layersChanged
    || nodesAdded.length > 0
    || nodesRemoved.length > 0
    || nodesChanged.length > 0
    || relationsAdded.length > 0
    || relationsRemoved.length > 0
    || relationsChanged.length > 0
    || flowsAdded.length > 0
    || flowsRemoved.length > 0
    || flowsChanged.length > 0
    || decisionsAdded.length > 0
    || decisionsRemoved.length > 0
    || decisionsChanged.length > 0;

  return {
    schema_version: ARCH_SNAPSHOT_DIFF_SCHEMA,
    baseline: snapshotMetadata(baseline),
    target: snapshotMetadata(target),
    layers: { before: baseLayers, after: targetLayers, changed: layersChanged },
    nodes: { added: nodesAdded, removed: nodesRemoved, changed: nodesChanged },
    relations: { added: relationsAdded, removed: relationsRemoved, changed: relationsChanged },
    flows: { added: flowsAdded, removed: flowsRemoved, changed: flowsChanged },
    decisions: { added: decisionsAdded, removed: decisionsRemoved, changed: decisionsChanged },
    impacts,
    archimap_refresh: {
      required: affectedBoards.length > 0,
      affected_boards: affectedBoards,
      reasons,
    },
    summary: {
      has_changes: hasChanges,
      nodes_added: nodesAdded.length,
      nodes_removed: nodesRemoved.length,
      nodes_changed: nodesChanged.length,
      relations_added: relationsAdded.length,
      relations_removed: relationsRemoved.length,
      relations_changed: relationsChanged.length,
      flows_added: flowsAdded.length,
      flows_removed: flowsRemoved.length,
      flows_changed: flowsChanged.length,
      decisions_added: decisionsAdded.length,
      decisions_removed: decisionsRemoved.length,
      decisions_changed: decisionsChanged.length,
      impacts: impacts.length,
    },
  };
}

/** Human-readable text projection of an ArchitectureSnapshotDiffV1 report. */
export function formatArchitectureSnapshotDiffText(diff: ArchitectureSnapshotDiffV1): string {
  const baseLabel = `${diff.baseline.source}:${diff.baseline.commit.slice(0, 12)}`;
  const targetLabel = `${diff.target.source}:${diff.target.commit.slice(0, 12)}`;
  const lines: string[] = [
    `architecture snapshot diff: ${baseLabel} -> ${targetLabel}`,
    `nodes: +${diff.summary.nodes_added} -${diff.summary.nodes_removed} ~${diff.summary.nodes_changed}`,
    `relations: +${diff.summary.relations_added} -${diff.summary.relations_removed} ~${diff.summary.relations_changed}`,
    `flows: +${diff.summary.flows_added} -${diff.summary.flows_removed} ~${diff.summary.flows_changed}`,
    `decisions: +${diff.summary.decisions_added} -${diff.summary.decisions_removed} ~${diff.summary.decisions_changed}`,
  ];
  if (diff.layers.changed) {
    lines.push(`layers: [${diff.layers.before.join(', ')}] -> [${diff.layers.after.join(', ')}]`);
  }
  if (diff.nodes.added.length > 0) {
    lines.push(`added nodes: ${diff.nodes.added.map((n) => n.id).join(', ')}`);
  }
  if (diff.nodes.removed.length > 0) {
    lines.push(`removed nodes: ${diff.nodes.removed.map((n) => n.id).join(', ')}`);
  }
  if (diff.nodes.changed.length > 0) {
    lines.push('changed nodes:');
    for (const node of diff.nodes.changed) {
      lines.push(`  ${node.id}: ${node.fields.map((f) => f.field).join(', ')}`);
    }
  }
  if (diff.impacts.length > 0) {
    lines.push(`baseline consumer impacts (${diff.impacts.length}):`);
    for (const impact of diff.impacts) {
      const refs: string[] = [];
      if (impact.callers.length > 0) refs.push(`callers=[${impact.callers.map((c) => c.id).join(', ')}]`);
      if (impact.callees.length > 0) refs.push(`callees=[${impact.callees.map((c) => c.id).join(', ')}]`);
      if (impact.flows.length > 0) refs.push(`flows=[${impact.flows.join(', ')}]`);
      lines.push(`  [${impact.kind}] ${impact.subject_id}: ${impact.detail}${refs.length > 0 ? ` (${refs.join('; ')})` : ''}`);
    }
  } else {
    lines.push('baseline consumer impacts (0): none');
  }
  if (diff.archimap_refresh.required) {
    lines.push(`archimap refresh: required (${diff.archimap_refresh.affected_boards.join(', ')})`);
    for (const reason of diff.archimap_refresh.reasons) lines.push(`  - ${reason}`);
  } else {
    lines.push('archimap refresh: not required');
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Declarative Architecture Fitness Engine
// ---------------------------------------------------------------------------

export const ARCH_FITNESS_POLICY_SCHEMA = 'repo-harness.fitness-policy/v1' as const;
export const ARCH_FITNESS_REPORT_SCHEMA = 'repo-harness.fitness-report/v1' as const;

export type FitnessSeverity = 'error' | 'warning';
export type FitnessRuleStatus = 'pass' | 'findings' | 'unavailable';

export const FITNESS_NODE_REQUIRED_FIELDS = [
  'summary',
  'responsibilities',
  'verification',
  'entrypoints',
  'section3',
  'harnessTier',
  'harnessContract',
] as const;
export type FitnessNodeRequiredField = (typeof FITNESS_NODE_REQUIRED_FIELDS)[number];

export interface FitnessRuleBaseV1 {
  readonly id: string;
  readonly name: string;
  readonly severity: FitnessSeverity;
  readonly suggestion?: string;
}

export interface NodeFieldRequiredRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'node-field-required';
  readonly field: FitnessNodeRequiredField;
  readonly nodeKinds?: readonly string[];
  readonly statuses?: readonly string[];
  readonly domains?: readonly string[];
  readonly idPrefix?: string;
  readonly exempt?: readonly string[];
}

export interface CapabilityHasFlowRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'capability-has-flow';
  readonly statuses?: readonly string[];
  readonly domains?: readonly string[];
  readonly exempt?: readonly string[];
}

export interface DecisionAppliesToValidRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'decision-applies-to-valid';
  readonly statuses?: readonly string[];
  readonly allowedTargets?: readonly string[];
}

export interface RelationFanLimitRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'relation-fan-limit';
  readonly nodeKinds?: readonly string[];
  readonly maxInDegree?: number;
  readonly maxOutDegree?: number;
  readonly exempt?: readonly string[];
}

export interface ForbiddenMeasureEdgeV1 {
  readonly from: string;
  readonly to: string;
}

export interface MeasureBudgetRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'measure-budget';
  readonly maxModuleLoc?: number;
  readonly maxUnresolvedImports?: number;
  readonly maxOverlaps?: number;
  readonly maxUncoveredNodes?: number;
  readonly maxUndocumentedNodes?: number;
  readonly forbiddenEdges?: readonly ForbiddenMeasureEdgeV1[];
}

export interface DiffImpactGuardRuleV1 extends FitnessRuleBaseV1 {
  readonly kind: 'diff-impact-guard';
  readonly impactKinds: readonly SnapshotImpactKind[];
  readonly domains?: readonly string[];
  readonly idPrefix?: string;
  readonly exempt?: readonly string[];
}

export type FitnessRuleV1 =
  | NodeFieldRequiredRuleV1
  | CapabilityHasFlowRuleV1
  | DecisionAppliesToValidRuleV1
  | RelationFanLimitRuleV1
  | MeasureBudgetRuleV1
  | DiffImpactGuardRuleV1;

export interface FitnessPolicyV1 {
  readonly schemaVersion: typeof ARCH_FITNESS_POLICY_SCHEMA;
  readonly name?: string;
  readonly description?: string;
  readonly rules: readonly FitnessRuleV1[];
}

export interface ArchimapMeasureModuleV1 {
  readonly id: string;
  readonly files: number;
  readonly loc: number;
  readonly self: number;
}

export interface ArchimapMeasureEdgeV1 {
  readonly from: string;
  readonly to: string;
  readonly value: number;
}

export interface ArchimapMeasureFactsV1 {
  readonly schema: 'archimap-measure/v1';
  readonly head: string;
  readonly modules: readonly ArchimapMeasureModuleV1[];
  readonly edges: readonly ArchimapMeasureEdgeV1[];
  readonly unresolved: { readonly count: number; readonly examples: readonly string[] };
  readonly overlaps: { readonly total: number; readonly examples: readonly unknown[] };
  readonly model: {
    readonly uncoveredNodes: readonly string[];
    readonly unknownNodes: readonly string[];
    readonly duplicateNodes: readonly string[];
    readonly undocumentedNodes: readonly string[];
  };
}

export interface FitnessViolationV1 {
  readonly rule_id: string;
  readonly severity: FitnessSeverity;
  readonly subject_id: string;
  readonly message: string;
  readonly suggestion?: string;
}

export interface FitnessRuleResultV1 {
  readonly id: string;
  readonly name: string;
  readonly kind: FitnessRuleV1['kind'];
  readonly severity: FitnessSeverity;
  readonly status: FitnessRuleStatus;
  readonly count: number;
  readonly violations: readonly FitnessViolationV1[];
  readonly unavailable_reason?: string;
}

export interface FitnessReportSummaryV1 {
  readonly total_rules: number;
  readonly passed: number;
  readonly findings: number;
  readonly error_findings: number;
  readonly warning_findings: number;
  readonly unavailable: number;
  readonly total_violations: number;
  readonly error_violations: number;
  readonly warning_violations: number;
}

export interface FitnessReportV1 {
  readonly schema_version: typeof ARCH_FITNESS_REPORT_SCHEMA;
  readonly policy_source: string;
  readonly snapshot: SnapshotRefMetadataV1;
  readonly verdict: ArchVerifyVerdict;
  readonly summary: FitnessReportSummaryV1;
  readonly rules: readonly FitnessRuleResultV1[];
}

export class FitnessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'FitnessError';
    this.code = code;
  }
}

export const STANDARD_FITNESS_POLICY: FitnessPolicyV1 = Object.freeze({
  schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
  name: 'standard',
  description: 'Safe model-only architecture fitness rules.',
  rules: Object.freeze([
    Object.freeze({
      id: 'active-capabilities-have-responsibilities',
      name: 'Active capabilities declare responsibilities',
      kind: 'node-field-required' as const,
      severity: 'error' as const,
      field: 'responsibilities' as const,
      nodeKinds: Object.freeze(['capability']),
      statuses: Object.freeze(['active']),
      suggestion: 'Add at least one responsibility entry to the capability node YAML.',
    }),
    Object.freeze({
      id: 'active-capabilities-have-flows',
      name: 'Active capabilities declare an architecture flow or explicit not-applicable rationale',
      kind: 'capability-has-flow' as const,
      severity: 'error' as const,
      statuses: Object.freeze(['active']),
      suggestion: 'Add a required flow or a not-applicable flow with rationale under .archcontext/model/flows/.',
    }),
    Object.freeze({
      id: 'decisions-reference-known-nodes',
      name: 'Architecture decisions reference existing model nodes',
      kind: 'decision-applies-to-valid' as const,
      severity: 'error' as const,
      suggestion: 'Update decision appliesTo entries to reference existing node IDs.',
    }),
    Object.freeze({
      id: 'capability-fan-out-warning',
      name: 'Capability outgoing relation fan-out stays within 12',
      kind: 'relation-fan-limit' as const,
      severity: 'warning' as const,
      nodeKinds: Object.freeze(['capability']),
      maxOutDegree: 12,
      suggestion: 'Review whether this capability coordinates too many outgoing dependencies.',
    }),
  ]),
});

const FITNESS_SEVERITIES: ReadonlySet<string> = new Set(['error', 'warning']);
const FITNESS_NODE_FIELDS_SET: ReadonlySet<string> = new Set(FITNESS_NODE_REQUIRED_FIELDS);
const IMPACT_KINDS_SET: ReadonlySet<string> = new Set(SNAPSHOT_IMPACT_KINDS);
const TOP_LEVEL_POLICY_KEYS: ReadonlySet<string> = new Set(['schemaVersion', 'name', 'description', 'rules']);

const RULE_ALLOWED_KEYS: Readonly<Record<FitnessRuleV1['kind'], ReadonlySet<string>>> = {
  'node-field-required': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'field', 'nodeKinds', 'statuses', 'domains', 'idPrefix', 'exempt']),
  'capability-has-flow': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'statuses', 'domains', 'exempt']),
  'decision-applies-to-valid': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'statuses', 'allowedTargets']),
  'relation-fan-limit': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'nodeKinds', 'maxInDegree', 'maxOutDegree', 'exempt']),
  'measure-budget': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'maxModuleLoc', 'maxUnresolvedImports', 'maxOverlaps', 'maxUncoveredNodes', 'maxUndocumentedNodes', 'forbiddenEdges']),
  'diff-impact-guard': new Set(['id', 'name', 'kind', 'severity', 'suggestion', 'impactKinds', 'domains', 'idPrefix', 'exempt']),
};

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new FitnessError('fitness_policy_invalid', `${where} has unknown key "${key}"`);
    }
  }
}

function requireNonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new FitnessError('fitness_policy_invalid', `${where} must be a non-empty string`);
  }
  return value;
}

function optionalNonEmptyString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, where);
}

function optionalStringArray(value: unknown, where: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new FitnessError('fitness_policy_invalid', `${where} must be a non-empty array of non-empty strings`);
  }
  return [...value];
}

function optionalNonNegativeInt(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new FitnessError('fitness_policy_invalid', `${where} must be a non-negative integer`);
  }
  return value;
}

function parseForbiddenEdges(value: unknown, where: string): readonly ForbiddenMeasureEdgeV1[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new FitnessError('fitness_policy_invalid', `${where} must be a non-empty array of { from, to } objects`);
  }
  const edgeKeys = new Set(['from', 'to']);
  return value.map((entry, idx) => {
    const entryWhere = `${where}[${idx}]`;
    if (!isRecord(entry)) {
      throw new FitnessError('fitness_policy_invalid', `${entryWhere} must be an object`);
    }
    assertAllowedKeys(entry, edgeKeys, entryWhere);
    return {
      from: requireNonEmptyString(entry.from, `${entryWhere}.from`),
      to: requireNonEmptyString(entry.to, `${entryWhere}.to`),
    };
  });
}

/** Strictly parses and validates a declarative architecture fitness policy. Fails closed on any schema violation. */
export function parseFitnessPolicy(raw: unknown): FitnessPolicyV1 {
  if (!isRecord(raw)) {
    throw new FitnessError('fitness_policy_invalid', 'policy document must be an object');
  }
  assertAllowedKeys(raw, TOP_LEVEL_POLICY_KEYS, 'policy');
  if (raw.schemaVersion !== ARCH_FITNESS_POLICY_SCHEMA) {
    throw new FitnessError(
      'fitness_policy_invalid',
      `schemaVersion must be "${ARCH_FITNESS_POLICY_SCHEMA}", got ${JSON.stringify(raw.schemaVersion)}`,
    );
  }
  const name = optionalNonEmptyString(raw.name, 'policy.name');
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new FitnessError('fitness_policy_invalid', 'policy.description must be a string');
  }
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    throw new FitnessError('fitness_policy_invalid', 'policy.rules must be a non-empty array');
  }

  const seenIds = new Set<string>();
  const rules: FitnessRuleV1[] = [];

  for (let index = 0; index < raw.rules.length; index++) {
    const entry = raw.rules[index];
    const where = `policy.rules[${index}]`;
    if (!isRecord(entry)) {
      throw new FitnessError('fitness_policy_invalid', `${where} must be an object`);
    }
    const id = requireNonEmptyString(entry.id, `${where}.id`);
    if (seenIds.has(id)) {
      throw new FitnessError('fitness_policy_invalid', `duplicate rule id "${id}"`);
    }
    seenIds.add(id);

    const ruleName = requireNonEmptyString(entry.name, `${where}.name`);
    if (typeof entry.severity !== 'string' || !FITNESS_SEVERITIES.has(entry.severity)) {
      throw new FitnessError('fitness_policy_invalid', `${where}.severity must be "error" or "warning"`);
    }
    const severity = entry.severity as FitnessSeverity;
    const suggestion = optionalNonEmptyString(entry.suggestion, `${where}.suggestion`);
    const kind = entry.kind;
    if (typeof kind !== 'string' || !(kind in RULE_ALLOWED_KEYS)) {
      throw new FitnessError('fitness_policy_invalid', `${where}.kind is unsupported: ${JSON.stringify(kind)}`);
    }
    const typedKind = kind as FitnessRuleV1['kind'];
    assertAllowedKeys(entry, RULE_ALLOWED_KEYS[typedKind], `${where} (${id})`);

    const base: FitnessRuleBaseV1 = {
      id,
      name: ruleName,
      severity,
      ...(suggestion === undefined ? {} : { suggestion }),
    };

    switch (typedKind) {
      case 'node-field-required': {
        if (typeof entry.field !== 'string' || !FITNESS_NODE_FIELDS_SET.has(entry.field)) {
          throw new FitnessError(
            'fitness_policy_invalid',
            `${where}.field must be one of: ${FITNESS_NODE_REQUIRED_FIELDS.join(', ')}`,
          );
        }
        const nodeKinds = optionalStringArray(entry.nodeKinds, `${where}.nodeKinds`);
        const statuses = optionalStringArray(entry.statuses, `${where}.statuses`);
        const domains = optionalStringArray(entry.domains, `${where}.domains`);
        const idPrefix = optionalNonEmptyString(entry.idPrefix, `${where}.idPrefix`);
        const exempt = optionalStringArray(entry.exempt, `${where}.exempt`);
        rules.push({
          ...base,
          kind: 'node-field-required',
          field: entry.field as FitnessNodeRequiredField,
          ...(nodeKinds === undefined ? {} : { nodeKinds }),
          ...(statuses === undefined ? {} : { statuses }),
          ...(domains === undefined ? {} : { domains }),
          ...(idPrefix === undefined ? {} : { idPrefix }),
          ...(exempt === undefined ? {} : { exempt }),
        });
        break;
      }
      case 'capability-has-flow': {
        const statuses = optionalStringArray(entry.statuses, `${where}.statuses`);
        const domains = optionalStringArray(entry.domains, `${where}.domains`);
        const exempt = optionalStringArray(entry.exempt, `${where}.exempt`);
        rules.push({
          ...base,
          kind: 'capability-has-flow',
          ...(statuses === undefined ? {} : { statuses }),
          ...(domains === undefined ? {} : { domains }),
          ...(exempt === undefined ? {} : { exempt }),
        });
        break;
      }
      case 'decision-applies-to-valid': {
        const statuses = optionalStringArray(entry.statuses, `${where}.statuses`);
        const allowedTargets = optionalStringArray(entry.allowedTargets, `${where}.allowedTargets`);
        rules.push({
          ...base,
          kind: 'decision-applies-to-valid',
          ...(statuses === undefined ? {} : { statuses }),
          ...(allowedTargets === undefined ? {} : { allowedTargets }),
        });
        break;
      }
      case 'relation-fan-limit': {
        const nodeKinds = optionalStringArray(entry.nodeKinds, `${where}.nodeKinds`);
        const maxInDegree = optionalNonNegativeInt(entry.maxInDegree, `${where}.maxInDegree`);
        const maxOutDegree = optionalNonNegativeInt(entry.maxOutDegree, `${where}.maxOutDegree`);
        const exempt = optionalStringArray(entry.exempt, `${where}.exempt`);
        if (maxInDegree === undefined && maxOutDegree === undefined) {
          throw new FitnessError('fitness_policy_invalid', `${where} must specify maxInDegree and/or maxOutDegree`);
        }
        rules.push({
          ...base,
          kind: 'relation-fan-limit',
          ...(nodeKinds === undefined ? {} : { nodeKinds }),
          ...(maxInDegree === undefined ? {} : { maxInDegree }),
          ...(maxOutDegree === undefined ? {} : { maxOutDegree }),
          ...(exempt === undefined ? {} : { exempt }),
        });
        break;
      }
      case 'measure-budget': {
        const maxModuleLoc = optionalNonNegativeInt(entry.maxModuleLoc, `${where}.maxModuleLoc`);
        const maxUnresolvedImports = optionalNonNegativeInt(entry.maxUnresolvedImports, `${where}.maxUnresolvedImports`);
        const maxOverlaps = optionalNonNegativeInt(entry.maxOverlaps, `${where}.maxOverlaps`);
        const maxUncoveredNodes = optionalNonNegativeInt(entry.maxUncoveredNodes, `${where}.maxUncoveredNodes`);
        const maxUndocumentedNodes = optionalNonNegativeInt(entry.maxUndocumentedNodes, `${where}.maxUndocumentedNodes`);
        const forbiddenEdges = parseForbiddenEdges(entry.forbiddenEdges, `${where}.forbiddenEdges`);
        if (
          maxModuleLoc === undefined
          && maxUnresolvedImports === undefined
          && maxOverlaps === undefined
          && maxUncoveredNodes === undefined
          && maxUndocumentedNodes === undefined
          && forbiddenEdges === undefined
        ) {
          throw new FitnessError('fitness_policy_invalid', `${where} must specify at least one measure budget constraint`);
        }
        rules.push({
          ...base,
          kind: 'measure-budget',
          ...(maxModuleLoc === undefined ? {} : { maxModuleLoc }),
          ...(maxUnresolvedImports === undefined ? {} : { maxUnresolvedImports }),
          ...(maxOverlaps === undefined ? {} : { maxOverlaps }),
          ...(maxUncoveredNodes === undefined ? {} : { maxUncoveredNodes }),
          ...(maxUndocumentedNodes === undefined ? {} : { maxUndocumentedNodes }),
          ...(forbiddenEdges === undefined ? {} : { forbiddenEdges }),
        });
        break;
      }
      case 'diff-impact-guard': {
        if (
          !Array.isArray(entry.impactKinds)
          || entry.impactKinds.length === 0
          || entry.impactKinds.some((k) => typeof k !== 'string' || !IMPACT_KINDS_SET.has(k))
        ) {
          throw new FitnessError(
            'fitness_policy_invalid',
            `${where}.impactKinds must be a non-empty array of: ${SNAPSHOT_IMPACT_KINDS.join(', ')}`,
          );
        }
        const domains = optionalStringArray(entry.domains, `${where}.domains`);
        const idPrefix = optionalNonEmptyString(entry.idPrefix, `${where}.idPrefix`);
        const exempt = optionalStringArray(entry.exempt, `${where}.exempt`);
        rules.push({
          ...base,
          kind: 'diff-impact-guard',
          impactKinds: [...entry.impactKinds] as SnapshotImpactKind[],
          ...(domains === undefined ? {} : { domains }),
          ...(idPrefix === undefined ? {} : { idPrefix }),
          ...(exempt === undefined ? {} : { exempt }),
        });
        break;
      }
    }
  }

  return {
    schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
    ...(name === undefined ? {} : { name }),
    ...(raw.description === undefined ? {} : { description: raw.description }),
    rules,
  };
}

function assertMeasureNonNegativeInt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new FitnessError('fitness_measure_invalid', `${where} must be a non-negative integer`);
  }
  return value;
}

function assertMeasureStringList(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new FitnessError('fitness_measure_invalid', `${where} must be an array of strings`);
  }
  return [...value];
}

/** Strictly validates an `archimap-measure/v1` JSON report produced by measure.ts. */
export function parseArchimapMeasureReport(raw: unknown): ArchimapMeasureFactsV1 {
  if (!isRecord(raw)) {
    throw new FitnessError('fitness_measure_invalid', 'measure report must be a JSON object');
  }
  if (raw.schema !== 'archimap-measure/v1') {
    throw new FitnessError('fitness_measure_invalid', `schema must be "archimap-measure/v1", got ${JSON.stringify(raw.schema)}`);
  }
  if (typeof raw.head !== 'string' || raw.head.trim() === '') {
    throw new FitnessError('fitness_measure_invalid', 'measure.head must be a non-empty string');
  }
  if (!Array.isArray(raw.modules)) {
    throw new FitnessError('fitness_measure_invalid', 'measure.modules must be an array');
  }
  const modules: ArchimapMeasureModuleV1[] = raw.modules.map((entry, idx) => {
    const where = `measure.modules[${idx}]`;
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.trim() === '') {
      throw new FitnessError('fitness_measure_invalid', `${where}.id must be a non-empty string`);
    }
    return {
      id: entry.id,
      files: assertMeasureNonNegativeInt(entry.files, `${where}.files`),
      loc: assertMeasureNonNegativeInt(entry.loc, `${where}.loc`),
      self: assertMeasureNonNegativeInt(entry.self, `${where}.self`),
    };
  });

  if (!Array.isArray(raw.edges)) {
    throw new FitnessError('fitness_measure_invalid', 'measure.edges must be an array');
  }
  const edges: ArchimapMeasureEdgeV1[] = raw.edges.map((entry, idx) => {
    const where = `measure.edges[${idx}]`;
    if (!isRecord(entry) || typeof entry.from !== 'string' || entry.from === '' || typeof entry.to !== 'string' || entry.to === '') {
      throw new FitnessError('fitness_measure_invalid', `${where} must have non-empty "from" and "to" strings`);
    }
    return {
      from: entry.from,
      to: entry.to,
      value: assertMeasureNonNegativeInt(entry.value, `${where}.value`),
    };
  });

  if (!isRecord(raw.unresolved)) {
    throw new FitnessError('fitness_measure_invalid', 'measure.unresolved must be an object');
  }
  const unresolved = {
    count: assertMeasureNonNegativeInt(raw.unresolved.count, 'measure.unresolved.count'),
    examples: assertMeasureStringList(raw.unresolved.examples, 'measure.unresolved.examples'),
  };

  if (!isRecord(raw.overlaps) || !Array.isArray(raw.overlaps.examples)) {
    throw new FitnessError('fitness_measure_invalid', 'measure.overlaps must be an object with total and examples');
  }
  const overlaps = {
    total: assertMeasureNonNegativeInt(raw.overlaps.total, 'measure.overlaps.total'),
    examples: [...raw.overlaps.examples],
  };

  if (!isRecord(raw.model)) {
    throw new FitnessError('fitness_measure_invalid', 'measure.model must be an object');
  }
  const model = {
    uncoveredNodes: assertMeasureStringList(raw.model.uncoveredNodes, 'measure.model.uncoveredNodes'),
    unknownNodes: assertMeasureStringList(raw.model.unknownNodes, 'measure.model.unknownNodes'),
    duplicateNodes: assertMeasureStringList(raw.model.duplicateNodes, 'measure.model.duplicateNodes'),
    undocumentedNodes: assertMeasureStringList(raw.model.undocumentedNodes, 'measure.model.undocumentedNodes'),
  };

  return {
    schema: 'archimap-measure/v1',
    head: raw.head,
    modules,
    edges,
    unresolved,
    overlaps,
    model,
  };
}

export interface FitnessEvaluationInput {
  readonly context: NativeContextExportV1;
  readonly policy: FitnessPolicyV1;
  readonly policySource: string;
  readonly measure?: ArchimapMeasureFactsV1;
  readonly diff?: ArchitectureSnapshotDiffV1;
}

function nodeHasRequiredField(
  node: NativeModelRecord,
  field: FitnessNodeRequiredField,
  context: NativeContextExportV1,
): boolean {
  const nodeId = recordString(node, 'id');
  switch (field) {
    case 'summary':
      return typeof node.summary === 'string' && node.summary.trim().length > 0;
    case 'responsibilities':
      return Array.isArray(node.responsibilities)
        && node.responsibilities.some((item) => typeof item === 'string' && item.trim().length > 0);
    case 'verification': {
      const extVerif = isRecord(node.extensions) ? node.extensions.verification : undefined;
      if (Array.isArray(extVerif) && extVerif.some((item) => typeof item === 'string' && item.trim().length > 0)) {
        return true;
      }
      const profile = context.capabilityProfiles.find((p) => p.nodeId === nodeId);
      return Array.isArray(profile?.verification)
        && profile.verification.some((item) => typeof item === 'string' && item.trim().length > 0);
    }
    case 'entrypoints':
      return isRecord(node.source) && Array.isArray(node.source.entrypoints) && node.source.entrypoints.length > 0;
    case 'section3': {
      const profile = context.capabilityProfiles.find((p) => p.nodeId === nodeId);
      const doc = context.documents.find(
        (d) => d.capabilityNodeIds.includes(nodeId) || (profile !== undefined && d.path === profile.modulePath),
      );
      return doc !== undefined
        && doc.section3.state === 'present'
        && typeof doc.section3.body === 'string'
        && doc.section3.body.trim().length > 0;
    }
    case 'harnessTier':
      return isRecord(node.extensions)
        && typeof node.extensions.harnessTier === 'string'
        && node.extensions.harnessTier.trim().length > 0;
    case 'harnessContract':
      return isRecord(node.extensions)
        && typeof node.extensions.harnessContract === 'string'
        && node.extensions.harnessContract.trim().length > 0;
  }
}

function makeViolation(rule: FitnessRuleBaseV1, subjectId: string, message: string): FitnessViolationV1 {
  return {
    rule_id: rule.id,
    severity: rule.severity,
    subject_id: subjectId,
    message,
    ...(rule.suggestion === undefined ? {} : { suggestion: rule.suggestion }),
  };
}

function sortViolations(violations: FitnessViolationV1[]): FitnessViolationV1[] {
  return violations.sort(
    (a, b) => compareText(a.subject_id, b.subject_id) || compareText(a.message, b.message),
  );
}

/** Evaluates a validated FitnessPolicyV1 against a NativeContextExportV1 and optional measure/diff facts. */
export function evaluateArchitectureFitness(input: FitnessEvaluationInput): FitnessReportV1 {
  const { context, policy, policySource, measure, diff } = input;
  if (measure !== undefined && measure.head !== undefined) {
    const targetCommit = context.snapshot.source === 'ref' ? context.snapshot.commitSha : context.snapshot.headSha;
    if (measure.head !== targetCommit) {
      throw new FitnessError(
        'fitness_measure_commit_mismatch',
        `measure report head ${measure.head} does not match target snapshot commit ${targetCommit}`,
      );
    }
  }
  const domainMap = buildDomainLookup(context);
  const nodeIds = new Set(context.model.nodes.map((node) => recordString(node, 'id')).filter(Boolean));
  const sortedNodes = [...context.model.nodes].sort((a, b) => compareText(recordString(a, 'id'), recordString(b, 'id')));

  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const rel of context.model.relations) {
    const src = recordString(rel, 'source');
    const tgt = recordString(rel, 'target');
    if (src) outDegree.set(src, (outDegree.get(src) ?? 0) + 1);
    if (tgt) inDegree.set(tgt, (inDegree.get(tgt) ?? 0) + 1);
  }

  const ruleResults: FitnessRuleResultV1[] = [];

  for (const rule of policy.rules) {
    if (rule.kind === 'measure-budget' && measure === undefined) {
      ruleResults.push({
        id: rule.id,
        name: rule.name,
        kind: rule.kind,
        severity: rule.severity,
        status: 'unavailable',
        count: 0,
        violations: [],
        unavailable_reason: 'measure report not provided (pass --measure <file>)',
      });
      continue;
    }
    if (rule.kind === 'diff-impact-guard' && diff === undefined) {
      ruleResults.push({
        id: rule.id,
        name: rule.name,
        kind: rule.kind,
        severity: rule.severity,
        status: 'unavailable',
        count: 0,
        violations: [],
        unavailable_reason: 'snapshot diff not provided (pass --base <ref>)',
      });
      continue;
    }

    const violations: FitnessViolationV1[] = [];

    switch (rule.kind) {
      case 'node-field-required': {
        const exemptSet = new Set(rule.exempt ?? []);
        for (const node of sortedNodes) {
          const id = recordString(node, 'id');
          if (!id || exemptSet.has(id)) continue;
          if (rule.nodeKinds && !rule.nodeKinds.includes(recordString(node, 'kind'))) continue;
          if (rule.statuses && !rule.statuses.includes(recordString(node, 'status'))) continue;
          if (rule.domains) {
            const domain = domainMap.get(id);
            if (!domain || !rule.domains.includes(domain)) continue;
          }
          if (rule.idPrefix && !id.startsWith(rule.idPrefix)) continue;
          if (!nodeHasRequiredField(node, rule.field, context)) {
            violations.push(makeViolation(rule, id, `node "${id}" is missing required field "${rule.field}"`));
          }
        }
        break;
      }

      case 'capability-has-flow': {
        const exemptSet = new Set(rule.exempt ?? []);
        const coveredCapabilities = new Set<string>();
        for (const flow of context.model.flows) {
          const capId = recordString(flow, 'capabilityId');
          const applicability = recordString(flow, 'applicability');
          if (!capId) continue;
          if (applicability === 'required') {
            coveredCapabilities.add(capId);
          } else if (applicability === 'not-applicable') {
            const rationale = recordString(flow, 'rationale');
            if (rationale.trim().length > 0) coveredCapabilities.add(capId);
          }
        }
        for (const node of sortedNodes) {
          if (recordString(node, 'kind') !== 'capability') continue;
          const id = recordString(node, 'id');
          if (!id || exemptSet.has(id)) continue;
          if (rule.statuses && !rule.statuses.includes(recordString(node, 'status'))) continue;
          if (rule.domains) {
            const domain = domainMap.get(id);
            if (!domain || !rule.domains.includes(domain)) continue;
          }
          if (!coveredCapabilities.has(id)) {
            violations.push(
              makeViolation(rule, id, `capability "${id}" has no required flow or not-applicable flow with rationale`),
            );
          }
        }
        break;
      }

      case 'decision-applies-to-valid': {
        const allowed = new Set(rule.allowedTargets ?? []);
        const sortedDecisions = [...context.decisions].sort((a, b) => compareText(a.id, b.id));
        for (const decision of sortedDecisions) {
          if (rule.statuses && (decision.status === null || !rule.statuses.includes(decision.status))) continue;
          if (decision.appliesTo.length === 0) {
            violations.push(makeViolation(rule, decision.id, `decision "${decision.id}" has an empty appliesTo list`));
            continue;
          }
          const unknownTargets = [...new Set(decision.appliesTo)]
            .filter((targetId) => !nodeIds.has(targetId) && !allowed.has(targetId))
            .sort(compareText);
          for (const targetId of unknownTargets) {
            violations.push(
              makeViolation(rule, decision.id, `decision "${decision.id}" references unknown target "${targetId}"`),
            );
          }
        }
        break;
      }

      case 'relation-fan-limit': {
        const exemptSet = new Set(rule.exempt ?? []);
        for (const node of sortedNodes) {
          const id = recordString(node, 'id');
          if (!id || exemptSet.has(id)) continue;
          if (rule.nodeKinds && !rule.nodeKinds.includes(recordString(node, 'kind'))) continue;
          const incoming = inDegree.get(id) ?? 0;
          const outgoing = outDegree.get(id) ?? 0;
          if (rule.maxInDegree !== undefined && incoming > rule.maxInDegree) {
            violations.push(
              makeViolation(rule, id, `node "${id}" in-degree ${incoming} exceeds limit ${rule.maxInDegree}`),
            );
          }
          if (rule.maxOutDegree !== undefined && outgoing > rule.maxOutDegree) {
            violations.push(
              makeViolation(rule, id, `node "${id}" out-degree ${outgoing} exceeds limit ${rule.maxOutDegree}`),
            );
          }
        }
        break;
      }

      case 'measure-budget': {
        const facts = measure!;
        if (rule.maxModuleLoc !== undefined) {
          for (const mod of facts.modules) {
            if (mod.loc > rule.maxModuleLoc) {
              violations.push(
                makeViolation(rule, mod.id, `module "${mod.id}" LOC ${mod.loc} exceeds budget ${rule.maxModuleLoc}`),
              );
            }
          }
        }
        if (rule.maxUnresolvedImports !== undefined && facts.unresolved.count > rule.maxUnresolvedImports) {
          violations.push(
            makeViolation(
              rule,
              'measure.unresolved',
              `unresolved imports count ${facts.unresolved.count} exceeds budget ${rule.maxUnresolvedImports}`,
            ),
          );
        }
        if (rule.maxOverlaps !== undefined && facts.overlaps.total > rule.maxOverlaps) {
          violations.push(
            makeViolation(
              rule,
              'measure.overlaps',
              `module ownership overlaps ${facts.overlaps.total} exceeds budget ${rule.maxOverlaps}`,
            ),
          );
        }
        if (rule.maxUncoveredNodes !== undefined && facts.model.uncoveredNodes.length > rule.maxUncoveredNodes) {
          violations.push(
            makeViolation(
              rule,
              'measure.model.uncoveredNodes',
              `uncovered capability nodes ${facts.model.uncoveredNodes.length} exceeds budget ${rule.maxUncoveredNodes}`,
            ),
          );
        }
        if (rule.maxUndocumentedNodes !== undefined && facts.model.undocumentedNodes.length > rule.maxUndocumentedNodes) {
          violations.push(
            makeViolation(
              rule,
              'measure.model.undocumentedNodes',
              `undocumented capability nodes ${facts.model.undocumentedNodes.length} exceeds budget ${rule.maxUndocumentedNodes}`,
            ),
          );
        }
        if (rule.forbiddenEdges) {
          for (const forbidden of rule.forbiddenEdges) {
            const matched = facts.edges.find(
              (edge) => edge.from === forbidden.from && edge.to === forbidden.to && edge.value > 0,
            );
            if (matched) {
              violations.push(
                makeViolation(
                  rule,
                  `${forbidden.from} -> ${forbidden.to}`,
                  `forbidden import edge "${forbidden.from}" -> "${forbidden.to}" observed (${matched.value} import(s))`,
                ),
              );
            }
          }
        }
        break;
      }

      case 'diff-impact-guard': {
        const snapshotDiff = diff!;
        const exemptSet = new Set(rule.exempt ?? []);
        const impactKindSet = new Set<SnapshotImpactKind>(rule.impactKinds);
        for (const impact of snapshotDiff.impacts) {
          if (!impactKindSet.has(impact.kind)) continue;
          if (exemptSet.has(impact.subject_id)) continue;
          if (rule.idPrefix && !impact.subject_id.startsWith(rule.idPrefix)) continue;
          if (rule.domains) {
            const matchedDomains = new Set<string>(impact.domains);
            const fallbackDomain = domainMap.get(impact.subject_id);
            if (fallbackDomain) matchedDomains.add(fallbackDomain);
            if (![...matchedDomains].some((d) => rule.domains!.includes(d))) continue;
          }
          violations.push(makeViolation(rule, impact.subject_id, `[${impact.kind}] ${impact.detail}`));
        }
        break;
      }
    }

    const sorted = sortViolations(violations);
    ruleResults.push({
      id: rule.id,
      name: rule.name,
      kind: rule.kind,
      severity: rule.severity,
      status: sorted.length > 0 ? 'findings' : 'pass',
      count: sorted.length,
      violations: sorted,
    });
  }

  let passed = 0;
  let findingsCount = 0;
  let errorFindings = 0;
  let warningFindings = 0;
  let unavailableCount = 0;
  let errorViolations = 0;
  let warningViolations = 0;

  for (const result of ruleResults) {
    if (result.status === 'pass') passed++;
    else if (result.status === 'unavailable') unavailableCount++;
    else {
      findingsCount++;
      if (result.severity === 'error') {
        errorFindings++;
        errorViolations += result.count;
      } else {
        warningFindings++;
        warningViolations += result.count;
      }
    }
  }

  const measuredCount = passed + findingsCount;
  const verdict: ArchVerifyVerdict = measuredCount === 0 ? 'error' : errorFindings > 0 ? 'findings' : 'pass';

  return {
    schema_version: ARCH_FITNESS_REPORT_SCHEMA,
    policy_source: policySource,
    snapshot: snapshotMetadata(context),
    verdict,
    summary: {
      total_rules: ruleResults.length,
      passed,
      findings: findingsCount,
      error_findings: errorFindings,
      warning_findings: warningFindings,
      unavailable: unavailableCount,
      total_violations: errorViolations + warningViolations,
      error_violations: errorViolations,
      warning_violations: warningViolations,
    },
    rules: ruleResults,
  };
}

/** Human-readable text projection of a FitnessReportV1 document. */
export function formatArchitectureFitnessText(report: FitnessReportV1): string {
  const lines: string[] = [
    `architecture fitness (${report.policy_source}) @ ${report.snapshot.source}:${report.snapshot.commit.slice(0, 12)}`,
  ];
  for (const rule of report.rules) {
    const suffix = rule.status === 'unavailable' && rule.unavailable_reason ? `  (${rule.unavailable_reason})` : '';
    lines.push(`${rule.id}  ${rule.severity}  ${rule.status}  ${rule.count}${suffix}`);
    for (const violation of rule.violations) {
      lines.push(`  - [${violation.subject_id}] ${violation.message}`);
    }
  }
  lines.push(`verdict  ${report.verdict}`);
  return `${lines.join('\n')}\n`;
}
