// Turns the constraint reads of one checkout into the map's section. The map
// collector keeps the history in memory, one per checkout. Desktop must not load
// this file: the observation contract needs archctx-contracts at run time.

import {
  fullyMeasured,
  sameConstraintInputs,
  sameConstraintScope,
  type WorktreeConstraintObservation,
  type WorktreeConstraintRead,
} from '../architecture/worktree-constraints';
import type {
  ArchitectureConstraintChange,
  ArchitectureConstraintEvidenceV1,
  ArchitectureConstraintFindingV1,
  ArchitectureConstraintMeasurementV1,
  ArchitectureWorktreeConstraintsV1,
} from './architecture-map-constraints';

type Fact = Omit<ArchitectureConstraintFindingV1, 'change'>;
/** Facts by identity, so a pair that archctx reports twice is one fact with count 2. */
type Facts = ReadonlyMap<string, Fact>;

export interface ConstraintHistory {
  /** The newest evaluation; it also names the scope that the other fields belong to. */
  readonly latest: WorktreeConstraintObservation;
  /** The first full evaluation of the clean checkout in that scope. */
  readonly baseline: WorktreeConstraintObservation | null;
  /** Every violation that no full evaluation has cleared. */
  readonly outstanding: Facts;
  /** The same for the violations that an observation only counts. */
  readonly otherViolations: number;
}

function factsOf(observation: WorktreeConstraintObservation): Facts {
  const facts = new Map<string, Fact>();
  for (const { constraintId, fromPath, toPath, fromNode, toNode, fromLayer, toLayer, severity } of observation.violations) {
    const key = JSON.stringify([constraintId, fromPath, toPath, fromNode, toNode]);
    facts.set(key, {
      constraint: constraintId, from_path: fromPath, to_path: toPath, source: fromNode, target: toNode,
      source_layer: fromLayer, target_layer: toLayer, severity, count: (facts.get(key)?.count ?? 0) + 1,
    });
  }
  return facts;
}

/** The facts of `left` with the count that `count` gives for both sides; a count of zero drops the fact. */
function combine(left: Facts, right: Facts, count: (left: number, right: number) => number): Facts {
  return new Map([...left].map(([key, fact]) => [key, { ...fact, count: count(fact.count, right.get(key)?.count ?? 0) }] as const)
    .filter(([, fact]) => fact.count > 0));
}
const missing = (left: number, right: number) => left - right;

function findings(groups: Partial<Record<ArchitectureConstraintChange, Facts>>): ArchitectureConstraintFindingV1[] {
  return Object.entries(groups)
    .flatMap(([change, facts]) => [...facts].map(([key, fact]) => ({ key: `${key}${change}`, finding: { change: change as ArchitectureConstraintChange, ...fact } })))
    .sort((left, right) => (left.key < right.key ? -1 : 1)).map(entry => entry.finding);
}

const evidence = ({ snapshot, rulesDigest, measuredAt }: WorktreeConstraintObservation): ArchitectureConstraintEvidenceV1 =>
  ({ workspace: snapshot.workspaceId, worktree_digest: snapshot.worktreeDigest, rules_digest: rulesDigest, measured_at: measuredAt });

function gapMeasurement(read: Extract<WorktreeConstraintRead, { kind: 'gap' }>): ArchitectureConstraintMeasurementV1 {
  return read.reason === 'archctx_refused'
    ? { state: 'unavailable', reason: 'archctx_error', code: read.code, reason_code: read.reasonCode }
    : { state: 'unavailable', reason: read.reason };
}

/**
 * One read after `history`, for the map of `map.commit`. The history never
 * crosses a change of checkout, commit, rules or provider. Inside one scope only
 * a full evaluation clears a violation or compares with the baseline.
 */
export function advanceConstraints(
  history: ConstraintHistory | null,
  read: WorktreeConstraintRead,
  map: { readonly commit: string; readonly archctx_version: string },
): { readonly history: ConstraintHistory | null; readonly section: ArchitectureWorktreeConstraintsV1 } {
  // The commit and the provider fix the rules, so they decide what a read without an evaluation may keep.
  const describesMap = (observation: WorktreeConstraintObservation) =>
    observation.snapshot.headSha === map.commit && observation.providerVersion === map.archctx_version;
  if (read.kind === 'gap' || !describesMap(read)) {
    const kept = history !== null && describesMap(history.latest) ? history : null;
    return {
      history: kept,
      section: {
        measurement: gapMeasurement(read.kind === 'gap' ? read : { kind: 'gap', reason: 'inputs_moved' }),
        baseline: kept?.baseline ? evidence(kept.baseline) : null,
        findings: findings({ stale: kept?.outstanding ?? new Map() }), other_violations: kept?.otherViolations ?? 0,
      },
    };
  }

  const previous = history !== null && sameConstraintScope(history.latest, read) ? history : null;
  const current = factsOf(read);
  if (!fullyMeasured(read)) {
    const stale = combine(previous?.outstanding ?? new Map(), current, missing);
    const baseline = previous?.baseline ?? null;
    const otherViolations = Math.max(previous?.otherViolations ?? 0, read.otherViolations);
    return {
      history: { latest: read, baseline, outstanding: new Map([...current, ...combine(previous?.outstanding ?? new Map(), current, Math.max)]), otherViolations },
      section: {
        measurement: { state: 'incomplete', reason_codes: read.reasonCodes, ...evidence(read) },
        baseline: baseline && evidence(baseline), findings: findings({ unmeasured: current, stale }), other_violations: otherViolations,
      },
    };
  }

  const known = previous?.baseline ?? null;
  const baseline = read.treeClean && !(known !== null && sameConstraintInputs(known, read)) ? read : known;
  const committed = baseline && factsOf(baseline);
  return {
    history: { latest: read, baseline, outstanding: current, otherViolations: read.otherViolations },
    section: {
      measurement: { state: 'complete', ...evidence(read) },
      baseline: baseline && evidence(baseline),
      findings: findings(committed === null ? { unmeasured: current } : {
        introduced: combine(current, committed, missing), existing: combine(current, committed, Math.min), resolved: combine(committed, current, missing),
      }),
      other_violations: read.otherViolations,
    },
  };
}
