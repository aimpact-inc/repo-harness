import { assertValidDate, CONTROL_OR_NEWLINE, decodeAutopilotStateFields, retiredAutopilotStateKeys, validateAutopilotStateRecord } from './seats-dispatch/autopilot-state-validation';
import { ISSUE_FLOW_WORKER_LIMIT } from './seats-dispatch/desk';
import type { QuotaReport } from './seats-dispatch/quota';

/**
 * Local auto-pilot control state and status projection (#3574, #3762).
 * Pure domain logic only: file I/O lives in `src/effects/board/autopilot-store.ts`, and
 * no GitHub comment, webhook, PR body or issue text can ever flip `enabled` to true.
 */
export const AUTOPILOT_PROTOCOL = 1 as const;
export const AUTOPILOT_STATUS_KIND = 'repo-harness.autopilot-status' as const;
export const AUTOPILOT_STATE_RELATIVE_PATH = 'repo-harness/autopilot.json' as const;
export const AUTOPILOT_LOCK_RELATIVE_PATH = `${AUTOPILOT_STATE_RELATIVE_PATH}.lock` as const;

export const AUTOPILOT_LOCAL_AUTHORITY = 'owner_local' as const;
export const AUTOPILOT_MERGE_POLICY = 'ci_plus_dual_signoff' as const;

export const DEFAULT_AUTOPILOT_LOW_TIER_SKIP = true;
export const DEFAULT_AUTOPILOT_COUNCIL_MAX_MEMBERS = 1;
export const MAX_AUTOPILOT_COUNCIL_MEMBERS = 3;
export const DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS = 5;
export const DEFAULT_AUTOPILOT_TARGET_PARALLEL_CI = 5;
export const MAX_AUTOPILOT_STOP_REASON_CHARS = 500;
/** Explicit auto-pilot owner-park boundary: strictly I1 credentials, I2 irreversible deletion, and production deployment. */
export const AUTOPILOT_OWNER_PARK_PATHS = Object.freeze({
  high_security_uncertain: Object.freeze([
    'src/core/security/**', 'src/effects/evidence/secret-env.ts', 'src/effects/host-config/gate.ts', 'src/effects/host-config/gate/**',
    'src/cli/installer/uninstall.ts',
    'scripts/ship-worktrees.sh', 'src/effects/state/coordination-worktree-topology.ts',
  ]),
  deployment_request: Object.freeze(['scripts/release-owner-steps.sh', 'deploy/sql/**']),
} as const);

const matchesOwnerParkPath = (path: string, pattern: string): boolean => (pattern.endsWith('/**')
  ? path.startsWith(pattern.slice(0, -2)) && path.length > pattern.length - 2 : path === pattern);

/** Deduplicated paths matching any prefix/exact pattern in an owner-park boundary list. */
export function matchedOwnerParkPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  return [...new Set(paths.filter(path => patterns.some(pattern => matchesOwnerParkPath(path, pattern))))];
}

export type AutopilotActivatedBy = typeof AUTOPILOT_LOCAL_AUTHORITY;
export type AutopilotMergePolicy = typeof AUTOPILOT_MERGE_POLICY;

export type AutopilotErrorCode =
  | 'autopilot_invalid_state'
  | 'autopilot_state_migration_required'
  | 'autopilot_invalid_option'
  | 'autopilot_non_local_activation_refused'
  | 'autopilot_store_failed'
  | 'autopilot_parked_read_failed';

export class AutopilotError extends Error {
  constructor(readonly code: AutopilotErrorCode, message: string) {
    super(message);
    this.name = 'AutopilotError';
  }
}

export interface AutopilotStateV1 {
  readonly protocol: typeof AUTOPILOT_PROTOCOL;
  readonly enabled: boolean;
  readonly activated_at: string | null;
  readonly activated_by: AutopilotActivatedBy | null;
  readonly merge_policy: AutopilotMergePolicy;
  readonly low_tier_skip: boolean;
  readonly council_max_members_default: number;
  readonly target_parallel_workers: number;
  readonly target_parallel_ci: number;
  readonly stopped_at: string | null;
  readonly stop_reason: string | null;
}

export const AUTOPILOT_PARK_CATEGORIES = [
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
] as const;

export type AutopilotParkCategory = typeof AUTOPILOT_PARK_CATEGORIES[number];

export function isAutopilotParkCategory(value: unknown): value is AutopilotParkCategory {
  return typeof value === 'string' && (AUTOPILOT_PARK_CATEGORIES as readonly string[]).includes(value);
}

/** Merge-gate projection of local auto-pilot state carried on `BoardV1` only while enabled. */
export interface AutopilotMergeGateV1 {
  readonly low_tier_skip: boolean;
}

/** Parked item entry rendered by `rh autopilot status`. */
export interface AutopilotParkedItemV1 {
  readonly kind: 'issue' | 'pull_request';
  readonly number: number;
  readonly category: AutopilotParkCategory;
  readonly reason: string;
}

export interface AutopilotStatusDocumentV1 {
  readonly protocol: typeof AUTOPILOT_PROTOCOL;
  readonly kind: typeof AUTOPILOT_STATUS_KIND;
  readonly state_path: string;
  readonly state_exists: boolean;
  readonly enabled: boolean;
  readonly activated_at: string | null;
  readonly activated_by: AutopilotActivatedBy | null;
  readonly merge_policy: AutopilotMergePolicy;
  readonly low_tier_skip: boolean;
  readonly council_max_members_default: number;
  readonly target_parallel_workers: number;
  readonly target_parallel_ci: number;
  readonly stopped_at: string | null;
  readonly stop_reason: string | null;
  readonly last_dispatch_at: string | null;
  readonly parked: readonly AutopilotParkedItemV1[];
  readonly parked_unavailable?: string;
}

export type AutopilotQuotaAuthorityV1 =
  | { readonly status: 'observed'; readonly report: QuotaReport }
  | { readonly status: 'unavailable'; readonly reason: string };

function failAutopilot(code: AutopilotErrorCode, message: string): never {
  throw new AutopilotError(code, message);
}

/** Only local owner invocation may activate auto-pilot; remote/GitHub sources fail closed. */
export function assertLocalAutopilotAuthority(source: unknown): AutopilotActivatedBy {
  if (source !== AUTOPILOT_LOCAL_AUTHORITY) {
    throw new AutopilotError(
      'autopilot_non_local_activation_refused',
      `auto-pilot activation requires local authority "${AUTOPILOT_LOCAL_AUTHORITY}"; refused source ${JSON.stringify(source)}`,
    );
  }
  return AUTOPILOT_LOCAL_AUTHORITY;
}

export function normalizeAutopilotStopReason(raw: unknown, code: AutopilotErrorCode = 'autopilot_invalid_option'): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new AutopilotError(code, 'stop reason must be a non-empty single-line string');
  }
  const trimmed = raw.trim();
  if (trimmed === '' || CONTROL_OR_NEWLINE.test(trimmed) || [...trimmed].length > MAX_AUTOPILOT_STOP_REASON_CHARS) {
    throw new AutopilotError(
      code,
      `stop reason must be a non-empty single line up to ${MAX_AUTOPILOT_STOP_REASON_CHARS} characters`,
    );
  }
  return trimmed;
}

export function defaultAutopilotState(): AutopilotStateV1 {
  return Object.freeze({
    protocol: AUTOPILOT_PROTOCOL,
    enabled: false,
    activated_at: null,
    activated_by: null,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: DEFAULT_AUTOPILOT_LOW_TIER_SKIP,
    council_max_members_default: DEFAULT_AUTOPILOT_COUNCIL_MAX_MEMBERS,
    target_parallel_workers: DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS,
    target_parallel_ci: DEFAULT_AUTOPILOT_TARGET_PARALLEL_CI,
    stopped_at: null,
    stop_reason: null,
  });
}

export function isAutopilotEnabled(state: AutopilotStateV1): boolean {
  return state.enabled === true && state.activated_by === AUTOPILOT_LOCAL_AUTHORITY;
}

/** Strict boundary decoder for `<git-common-dir>/repo-harness/autopilot.json`. Fails closed on unknown fields or non-local authority. */
export function decodeAutopilotState(value: unknown): AutopilotStateV1 {
  const record = validateAutopilotStateRecord(value, AUTOPILOT_PROTOCOL, failAutopilot);
  const fields = decodeAutopilotStateFields(record, {
    localAuthority: AUTOPILOT_LOCAL_AUTHORITY,
    assertLocalAuthority: assertLocalAutopilotAuthority,
    normalizeStopReason: normalizeAutopilotStopReason,
    mergePolicy: AUTOPILOT_MERGE_POLICY,
    maxCouncilMembers: MAX_AUTOPILOT_COUNCIL_MEMBERS,
    maxWorkers: ISSUE_FLOW_WORKER_LIMIT,
  }, failAutopilot);
  return Object.freeze({ protocol: AUTOPILOT_PROTOCOL, merge_policy: AUTOPILOT_MERGE_POLICY, ...fields });
}

/** The stored state without the retired fields, or null when it has none. The rest must be a valid state. */
export function stripRetiredAutopilotState(record: Record<string, unknown>): Record<string, unknown> | null {
  const retired = retiredAutopilotStateKeys(record);
  if (retired.length === 0) return null;
  const kept = Object.fromEntries(Object.entries(record).filter(([key]) => !retired.includes(key)));
  decodeAutopilotState(kept);
  return kept;
}

export function startAutopilotState(
  current: AutopilotStateV1,
  input: { readonly now: Date; readonly source: unknown },
): AutopilotStateV1 {
  const activated_by = assertLocalAutopilotAuthority(input.source);
  const activated_at = assertValidDate(input.now, 'now', failAutopilot);
  return Object.freeze({
    protocol: AUTOPILOT_PROTOCOL,
    enabled: true,
    activated_at,
    activated_by,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: current.low_tier_skip,
    council_max_members_default: current.council_max_members_default,
    target_parallel_workers: current.target_parallel_workers,
    target_parallel_ci: current.target_parallel_ci,
    stopped_at: null,
    stop_reason: null,
  });
}

export function stopAutopilotState(
  current: AutopilotStateV1,
  input: { readonly now: Date; readonly reason?: string | null },
): AutopilotStateV1 {
  const stopped_at = assertValidDate(input.now, 'now', failAutopilot);
  const stop_reason = normalizeAutopilotStopReason(input.reason, 'autopilot_invalid_option');
  return Object.freeze({
    ...current,
    enabled: false,
    stopped_at,
    stop_reason,
  });
}

export interface BoardWorkerCapacityV1 {
  readonly busy: number;
  readonly target: number;
  readonly free_slots: number;
}

export function formatBoardWorkerCapacity(capacity: BoardWorkerCapacityV1): string {
  return `Worker capacity ${capacity.busy}/${capacity.target} busy, ${capacity.free_slots} free.\n`;
}

export function buildAutopilotStatusDocument(input: {
  readonly path: string;
  readonly exists: boolean;
  readonly state: AutopilotStateV1;
  readonly last_dispatch_at?: string | null;
  readonly parked?: readonly AutopilotParkedItemV1[];
  readonly parked_unavailable?: string;
}): AutopilotStatusDocumentV1 {
  return Object.freeze({
    ...input.state,
    kind: AUTOPILOT_STATUS_KIND,
    state_path: input.path,
    state_exists: input.exists,
    last_dispatch_at: input.last_dispatch_at ?? null,
    parked: Object.freeze([...(input.parked ?? [])]),
    ...(input.parked_unavailable === undefined ? {} : { parked_unavailable: input.parked_unavailable }),
  });
}

function formatAutopilotParkedLines(doc: AutopilotStatusDocumentV1): string[] {
  if (doc.parked_unavailable !== undefined) {
    return [`Parked (Needs Owner): unavailable (${doc.parked_unavailable})`];
  }
  if (doc.parked.length === 0) {
    return ['Parked (Needs Owner): none'];
  }
  return [
    `Parked (Needs Owner): ${doc.parked.length}`,
    ...doc.parked.map(item => `- ${item.kind} #${item.number} [${item.category}]: ${item.reason}`),
  ];
}

export function formatAutopilotStatusText(doc: AutopilotStatusDocumentV1): string {
  return [
    `Auto-pilot: ${doc.enabled ? `ON (${doc.activated_by})` : 'OFF'}`,
    `Activated at: ${doc.activated_at ?? 'never'}`,
    ...(doc.stopped_at === null ? [] : [`Stopped at: ${doc.stopped_at}${doc.stop_reason === null ? '' : ` (${doc.stop_reason})`}`]),
    `Last dispatch: ${doc.last_dispatch_at ?? 'none'}`,
    `Merge policy: ${doc.merge_policy} | Low skip: ${doc.low_tier_skip ? 'on' : 'off'} | Council default max: ${doc.council_max_members_default}`,
    `Targets: workers=${doc.target_parallel_workers} ci=${doc.target_parallel_ci}`,
    `State file: ${doc.state_path}`,
    ...formatAutopilotParkedLines(doc),
  ].join('\n');
}
