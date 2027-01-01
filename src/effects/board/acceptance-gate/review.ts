import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BoardPullRequestV1, BoardSeatTerminalReadV1, BoardV1 } from '../../../core/board/board-contract';
import type { CosignProposalSourceV1 } from '../../../core/board/acceptance-gate/cosign-proposal';
import { parseReviewComments } from '../../../core/board/acceptance-gate/review-rules';
import { collectBoard, type BoardCollectInput } from '../collect';
import { BoardCollectError, runGh, runGhText } from '../collect-gh';
import { commentWriter } from '../collaborator-permission';
import { readIssueComments, readRepositoryId } from '../github-reads';
import type { CodexRestrictedStartupResult } from '../../../core/board/seats-dispatch/codex-seat-startup';
import { piSeatStartupFailedMessage, type PiSeatStartupResult } from '../../../core/board/seats-dispatch/pi-seat-startup';
import {
  planReview,
  reviewPacket,
  reviewPacketHeader,
  reviewWriterFamilyText,
  REVIEW_LAUNCH_LINE,
  REVIEW_START_HEADER,
  REVIEW_START_STATUS_HEADER,
  type ReviewDecisionV1,
  type ReviewSeat,
  type ReviewSeatStartV1,
} from '../../../core/board/acceptance-gate/review';
import { checkScopeGrowth, reviewGateSkip, type VerifiedScopeCosign } from '../../../core/board/acceptance-gate/review-gate';
import {
  extractOpenReviewPublishThreads,
  type ReviewPublishThreadSourceV1,
  isHarnessOwnedReviewInput,
  renderReviewInputDocument,
  type ReviewIssueReadV1,
  type ReviewOpenThreadsStateV1,
  type ReviewTextReadV1,
} from '../../../core/board/acceptance-gate/review-input';
import { field, protocolComments, type BoardCommentPageV1 } from '../../../core/board/source';
import { formatIssueRef } from '../../../core/board/github-repository';
import { errorMessage } from '../../../core/evidence/error-message';
import { isRecord } from '../../../core/evidence/is-record';
import { readRestReviewThreads, readReviewRows } from '../../publication/merge-readiness-reviews';
import type { InstallProfile } from '../../../core/skill-surface/plugin-manifest';
import { readRecordedInstallProfile } from '../../host-config/install-state';
import { isWorkerSeat, seatHostId, unavailablePiSeat, type RoleSeatId, type SeatConfigV1, type SeatId } from '../../../core/board/seats-settings';
import { seatModelBlock, seatPoolRoutes, unavailableDefaultSeatReason, type SeatPoolProbe } from '../../../core/board/seats-dispatch/seat-pool';
import { modelFamily } from '../../../core/review/model-family';
import { isReviewRuntimeId, type ReviewRuntimeId } from '../../../core/review/review-runtimes';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import {
  HERDR_APP_NOT_SENT, buildHerdrSeatPlacement, executeHerdrSeatPlacement, resolveRepositorySpace,
  prepareSplitArgv, recordPendingTabPlacement, withPendingTabPlacements,
  type HerdrAppSpace, type HerdrSeatPlacement,
} from '../../terminal/herdr-app';
import { HerdrCoreError } from '../../terminal/herdr-core';
import { AGY_REVIEW_LAUNCH_ENV, AGY_REVIEW_LAUNCH_LINE, AGY_REVIEW_PROMPT_OPTION, prepareAgyReviewStartup, waitForAgyReviewBinding, type AgyReviewBinding } from '../agy-review-session';
import { acquireExclusiveDirectoryLock, ExclusiveLockContentionError, readExclusiveDirectoryLockOwner } from '../../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../../repo-harness-home';
import { disabledAgySeat, effectiveGatekeeper, formatSeatSubstitution, isSeatProviderUnavailable, reviewSeatRoute, seatAccountQuotas, seatRoutingBlocked, seatSubstitution, type SeatAccountQuotas, type SeatRouteV1 } from '../../../core/board/seats-dispatch/seat-routing';
import { type SeatSubstitution } from '../../../core/board/board-contract';
import { collectSeatPoolProbes, readSeatsConfigurationWithProbes, type SeatsConfiguration } from '../seats-dispatch/seats-configuration';
import { readQuotaReport } from '../quota';
import { piExitedWithUnknownProvider, waitForPiSeatStartup, type PiSeatStartupOptions } from '../seats-dispatch/pi-seat-startup';
import { confirmCodexRestrictedFolderStartup, type CodexSeatStartupOptions } from '../seats-dispatch/codex-seat-startup';
import { ensureWorktreeInputExclude, ensureWorktreeInputFile } from '../seats-dispatch/worktree-input-file';
import { claudeRepositoryRefusal } from '../claude-repository-trust';

type StartDecision = Extract<ReviewDecisionV1, { action: 'start' }>;
type ReviewRoutes = Readonly<Record<ReviewSeat, SeatRouteV1>>;

export type ReviewScopeCosignReader = (input: Omit<CosignProposalSourceV1, 'decision_url'> & {
  readonly env: NodeJS.ProcessEnv;
  readonly parent: number;
  readonly parent_repository: string;
  readonly worktree: () => ReturnType<ReviewPorts['worktree']>;
}) => VerifiedScopeCosign | undefined;

/** The startup result that Herdr observed for a placed Pi or Codex review seat. Claude has no startup check. */
export type ReviewSeatStartupResult = PiSeatStartupResult | CodexRestrictedStartupResult;

interface ReviewSeatPool {
  readonly configuration: SeatsConfiguration;
  readonly probes: readonly SeatPoolProbe[];
  readonly quota: SeatAccountQuotas;
}

export interface CombinedReviewCosign {
  /** The explicit start uses the same availability and quota for either launch mode. */
  readonly pool: ReviewSeatPool;
  readonly assertCurrent: (worktreePath: string) => void;
  readonly plan: (input: {
    readonly decision: StartDecision;
    readonly routes: ReviewRoutes;
    readonly review: { readonly mode: 'combined'; readonly review_started: false; readonly writer_model: string };
  }) => ReviewSeat | null;
  /** Reserve the selected launch and return its complete argv, including the unique prompt. */
  readonly prepare: (input: {
    readonly decision: StartDecision;
    readonly start: ReviewSeatStartV1;
    readonly route: Exclude<SeatRouteV1, { id: null }>;
    readonly runtime: ReviewRuntimeId;
    readonly worktreePath: string;
    readonly reviewPacket: string;
    readonly seatArgv: readonly string[];
  }) => { readonly argv: readonly string[] };
  /** Receive the startup result of the reserved seat. A `started` row does not show it. */
  readonly observeStartup: (status: ReviewSeatStartupResult) => void;
}

/** Keep the unique initial prompt in hc's launch argv for both new tabs and splits. */
export function jsonlReviewLaunchArgv(argv: readonly string[], task: string): readonly string[] {
  return prepareSplitArgv(argv, task + REVIEW_LAUNCH_LINE + randomUUID());
}

/**
 * What `seatLaunch` (the `seats argv` command) answers for one review seat; the command layer owns it, so the caller passes it in.
 * `gatekeeper` is the effective gatekeeper that the plan checked: the launch starts that seat and reads quota no second time.
 */
export type ReviewLaunch = (seat: ReviewSeatStartV1['seat'], labels: { readonly repositoryId: string; readonly pr: string; readonly parent: string; readonly agyReview?: AgyReviewBinding; readonly combinedCosign?: true }, cwd: string, gatekeeper: SeatRouteV1, probes?: readonly SeatPoolProbe[]) =>
  Promise<{ readonly argv: readonly string[]; readonly tab: string | null; readonly runtime: SeatConfigV1['runtime'] }>;

const REVIEW_LOCK_BRAND = Symbol('review-start-lock');

/** Proof that the caller holds `review-start-<repositoryId>.lock` via `withReviewLock`. */
export interface ReviewLockHold {
  readonly [REVIEW_LOCK_BRAND]: true;
  readonly repository_id: string;
  readonly owner_token: string;
  readonly assertOwned: () => void;
}

/** A locked board for a thread of the holder's process. The hold stays with its owner; the token names it on disk. */
export interface DelegatedReviewBoard {
  readonly board: BoardV1;
  readonly repository_id: string;
  readonly owner_token: string;
}

/** A board read after acquiring `review-start-<repositoryId>.lock`, passed from the attention watcher into `runReview`. */
export interface ReviewLockedBoardInput {
  readonly board: BoardV1;
  readonly lock: ReviewLockHold;
}

export const REVIEW_LOCK_CONTENTION_MESSAGE = 'another board review run holds the lock of this repository; nothing was started';

function isReviewLockHold(value: unknown): value is ReviewLockHold {
  return isRecord(value)
    && (value as Record<PropertyKey, unknown>)[REVIEW_LOCK_BRAND] === true
    && typeof value.repository_id === 'string'
    && value.repository_id.length > 0
    && typeof value.assertOwned === 'function';
}

export type ReviewPortOverrides = Partial<Pick<
  ReviewPorts,
  | 'worktree'
  | 'comment'
  | 'openReviewThreads'
  | 'readPullRequestBody'
  | 'readIssueBody'
  | 'writeReviewInputFile'
  | 'resolveSpace'
  | 'placePane'
  | 'claudeRepositoryRefusal'
  | 'agy'
  | 'piStartup'
  | 'codexStartup'
>> & { readonly probeSeatPool?: typeof collectSeatPoolProbes };

export interface ReviewInput extends Pick<BoardCollectInput, 'repo_root' | 'parent' | 'parent_repository' | 'host' | 'gh_bin' | 'timeout_ms' | 'gh_runner' | 'readiness' | 'archctx' | 'now'> {
  readonly launch: ReviewLaunch;
  readonly readScopeCosign?: ReviewScopeCosignReader;
  /** Explicit single-PR request under the caller's review lock. A declined combination starts no rows. */
  readonly combinedCosign?: CombinedReviewCosign;
  /** Plan only: no marker, no seat. */
  readonly dry_run: boolean;
  /** Review this pull request only. */
  readonly pr?: number;
  readonly expected_head_sha?:string;
  /** Select the light seat for the gatekeeper row. */
  readonly gatekeeper_light?: boolean;
  /** Called at each start and refusal as it happens, so a caller keeps the completed ones when a later step throws. */
  readonly observe?: ReviewObserver;
  /** A board already read inside `withReviewLock`; when omitted (`rh board review`), `runReview` acquires the lock and reads the board itself. */
  readonly locked_board?: ReviewLockedBoardInput;
  /** Optional environment for lock directory, seats config, and quota reads; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional process-boundary port overrides for tests. */
  readonly ports?: ReviewPortOverrides;
}

export type ReviewObserver = (event: { readonly kind: 'started'; readonly pr: number; readonly seat: ReviewSeatStartV1['seat']; readonly marker_url: string } | { readonly kind: 'refused'; readonly pr: number; readonly reason: string }) => void;

/** The writes and reads of one start. Each is a process boundary, so tests replace them. */
export interface ReviewPorts {
  /** The directory of the worktree whose branch is `head_ref` and whose HEAD is `head_sha`, or the reason there is none. */
  readonly worktree: (head_ref: string, head_sha: string) => { readonly path: string } | { readonly refusal: string };
  /** Posts a pull request comment and returns its URL. */
  readonly comment: (pr: number, body: string) => string;
  /** Read open earlier-round `review publish` threads for a delta review packet. */
  readonly openReviewThreads?: (pr: number, beforeRound: number) => ReviewOpenThreadsStateV1;
  /** The Herdr.app space of the repository that holds `folder`, with its current tabs (#4067). */
  readonly resolveSpace: (folder: string) => Pick<HerdrAppSpace, 'id' | 'tabs'>;
  /** Live seat terminals of this repository, used to locate a PR's existing worker tab. */
  readonly seatTerminals: () => readonly BoardSeatTerminalReadV1[];
  /** Closing issue numbers per PR (from the board read), used to match the worker's `repo-harness.issue` label. */
  readonly closingIssues?: ReadonlyMap<number, readonly number[]>;
  /** PR comment pages keyed by PR number, used to extract earlier-round protocol findings and dispositions. */
  readonly commentPages?: ReadonlyMap<number, BoardCommentPageV1>;
  /** Board PR projections keyed by PR number, used to populate CI status and closed issue links. */
  readonly pullRequests?: ReadonlyMap<number, BoardPullRequestV1>;
  /** Read a PR body for the offline review input file. */
  readonly readPullRequestBody?: (pr: number) => ReviewTextReadV1;
  /** Read a closed issue title and body for the offline review input file. */
  readonly readIssueBody?: (issue: number) => ReviewIssueReadV1;
  /** Write `.repo-harness/review-input/<pr>-<round>.md` safely into the worktree and return its absolute path. */
  readonly writeReviewInputFile?: (worktreePath: string, pr: number, round: number, content: string) => string;
  /** Place one seat via `herdr-app do tab.new` or `hc run --keep --no-parent --cwd` tab adoption. */
  readonly placePane: (placement: HerdrSeatPlacement) => Record<string, unknown> | void;
  /** Combined reviews require existing Claude trust for every row. Ordinary reviews keep the registered-repository policy. */
  readonly claudeRepositoryRefusal: () => string | null;
  readonly launch: ReviewLaunch;
  readonly agy?: { readonly hc: string | null; readonly env: NodeJS.ProcessEnv };
  /** Optional post-placement Pi startup check overrides. */
  readonly piStartup?: PiSeatStartupOptions;
  /** Optional post-placement Codex restricted-folder startup confirmation overrides. */
  readonly codexStartup?: CodexSeatStartupOptions;
}

export interface WorkerTerminalLookupInput {
  readonly terminals: readonly BoardSeatTerminalReadV1[];
  readonly issues?: readonly string[];
  readonly pr?: string;
  readonly cwd?: string;
}

function canonicalDir(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/**
 * Find live worker terminal addresses belonging to a PR, in priority order:
 * 1. `repo-harness.issue` matching a closing issue of the PR
 * 2. `repo-harness.pr` matching the PR number
 * 3. worktree `cwd` matching the PR worktree (canonicalized for symlinked temp dirs such as macOS `/tmp`)
 */
export function matchingWorkerTerminals(input: WorkerTerminalLookupInput): string[] {
  const workers = input.terminals.filter(terminal =>
    terminal.state === 'live' && terminal.labels.seat !== undefined && isWorkerSeat(terminal.labels.seat as SeatId));
  const found: string[] = [];
  const add = (address: string) => { if (!found.includes(address)) found.push(address); };
  for (const issue of input.issues ?? []) {
    for (const worker of workers) {
      if (worker.labels.issue === issue) add(worker.address);
    }
  }
  if (input.pr !== undefined) {
    for (const worker of workers) {
      if (worker.labels.pr === input.pr) add(worker.address);
    }
  }
  if (input.cwd !== undefined && input.cwd !== '') {
    const target = canonicalDir(input.cwd);
    for (const worker of workers) {
      if (worker.cwd !== null && worker.cwd !== '' && canonicalDir(worker.cwd) === target) add(worker.address);
    }
  }
  return found;
}

export interface ReviewResultV1 {
  readonly decisions: readonly ReviewDecisionV1[];
  readonly started: readonly { readonly pr: number; readonly seat: ReviewSeatStartV1['seat']; readonly marker_url: string; readonly substitution?: SeatSubstitution }[];
  readonly refused: readonly { readonly pr: number; readonly reason: string }[];
}

type ReviewGhInput = Pick<ReviewInput, 'repo_root' | 'gh_bin' | 'gh_runner' | 'timeout_ms'>;

function reviewGhText(input: ReviewGhInput, args: readonly string[], stdin?: string): string {
  if (input.gh_runner === undefined) return runGhText(input, args, stdin);
  const result = runGh(input, args);
  if (result.error !== undefined || result.status !== 0) {
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.error?.message || '').trim().slice(0, 300)}`);
  }
  return result.stdout.trim();
}

export const OPEN_REVIEW_THREADS_PAGE_CAP = 20;

const OPEN_REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes {
              url
              body
              pullRequestReview {
                body
                authorAssociation
              }
            }
          }
        }
      }
    }
  }
}`;

function unavailableOpenThreads(reason: string): ReviewOpenThreadsStateV1 {
  const normalized = reason.replace(/\s+/gu, ' ').trim().slice(0, 300);
  return { status: 'unavailable', reason: normalized === '' ? 'GitHub review thread read failed' : normalized };
}

function validateReviewThreadNode(node: unknown, pr: number, index: number): string | null {
  if (!isRecord(node)) return `PR #${pr} reviewThreads.nodes[${index}] is not an object`;
  if (typeof node.id !== 'string' || node.id === '') return `PR #${pr} reviewThreads.nodes[${index}].id is missing`;
  if (typeof node.isResolved !== 'boolean') return `PR #${pr} reviewThreads.nodes[${index}].isResolved is not a boolean`;
  if (!isRecord(node.comments) || !Array.isArray(node.comments.nodes)) return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes is missing`;
  if (node.comments.nodes.length === 0) return null;
  const first = node.comments.nodes[0];
  if (!isRecord(first)) return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0] is not an object`;
  if (typeof first.body !== 'string') return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0].body is not a string`;
  if (first.url !== undefined && first.url !== null && typeof first.url !== 'string') {
    return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0].url is not a string`;
  }
  if (first.pullRequestReview !== undefined && first.pullRequestReview !== null) {
    if (!isRecord(first.pullRequestReview)) {
      return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0].pullRequestReview is not an object`;
    }
    if (typeof first.pullRequestReview.body !== 'string') {
      return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0].pullRequestReview.body is not a string`;
    }
    if (typeof first.pullRequestReview.authorAssociation !== 'string') {
      return `PR #${pr} reviewThreads.nodes[${index}].comments.nodes[0].pullRequestReview.authorAssociation is not a string`;
    }
  }
  return null;
}

function readLocalOpenReviewThreads(
  pr: number,
  beforeRound: number,
  runGhCall: (args: readonly string[]) => string,
): ReviewOpenThreadsStateV1 {
  const sources: ReviewPublishThreadSourceV1[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let observedNodes = 0;
  for (let page = 0; page < OPEN_REVIEW_THREADS_PAGE_CAP; page += 1) {
    const args = [
      'api', 'graphql', '--hostname', 'github.com',
      '-f', `query=${OPEN_REVIEW_THREADS_QUERY}`,
      '-F', 'owner={owner}',
      '-F', 'name={repo}',
      '-F', `pr=${pr}`,
      ...(cursor === null ? [] : ['-f', `cursor=${cursor}`]),
    ];
    let raw: string;
    try {
      raw = runGhCall(args);
    } catch (error) {
      return unavailableOpenThreads(errorMessage(error));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return unavailableOpenThreads('gh api graphql returned invalid JSON');
    }
    if (!isRecord(parsed)) return unavailableOpenThreads('gh api graphql returned a non-object response');
    if (parsed.errors !== undefined) {
      return unavailableOpenThreads(`GitHub GraphQL returned errors: ${JSON.stringify(parsed.errors).slice(0, 200)}`);
    }
    const data = isRecord(parsed.data) ? parsed.data : null;
    const repository = data !== null && isRecord(data.repository) ? data.repository : null;
    const pullRequest = repository !== null && isRecord(repository.pullRequest) ? repository.pullRequest : null;
    const reviewThreads = pullRequest !== null && isRecord(pullRequest.reviewThreads) ? pullRequest.reviewThreads : null;
    if (reviewThreads === null) return unavailableOpenThreads(`PR #${pr} reviewThreads missing from GraphQL response`);
    const pageInfo = isRecord(reviewThreads.pageInfo) ? reviewThreads.pageInfo : null;
    if (pageInfo === null || typeof pageInfo.hasNextPage !== 'boolean') {
      return unavailableOpenThreads(`PR #${pr} reviewThreads.pageInfo is malformed`);
    }
    if (!Array.isArray(reviewThreads.nodes)) {
      return unavailableOpenThreads(`PR #${pr} reviewThreads.nodes is not an array`);
    }
    for (let index = 0; index < reviewThreads.nodes.length; index += 1) {
      const node = reviewThreads.nodes[index];
      const nodeError = validateReviewThreadNode(node, pr, observedNodes + index);
      if (nodeError !== null) return unavailableOpenThreads(nodeError);
      const record = node as Record<string, unknown>;
      const comments = (record.comments as { nodes: unknown[] }).nodes;
      const first = comments[0] as Record<string, unknown> | undefined;
      const review = first !== undefined && isRecord(first.pullRequestReview) ? first.pullRequestReview : null;
      if (first !== undefined && review !== null) {
        sources.push({
          id: record.id as string,
          resolved: record.isResolved as boolean,
          body: first.body as string,
          url: typeof first.url === 'string' ? first.url : '',
          review_body: review.body as string,
          author_association: review.authorAssociation as string,
        });
      }
    }
    observedNodes += reviewThreads.nodes.length;
    if (!pageInfo.hasNextPage) {
      return { status: 'observed', threads: extractOpenReviewPublishThreads(sources, beforeRound, 'local') };
    }
    if (page + 1 >= OPEN_REVIEW_THREADS_PAGE_CAP) {
      return unavailableOpenThreads(`PR #${pr} has more than ${OPEN_REVIEW_THREADS_PAGE_CAP} pages of review threads`);
    }
    if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') {
      return unavailableOpenThreads(`PR #${pr} reviewThreads.pageInfo.endCursor is missing`);
    }
    if (seenCursors.has(pageInfo.endCursor)) {
      return unavailableOpenThreads(`PR #${pr} reviewThreads cursor repeated`);
    }
    seenCursors.add(pageInfo.endCursor);
    cursor = pageInfo.endCursor;
  }
  return unavailableOpenThreads(`PR #${pr} has more than ${OPEN_REVIEW_THREADS_PAGE_CAP} pages of review threads`);
}

function readCloudOpenReviewThreads(
  pr: number,
  beforeRound: number,
  runGhCall: (args: readonly string[]) => string,
): ReviewOpenThreadsStateV1 {
  const path = `repos/{owner}/{repo}/pulls/${pr}`;
  const read = (args: readonly string[]) => {
    const raw = runGhCall([...args, '--hostname', 'github.com']);
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`GitHub returned invalid JSON for PR #${pr} review data`);
    }
  };
  try {
    const open = readRestReviewThreads(read, path).filter(thread => !thread.resolved);
    if (open.length === 0) return { status: 'observed', threads: [] };
    const reviews = new Map(readReviewRows(read, `${path}/reviews`).map(review => [review.id, review]));
    const sources: ReviewPublishThreadSourceV1[] = [];
    for (const thread of open) {
      const root = thread.comments[0]!;
      const review = reviews.get(root.pull_request_review_id);
      if (review === undefined && root.pull_request_review_id == null) continue;
      if (typeof root.body !== 'string' || typeof root.html_url !== 'string'
        || typeof review?.body !== 'string' || typeof review.author_association !== 'string') {
        return unavailableOpenThreads(`PR #${pr} has an incomplete review for comment ${thread.root_id}`);
      }
      sources.push({ id: String(thread.root_id), resolved: false, body: root.body, url: root.html_url,
        review_body: review.body, author_association: review.author_association });
    }
    return { status: 'observed', threads: extractOpenReviewPublishThreads(sources, beforeRound, 'cloud') };
  } catch (error) {
    return unavailableOpenThreads(errorMessage(error));
  }
}

function readOpenReviewThreadsForProfile(
  pr: number,
  beforeRound: number,
  profile: InstallProfile,
  runGhCall: (args: readonly string[]) => string,
): ReviewOpenThreadsStateV1 {
  if (!Number.isSafeInteger(pr) || pr < 1) return unavailableOpenThreads('invalid PR number');
  if (!Number.isSafeInteger(beforeRound) || beforeRound < 1) return unavailableOpenThreads('invalid review round');
  return profile === 'cloud'
    ? readCloudOpenReviewThreads(pr, beforeRound, runGhCall)
    : readLocalOpenReviewThreads(pr, beforeRound, runGhCall);
}

/** Read open earlier-round `review publish` threads via GraphQL on `local` or CCR proxy join on `cloud`. */
export function readOpenReviewThreads(
  input: ReviewGhInput & { readonly env?: NodeJS.ProcessEnv },
  pr: number,
  beforeRound: number,
  runGhCall: (args: readonly string[]) => string = args => reviewGhText(input, args),
): ReviewOpenThreadsStateV1 {
  const profile = readRecordedInstallProfile(input.env);
  return readOpenReviewThreadsForProfile(pr, beforeRound, profile, runGhCall);
}

export function worktreeAt(input: Pick<ReviewInput, 'repo_root'>, headRef: string, headSha: string): { readonly path: string } | { readonly refusal: string } {
  const run = gitSpawnSync(['worktree', 'list', '--porcelain'], { cwd: input.repo_root, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8' });
  if (run.error !== undefined || run.status !== 0) return { refusal: 'git did not list the worktrees' };
  const block = run.stdout.split('\n\n').find(entry => entry.split('\n').includes(`branch refs/heads/${headRef}`));
  const path = block?.split('\n').find(line => line.startsWith('worktree '))?.slice('worktree '.length);
  if (path === undefined) return { refusal: `no worktree has the branch ${headRef}` };
  const head = gitSpawnSync(['rev-parse', 'HEAD'], { cwd: path, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8' });
  if (head.error !== undefined || head.status !== 0) return { refusal: `git could not read HEAD of the worktree of ${headRef}` };
  return head.stdout.trim() === headSha ? { path } : { refusal: `the worktree of ${headRef} is at ${head.stdout.trim()}, not at the PR head ${headSha}` };
}

export function readGhPullRequestBody(input: ReviewGhInput, pr: number): ReviewTextReadV1 {
  try {
    const raw = reviewGhText(input, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/pulls/${pr}`]);
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || (parsed.body !== null && typeof parsed.body !== 'string')) {
      return { status: 'unavailable', reason: `GitHub returned no body field for PR #${pr}` };
    }
    return { status: 'observed', text: parsed.body ?? '' };
  } catch (error) {
    return { status: 'unavailable', reason: errorMessage(error) };
  }
}

export function readGhIssueBody(input: ReviewGhInput, issue: number): ReviewIssueReadV1 {
  try {
    const raw = reviewGhText(input, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/issues/${issue}`]);
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || (parsed.body !== null && typeof parsed.body !== 'string')) {
      return { status: 'unavailable', issue, reason: `GitHub returned no body field for issue #${issue}` };
    }
    const title = typeof parsed.title === 'string' ? parsed.title : null;
    return { status: 'observed', issue, title, body: parsed.body ?? '' };
  } catch (error) {
    return { status: 'unavailable', issue, reason: errorMessage(error) };
  }
}

/**
 * Ensure `<worktree>/<relativeTargetPath>` is untracked and ignored by git without assuming `<worktree>/.git` is a directory,
 * without mutating shared `info/exclude` when already ignored, and failing closed if still unignored afterward.
 */
export function ensureReviewInputExclude(
  worktreePath: string,
  relativeTargetPath: string,
): { readonly excludeModified: boolean; readonly excludePath: string | null } {
  return ensureWorktreeInputExclude(worktreePath, 'review-input', relativeTargetPath);
}

/** Write `<worktree>/.repo-harness/review-input/<pr>-<round>.md`, verifying ownership, symlink containment, and git ignore cleanliness. */
export function ensureWorktreeReviewInputFile(worktreePath: string, pr: number, round: number, content: string): string {
  if (!Number.isSafeInteger(pr) || pr < 1 || !Number.isSafeInteger(round) || round < 1) {
    throw new BoardCollectError(`invalid PR or round for review-input path: PR #${pr}, round ${round}`);
  }
  return ensureWorktreeInputFile({
    worktreePath,
    subdirectory: 'review-input',
    filename: `${pr}-${round}.md`,
    content,
    harnessMarker: existing => isHarnessOwnedReviewInput(existing, pr, round),
  });
}

function markerBody(decision: StartDecision, start: ReviewSeatStartV1): string {
  const reading = start.delta_from === null
    ? 'full review'
    : decision.round === 3
      ? `fix check since ${start.delta_from}`
      : `delta review since ${start.delta_from}`;
  return [REVIEW_START_HEADER, `Subject: ${decision.head_sha}`, `Seat: ${start.seat}`, `Round: ${decision.round}`, `PR: #${decision.pr}`, `Reading: ${reading}`].join('\n');
}

function agyBinding(header: string, ports: ReviewPorts): AgyReviewBinding & { readonly launchId: string } {
  const agy = ports.agy;
  if (agy?.hc == null) throw new BoardCollectError('hc is required to bind the agy review launch to its terminal.');
  const launchId = randomUUID();
  return { launchId, startup: prepareAgyReviewStartup(launchId, agy.env), label: `${launchId} ${header}` };
}

interface CombinedRow extends Pick<CombinedReviewCosign, 'assertCurrent' | 'prepare' | 'observeStartup'> {
  readonly decision: StartDecision;
  readonly seat: ReviewSeat;
  readonly lock: ReviewLockHold;
}

/**
 * Resolve every launch for a `start` decision in the writer's worktree before posting a marker or opening a tab.
 * A tab request that failed before sending releases that seat's marker only, so a retry starts that seat
 * without a second one of the other. A launch that may have created the tab keeps its marker and stops, because a retry could
 * start a second seat of that role for the head.
 */
export async function executeReview(decisions: readonly ReviewDecisionV1[], context: { readonly repositoryId: string; readonly parent: number; readonly dry_run: boolean; readonly gatekeeper: SeatRouteV1; readonly reviewer: SeatConfigV1; readonly profile?: InstallProfile; readonly observe?: ReviewObserver;
  readonly routes?: ReadonlyMap<number, ReviewRoutes>;
  readonly alternatives?: (decision: StartDecision, routes: ReviewRoutes, start: ReviewSeatStartV1, reason: string) => readonly ReviewRoutes[];
  readonly probes?: readonly SeatPoolProbe[];
  readonly combined?: CombinedRow;
}, ports: ReviewPorts): Promise<Omit<ReviewResultV1, 'decisions'>> {
  const started: Array<ReviewResultV1['started'][number]> = [];
  const refused: Array<ReviewResultV1['refused'][number]> = [];
  if (context.dry_run) return { started, refused };
  const pendingByTab = new Map<string, Set<string>>();
  const refuse = (pr: number, reason: string) => { refused.push({ pr, reason }); context.observe?.({ kind: 'refused', pr, reason }); };
  for (const decision of decisions) {
    if (decision.action !== 'start') continue;
    const combined = context.combined?.decision === decision ? context.combined : undefined;
    const worktree = ports.worktree(decision.head_ref, decision.head_sha);
    if ('refusal' in worktree) {
      refuse(decision.pr, worktree.refusal);
      continue;
    }
    const openThreads = decision.seats.some(seat => seat.delta_from !== null) && ports.openReviewThreads !== undefined
      ? ports.openReviewThreads(decision.pr, decision.round)
      : undefined;
    const prBoard = ports.pullRequests?.get(decision.pr);
    const baseRef = decision.base_ref ?? prBoard?.base_ref;
    const baseSha = decision.base_sha ?? prBoard?.base_sha;
    const closedIssues = prBoard?.closes ?? ports.closingIssues?.get(decision.pr) ?? [];
    const issueReads: ReviewIssueReadV1[] = closedIssues.map(issue => (
      ports.readIssueBody ? ports.readIssueBody(issue) : { status: 'unavailable', issue, reason: 'issue reader unavailable' }
    ));
    const prBody: ReviewTextReadV1 = ports.readPullRequestBody
      ? ports.readPullRequestBody(decision.pr)
      : { status: 'unavailable', reason: 'PR body reader unavailable' };
    const reviewInputDoc = renderReviewInputDocument({
      pr: decision.pr,
      round: decision.round,
      head_sha: decision.head_sha,
      base_ref: baseRef,
      base_sha: baseSha,
      closed_issues: closedIssues,
      issue_reads: issueReads,
      pr_body: prBody,
      comments: ports.commentPages?.get(decision.pr) ?? null,
      open_threads: openThreads,
      required_check: prBoard?.required_check,
    });
    const assertCurrent = () => combined?.assertCurrent(worktree.path);
    assertCurrent();
    try {
      (ports.writeReviewInputFile ?? ensureWorktreeReviewInputFile)(worktree.path, decision.pr, decision.round, reviewInputDoc);
    } catch (error) {
      refuse(decision.pr, errorMessage(error));
      continue;
    }
    const decisionWithBase: StartDecision = {
      ...decision,
      ...(baseRef !== undefined ? { base_ref: baseRef } : {}),
      ...(baseSha !== undefined ? { base_sha: baseSha } : {}),
    };
    const planned = context.routes?.get(decision.pr) ?? { gatekeeper: context.gatekeeper,
      reviewer: { id: 'reviewer', seat: context.reviewer, line: '' } } satisfies ReviewRoutes;
    const labels = { repositoryId: context.repositoryId, pr: String(decision.pr), parent: String(context.parent) };
    const prepare = async (start: ReviewSeatStartV1, routes: ReviewRoutes) => {
      assertCurrent();
      const route = routes[start.seat];
      const configured = route.id === null ? null : route.seat;
      const native = configured?.runtime === 'agy' ? agyBinding(`${reviewPacketHeader(decisionWithBase, start)} ${reviewWriterFamilyText(decisionWithBase)}`, ports) : undefined;
      const cosigner = combined?.seat === start.seat ? combined : undefined;
      const launchLabels = {
        ...labels,
        ...(native === undefined ? {} : { agyReview: native }),
        ...(cosigner === undefined ? {} : { combinedCosign: true as const }),
      };
      const { runtime, argv, tab } = await ports.launch(start.seat, launchLabels, worktree.path,
        context.routes === undefined ? context.gatekeeper : route, context.probes);
      const packet = reviewPacket(decisionWithBase, start, runtime, openThreads, context.profile);
      if (cosigner !== undefined) {
        if (route.id === null || runtime !== route.seat.runtime || !isReviewRuntimeId(runtime)) {
          throw new BoardCollectError('The cosign runtime does not match the selected review route.');
        }
        // Reserve only after all launch preflights, trust and space checks for this row.
        const reserve = () => {
          assertCurrent();
          cosigner.lock.assertOwned();
          return cosigner.prepare({
            decision: decisionWithBase, start, route, runtime, worktreePath: worktree.path, reviewPacket: packet, seatArgv: argv,
          }).argv;
        };
        return { start, runtime, reserve, baseTabName: tab, startup: undefined };
      }
      if (runtime === 'agy') {
        if (native === undefined) throw new BoardCollectError('The review launch returned agy for a seat planned on another runtime.');
        const { launchId, startup } = native;
        const nativeArgv = ['/usr/bin/env', `${AGY_REVIEW_LAUNCH_ENV}=${launchId}`, ...argv, AGY_REVIEW_PROMPT_OPTION, packet + AGY_REVIEW_LAUNCH_LINE + launchId];
        return { start, runtime, argv: nativeArgv, baseTabName: tab, startup };
      }
      return { start, runtime, argv: jsonlReviewLaunchArgv(argv, packet), baseTabName: tab, startup: undefined };
    };
    let routes = planned;
    const attempted = new Map<ReviewSeatStartV1['seat'], Set<string>>();
    const routeKey = (seat: SeatConfigV1) => JSON.stringify([seat.runtime, seat.model]);
    const nextLaunch = async (start: ReviewSeatStartV1, reason: string) => {
      const previous = routes[start.seat];
      const tried = attempted.get(start.seat) ?? new Set<string>();
      attempted.set(start.seat, tried);
      if (previous.id !== null) tried.add(routeKey(previous.seat));
      for (const candidate of context.alternatives?.(decision, routes, start, reason) ?? []) {
        const route = candidate[start.seat];
        if (route.id === null || tried.has(routeKey(route.seat))) continue;
        tried.add(routeKey(route.seat));
        try {
          const launch = await prepare({ ...start, reviewer_family: route.seat.model === null ? null : modelFamily(route.seat.model) }, candidate);
          routes = candidate;
          return launch;
        } catch (error) {
          if (!isSeatProviderUnavailable(error)) throw error;
        }
      }
      return undefined;
    };
    const launches: Awaited<ReturnType<typeof prepare>>[] = [];
    for (const start of decision.seats) {
      try {
        const launch = await prepare(start, routes);
        // A refused cosign must leave no sibling marker or submission, even when the reviewer was elected second.
        if (launch.reserve !== undefined) launches.unshift(launch);
        else launches.push(launch);
      } catch (error) {
        const alternative = combined?.seat !== start.seat && isSeatProviderUnavailable(error)
          ? await nextLaunch(start, 'seat_provider_unavailable') : undefined;
        if (alternative === undefined) throw error;
        launches.push(alternative);
      }
    }
    const preferredTerminals = matchingWorkerTerminals({
      terminals: ports.seatTerminals(),
      issues: (ports.closingIssues?.get(decision.pr) ?? []).map(String),
      pr: String(decision.pr),
      cwd: worktree.path,
    });
    for (let index = 0; index < launches.length; index++) {
      const launch = launches[index]!;
      const { start, runtime, baseTabName, startup } = launch;
      const route = routes[start.seat];
      const substitution = route.id === null ? undefined : route.substitution;
      // Checked per launch, so a replacement route after a Pi startup exit is checked before its marker too.
      const untrusted = runtime === 'claude' ? ports.claudeRepositoryRefusal() : null;
      if (untrusted !== null) {
        refuse(decision.pr, untrusted);
        if (launch.reserve !== undefined) break;
        continue;
      }
      // Read the current space layout before posting the marker so a failing `herdr-app ls` posts no orphaned marker,
      // and merge pending `hc.run` placements so a second seat in the same run counts the first before async adoption.
      const space = ports.resolveSpace(worktree.path);
      const tabs = withPendingTabPlacements(space.tabs, pendingByTab);
      const argv = launch.reserve === undefined ? launch.argv : launch.reserve();
      const marker = markerBody(decision, start);
      assertCurrent();
      const markerUrl = ports.comment(decision.pr, substitution === undefined ? marker : `${marker}\n${formatSeatSubstitution(substitution)}`);
      const release = () => {
        assertCurrent();
        ports.comment(decision.pr, `${REVIEW_START_STATUS_HEADER}\nClaim: ${markerUrl}\nStatus: released`);
      };
      let placed: Record<string, unknown> | void;
      // A revoked caller cannot submit or release a marker, even on the independent High row.
      assertCurrent();
      try {
        const placement = buildHerdrSeatPlacement({
          space: space.id,
          folder: worktree.path,
          argv,
          baseTabName,
          tabs,
          preferredTerminals,
        });
        placed = ports.placePane(placement);
        recordPendingTabPlacement(pendingByTab, placement, placed);
      } catch (error) {
        if (!(error instanceof HerdrCoreError) || HERDR_APP_NOT_SENT.has(error.reason)) {
          release();
          throw error;
        }
        throw new BoardCollectError(`launch_unknown for the ${start.seat} of PR #${decision.pr}: ${error.message}. The marker ${markerUrl} stays; check hc ls for the tab before a retry`);
      }
      if (runtime === 'pi') {
        const piStartup = await waitForPiSeatStartup({
          placement: placed,
          expected: { repository: context.repositoryId, seat: start.seat, pr: String(decision.pr) },
        }, ports.piStartup);
        if (launch.reserve !== undefined) combined?.observeStartup(piStartup.status);
        if (piStartup.status === 'exited') {
          const modelSeat = route.id ?? start.seat;
          release();
          const alternative = launch.reserve === undefined && context.alternatives !== undefined && route.id !== null
            && piExitedWithUnknownProvider(piStartup.terminal!, route.seat.model, ports.piStartup)
            ? await nextLaunch(start, 'Pi exited with unknown provider') : undefined;
          if (alternative !== undefined) {
            launches[index--] = alternative;
            continue;
          }
          refuse(decision.pr, piSeatStartupFailedMessage({
            seat: start.seat,
            modelSeat,
            terminal: piStartup.terminal!,
          }));
          continue;
        }
      }
      if (runtime === 'codex') {
        const { status } = await confirmCodexRestrictedFolderStartup({
          placement: placed,
          argv,
          expected: { repository: context.repositoryId, seat: start.seat, pr: String(decision.pr) },
        }, ports.codexStartup);
        if (launch.reserve !== undefined) combined?.observeStartup(status);
      }
      if (startup !== undefined) {
        const binding = await waitForAgyReviewBinding(startup);
        if (binding === 'failed') {
          release();
          refuse(decision.pr, 'the agy review launch could not bind its terminal');
          continue;
        }
        if (binding === 'unknown') {
          throw new BoardCollectError(`launch_unknown for the ${start.seat} of PR #${decision.pr}: no agy terminal binding result. The marker ${markerUrl} stays; check hc ls for the tab before a retry`);
        }
      }
      started.push({ pr: decision.pr, seat: start.seat, marker_url: markerUrl, ...(substitution === undefined ? {} : { substitution }) });
      context.observe?.({ kind: 'started', pr: decision.pr, seat: start.seat, marker_url: markerUrl });
    }
  }
  return { started, refused };
}

const reviewLockRoot = (env: NodeJS.ProcessEnv) => join(repoHarnessHome(env), 'board');
const reviewLockName = (repositoryId: string) => `review-start-${repositoryId}.lock`;

/** One start run per repository at a time: two runs that read the same markers would both start the head. Null when another run holds the lock. */
export async function withReviewLock<T>(
  repositoryId: string,
  run: (lock: ReviewLockHold) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T | null> {
  let lock;
  const root = reviewLockRoot(env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    lock = acquireExclusiveDirectoryLock(root, reviewLockName(repositoryId), { waitTimeoutMs: 1, reclaimStaleOwner: true });
  } catch (error) {
    if (error instanceof ExclusiveLockContentionError) return null;
    throw error;
  }
  let active = true;
  const hold: ReviewLockHold = Object.freeze({
    [REVIEW_LOCK_BRAND]: true as const,
    repository_id: repositoryId,
    owner_token: lock.ownerToken,
    assertOwned: () => {
      if (!active) throw new BoardCollectError('review lock was released before the review run completed');
      try {
        lock.assertOwned();
      } catch (error) {
        if (error instanceof ExclusiveLockContentionError) throw new BoardCollectError(error.message);
        throw error;
      }
    },
  });
  try {
    lock.assertOwned();
    return await run(hold);
  } finally {
    active = false;
    lock.release();
  }
}

function planPoolReview(
  input: Parameters<typeof planReview>[0],
  initial: ReviewRoutes,
  gatekeepers: readonly SeatRouteV1[],
  reviewers: readonly SeatRouteV1[],
) {
  const routes = new Map<number, ReviewRoutes>();
  const plan = (pr: BoardPullRequestV1, { gatekeeper, reviewer }: ReviewRoutes) => planReview({
    ...input, board: { ...input.board, pull_requests: [pr] }, gatekeeper,
    reviewer: reviewer.id === null ? input.reviewer : reviewer.seat, reviewer_available: reviewer.id !== null,
  })[0]!;
  const decisions = input.board.pull_requests.map(pr => {
    const original = plan(pr, initial);
    if (original.action === 'skip' && original.reason !== 'review_seat_unavailable') return original;
    for (const gatekeeper of gatekeepers) {
      for (const reviewer of reviewers) {
        const candidate = { gatekeeper, reviewer };
        const decision = plan(pr, candidate);
        if (decision.action !== 'start') continue;
        routes.set(pr.number, candidate);
        return decision;
      }
    }
    return original;
  });
  return { decisions, routes, plan };
}

export function planReviewSeatPool(
  board: BoardV1,
  comments: ReadonlyMap<number, BoardCommentPageV1>,
  configuration: SeatsConfiguration,
  probes: readonly SeatPoolProbe[],
  quota: SeatAccountQuotas,
  light: boolean,
  scope_cosigns?: ReadonlyMap<number, VerifiedScopeCosign>,
) {
  const { seats, overrides, enabled_runtimes, unavailable_defaults } = configuration;
  const gatekeeperId = light ? 'gatekeeper-light' : 'gatekeeper';
  const gatekeeper = light
    ? reviewSeatRoute('gatekeeper-light', seats, quota, overrides, enabled_runtimes)
    : effectiveGatekeeper(seats, quota, overrides);
  const reviewer = { id: 'reviewer', seat: seats.reviewer, line: 'reviewer: reviewer' } as const;
  const modelBlock = (id: SeatId, seat: SeatConfigV1) =>
    unavailableDefaultSeatReason(id, unavailable_defaults, overrides)
    ?? disabledAgySeat(seat, enabled_runtimes)
    ?? seatModelBlock(id, seat, seats, probes);
  const substitutions = (id: RoleSeatId, configured: SeatConfigV1, reason: string): SeatRouteV1[] =>
    seatPoolRoutes(id, configured, configuration, probes, quota)
      .filter(seat => id !== 'gatekeeper-light' || enabled_runtimes.includes(seatHostId(seat.runtime)))
      .map(seat => ({ id, seat, line: `${id}: ${id}`, substitution: seatSubstitution(id, configured, seat, reason) }));
  const gatekeeperConfig = gatekeeper.id === null ? seats[gatekeeperId] : gatekeeper.seat;
  const gatekeeperBlock = gatekeeper.id === null ? unavailablePiSeat(gatekeeperConfig, seats.routing) : modelBlock(gatekeeper.id, gatekeeper.seat);
  const reviewerBlock = modelBlock('reviewer', reviewer.seat);
  const initial: ReviewRoutes = {
    gatekeeper: gatekeeperBlock === null || gatekeeper.id === null ? gatekeeper
      : { id: null, line: `${gatekeeperId}: none (${gatekeeperBlock})` },
    reviewer: reviewerBlock === null && !seatRoutingBlocked('reviewer', reviewer.seat, quota, seats.routing) ? reviewer
      : { id: null, line: `reviewer: none (${reviewerBlock ?? 'account unavailable'})` },
  };
  const gatekeepers = gatekeeperBlock === null ? [initial.gatekeeper]
    : [...substitutions(gatekeeper.id ?? gatekeeperId, gatekeeperConfig, gatekeeperBlock), initial.gatekeeper];
  const reviewers = reviewerBlock === null ? [initial.reviewer]
    : [...substitutions('reviewer', reviewer.seat, reviewerBlock), initial.reviewer];
  const selected = planPoolReview({ board, comments, scope_cosigns, gatekeeper, reviewer: seats.reviewer }, initial, gatekeepers, reviewers);
  const alternatives = (decision: StartDecision, routes: ReviewRoutes, start: ReviewSeatStartV1, reason: string) => {
    const current = routes[start.seat];
    const pr = board.pull_requests.find(entry => entry.number === decision.pr);
    if (current.id === null || pr === undefined) return [];
    const configured = start.seat === 'gatekeeper' ? gatekeeperConfig : reviewer.seat;
    return substitutions(current.id, configured, reason).flatMap(route => {
      const next = { ...routes, [start.seat]: route };
      const candidate = selected.plan(pr, next);
      return candidate.action === 'start' && candidate.seats.length === decision.seats.length
        && candidate.seats.every(row => decision.seats.some(original => original.seat === row.seat)) ? [next] : [];
    });
  };
  return { gatekeeper, decisions: selected.decisions, routes: selected.routes, alternatives };
}

/** Even a released start or a seatless record means this head has already had a review session. */
function unstartedReview(pr: BoardPullRequestV1, page: BoardCommentPageV1): boolean {
  if (pr.gatekeeper_review !== 'none' || pr.second_review === 'recorded' || pr.review_fail !== null
    || pr.review_records.status !== 'observed' || pr.review_records.head.gatekeeper || pr.review_records.head.reviewer) return false;
  if (protocolComments(page, REVIEW_START_HEADER).some(entry => field(entry.body, 'Subject') === pr.head_sha)) return false;
  return parseReviewComments(page).records.every(({ rows }) => rows !== null && rows.every(row => row.subject_sha !== pr.head_sha));
}

export async function readReviewSeatPool(env: NodeJS.ProcessEnv, collectProbes?: typeof collectSeatPoolProbes): Promise<ReviewSeatPool> {
  const { configuration, probes } = readSeatsConfigurationWithProbes(env, { collectProbes });
  const { routing } = configuration.seats;
  const report = await readQuotaReport(env, routing.exhausted_at_or_above_used, { seatsConfiguration: configuration });
  return { configuration, probes, quota: seatAccountQuotas(report.accounts, routing) };
}

async function runReviewLocked(
  input: ReviewInput,
  repositoryId: string,
  board: BoardV1,
  env: NodeJS.ProcessEnv,
): Promise<ReviewResultV1> {
  if(input.expected_head_sha!==undefined&&(input.pr===undefined||!/^[0-9a-f]{40}$/u.test(input.expected_head_sha)
    ||board.pull_requests.find(pr=>pr.number===input.pr)?.head_sha!==input.expected_head_sha))
    throw new BoardCollectError('The exact requested PR head changed; nothing was started.');
  if (input.pr !== undefined && !board.pull_requests.some(pr => pr.number === input.pr)) {
    throw new BoardCollectError(`#${input.pr} is not a pull request of ${formatIssueRef({ repository: input.parent_repository ?? null, number: input.parent })}`);
  }
  const open: BoardPullRequestV1[] = [];
  const skipped: ReviewDecisionV1[] = [];
  for (const pr of board.pull_requests) {
    if (input.pr !== undefined && pr.number !== input.pr) continue;
    const gate = reviewGateSkip(board, pr);
    if (gate === null) open.push(pr);
    else skipped.push({ pr: pr.number, action: 'skip', ...gate });
  }
  if (open.length === 0) return { decisions: skipped, started: [], refused: [] };
  const comments = new Map(open.map(pr => [pr.number, readIssueComments(input, '{owner}/{repo}', pr.number)]));
  const { configuration, probes, quota } = input.combinedCosign?.pool ?? await readReviewSeatPool(env, input.ports?.probeSeatPool);
  const { seats } = configuration;
  const worktree: ReviewPorts['worktree'] = input.ports?.worktree ?? ((ref, sha) => worktreeAt(input, ref, sha));
  const scopeCosigns = new Map<number, VerifiedScopeCosign>();
  const openParent = board.parent.state === 'open' && board.parent.number === input.parent;
  if (input.readScopeCosign && openParent) {
    for (const pr of open) {
      const page = comments.get(pr.number)!;
      if (page.comments.length === 0 || checkScopeGrowth(board, pr)?.reason !== 'scope_growth') continue;
      const receipt = input.readScopeCosign({
        env, parent: input.parent, parent_repository: board.parent.repository ?? board.repository,
        repository: board.repository, repository_id: repositoryId,
        pr: pr.number, head_sha: pr.head_sha, page, writer: commentWriter(input, board.repository),
        worktree: () => worktree(pr.head_ref, pr.head_sha),
      });
      if (receipt !== undefined) scopeCosigns.set(pr.number, receipt);
    }
  }
  const selected = planReviewSeatPool(board, comments, configuration, probes, quota, input.gatekeeper_light === true, scopeCosigns);
  const decisions = selected.decisions.filter(decision => input.pr === undefined || decision.pr === input.pr);
  let combined: CombinedRow | undefined;
  if (input.combinedCosign !== undefined) {
    const declined = { decisions, started: [], refused: [] };
    const [decision] = decisions;
    if (input.dry_run || !input.locked_board || !openParent || input.pr === undefined || decisions.length !== 1
      || decision.action !== 'start' || decision.round !== 1 || decision.writer_family === null) return declined;
    const routes = selected.routes.get(input.pr);
    const writer_model = decision.writer_models[0];
    if (!routes || !writer_model || !unstartedReview(open[0]!, comments.get(input.pr)!)) return declined;
    const { lock } = input.locked_board;
    lock.assertOwned();
    const seat = input.combinedCosign.plan({
      decision, routes, review: { mode: 'combined', review_started: false, writer_model },
    });
    const row = decision.seats.find(start => start.seat === seat);
    if (!row || row.reviewer_family === null || row.reviewer_family === decision.writer_family) return declined;
    const route = routes[row.seat];
    if (route.id === null || !isReviewRuntimeId(route.seat.runtime)) return declined;
    const { assertCurrent, prepare, observeStartup } = input.combinedCosign;
    combined = { decision, seat: row.seat, lock, assertCurrent, prepare, observeStartup };
  }
  const terminalsRead = input.host.seatTerminals(repositoryId);
  const seatTerminals = terminalsRead.status === 'observed' ? terminalsRead.terminals : [];
  const closingIssues = new Map(board.pull_requests.map(pr => [pr.number, pr.closes]));
  const pullRequests = new Map(open.map(pr => [pr.number, pr]));
  const profile = readRecordedInstallProfile(env);
  return {
    decisions,
    ...await executeReview(
      decisions,
      { repositoryId, parent: input.parent, dry_run: input.dry_run, gatekeeper: selected.gatekeeper, reviewer: seats.reviewer, profile,
        observe: input.observe, probes, routes: selected.routes,
        alternatives: selected.alternatives, combined,
      },
      {
        worktree,
        comment: (pr, body) => reviewGhText(input, ['pr', 'comment', String(pr), '--body-file', '-'], body),
        openReviewThreads: (pr, beforeRound) => readOpenReviewThreadsForProfile(pr, beforeRound, profile, args => reviewGhText(input, args)),
        readPullRequestBody: pr => readGhPullRequestBody(input, pr),
        readIssueBody: issue => readGhIssueBody(input, issue),
        resolveSpace: folder => resolveRepositorySpace(folder, { env }),
        placePane: placement => executeHerdrSeatPlacement(placement),
        claudeRepositoryRefusal: combined === undefined
          ? () => claudeRepositoryRefusal(input.repo_root, env)
          : () => claudeRepositoryRefusal(input.repo_root, env, 'read_only'),
        agy: { hc: Bun.which('hc', { PATH: env.PATH ?? '' }), env },
        piStartup: { env },
        codexStartup: { env },
        ...input.ports,
        commentPages: comments,
        pullRequests,
        seatTerminals: () => seatTerminals,
        closingIssues,
        launch: input.launch,
      },
    ),
  };
}

/** Check the hold and the parent of a locked board. The caller keeps the hold until the delegated start settles. */
export function delegateLockedReview({ board, lock }: ReviewLockedBoardInput, parent: number): DelegatedReviewBoard {
  if (!isReviewLockHold(lock)) {
    throw new BoardCollectError('review locked_board requires an active withReviewLock hold');
  }
  lock.assertOwned();
  if (board.parent.number !== parent) {
    throw new BoardCollectError(`locked board is for parent #${board.parent.number}, expected #${parent}`);
  }
  return { board, repository_id: lock.repository_id, owner_token: lock.owner_token };
}

/** Run a review start in a thread of the lock holder. The lock on disk must still name this process and the delegated hold. */
export async function runDelegatedReview(input: Omit<ReviewInput, 'locked_board'>, delegated: DelegatedReviewBoard): Promise<ReviewResultV1> {
  const env = input.env ?? process.env;
  const owner = readExclusiveDirectoryLockOwner(realpathSync(reviewLockRoot(env)), reviewLockName(delegated.repository_id));
  if (owner === null || owner.pid !== process.pid || owner.token !== delegated.owner_token) {
    throw new BoardCollectError('the delegated review lock is not held; nothing was started');
  }
  return runReviewLocked(input, delegated.repository_id, delegated.board, env);
}

/**
 * Plan the review start of one parent's pull requests and, unless `dry_run`, execute it.
 * When `locked_board` is provided (from the attention watcher), the caller already holds `review-start-<repositoryId>.lock`
 * and read the board after taking it; `runReview` verifies the lock hold and reuses that board without a second read.
 * Otherwise (`rh board review`), `runReview` acquires the lock and reads the board inside it.
 */
export async function runReview(input: ReviewInput): Promise<ReviewResultV1> {
  const env = input.env ?? process.env;
  if (input.locked_board !== undefined) {
    const { board, repository_id } = delegateLockedReview(input.locked_board, input.parent);
    return runReviewLocked(input, repository_id, board, env);
  }
  const repositoryId = String(readRepositoryId(input));
  const result = await withReviewLock(repositoryId, async () => {
    const board = await collectBoard({
      repo_root: input.repo_root,
      parent: input.parent,
      ...(input.parent_repository === undefined ? {} : { parent_repository: input.parent_repository }),
      host: input.host,
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.gh_bin === undefined ? {} : { gh_bin: input.gh_bin }),
      ...(input.timeout_ms === undefined ? {} : { timeout_ms: input.timeout_ms }),
      ...(input.gh_runner === undefined ? {} : { gh_runner: input.gh_runner }),
      ...(input.readiness === undefined ? {} : { readiness: input.readiness }),
      ...(input.archctx === undefined ? {} : { archctx: input.archctx }),
      ...(input.now === undefined ? {} : { now: input.now }),
    });
    return runReviewLocked(input, repositoryId, board, env);
  }, env);
  if (result === null) throw new BoardCollectError(REVIEW_LOCK_CONTENTION_MESSAGE);
  return result;
}
