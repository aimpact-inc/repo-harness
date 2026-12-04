type Fixture = Record<string, any>;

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
  const issue = (node: Fixture) => ({
    number: node.number, state: node.state.toLowerCase(), title: node.title, html_url: node.url,
    labels: node.labels.nodes, milestone: node.milestone, repository_url: repoUrl, body: node.body ?? null,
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
  if (match?.[1] !== repository) return;
  const [, , number, resource, query] = match;
  const node = parent.number === Number(number) ? parent : children.find(child => child.number === Number(number));
  if (node === undefined) return;
  if (resource === undefined && node === parent) return ok(issue(node));
  if (resource === 'comments') {
    const options = new URLSearchParams(query);
    const size = Number(options.get('per_page'));
    const page = Number(options.get('page'));
    const comments = [...(node === parent ? [...olderComments].reverse().flat() : []), ...node.comments.nodes];
    return ok(comments.slice((page - 1) * size, page * size).map(entry => ({
      html_url: entry.url, created_at: entry.createdAt, author_association: entry.authorAssociation, body: entry.body,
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
    return ok(pr.comments.nodes.slice((page - 1) * size, page * size).map((entry: Fixture) => ({
      html_url: entry.url, created_at: entry.createdAt, author_association: entry.authorAssociation, body: entry.body,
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
