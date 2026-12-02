import { assertValidDate, CONTROL_OR_NEWLINE, decodeAutopilotStateFields, decodeBoundedInt, validateAutopilotStateRecord } from './autopilot-state-validation';
import { checkAutopilotTickDue, checkQuotaReportAccounts, formatAutopilotParkedLines, planAdvisorSeatDelivery, utcPlanStamp } from './autopilot-tick-delivery';
import type { BoardHostPortsV1 } from './board';
import { ISSUE_FLOW_WORKER_LIMIT } from './desk';
import { decodeQuotaReport, type QuotaReport } from './quota';

/**
 * Local auto-pilot control state, advisor timer tick planner and status projection (#3574, #3762).
 * Pure domain logic only: file I/O lives in `src/effects/board/autopilot-store.ts`, and
 * no GitHub comment, webhook, PR body or issue text can ever flip `enabled` to true.
 */
export const AUTOPILOT_PROTOCOL = 1 as const;
export const AUTOPILOT_STATUS_KIND = 'repo-harness.autopilot-status' as const;
export const AUTOPILOT_STATE_RELATIVE_PATH = 'repo-harness/autopilot.json' as const;
export const AUTOPILOT_LOCK_RELATIVE_PATH = `${AUTOPILOT_STATE_RELATIVE_PATH}.lock` as const;

export const AUTOPILOT_LOCAL_AUTHORITY = 'owner_local' as const;
export const AUTOPILOT_MERGE_POLICY = 'ci_plus_dual_signoff' as const;

export const DEFAULT_AUTOPILOT_CADENCE_MINUTES = 60;
/** Advisor timer interval when auto-pilot is off (`advisor.md` §2). */
export const DEFAULT_ADVISOR_OFF_CADENCE_MINUTES = 120;
/** A capacity drop can advance a tick only this long after the last send. */
export const ADVISOR_EARLY_TICK_INTERVAL_MS = 15 * 60_000;
export const ADVISOR_PLAN_DIRECTORY = '/tmp/repo-harness-advisor/plans';
export const MIN_AUTOPILOT_CADENCE_MINUTES = 1;
export const MAX_AUTOPILOT_CADENCE_MINUTES = 1440;
export const DEFAULT_AUTOPILOT_LOW_TIER_SKIP = true;
export const DEFAULT_AUTOPILOT_COUNCIL_MAX_MEMBERS = 1;
export const MAX_AUTOPILOT_COUNCIL_MEMBERS = 3;
export const DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS = 5;
export const DEFAULT_AUTOPILOT_TARGET_PARALLEL_CI = 5;
export const MAX_AUTOPILOT_STOP_REASON_CHARS = 500;
/** Bounded defer interval when a due tick skips a busy or resetting advisor inside a longer watcher window. */
export const AUTOPILOT_BUSY_RETRY_MS = 15 * 60_000;

export type AutopilotActivatedBy = typeof AUTOPILOT_LOCAL_AUTHORITY;
export type AutopilotMergePolicy = typeof AUTOPILOT_MERGE_POLICY;

export type AutopilotErrorCode =
  | 'autopilot_invalid_state'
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
  readonly cadence_minutes: number;
  readonly merge_policy: AutopilotMergePolicy;
  readonly low_tier_skip: boolean;
  readonly council_max_members_default: number;
  readonly target_parallel_workers: number;
  readonly target_parallel_ci: number;
  readonly stopped_at: string | null;
  readonly stop_reason: string | null;
  readonly last_advisor_tick_at: string | null;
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
  readonly cadence_minutes: number;
  readonly merge_policy: AutopilotMergePolicy;
  readonly low_tier_skip: boolean;
  readonly council_max_members_default: number;
  readonly target_parallel_workers: number;
  readonly target_parallel_ci: number;
  readonly stopped_at: string | null;
  readonly stop_reason: string | null;
  readonly last_advisor_tick_at: string | null;
  readonly parked: readonly AutopilotParkedItemV1[];
  readonly parked_unavailable?: string;
}

export type AdvisorParentsAuthorityV1 =
  | { readonly status: 'observed'; readonly repository: string; readonly parents: readonly number[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export type AutopilotQuotaAuthorityV1 =
  | { readonly status: 'observed'; readonly report: QuotaReport }
  | { readonly status: 'unavailable'; readonly reason: string };

export type AutopilotTickSkipReason =
  | 'not_due'
  | 'board_unavailable'
  | 'quota_unavailable'
  | 'quota_unknown'
  | 'advisor_quota_exhausted'
  | 'hc_unavailable'
  | 'advisor_seat_absent'
  | 'advisor_seat_ambiguous'
  | 'advisor_busy'
  | 'advisor_status_unknown'
  | 'advisor_in_reset';

export type AutopilotTickPlanV1 =
  | {
    readonly action: 'send';
    readonly terminal: string;
    readonly text: string;
    readonly next_due_ms: number;
  }
  | {
    readonly action: 'skip';
    readonly reason: AutopilotTickSkipReason;
    readonly terminal: string | null;
    readonly detail: string;
    readonly next_due_ms: number | null;
  };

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

/** Parse `--cadence <minutes>` from a CLI string or integer. */
export function parseAutopilotCadenceMinutes(raw: unknown): number {
  if (typeof raw === 'number') {
    return decodeBoundedInt(raw, 'cadence', MIN_AUTOPILOT_CADENCE_MINUTES, MAX_AUTOPILOT_CADENCE_MINUTES, 'autopilot_invalid_option', failAutopilot);
  }
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/u.test(raw.trim())) {
    throw new AutopilotError(
      'autopilot_invalid_option',
      `cadence must be an integer between ${MIN_AUTOPILOT_CADENCE_MINUTES} and ${MAX_AUTOPILOT_CADENCE_MINUTES}`,
    );
  }
  return decodeBoundedInt(Number(raw.trim()), 'cadence', MIN_AUTOPILOT_CADENCE_MINUTES, MAX_AUTOPILOT_CADENCE_MINUTES, 'autopilot_invalid_option', failAutopilot);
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
    cadence_minutes: DEFAULT_AUTOPILOT_CADENCE_MINUTES,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: DEFAULT_AUTOPILOT_LOW_TIER_SKIP,
    council_max_members_default: DEFAULT_AUTOPILOT_COUNCIL_MAX_MEMBERS,
    target_parallel_workers: DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS,
    target_parallel_ci: DEFAULT_AUTOPILOT_TARGET_PARALLEL_CI,
    stopped_at: null,
    stop_reason: null,
    last_advisor_tick_at: null,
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
    minCadence: MIN_AUTOPILOT_CADENCE_MINUTES,
    maxCadence: MAX_AUTOPILOT_CADENCE_MINUTES,
    mergePolicy: AUTOPILOT_MERGE_POLICY,
    maxCouncilMembers: MAX_AUTOPILOT_COUNCIL_MEMBERS,
    maxWorkers: ISSUE_FLOW_WORKER_LIMIT,
  }, failAutopilot);
  return Object.freeze({ protocol: AUTOPILOT_PROTOCOL, merge_policy: AUTOPILOT_MERGE_POLICY, ...fields });
}

export function startAutopilotState(
  current: AutopilotStateV1,
  input: { readonly now: Date; readonly source: unknown; readonly cadence_minutes?: number },
): AutopilotStateV1 {
  const activated_by = assertLocalAutopilotAuthority(input.source);
  const activated_at = assertValidDate(input.now, 'now', failAutopilot);
  const cadence_minutes = input.cadence_minutes === undefined
    ? DEFAULT_AUTOPILOT_CADENCE_MINUTES
    : parseAutopilotCadenceMinutes(input.cadence_minutes);
  return Object.freeze({
    protocol: AUTOPILOT_PROTOCOL,
    enabled: true,
    activated_at,
    activated_by,
    cadence_minutes,
    merge_policy: AUTOPILOT_MERGE_POLICY,
    low_tier_skip: current.low_tier_skip,
    council_max_members_default: current.council_max_members_default,
    target_parallel_workers: current.target_parallel_workers,
    target_parallel_ci: current.target_parallel_ci,
    stopped_at: null,
    stop_reason: null,
    last_advisor_tick_at: current.last_advisor_tick_at,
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

/** Stamps `last_advisor_tick_at` without changing `enabled`, `activated_at`, `activated_by`, or the stop fields. */
export function recordAdvisorTickState(current: AutopilotStateV1, now: Date): AutopilotStateV1 {
  return Object.freeze({
    ...current,
    last_advisor_tick_at: assertValidDate(now, 'now', failAutopilot),
  });
}

/** Active advisor timer cadence: `cadence_minutes` when auto-pilot is on, 120 minutes when off. */
export function advisorTickCadenceMinutes(state: AutopilotStateV1): number {
  return isAutopilotEnabled(state) ? state.cadence_minutes : DEFAULT_ADVISOR_OFF_CADENCE_MINUTES;
}

/** Next epoch-ms instant when the advisor tick becomes due (0 when no tick has been stamped or sent yet). */
export function nextAdvisorTickAtMs(
  state: AutopilotStateV1,
  lastSentAtMs: number | null = null,
  intervalMs = advisorTickCadenceMinutes(state) * 60_000,
): number {
  const stampedMs = state.last_advisor_tick_at === null ? null : Date.parse(state.last_advisor_tick_at);
  const lastMs = stampedMs === null
    ? lastSentAtMs
    : lastSentAtMs === null
      ? stampedMs
      : Math.max(stampedMs, lastSentAtMs);
  if (lastMs === null) return 0;
  return lastMs + intervalMs;
}

export interface BoardWorkerCapacityV1 {
  readonly busy: number;
  readonly target: number;
  readonly free_slots: number;
  readonly latest_advisor_plan: string | null;
}

export function formatBoardWorkerCapacity(capacity: BoardWorkerCapacityV1): string {
  return `Worker capacity ${capacity.busy}/${capacity.target} busy, ${capacity.free_slots} free. Latest advisor plan ${capacity.latest_advisor_plan ?? 'unavailable'}.\n`;
}

export function advisorPlanPath(repositoryId: number, now: Date): string {
  return `${ADVISOR_PLAN_DIRECTORY}/${repositoryId}-${utcPlanStamp(now)}.md`;
}

/**
 * Single-line timer trigger sent to the label-resolved live advisor terminal.
 * Names the repository, open parents (or "none") and plan path, requires the four plan parts
 * and delivery to the live orchestrator (`[rh-notice] advisor-plan <repository id> <path>` with `edit`,
 * or `[rh-notice] advisor-plan <repository id> inline` with the full plan after the `advisor.md` §1 target check without `edit`),
 * and emits auto-pilot targets and council limits only while auto-pilot is on.
 */
export function formatAdvisorTimerTickMessage(input: {
  readonly repository_id: number;
  readonly repository: string;
  readonly parents: readonly number[];
  readonly now: Date;
  readonly state: AutopilotStateV1;
}): string {
  assertValidDate(input.now, 'now', failAutopilot);
  const planPath = advisorPlanPath(input.repository_id, input.now);
  const openParents = input.parents.length === 0 ? 'none' : input.parents.map(num => `#${num}`).join(', ');
  const enabled = isAutopilotEnabled(input.state);
  const cadence = advisorTickCadenceMinutes(input.state);
  const header = enabled
    ? `[rh-autopilot] tick repository=${input.repository} (${input.repository_id}) parents=${openParents} cadence=${cadence}m target_workers=${input.state.target_parallel_workers} target_ci=${input.state.target_parallel_ci}: `
    : `[rh-advisor-timer] tick repository=${input.repository} (${input.repository_id}) parents=${openParents} cadence=${cadence}m: `;
  const body = `Read open issues (batch parents and standalone open issues), open PRs, CI/review state, \`rh quota\`, read-only archctx refactor recommendations, and parked items. `
    + `Prepare a dispatch plan (a status report alone is not a result) with four parts: `
    + `(1) Ready to dispatch: issue, seat from the route line, tier, file scope and conflict check, and whether it is in an approved batch (list standalone issues and mark them "owner approval needed"); `
    + `(2) Blocked: each item and its reason; `
    + `(3) Ready to review or merge; `
    + `(4) Needs the owner. `
    + `Deliver to the live orchestrator resolved by labels (\`hc ls --label repo-harness.repository=${input.repository_id} --label repo-harness.seat=orchestrator\`): `
    + `with \`edit\`, write the plan to ${planPath} and send \`[rh-notice] advisor-plan ${input.repository_id} ${planPath}\`; `
    + `without \`edit\`, write no file, run the target check of \`advisor.md\` §1 first (send nothing when it fails), and send one \`hc send\` message whose first line is \`[rh-notice] advisor-plan ${input.repository_id} inline\` followed by the full plan. `
    + `If nothing can start, still deliver the plan with the reason for each blocked item (subject to the target check for inline sends). `;
  const tail = enabled
    ? `Soft target: up to ${input.state.target_parallel_workers} parallel workers and ${input.state.target_parallel_ci} CI runs when disjoint ready issues exist; no synthetic issues; council default max ${input.state.council_max_members_default} member(s).`
    : `Auto-pilot is off: this plan starts no unattended dispatch or merge, and work in an approved batch follows the normal dispatch rule.`;
  return `${header}${body}${tail}`;
}

/**
 * Fail-closed quota authority check for an advisor timer tick.
 * Reuses the canonical `decodeQuotaReport` decoder (no second parser) and refuses when the read
 * failed, has no accounts, or any required provider account reports `unknown`.
 */
export function autopilotQuotaProblem(
  quota: AutopilotQuotaAuthorityV1,
): { readonly reason: 'quota_unavailable' | 'quota_unknown'; readonly detail: string } | null {
  if (quota.status === 'unavailable') {
    return { reason: 'quota_unavailable', detail: `quota read failed: ${quota.reason}` };
  }
  let report: QuotaReport;
  try {
    report = decodeQuotaReport(quota.report);
  } catch (error) {
    return { reason: 'quota_unavailable', detail: `quota report invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
  return checkQuotaReportAccounts(report);
}

/**
 * Pure decision for one check of the repository advisor timer.
 * Requires observed `board parents` and non-unknown quota authorities, resolves the advisor strictly from
 * `repo-harness.repository` + `repo-harness.seat=advisor` labels, and skips while working,
 * blocked, unknown, or in an open seat reset.
 */
export function planAdvisorTimerTick(input: {
  readonly state: AutopilotStateV1;
  readonly repository_id: number;
  readonly now: Date;
  readonly parents: AdvisorParentsAuthorityV1;
  readonly quota: AutopilotQuotaAuthorityV1;
  readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly advisor_in_reset: boolean;
  readonly advisor_quota_resets_at?: string | null;
  readonly due_at_ms?: number;
}): AutopilotTickPlanV1 {
  const cadenceMs = advisorTickCadenceMinutes(input.state) * 60_000;
  const skipped = checkAutopilotTickDue(
    input.due_at_ms ?? nextAdvisorTickAtMs(input.state),
    input.now,
    input.parents,
    input.quota,
    autopilotQuotaProblem,
    input.advisor_quota_resets_at,
  );
  if (skipped !== null) return skipped;
  if (input.parents.status !== 'observed') {
    return { action: 'skip', reason: 'board_unavailable', terminal: null, detail: input.parents.reason, next_due_ms: null };
  }
  const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs);
  return planAdvisorSeatDelivery({
    state: input.state,
    repository_id: input.repository_id,
    repository: input.parents.repository,
    parents: input.parents.parents,
    now: input.now,
    terminals: input.terminals,
    advisor_in_reset: input.advisor_in_reset,
    defer_ms: deferMs,
    cadence_ms: cadenceMs,
  }, formatAdvisorTimerTickMessage);
}

export function buildAutopilotStatusDocument(input: {
  readonly path: string;
  readonly exists: boolean;
  readonly state: AutopilotStateV1;
  readonly parked?: readonly AutopilotParkedItemV1[];
  readonly parked_unavailable?: string;
}): AutopilotStatusDocumentV1 {
  return Object.freeze({
    ...input.state,
    kind: AUTOPILOT_STATUS_KIND,
    state_path: input.path,
    state_exists: input.exists,
    parked: Object.freeze([...(input.parked ?? [])]),
    ...(input.parked_unavailable === undefined ? {} : { parked_unavailable: input.parked_unavailable }),
  });
}

export function formatAutopilotStatusText(doc: AutopilotStatusDocumentV1): string {
  return [
    `Auto-pilot: ${doc.enabled ? `ON (${doc.activated_by})` : 'OFF'}`,
    `Activated at: ${doc.activated_at ?? 'never'}`,
    ...(doc.stopped_at === null ? [] : [`Stopped at: ${doc.stopped_at}${doc.stop_reason === null ? '' : ` (${doc.stop_reason})`}`]),
    `Last advisor tick: ${doc.last_advisor_tick_at ?? 'none'}`,
    `Cadence: ${doc.cadence_minutes}m | Merge policy: ${doc.merge_policy} | Low skip: ${doc.low_tier_skip ? 'on' : 'off'} | Council default max: ${doc.council_max_members_default}`,
    `Targets: workers=${doc.target_parallel_workers} ci=${doc.target_parallel_ci}`,
    `State file: ${doc.state_path}`,
    ...formatAutopilotParkedLines(doc),
  ].join('\n');
}
