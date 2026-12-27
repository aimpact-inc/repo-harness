// The working-tree constraint section of the architecture map: what this
// checkout changes against the clean evaluation of the same commit. No value
// here is a fact of the commit; the commit's own counts stay in the violations
// layer. Desktop loads this file, so it names no ArchContext Closure type; the
// comparison lives in `architecture-map-constraint-delta.ts`.

import type { ArchctxRefusalV1, Gap } from './architecture-map-model';

/**
 * `introduced`, `existing` and `resolved` compare two full evaluations of one
 * commit. `unmeasured`: the newest evaluation reports the import, but there is
 * nothing complete to compare it with. `stale`: an earlier evaluation reported
 * it, and the newest read could not confirm or clear it.
 */
export const ARCHITECTURE_CONSTRAINT_CHANGES = ['introduced', 'existing', 'resolved', 'unmeasured', 'stale'] as const;
export type ArchitectureConstraintChange = typeof ARCHITECTURE_CONSTRAINT_CHANGES[number];

/**
 * Why the newest read has no evaluation. `constraints_pending`: no read has
 * arrived. `inputs_moved`: the checkout changed during the read, or it left the
 * map's commit. The others name the step that failed or the input that is absent.
 */
export const ARCHITECTURE_CONSTRAINT_GAPS = [
  'constraints_pending', 'inputs_moved', 'model_worktree_dirty', 'model_layers_undeclared', 'layer_direction_undeclared',
  'git_read_failed', 'timeout', 'launch_failed', 'contract_invalid',
] as const;
export type ArchitectureConstraintGap = typeof ARCHITECTURE_CONSTRAINT_GAPS[number];

/** One import against the layer order, by file. */
export interface ArchitectureConstraintFindingV1 {
  readonly change: ArchitectureConstraintChange;
  readonly constraint: string;
  readonly from_path: string;
  readonly to_path: string;
  readonly source: string;
  readonly target: string;
  readonly source_layer: string;
  readonly target_layer: string;
  readonly severity: 'error' | 'warning';
  /** How many times archctx reported this file pair. */
  readonly count: number;
}

/** What one evaluation read, and when. A reused evaluation keeps its own time. */
export interface ArchitectureConstraintEvidenceV1 {
  /** archctx's opaque id of the checkout; two worktrees of one commit differ. */
  readonly workspace: string;
  readonly worktree_digest: string;
  readonly rules_digest: string;
  readonly measured_at: string;
}

export type ArchitectureConstraintMeasurementV1 =
  | ({ readonly state: 'complete' } & ArchitectureConstraintEvidenceV1)
  /** archctx answered with reason codes: a missing violation is not proof that there is none. */
  | ({ readonly state: 'incomplete'; readonly reason_codes: readonly string[] } & ArchitectureConstraintEvidenceV1)
  | Gap<ArchitectureConstraintGap>
  | ArchctxRefusalV1;

export interface ArchitectureWorktreeConstraintsV1 {
  readonly measurement: ArchitectureConstraintMeasurementV1;
  /** The full evaluation of the clean checkout at the map's commit; null when no cycle has seen one. */
  readonly baseline: ArchitectureConstraintEvidenceV1 | null;
  readonly findings: readonly ArchitectureConstraintFindingV1[];
  /**
   * How many violations of constraints that are not layer directions no full
   * evaluation has cleared; `rh arch constraints check` lists them. Only a
   * `complete` measurement proves that the newest evaluation saw this number.
   */
  readonly other_violations: number;
}

export const CONSTRAINTS_PENDING: ArchitectureWorktreeConstraintsV1 = {
  measurement: { state: 'unavailable', reason: 'constraints_pending' }, baseline: null, findings: [], other_violations: 0,
};

export type ArchitectureConstraintVerdict = 'pass' | 'violated' | 'unmeasured';

/**
 * The one verdict on the working tree, for the map and for repair verification.
 * A known violation outranks a gap, and only a complete evaluation passes.
 * `relevant` narrows the findings that count; a violation that this section only
 * counts has no file to judge, so it always counts.
 */
export function constraintVerdict(
  section: ArchitectureWorktreeConstraintsV1,
  relevant: (finding: ArchitectureConstraintFindingV1) => boolean = () => true,
): ArchitectureConstraintVerdict {
  if (section.other_violations > 0 || section.findings.some(finding => finding.change !== 'resolved' && relevant(finding))) return 'violated';
  return section.measurement.state === 'complete' ? 'pass' : 'unmeasured';
}

/** The command that repairs the code facts behind an incomplete answer; the next cycle then reads again. */
export function constraintRecovery({ measurement }: ArchitectureWorktreeConstraintsV1): string | null {
  const facts = measurement.state === 'incomplete'
    ? measurement.reason_codes.some(code => code === 'code-facts-unavailable' || code === 'code-facts-stale')
    : measurement.state === 'unavailable' && measurement.reason === 'archctx_error' && measurement.code === 'AC_CODE_FACTS_UNAVAILABLE';
  return facts ? 'rh arch index seed --json' : null;
}
