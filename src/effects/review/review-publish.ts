import { FileSyntaxError, parseJsonText } from '../../core/evidence/file-syntax';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import { join } from 'path';
import { isJsonlReviewLaunch, parseReviewPacket, type ReviewPacketBinding } from '../../core/board/acceptance-gate/review';
import { isReviewSeat, type SeatId } from '../../core/board/seats-settings';
import { sha256Hex } from '../../core/evidence/sha256';
import {
  renderConfirmedReply,
  renderAcceptanceClaim,
  renderAcceptanceRecord,
  reviewPayloadFromReceipt,
  validateReviewPublishReceipt,
  type ReviewDiffLines,
  type ReviewPublishReceipt,
  type ReviewRecordSeat,
} from '../../core/review/review-publish';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { errorMessage } from '../../core/evidence/error-message';
import { readRecordedInstallProfile } from '../host-config/install-state';
import { acquireExclusiveDirectoryLock, ExclusiveLockContentionError } from '../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../repo-harness-home';
import { hcGet, hcList, HerdrCoreError, type HcTerminal } from '../terminal/herdr-core';
import { RH_ATTENTION_SERVICE_LABELS, RH_LABEL } from '../terminal/herdr-labels';
import {
  ReviewPublishError,
  createGhRunner,
  GhMutationUnknownError,
  ghJson,
  ghValue,
  prHead,
  prDiffLines,
  prIssueComments,
  prReviews,
  repositoryId,
  findExistingClaim,
  findExistingRecord,
  findExistingReview,
  reviewRecordModel,
  postComment,
  postReview,
  field,
  checkConfirmedThreads,
  checkOwnerRecord,
  type ReviewPublishGhRunner,
  type PullRequestHead,
} from './review-publish-gh';
import { readRestReviewThreads } from '../publication/merge-readiness-reviews';

export {
  ReviewPublishError,
  type ReviewPublishErrorCode,
  type ReviewPublishGhResult,
  type ReviewPublishGhRunner,
} from './review-publish-gh';

export interface ReviewPublishResult {
  readonly ok: true;
  readonly pr: number;
  readonly head_sha: string;
  readonly round: number;
  readonly claim_url: string;
  readonly review_url: string;
  readonly record_url: string;
  readonly threads: number;
  /** Thread IDs of the earlier-round threads that publish replied on and resolved (`PRRT_` on local, root comment IDs on cloud). */
  readonly resolved_threads: readonly string[];
  /** Confirmed thread IDs that were already resolved; publish left them unchanged. */
  readonly already_resolved_threads: readonly string[];
}

export interface ReviewPublishInput {
  readonly repoRoot: string;
  readonly prNumber: number;
  /** Rule 1 stops a review at round 5; a later round needs this owner decision comment. */
  readonly ownerRecord?: string;
  readonly seat: ReviewRecordSeat;
  readonly ghBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam. Production runs the configured gh binary. */
  readonly ghRunner?: ReviewPublishGhRunner;
  /** Test seam. Defaults to 60s wait for concurrent publishers of the same receipt. */
  readonly lockWaitTimeoutMs?: number;
}

const MAX_RECEIPT_BYTES = 1024 * 1024;
const DEFAULT_LOCK_WAIT_MS = 60_000;
const REPLY_MUTATION = 'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { url } } }';
const RESOLVE_MUTATION = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }';

function canonicalReviewSeat(seat: string): ReviewRecordSeat | null {
  if (!isReviewSeat(seat as SeatId)) return null;
  return seat === 'reviewer' ? 'reviewer' : 'gatekeeper';
}

function terminalReviewPacket(terminal: HcTerminal): ReviewPacketBinding | null {
  const agyBinding = terminal.labels[RH_LABEL.agyReview];
  if (agyBinding !== undefined) {
    const separator = agyBinding.indexOf(' ');
    return separator < 0 ? null : parseReviewPacket(agyBinding.slice(separator + 1));
  }
  const launch = terminal.argv?.at(-1);
  return launch !== undefined && isJsonlReviewLaunch(launch) ? parseReviewPacket(launch) : null;
}

/**
 * True when a live review seat for `(prNumber, seat, subjectSha)` runs under a
 * live `--review` attention watcher for the same repository. In that state,
 * watcher auto-collect (and `rh review collect` for held FAILs) owns publication
 * and `rh review publish` refuses before touching GitHub.
 */
function findLiveAutoCollectBinding(
  prNumber: number,
  seat: ReviewRecordSeat,
  subjectSha: string,
  readRepoId: () => string,
): { readonly seatTerminal: string; readonly watcherTerminal: string } | null {
  let candidates;
  try {
    candidates = hcList({ [RH_LABEL.pr]: String(prNumber) });
  } catch (error) {
    if (error instanceof HerdrCoreError) return null;
    throw error;
  }
  let expectedRepoId: string | null = null;
  for (const entry of candidates) {
    if (entry.state !== 'live') continue;
    let terminal: HcTerminal;
    try {
      terminal = hcGet(entry.address);
    } catch (error) {
      if (error instanceof HerdrCoreError) continue;
      throw error;
    }
    if (terminal.state !== 'live' || terminal.labels[RH_LABEL.service] !== undefined) continue;
    if (terminal.labels[RH_LABEL.pr] !== String(prNumber)) continue;
    const seatLabel = terminal.labels[RH_LABEL.seat];
    if (seatLabel === undefined || canonicalReviewSeat(seatLabel) !== seat) continue;
    const repoId = terminal.labels[RH_LABEL.repository];
    if (repoId === undefined || !/^[1-9][0-9]*$/u.test(repoId)) continue;
    const packet = terminalReviewPacket(terminal);
    if (packet === null || packet.pr !== prNumber || canonicalReviewSeat(packet.seat) !== seat || packet.head_sha !== subjectSha) continue;
    if (expectedRepoId === null) expectedRepoId = readRepoId();
    if (expectedRepoId !== repoId) continue;
    let watchers;
    try {
      watchers = hcList({ ...RH_ATTENTION_SERVICE_LABELS, [RH_LABEL.repository]: repoId });
    } catch (error) {
      if (error instanceof HerdrCoreError) return null;
      throw error;
    }
    for (const watcherEntry of watchers) {
      if (watcherEntry.state !== 'live') continue;
      let watcher: HcTerminal;
      try {
        watcher = hcGet(watcherEntry.address);
      } catch (error) {
        if (error instanceof HerdrCoreError) continue;
        throw error;
      }
      if (watcher.state !== 'live'
        || watcher.labels[RH_LABEL.service] !== RH_ATTENTION_SERVICE_LABELS[RH_LABEL.service]
        || watcher.labels[RH_LABEL.repository] !== repoId) continue;
      if (watcher.argv?.includes('--review') === true || watcher.foreground?.argv.includes('--review') === true) {
        return { seatTerminal: terminal.address, watcherTerminal: watcher.address };
      }
    }
  }
  return null;
}

/** One exclusive publish authority per `(repo, pr, reviewer, round, subject_sha)` across all entry points and seat labels. */
function withPublishLock<T>(
  slug: string,
  prNumber: number,
  seat: ReviewRecordSeat,
  receipt: ReviewPublishReceipt,
  waitTimeoutMs: number,
  env: NodeJS.ProcessEnv | undefined,
  run: () => T,
): T {
  const root = join(repoHarnessHome(env), 'review-publish');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonicalRoot = realpathSync(root);
  const reviewer = `${receipt.reviewer.harness} (${reviewRecordModel(receipt.reviewer.actual_model) ?? 'unobserved'})`;
  const key = sha256Hex(`${slug.toLowerCase()}#${prNumber}#${reviewer}#r${receipt.round}#${receipt.subject_sha}`);
  const contention = () => new ReviewPublishError(
    'review_publish_conflict',
    `another publisher holds the publish lock for PR #${prNumber} ${seat} (${reviewer}) round ${receipt.round} (${receipt.subject_sha}); nothing was posted`,
    2,
  );
  let lock;
  try {
    lock = acquireExclusiveDirectoryLock(canonicalRoot, `${key}.lock`, {
      waitTimeoutMs,
      reclaimStaleOwner: true,
    });
  } catch (error) {
    if (error instanceof ExclusiveLockContentionError) throw contention();
    throw error;
  }
  try {
    try {
      lock.assertOwned();
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) throw contention();
      throw error;
    }
    return run();
  } finally {
    lock.release();
  }
}

function readReceipt(path: string, profile: InstallProfile): ReviewPublishReceipt {
  let bytes: Buffer;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECEIPT_BYTES) {
      throw new Error('receipt must be a regular file of at most 1 MiB');
    }
    bytes = readFileSync(path);
  } catch (error) {
    throw new ReviewPublishError('review_receipt_invalid', 'review receipt is unreadable: ' + errorMessage(error), 2);
  }
  let value: unknown;
  try {
    value = parseJsonText(bytes.toString('utf8'), null);
  } catch (error) {
    if (!(error instanceof FileSyntaxError)) throw error;
    throw new ReviewPublishError('review_receipt_invalid', 'review receipt is not valid JSON', 2);
  }
  return parseReceipt(value, profile);
}

/** The one receipt validator; `review publish` and `review collect` both end here. */
export function parseReceipt(value: unknown, profile: InstallProfile): ReviewPublishReceipt {
  try {
    return validateReviewPublishReceipt(value, profile);
  } catch (error) {
    throw new ReviewPublishError('review_receipt_invalid', errorMessage(error), 2);
  }
}

function partial(message: string, posted: readonly string[], cause?: unknown): ReviewPublishError {
  return new ReviewPublishError('review_publish_partial', message, 5, [...posted], cause === undefined ? undefined : { cause: errorMessage(cause) });
}

/** A POST may have reached GitHub; never retry without inspecting the PR first. */
function unknownOutcome(message: string, posted: readonly string[], cause?: unknown): ReviewPublishError {
  return new ReviewPublishError('review_publish_unknown', message, 5, [...posted], {
    inspect_required: true,
    ...(cause === undefined ? {} : { cause: errorMessage(cause) }),
  });
}

/** The head SHA of the PR now, read through the same gh runner and checks as `publishReceipt`. */
export function readPrHeadSha(input: Omit<ReviewPublishInput, 'seat'>): string {
  try {
    return prHead(input.ghRunner ?? createGhRunner(input.repoRoot, input.ghBin), input.prNumber).headSha.toLowerCase();
  } catch (error) {
    throw new ReviewPublishError('review_publish_provider_unavailable', errorMessage(error), 1);
  }
}

export function publishReview(input: ReviewPublishInput & { readonly receiptPath: string }): ReviewPublishResult {
  const profile = readRecordedInstallProfile(input.env);
  return publishReceiptInternal(input, readReceipt(input.receiptPath, profile), true, profile);
}

/** Publish a receipt that `parseReceipt` already validated under `profile`. */
export function publishReceipt(input: ReviewPublishInput, receipt: ReviewPublishReceipt, profile: InstallProfile): ReviewPublishResult {
  return publishReceiptInternal(input, receipt, false, profile);
}

function publishReceiptInternal(
  input: ReviewPublishInput,
  receipt: ReviewPublishReceipt,
  rejectLiveAutoCollect: boolean,
  profile: InstallProfile,
): ReviewPublishResult {
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
    throw new ReviewPublishError('review_receipt_invalid', 'review publish requires a positive PR number', 2);
  }
  const run = input.ghRunner ?? createGhRunner(input.repoRoot, input.ghBin);
  let pr: PullRequestHead;
  try {
    pr = prHead(run, input.prNumber);
  } catch (error) {
    throw new ReviewPublishError('review_publish_provider_unavailable', errorMessage(error), 1);
  }
  if (receipt.subject_sha !== pr.headSha.toLowerCase()) {
    throw new ReviewPublishError('review_subject_stale',
      'review receipt subject ' + receipt.subject_sha + ' is not the PR head ' + pr.headSha + '; nothing was posted', 2);
  }
  checkOwnerRecord(input.ownerRecord, receipt.round, pr, input.prNumber, profile, run);
  if (rejectLiveAutoCollect) {
    let binding: { readonly seatTerminal: string; readonly watcherTerminal: string } | null;
    try {
      binding = findLiveAutoCollectBinding(input.prNumber, input.seat, receipt.subject_sha, () => repositoryId(run, pr.slug));
    } catch (error) {
      if (error instanceof ReviewPublishError) throw error;
      throw new ReviewPublishError('review_publish_provider_unavailable', 'nothing was posted: ' + errorMessage(error), 1);
    }
    if (binding !== null) {
      throw new ReviewPublishError(
        'review_publish_conflict',
        `PR #${input.prNumber} ${input.seat} has a live auto-collect binding (seat ${binding.seatTerminal}, watcher ${binding.watcherTerminal}); `
        + `let the attention watcher auto-collect PASS or run \`rh review collect --seat ${binding.seatTerminal} --pr ${input.prNumber}\`; nothing was posted`,
        2,
      );
    }
  }
  const claimBody = renderAcceptanceClaim(receipt, input.ownerRecord, input.seat);
  return withPublishLock(pr.slug, input.prNumber, input.seat, receipt, input.lockWaitTimeoutMs ?? DEFAULT_LOCK_WAIT_MS, input.env,
    () => publishReceiptLocked(input, receipt, run, pr, claimBody, profile));
}

function publishReceiptLocked(
  input: ReviewPublishInput,
  receipt: ReviewPublishReceipt,
  run: ReviewPublishGhRunner,
  pr: PullRequestHead,
  claimBody: string,
  profile: InstallProfile,
): ReviewPublishResult {
  let diffLines: ReviewDiffLines;
  let comments: readonly Record<string, unknown>[];
  let alreadyResolved: ReadonlySet<string>;
  try {
    diffLines = prDiffLines(run, pr.slug, input.prNumber);
    comments = prIssueComments(run, pr.slug, input.prNumber);
    alreadyResolved = checkConfirmedThreads(run, pr.slug, input.prNumber, receipt, profile);
  } catch (error) {
    if (error instanceof ReviewPublishError) throw error;
    throw new ReviewPublishError('review_publish_provider_unavailable', 'nothing was posted: ' + errorMessage(error), 1);
  }
  const renderedReview = reviewPayloadFromReceipt(receipt, diffLines);
  const existingRecord = findExistingRecord(comments, pr.slug, input.prNumber, receipt, input.seat, null);
  const existingClaim = existingRecord !== null
    ? null
    : findExistingClaim(comments, pr.slug, input.prNumber, receipt, claimBody);
  const resolvedRecord = existingRecord
    ?? (existingClaim === null ? null : findExistingRecord(comments, pr.slug, input.prNumber, receipt, input.seat, existingClaim));
  const posted: string[] = [];
  const confirmHead = (stage: string, progress = ''): void => {
    let current: PullRequestHead;
    try {
      current = prHead(run, input.prNumber);
    } catch (error) {
      throw partial('the PR head could not be re-read before the ' + stage + progress + '; inspection is required: ' + errorMessage(error), posted, error);
    }
    if (current.slug !== pr.slug || current.headSha.toLowerCase() !== receipt.subject_sha) {
      throw partial('the PR head moved from ' + pr.headSha + ' to ' + current.headSha + ' before the ' + stage
        + '; receipt subject ' + receipt.subject_sha + ' was not published to the ' + stage + progress + '; inspection is required', posted);
    }
  };
  let claimUrl: string;
  let reviewUrl: string;
  let recordUrl: string;
  let threads: number;
  if (resolvedRecord !== null) {
    let existingReviewUrl: string | null;
    try {
      const reviews = prReviews(run, pr.slug, input.prNumber);
      existingReviewUrl = findExistingReview(reviews, pr.slug, input.prNumber, receipt, renderedReview.body, {
        forExistingRecord: true,
        recordReviewerIdentity: resolvedRecord.reviewerIdentity,
      });
    } catch (error) {
      if (error instanceof ReviewPublishError) throw error;
      throw new ReviewPublishError('review_publish_provider_unavailable', 'nothing was posted: ' + errorMessage(error), 1);
    }
    claimUrl = resolvedRecord.claimUrl;
    reviewUrl = existingReviewUrl ?? '';
    recordUrl = resolvedRecord.recordUrl;
    threads = renderedReview.comments.length;
    posted.push(claimUrl);
    if (reviewUrl !== '') posted.push(reviewUrl);
    posted.push(recordUrl);
  } else {
    // Reconcile existing PR reviews whenever a claim already exists (e.g. retry after review succeeded or had an unknown POST outcome).
    let existingReviewUrl: string | null = null;
    if (existingClaim !== null) {
      try {
        const reviews = prReviews(run, pr.slug, input.prNumber);
        existingReviewUrl = findExistingReview(reviews, pr.slug, input.prNumber, receipt, renderedReview.body, {
          forExistingRecord: false,
          posted: [existingClaim],
        });
      } catch (error) {
        if (error instanceof ReviewPublishError) throw error;
        throw new ReviewPublishError('review_publish_provider_unavailable', 'nothing was posted: ' + errorMessage(error), 1, [existingClaim]);
      }
    }
    try {
      claimUrl = existingClaim ?? postComment(run, pr.slug, input.prNumber, claimBody);
    } catch (error) {
      if (error instanceof GhMutationUnknownError) {
        if (error.confirmedUrl !== undefined) posted.push(error.confirmedUrl);
        throw unknownOutcome('the acceptance claim POST outcome is unknown; inspection is required before any retry: ' + errorMessage(error), posted, error);
      }
      throw new ReviewPublishError('review_publish_failed', 'acceptance claim was not posted: ' + errorMessage(error), 1, posted);
    }
    posted.push(claimUrl);
    if (existingReviewUrl !== null) {
      reviewUrl = existingReviewUrl;
      threads = renderedReview.comments.length;
    } else {
      confirmHead('review');
      try {
        ({ url: reviewUrl, threads } = postReview(run, pr.slug, input.prNumber, pr.headSha, renderedReview));
      } catch (error) {
        if (error instanceof GhMutationUnknownError) {
          if (error.confirmedUrl !== undefined && !posted.includes(error.confirmedUrl)) posted.push(error.confirmedUrl);
          throw unknownOutcome('the acceptance review POST outcome is unknown; inspection is required before any retry: ' + errorMessage(error), posted, error);
        }
        throw partial('acceptance review was not posted after the claim: ' + errorMessage(error), posted, error);
      }
    }
    posted.push(reviewUrl);
    confirmHead('record');
    try {
      recordUrl = postComment(run, pr.slug, input.prNumber, renderAcceptanceRecord(receipt, claimUrl, input.ownerRecord, input.seat));
    } catch (error) {
      if (error instanceof GhMutationUnknownError) {
        if (error.confirmedUrl !== undefined) posted.push(error.confirmedUrl);
        throw unknownOutcome('the acceptance record POST outcome is unknown; inspection is required before any retry: ' + errorMessage(error), posted, error);
      }
      throw partial('acceptance record was not posted after the review: ' + errorMessage(error), posted, error);
    }
    posted.push(recordUrl);
  }
  const reply = renderConfirmedReply(receipt, recordUrl);
  const pending = receipt.confirmed_fixed.filter((id) => !alreadyResolved.has(id));
  const resolved: string[] = [];
  if (profile === 'cloud') {
    const path = `repos/${pr.slug}/pulls/${input.prNumber}`;
    for (const id of pending) {
      let stage = 'reply';
      const done = 'record ' + recordUrl + '; resolved threads: ' + (resolved.join(', ') || 'none')
        + '; unresolved threads: ' + pending.slice(resolved.length).join(', ');
      try {
        confirmHead(stage + ' on thread ' + id, '; ' + done);
        const comment = ghJson(run, ['api', `${path}/comments/${id}/replies`, '--hostname', 'github.com', '--method', 'POST', '--input', '-'],
          JSON.stringify({ body: reply }), { mutation: true });
        if (comment.in_reply_to_id !== Number(id) || typeof comment.html_url !== 'string' || comment.html_url === '') {
          throw new GhMutationUnknownError('the reply response does not confirm the write');
        }
        stage = 'resolve';
        confirmHead(stage + ' on thread ' + id, '; ' + done);
        ghValue(run, ['api', `${path}/ccr/comments/${id}/resolve`, '--hostname', 'github.com', '--method', 'POST'],
          undefined, { mutation: true, empty: true });
        try {
          const threads = readRestReviewThreads(args => ghValue(run, [...args, '--hostname', 'github.com']), path);
          if (!threads.some(thread => thread.root_id === Number(id) && thread.resolved)) throw new Error('thread is not resolved');
        } catch (error) {
          throw new GhMutationUnknownError('the resolve readback does not confirm the write', error);
        }
      } catch (error) {
        if (error instanceof ReviewPublishError) throw error;
        if (error instanceof GhMutationUnknownError) throw unknownOutcome('the ' + stage + ' outcome on thread ' + id + ' is unknown; ' + done + '; inspection is required before any retry: ' + errorMessage(error), posted, error);
        throw partial('the ' + stage + ' on thread ' + id + ' failed after the record; ' + done + ': ' + errorMessage(error), posted, error);
      }
      resolved.push(id);
    }
  } else {
    for (const id of pending) {
      // Only the mutation payload confirms a thread write; any other answer may
      // follow an accepted write, so it is an unknown outcome.
      for (const [stage, args, confirmed] of [
        ['reply', ['-f', 'query=' + REPLY_MUTATION, '-f', 'id=' + id, '-f', 'body=' + reply],
          (data: unknown) => { const url = field(field(field(data, 'addPullRequestReviewThreadReply'), 'comment'), 'url'); return typeof url === 'string' && url !== ''; }],
        ['resolve', ['-f', 'query=' + RESOLVE_MUTATION, '-f', 'id=' + id],
          (data: unknown) => field(field(field(data, 'resolveReviewThread'), 'thread'), 'isResolved') === true],
      ] as const) {
        const done = 'record ' + recordUrl + '; resolved threads: ' + (resolved.join(', ') || 'none')
          + '; unresolved threads: ' + pending.slice(resolved.length).join(', ');
        confirmHead(stage + ' on thread ' + id, '; ' + done);
        try {
          const response = ghJson(run, ['api', 'graphql', '--hostname', 'github.com', ...args], undefined, { mutation: true });
          if (!confirmed(response.data)) throw new GhMutationUnknownError('the ' + stage + ' response does not confirm the write');
        } catch (error) {
          if (error instanceof GhMutationUnknownError) throw unknownOutcome('the ' + stage + ' outcome on thread ' + id + ' is unknown; ' + done + '; inspection is required before any retry: ' + errorMessage(error), posted, error);
          throw partial('the ' + stage + ' on thread ' + id + ' failed after the record; ' + done + ': ' + errorMessage(error), posted, error);
        }
      }
      resolved.push(id);
    }
  }
  return Object.freeze({
    ok: true as const,
    pr: input.prNumber,
    head_sha: pr.headSha,
    round: receipt.round,
    claim_url: claimUrl,
    review_url: reviewUrl,
    record_url: recordUrl,
    threads,
    resolved_threads: Object.freeze(resolved),
    already_resolved_threads: Object.freeze(receipt.confirmed_fixed.filter((id) => alreadyResolved.has(id))),
  });
}
