import { isAutopilotParkCategory } from '../autopilot';
import { CREDENTIALS_LABEL, ROUTE_LABEL_PREFIX } from './dispatch';
import { tierOf } from '../tier';
import type { SeatOverridesV1 } from './seat-overrides';
import { selectSeatRoute, type SeatAccountQuotas } from './seat-routing';
import { ROUTING_CLASSES, type SeatsConfigV1 } from '../seats-settings';
import { issueClaim, type BoardCommentPageV1, type BoardIssueDependencyV1 } from '../source';

export interface StandaloneIntakeCandidateV1 {
  readonly number: number;
  readonly open_local_blockers: readonly number[];
  readonly has_external_open_blocker: boolean;
}

export interface StandaloneEvaluatedCandidateV1 extends StandaloneIntakeCandidateV1 {
  readonly labels: readonly string[];
}

export interface StandaloneIntakeScanResultV1 {
  readonly candidates: readonly StandaloneEvaluatedCandidateV1[];
  readonly unavailable_issue_numbers: readonly number[];
}

export interface StandaloneCandidateStructuralInput {
  readonly labels: readonly string[];
  readonly has_live_worker: boolean;
  readonly has_open_pr?: boolean;
  readonly parked?: boolean;
  readonly labels_truncated?: boolean;
  readonly blocked_by_truncated?: boolean;
  readonly timeline_truncated?: boolean;
}

export type StandaloneMetadataStatus = 'eligible' | 'ineligible' | 'unavailable';

function routeNamesOf(labels: readonly string[]): readonly string[] {
  return labels
    .filter(label => label.startsWith(ROUTE_LABEL_PREFIX))
    .map(label => label.slice(ROUTE_LABEL_PREFIX.length));
}

function hasStructuralHardDisqualifier(input: StandaloneCandidateStructuralInput): boolean {
  if (input.has_live_worker || input.has_open_pr === true || input.parked === true) return true;
  if (input.labels.some(label => label === 'status:deferred' || label === CREDENTIALS_LABEL || isAutopilotParkCategory(label))) {
    return true;
  }
  try {
    tierOf(input.labels);
  } catch {
    return true;
  }
  const routeNames = routeNamesOf(input.labels);
  if (routeNames.length > 1) return true;
  if (routeNames.length === 1 && !ROUTING_CLASSES.some(candidate => candidate === routeNames[0])) {
    return true;
  }
  return false;
}

function isTruncatedStandalone(input: StandaloneCandidateStructuralInput): boolean {
  return input.labels_truncated === true || input.blocked_by_truncated === true || input.timeline_truncated === true;
}

/**
 * Quota- and blocker-independent structural intake classification for standalone issues (#3833):
 * observed disqualifiers fail as `'ineligible'` before truncation yields `'unavailable'`.
 */
export function classifyStandaloneCandidateStructural(input: StandaloneCandidateStructuralInput): StandaloneMetadataStatus {
  if (hasStructuralHardDisqualifier(input)) return 'ineligible';
  return isTruncatedStandalone(input) ? 'unavailable' : 'eligible';
}

/** Quota- and blocker-independent structural intake eligibility for standalone issues (tier, route label syntax, no hold/deferred/credentials/live-worker/open-PR/truncated edges). */
export function isStandaloneCandidateStructurallyEligible(input: StandaloneCandidateStructuralInput): boolean {
  return classifyStandaloneCandidateStructural(input) === 'eligible';
}

/** True when at least one eligible seat route has available quota for a standalone candidate's route label(s). */
export function hasAvailableStandaloneSeatRoute(
  labels: readonly string[],
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
  overrides?: SeatOverridesV1,
): boolean {
  const routeNames = routeNamesOf(labels);
  if (routeNames.length > 1) return false;
  if (routeNames.length === 1) {
    const kind = ROUTING_CLASSES.find(candidate => candidate === routeNames[0]);
    if (kind === undefined) return false;
    return selectSeatRoute(kind, seats, quota, undefined, undefined, overrides).id !== null;
  }
  return ROUTING_CLASSES.some(kind => selectSeatRoute(kind, seats, quota, undefined, undefined, overrides).id !== null);
}

/** Derive immediately dispatchable unblocked standalone singletons under current quota from structural candidates. */
export function filterReadyStandaloneCandidates(
  candidates: readonly StandaloneEvaluatedCandidateV1[],
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
  overrides?: SeatOverridesV1,
): readonly number[] {
  return candidates
    .filter(candidate =>
      candidate.open_local_blockers.length === 0
      && !candidate.has_external_open_blocker
      && hasAvailableStandaloneSeatRoute(candidate.labels, seats, quota, overrides))
    .map(candidate => candidate.number)
    .sort((left, right) => left - right);
}

export interface StandaloneCandidateMetadataInput extends StandaloneCandidateStructuralInput {
  readonly blocked_by: readonly BoardIssueDependencyV1[];
  readonly seats: SeatsConfigV1;
  readonly quota: SeatAccountQuotas;
  readonly overrides?: SeatOverridesV1;
}

/**
 * Classify standalone issue metadata against observed disqualifiers (structural, observed open blocker,
 * or exhausted known route) before classifying remaining truncated edges as `'unavailable'`.
 */
export function classifyStandaloneCandidateMetadata(input: StandaloneCandidateMetadataInput): StandaloneMetadataStatus {
  if (hasStructuralHardDisqualifier(input)) return 'ineligible';
  if (input.blocked_by.some(blocker => blocker.state === 'open')) return 'ineligible';
  const routeNames = routeNamesOf(input.labels);
  if ((input.labels_truncated !== true || routeNames.length === 1)
    && !hasAvailableStandaloneSeatRoute(input.labels, input.seats, input.quota, input.overrides)) {
    return 'ineligible';
  }
  return isTruncatedStandalone(input) ? 'unavailable' : 'eligible';
}

/** True when standalone issue metadata passes structural, unblocked, and quota-route eligibility checks before per-candidate thread reads. */
export function isStandaloneMetadataEligible(input: StandaloneCandidateMetadataInput): boolean {
  return classifyStandaloneCandidateMetadata(input) === 'eligible';
}

export interface StandaloneIssueReadinessInput extends StandaloneCandidateMetadataInput {
  readonly number: number;
  readonly comments: BoardCommentPageV1;
  readonly has_open_pr: boolean;
  readonly parked: boolean;
}

/** True when a non-I1/I2/deployment non-parent standalone issue has no blocker, claim, open PR, park, hold, deferred label, truncated edge, or exhausted route. */
export function isStandaloneIssueReadyAfterIntake(input: StandaloneIssueReadinessInput): boolean {
  if (!isStandaloneMetadataEligible(input)) return false;
  return issueClaim(input.comments, input.number).status === 'none';
}
