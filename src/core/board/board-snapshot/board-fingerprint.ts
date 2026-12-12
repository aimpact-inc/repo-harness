import { sha256Hex } from '../../evidence/sha256';
import { holdIssueKey, type BoardMergeHoldV1 } from '../merge-hold';
import { decodePlanBlock, PlanBlockError, type PlanBlockV3 } from '../plan-block';

export interface BoardFingerprintCheckStateV1 {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface BoardFingerprintPullRequestV1 {
  readonly number: number;
  readonly head_sha: string;
  readonly is_draft?: boolean;
  readonly checks: readonly BoardFingerprintCheckStateV1[];
}

export interface BoardFingerprintIssueV1 {
  readonly number: number;
  readonly updated_at: string;
}

export interface BoardFingerprintPlanV1 {
  readonly parent: number;
  /** Normalized digest of the latest `repo-harness plan` block/content (excludes comment URL receipts). */
  readonly plan_digest: string | null;
  /** Normalized digest of active `repo-harness merge hold` records on the parent thread. */
  readonly hold_digest?: string | null;
}

export interface BoardFingerprintInputV1 {
  readonly issues: readonly BoardFingerprintIssueV1[];
  readonly pull_requests: readonly BoardFingerprintPullRequestV1[];
  readonly plans: readonly BoardFingerprintPlanV1[];
}

const lexCompare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Normalize the newest `repo-harness plan` comment into a content digest that ignores
 * comment URL, `Supersedes:`, `Adopts:`, `Baseline:`, `Coordinator:`, and `Seat:` receipts (#3828 P3).
 */
export function normalizeParentPlanDigest(planBody: string | null): string | null {
  if (planBody === null) return null;
  try {
    const block: PlanBlockV3 = decodePlanBlock(planBody);
    const normalized: PlanBlockV3 = {
      protocol: block.protocol,
      kind: block.kind,
      merge_order: block.merge_order,
      holds: [...block.holds].sort((left, right) => left.issue - right.issue || lexCompare(left.reason, right.reason)),
      seat_limits: block.seat_limits,
    };
    return sha256Hex(JSON.stringify(normalized));
  } catch (error) {
    if (!(error instanceof PlanBlockError)) throw error;
    return sha256Hex(planBody.trim());
  }
}

/** Normalize active parent `repo-harness merge hold` state without comment URL receipts (#3828 P3). */
export function normalizeParentHoldDigest(hold: BoardMergeHoldV1): string | null {
  if (hold.status === 'none') return null;
  if (hold.status === 'unknown') return 'unknown';
  const normalized = hold.holds
    .map(entry => ({
      issues: entry.issues === null ? null : [...new Set(entry.issues.map(holdIssueKey))].sort(lexCompare),
      park: entry.park === undefined ? null : { category: entry.park.category, reason: entry.park.reason },
    }))
    .sort((left, right) =>
      lexCompare(JSON.stringify(left.issues), JSON.stringify(right.issues))
      || lexCompare(JSON.stringify(left.park), JSON.stringify(right.park)));
  return sha256Hex(JSON.stringify(normalized));
}

/**
 * Deterministic SHA-256 board fingerprint over open issue `updated_at`, open PR heads + check states,
 * and normalized parent plan/hold state (#3828). Order-independent across all arrays and isolated
 * from browser-bundled `autopilot-tick-delivery.ts` so desktop contract bundles pull no `node:crypto` import.
 */
export function computeBoardFingerprint(input: BoardFingerprintInputV1): string {
  const issues = [...input.issues]
    .sort((left, right) => left.number - right.number || lexCompare(left.updated_at, right.updated_at))
    .map(issue => [issue.number, issue.updated_at]);
  const pullRequests = [...input.pull_requests]
    .sort((left, right) => left.number - right.number || lexCompare(left.head_sha, right.head_sha))
    .map(pr => [
      pr.number,
      pr.head_sha,
      pr.is_draft === true,
      [...pr.checks]
        .sort((left, right) =>
          lexCompare(left.name, right.name)
          || lexCompare(left.status, right.status)
          || lexCompare(left.conclusion ?? '', right.conclusion ?? ''))
        .map(check => [check.name, check.status, check.conclusion]),
    ]);
  const plans = [...input.plans]
    .sort((left, right) =>
      left.parent - right.parent
      || lexCompare(left.plan_digest ?? '', right.plan_digest ?? '')
      || lexCompare(left.hold_digest ?? '', right.hold_digest ?? ''))
    .map(plan => [plan.parent, plan.plan_digest, plan.hold_digest ?? null]);
  return sha256Hex(JSON.stringify({ v: 1, issues, pull_requests: pullRequests, plans }));
}
