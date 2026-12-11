import {
  BOARD_PULL_REQUEST_FILE_LIMIT,
  BoardSourceError,
  type BoardCommentPageV1,
  type BoardPullRequestCandidateMetaV1,
  type BoardPullRequestFileV1,
  type BoardPullRequestReadV1,
  type BoardRollupContextV1,
} from '../../../core/board/source';
import {
  assembleCommentPages,
  decodeGraphqlPrRollupPage,
  decodeGraphqlPullRequestsBatch,
  prCommentsPreviousCursor,
  prRollupNextCursor,
  type GraphqlPullRequestDecoded,
} from '../../../core/board/source-graphql';
import { comments as decodeGraphqlComments, obj } from '../../../core/board/source-primitives';
import {
  decodeRestCheckRun,
  decodeRestHeadCommit,
  decodeRestPullRequest,
  decodeRestStatus,
  decodeRestWorkflow,
  decodeRestWorkflowRun,
} from '../../../core/board/source-pull-request';
import type { InstallProfile } from '../../../core/skill-surface/plugin-manifest';
import { readRecordedInstallProfile } from '../../host-config/install-state';
import {
  BOARD_GH_CONCURRENCY,
  BoardCollectError,
  GhOutputLimitError,
  allSettledOrThrow,
  createConcurrencyLimiter,
  mapConcurrent,
  readGhJson,
  readGhJsonWith,
  readRestListAsync,
  readRestObjectList,
  readRestObjectListAsync,
  runGh,
  runGhAsync,
  type GhAsyncInput,
  type GhCallResult,
  type GhInput,
  type LeafGhAsync,
} from '../collect-gh';
import {
  readCommitChecks,
  readCommitStatuses,
  readKnownIssueComments,
  readKnownIssueCommentsAsync,
} from '../github-reads';
import {
  GRAPHQL_COMMENT_MAX_PAGES,
  GRAPHQL_COMMENT_PAGE_SIZE,
  GRAPHQL_CONNECTION_MAX_PAGES,
  PR_COMMENTS_QUERY,
  PR_ROLLUP_QUERY,
  PULL_REQUEST_GROUP,
  followCursorAsync,
  followCursorSync,
  hydratePullRequestCommentProvenance,
  hydratePullRequestCommentProvenanceAsync,
  pullRequestsQuery,
  runGraphql,
  runGraphqlAsync,
} from '../collect-graphql';
import { closedPullRequestKey, type KeyedSources } from './keyed-sources';

function decodeWorkflowMap(rows: readonly unknown[]): ReadonlyMap<number, string> {
  return new Map(rows.map(row => {
    const workflow = decodeRestWorkflow(row);
    return [workflow.id, workflow.name] as const;
  }));
}

/** The workflow names of the repository by workflow id, read once per board read on first use. */
function workflowNameReader(input: GhInput, repository: string): () => ReadonlyMap<number, string> {
  let names: ReadonlyMap<number, string> | undefined;
  return () => names ??= decodeWorkflowMap(readRestObjectList(input, `repos/${repository}/actions/workflows?per_page=100`, 'workflows'));
}

function workflowNameReaderAsync(gh: LeafGhAsync, repository: string): () => Promise<ReadonlyMap<number, string>> {
  let pending: Promise<ReadonlyMap<number, string>> | undefined;
  return () => pending ??= readRestObjectListAsync(gh, `repos/${repository}/actions/workflows?per_page=100`, 'workflows').then(decodeWorkflowMap);
}

function assembleRollup(
  checks: readonly ReturnType<typeof decodeRestCheckRun>[],
  workflows: ReadonlyMap<number, { readonly name: string; readonly event: string }>,
  statuses: readonly BoardRollupContextV1[],
): readonly BoardRollupContextV1[] {
  return [...checks.map(({ actions, suite_id, ...check }) => {
    const workflow = actions ? workflows.get(suite_id) ?? null : null;
    return { ...check, workflow, ...(actions && workflow === null ? { unbound_workflow_suite: suite_id } : {}) };
  }), ...statuses];
}

function readRestRollup(input: GhInput, repository: string, headSha: string, workflowNames: () => ReadonlyMap<number, string>): readonly BoardRollupContextV1[] {
  const checks = readCommitChecks(input, repository, headSha);
  const workflows = checks.some(check => check.actions)
    ? new Map(readRestObjectList(input, `repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`, 'workflow_runs')
      .map(row => {
        const run = decodeRestWorkflowRun(row, headSha);
        const name = workflowNames().get(run.workflow_id);
        if (name === undefined) throw new BoardSourceError(`Actions workflow ${run.workflow_id} of ${headSha} is not in the workflow list`);
        return [run.suite_id, { name, event: run.event }] as const;
      }))
    : new Map<number, { readonly name: string; readonly event: string }>();
  return assembleRollup(checks, workflows, readCommitStatuses(input, repository, headSha));
}

async function readRestRollupAsync(
  gh: LeafGhAsync,
  repository: string,
  headSha: string,
  workflowNames: () => Promise<ReadonlyMap<number, string>>,
): Promise<readonly BoardRollupContextV1[]> {
  const commit = `repos/${repository}/commits/${headSha}`;
  const [rawChecks, rawStatuses] = await allSettledOrThrow([
    readRestObjectListAsync(gh, `${commit}/check-runs?filter=all&per_page=100`, 'check_runs'),
    readRestListAsync(gh, `${commit}/statuses`),
  ]);
  const checks = rawChecks.map(row => decodeRestCheckRun(row, headSha));
  const statuses = rawStatuses.map(decodeRestStatus);
  return [...await readRestCheckRunRollup(gh, repository, headSha, checks, workflowNames), ...statuses];
}

/** Attach workflow names and events to decoded REST check runs before selecting the newest reports. */
export async function readRestCheckRunRollup(
  gh: LeafGhAsync,
  repository: string,
  headSha: string,
  checks: readonly ReturnType<typeof decodeRestCheckRun>[],
  workflowNames = workflowNameReaderAsync(gh, repository),
): Promise<readonly BoardRollupContextV1[]> {
  let workflows = new Map<number, { readonly name: string; readonly event: string }>();
  if (checks.some(check => check.actions)) {
    const [rawRuns, names] = await allSettledOrThrow([
      readRestObjectListAsync(gh, `repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`, 'workflow_runs'),
      workflowNames(),
    ]);
    workflows = new Map(rawRuns.map(row => {
      const run = decodeRestWorkflowRun(row, headSha);
      const name = names.get(run.workflow_id);
      if (name === undefined) throw new BoardSourceError(`Actions workflow ${run.workflow_id} of ${headSha} is not in the workflow list`);
      return [run.suite_id, { name, event: run.event }] as const;
    }));
  }
  return assembleRollup(checks, workflows, []);
}

const PULL_REQUEST_FILE_PAGE = 100;
const lineCount = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function appendPullRequestFilesPage(files: Map<string, BoardPullRequestFileV1>, result: GhCallResult): boolean {
  let entries: unknown;
  try { entries = result.status === 0 ? JSON.parse(result.stdout) : null; } catch { return false; }
  if (!Array.isArray(entries)) return false;
  for (const entry of entries as { filename?: unknown; status?: unknown; previous_filename?: unknown; additions?: unknown; deletions?: unknown }[]) {
    if (typeof entry?.filename !== 'string' || entry.filename === '' || typeof entry.status !== 'string' || files.has(entry.filename)) return false;
    const previous = typeof entry.previous_filename === 'string' && entry.previous_filename !== '' ? entry.previous_filename : null;
    if ((entry.status === 'renamed' || entry.status === 'copied') && previous === null) return false;
    files.set(entry.filename, {
      path: entry.filename, status: entry.status, previous_path: previous,
      additions: lineCount(entry.additions), deletions: lineCount(entry.deletions),
    });
  }
  return true;
}

/** The file list feeds both scope and rename evidence. */
function pagedPullRequestFiles(input: GhInput, repository: string, number: number, count: number): readonly BoardPullRequestFileV1[] | null {
  if (count > BOARD_PULL_REQUEST_FILE_LIMIT) return null;
  const files = new Map<string, BoardPullRequestFileV1>();
  for (let page = 1; page <= Math.ceil(count / PULL_REQUEST_FILE_PAGE); page += 1) {
    const result = runGh(input, ['api', '--hostname', 'github.com', `repos/${repository}/pulls/${number}/files?per_page=${PULL_REQUEST_FILE_PAGE}&page=${page}`]);
    if (!appendPullRequestFilesPage(files, result)) return null;
  }
  return files.size === count ? [...files.values()] : null;
}

async function pagedPullRequestFilesAsync(gh: LeafGhAsync, repository: string, number: number, count: number): Promise<readonly BoardPullRequestFileV1[] | null> {
  if (count > BOARD_PULL_REQUEST_FILE_LIMIT) return null;
  const pageCount = Math.ceil(count / PULL_REQUEST_FILE_PAGE);
  if (pageCount === 0) return [];
  const results = await allSettledOrThrow(Array.from({ length: pageCount }, (_, index) =>
    gh(['api', '--hostname', 'github.com', `repos/${repository}/pulls/${number}/files?per_page=${PULL_REQUEST_FILE_PAGE}&page=${index + 1}`])));
  const files = new Map<string, BoardPullRequestFileV1>();
  for (const result of results) {
    if (!appendPullRequestFilesPage(files, result)) return null;
  }
  return files.size === count ? [...files.values()] : null;
}

function readPullRequestComments(input: GhInput, repository: string, number: number, count: number): BoardCommentPageV1 {
  try {
    const thread = readKnownIssueComments(input, repository, number, count);
    return { truncated: thread.comments.length < count, comments: thread.comments };
  } catch (error) {
    if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
    return { truncated: true, comments: [] };
  }
}

async function readPullRequestCommentsAsync(gh: LeafGhAsync, repository: string, number: number, count: number): Promise<BoardCommentPageV1> {
  try {
    const thread = await readKnownIssueCommentsAsync(gh, repository, number, count);
    return { truncated: thread.comments.length < count, comments: thread.comments };
  } catch (error) {
    if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
    return { truncated: true, comments: [] };
  }
}

function assertPullRequestHeadPinned(
  number: number,
  before: { readonly head_sha: string; readonly base_sha: string; readonly changed_files: number },
  after: { readonly head_sha: string; readonly base_sha: string; readonly changed_files: number },
): void {
  if (after.head_sha !== before.head_sha || after.base_sha !== before.base_sha || after.changed_files !== before.changed_files) {
    throw new BoardSourceError(`PR #${number} changed while reading files`);
  }
}

function assemblePullRequestRead(
  number: number,
  pr: Omit<ReturnType<typeof decodeRestPullRequest>, 'comment_count' | 'repository_id'>,
  headCommittedAt: string,
  details: readonly BoardPullRequestFileV1[] | null,
  comments: BoardCommentPageV1,
  rollup: readonly BoardRollupContextV1[],
): BoardPullRequestReadV1 {
  const additions = details?.every(file => file.additions !== null)
    ? Object.fromEntries(details.map(file => [file.path, file.additions!])) : null;
  // A rename across tests/ counts the whole moved file outside tests/ in `git diff --numstat`; REST gives only the content change, so the count is unknown.
  const crossesTests = details?.some(file => file.previous_path !== null && file.previous_path.startsWith('tests/') !== file.path.startsWith('tests/')) === true;
  const nonTest = details?.filter(file => !file.path.startsWith('tests/'));
  const nonTestChangedLines = !crossesTests && nonTest?.every(file => file.additions !== null && file.deletions !== null)
    ? nonTest.reduce((sum, file) => sum + file.additions! + file.deletions!, 0) : null;
  return {
    number,
    url: pr.url,
    state: pr.state,
    is_draft: pr.is_draft,
    body: pr.body,
    base_ref: pr.base_ref,
    base_sha: pr.base_sha,
    head_ref: pr.head_ref,
    head_sha: pr.head_sha,
    merged_at: pr.merged_at,
    head_committed_at: headCommittedAt,
    files: details?.map(file => file.path) ?? null,
    file_details: details,
    has_renamed_files: details?.some(file => file.previous_path !== null) ?? null,
    file_additions: additions,
    non_test_changed_lines: nonTestChangedLines,
    comments,
    readiness_inputs: {
      changed_files: pr.changed_files, mergeable: pr.mergeable, cross_repository: pr.cross_repository,
      updated_at: pr.updated_at, review_comment_count: pr.review_comment_count, rollup,
    },
  };
}

export interface ReadPullRequestsOptions {
  readonly sources?: KeyedSources;
  readonly candidate_meta?: ReadonlyMap<number, BoardPullRequestCandidateMetaV1>;
  readonly now?: () => Date;
  readonly profile?: InstallProfile;
  readonly env?: NodeJS.ProcessEnv;
}

function cachedClosedPullRequest(
  repository: string,
  number: number,
  options: ReadPullRequestsOptions | undefined,
): BoardPullRequestReadV1 | undefined {
  const sources = options?.sources;
  const meta = options?.candidate_meta?.get(number);
  if (sources === undefined || meta === undefined) return undefined;
  const key = closedPullRequestKey({ repository, number, updated_at: meta.updated_at, state: meta.state });
  return sources.getPullRequest(key, options?.now?.() ?? new Date());
}

function chunkNumbers(numbers: readonly number[], size: number): number[][] {
  const chunks: number[][] = [];
  for (let index = 0; index < numbers.length; index += size) chunks.push(numbers.slice(index, index + size));
  return chunks;
}

function decodePrCommentPage(data: unknown, label: string): BoardCommentPageV1 {
  const prNode = obj(obj(obj(data, `${label} data`).repository, `${label} repository`).pullRequest, `${label} pullRequest`);
  return decodeGraphqlComments(prNode.comments, `${label}.comments`);
}

function completeGraphqlPrSync(
  input: GhInput,
  owner: string,
  name: string,
  entry: GraphqlPullRequestDecoded,
): BoardPullRequestReadV1 {
  const repository = `${owner}/${name}`;
  const { pr } = entry;
  const get = (path: string) => readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/${path}`]);

  let details = entry.inline_file_details;
  if (entry.needs_rest_files) {
    details = pagedPullRequestFiles(input, repository, pr.number, pr.changed_files);
    if (details !== null && details.length > 0 && pr.state !== 'merged') {
      assertPullRequestHeadPinned(pr.number, pr, decodeRestPullRequest(get(`pulls/${pr.number}`), repository, pr.number));
    }
  }

  let comments: BoardCommentPageV1;
  if (entry.comments_start_cursor === null) {
    comments = entry.comments;
  } else {
    try {
      const firstExtra = runGraphql(input, PR_COMMENTS_QUERY, [
        { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: pr.number, typed: true }, { key: 'before', value: entry.comments_start_cursor },
      ]);
      const extraPages = followCursorSync(
        firstExtra,
        prCommentsPreviousCursor,
        cursor => runGraphql(input, PR_COMMENTS_QUERY, [
          { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: pr.number, typed: true }, { key: 'before', value: cursor },
        ]),
        `PR #${pr.number} comments`,
        GRAPHQL_COMMENT_PAGE_SIZE,
        GRAPHQL_COMMENT_MAX_PAGES,
      );
      comments = assembleCommentPages(
        [entry.comments, ...extraPages.map((page, index) => decodePrCommentPage(page, `PR #${pr.number} comment page ${index + 1}`))],
        undefined,
        `PR #${pr.number}`,
      );
    } catch (error) {
      if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
      comments = { truncated: true, comments: entry.comments.comments };
    }
  }
  comments = hydratePullRequestCommentProvenance(input, repository, pr.number, comments);

  let rollup = entry.rollup;
  if (entry.rollup_end_cursor !== null) {
    const firstExtra = runGraphql(input, PR_ROLLUP_QUERY, [
      { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'oid', value: pr.head_sha }, { key: 'after', value: entry.rollup_end_cursor },
    ]);
    const extraPages = followCursorSync(
      firstExtra,
      (page, at) => prRollupNextCursor(page, at, pr.head_sha),
      cursor => runGraphql(input, PR_ROLLUP_QUERY, [
        { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'oid', value: pr.head_sha }, { key: 'after', value: cursor },
      ]),
      `PR #${pr.number} statusCheckRollup`,
      100,
      GRAPHQL_CONNECTION_MAX_PAGES,
    );
    rollup = [...rollup, ...extraPages.flatMap((page, index) => decodeGraphqlPrRollupPage(page, pr.head_sha, `PR #${pr.number} rollup page ${index + 1}`))];
  }

  return assemblePullRequestRead(pr.number, pr, entry.head_committed_at, details, comments, rollup);
}

async function completeGraphqlPrAsync(
  gh: LeafGhAsync,
  owner: string,
  name: string,
  entry: GraphqlPullRequestDecoded,
): Promise<BoardPullRequestReadV1> {
  const repository = `${owner}/${name}`;
  const { pr } = entry;
  const get = (path: string) => readGhJsonWith(gh, ['api', '--hostname', 'github.com', `repos/${repository}/${path}`]);

  const filesTask = async (): Promise<readonly BoardPullRequestFileV1[] | null> => {
    if (!entry.needs_rest_files) return entry.inline_file_details;
    const details = await pagedPullRequestFilesAsync(gh, repository, pr.number, pr.changed_files);
    if (details !== null && details.length > 0 && pr.state !== 'merged') {
      assertPullRequestHeadPinned(pr.number, pr, decodeRestPullRequest(await get(`pulls/${pr.number}`), repository, pr.number));
    }
    return details;
  };

  const commentsTask = async (): Promise<BoardCommentPageV1> => {
    let page: BoardCommentPageV1;
    if (entry.comments_start_cursor === null) {
      page = entry.comments;
    } else {
      try {
        const firstExtra = await runGraphqlAsync(gh, PR_COMMENTS_QUERY, [
          { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: pr.number, typed: true }, { key: 'before', value: entry.comments_start_cursor },
        ]);
        const extraPages = await followCursorAsync(
          firstExtra,
          prCommentsPreviousCursor,
          cursor => runGraphqlAsync(gh, PR_COMMENTS_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: pr.number, typed: true }, { key: 'before', value: cursor },
          ]),
          `PR #${pr.number} comments`,
          GRAPHQL_COMMENT_PAGE_SIZE,
          GRAPHQL_COMMENT_MAX_PAGES,
        );
        page = assembleCommentPages(
          [entry.comments, ...extraPages.map((p, index) => decodePrCommentPage(p, `PR #${pr.number} comment page ${index + 1}`))],
          undefined,
          `PR #${pr.number}`,
        );
      } catch (error) {
        if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
        page = { truncated: true, comments: entry.comments.comments };
      }
    }
    return hydratePullRequestCommentProvenanceAsync(gh, repository, pr.number, page);
  };

  const rollupTask = async (): Promise<readonly BoardRollupContextV1[]> => {
    if (entry.rollup_end_cursor === null) return entry.rollup;
    const firstExtra = await runGraphqlAsync(gh, PR_ROLLUP_QUERY, [
      { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'oid', value: pr.head_sha }, { key: 'after', value: entry.rollup_end_cursor },
    ]);
    const extraPages = await followCursorAsync(
      firstExtra,
      (page, at) => prRollupNextCursor(page, at, pr.head_sha),
      cursor => runGraphqlAsync(gh, PR_ROLLUP_QUERY, [
        { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'oid', value: pr.head_sha }, { key: 'after', value: cursor },
      ]),
      `PR #${pr.number} statusCheckRollup`,
      100,
      GRAPHQL_CONNECTION_MAX_PAGES,
    );
    return [...entry.rollup, ...extraPages.flatMap((page, index) => decodeGraphqlPrRollupPage(page, pr.head_sha, `PR #${pr.number} rollup page ${index + 1}`))];
  };

  const [details, comments, rollup] = await allSettledOrThrow([filesTask(), commentsTask(), rollupTask()]);
  return assemblePullRequestRead(pr.number, pr, entry.head_committed_at, details, comments, rollup);
}

/** Read one metadata record per cross-referenced PR: GraphQL batched on `local`, REST on `cloud`, with no cross-path fallback. */
export function readPullRequests(
  input: GhInput,
  owner: string,
  name: string,
  numbers: readonly number[],
  options?: ReadPullRequestsOptions,
): BoardPullRequestReadV1[] {
  const repository = `${owner}/${name}`;
  const profile = options?.profile ?? readRecordedInstallProfile(options?.env ?? input.env);
  if (profile === 'local') {
    const resolved = new Map<number, BoardPullRequestReadV1>();
    const uncached: number[] = [];
    for (const number of numbers) {
      const cached = cachedClosedPullRequest(repository, number, options);
      if (cached !== undefined) resolved.set(number, cached);
      else uncached.push(number);
    }
    for (const group of chunkNumbers(uncached, PULL_REQUEST_GROUP)) {
      const data = runGraphql(input, pullRequestsQuery(group), [{ key: 'owner', value: owner }, { key: 'name', value: name }]);
      for (const decoded of decodeGraphqlPullRequestsBatch(data, group)) {
        const read = completeGraphqlPrSync(input, owner, name, decoded);
        options?.sources?.setPullRequest(repository, read, options.now?.() ?? new Date());
        resolved.set(read.number, read);
      }
    }
    return numbers.map(number => resolved.get(number)!);
  }
  const get = (path: string) => readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/${path}`]);
  const rollups = new Map<string, readonly BoardRollupContextV1[]>();
  const headCommits = new Map<string, string>();
  const workflowNames = workflowNameReader(input, repository);
  return numbers.map(number => {
    const cached = cachedClosedPullRequest(repository, number, options);
    if (cached !== undefined) return cached;
    const target = () => decodeRestPullRequest(get(`pulls/${number}`), repository, number);
    const pr = target();
    let headCommittedAt = headCommits.get(pr.head_sha);
    if (headCommittedAt === undefined) {
      headCommittedAt = decodeRestHeadCommit(get(`git/commits/${pr.head_sha}`), pr.head_sha);
      headCommits.set(pr.head_sha, headCommittedAt);
    }
    const details = pagedPullRequestFiles(input, repository, number, pr.changed_files);
    if (details !== null && details.length > 0 && pr.state !== 'merged') {
      assertPullRequestHeadPinned(number, pr, target());
    }
    const comments = readPullRequestComments(input, repository, number, pr.comment_count);
    const rollup = rollups.get(pr.head_sha) ?? readRestRollup(input, repository, pr.head_sha, workflowNames);
    rollups.set(pr.head_sha, rollup);
    const read = assemblePullRequestRead(number, pr, headCommittedAt, details, comments, rollup);
    options?.sources?.setPullRequest(repository, read, options.now?.() ?? new Date());
    return read;
  });
}

export async function readPullRequestsWithRunner(
  gh: LeafGhAsync,
  owner: string,
  name: string,
  numbers: readonly number[],
  options?: ReadPullRequestsOptions,
): Promise<BoardPullRequestReadV1[]> {
  const repository = `${owner}/${name}`;
  const profile = options?.profile ?? readRecordedInstallProfile(options?.env);
  if (profile === 'local') {
    const resolved = new Map<number, BoardPullRequestReadV1>();
    const uncached: number[] = [];
    for (const number of numbers) {
      const cached = cachedClosedPullRequest(repository, number, options);
      if (cached !== undefined) resolved.set(number, cached);
      else uncached.push(number);
    }
    if (uncached.length > 0) {
      const chunks = chunkNumbers(uncached, PULL_REQUEST_GROUP);
      const decodedGroups = await mapConcurrent(chunks, BOARD_GH_CONCURRENCY, async group => {
        const data = await runGraphqlAsync(gh, pullRequestsQuery(group), [{ key: 'owner', value: owner }, { key: 'name', value: name }]);
        return decodeGraphqlPullRequestsBatch(data, group);
      });
      const completed = await mapConcurrent(decodedGroups.flat(), BOARD_GH_CONCURRENCY, async decoded => {
        const read = await completeGraphqlPrAsync(gh, owner, name, decoded);
        options?.sources?.setPullRequest(repository, read, options.now?.() ?? new Date());
        return read;
      });
      for (const read of completed) resolved.set(read.number, read);
    }
    return numbers.map(number => resolved.get(number)!);
  }
  const get = (path: string) => readGhJsonWith(gh, ['api', '--hostname', 'github.com', `repos/${repository}/${path}`]);
  const rollups = new Map<string, Promise<readonly BoardRollupContextV1[]>>();
  const headCommits = new Map<string, Promise<string>>();
  const workflowNames = workflowNameReaderAsync(gh, repository);
  const rollupFor = (headSha: string): Promise<readonly BoardRollupContextV1[]> => {
    let pending = rollups.get(headSha);
    if (pending === undefined) {
      pending = readRestRollupAsync(gh, repository, headSha, workflowNames);
      rollups.set(headSha, pending);
    }
    return pending;
  };
  const headCommitFor = (headSha: string): Promise<string> => {
    let pending = headCommits.get(headSha);
    if (pending === undefined) {
      pending = get(`git/commits/${headSha}`).then(raw => decodeRestHeadCommit(raw, headSha));
      headCommits.set(headSha, pending);
    }
    return pending;
  };
  return mapConcurrent(numbers, BOARD_GH_CONCURRENCY, async number => {
    const cached = cachedClosedPullRequest(repository, number, options);
    if (cached !== undefined) return cached;
    const target = async () => decodeRestPullRequest(await get(`pulls/${number}`), repository, number);
    const pr = await target();
    const filesAndPin = async (): Promise<readonly BoardPullRequestFileV1[] | null> => {
      const details = await pagedPullRequestFilesAsync(gh, repository, number, pr.changed_files);
      if (details !== null && details.length > 0 && pr.state !== 'merged') {
        assertPullRequestHeadPinned(number, pr, await target());
      }
      return details;
    };
    const [headCommittedAt, details, comments, rollup] = await allSettledOrThrow([
      headCommitFor(pr.head_sha),
      filesAndPin(),
      readPullRequestCommentsAsync(gh, repository, number, pr.comment_count),
      rollupFor(pr.head_sha),
    ]);
    const read = assemblePullRequestRead(number, pr, headCommittedAt, details, comments, rollup);
    options?.sources?.setPullRequest(repository, read, options.now?.() ?? new Date());
    return read;
  });
}

/** Async counterpart of `readPullRequests`: reads PRs with bounded concurrency and reuses stored closed/merged reads. */
export async function readPullRequestsAsync(
  input: GhAsyncInput,
  owner: string,
  name: string,
  numbers: readonly number[],
  options?: ReadPullRequestsOptions,
): Promise<BoardPullRequestReadV1[]> {
  const limiter = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);
  const profile = options?.profile ?? readRecordedInstallProfile(options?.env ?? input.env);
  return readPullRequestsWithRunner(args => limiter(() => runGhAsync(input, args)), owner, name, numbers, { ...options, profile });
}
