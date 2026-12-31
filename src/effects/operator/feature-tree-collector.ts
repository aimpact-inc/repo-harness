// Reads the feature tree of each registered repository from its default branch on GitHub, and the facts that give each
// feature its state: the issues and pull requests that name it, and the newest release. It never writes. Every read must
// succeed, because a missing fact would show as a wrong state.

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { FEATURE_TREE_PATH, parseFeatureTree, type FeatureTree } from '../../core/ci/feature-tree';
import {
  FEATURE_LABEL_PREFIX,
  FEATURE_TREE_KIND,
  withStates,
  type FeatureTreeUnavailableReason,
  type FeatureTreeV1,
  type FeatureWork,
  type ReleaseFacts,
} from '../../core/operator/feature-tree-view';
import { repoHarnessHome } from '../repo-harness-home';
import { GH_TIMEOUT_MS, startRepositoryCollector, type DirectionCollectorOptions, type RepositoryCache, type RepositoryReadInput } from './direction-collector';

export type FeatureTreeCache = RepositoryCache<FeatureTreeV1, FeatureTreeUnavailableReason>;

/** The state changes with a merge or a release, and one cycle costs about 25 points of GitHub's 5000 an hour. */
export const FEATURE_TREE_INTERVAL_MS = 10 * 60_000;
/** A release that lies further behind the default branch is not read to its end, so its state stays unknown. */
const COMPARE_PAGES = 50;
const PAGE = 100;

export const TREE_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    file: object(expression: "HEAD:${FEATURE_TREE_PATH}") { ... on Blob { text isTruncated } }
    branch: defaultBranchRef { name target { oid } }
    release: latestRelease { tagName files: releaseAssets(first: 100) { nodes { name } } }
  }
}`;

// The oldest merged work decides if a feature is in a release, so the first page of merged work is enough.
export const WORK_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 50, after: $after, query: "${FEATURE_LABEL_PREFIX}") {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        open: issues(states: OPEN) { totalCount }
        planned: issues(states: OPEN, labels: ["status:deferred"]) { totalCount }
        done: issues(states: CLOSED, first: 20, orderBy: { field: CREATED_AT, direction: ASC }) {
          nodes { by: closedByPullRequestsReferences(first: 5, includeClosedPrs: true) { nodes { baseRefName mergeCommit { oid } } } }
        }
        pulls: pullRequests(states: OPEN) { totalCount }
        merged: pullRequests(states: MERGED, first: 20, orderBy: { field: CREATED_AT, direction: ASC }) { nodes { baseRefName mergeCommit { oid } } }
      }
    }
  }
}`;

interface Nodes<T> { readonly nodes: readonly T[] }
interface Pull { readonly baseRefName: string; readonly mergeCommit: { readonly oid: string } | null }
interface TreeAnswer {
  readonly file: { readonly text?: string | null; readonly isTruncated?: boolean } | null;
  readonly branch: { readonly name: string; readonly target: { readonly oid: string } } | null;
  readonly release: { readonly tagName: string; readonly files: Nodes<{ readonly name: string }> } | null;
}
interface WorkAnswer {
  readonly labels: Nodes<{
    readonly name: string;
    readonly open: { readonly totalCount: number };
    /** The open issues that nobody works on yet. */
    readonly planned: { readonly totalCount: number };
    readonly done: Nodes<{ readonly by: Nodes<Pull> | null }>;
    readonly pulls: { readonly totalCount: number };
    readonly merged: Nodes<Pull>;
  }> & { readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null } };
}

/** A failed call, an answer that is not JSON and an answer of another shape all throw, and the caller names one reason. */
export async function readFeatureTree({ id, github, env, run, signal, now }: RepositoryReadInput): Promise<FeatureTreeCache> {
  const unavailable = (reason: FeatureTreeUnavailableReason): FeatureTreeCache => ({ state: 'unavailable', reason });
  if (github === null || !GITHUB_REPOSITORY.test(github)) return unavailable('github_unknown');
  const [owner, name] = github.split('/') as [string, string];
  const gh = async (argv: readonly string[]): Promise<unknown> => {
    const result = await run('gh', ['api', ...argv], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
    if (!result.ok) throw new Error('gh failed');
    return JSON.parse(result.stdout);
  };
  const ask = async <T>(query: string, after: string | null = null): Promise<T> => {
    const answer = await gh(['graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...(after === null ? [] : ['-f', `after=${after}`])]) as
      { readonly data: { readonly repository: T | null } };
    if (answer.data.repository === null) throw new Error('no repository');
    return answer.data.repository;
  };

  const readWork = async (branch: string): Promise<ReadonlyMap<string, FeatureWork>> => {
    const work = new Map<string, FeatureWork>();
    let after: string | null = null;
    do {
      const { labels }: WorkAnswer = await ask<WorkAnswer>(WORK_QUERY, after);
      for (const label of labels.nodes) {
        if (!label.name.startsWith(FEATURE_LABEL_PREFIX)) continue;
        const pulls = [...label.merged.nodes, ...label.done.nodes.flatMap(issue => issue.by?.nodes ?? [])];
        work.set(label.name.slice(FEATURE_LABEL_PREFIX.length), {
          open: label.pulls.totalCount > 0 || label.open.totalCount > label.planned.totalCount,
          // Work on another branch reaches the default branch with its own pull request.
          merged: pulls.flatMap(pull => (pull.baseRefName === branch && pull.mergeCommit !== null ? [pull.mergeCommit.oid] : [])),
        });
      }
      after = labels.pageInfo.hasNextPage ? labels.pageInfo.endCursor : null;
    } while (after !== null);
    return work;
  };

  const readRelease = async ({ tagName, files }: NonNullable<TreeAnswer['release']>, head: string): Promise<ReleaseFacts> => {
    const missing = new Set<string>();
    for (let page = 1; page <= COMPARE_PAGES; page += 1) {
      const { total, commits } = await gh([`repos/${github}/compare/${encodeURIComponent(tagName)}...${head}?per_page=${PAGE}&page=${page}`, '--jq', '{total: .total_commits, commits: [.commits[].sha]}']) as
        { readonly total: number; readonly commits: readonly string[] };
      for (const commit of commits) missing.add(commit);
      if (missing.size >= total) return { files: files.nodes.map(file => file.name), missing };
      if (commits.length === 0) break;
    }
    throw new Error('the comparison with the release is not complete');
  };

  try {
    const { file, branch, release } = await ask<TreeAnswer>(TREE_QUERY);
    if (file === null || branch === null) return unavailable('tree_missing');
    let tree: FeatureTree;
    try {
      if (typeof file.text !== 'string' || file.isTruncated !== false) return unavailable('tree_invalid');
      tree = parseFeatureTree(file.text);
    } catch { return unavailable('tree_invalid'); }
    const [work, facts] = await Promise.all([
      readWork(branch.name),
      release === null ? null : readRelease(release, branch.target.oid),
    ]);
    return { state: 'ready', snapshot: { protocol: 1, kind: FEATURE_TREE_KIND, repository_id: id, collected_at: now.toISOString(), needs: withStates(tree, work, facts) } };
  } catch {
    return unavailable('github_unavailable');
  }
}

export const startFeatureTreeCollector = (options: DirectionCollectorOptions) =>
  startRepositoryCollector(options.interval_ms === undefined ? { ...options, interval_ms: FEATURE_TREE_INTERVAL_MS } : options, readFeatureTree);
