import { isDeepStrictEqual } from 'node:util';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { commentId } from '../../core/board/protocol-comments';
import { isNonNullGitOid } from '../../core/evidence/git-oid';
import { isRecord } from '../../core/evidence/is-record';
import { SHA256_PREFIXED_PATTERN } from '../../core/evidence/sha256-pattern';
import type { CosignReviewV1 } from '../../core/review/cosign-mode';
import type { HerdrCoreErrorReason } from '../terminal/herdr-core';
import { isHcAddress } from '../terminal/herdr-labels';
import { isAgyReviewLaunchId } from './agy-review-session';

export type MailboxCosignRequest = {
  readonly parent: number;
  readonly pr: number;
  readonly decision_url: string;
  readonly head_sha: string;
  readonly subject_sha256: string;
} & ({ readonly action: 'start' | 'status' | 'scope' } | { readonly action: 'collect'; readonly terminal: string });

export type MailboxCosignCaller = {
  readonly repository_id: string;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly host: 'claude' | 'codex' | 'pi';
  readonly hc_address: string;
};

export type MailboxCosignPort = (
  request: MailboxCosignRequest, caller: MailboxCosignCaller, assertCurrent: () => void, signal: AbortSignal,
  canClose: () => boolean,
) => Promise<unknown>;

function samePrComment(url: unknown, pr: number): url is string {
  if (typeof url !== 'string' || url.length > 256) return false;
  const id = commentId(url);
  if (id === null || id.length > 20) return false;
  const suffix = `/pull/${pr}#issuecomment-${id}`;
  const repository = url.slice('https://github.com/'.length, -suffix.length);
  return url.endsWith(suffix) && GITHUB_REPOSITORY.test(repository)
    && !repository.endsWith('/.') && !repository.endsWith('/..');
}

export function readMailboxCosignRequest(value: Record<string, unknown>): MailboxCosignRequest | null {
  const { parent, pr, decision_url, head_sha, subject_sha256, action, terminal } = value;
  if (typeof parent !== 'number' || !Number.isSafeInteger(parent) || parent < 1
    || typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1 || !samePrComment(decision_url, pr)
    || !isNonNullGitOid(head_sha) || typeof subject_sha256 !== 'string' || !SHA256_PREFIXED_PATTERN.test(subject_sha256)) {
    return null;
  }
  const subject = { parent, pr, decision_url, head_sha, subject_sha256 };
  if (action === 'collect') {
    return typeof terminal === 'string' && isHcAddress(terminal) ? Object.freeze({ ...subject, action, terminal }) : null;
  }
  if (terminal !== undefined || (action !== 'start' && action !== 'status' && action !== 'scope')) return null;
  return Object.freeze({ ...subject, action });
}

const HC_CODES = {
  hc_missing: true, hc_timeout: true, hc_failed: true, hc_invalid_response: true, hc_nested: true, hc_invalid_labels: true,
  hc_invalid_address: true, hc_unowned: true,
} as const satisfies Record<`hc_${HerdrCoreErrorReason}`, true>;
const REVIEW_CODES = {
  ...HC_CODES, published: true, review_receipt_invalid: true, review_subject_stale: true, review_publish_conflict: true,
  review_publish_partial: true, review_publish_unknown: true, review_publish_provider_unavailable: true, review_publish_failed: true,
} as const;
const SEATS = { gatekeeper: true, 'gatekeeper-light': true, reviewer: true } as const;
const MODES = { standalone: true, combined: true } as const satisfies Record<CosignReviewV1['mode'], true>;

// The host can throw errors containing private evidence. Only explicit public refusals can cross the socket.
const REFUSALS = {
  ...HC_CODES, cosign_start_refused: true, cosign_unverified: true,
  caller_unverified: true, repository_mismatch: true, parent_mismatch: true, worktree_unverified: true, review_lock_held: true,
  combined_start_refused: true, no_independent_cosign_seat: true,
  repository_unverified: true, pull_request_unavailable: true, pull_request_not_open: true, pull_request_draft: true,
  pull_request_changed: true, board_unavailable: true, board_incomplete: true, board_closed: true, board_unbound: true,
  comments_unavailable: true,
  page_truncated: true, comment_reference_invalid: true, comment_missing: true, comment_ambiguous: true, comment_write_access: true,
  comment_provenance_unobserved: true, comment_cloud_origin: true, proposal_malformed: true, proposal_ambiguous: true, head_drift: true,
  subject_invalid: true, joint_decision_required: true, proposal_private: true, input_too_large: true,
  head_mismatch: true, prompt_mismatch: true, seat_mismatch: true, already_reserved: true, input_changed: true,
  invalid_launch: true, unsafe_path: true, invalid_record: true, launch_missing: true, stale_launch: true, duplicate_launch: true,
  duplicate_result: true, host_mismatch: true,
  plan_not_standalone: true, lock_mismatch: true, seat_plan_stale: true, claude_not_trusted: true,
} as const;
export type BoardCosignErrorCode = keyof typeof REFUSALS;

export const COSIGN_START_EXIT = { submitted: 0, exited: 1, not_submitted: 1, launch_unknown: 5 } as const;
export const COSIGN_READ_EXIT = { COSIGNED: 0, REJECTED: 4, missing: 4, in_progress: 4 } as const;
const EXITS = { ...COSIGN_START_EXIT, ...COSIGN_READ_EXIT };

export interface BoardCosignAnswerV1 {
  readonly pr: number;
  readonly status: keyof typeof EXITS;
  readonly mode: CosignReviewV1['mode'] | null;
  readonly seat: keyof typeof SEATS | null;
  readonly terminal: string | null;
  readonly request_id: string | null;
  readonly subject_sha256: string | null;
  /** Combined collection reports publication separately from the cosign verdict. */
  readonly review: keyof typeof REVIEW_CODES | null;
  readonly seat_close: 'closed' | 'kept' | null;
}

export type HostCosignResultV1 =
  | { readonly kind: 'answer'; readonly answer: BoardCosignAnswerV1; readonly exit: number }
  | { readonly kind: 'scope'; readonly subject_sha256: string }
  | { readonly kind: 'refused'; readonly code: BoardCosignErrorCode };

function hasCode<T extends object>(table: T, value: unknown): value is keyof T & string {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

/** Both socket endpoints rebuild the exact public reply from the pinned request and closed fields. */
export function decodeMailboxCosignReply(request: MailboxCosignRequest, value: unknown): HostCosignResultV1 | null {
  if (!isRecord(value)) return null;
  const exact = (reply: HostCosignResultV1) => isDeepStrictEqual(value, reply) ? reply : null;
  const { kind, code, answer, exit } = value;
  if (kind === 'refused') return hasCode(REFUSALS, code) ? exact({ kind, code }) : null;
  const { pr, subject_sha256 } = request;
  if (request.action === 'scope') {
    return kind === 'scope' ? exact({ kind, subject_sha256 }) : null;
  }
  if (kind !== 'answer' || !isRecord(answer) || typeof exit !== 'number') return null;
  const { status, mode, seat, terminal, request_id, review, seat_close } = answer;
  if (!hasCode(EXITS, status) || (request.action === 'start') !== Object.hasOwn(COSIGN_START_EXIT, status)) return null;
  if (status === 'missing') {
    return exact({ kind, exit: COSIGN_READ_EXIT.missing, answer: {
      pr, status, mode: null, seat: null, terminal: null, request_id: null, subject_sha256: null, review: null, seat_close: null,
    } });
  }
  if (!hasCode(MODES, mode) || !hasCode(SEATS, seat) || typeof request_id !== 'string' || !isAgyReviewLaunchId(request_id)
    || (terminal !== null && (typeof terminal !== 'string' || !isHcAddress(terminal)))
    || (request.action === 'status' && terminal !== null)
    || (request.action === 'collect' && terminal !== request.terminal)
    || (review !== null && !hasCode(REVIEW_CODES, review))
    || (seat_close !== null && seat_close !== 'closed' && seat_close !== 'kept')) return null;
  const collected = request.action === 'collect' && status !== 'in_progress';
  if ((!collected && seat_close !== null) || (review !== null && (!collected || mode !== 'combined'))) return null;
  const failed = review !== null && review !== 'published';
  if (failed ? ![1, 2, 5].includes(exit) : exit !== EXITS[status]) return null;
  return exact({ kind, answer: { pr, status, mode, seat, terminal, request_id, subject_sha256, review, seat_close }, exit });
}

/** Only the service knows the authenticated caller. Neither binding ID can identify a launch. */
export function mailboxCosignReply(request: MailboxCosignRequest, caller: MailboxCosignCaller, value: unknown): HostCosignResultV1 | null {
  const reply = decodeMailboxCosignReply(request, value);
  if (reply?.kind === 'answer' && (reply.answer.request_id === caller.session_id || reply.answer.request_id === caller.assignment_id)) return null;
  return reply;
}
