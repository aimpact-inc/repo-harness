import { isNonNullGitOid } from '../../core/evidence/git-oid';
import type { RequiredCheckFailureEvidenceV1 } from '../../core/evidence/required-check-evidence';
import type { GeneratedArtifactsFactsV1 } from '../../core/publication/generated-artifacts';
import type {
  ProviderMergeReadinessFactsV1,
  RequiredCheckCoverageFactsV1,
} from '../../core/publication/merge-readiness';
import type { ProviderCheck } from './merge-readiness-checks';
import { isRecord } from '../../core/evidence/is-record';
import { type ProviderIdentityData, type ProviderReader } from './merge-readiness-transport';

export function identityBytes(identity: ProviderIdentityData): string {
  const { body: _body, ...fences } = identity;
  return JSON.stringify(fences);
}

/** The provider's changed-file count; it must be present, because it sets the exact page count. */
function changedFiles(value: unknown, reader: ProviderReader): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    reader.fail('provider_data_incomplete', 'provider PR changedFiles is invalid');
  }
  return Number(value);
}

export function parseProviderPullRequestIdentity(
  prNumber: number,
  repoValue: unknown,
  prValue: unknown,
  reader: ProviderReader,
): ProviderIdentityData {
  const repo = reader.object(repoValue, 'provider repository');
  const pr = reader.object(prValue, 'provider PR');
  const number = pr.number;
  if (!Number.isInteger(number) || number !== prNumber) {
    reader.fail('provider_data_incomplete', 'provider PR number does not match the requested PR');
  }
  const head = reader.object(pr.head, 'provider PR head');
  const base = reader.object(pr.base, 'provider PR base');
  const baseRepo = reader.object(base.repo, 'provider PR base repository');
  if (baseRepo.id !== repo.id || baseRepo.node_id !== repo.node_id || baseRepo.full_name !== repo.full_name) {
    reader.fail('provider_data_incomplete', 'provider PR base repository does not match the selection');
  }
  if (typeof pr.draft !== 'boolean' || typeof pr.merged !== 'boolean'
    || (pr.state !== 'open' && pr.state !== 'closed') || (pr.merged && pr.state !== 'closed')) {
    reader.fail('provider_data_incomplete', 'provider PR state is invalid');
  }
  if (pr.mergeable !== null && typeof pr.mergeable !== 'boolean') {
    reader.fail('provider_data_incomplete', 'provider PR mergeable is invalid');
  }
  if (pr.body !== null && typeof pr.body !== 'string') reader.fail('provider_data_incomplete', 'provider PR body is invalid');
  if (!isNonNullGitOid(head.sha) || !isNonNullGitOid(base.sha)) reader.fail('provider_data_incomplete', 'provider PR head or base SHA is invalid');
  return Object.freeze({
    provider_repo_id: reader.string(repo.node_id, 'provider repository node_id'),
    repo_name_with_owner: reader.string(repo.full_name, 'provider repository full_name'),
    pr_number: prNumber,
    pr_url: reader.string(pr.html_url, 'provider PR URL'),
    state: pr.merged ? 'MERGED' : pr.state.toUpperCase(),
    is_draft: pr.draft,
    head_sha: head.sha,
    head_ref: reader.string(head.ref, 'provider PR head ref'),
    base_sha: base.sha,
    base_ref: reader.string(base.ref, 'provider PR base ref'),
    body: pr.body ?? '',
    review_decision: null,
    changed_files: changedFiles(pr.changed_files, reader),
    mergeable: pr.mergeable === null ? 'UNKNOWN' : pr.mergeable ? 'MERGEABLE' : 'CONFLICTING',
  });
}

class ReviewSourceError extends Error {}

type ReadGithub = (args: readonly string[]) => unknown;

/** Read all pages through gh's REST Link handling. */
export function readReviewRows(read: ReadGithub, path: string): Record<string, unknown>[] {
  const pages = read(['api', `${path}?per_page=100`, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new ReviewSourceError(`${path} returned an invalid page list`);
  }
  const rows: unknown[] = pages.flat();
  if (!rows.every(isRecord)) throw new ReviewSourceError(`${path} returned an invalid row`);
  return rows;
}

export interface RestReviewThread {
  readonly root_id: number;
  readonly resolved: boolean;
  readonly comments: readonly Record<string, unknown>[];
}

/** The CCR route supplies resolution and comment IDs. Native REST supplies the comment fields. */
export function readRestReviewThreads(read: ReadGithub, path: string): RestReviewThread[] {
  const comments = readReviewRows(read, `${path}/comments`);
  if (comments.length === 0) return [];
  const threads = read(['api', `${path}/ccr/review_threads`]);
  if (!Array.isArray(threads)) throw new ReviewSourceError('provider review thread list is invalid');
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  if (byId.size !== comments.length) throw new ReviewSourceError('provider returned duplicate review comments');
  const result = threads.map((thread: unknown) => {
    if (!isRecord(thread) || typeof thread.resolved !== 'boolean' || !Array.isArray(thread.comment_ids) || thread.comment_ids.length === 0) {
      throw new ReviewSourceError('provider review thread is incomplete');
    }
    const commentIds = thread.comment_ids;
    const rootId = commentIds[0];
    const entries = commentIds.map((id: unknown, index) => {
      const comment = byId.get(id);
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || comment === undefined
        || (index === 0 ? comment.in_reply_to_id != null : comment.in_reply_to_id !== rootId)) {
        throw new ReviewSourceError('provider review thread does not match its comments');
      }
      byId.delete(id);
      return comment;
    });
    return { root_id: Number(rootId), resolved: thread.resolved, comments: entries };
  });
  if (byId.size !== 0) throw new ReviewSourceError('provider review threads do not cover all review comments');
  return result;
}

/** Latest opinionated review per author. Comment-only reviews leave that opinion in effect. */
function latestOpinionatedReviews(reviews: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const latest = new Map<number, Record<string, unknown>>();
  for (const review of reviews) {
    if (review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED' && review.state !== 'DISMISSED') {
      throw new ReviewSourceError('provider review state is invalid');
    }
    if (typeof review.id !== 'number' || !Number.isSafeInteger(review.id) || review.id < 1) {
      throw new ReviewSourceError('provider review ID is invalid');
    }
    const authorId = isRecord(review.user) ? review.user.id : null;
    if (review.user !== null && (typeof authorId !== 'number' || !Number.isSafeInteger(authorId) || authorId < 1)) {
      throw new ReviewSourceError('provider review author is invalid');
    }
    // A deleted author cannot erase another author's outstanding review.
    latest.set(typeof authorId === 'number' ? authorId : -review.id, review);
  }
  return [...latest.values()];
}

function commentAuthorType(comment: Record<string, unknown>, reader: ProviderReader): string | null {
  if (comment.user === null) return null;
  return reader.string(reader.object(comment.user, 'provider review comment user').type, 'provider review comment user type');
}

function requireReviewSource<T>(reader: ProviderReader, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof ReviewSourceError)) throw error;
    return reader.fail('provider_data_incomplete', error.message, error);
  }
}

export function observeProviderReviewDecision(identity: ProviderIdentityData, reader: ProviderReader): 'CHANGES_REQUESTED' | null {
  const path = `repos/${identity.repo_name_with_owner}/pulls/${identity.pr_number}/reviews`;
  return requireReviewSource(reader, () => latestOpinionatedReviews(readReviewRows(reader.gh, path))
    .some(review => review.state === 'CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : null);
}

function graphThreadComments(
  thread: Record<string, unknown>,
  reader: ProviderReader,
): { readonly connection: Record<string, unknown>; readonly nodes: readonly unknown[] } {
  const connection = reader.object(thread.comments, 'provider review thread comments');
  if (!Array.isArray(connection.nodes)) reader.fail('provider_data_incomplete', 'provider review thread comments are invalid');
  return { connection, nodes: connection.nodes };
}

function graphCommentAuthorType(comment: unknown, reader: ProviderReader): string | null {
  const author = reader.object(comment, 'provider review thread comment').author;
  if (author === null) return null;
  const type = reader.object(author, 'provider review thread comment author').__typename;
  if (typeof type !== 'string') reader.fail('provider_data_incomplete', 'provider review thread comment author type is invalid');
  return type;
}

/**
 * Review bots (Codex, Copilot, CodeRabbit and others) post advisory threads, so
 * a thread that a GitHub App account started does not count as unresolved. A
 * thread with no first comment or a deleted author still does.
 */
function graphBotStartedThread(comments: readonly unknown[], reader: ProviderReader): boolean {
  return comments[0] !== undefined && graphCommentAuthorType(comments[0], reader) === 'Bot';
}

/**
 * Life-cycle rule (2) needs a response to each review-bot thread: a later
 * comment from an author that is not a bot. A deleted author is not proof of a
 * response. The comment pages matter only when the read nodes hold no response.
 */
function graphBotThreadAnswered(comments: ReturnType<typeof graphThreadComments>, reader: ProviderReader): boolean {
  if (comments.nodes.slice(1).some(comment => { const type = graphCommentAuthorType(comment, reader); return type !== null && type !== 'Bot'; })) return true;
  if (reader.object(comments.connection.pageInfo, 'provider review thread comments pageInfo').hasNextPage !== false) {
    reader.fail('provider_data_incomplete', 'provider review thread comments were not exhaustively observed');
  }
  return false;
}

const LOCAL_REVIEW_THREADS_QUERY = 'query($repoId:ID!,$number:Int!){node(id:$repoId){id ... on Repository{pullRequest(number:$number){number headRefOid baseRefOid reviewThreads(first:100){pageInfo{hasNextPage}nodes{isResolved comments(first:100){pageInfo{hasNextPage}nodes{author{__typename}}}}}}}}}';

export function providerReviewThreadsArgs(identity: ProviderIdentityData): string[] {
  return ['api', 'graphql', '-f', `query=${LOCAL_REVIEW_THREADS_QUERY}`, '-F', `repoId=${identity.provider_repo_id}`, '-F', `number=${identity.pr_number}`];
}

function observeGraphReviewThreads(identity: ProviderIdentityData, reader: ProviderReader) {
  const graph = reader.object(reader.gh(providerReviewThreadsArgs(identity)), 'provider GraphQL result');
  if (graph.errors !== undefined && (!Array.isArray(graph.errors) || graph.errors.length > 0)) {
    reader.fail('provider_data_incomplete', 'provider review query has errors');
  }
  const node = reader.object(reader.object(graph.data, 'provider GraphQL data').node, 'provider repository node');
  const pr = reader.object(node.pullRequest, 'provider review PR');
  if (node.id !== identity.provider_repo_id || pr.number !== identity.pr_number
    || pr.headRefOid !== identity.head_sha || pr.baseRefOid !== identity.base_sha) {
    reader.fail('provider_data_incomplete', 'provider reviews do not bind this PR/head/base');
  }
  const threads = reader.object(pr.reviewThreads, 'provider review threads');
  if (reader.object(threads.pageInfo, 'provider review pageInfo').hasNextPage !== false || !Array.isArray(threads.nodes)) {
    reader.fail('provider_data_incomplete', 'provider reviews and threads were not exhaustively observed');
  }
  let unresolved = 0;
  let unansweredBot = 0;
  for (const entry of threads.nodes as unknown[]) {
    const thread = reader.object(entry, 'provider review thread');
    if (typeof thread.isResolved !== 'boolean') reader.fail('provider_data_incomplete', 'provider review thread isResolved is invalid');
    if (thread.isResolved) continue;
    const comments = graphThreadComments(thread, reader);
    if (!graphBotStartedThread(comments.nodes, reader)) unresolved++;
    else if (!graphBotThreadAnswered(comments, reader)) unansweredBot++;
  }
  return { unresolved_thread_count: unresolved, unanswered_bot_thread_count: unansweredBot };
}

function observeRestReviewThreads(identity: ProviderIdentityData, reader: ProviderReader) {
  const path = `repos/${identity.repo_name_with_owner}/pulls/${identity.pr_number}`;
  const threads = requireReviewSource(reader, () => readRestReviewThreads(reader.gh, path));
  let unresolved = 0;
  let unansweredBot = 0;
  for (const thread of threads) {
    if (thread.resolved) continue;
    if (commentAuthorType(thread.comments[0]!, reader) !== 'Bot') unresolved++;
    else if (!thread.comments.slice(1).some(comment => {
      const type = commentAuthorType(comment, reader);
      return type !== null && type !== 'Bot';
    })) unansweredBot++;
  }
  return { unresolved_thread_count: unresolved, unanswered_bot_thread_count: unansweredBot };
}

export function observeProviderReviews(identity: ProviderIdentityData, reader: ProviderReader) {
  const reviewDecision = observeProviderReviewDecision(identity, reader);
  const threadCounts = reader.profile === 'cloud'
    ? observeRestReviewThreads(identity, reader)
    : observeGraphReviewThreads(identity, reader);
  return {
    review_decision: reviewDecision,
    ...threadCounts,
  };
}

export function parseProviderReadinessFacts(
  identity: ProviderIdentityData,
  checksValue: readonly ProviderCheck[],
  rollbackBoundary: ProviderMergeReadinessFactsV1['rollback_boundary'],
  reviews: ReturnType<typeof observeProviderReviews>,
  checkFailures: readonly RequiredCheckFailureEvidenceV1[],
  coverage: RequiredCheckCoverageFactsV1,
  generated: GeneratedArtifactsFactsV1,
): ProviderMergeReadinessFactsV1 {
  const checks = checksValue.map(({ name, bucket }) => Object.freeze({ name, bucket }));
  return Object.freeze({
    state: identity.state,
    is_draft: identity.is_draft,
    head_sha: identity.head_sha,
    base_sha: identity.base_sha,
    ...reviews,
    rollback_boundary: rollbackBoundary,
    checks: Object.freeze(checks),
    check_failures: Object.freeze([...checkFailures]),
    required_check_coverage: coverage,
    generated_artifacts: generated,
    mergeable: identity.mergeable,
  });
}
