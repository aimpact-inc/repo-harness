import { readFileSync } from 'fs';
import { basename } from 'path';
import { parseIssueRef, type IssueRefV1 } from '../../../core/board/github-repository';
import { type BoardV1, bodyLinks } from '../../../core/board/board-contract';
import { BoardCollectError, readGhJson } from '../../../effects/board/collect-gh';
import { readPrCiRuns } from '../../../effects/board/board-snapshot/collect-github';
import { readRepositoryId } from '../../../effects/board/github-reads';
import { readParent } from '../../../effects/board/collect-parent';
import { readPullRequests } from '../../../effects/board/board-snapshot/collect-pull-requests';
import type { DependencyMigrationResultV1 } from '../../../effects/board/board-snapshot/dependency-migration';
import { LIFECYCLE_EVENT_PROTOCOL, lifecycleIndexPath, sanitized, type CliFrictionEvent, type LifecycleEvent } from '../../../effects/board/board-snapshot/lifecycle-index';
import { linkedPullRequests } from '../../../core/board/board-snapshot/board';
import { projectBoardRetro, type RetroEventV1, type RetroPullRequestInputV1 } from '../../../core/board/acceptance-gate/retro';
import type { BoardPullRequestReadV1 } from '../../../core/board/source';
import type { BoardCloseoutV1 } from '../../../effects/board/closeout';

export interface BoardOptions {
  readonly parent?: string;
  readonly json?: boolean;
}

export function parentRef(options: BoardOptions): IssueRefV1 {
  if (options.parent === undefined) throw new BoardCollectError('--parent <issue number> is required');
  const ref = parseIssueRef(options.parent);
  if (ref === null) throw new BoardCollectError(`--parent ${JSON.stringify(options.parent)} is not <number> or <owner>/<repo>#<number>`);
  return ref;
}

export function parentNumber(options: BoardOptions): number {
  const ref = parentRef(options);
  if (ref.repository !== null) throw new BoardCollectError('only board review and board cosign accept --parent <owner>/<repo>#<number>; pass the issue number of this repository');
  return ref.number;
}

export function migrationText(result: DependencyMigrationResultV1): string {
  return [...result.labels.map(label => `label ${label.name}: ${label.result}`),
    ...result.edges.map(edge => `#${edge.issue} blocked by #${edge.blocker}: ${edge.result} (line ${edge.line_number}: ${edge.line.trim()})`),
    ...result.skipped.map(line => `#${line.issue} line ${line.line_number}: skipped (${line.line.trim()})`)].join('\n') + '\n';
}

export const friction = (command: CliFrictionEvent['command'], fields: Partial<Pick<CliFrictionEvent, 'issue' | 'pr'>> & { readonly error_code: string }): CliFrictionEvent =>
  ({ kind: 'cli.friction', command, issue: fields.issue ?? null, pr: fields.pr ?? null, error_code: fields.error_code, blocker_codes: [] });

export const seatEvent = (phase: 'launch' | 'close', seat: string, fields: { readonly terminal?: string; readonly issue?: number; readonly pr?: number | null }): LifecycleEvent => ({
  kind: 'seat.lifecycle', phase, seat, terminal: fields.terminal ?? null, issues: fields.issue === undefined ? [] : [fields.issue], pr: fields.pr ?? null,
  model: null, duration_ms: null, transcript_path: null,
});

/** A closed seat terminal, and the hook counts of a worktree whose checkout is gone; a kept checkout keeps its log for a later closeout. */
export function closeoutEvents(result: BoardCloseoutV1): LifecycleEvent[] {
  const closed = [...result.panes.map(pane => ({ pane, pr: result.pr })), ...result.stale_terminals.map(pane => ({ pane, pr: null }))]
    .flatMap(({ pane, pr }) => pane.outcome === 'closed' && pane.seat !== null ? [seatEvent('close', pane.seat, { terminal: pane.address, pr })] : []);
  const hooks = result.hook_summary !== null && result.worktree.path !== null && result.worktree.checkout_present === false ? [{
    kind: 'worktree.hook_summary' as const, worktree_id: basename(result.worktree.path), pr: result.pr, branch: result.hook_summary.branch, counts_by_code: result.hook_summary.counts_by_code,
  }] : [];
  return [...closed, ...hooks];
}

type IndexedEvent = LifecycleEvent & { readonly at: string };

/** One record of the lifecycle index of `repositoryId` that the writer's own I1 shape gate accepts. */
function indexedEvent(record: unknown, repositoryId: number): record is IndexedEvent {
  if (typeof record !== 'object' || record === null) return false;
  const { protocol, repository_id: repository, at } = record as Record<string, unknown>;
  if (protocol !== LIFECYCLE_EVENT_PROTOCOL || repository !== repositoryId || typeof at !== 'string' || Number.isNaN(Date.parse(at))) return false;
  // A record with a missing list throws inside the gate; it is refused like any other shape.
  try { return sanitized(record as LifecycleEvent); } catch { return false; }
}

/** The events of the lifecycle index. The file is user-writable input: a missing file or any line that the gate refuses ends the retro. */
function readLifecycleIndex(repositoryId: number, env: NodeJS.ProcessEnv): IndexedEvent[] {
  const path = lifecycleIndexPath(repositoryId, env);
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { throw new BoardCollectError(`the lifecycle index ${path} cannot be read; run rh board commands that record events first`); }
  return text.split('\n').flatMap((line, at) => {
    if (line === '') return [];
    let record: unknown = null;
    try { record = JSON.parse(line); } catch { /* refused below */ }
    if (!indexedEvent(record, repositoryId)) throw new BoardCollectError(`the lifecycle index ${path} line ${at + 1} is not a lifecycle event of repository ${repositoryId}`);
    return [record];
  });
}

/** The most merged pull requests or closed issues of one `--since` window. */
const RETRO_LIST_LIMIT = 500;

/** The numbers of a `gh pr list` or `gh issue list` answer; a full page refuses the window, because a count would be short. */
function listedNumbers(repo_root: string, kind: 'pr' | 'issue', search: string): number[] {
  const list = readGhJson({ repo_root }, [kind, 'list', '--state', kind === 'pr' ? 'merged' : 'closed', '--search', search, '--json', 'number', '--limit', String(RETRO_LIST_LIMIT + 1)]);
  if (!Array.isArray(list) || !list.every(entry => Number.isSafeInteger(entry?.number))) throw new BoardCollectError(`gh ${kind} list did not return numbers`);
  if (list.length > RETRO_LIST_LIMIT) throw new BoardCollectError(`the window holds more than ${RETRO_LIST_LIMIT} ${kind === 'pr' ? 'merged pull requests' : 'closed issues'}; pass a shorter --since`);
  return list.map(entry => entry.number as number);
}

const DURATION_MS = { h: 3_600_000, d: 86_400_000 } as const;

/** `--since <n>h|<n>d`: the start of the window. */
function sinceStart(value: string, now: Date): string {
  const match = /^([1-9][0-9]{0,4})([hd])$/u.exec(value);
  if (match === null) throw new BoardCollectError('--since takes a duration such as 48h or 14d');
  // GitHub search dates take whole seconds.
  return new Date(now.getTime() - Number(match[1]) * DURATION_MS[match[2] as 'h' | 'd']).toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

/** `rh board retro`: one read of GitHub and the lifecycle index, no write. Exactly one of `--parent` and `--since` selects the scope. */
export function collectRetro(options: BoardOptions & { readonly since?: string }, env: NodeJS.ProcessEnv): ReturnType<typeof projectBoardRetro> {
  if ((options.parent === undefined) === (options.since === undefined)) throw new BoardCollectError('board retro takes exactly one of --parent <issue number> and --since <duration>');
  const repo_root = process.cwd();
  const now = new Date();
  const repositoryId = readRepositoryId({ repo_root });
  const events = readLifecycleIndex(repositoryId, env);
  const pullRequests = (
    repository: string,
    reads: readonly BoardPullRequestReadV1[],
    scope: (issue: number) => boolean,
    closedScope: (issue: number) => boolean,
  ): RetroPullRequestInputV1[] =>
    reads.filter(read => read.state === 'merged').map((read) => {
      const { closes, refs } = bodyLinks(repository, read.body);
      return {
        read,
        issues: [...new Set([...closes, ...refs])].filter(scope),
        closed_issues: [...new Set(closes)].filter(closedScope),
        runs: readPrCiRuns({ repo_root }, repository, read),
      };
    });
  if (options.since === undefined) {
    const { parent } = readParent({ repo_root, parent: parentNumber(options) });
    const [owner, name] = parent.repository.name_with_owner.split('/') as [string, string];
    const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))].sort((left, right) => left - right);
    const linked = linkedPullRequests(parent, readPullRequests({ repo_root }, owner, name, candidates));
    const issues = new Set(parent.sub_issues.map(issue => issue.number));
    const closedSubIssues = new Set(parent.sub_issues.filter(issue => issue.state === 'closed').map(issue => issue.number));
    const prs = new Set(linked.map(read => read.number));
    const related = (event: IndexedEvent): boolean => event.kind === 'seat.lifecycle' ? (event.pr !== null && prs.has(event.pr)) || event.issues.some(issue => issues.has(issue))
      : event.kind === 'cli.friction' ? (event.pr !== null && prs.has(event.pr)) || (event.issue !== null && issues.has(event.issue)) : prs.has(event.pr);
    return projectBoardRetro({
      observed_at: now.toISOString(), repository_id: repositoryId, scope: { parent: parent.parent.number },
      closed_issues: closedSubIssues.size,
      pull_requests: pullRequests(parent.repository.name_with_owner, linked, issue => issues.has(issue), issue => closedSubIssues.has(issue)),
      events: events.filter(related) satisfies RetroEventV1[],
    });
  }
  const since = sinceStart(options.since, now);
  const repository = (readGhJson({ repo_root }, ['repo', 'view', '--json', 'nameWithOwner']) as { nameWithOwner?: unknown } | null)?.nameWithOwner;
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new BoardCollectError('the local GitHub repository is unknown');
  const [owner, name] = repository.split('/') as [string, string];
  const merged = listedNumbers(repo_root, 'pr', `merged:>=${since}`);
  const closedListed = listedNumbers(repo_root, 'issue', `closed:>=${since}`);
  const closedSet = new Set(closedListed);
  return projectBoardRetro({
    observed_at: now.toISOString(), repository_id: repositoryId, scope: { since },
    closed_issues: closedListed.length,
    pull_requests: pullRequests(repository, readPullRequests({ repo_root }, owner, name, merged), () => true, issue => closedSet.has(issue)),
    events: events.filter(event => Date.parse(event.at) >= Date.parse(since)),
  });
}

export function renderBoardText(boardRead: BoardV1): string {
  const planSummary = boardRead.plan.status === 'observed'
    ? `observed (r${boardRead.plan.revision ?? '?'}): ${boardRead.plan.comment_url}`
    : boardRead.plan.status;
  const advisorPlanSummary = boardRead.advisor_plan === undefined
    ? 'absent'
    : boardRead.advisor_plan.status === 'observed'
      ? `observed (${boardRead.advisor_plan.baseline}): ${boardRead.advisor_plan.comment_url}`
      : `unavailable: ${boardRead.advisor_plan.comment_url}`;
  const decisions = boardRead.decisions ?? [];
  const decisionLines = decisions.length === 0
    ? ['Decisions: none']
    : [
      `Decisions (${decisions.length}):`,
      ...decisions.map(decision => `- ${decision.url} (${decision.applies_to.map(n => `#${n}`).join(', ')}): ${decision.decision}`),
    ];
  const lines = [
    `Parent #${boardRead.parent.number} [${boardRead.parent.state}]: ${boardRead.parent.title}`,
    `Plan: ${planSummary}`,
    `Advisor plan: ${advisorPlanSummary}`,
    ...decisionLines,
    `Items (${boardRead.items.length}):`,
    ...boardRead.items.map(item =>
      `- #${item.number} [${item.state}${item.tier === null ? '' : `/${item.tier}`}] claim=${item.claim.status} prs=${item.pull_requests.map(pr => `#${pr}`).join(',') || 'none'}: ${item.title}`),
    `Pull requests (${boardRead.pull_requests.length}):`,
    ...boardRead.pull_requests.map(pr =>
      `- PR #${pr.number} [${pr.state}] check=${pr.required_check.status} acceptance=${pr.acceptance.status}: ${pr.url}`),
    `Seats: ${boardRead.execution.status === 'observed' ? `${boardRead.execution.terminals.length} live` : `unavailable (${boardRead.execution.reason})`}`,
  ];
  return `${lines.join('\n')}\n`;
}
