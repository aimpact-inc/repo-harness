import { parseClosingReferences } from '../publication/closing-references';
import type { AcceptanceMergeSwitch } from '../publication/acceptance-merge-policy';
import type { PullRequestReadinessV2 } from '../publication/merge-readiness';
import type { AutopilotMergeGateV1, AutopilotStateV1 } from './autopilot';
import type { BoardExternalBlockerV1, BoardMergeHoldParkV1, BoardMergeHoldV1 } from './merge-hold';
import type { PlanBlockV3 } from './plan-block';
import type { BoardForeignSubIssueV1 } from './source';
import type { ExecutionSlotState } from './seats-dispatch/execution-slots';
import type { SeatId } from './seats-settings';
import {
  parseRefs,
  type AdvisorPlanCommentV1, type DecisionCommentV1, type WriterCompletionV1,
  type BoardCommentPageV1, type BoardParentReadV1, type BoardPullRequestReadV1, type BoardSubIssueReadV1,
  type ClaimStatusV1, type IssueClaimV1, type OpenQuestionsV1,
} from './source';
import type { BoardTier } from './tier';

export const ACCEPTANCE_RECORD_HEADER = 'repo-harness acceptance record';

/** One required status context of the base protection and the state of its newest check run on the head. */
export interface BoardRequiredContextV1 {
  readonly name: string;
  readonly status: 'success' | 'failure' | 'pending' | 'missing';
}

/**
 * The join of every required context: `missing` when one has no run, else `pending` when one is not complete, else `failure` when one
 * failed, else `success`. `completed_at` is the newest completion of the failed runs, or of all runs on success. `unavailable`: the
 * protection read of the base gave no context list.
 */
export type BoardRequiredCheckV1 =
  | { readonly status: 'success' | 'failure'; readonly completed_at: string; readonly contexts: readonly BoardRequiredContextV1[] }
  | { readonly status: 'pending' | 'missing'; readonly contexts: readonly BoardRequiredContextV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The required status contexts of one base branch, from the `required_status_checks.contexts` of its protection read. */
export type BoardRequiredContextsV1 =
  | { readonly status: 'observed'; readonly contexts: readonly string[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export type BoardAcceptanceV1 =
  /**
   * `record`: an acceptance record has a PASS row for the head and no record has a FAIL row for it; an open dual-review pull request
   * also needs PASS rows of two distinct claims, one recorded `different-family`; an open Medium/single-review one needs one claimed
   * PASS row recorded `different-family`. `tier_low`: effective tier is `low`, not dual, no unresolved FAIL, non-truncated comments,
   * Low skip is not disabled, and the required check passed. */
  | { readonly status: 'accepted'; readonly via: 'record' | 'tier_low'; readonly accepted_at: string; readonly evidence_url: string }
  | { readonly status: 'not_accepted' }
  | { readonly status: 'unknown'; readonly reason: 'acceptance_record_unparsed' | 'comments_truncated'; readonly evidence_url: string | null };

export type BoardSecondReviewV1 = 'not_required' | 'pending' | 'recorded';

/**
 * The verdict of `BoardPullRequestV1.gatekeeper_review`, the relay order of the second review (#2910): the reviewer seat starts for this head
 * only after the seat that is not the reviewer reviewed it. `pass`: a `PASS` row of the head that is not the reviewer's, and no unresolved `FAIL`
 * row of the head that is not the reviewer's. `fail`: such a `FAIL` row. `none`: no `PASS` row of the head that is not the reviewer's. `unknown`: an
 * older comment outside the read, or a record without a table row, can change either answer.
 */
export type BoardGatekeeperReviewV1 = 'pass' | 'fail' | 'none' | 'unknown';

/**
 * The comment time of the newest acceptance record with a row of each review seat, any subject SHA; null when no record has one.
 * `head` marks the seats with a row for the current PR head.
 * A row belongs to a seat only when GitHub facts on the record, its cited claim, or an unambiguous start marker establish `gatekeeper`
 * or `reviewer` (`acceptanceRowSeat`). Unestablished legacy rows without `Seat:` belong to no seat (`null`).
 * `unknown`: an older comment outside the read, or a record without a table row, can hold a row of any seat.
 */
export type BoardReviewRecordsV1 =
  | { readonly status: 'observed'; readonly gatekeeper: string | null; readonly reviewer: string | null; readonly head: Readonly<Record<'gatekeeper' | 'reviewer', boolean>> }
  | { readonly status: 'unknown'; readonly reason: 'comments_truncated' | 'acceptance_record_unparsed' };

/** The model family of a writer, from `modelFamily` on the `Model:` line of its claim. */
export type BoardWriterFamily = string;
/** Observed changed files for one carry hop (`from...to`); `files` is null when compare failed, diverged, or truncated. */
export interface CarryHopDeltaFilesV1 {
  readonly from: string;
  readonly to: string;
  readonly files: readonly string[] | null;
}
/** The diff evidence of one open pull request that the tier reads beyond its path list. */
export interface BoardPullRequestTierEvidenceV1 {
  /** The source path of each renamed file; null when the PR files read failed. Read only while I3 globs exist. */
  readonly rename_sources: readonly string[] | null;
  /**
   * The modified workflow files whose diff the board read at both commits and proved on the workflow edit allowlist
   * (`workflowEditAllowed`). A failed or incomplete read proves no file, so its `.github/**` hit stays.
   */
  readonly cleared_paths: readonly string[];
  /**
   * Files touched between a candidate round-1 carry subject and `read.head_sha`, when a single-hop carry candidate exists;
   * null when compare failed, diverged, or truncated, and undefined when the PR has no single-hop carry candidate.
   */
  readonly fix_delta_files?: readonly string[] | null;
  /** Ordered per-hop changed files for carry chains (R1->R2, direct R2->R3, or multi-hop R1->R2->R3). */
  readonly fix_delta_hops?: readonly CarryHopDeltaFilesV1[];
}

/** The review evidence of a board read: the I3 globs of the default-branch policy and the diff evidence of each open pull request. */
export interface BoardReviewEvidenceV1 {
  /** `review.i3_paths`; null when the policy read or the value failed. */
  readonly i3_paths: readonly string[] | null;
  readonly pull_requests: ReadonlyMap<number, BoardPullRequestTierEvidenceV1>;
}
export const SUBSTITUTION_REASONS = ['seat_provider_unavailable', 'Pi exited with unknown provider'] as const;
export interface SeatSubstitution {
  readonly seat: SeatId;
  readonly configured: string;
  readonly used: string;
  readonly reason: typeof SUBSTITUTION_REASONS[number];
}

/**
 * The board: one parent issue, its sub-issues and their pull requests, the
 * hc seat terminals that work on them, the daily full run and the hc pin.
 * It is a read model. GitHub and hc stay the authorities; the board keeps
 * their observation time and never writes back.
 */
export const BOARD_PROTOCOL = 19 as const;
export const BOARD_KIND = 'repo-harness.board' as const;

export type BoardPlanV1 =
  /** `revision`: the ordinal of this comment among the parent's plan comments (r1 is the first); null when the comment read is truncated. */
  | { readonly status: 'observed'; readonly comment_url: string; readonly created_at: string; readonly revision: number | null; readonly block: PlanBlockV3 }
  | { readonly status: 'absent'; readonly truncated: boolean }
  | { readonly status: 'unavailable'; readonly comment_url: string; readonly reason: string };

export type BoardAdvisorPlanV1 =
  | ({ readonly status: 'observed'; readonly comment_url: string } & Omit<AdvisorPlanCommentV1, 'url'>)
  | { readonly status: 'unavailable'; readonly comment_url: string; readonly reason: string };

export type BoardClaimStatusV1 =
  | ({ readonly status_kind: 'observed' } & ClaimStatusV1)
  | { readonly status_kind: 'none' }
  /** Older comments exist that the read did not return, and the newest ones hold no status. */
  | { readonly status_kind: 'unknown' };

export interface BoardItemV1 {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: 'open' | 'closed';
  readonly labels: readonly string[];
  readonly tier: BoardTier | null;
  readonly milestone: string | null;
  readonly blocked_by: BoardSubIssueReadV1['blocked_by'];
  readonly claim: IssueClaimV1;
  readonly claim_status: BoardClaimStatusV1;
  readonly seat_substitutions?: readonly SeatSubstitution[];
  /** A ready or done status bound to the issue's latest writer claim and the PR and head it reports. */
  readonly writer_completion: WriterCompletionV1 | null;
  readonly open_questions: OpenQuestionsV1;
  /** Pull requests whose body closes or refs this issue. */
  readonly pull_requests: readonly number[];
  readonly merge_hold: BoardMergeHoldV1;
}

export interface BoardPullRequestV1 {
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'closed' | 'merged';
  readonly is_draft: boolean;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly head_ref: string;
  readonly head_sha: string;
  readonly head_committed_at: string;
  readonly merged_at: string | null;
  readonly closes: readonly number[];
  readonly refs: readonly number[];
  readonly files: readonly string[] | null;
  /** Pull request markdown body projected for open PR review-admission checks. */
  readonly body?: string;
  /** Per-file added lines for `files`; null when `files` is null or any entry lacks an addition count. */
  readonly file_additions?: Readonly<Record<string, number>> | null;
  /** Source paths of renamed files in the diff when observed; null when file or rename evidence could not be observed. */
  readonly rename_sources?: readonly string[] | null;
  /** The changed `.github/workflows/` files that the workflow edit allowlist cleared (#3187): no change hazard hit for the tier or R3. */
  readonly cleared_hazard_paths: readonly string[];
  readonly required_check: BoardRequiredCheckV1;
  readonly acceptance: BoardAcceptanceV1;
  /** The newest acceptance record with a FAIL row for the head that no disposition resolves; `recorded_at` is the record's comment time. */
  readonly review_fail: { readonly url: string; readonly recorded_at: string } | null;
  readonly review_records: BoardReviewRecordsV1;
  readonly seat_substitutions?: readonly SeatSubstitution[];
  readonly open_questions: OpenQuestionsV1;
  /** The single-PR readiness projection, for open pull requests only. */
  readonly merge_readiness: PullRequestReadinessV2 | null;
  /** The read time of `merge_readiness`: a stored answer keeps the time of its read. Null when `merge_readiness` is null. */
  readonly merge_readiness_observed_at: string | null;
  /** `effectiveTier`: `high` for an I1/I2, change hazard or I3 path, incomplete evidence, or a `tier:high` link; null when the pull request links no issue or an off-board issue; `medium` for `docs/adr/**`, other High-list hits, cleared workflow edits, auto-pilot owner-park paths, or an open PR with a blocking review; otherwise `low`. */
  readonly tier: BoardTier | null;
  /** `dualReview`: the head takes two reviews, one different-family (an I1/I2 or I3 path, a `touches:credentials` link, or incomplete evidence). Every other head takes one different-family review. */
  readonly dual_review: boolean;
  /**
   * `pending`: an open dual-review pull request whose head does not meet the dual acceptance rule and has no acceptance row
   * from the reviewer seat (`acceptanceRowSeat(row) === 'reviewer'`). `recorded`: such a row exists. `not_required` for any other pull request, and for a dual head that meets the rule without such a row.
   */
  readonly second_review: BoardSecondReviewV1;
  /** `gatekeeperReview`: the verdict of the rows of the head that belong to the gatekeeper, which opens the relay of the second review. */
  readonly gatekeeper_review: BoardGatekeeperReviewV1;
  /** Present on open fix-head carry candidates (Medium or dual rule); true only when every hop delta is observed and touches no I1/I2 or I3 path. */
  readonly carried_fix_confined?: boolean;
  /** Present on open Round-3 fix-check candidates (`round3FixCheckContext !== null`); true only when the Round-2->Round-3 delta is observed and touches no I1/I2 or I3 path. */
  readonly round3_fix_confined?: boolean;
  /** Present on open dual-review Round-3 fix-check candidates (`round3DualFixCheckContext !== null`); true only when the Round-2->Round-3 delta is observed (allows zero-carry dual-seat Round-3 review). */
  readonly round3_dual_eligible?: boolean;
  /** The `Model:` values published by the newest branch-matched writer claims. */
  readonly writer_models: readonly string[];
  /** The shared model family of those claims when the board can establish it. */
  readonly writer_family: BoardWriterFamily | null;
  readonly merge_hold: BoardMergeHoldV1;
  /** Evidence for the enabled auto-pilot merge gate, derived from this PR read. */
  readonly autopilot_merge?: { readonly required_park: BoardMergeHoldParkV1 | null };
}

export type BoardTerminalV1 = {
  readonly address: string;
  readonly name: string | null;
  readonly agent: string | null;
  readonly state: 'live' | 'finished';
  /** The program's own 7501 word; null when it never reported. */
  readonly status: string | null;
  readonly status_kind: string | null;
  /** hc `status.msg` as one redacted line (`seatStatusMessage`); null when the status has no message. */
  readonly status_msg: string | null;
  readonly status_ms: number | null;
  readonly turn: number;
  /** The Herdr.app `space / tab` that shows the terminal; null when no pane shows it, so the person cannot see the seat (#3166). */
  readonly where: string | null;
  /** The current branch of the terminal's working directory; null for a detached HEAD, a missing directory or a failed read. */
  readonly branch: string | null;
  /** The mailbox lease of this terminal, separate from its pane status. Absent when the host read has no slot reader. */
  readonly execution_slot?: ExecutionSlotState;
} & (
  | { readonly seat_status: 'observed'; readonly seat: string; readonly issue: number | null; readonly pr: number | null }
  /** The terminal carries the parent label but no seat label. The board does not guess its seat. */
  | { readonly seat_status: 'unavailable'; readonly reason: 'seat_label_missing' | 'seat_label_invalid' }
);

/** One terminal as the host reads it: the seat labels are raw label values, checked by the board collector. */
export interface BoardSeatTerminalReadV1 {
  readonly address: string;
  readonly name: string | null;
  readonly agent: string | null;
  readonly state: 'live' | 'finished';
  readonly status: string | null;
  readonly status_kind: string | null;
  /** The raw hc `status.msg`. `seatTerminal` redacts it before it leaves the host read. */
  readonly status_msg: string | null;
  readonly status_ms: number | null;
  readonly turn: number;
  /** The working directory that hc reports, when it reports one. */
  readonly cwd: string | null;
  /** The foreground process working directory (`terminal.foreground?.cwd`), separate from the launch `cwd`; null or absent when hc reports none. */
  readonly foreground_cwd?: string | null;
  /** True when hc reports `foreground.pid === pid` and `foreground.name` is an interactive shell (shell idle at prompt with no foreground job, #4043). */
  readonly foreground_is_shell?: boolean;
  /** The Herdr.app `where` label; null when no Herdr.app pane shows the terminal. */
  readonly where: string | null;
  /** The agent's pid: hc's foreground process, else the terminal program (a seat argv can wrap the agent in a login shell); null when hc reports neither. Only the liveness probe reads it. */
  readonly agent_pid: number | null;
  /** The mailbox lease of this terminal, separate from its pane status. Absent when the host read has no slot reader. */
  readonly execution_slot?: ExecutionSlotState;
  readonly labels: { readonly seat?: string; readonly issue?: string; readonly pr?: string; readonly parent?: string };
}

/** A read terminal with its branch in place of its directory and no pid: the board carries no machine-local path or process id (ADR-0002). */
export type BoardSeatTerminalInputV1 = Omit<BoardSeatTerminalReadV1, 'cwd' | 'foreground_cwd' | 'foreground_is_shell' | 'agent_pid'> & { readonly branch: string | null };

/**
 * One liveness probe of a seat that has worked past the stalled bound or a monitored seat that reports no status.
 * `status_ms` is the start of the working status or null for an unreported seat. A22 compares probes of the same status and turn
 * using the progress fingerprint `(screen_hash, child_pids_digest, transcript_bytes)`.
 * `screen_hash` is the digest of the screen tail and is null when that tail is empty or unavailable. A working seat can report
 * the tail as incomplete.
 */
export interface BoardSeatProbeV1 {
  readonly address: string;
  readonly status_ms: number | null;
  readonly turn: number;
  readonly children: number;
  readonly screen_hash: string | null;
  /** SHA-256 hex digest of sorted direct child PIDs of the seat's agent process; null when child PIDs were not observed. */
  readonly child_pids_digest: string | null;
  /** Observed transcript size in bytes for a stage seat (`orchestrator` / `advisor`), or null when unavailable or non-stage seat. */
  readonly transcript_bytes: number | null;
}

export type BoardSeatLivenessV1 =
  | { readonly status: 'observed'; readonly probes: readonly BoardSeatProbeV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * The host reads that the board needs, as a core contract. The terminal host
 * is a plugin, so only the composition root (`src/cli/index.ts`) passes its
 * implementation in.
 */
export interface BoardHostPortsV1 {
  /**
   * The terminals that carry the repository label (the GitHub numeric
   * repository id, decimal), with their raw parent label; watcher terminals
   * are left out. One hc core can host seats of several repositories that
   * share a parent number. The board selects the seats of one parent; the
   * parent list keeps every seat of the repository.
   */
  readonly seatTerminals: (repositoryId: string) =>
    | { readonly status: 'observed'; readonly terminals: readonly BoardSeatTerminalReadV1[] }
    | { readonly status: 'unavailable'; readonly reason: string };
  /** `seatTerminals` with finished terminals too (`hc ls --all`). Only the post-merge closeout reads it, to remove a finished seat terminal (#2021). */
  readonly closeoutTerminals: BoardHostPortsV1['seatTerminals'];
  /** The installed hc client version, `x.y.z`. */
  readonly hcVersion: () => { readonly status: 'observed'; readonly version: string } | { readonly status: 'unavailable'; readonly reason: string };
  /** `hc send` of plain text to the advisor terminal that the caller resolved from `seatTerminals` (#1756). */
  readonly advisorSend: (address: string, text: string) =>
    | { readonly status: 'sent'; readonly started: boolean | null; readonly turn: number }
    | { readonly status: 'unavailable'; readonly reason: string };
  /** `hc read --lines <lines>` of a seat terminal that the caller resolved from `seatTerminals`: the advisor transcript (#1756) and the liveness probe. */
  readonly seatRead: (address: string, lines: number) =>
    | { readonly status: 'observed'; readonly text: string; readonly complete: boolean; readonly why: string | null }
    | { readonly status: 'unavailable'; readonly reason: string };
  /** The number of child processes (and direct child PIDs) of each process with children, from one process table read; unavailable where no `ps` runs. */
  readonly childProcessCounts: () =>
    | { readonly status: 'observed'; readonly counts: ReadonlyMap<number, number>; readonly child_pids?: ReadonlyMap<number, readonly number[]> }
    | { readonly status: 'unavailable'; readonly reason: string };
  /** `hc kill`, then `hc rm`, of a seat terminal that the post-merge closeout resolved from `closeoutTerminals` (#2005). */
  readonly closeTerminal: (address: string) =>
    | { readonly status: 'closed' }
    | { readonly status: 'unavailable'; readonly reason: string };
}

export type BoardLiveChildParentsResultV1 =
  | { readonly status: 'observed'; readonly parents: ReadonlySet<string> }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * Host port for `rh board reap` (#3738): extends `BoardHostPortsV1` with a read-only check for live child
 * terminals that end with their parent (`die_with_parent: true`) on this machine or on connected remote machines.
 */
export interface BoardReapHostPortsV1 extends BoardHostPortsV1 {
  /** Candidate local parent addresses that currently have a live child terminal with `die_with_parent: true`. */
  readonly liveChildParents: (candidates: readonly string[]) => BoardLiveChildParentsResultV1;
}

export type BoardExecutionV1 =
  | { readonly status: 'observed'; readonly terminals: readonly BoardTerminalV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export type BoardDailyRunV1 =
  | { readonly status: 'observed'; readonly run_url: string; readonly conclusion: string | null; readonly created_at: string; readonly open_repair_issues: readonly number[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The owning capability of one changed path, as `archctx resolve` reports it. The board never guesses an owner. */
export type BoardPathOwnerV1 =
  | { readonly path: string; readonly status: 'owned'; readonly capability: string }
  | { readonly path: string; readonly status: 'unowned' | 'ambiguous' };

/** One entry for each changed path of each open pull request with a complete file list, sorted by path. */
export type BoardPathOwnersV1 =
  | { readonly status: 'observed'; readonly owners: readonly BoardPathOwnerV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/** `publication.acceptance_merge` on the default branch; `unknown` when the policy file could not be read or decoded. */
export type BoardAcceptanceMergeV1 = AcceptanceMergeSwitch | 'unknown';

export interface BoardToolingV1 {
  readonly hc: { readonly status: 'observed'; readonly version: string; readonly min_version: string } | { readonly status: 'unavailable'; readonly reason: string };
  /** No policy pin exists for Herdr.app yet. */
  readonly herdr_app: { readonly status: 'not_pinned' };
}

export type BoardIssueBodyStateV1 =
  | { readonly status: 'observed'; readonly body: string; readonly labels?: readonly string[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface BoardV1 {
  readonly protocol: typeof BOARD_PROTOCOL;
  readonly kind: typeof BOARD_KIND;
  readonly observed_at: string;
  readonly repository: string;
  readonly default_branch: string;
  readonly acceptance_merge: BoardAcceptanceMergeV1;
  /** `repository` is present only when the parent issue is not in `repository` of the board. */
  readonly parent: { readonly number: number; readonly title: string; readonly url: string; readonly state: 'open' | 'closed'; readonly labels: readonly string[]; readonly milestone: string | null; readonly repository?: string };
  /** Holds that name issues of the board repository only (`boardPlanBlock`). */
  readonly plan: BoardPlanV1;
  /** The hold record on the parent: it holds the whole batch, or the issues of its `Issues:` line. */
  readonly merge_hold: BoardMergeHoldV1;
  /** The sub-issues of the parent in the board repository. */
  readonly items: readonly BoardItemV1[];
  /** The sub-issues of the parent in other repositories; omitted when there are none. */
  readonly foreign_items?: readonly BoardForeignSubIssueV1[];
  readonly pull_requests: readonly BoardPullRequestV1[];
  readonly path_owners: BoardPathOwnersV1;
  readonly execution: BoardExecutionV1;
  /** A22 compares probes of working and unreported task seats with the board read before. */
  readonly seat_liveness: BoardSeatLivenessV1;
  readonly daily_run: BoardDailyRunV1;
  readonly tooling: BoardToolingV1;
  /** Present only while local auto-pilot is enabled; omitted when off so the board document stays unchanged. */
  readonly autopilot?: AutopilotMergeGateV1;
  readonly autopilot_external_blockers?: readonly BoardExternalBlockerV1[];
  readonly advisor_plan?: BoardAdvisorPlanV1;
  readonly decisions?: readonly DecisionCommentV1[];
  /** `review.scope_line_limit` on the default branch (default 1500); null when unreadable or invalid. */
  readonly review_scope_line_limit?: number | null;
  /** `review.i3_paths` on the default branch; null when unreadable or invalid. */
  readonly review_i3_paths?: readonly string[] | null;
  /** Declared `publication.generated_artifacts.paths` globs excluded from product-line counts. */
  readonly generated_artifact_paths?: readonly string[];
  /** Linked-issue bodies read on demand for open non-Low PRs without current-head acceptance. */
  readonly issue_bodies?: Readonly<Record<string, BoardIssueBodyStateV1>>;
}

export type BoardDailyRunInputV1 =
  | { readonly status: 'observed'; readonly run_url: string; readonly conclusion: string | null; readonly created_at: string }
  | { readonly status: 'unavailable'; readonly reason: string };

/** One readiness answer and the time of the read that produced it. */
export interface BoardReadinessV1 {
  readonly readiness: PullRequestReadinessV2;
  readonly observed_at: string;
}

export interface BoardInputV1 {
  readonly observed_at: string;
  readonly parent: BoardParentReadV1;
  readonly acceptance_merge: BoardAcceptanceMergeV1;
  /** The I3 globs of the default-branch policy and the diff evidence of each open pull request; missing evidence makes a pull request High. */
  readonly review_evidence: BoardReviewEvidenceV1;
  readonly pull_requests: readonly BoardPullRequestReadV1[];
  readonly readiness: readonly BoardReadinessV1[];
  /** The required contexts of each base ref of the pull requests, by base ref. */
  readonly required_contexts: ReadonlyMap<string, BoardRequiredContextsV1>;
  readonly path_owners: BoardPathOwnersV1;
  readonly execution: BoardExecutionV1;
  readonly seat_liveness: BoardSeatLivenessV1;
  readonly daily_run: BoardDailyRunInputV1;
  readonly tooling: BoardToolingV1;
  /** Local auto-pilot state when observed for this repository; null or omitted means off. */
  readonly autopilot?: AutopilotStateV1 | null;
  readonly autopilot_external_blockers?: readonly BoardExternalBlockerV1[];
  /** Complete thread reads when the short window cannot establish a visible merge hold. */
  readonly hold_comments?: ReadonlyMap<number, BoardCommentPageV1>;
  readonly review_scope_line_limit?: number | null;
  readonly review_i3_paths?: readonly string[] | null;
  readonly generated_artifact_paths?: readonly string[];
  readonly issue_bodies?: Readonly<Record<string, BoardIssueBodyStateV1>>;
}
/** Whether a bare `#n` link of a board pull request names the parent: never when the parent is in another repository. */
export function isParentLink(parent: { readonly number: number; readonly repository?: string | undefined }, number: number): boolean {
  return parent.repository === undefined && parent.number === number;
}

export function bodyLinks(repository: string, body: string): { readonly closes: number[]; readonly refs: number[] } {
  const prefix = `${repository.toLowerCase()}#`;
  const closes = parseClosingReferences(repository, body).references
    .filter(reference => reference.startsWith(prefix))
    .map(reference => Number(reference.slice(prefix.length)));
  return { closes, refs: parseRefs(body) };
}

/** Whether a pull request body closes or refs one of `items`, the sub-issue numbers of a parent in `repository`. */
export function linksBoardItem(repository: string, body: string, items: ReadonlySet<number>): boolean {
  const { closes, refs } = bodyLinks(repository, body);
  return [...closes, ...refs].some(number => items.has(number));
}
