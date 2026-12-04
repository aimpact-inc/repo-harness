import type { BoardPullRequestReadV1, BoardRollupContextV1 } from './source';
import { count, fail, int, nullableStr, obj, sha, str, time } from './source-primitives';

export function decodeRestPullRequest(value: unknown, repository: string, number: number) {
  const pr = obj(value, `pull request #${number}`);
  const base = obj(pr.base, `PR #${number} base`);
  const head = obj(pr.head, `PR #${number} head`);
  const baseRepo = obj(base.repo, `PR #${number} base repository`);
  if (pr.number !== number || typeof baseRepo.full_name !== 'string'
    || baseRepo.full_name.toLowerCase() !== repository.toLowerCase()) {
    fail(`PR #${number} does not match the repository selection`);
  }
  if (typeof pr.merged !== 'boolean' || typeof pr.draft !== 'boolean'
    || (pr.state !== 'open' && pr.state !== 'closed') || (pr.merged && pr.state !== 'closed')) {
    fail(`PR #${number} has an invalid state`);
  }
  if (pr.mergeable !== null && typeof pr.mergeable !== 'boolean') fail(`PR #${number} mergeability is invalid`);
  const headRepo = head.repo === null ? null : obj(head.repo, `PR #${number} head repository`);
  const baseId = int(baseRepo.id, 'PR base repository id');
  const state: BoardPullRequestReadV1['state'] = pr.merged ? 'merged' : pr.state;
  return {
    number,
    url: str(pr.html_url, 'PR URL'),
    state,
    is_draft: pr.draft,
    body: pr.body === null ? '' : str(pr.body, 'PR body'),
    base_ref: str(base.ref, 'PR base ref'),
    base_sha: sha(base.sha, 'PR base SHA'),
    head_ref: str(head.ref, 'PR head ref'),
    head_sha: sha(head.sha, 'PR head SHA'),
    merged_at: pr.merged ? time(pr.merged_at, 'PR merged time') : null,
    updated_at: pr.updated_at == null ? null : time(pr.updated_at, 'PR updated time'),
    changed_files: count(pr.changed_files, 'PR changed files'),
    comment_count: count(pr.comments, 'PR comments count'),
    review_comment_count: pr.review_comments == null ? null : count(pr.review_comments, 'PR review comments count'),
    mergeable: pr.mergeable === null ? 'UNKNOWN' as const : pr.mergeable ? 'MERGEABLE' as const : 'CONFLICTING' as const,
    cross_repository: headRepo === null || int(headRepo.id, 'PR head repository id') !== baseId,
    repository_id: baseId,
  };
}

export function decodeRestHeadCommit(value: unknown, headSha: string): string {
  const commit = obj(value, 'PR head commit');
  if (commit.sha !== headSha) fail('PR head commit does not match the selected SHA');
  return time(obj(commit.committer, 'PR head committer').date, 'PR head committed date');
}

export function decodeRestCheckRun(value: unknown, headSha: string) {
  const run = obj(value, 'check run');
  if (run.head_sha !== headSha) fail('check run does not match the selected head');
  const suite = obj(run.check_suite, 'check suite');
  const app = run.app === null ? null : obj(run.app, 'check app');
  return {
    type: 'CheckRun' as const,
    name: str(run.name, 'check name'),
    status: str(run.status, 'check status').toUpperCase(),
    conclusion: nullableStr(run.conclusion, 'check conclusion')?.toUpperCase() ?? null,
    completed_at: run.completed_at === null ? null : time(run.completed_at, 'check completed time'),
    started_at: run.started_at === null ? null : time(run.started_at, 'check started time'),
    details_url: nullableStr(run.details_url, 'check details URL'),
    suite_id: int(suite.id, 'check suite id'),
    actions: app?.slug === 'github-actions',
  };
}

export function decodeRestStatus(value: unknown): BoardRollupContextV1 {
  const status = obj(value, 'commit status');
  return {
    type: 'StatusContext', name: str(status.context, 'status context'), status: str(status.state, 'status state').toUpperCase(),
    conclusion: null, completed_at: time(status.created_at, 'status time'), details_url: nullableStr(status.target_url, 'status URL'),
    started_at: null, workflow: null,
  };
}

/**
 * One Actions workflow run of the head. REST `name` is the run name (`run-name`, for example `CI (draft-fast)`), not the workflow
 * name, so the run carries `workflow_id` and the caller names it from the workflow list (`decodeRestWorkflow`).
 */
export function decodeRestWorkflowRun(value: unknown, headSha: string) {
  const run = obj(value, 'Actions workflow run');
  if (run.head_sha !== headSha) fail('Actions workflow run does not match the selected head');
  return {
    suite_id: int(run.check_suite_id, 'Actions check suite id'),
    workflow_id: int(run.workflow_id, 'Actions workflow id'),
    event: str(run.event, 'Actions workflow event'),
  };
}

/** One row of `actions/workflows`: the workflow id and the workflow `name:`. */
export function decodeRestWorkflow(value: unknown) {
  const workflow = obj(value, 'Actions workflow');
  return { id: int(workflow.id, 'Actions workflow id'), name: str(workflow.name, 'Actions workflow name') };
}
