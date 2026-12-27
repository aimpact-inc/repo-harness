// Desktop compiles projection.ts against a type-only view of archctx-contracts.
// This decoder needs the contract's path validator, so it stays outside that graph.

import {
  isCanonicalRepoRelativePosixPath,
  type DependencyConstraintEvaluationV1,
  type DependencyConstraintReasonCode,
  type DependencyConstraintViolationV1,
  type NativeContextExportV1,
  type ProjectionExpectedSnapshotV1,
} from 'archctx-contracts';
import { isPublicRepoPath } from '../public-projections/public-text';
import { decodeConstraintEvaluation } from './projection';

/** Status and coverage describe the entire evaluation. Only layer-direction findings belong on the map. */
export interface WorktreeConstraintObservation {
  readonly kind: 'observation';
  readonly snapshot: Readonly<ProjectionExpectedSnapshotV1>;
  readonly rulesDigest: string;
  readonly providerVersion: string;
  readonly measuredAt: string;
  readonly status: Exclude<DependencyConstraintEvaluationV1['status'], 'not-applicable'>;
  readonly coverage: DependencyConstraintEvaluationV1['coverage'];
  readonly reasonCodes: readonly DependencyConstraintReasonCode[];
  readonly constraintIds: readonly string[];
  readonly layerDirectionIds: readonly string[];
  readonly violations: readonly Required<DependencyConstraintViolationV1>[];
}

export type WorktreeConstraintRead =
  | WorktreeConstraintObservation
  | { readonly kind: 'gap'; readonly reason: 'inputs_moved' | 'model_worktree_dirty' | 'model_layers_undeclared'
      | 'layer_direction_undeclared' | 'git_read_failed' | 'timeout' | 'launch_failed' | 'contract_invalid' }
  | { readonly kind: 'gap'; readonly reason: 'archctx_refused'; readonly code: string; readonly reasonCode: string | null };

/** Only structured, public fields can cross the read boundary. Warnings and unresolved import text stay local. */
export function worktreeConstraintObservation(
  value: unknown,
  binding: Pick<WorktreeConstraintObservation, 'snapshot' | 'rulesDigest' | 'providerVersion' | 'measuredAt'>,
  layerDirection: ReadonlySet<string>,
  model: NativeContextExportV1['model'],
): WorktreeConstraintObservation {
  const { status, coverage, reasonCodes, constraintIds, violations, unresolvedImports } = decodeConstraintEvaluation(value);
  const evaluated = new Set(constraintIds);
  const ids = [binding.snapshot.repositoryId, binding.snapshot.workspaceId, ...constraintIds];
  if (ids.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) || evaluated.size !== constraintIds.length
    || ![...layerDirection].every(id => evaluated.has(id)) || violations.some(v => !evaluated.has(v.constraintId))
    || status === 'not-applicable' || (status === 'violated') !== (violations.length > 0)
    || (status === 'pass' && (coverage !== 'complete' || reasonCodes.length > 0 || unresolvedImports.length > 0))) {
    throw new Error('inconsistent constraint evaluation');
  }
  const layers = new Map(model.nodes.map(node => [node.id, node.layer]));
  const publicPath = (path: string) => isCanonicalRepoRelativePosixPath(path) && isPublicRepoPath(path);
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
    layerDirectionIds: [...layerDirection], violations: findings,
  };
}
