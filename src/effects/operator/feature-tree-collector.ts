// Reads the feature tree of each registered repository from its default branch on GitHub, and the facts that give each
// feature its state: the issues and pull requests that name it, and the newest release. It never writes. Every read must
// succeed, because a missing fact would show as a wrong state.

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { FEATURE_TREE_PATH, parseFeatureTree, type FeatureTree } from '../../core/ci/feature-tree';
import {
  decodeFeatureTree,
  FEATURE_LABEL_PREFIX,
  FEATURE_TREE_KIND,
  withStates,
  matchesReleasePackage,
  type FeatureTreeUnavailableReason,
  type FeatureTreeV1,
  type FeatureWork,
  type ReleaseFacts,
} from '../../core/operator/feature-tree-view';
import { repoHarnessHome } from '../repo-harness-home';
import { GH_TIMEOUT_MS, startRepositoryCollector, type DirectionCollectorOptions, type RepositoryCache, type RepositoryCollectorHandle, type RepositoryReadInput } from './direction-collector';
import type { GithubPace } from './github-pace';
import { createSavedSnapshots } from './saved-snapshots';

export type FeatureTreeCache = RepositoryCache<FeatureTreeV1, FeatureTreeUnavailableReason>;

/** The state changes with a merge or a release, and one cycle costs about 25 points of GitHub's 5000 an hour. */
export const FEATURE_TREE_INTERVAL_MS = 10 * 60_000;
/** A release that lies further behind the default branch is not read to its end, so its state stays unknown. */
const COMPARE_PAGES = 50;
const PAGE = 100;

const PAGE_INFO = 'totalCount pageInfo { hasNextPage endCursor }';
const PULL_FIELDS = 'id repository { nameWithOwner } baseRefName mergeCommit { oid }';
const CLOSED_FIELDS = `id by: closedByPullRequestsReferences(first: 5, includeClosedPrs: true) { ${PAGE_INFO} nodes { ${PULL_FIELDS} } }`;

export const TREE_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    file: object(expression: "HEAD:${FEATURE_TREE_PATH}") { ... on Blob { text isTruncated } }
    branch: defaultBranchRef { name target { oid } }
    release: latestRelease { id tagName files: releaseAssets(first: 100) { ${PAGE_INFO} nodes { id name } } }
  }
}`;

export const WORK_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 50, after: $after, query: "${FEATURE_LABEL_PREFIX}") {
      ${PAGE_INFO}
      nodes {
        id name
        open: issues(states: OPEN) { totalCount }
        planned: issues(states: OPEN, labels: ["status:deferred"]) { totalCount }
        done: issues(states: CLOSED, first: 20, orderBy: { field: CREATED_AT, direction: ASC }) {
          ${PAGE_INFO} nodes { ${CLOSED_FIELDS} }
        }
        pulls: pullRequests(states: OPEN) { totalCount }
        merged: pullRequests(states: MERGED, first: 20, orderBy: { field: CREATED_AT, direction: ASC }) { ${PAGE_INFO} nodes { ${PULL_FIELDS} } }
      }
    }
  }
}`;

const nodeQuery = (type: string, connection: string): string => `query($id: ID!, $after: String!) {
  node(id: $id) { id __typename ... on ${type} { page: ${connection} } }
}`;
const MERGED_PAGE = nodeQuery('Label', `pullRequests(states: MERGED, first: 20, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) { ${PAGE_INFO} nodes { ${PULL_FIELDS} } }`);
const DONE_PAGE = nodeQuery('Label', `issues(states: CLOSED, first: 20, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) { ${PAGE_INFO} nodes { ${CLOSED_FIELDS} } }`);
const CLOSING_PAGE = nodeQuery('Issue', `closedByPullRequestsReferences(first: 5, after: $after, includeClosedPrs: true) { ${PAGE_INFO} nodes { ${PULL_FIELDS} } }`);
const ASSET_PAGE = nodeQuery('Release', `releaseAssets(first: 100, after: $after) { ${PAGE_INFO} nodes { id name } }`);

/** What can change a state: the branch, the release, an issue, a pull request and the labels. It costs one point. */
export const MARK_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    branch: defaultBranchRef { name target { oid } }
    release: latestRelease { id tagName updatedAt releaseAssets { totalCount } }
    issues(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number updatedAt } }
    pullRequests(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number updatedAt } }
    labels(query: "${FEATURE_LABEL_PREFIX}") { totalCount }
  }
}`;

/** One string for everything above, or null when GitHub gave no full answer. */
async function readMark({ github, env, run, signal }: RepositoryReadInput): Promise<string | null> {
  if (github === null || !GITHUB_REPOSITORY.test(github)) return null;
  const [owner, name] = github.split('/') as [string, string];
  const result = await run('gh', ['api', 'graphql', '-f', `query=${MARK_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`],
    { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
  if (!result.ok) return null;
  try {
    const { data, errors } = JSON.parse(result.stdout) as { data?: { repository?: unknown }; errors?: unknown };
    return errors === undefined && data?.repository ? JSON.stringify(data.repository) : null;
  } catch { return null; }
}

interface Identified { readonly id: string }
interface Page<T extends Identified> {
  readonly nodes: readonly T[];
  readonly totalCount: number;
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}
interface Pull extends Identified {
  readonly baseRefName: string;
  readonly repository: { readonly nameWithOwner: string };
  readonly mergeCommit: { readonly oid: string } | null;
}
interface ClosedIssue extends Identified { readonly by: Page<Pull> | null }
interface Asset extends Identified { readonly name: string }
interface TreeAnswer {
  readonly file: { readonly text?: string | null; readonly isTruncated?: boolean } | null;
  readonly branch: { readonly name: string; readonly target: { readonly oid: string } } | null;
  readonly release: (Identified & { readonly tagName: string; readonly files: Page<Asset> }) | null;
}
interface Label extends Identified {
  readonly name: string;
  readonly open: { readonly totalCount: number };
  readonly planned: { readonly totalCount: number };
  readonly done: Page<ClosedIssue>;
  readonly pulls: { readonly totalCount: number };
  readonly merged: Page<Pull>;
}
interface WorkAnswer { readonly labels: Page<Label> }

const COUNT = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const OID = /^[a-f0-9]{40}$/u;
const MAX_EXTRA_PAGES = 50;
const MAX_ANCESTRY_CHECKS = 50;
const MAX_READ_MS = 30_000;
/** The final branch and release tag checks are mandatory; optional historical ancestry may leave a feature unknown. */
const CONSISTENCY_RESERVE_MS = 10_000;
const CONSISTENCY_QUERY = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { branch: defaultBranchRef { name target { oid } } release: latestRelease { id tagName } } }`;
const invalid = (what: string): never => { throw new Error(what); };

/** Never interpret an incomplete connection as no work. Shared by outer and nested connections. */
async function allPages<T extends Identified>(first: Page<T>, next: (cursor: string) => Promise<Page<T>>): Promise<T[]> {
  if (!COUNT(first.totalCount)) return invalid('invalid connection count');
  const total = first.totalCount;
  const rows: T[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let page = first;
  for (;;) {
    if (page.totalCount !== total || !Array.isArray(page.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') return invalid('connection changed');
    for (const row of page.nodes) {
      if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) return invalid('invalid connection identity');
      ids.add(row.id);
      rows.push(row);
    }
    if (rows.length > total) return invalid('connection overflow');
    if (!page.pageInfo.hasNextPage) {
      if (rows.length !== total) return invalid('connection incomplete');
      return rows;
    }
    const cursor = page.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || page.nodes.length === 0 || rows.length === total) return invalid('connection did not progress');
    cursors.add(cursor);
    page = await next(cursor);
  }
}
/** A failed call, an answer that is not JSON and an answer of another shape all throw, and the caller names one reason. */
export async function readFeatureTree({ id, github, env, run, signal, now }: RepositoryReadInput): Promise<FeatureTreeCache> {
  const unavailable = (reason: FeatureTreeUnavailableReason): FeatureTreeCache => ({ state: 'unavailable', reason });
  if (github === null || !GITHUB_REPOSITORY.test(github)) return unavailable('github_unknown');
  const [owner, name] = github.split('/') as [string, string];
  const deadline = Date.now() + MAX_READ_MS;
  const gh = async (argv: readonly string[], until = deadline): Promise<unknown> => {
    const left = until - Date.now();
    if (left <= 0 || signal.aborted) return invalid('read deadline exceeded');
    const result = await run('gh', ['api', ...argv], { cwd: repoHarnessHome(env), env, timeout_ms: Math.min(GH_TIMEOUT_MS, left), signal });
    if (!result.ok) throw new Error('gh failed');
    return JSON.parse(result.stdout);
  };
  const query = async <T>(text: string, vars: Record<string, string>): Promise<T> => {
    const result = await gh(['graphql', '-f', `query=${text}`, ...Object.entries(vars).flatMap(([key, value]) => ['-f', `${key}=${value}`])]) as
      { readonly data: T; readonly errors?: readonly unknown[] };
    if (!result.data || (result.errors && result.errors.length > 0)) return invalid('incomplete GraphQL result');
    return result.data;
  };
  const ask = async <T>(text: string, after: string | null = null): Promise<T> => {
    const { repository } = await query<{ repository: T | null }>(text, { owner, name, ...(after === null ? {} : { after }) });
    if (!repository) return invalid('no repository');
    return repository;
  };
  let extraPages = 0;
  const usePage = () => {
    if (++extraPages > MAX_EXTRA_PAGES) invalid('connection page budget exhausted');
  };
  const follow = async <T extends Identified>(text: string, type: string, nodeId: string, after: string): Promise<Page<T>> => {
    usePage();
    const { node } = await query<{ node: (Identified & { __typename: string; page: Page<T> }) | null }>(text, { id: nodeId, after });
    if (!node || node.id !== nodeId || node.__typename !== type || !node.page) return invalid('different connection owner');
    return node.page;
  };

  const readWork = async (branch: string, known: ReadonlySet<string>): Promise<ReadonlyMap<string, FeatureWork>> => {
    const work = new Map<string, FeatureWork>();
    const { labels } = await ask<WorkAnswer>(WORK_QUERY);
    const all = await allPages(labels, async after => { usePage(); return (await ask<WorkAnswer>(WORK_QUERY, after)).labels; });
    for (const label of all) {
      if (!label.name.startsWith(FEATURE_LABEL_PREFIX)) continue;
      const feature = label.name.slice(FEATURE_LABEL_PREFIX.length);
      if (!known.has(feature)) continue;
      if (work.has(feature) || ![label.open.totalCount, label.planned.totalCount, label.pulls.totalCount].every(COUNT) || label.planned.totalCount > label.open.totalCount) return invalid('invalid issue counts');
      const open = label.pulls.totalCount > 0 || label.open.totalCount > label.planned.totalCount;
      const commits = new Set<string>();
      try {
        const merged = await allPages(label.merged, after => follow<Pull>(MERGED_PAGE, 'Label', label.id, after));
        const done = await allPages(label.done, after => follow<ClosedIssue>(DONE_PAGE, 'Label', label.id, after));
        const pulls = [...merged];
        for (const issue of done) {
          if (issue.by === null) return invalid('closing references unavailable');
          pulls.push(...await allPages(issue.by, after => follow<Pull>(CLOSING_PAGE, 'Issue', issue.id, after)));
        }
        for (const pull of pulls) {
          if (pull.repository.nameWithOwner.toLowerCase() !== github.toLowerCase() || pull.baseRefName !== branch || pull.mergeCommit === null) continue;
          if (!OID.test(pull.mergeCommit.oid)) return invalid('invalid merge identity');
          commits.add(pull.mergeCommit.oid);
        }
        work.set(feature, { open, merged: [...commits], complete: true });
      } catch {
        if (signal.aborted) return invalid('read cancelled');
        // Other complete features still have their own facts.
        work.set(feature, { open, merged: [], complete: false });
      }
    }
    return work;
  };

  interface Comparison { readonly status: string; readonly ahead: number; readonly behind: number; readonly total: number; readonly base: string; readonly mergeBase: string; readonly commits: readonly string[] }
  const compare = async (base: string, head: string, perPage: number, page: number, until = deadline): Promise<Comparison> => gh([
    `repos/${github}/compare/${encodeURIComponent(base)}...${head}?per_page=${perPage}&page=${page}`,
    '--jq', '{status: .status, ahead: .ahead_by, behind: .behind_by, total: .total_commits, base: .base_commit.sha, mergeBase: .merge_base_commit.sha, commits: [.commits[].sha]}',
  ], until) as Promise<Comparison>;
  const forward = (c: Comparison): boolean =>
    OID.test(c.base) && c.base === c.mergeBase && c.behind === 0 && COUNT(c.ahead) && c.total === c.ahead &&
      (c.status === 'ahead' && c.ahead > 0 || c.status === 'identical' && c.ahead === 0);

  const readRelease = async ({ id: releaseId, tagName, files }: NonNullable<TreeAnswer['release']>, head: string, work: ReadonlyMap<string, FeatureWork>, active: ReadonlyMap<string, string | null>): Promise<ReleaseFacts & { releaseCommit: string }> => {
    if (!OID.test(head)) return invalid('invalid default branch identity');
    const assets = await allPages(files, after => follow<Asset>(ASSET_PAGE, 'Release', releaseId, after));
    if (assets.some(asset => typeof asset.name !== 'string' || !asset.name)) return invalid('invalid release asset');
    const first = await compare(tagName, head, PAGE, 1);
    if (!forward(first)) return invalid('release is not an ancestor of the default branch');
    const missing = new Set<string>();
    let last: string | null = null;
    for (let page = 1; page <= COMPARE_PAGES; page += 1) {
      const current = page === 1 ? first : await compare(first.base, head, PAGE, page);
      if (!forward(current) || current.base !== first.base || current.total !== first.total || current.status !== first.status || !Array.isArray(current.commits)) return invalid('comparison changed');
      for (const commit of current.commits) {
        if (!OID.test(commit) || missing.has(commit)) return invalid('invalid comparison identity');
        missing.add(commit); last = commit;
      }
      if (missing.size > first.total) return invalid('comparison overflow');
      if (missing.size === first.total) {
        if (last !== null ? last !== head : first.base !== head) return invalid('comparison did not reach head');
        break;
      }
      if (!current.commits.length) return invalid('comparison incomplete');
    }
    if (missing.size !== first.total) return invalid('comparison incomplete');
    // A labelled PR can predate a rewritten branch. Absence from the compare tail
    // is not positive release ancestry. Prove it, within a bounded read budget.
    const included = new Set<string>();
    const proofDeadline = deadline - CONSISTENCY_RESERVE_MS;
    let checks = 0;
    const attempted = new Set<string>();
    const names = assets.map(asset => asset.name);
    for (const [feature, pack] of active) {
      if (!matchesReleasePackage(pack, names)) continue;
      const candidates = (work.get(feature)?.merged ?? []).filter(merge => !missing.has(merge));
      if (candidates.some(merge => included.has(merge))) continue;
      for (const merge of candidates) {
        // Exact equality needs no optional GitHub call, even when the proof budget is exhausted.
        if (merge === first.base) { included.add(merge); break; }
        if (checks >= MAX_ANCESTRY_CHECKS || Date.now() >= proofDeadline) continue;
        if (attempted.has(merge)) continue;
        attempted.add(merge);
        checks += 1;
        try {
          const proof = await compare(merge, first.base, 1, 1, proofDeadline);
          if (forward(proof) && proof.base === merge) { included.add(merge); break; }
        } catch {
          if (signal.aborted) return invalid('read cancelled');
          // No positive ancestry receipt: this baseline remains unknown.
        }
      }
    }
    return { files: assets.map(asset => asset.name), missing, included, releaseCommit: first.base };
  };

  try {
    const { file, branch, release } = await ask<TreeAnswer>(TREE_QUERY);
    if (file === null || branch === null) return unavailable('tree_missing');
    let tree: FeatureTree;
    try {
      if (typeof file.text !== 'string' || file.isTruncated !== false) return unavailable('tree_invalid');
      tree = parseFeatureTree(file.text);
    } catch { return unavailable('tree_invalid'); }
    const active = new Map<string, string | null>();
    const collectIds = (features: FeatureTree['needs'][number]['features'], parent: string | null): void => {
      for (const feature of features) {
        if (feature.cancelled !== null) continue;
        const pack = feature.package ?? parent;
        if (feature.features.length === 0) active.set(feature.id, pack);
        else collectIds(feature.features, pack);
      }
    };
    for (const need of tree.needs) if (need.cancelled === null) collectIds(need.features, need.package);
    const work = await readWork(branch.name, new Set(active.keys()));
    const facts = release === null ? null : await readRelease(release, branch.target.oid, work, active);
    const last = await ask<Pick<TreeAnswer, 'branch' | 'release'>>(CONSISTENCY_QUERY);
    if (last.branch?.name !== branch.name || last.branch.target.oid !== branch.target.oid ||
      last.release?.id !== release?.id || last.release?.tagName !== release?.tagName) return unavailable('github_unavailable');
    if (release !== null && facts !== null) {
      const tag = await compare(release.tagName, branch.target.oid, 1, 1);
      if (!forward(tag) || tag.base !== facts.releaseCommit) return unavailable('github_unavailable');
    }
    return { state: 'ready', snapshot: { protocol: 1, kind: FEATURE_TREE_KIND, repository_id: id, collected_at: now.toISOString(), needs: withStates(tree, work, facts) } };
  } catch {
    return unavailable('github_unavailable');
  }
}

/** Also shows the tree of the last answer, with its time, until GitHub gives a new one. */
export function startFeatureTreeCollector(options: DirectionCollectorOptions & { readonly pace?: GithubPace }): RepositoryCollectorHandle<FeatureTreeCache> {
  const saved = createSavedSnapshots(options.env ?? process.env, 'feature-tree', decodeFeatureTree);
  /** What GitHub showed just before the last whole read of each repository. */
  const marks = new Map<string, string>();
  const collector = startRepositoryCollector(options.interval_ms === undefined ? { ...options, interval_ms: FEATURE_TREE_INTERVAL_MS } : options, async (input) => {
    const held = input.github === null ? undefined : marks.get(input.github);
    const last = held === undefined ? null : saved.read(input.github!);
    // With a low budget the last answer stays, with its time.
    if (last !== null && options.pace !== undefined && !(await options.pace.due([input.id], Date.parse(last.collected_at), input.signal))) {
      return { state: 'ready', snapshot: { ...last, repository_id: input.id } };
    }
    const mark = await readMark(input);
    if (last !== null && mark !== null && mark === held) {
      const snapshot = { ...last, repository_id: input.id, collected_at: input.now.toISOString() };
      saved.write(input.github!, snapshot);
      return { state: 'ready', snapshot };
    }
    const answer = await readFeatureTree(input);
    if (input.github !== null) marks.delete(input.github);
    if (answer.state === 'ready') {
      saved.write(input.github!, answer.snapshot);
      if (mark !== null) marks.set(input.github!, mark);
    }
    return answer;
  });
  return Object.freeze({
    ...collector,
    read: (id: string): FeatureTreeCache => {
      const answer = collector.read(id);
      if (answer.state === 'ready' || (answer.reason !== 'direction_pending' && answer.reason !== 'github_unavailable')) return answer;
      const github = options.read_github(id);
      const last = typeof github === 'string' ? saved.read(github) : null;
      return last === null ? answer : { state: 'ready', snapshot: { ...last, repository_id: id } };
    },
  });
}
