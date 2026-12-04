type Fixture = Record<string, any>;

/** Replay the historical parent fixture through the GitHub REST wire format. */
export function boardRestFixture(
  args: readonly string[],
  pages: readonly Fixture[],
  olderComments: readonly Fixture[][] = [],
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
    return ok(node.timelineItems.nodes.slice((page - 1) * size, page * size).map((event: Fixture) => ({
      event: 'cross-referenced',
      source: event?.source ? {
        type: 'issue',
        issue: {
          number: event.source.number,
          repository_url: `https://api.github.com/repos/${event.source.repository?.nameWithOwner ?? repository}`,
          pull_request: event.source.number === undefined ? undefined : {},
        },
      } : null,
    })));
  }
}
