import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installProfileStatePath } from '../../src/effects/host-config/install-state';

type Fixture = Record<string, any>;

/** Build an isolated HOME environment with a recorded `local` or `cloud` install profile. */
export function profileEnv(root: string, profile: 'local' | 'cloud'): NodeJS.ProcessEnv {
  const home = join(root, `profile-home-${profile}`);
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  if (profile === 'cloud') {
    const statePath = installProfileStatePath(env);
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      protocol: 5,
      core: { version: '1.0.0' },
      plugins: [],
      selection: [],
      profile: 'cloud',
      transaction_id: 'test-cloud',
      applied_at: '2026-12-07T00:00:00.000Z',
      previous: null,
    }));
  }
  return env;
}

/** Replay the historical parent fixture through the GitHub REST wire format. */
export function boardRestFixture(
  args: readonly string[],
  pages: readonly Fixture[],
  olderComments: readonly Fixture[][] = [],
  pulls?: Fixture,
): { status: number; stdout: string } | undefined {
  if (args[0] !== 'api' || args[1] !== '--hostname' || args[2] !== 'github.com') return;
  const endpoint = args[3];
  const repo = pages[0]!.data.repository;
  const repository = repo.nameWithOwner as string;
  const repoPath = `repos/${repository}`;
  const repoUrl = `https://api.github.com/${repoPath}`;
  const parent = repo.issue;
  const children = pages.flatMap(page => page.data.repository.issue.subIssues.nodes);
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
  // A sub-issue can live in another repository than its parent.
  const nodeRepository = (node: Fixture): string => node.repository?.nameWithOwner ?? repository;
  const issue = (node: Fixture) => ({
    number: node.number, state: node.state.toLowerCase(), title: node.title, html_url: node.url,
    labels: node.labels.nodes, milestone: node.milestone, repository_url: `https://api.github.com/repos/${nodeRepository(node)}`, body: node.body ?? null,
    comments: node.comments.nodes.length + (node === parent ? olderComments.flat().length : 0),
    issue_dependencies_summary: { total_blocked_by: node.blockedBy?.nodes.length ?? 0 },
    sub_issues_summary: { total: node === parent ? children.length : 0, completed: 0 },
    ...(node === parent ? {} : { parent_issue_url: `${repoUrl}/issues/${parent.number}` }),
  });
  if (endpoint === 'repos/{owner}/{repo}' || endpoint === repoPath) {
    return ok({ id: repo.databaseId, full_name: repository, default_branch: repo.defaultBranchRef.name });
  }
  if (endpoint?.startsWith('search/issues?q=')) {
    const repairs = pages[0]!.data.repairs;
    return ok({ total_count: repairs.issueCount, incomplete_results: false, items: repairs.nodes });
  }
  if (endpoint === `${repoPath}/issues/${parent.number}/sub_issues?per_page=50`) {
    return ok(pages.map(page => page.data.repository.issue.subIssues.nodes.map(issue)));
  }
  const match = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/([^?]+))?(?:\?(.*))?$/u.exec(endpoint ?? '');
  if (match === null) return;
  const [, matchRepository, number, resource, query] = match;
  const node = matchRepository === repository && parent.number === Number(number)
    ? parent
    : children.find(child => nodeRepository(child) === matchRepository && child.number === Number(number));
  if (node === undefined) return;
  if (resource === undefined && node === parent) return ok(issue(node));
  if (resource === 'comments') {
    const options = new URLSearchParams(query);
    const size = Number(options.get('per_page'));
    const page = Number(options.get('page'));
    const comments = [...(node === parent ? [...olderComments].reverse().flat() : []), ...node.comments.nodes];
    const slice = comments.slice((page - 1) * size, page * size);
    if (args.includes('--jq')) {
      return ok(slice.map(entry => ({
        html_url: entry.url,
        performed_via_github_app: entry.performed_via_github_app === undefined ? null : entry.performed_via_github_app,
      })));
    }
    return ok(slice.map(entry => ({
      html_url: entry.url, created_at: entry.createdAt, author_association: entry.authorAssociation, body: entry.body,
      ...(entry.performed_via_github_app === undefined ? {} : { performed_via_github_app: entry.performed_via_github_app }),
    })));
  }
  if (resource === 'dependencies/blocked_by') {
    return ok([node.blockedBy.nodes.map((edge: Fixture) => ({
      number: edge.number, state: edge.state.toLowerCase(),
      repository_url: `https://api.github.com/repos/${edge.repository?.nameWithOwner ?? repository}`,
    }))]);
  }
  if (resource === 'timeline') {
    const options = new URLSearchParams(query);
    const size = Number(options.get('per_page'));
    const page = Number(options.get('page'));
    return ok(node.timelineItems.nodes.slice((page - 1) * size, page * size).map((event: Fixture) => {
      const refPr = event?.source?.number === undefined ? undefined : pulls?.[`pr${event.source.number}`];
      const refState = event?.source?.state !== undefined
        ? String(event.source.state).toLowerCase()
        : refPr !== undefined ? (refPr.state === 'OPEN' ? 'open' : 'closed') : undefined;
      const refUpdatedAt = event?.source && 'updated_at' in event.source
        ? event.source.updated_at
        : event?.source?.updatedAt
          ?? (refPr !== undefined
            ? ('updated_at' in refPr ? refPr.updated_at : refPr.updatedAt ?? refPr.mergedAt ?? refPr.commits?.nodes?.[0]?.commit?.committedDate ?? null)
            : undefined);
      return {
        event: 'cross-referenced',
        source: event?.source ? {
          type: 'issue',
          issue: {
            number: event.source.number,
            repository_url: `https://api.github.com/repos/${event.source.repository?.nameWithOwner ?? repository}`,
            ...(refState === undefined ? {} : { state: refState }),
            ...(refUpdatedAt === undefined ? {} : { updated_at: refUpdatedAt }),
            pull_request: event.source.number === undefined ? undefined : {},
          },
        } : null,
      };
    }));
  }
}

/** The historical PR recordings replay through the native PR, files and commit check endpoints. */
export function boardRestPullFixture(
  args: readonly string[],
  pulls: Fixture,
  renamed?: (path: string) => string | undefined,
): { status: number; stdout: string } | undefined {
  if (args[0] !== 'api' || args[1] !== '--hostname' || args[2] !== 'github.com') return;
  const repository = 'Ancienttwo/repo-harness';
  const endpoint = args[3] ?? '';
  const rows = Object.values(pulls) as Fixture[];
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
  const issuePath = /\/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)$/u.exec(endpoint);
  const pullPath = /\/pulls\/(\d+)(?:\/files\?per_page=(\d+)&page=(\d+))?$/u.exec(endpoint);
  const repo = { id: 1186405141, full_name: repository };
  // A stable workflow id per workflow name, as `actions/workflows` and `actions/runs` both report it. Inline: tests stringify this function.
  const workflowId = (name: string) => 1000 + [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 1_000_000, 7);
  if (endpoint.endsWith('/actions/workflows?per_page=100')) {
    const names = [...new Set(rows.flatMap(row => (row.commits.nodes[0].commit.statusCheckRollup?.contexts.nodes ?? [])
      .flatMap((check: Fixture) => check.checkSuite?.workflowRun ? [check.checkSuite.workflowRun.workflow.name as string] : [])))];
    return ok([{ total_count: names.length, workflows: names.map(name => ({ id: workflowId(name), name })) }]);
  }
  if (pullPath !== null) {
    const pr = pulls[`pr${pullPath[1]}`];
    if (pr === undefined) return;
    if (pullPath[2] === undefined) {
      const updated_at = 'updated_at' in pr
        ? pr.updated_at
        : pr.updatedAt ?? pr.mergedAt ?? pr.commits?.nodes?.[0]?.commit?.committedDate ?? null;
      const review_comments = 'review_comments' in pr ? pr.review_comments : pr.reviewThreads.totalCount;
      return ok({
        number: pr.number, html_url: pr.url, state: pr.state === 'OPEN' ? 'open' : 'closed', merged: pr.state === 'MERGED',
        merged_at: pr.mergedAt, updated_at, draft: pr.isDraft, body: pr.body, changed_files: pr.files.totalCount, created_at: pr.created_at,
        comments: pr.comments.nodes.length + (pr.comments.pageInfo.hasPreviousPage ? 1 : 0), review_comments,
        mergeable: pr.mergeable === 'UNKNOWN' ? null : pr.mergeable === 'MERGEABLE',
        base: { sha: pr.baseRefOid, ref: pr.baseRefName, repo }, head: { sha: pr.headRefOid, ref: pr.headRefName,
          repo: pr.isCrossRepository ? { id: 1000, full_name: 'contributor/repo-harness' } : repo },
      });
    }
    const size = Number(pullPath[2]), page = Number(pullPath[3]);
    const files: Fixture[] = pr.files.nodes;
    return ok(files.slice((page - 1) * size, page * size).map(file => {
      const previous = renamed?.(file.path);
      const status = previous !== undefined ? 'renamed'
        : file.changeType === 'RENAMED' || file.changeType === 'COPIED' ? file.changeType.toLowerCase()
          : file.changeType === 'ADDED' || file.changeType === 'DELETED' ? file.changeType.toLowerCase() : 'modified';
      return { filename: file.path, status, previous_filename: previous ?? file.previous_filename, additions: file.additions, deletions: file.deletions };
    }));
  }
  if (issuePath !== null) {
    const pr = pulls[`pr${issuePath[1]}`];
    if (pr === undefined) return;
    const size = Number(issuePath[2]), page = Number(issuePath[3]);
    const slice = pr.comments.nodes.slice((page - 1) * size, page * size);
    if (args.includes('--jq')) {
      return ok(slice.map((entry: Fixture) => ({
        html_url: entry.url,
        performed_via_github_app: entry.performed_via_github_app === undefined ? null : entry.performed_via_github_app,
      })));
    }
    return ok(slice.map((entry: Fixture) => ({
      html_url: entry.url, created_at: entry.createdAt, author_association: entry.authorAssociation, body: entry.body,
      ...(entry.performed_via_github_app === undefined ? {} : { performed_via_github_app: entry.performed_via_github_app }),
    })));
  }
  const head = /\/commits\/([a-f0-9]{40})(?:\/|$)/u.exec(endpoint)?.[1]
    ?? /[?&]head_sha=([a-f0-9]{40})&/u.exec(endpoint)?.[1];
  const pr = rows.find(row => row.headRefOid === head);
  if (head === undefined || pr === undefined) return;
  const commit = pr.commits.nodes[0].commit;
  if (endpoint.endsWith(`/git/commits/${head}`)) return ok({ sha: commit.oid, committer: { date: commit.committedDate } });
  const checks: Fixture[] = commit.statusCheckRollup?.contexts.nodes ?? [];
  if (endpoint.includes('/statuses?')) return ok([checks.filter(check => check.context !== undefined).map(check => ({
    context: check.context, state: check.state.toLowerCase(), created_at: check.createdAt, target_url: check.targetUrl,
  }))]);
  if (endpoint.includes('/check-runs?')) {
    const runs = checks.flatMap((check, index) => check.name === undefined ? [] : [{
      name: check.name, head_sha: head, status: check.status.toLowerCase(), conclusion: check.conclusion?.toLowerCase() ?? null,
      completed_at: check.completedAt ?? null, started_at: check.startedAt ?? null, details_url: check.detailsUrl ?? null,
      check_suite: { id: index + 1 }, app: check.checkSuite?.workflowRun ? { slug: 'github-actions' } : null,
    }]);
    return ok([{ total_count: runs.length, check_runs: runs }]);
  }
  if (endpoint.includes('/actions/runs?')) {
    // REST `name` is the run name (`run-name`), not the workflow name; the workflow name comes from `actions/workflows`.
    const runs = checks.flatMap((check, index) => check.checkSuite?.workflowRun ? [{
      check_suite_id: index + 1, head_sha: head, workflow_id: workflowId(check.checkSuite.workflowRun.workflow.name),
      name: check.checkSuite.workflowRun.runName ?? `${check.checkSuite.workflowRun.workflow.name} (run ${index + 1})`, event: check.checkSuite.workflowRun.event,
    }] : []);
    return ok([{ total_count: runs.length, workflow_runs: runs }]);
  }
}

/** Replay the historical parent fixture through the local-profile GitHub GraphQL wire format (self-contained for `.toString()`). */
export function boardGraphqlFixture(
  args: readonly string[],
  pages: readonly Fixture[],
  olderComments: readonly Fixture[][] = [],
  pulls?: Fixture,
): { status: number; stdout: string } | undefined {
  if (args[0] !== 'api' || args[1] !== 'graphql') return;
  const field = (name: string): string | undefined => {
    for (let i = 0; i < args.length - 1; i += 1) {
      if ((args[i] === '-f' || args[i] === '-F') && args[i + 1]!.startsWith(`${name}=`)) {
        return args[i + 1]!.slice(name.length + 1);
      }
    }
    return undefined;
  };
  const query = field('query') ?? '';
  const ok = (data: unknown) => ({ status: 0, stdout: JSON.stringify({ data }) });
  const before = field('before');
  if (query.includes('issue(number: $number)') && query.includes('comments(last:') && before !== undefined) {
    const match = /^parent-c-(\d+)$/u.exec(before);
    if (match === null) return;
    const idx = Number(match[1]);
    const batch = olderComments[idx];
    if (batch === undefined) return;
    return ok({
      repository: {
        issue: {
          comments: {
            pageInfo: { hasPreviousPage: idx + 1 < olderComments.length, startCursor: idx + 1 < olderComments.length ? `parent-c-${idx + 1}` : null },
            nodes: batch,
          },
        },
      },
    });
  }
  const evidence = [...query.matchAll(/\bi(\d+): issue\(number: (\d+)\)/gu)];
  if (!query.includes('subIssues(') && evidence.length === 0) return;
  const normalize = (rawPage: Fixture, pageIdx: number): Fixture => {
  const page = JSON.parse(JSON.stringify(rawPage)) as Fixture;
  const repo = page.data.repository;
  const parent = repo.issue;
  if (olderComments.length > 0 && pageIdx === 0) {
    parent.comments.pageInfo = { hasPreviousPage: true, startCursor: 'parent-c-0' };
  } else if (parent.comments?.pageInfo && !('startCursor' in parent.comments.pageInfo)) {
    parent.comments.pageInfo.startCursor = null;
  }
  for (const child of parent.subIssues.nodes as Fixture[]) {
    if (child.body === undefined) child.body = '';
    if (child.repository === undefined) child.repository = { nameWithOwner: repo.nameWithOwner };
    if (child.comments?.pageInfo && !('startCursor' in child.comments.pageInfo)) child.comments.pageInfo.startCursor = null;
    if (child.blockedBy?.pageInfo && !('endCursor' in child.blockedBy.pageInfo)) child.blockedBy.pageInfo.endCursor = null;
    if (child.timelineItems?.pageInfo && !('startCursor' in child.timelineItems.pageInfo)) child.timelineItems.pageInfo.startCursor = null;
    for (const event of (child.timelineItems?.nodes ?? []) as Fixture[]) {
      if (!event?.source || event.source.number === undefined) continue;
      const refPr = pulls?.[`pr${event.source.number}`];
      if (event.source.state === undefined && refPr !== undefined) {
        event.source.state = refPr.state;
      }
      if (event.source.updatedAt === undefined) {
        if ('updated_at' in event.source) {
          event.source.updatedAt = event.source.updated_at;
        } else if (refPr !== undefined) {
          event.source.updatedAt = 'updated_at' in refPr
            ? refPr.updated_at
            : refPr.updatedAt ?? refPr.mergedAt ?? refPr.commits?.nodes?.[0]?.commit?.committedDate ?? null;
        }
      }
    }
  }
  return page;
  };
  if (evidence.length > 0) {
    // An aliased `i<n>: issue(number: <n>)` read of the board repository answers each sub-issue node of that repository.
    const repository = `${field('owner')}/${field('name')}`;
    const children = pages.flatMap((raw, idx) => normalize(raw, idx).data.repository.issue.subIssues.nodes as Fixture[]);
    const aliases: Fixture = {};
    for (const match of evidence) {
      const node = children.find(child => child.number === Number(match[2]) && child.repository.nameWithOwner === repository);
      if (node === undefined) return;
      aliases[`i${match[1]}`] = node;
    }
    return ok({ repository: aliases });
  }
  const after = field('after');
  const pageIdx = after === undefined
    ? 0
    : pages.findIndex((p, idx) => idx > 0 && pages[idx - 1]?.data?.repository?.issue?.subIssues?.pageInfo?.endCursor === after);
  const rawPage = pageIdx >= 0 ? pages[pageIdx] : undefined;
  if (rawPage === undefined) return;
  const page = normalize(rawPage, pageIdx);
  if (!query.includes('timelineItems(')) {
    // The membership query reads no evidence of a sub-issue.
    const subIssues = page.data.repository.issue.subIssues;
    subIssues.nodes = subIssues.nodes.map((node: Fixture) => ({ number: node.number, title: node.title, url: node.url, state: node.state, repository: node.repository }));
  }
  return ok(page.data);
}

/** Replay the historical PR recordings through the local-profile GitHub GraphQL wire format (self-contained for `.toString()`). */
export function boardGraphqlPullFixture(
  args: readonly string[],
  pulls: Fixture,
  renamed?: (path: string) => string | undefined,
): { status: number; stdout: string } | undefined {
  if (args[0] !== 'api' || args[1] !== 'graphql') return;
  let query = '';
  for (let i = 0; i < args.length - 1; i += 1) {
    if ((args[i] === '-f' || args[i] === '-F') && args[i + 1]!.startsWith('query=')) {
      query = args[i + 1]!.slice('query='.length);
      break;
    }
  }
  const matches = [...query.matchAll(/\bpr(\d+):\s*pullRequest\(number:\s*\1\)/gu)];
  if (matches.length === 0) return;
  const repository: Fixture = {};
  for (const match of matches) {
    const num = match[1]!;
    const raw = pulls[`pr${num}`];
    if (raw === undefined) return;
    const pr = JSON.parse(JSON.stringify(raw)) as Fixture;
    pr.updatedAt = 'updated_at' in raw
      ? (raw.updated_at ?? null)
      : (raw.updatedAt ?? raw.mergedAt ?? raw.commits?.nodes?.[0]?.commit?.committedDate ?? null);
    if ('review_comments' in raw) {
      const rc = raw.review_comments;
      pr.reviewThreads = typeof rc === 'number'
        ? { totalCount: rc > 0 ? 1 : 0, pageInfo: { hasNextPage: false }, nodes: rc > 0 ? [{ comments: { totalCount: rc } }] : [] }
        : { totalCount: 0, pageInfo: { hasNextPage: true }, nodes: [] };
    } else if (pr.reviewThreads) {
      pr.reviewThreads.nodes = (pr.reviewThreads.nodes ?? []).map((thread: Fixture) => ({
        ...thread,
        comments: thread.comments ?? { totalCount: 1 },
      }));
    }
    if (pr.files) {
      if (typeof pr.files.totalCount === 'number') pr.changedFiles = pr.files.totalCount;
      pr.files.pageInfo = pr.files.pageInfo ?? { hasNextPage: pr.files.nodes.length < pr.files.totalCount };
      pr.files.nodes = (pr.files.nodes ?? []).map((file: Fixture) => ({
        ...file,
        changeType: file.changeType ?? (renamed?.(file.path) !== undefined ? 'RENAMED' : 'MODIFIED'),
      }));
    }
    if (pr.comments?.pageInfo && !('startCursor' in pr.comments.pageInfo)) {
      pr.comments.pageInfo.startCursor = null;
    }
    const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    if (rollup?.contexts?.pageInfo && !('endCursor' in rollup.contexts.pageInfo)) {
      rollup.contexts.pageInfo.endCursor = null;
    }
    repository[`pr${num}`] = pr;
  }
  return { status: 0, stdout: JSON.stringify({ data: { repository } }) };
}
