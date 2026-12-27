// Desktop compiles projection.ts against a type-only view of archctx-contracts.
// This decoder needs the contract's path validator, so it stays outside that graph.

import {
  DEPENDENCY_CONSTRAINT_REASON_CODES,
  isCanonicalRepoRelativePosixPath,
  type DependencyConstraintEvaluationV1,
  type DependencyConstraintReasonCode,
  type DependencyConstraintViolationV1,
  type NativeContextExportV1,
  type ProjectionExpectedSnapshotV1,
} from 'archctx-contracts';
import { isRecord } from '../evidence/is-record';
import { isPublicRepoPath } from '../public-projections/public-text';
import { decodeConstraintEvaluation } from './projection';

const PUBLIC_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const publicPath = (path: unknown): boolean => typeof path === 'string' && isCanonicalRepoRelativePosixPath(path) && isPublicRepoPath(path);

/** Status and coverage describe the entire evaluation. Only layer-direction findings belong on the map. */
export interface WorktreeConstraintObservation {
  readonly kind: 'observation';
  readonly snapshot: Readonly<ProjectionExpectedSnapshotV1>;
  readonly rulesDigest: string;
  readonly providerVersion: string;
  /** Git reported no change between the two reads that proved `snapshot`. */
  readonly treeClean: boolean;
  readonly measuredAt: string;
  readonly status: Exclude<DependencyConstraintEvaluationV1['status'], 'not-applicable'>;
  readonly coverage: DependencyConstraintEvaluationV1['coverage'];
  readonly reasonCodes: readonly DependencyConstraintReasonCode[];
  readonly constraintIds: readonly string[];
  readonly layerDirectionIds: readonly string[];
  readonly violations: readonly Required<DependencyConstraintViolationV1>[];
  /** Violations of the other evaluated constraints, which `violations` leaves out. */
  readonly otherViolations: number;
}

export const WORKTREE_CONSTRAINT_GAPS = ['inputs_moved', 'model_worktree_dirty', 'model_layers_undeclared',
  'layer_direction_undeclared', 'git_read_failed', 'timeout', 'launch_failed', 'contract_invalid'] as const;

export type WorktreeConstraintRead =
  | WorktreeConstraintObservation
  | { readonly kind: 'gap'; readonly reason: typeof WORKTREE_CONSTRAINT_GAPS[number] }
  | { readonly kind: 'gap'; readonly reason: 'archctx_refused'; readonly code: string; readonly reasonCode: string | null };

/** What an evaluation read. The same identity gives the same answer. */
export type WorktreeConstraintIdentity = Pick<WorktreeConstraintObservation, 'snapshot' | 'rulesDigest' | 'providerVersion'>;

/**
 * `coverage: complete` says only that the index attests to the tree. An import
 * that resolved to no file, or an endpoint without one layer, is a reason code
 * beside it, and can hide a violation.
 */
export function fullyMeasured(observation: WorktreeConstraintObservation): boolean {
  return observation.coverage === 'complete' && observation.reasonCodes.length === 0;
}

/** Two evaluations of the same checkout, commit and rules by the same provider. Only the working files can differ. */
export function sameConstraintScope(left: WorktreeConstraintIdentity, right: WorktreeConstraintIdentity): boolean {
  return left.snapshot.repositoryId === right.snapshot.repositoryId && left.snapshot.workspaceId === right.snapshot.workspaceId
    && left.snapshot.headSha === right.snapshot.headSha && left.rulesDigest === right.rulesDigest && left.providerVersion === right.providerVersion;
}

export function sameConstraintInputs(left: WorktreeConstraintIdentity, right: WorktreeConstraintIdentity): boolean {
  return sameConstraintScope(left, right) && left.snapshot.worktreeDigest === right.snapshot.worktreeDigest;
}

/** Only structured, public fields can cross the read boundary. Warnings and unresolved import text stay local. */
export function worktreeConstraintObservation(
  value: unknown,
  binding: WorktreeConstraintIdentity & Pick<WorktreeConstraintObservation, 'treeClean' | 'measuredAt'>,
  layerDirection: ReadonlySet<string>,
  model: NativeContextExportV1['model'],
): WorktreeConstraintObservation {
  const { status, coverage, reasonCodes, constraintIds, violations, unresolvedImports } = decodeConstraintEvaluation(value);
  const evaluated = new Set(constraintIds);
  const ids = [binding.snapshot.repositoryId, binding.snapshot.workspaceId, ...constraintIds];
  if (ids.some(id => !PUBLIC_ID.test(id)) || evaluated.size !== constraintIds.length
    || ![...layerDirection].every(id => evaluated.has(id)) || violations.some(v => !evaluated.has(v.constraintId))
    || status === 'not-applicable' || (status === 'violated') !== (violations.length > 0)
    || (status === 'pass' && (coverage !== 'complete' || reasonCodes.length > 0 || unresolvedImports.length > 0))
    || (status === 'undetermined' && coverage === 'complete' && reasonCodes.length === 0)) {
    throw new Error('inconsistent constraint evaluation');
  }
  const layers = new Map(model.nodes.map(node => [node.id, node.layer]));
  const findings = violations.filter(v => layerDirection.has(v.constraintId)).map(v => {
    const { constraintId, fromPath, toPath, fromNode, toNode, fromLayer, toLayer, severity } = v;
    if (!publicPath(fromPath) || !publicPath(toPath) || fromLayer === undefined || toLayer === undefined
      || layers.get(fromNode) !== fromLayer || layers.get(toNode) !== toLayer) {
      throw new Error('invalid layer-direction endpoints');
    }
    return { constraintId, fromPath, toPath, fromNode, toNode, fromLayer, toLayer, severity };
  });
  return {
    kind: 'observation', ...binding, status, coverage, reasonCodes, constraintIds,
    layerDirectionIds: [...layerDirection], violations: findings, otherViolations: violations.length - findings.length,
  };
}

type Check = (value: unknown) => boolean;
const matches = (pattern: RegExp): Check => value => typeof value === 'string' && pattern.test(value);
const oneOf = (values: readonly unknown[]): Check => value => values.includes(value);
const listOf = (check: Check): Check => value => Array.isArray(value) && value.every(check);
const record = (fields: Record<string, Check>): Check => value => isRecord(value)
  && Object.keys(value).length === Object.keys(fields).length && Object.entries(fields).every(([key, check]) => check(value[key]));
const digest = matches(/^sha256:[a-f0-9]{64}$/);
const publicId = matches(PUBLIC_ID);
const layerName = matches(/^[a-z][a-z0-9-]*$/);
const observationFields = record({
  kind: oneOf(['observation']),
  snapshot: record({ repositoryId: publicId, workspaceId: publicId, headSha: matches(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), worktreeDigest: digest }),
  rulesDigest: digest, providerVersion: matches(/^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/), treeClean: oneOf([true, false]),
  measuredAt: matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  status: oneOf(['pass', 'undetermined', 'violated']), coverage: oneOf(['complete', 'partial', 'unknown']),
  reasonCodes: listOf(oneOf(DEPENDENCY_CONSTRAINT_REASON_CODES)), constraintIds: listOf(publicId), layerDirectionIds: listOf(publicId),
  violations: listOf(record({
    constraintId: publicId, fromPath: publicPath, toPath: publicPath, fromNode: matches(/./), toNode: matches(/./),
    fromLayer: layerName, toLayer: layerName, severity: oneOf(['error', 'warning']),
  })),
  otherViolations: value => Number.isSafeInteger(value) && (value as number) >= 0,
});
const gapFields = record({ kind: oneOf(['gap']), reason: oneOf(WORKTREE_CONSTRAINT_GAPS) });
const refusalFields = record({
  kind: oneOf(['gap']), reason: oneOf(['archctx_refused']), code: matches(/^AC_[A-Z0-9_]+$/),
  reasonCode: value => value === null || matches(/^[a-z][a-z0-9-]*$/)(value),
});

/** A read that crossed a process boundary as JSON. */
export function decodeWorktreeConstraintRead(value: unknown): WorktreeConstraintRead {
  if (!observationFields(value) && !gapFields(value) && !refusalFields(value)) throw new Error('worktree constraint read invalid');
  return value as WorktreeConstraintRead;
}
