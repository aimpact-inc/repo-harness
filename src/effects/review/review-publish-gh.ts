import { spawnSync } from 'child_process';
import type { ClosingIssueReference } from '../../core/publication/closing-references';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { readRestReviewThreads } from '../publication/merge-readiness-reviews';
import { CLOUD_CLOSING_REFERENCES_LIMIT, readClosingIssueReferences, readSidebarIssueReferences, type ProviderJsonValue } from '../publication/merge-readiness-transport';
import {
  acceptanceReviewRound,
  patchRightLines,
  reviewerIdentity,
  reviewPayloadFromReceipt,
  type ReviewDiffLines,
  type ReviewPublishReceipt,
  type ReviewRecordSeat,
} from '../../core/review/review-publish';
import { isRecord } from '../../core/evidence/is-record';
import { errorMessage } from '../../core/evidence/error-message';
import {
  commentId,
  field as commentField,
  parseAcceptanceRecord,
  WRITE_ACCESS,
  type BoardCommentV1,
} from '../../core/board/source';

export type ReviewPublishErrorCode =
  | 'review_receipt_invalid'
  | 'review_subject_stale'
  | 'review_publish_conflict'
  | 'review_publish_partial'
  | 'review_publish_unknown'
  | 'review_publish_provider_unavailable'
  | 'review_publish_failed';

/** A publish failure carries its exit code and the URLs that already exist. */
export class ReviewPublishError extends Error {
  readonly exitCode: number;
  constructor(readonly code: ReviewPublishErrorCode, message: string, exitCode: number,
    readonly posted: readonly string[] = [], readonly details?: unknown) {
    super(message);
    this.name = 'ReviewPublishError';
    this.exitCode = exitCode;
  }
}

export interface ReviewPublishGhResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export type ReviewPublishGhRunner = (args: readonly string[], input?: string) => ReviewPublishGhResult;

const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER = 4 * 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const HARD_STOP_ROUND = 5;
const THREAD_QUERY = 'query($id: ID!) { node(id: $id) { __typename ... on PullRequestReviewThread { isResolved '
  + 'pullRequest { number repository { nameWithOwner } } comments(first: 1) { nodes { pullRequestReview { authorAssociation body } } } } } }';
const OWNER_RECORD_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pull|issues)\/([0-9]+)#issuecomment-[0-9]+$/;

export function createGhRunner(repoRoot: string, ghBin?: string): ReviewPublishGhRunner {
  const bin = ghBin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh';
  return (args, input) => {
    const result = spawnSync(bin, [...args], {
      cwd: repoRoot,
      env: { ...process.env, GH_HOST: 'github.com' },
      input,
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', ...(result.error ? { error: result.error } : {}) };
  };
}

/**
 * A mutation ended without a confirmed provider answer. GitHub may have
 * accepted it, so the caller must report an unknown outcome, keep the URLs it
 * already confirmed, and require inspection before any retry.
 */
export class GhMutationUnknownError extends Error {
  constructor(message: string, readonly cause?: unknown, readonly confirmedUrl?: string) {
    super(message);
    this.name = 'GhMutationUnknownError';
  }
}

/** A mutation returned a provider error, so it was confirmed not to post. */
class GhMutationRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhMutationRejectedError';
  }
}

export function ghValue(
  run: ReviewPublishGhRunner,
  args: readonly string[],
  input?: string,
  options: { readonly mutation?: boolean; readonly empty?: boolean } = {},
): ProviderJsonValue {
  const result = run(args, input);
  if (result.error || result.status === null) {
    const detail = result.error?.message ?? 'request ended without a provider status';
    const message = 'gh ' + args.join(' ') + ' outcome is unknown: ' + detail;
    if (options.mutation) throw new GhMutationUnknownError(message, result.error);
    throw new Error('gh ' + args.join(' ') + ' failed: ' + detail);
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || 'exit ' + String(result.status);
    const message = 'gh ' + args.join(' ') + ' failed: ' + detail;
    if (options.mutation) {
      // Only a provider 4xx answer confirms that the write was refused. A
      // transport failure (EOF), a 5xx, or an exit without an HTTP status may
      // follow an accepted POST, so it stays unknown and is never retried.
      const status = /\bHTTP (\d{3})\b/.exec(result.stderr)?.[1];
      const httpStatus = status === undefined ? null : Number(status);
      if (httpStatus === null || httpStatus < 400 || httpStatus >= 500) throw new GhMutationUnknownError(message);
      throw new GhMutationRejectedError(message);
    }
    throw new Error(message);
  }
  if (options.empty && result.stdout.trim() === '') return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    const message = 'gh ' + args.join(' ') + ' returned invalid JSON';
    if (options.mutation) throw new GhMutationUnknownError(message);
    throw new Error(message);
  }
}

export function ghJson(
  run: ReviewPublishGhRunner,
  args: readonly string[],
  input?: string,
  options: { readonly mutation?: boolean } = {},
): Record<string, unknown> {
  const value = ghValue(run, args, input, options);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    const message = 'gh ' + args.join(' ') + ' returned a non-object';
    if (options.mutation) throw new GhMutationUnknownError(message);
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

export interface PullRequestHead {
  readonly slug: string;
  readonly headSha: string;
  readonly base: { readonly sha: string; readonly isDefault: boolean } | null;
}

export function prHead(run: ReviewPublishGhRunner, prNumber: number): PullRequestHead {
  const value = ghJson(run, ['api', `repos/{owner}/{repo}/pulls/${prNumber}`, '--hostname', 'github.com']);
  const head = value.head;
  const headSha = isRecord(head) ? head.sha : undefined;
  if (value.number !== prNumber || typeof headSha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
    throw new Error('GitHub returned an invalid PR number or head SHA');
  }
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([0-9]+)$/.exec(typeof value.html_url === 'string' ? value.html_url : '');
  if (!match || Number(match[2]) !== prNumber) throw new Error('GitHub returned a URL that does not match the requested PR');
  const base = value.base;
  const closingBase = isRecord(base) && typeof base.sha === 'string' && typeof base.ref === 'string'
    && isRecord(base.repo) && typeof base.repo.default_branch === 'string'
    ? { sha: base.sha, isDefault: base.ref === base.repo.default_branch }
    : null;
  return { slug: match[1]!, headSha, base: closingBase };
}

/** Read every page of a list endpoint; a read that ends early or exceeds the page cap fails. */
function ghPages(run: ReviewPublishGhRunner, endpoint: string): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const args = ['api', endpoint + '?per_page=' + PAGE_SIZE + '&page=' + page, '--hostname', 'github.com'];
    const value = ghValue(run, args);
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'object' || entry === null)) throw new Error('gh ' + args.join(' ') + ' returned a non-list');
    items.push(...(value as Record<string, unknown>[]));
    if (value.length < PAGE_SIZE) return items;
  }
  throw new Error(endpoint + ' lists more than ' + MAX_PAGES * PAGE_SIZE + ' entries');
}

export function prDiffLines(run: ReviewPublishGhRunner, slug: string, prNumber: number): ReviewDiffLines {
  const lines = new Map<string, ReadonlySet<number>>();
  for (const file of ghPages(run, 'repos/' + slug + '/pulls/' + prNumber + '/files')) {
    if (typeof file.filename !== 'string') throw new Error('provider listed a changed file without a name');
    lines.set(file.filename, patchRightLines(typeof file.patch === 'string' ? file.patch : undefined));
  }
  return lines;
}

export function prIssueComments(run: ReviewPublishGhRunner, slug: string, prNumber: number): readonly Record<string, unknown>[] {
  return ghPages(run, 'repos/' + slug + '/issues/' + prNumber + '/comments');
}

export function prReviews(run: ReviewPublishGhRunner, slug: string, prNumber: number): readonly Record<string, unknown>[] {
  return ghPages(run, 'repos/' + slug + '/pulls/' + prNumber + '/reviews');
}

export function repositoryId(run: ReviewPublishGhRunner, slug: string): string {
  const id = ghJson(run, ['api', 'repos/' + slug, '--hostname', 'github.com']).id;
  if (!Number.isSafeInteger(id) || (id as number) < 1) throw new Error('provider returned no valid repository id for ' + slug);
  return String(id);
}

const normalizeNewlines = (text: string): string => text.replace(/\r\n/gu, '\n');

const hasWriteAccess = (entry: Record<string, unknown>): boolean =>
  typeof entry.author_association === 'string' && WRITE_ACCESS.has(entry.author_association);

/**
 * Normalize a receipt model string to match `parseAcceptanceRecord`'s `row.model`
 * (`null` when absent, blank, or `'unobserved'`; trimmed otherwise).
 */
export function reviewRecordModel(actualModel: string | null): string | null {
  if (actualModel === null) return null;
  const trimmed = actualModel.trim();
  return trimmed === '' || trimmed === 'unobserved' ? null : trimmed;
}

/**
 * The URL of this reviewer's acceptance claim already on the PR for this
 * subject, round and agent, or null. A dual round has two reviews of one
 * subject (`acceptor.md` section 2.2), including `gatekeeper` and
 * `gatekeeper-light` which both publish with `Seat: gatekeeper`, so `(round,
 * subject, agent)` partitions the claim identity across both seat labels:
 * another agent posts its own claim even under the same seat, while a claim of
 * the same `(round, subject, agent)` with other fields (seat, tier, owner
 * record) is a conflict: a second claim would be ambiguous and an overwrite is
 * not allowed.
 */
export function findExistingClaim(
  comments: readonly Record<string, unknown>[],
  slug: string,
  prNumber: number,
  receipt: ReviewPublishReceipt,
  body: string,
): string | null {
  const normalizedBody = normalizeNewlines(body);
  const agentLine = normalizedBody.split('\n').find((line) => line.startsWith('Agent: '))!;
  const roundLine = 'Round: ' + receipt.round;
  const subjectLine = 'Subject: ' + receipt.subject_sha;
  const claims = comments.filter((comment) => {
    if (!hasWriteAccess(comment) || typeof comment.body !== 'string') return false;
    const normalized = normalizeNewlines(comment.body);
    if (!normalized.startsWith('repo-harness acceptance claim\n')) return false;
    const lines = normalized.split('\n');
    return lines.includes(roundLine) && lines.includes(subjectLine) && lines.includes(agentLine);
  });
  const conflict = claims.find((comment) => normalizeNewlines(comment.body as string).trimEnd() !== normalizedBody.trimEnd());
  if (conflict !== undefined) {
    throw new ReviewPublishError('review_publish_conflict',
      'the PR already has an acceptance claim for subject ' + receipt.subject_sha + ' round ' + receipt.round + ' with other fields; nothing was posted: '
      + String(conflict.html_url), 2);
  }
  return claims.length === 0 ? null : postedUrl(claims[0]!, slug, prNumber, false);
}

export interface ExistingAcceptanceRecord {
  readonly recordUrl: string;
  readonly claimUrl: string;
  readonly reviewerIdentity: string | null;
}

/**
 * The first write-access acceptance record already on the PR for this seat,
 * reviewer identity, round, subject SHA and verdict, or null. A record for the
 * same reviewer identity, round and subject SHA with a different seat or
 * verdict fails closed as a conflict.
 */
export function findExistingRecord(
  comments: readonly Record<string, unknown>[],
  slug: string,
  prNumber: number,
  receipt: ReviewPublishReceipt,
  seat: ReviewRecordSeat,
  matchingClaimUrl: string | null,
): ExistingAcceptanceRecord | null {
  const claimSeats = new Map<string, ReviewRecordSeat>();
  for (const comment of comments) {
    if (!hasWriteAccess(comment) || typeof comment.body !== 'string' || typeof comment.html_url !== 'string') continue;
    const normalized = normalizeNewlines(comment.body);
    if (!normalized.startsWith('repo-harness acceptance claim\n')) continue;
    const id = commentId(comment.html_url);
    const claimSeat = commentField(normalized, 'Seat');
    if (id !== null && (claimSeat === 'gatekeeper' || claimSeat === 'reviewer')) claimSeats.set(id, claimSeat);
  }
  const matchingClaimId = matchingClaimUrl === null ? null : commentId(matchingClaimUrl);
  const expectedModel = reviewRecordModel(receipt.reviewer.actual_model);
  let matched: ExistingAcceptanceRecord | null = null;
  for (const comment of comments) {
    if (!hasWriteAccess(comment) || typeof comment.body !== 'string' || typeof comment.html_url !== 'string') continue;
    const normalized = normalizeNewlines(comment.body);
    if (normalized.split('\n', 1)[0]!.trim() !== 'repo-harness acceptance record') continue;
    const boardComment: BoardCommentV1 = {
      url: comment.html_url,
      created_at: typeof comment.created_at === 'string' ? comment.created_at : '',
      author_association: comment.author_association as string,
      body: normalized,
    };
    const rows = parseAcceptanceRecord(boardComment);
    if (rows === null) continue;
    for (const row of rows) {
      if (row.round !== receipt.round || row.subject_sha !== receipt.subject_sha) continue;
      const matchesClaim = matchingClaimId !== null && row.claim === matchingClaimId;
      const rowSeat = row.seat
        ?? (row.claim === null ? null : claimSeats.get(row.claim) ?? (matchesClaim ? seat : null));
      const matchesReviewer = row.harness === receipt.reviewer.harness && row.model === expectedModel;
      if (!matchesClaim && !matchesReviewer) continue;
      if (rowSeat === null) continue;
      if (rowSeat !== seat) {
        throw new ReviewPublishError('review_publish_conflict',
          'the PR already has an acceptance record for ' + rowSeat + ' (' + reviewerIdentity(receipt) + ') subject ' + receipt.subject_sha + ' round ' + receipt.round
          + '; nothing was posted: ' + comment.html_url, 2);
      }
      if (row.verdict !== receipt.verdict) {
        throw new ReviewPublishError('review_publish_conflict',
          'the PR already has an acceptance record for ' + seat + ' (' + reviewerIdentity(receipt) + ') subject ' + receipt.subject_sha + ' round ' + receipt.round
          + ' with verdict ' + row.verdict + '; nothing was posted: ' + comment.html_url, 2);
      }
      if (row.claim === null) continue;
      const rawClaimUrl = commentField(normalized, 'Claim');
      if (rawClaimUrl === null) continue;
      let claimUrl: string;
      let recordUrl: string;
      try {
        claimUrl = postedUrl({ html_url: rawClaimUrl }, slug, prNumber, false);
        recordUrl = postedUrl(comment, slug, prNumber, false);
      } catch {
        continue;
      }
      if (matched === null) {
        matched = {
          recordUrl,
          claimUrl,
          reviewerIdentity: row.harness === null ? null : row.harness + ' (' + (row.model ?? 'unobserved') + ')',
        };
      }
    }
  }
  return matched;
}

/**
 * Reconcile existing write-access PR reviews for this receipt before any review
 * POST (or when returning URLs for an existing acceptance record). Before a
 * review POST, any matching review with a wrong commit, wrong state, or
 * different rendered body fails closed instead of posting a second review.
 */
export function findExistingReview(
  reviews: readonly Record<string, unknown>[],
  slug: string,
  prNumber: number,
  receipt: ReviewPublishReceipt,
  expectedBody: string,
  options: {
    readonly forExistingRecord: boolean;
    readonly recordReviewerIdentity?: string | null;
    readonly posted?: readonly string[];
  },
): string | null {
  const normalizedExpected = normalizeNewlines(expectedBody).trimEnd();
  const roundLine = 'Round: ' + receipt.round;
  const subjectLine = 'Subject: ' + receipt.subject_sha;
  const verdictLine = 'Verdict: ' + receipt.verdict;
  const expectedReviewers = new Set<string>(['Reviewer: ' + reviewerIdentity(receipt)]);
  if (options.forExistingRecord && options.recordReviewerIdentity) {
    expectedReviewers.add('Reviewer: ' + options.recordReviewerIdentity);
  }
  const matched = reviews.filter((review) => {
    if (!hasWriteAccess(review) || typeof review.body !== 'string') return false;
    const normalized = normalizeNewlines(review.body);
    if (!normalized.startsWith('repo-harness acceptance review\n')) return false;
    const lines = normalized.split('\n');
    return lines.includes(roundLine)
      && lines.includes(subjectLine)
      && lines.some((line) => expectedReviewers.has(line));
  });
  const sameCommit = (review: Record<string, unknown>): boolean =>
    typeof review.commit_id === 'string' && review.commit_id.toLowerCase() === receipt.subject_sha;
  if (options.forExistingRecord) {
    const valid = matched.find((review) =>
      sameCommit(review)
      && review.state === 'COMMENTED'
      && normalizeNewlines(review.body as string).split('\n').includes(verdictLine));
    return valid === undefined ? null : postedUrl(valid, slug, prNumber, true);
  }
  if (matched.length === 0) return null;
  const bad = matched.find((review) =>
    !sameCommit(review)
    || review.state !== 'COMMENTED'
    || normalizeNewlines(review.body as string).trimEnd() !== normalizedExpected);
  if (bad !== undefined) {
    const posted = [...(options.posted ?? [])];
    if (typeof bad.html_url === 'string' && !posted.includes(bad.html_url)) posted.push(bad.html_url);
    throw new ReviewPublishError('review_publish_conflict',
      'the PR already has an acceptance review for subject ' + receipt.subject_sha + ' round ' + receipt.round
      + ' with unexpected fields, commit or state; inspection is required: ' + String(bad.html_url), 2, posted);
  }
  return postedUrl(matched[0]!, slug, prNumber, true);
}

function postedUrl(value: Record<string, unknown>, slug: string, prNumber: number, review: boolean): string {
  const url = value.html_url;
  const pattern = review
    ? new RegExp('^https://github\\.com/' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/pull/' + prNumber + '#pullrequestreview-[0-9]+$')
    : new RegExp('^https://github\\.com/' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/(?:pull|issues)/' + prNumber + '#.+$');
  if (typeof url !== 'string' || !pattern.test(url)) throw new Error('provider returned no stable ' + (review ? 'review' : 'comment') + ' URL');
  return url;
}

export function postComment(run: ReviewPublishGhRunner, slug: string, prNumber: number, body: string): string {
  const value = ghJson(run, ['api', 'repos/' + slug + '/issues/' + prNumber + '/comments', '--hostname', 'github.com', '--method', 'POST', '--input', '-'],
    JSON.stringify({ body }), { mutation: true });
  try {
    return postedUrl(value, slug, prNumber, false);
  } catch (error) {
    throw new GhMutationUnknownError(errorMessage(error), error);
  }
}

export function postReview(
  run: ReviewPublishGhRunner,
  slug: string,
  prNumber: number,
  headSha: string,
  rendered: ReturnType<typeof reviewPayloadFromReceipt>,
): { readonly url: string; readonly threads: number } {
  const payload = {
    commit_id: headSha,
    event: 'COMMENT',
    body: rendered.body,
    ...(rendered.comments.length ? { comments: rendered.comments } : {}),
  };
  const value = ghJson(run, ['api', 'repos/' + slug + '/pulls/' + prNumber + '/reviews', '--hostname', 'github.com', '--method', 'POST', '--input', '-'], JSON.stringify(payload), { mutation: true });
  let reviewUrl: string;
  try {
    reviewUrl = postedUrl(value, slug, prNumber, true);
  } catch (error) {
    throw new GhMutationUnknownError(errorMessage(error), error);
  }
  try {
    if (value.commit_id !== headSha) throw new Error('provider review does not bind the requested head SHA');
    if (value.state !== 'COMMENTED') throw new Error('provider review state is ' + String(value.state) + ', not COMMENTED');
  } catch (error) {
    // The provider returned a stable review URL, so a review exists even though
    // its binding is wrong. Keep that URL for inspection instead of discarding it.
    throw new GhMutationUnknownError(errorMessage(error), error, reviewUrl);
  }
  return { url: reviewUrl, threads: rendered.comments.length };
}

export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * Each confirmed id must be a thread of this PR that an earlier round
 * of `review publish` opened: its first comment belongs to a review whose
 * first line is the acceptance-review header and whose author has write
 * access. This is the rule `protocolComments` applies to acceptance records:
 * bot and outside accounts fail it, and a write-access account that copies
 * the header could already post a PASS record or resolve the thread itself.
 * A thread that passes the rule but is already resolved (an overlapping
 * confirmation from another reviewer) is returned, and publish leaves it as is.
 */
export function checkConfirmedThreads(
  run: ReviewPublishGhRunner,
  slug: string,
  prNumber: number,
  receipt: ReviewPublishReceipt,
  profile: InstallProfile,
): ReadonlySet<string> {
  const alreadyResolved = new Set<string>();
  if (receipt.confirmed_fixed.length === 0) return alreadyResolved;
  if (profile === 'cloud') {
    const path = `repos/${slug}/pulls/${prNumber}`;
    const threads = readRestReviewThreads(args => ghValue(run, [...args, '--hostname', 'github.com']), path);
    const reviews = new Map(prReviews(run, slug, prNumber).map(review => [review.id, review]));
    for (const id of receipt.confirmed_fixed) {
      const thread = threads.find(entry => String(entry.root_id) === id);
      const review = reviews.get(thread?.comments[0]?.pull_request_review_id);
      const body = review?.body;
      const association = review?.author_association;
      const round = typeof body === 'string' ? acceptanceReviewRound(body) : null;
      const reason = thread === undefined ? 'is not a review thread on PR ' + slug + '#' + prNumber
        : round === null ? 'was not opened by review publish'
          : typeof association !== 'string' || !WRITE_ACCESS.has(association) ? 'was opened by an account without write access (' + String(association) + ')'
            : round >= receipt.round ? 'is from round ' + round + ', not an earlier round than ' + receipt.round
              : null;
      if (reason !== null) throw new ReviewPublishError('review_receipt_invalid', 'confirmed_fixed root comment ' + id + ' ' + reason + '; nothing was posted', 2);
      if (thread?.resolved) alreadyResolved.add(id);
    }
    return alreadyResolved;
  }
  for (const id of receipt.confirmed_fixed) {
    const node = field(field(ghJson(run, ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + THREAD_QUERY, '-f', 'id=' + id]), 'data'), 'node');
    const pr = field(node, 'pullRequest');
    const first = field(field(field(node, 'comments'), 'nodes'), '0');
    const review = field(first, 'pullRequestReview');
    const body = field(review, 'body');
    const association = field(review, 'authorAssociation');
    const round = typeof body === 'string' ? acceptanceReviewRound(body) : null;
    const reason = field(node, '__typename') !== 'PullRequestReviewThread' ? 'is not a review thread'
      : field(pr, 'number') !== prNumber || field(field(pr, 'repository'), 'nameWithOwner') !== slug ? 'is not on PR ' + slug + '#' + prNumber
        : typeof field(node, 'isResolved') !== 'boolean' ? 'has no resolved state'
          : round === null ? 'was not opened by review publish'
            : typeof association !== 'string' || !WRITE_ACCESS.has(association) ? 'was opened by an account without write access (' + String(association) + ')'
              : round >= receipt.round ? 'is from round ' + round + ', not an earlier round than ' + receipt.round
                : null;
    if (reason !== null) throw new ReviewPublishError('review_receipt_invalid', 'confirmed_fixed thread ' + id + ' ' + reason + '; nothing was posted', 2);
    if (field(node, 'isResolved') === true) alreadyResolved.add(id);
  }
  return alreadyResolved;
}

/**
 * Round above the hard stop needs the owner's decision comment on this PR or
 * on an issue GitHub links for closing. The cloud can prove a Development
 * sidebar connection. On other bases the local path requests manual links.
 */
export function checkOwnerRecord(
  ownerRecord: string | undefined,
  round: number,
  pr: PullRequestHead,
  prNumber: number,
  profile: InstallProfile,
  run: ReviewPublishGhRunner,
): void {
  if (round <= HARD_STOP_ROUND) {
    if (ownerRecord !== undefined) throw new ReviewPublishError('review_receipt_invalid', '--owner-record applies only to a round above ' + HARD_STOP_ROUND, 2);
    return;
  }
  if (ownerRecord === undefined) {
    throw new ReviewPublishError('review_receipt_invalid', 'round must be an integer from 1 to ' + HARD_STOP_ROUND + ' unless --owner-record names the owner decision comment', 2);
  }
  const match = OWNER_RECORD_PATTERN.exec(ownerRecord);
  let onThisTarget = false;
  if (match !== null && match[1] === pr.slug) {
    if (match[2] === 'pull') {
      onThisTarget = Number(match[3]) === prNumber;
    } else {
      try {
        if (pr.base === null) throw new Error('GitHub returned no base and default branch for the PR');
        const read = (args: readonly string[]) => ghValue(run, [...args, '--hostname', 'github.com']);
        const selection = { repository: pr.slug, number: prNumber, head: pr.headSha, base: pr.base.sha };
        const invalid = (message: string): never => { throw new Error(message); };
        const matchesIssue = (ref: ClosingIssueReference) =>
          ref.repository.toLowerCase() === pr.slug.toLowerCase() && ref.number === Number(match[3]);
        if (profile === 'cloud') {
          if (readSidebarIssueReferences(read, selection, invalid).some(matchesIssue)) return;
          throw new Error('GitHub REST did not prove an active Development sidebar connection for the owner-record issue.');
        }
        const linked = readClosingIssueReferences(read, { ...selection, manualOnly: !pr.base.isDefault }, invalid);
        if (linked.has_next_page) throw new Error('GitHub closing issues were not exhaustively observed');
        onThisTarget = linked.references.some(matchesIssue);
      } catch (error) {
        const message = errorMessage(error);
        throw new ReviewPublishError('review_publish_provider_unavailable',
          profile === 'cloud' ? `${message} ${CLOUD_CLOSING_REFERENCES_LIMIT}` : message, 1);
      }
    }
  }
  if (!onThisTarget) {
    throw new ReviewPublishError('review_receipt_invalid', '--owner-record must be a comment URL on PR ' + prNumber + ' or an issue it closes in ' + pr.slug, 2);
  }
}
