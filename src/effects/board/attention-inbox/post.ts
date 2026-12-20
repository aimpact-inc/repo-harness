import { AutopilotError, type AutopilotParkedItemV1 } from '../../../core/board/autopilot';
import { validateAdvisorPlan } from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import type { StandaloneIntakeCandidateV1 } from '../../../core/board/seats-dispatch/standalone-intake';
import { readParkedItem } from '../../../core/board/merge-hold';
import { isRecord } from '../../../core/evidence/is-record';
import {
  BoardPostFieldsError, checkPlanAdopts, checkPlanSupersedes, checkPostBody, decodePostFields, renderPostBody, type BoardPostFieldsV1,
} from '../../../core/board/attention-inbox/post';
import { withSeatLine } from '../../../core/board/seats-dispatch/seat-line';
import { BoardSourceError, type BoardCommentPageV1 } from '../../../core/board/source';
import { BoardCollectError, readGhJson, runGhText, type GhInput } from '../collect-gh';
import { readIssueComments } from '../github-reads';

export interface AdvisorPlanPostContextV1 {
  readonly open_issues: readonly number[];
  readonly open_issue_numbers?: readonly number[];
  readonly parent_issue_numbers?: readonly number[];
  readonly parent_sub_issue_numbers?: readonly number[];
  readonly proposed_parent_sub_issue_numbers?: readonly number[];
  readonly unavailable_parent_sub_issue_numbers?: readonly number[];
  readonly approved_units?: readonly (readonly number[])[];
  readonly standalone_intake_candidates?: readonly StandaloneIntakeCandidateV1[];
  readonly unavailable_standalone_issue_numbers?: readonly number[];
  readonly dispatchable_issues?: readonly number[];
  readonly dispatchable_count?: number;
  readonly capacity_observed?: boolean;
  readonly unavailable_scopes?: readonly string[];
  readonly busy: number;
  readonly target: number;
}

/** The writes and reads of one post. Each is a process boundary, so the command and its tests take them in. */
export interface BoardPostPorts {
  /** Every comment of the target thread; the `Supersedes:` rule reads it. */
  readonly comments: (target: number) => BoardCommentPageV1;
  /** Whether the target number is a pull request; an acceptance disposition goes on a pull request only. */
  readonly is_pull_request: (target: number) => boolean;
  /** Posts an issue or pull request comment and returns its URL. */
  readonly comment: (target: number, body: string) => string;
  /** Optional observed ready/blocked/capacity context enforced when posting `advisor-plan`. */
  readonly advisor_plan_context?: (target: number) => AdvisorPlanPostContextV1 | null;
}

export interface BoardPostInput {
  readonly target: number;
  /** One of `BOARD_POST_KINDS`. */
  readonly kind: string;
  /** The JSON object of `--fields-file`. */
  readonly fields: Readonly<Record<string, unknown>>;
  /** Render and check only: no comment is posted. */
  readonly dry_run: boolean;
}

export interface BoardPostResultV1 {
  readonly kind: string;
  /** The exact text that the parser checked; posted unless this was a dry run. */
  readonly body: string;
  /** The comment URL; null on a dry run. */
  readonly url: string | null;
  /** Non-empty degraded context scopes observed during `advisor-plan` validation, if any. */
  readonly unavailable_scopes?: readonly string[];
}

/** A kind that only one thread shape takes: `disposition` names a FAIL acceptance record of a pull request. */
const PR_ONLY: ReadonlySet<string> = new Set(['disposition']);

/** GitHub's repository issue list includes pull requests. Read comment threads only for open entries with comments. */
export function readParkedItems(input: GhInput): readonly AutopilotParkedItemV1[] {
  try {
    const pages = readGhJson(input, ['api', '--hostname', 'github.com', '--paginate', '--slurp', 'repos/{owner}/{repo}/issues?state=open&per_page=100']);
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new BoardCollectError('gh api printed no open issue page list');
    const parked: AutopilotParkedItemV1[] = [];
    for (const entry of pages.flat()) {
      if (!isRecord(entry) || typeof entry.number !== 'number' || !Number.isSafeInteger(entry.number) || typeof entry.comments !== 'number') {
        throw new BoardCollectError('gh api printed an invalid open issue');
      }
      if (entry.comments === 0) continue;
      const kind = entry.pull_request === undefined ? 'issue' : 'pull_request';
      const item = readParkedItem(kind, entry.number, readIssueComments(input, '{owner}/{repo}', entry.number));
      if (item !== null) parked.push(item);
    }
    return parked.sort((left, right) => left.kind.localeCompare(right.kind) || left.number - right.number);
  } catch (error) {
    if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
    throw new AutopilotError('autopilot_parked_read_failed', error.message);
  }
}

/** Whether the target is a pull request; `gh pr view` fails with exit 1 for an issue that has no pull request. */
function isPullRequest(repo_root: string, target: number): boolean {
  try {
    runGhText({ repo_root }, ['pr', 'view', String(target), '--json', 'number']);
    return true;
  } catch (error) {
    if (!(error instanceof BoardCollectError)) throw error;
    return false;
  }
}

/** The ports of a real run: `gh api` reads the thread, `gh issue comment` posts to an issue or a pull request alike. */
export function gitHubPostPorts(repo_root: string): BoardPostPorts {
  return {
    comments: target => readIssueComments({ repo_root }, '{owner}/{repo}', target),
    is_pull_request: target => isPullRequest(repo_root, target),
    comment: (target, body) => runGhText({ repo_root }, ['issue', 'comment', String(target), '--body-file', '-'], body),
  };
}

/**
 * Validate the fields, render the one comment of the kind, add the seat trace line, decode the posted text with the kind's own parser,
 * then post it to `--target`. A refused field, a plan without `Supersedes:` on a thread that already holds a plan, and text that the
 * parser does not read back identically each throw before the post, so no write happens. `--dry-run` returns the checked text instead.
 */
export function runBoardPost(input: BoardPostInput, ports: BoardPostPorts, env: NodeJS.ProcessEnv = process.env): BoardPostResultV1 {
  const post: BoardPostFieldsV1 = decodePostFields(input.kind, input.fields);
  if (PR_ONLY.has(post.kind) && !ports.is_pull_request(input.target)) {
    throw new BoardCollectError(`board post ${post.kind}: #${input.target} is not a pull request; an acceptance disposition goes on a pull request`);
  }
  if (post.kind === 'plan') {
    const thread = ports.comments(input.target);
    checkPlanSupersedes(post.fields, thread);
    checkPlanAdopts(post.fields, thread);
  }
  let effectivePost: BoardPostFieldsV1 = post;
  let unavailableScopes: readonly string[] | undefined;
  if (post.kind === 'advisor-plan') {
    const context = ports.advisor_plan_context?.(input.target) ?? null;
    const validation = validateAdvisorPlan({
      ready_to_dispatch: post.fields.block.ready_to_dispatch,
      blocked: post.fields.block.blocked,
      needs_owner: post.fields.block.needs_owner,
      ...(context === null
        ? { busy: 0, target: 0 }
        : {
          open_issues: context.open_issues,
          ...(context.open_issue_numbers === undefined ? {} : { open_issue_numbers: context.open_issue_numbers }),
          ...(context.parent_issue_numbers === undefined ? {} : { parent_issue_numbers: context.parent_issue_numbers }),
          ...(context.parent_sub_issue_numbers === undefined ? {} : { parent_sub_issue_numbers: context.parent_sub_issue_numbers }),
          ...(context.proposed_parent_sub_issue_numbers === undefined ? {} : { proposed_parent_sub_issue_numbers: context.proposed_parent_sub_issue_numbers }),
          ...(context.unavailable_parent_sub_issue_numbers === undefined ? {} : { unavailable_parent_sub_issue_numbers: context.unavailable_parent_sub_issue_numbers }),
          ...(context.approved_units === undefined ? {} : { approved_units: context.approved_units }),
          ...(context.standalone_intake_candidates === undefined ? {} : { standalone_intake_candidates: context.standalone_intake_candidates }),
          ...(context.unavailable_standalone_issue_numbers === undefined ? {} : { unavailable_standalone_issue_numbers: context.unavailable_standalone_issue_numbers }),
          ...(context.dispatchable_issues === undefined ? {} : { dispatchable_issues: context.dispatchable_issues }),
          ...(context.dispatchable_count === undefined ? {} : { dispatchable_count: context.dispatchable_count }),
          ...(context.capacity_observed === undefined ? {} : { capacity_observed: context.capacity_observed }),
          ...(context.unavailable_scopes === undefined ? {} : { unavailable_scopes: context.unavailable_scopes }),
          busy: context.busy,
          target: context.target,
        }),
    });
    if (!validation.ok) throw new BoardPostFieldsError('block', validation.detail);
    const mergedScopes = [
      ...new Set([
        ...(post.fields.unavailable_scopes ?? []),
        ...(validation.unavailable_scopes ?? []),
      ].map(scope => scope.trim()).filter(Boolean)),
    ];
    if (mergedScopes.length > 0) {
      unavailableScopes = Object.freeze(mergedScopes);
      effectivePost = {
        kind: 'advisor-plan',
        fields: Object.freeze({ ...post.fields, unavailable_scopes: unavailableScopes }),
      };
    }
  }
  // The same `Seat:` trace that `board dispatch` writes. The parser checks the posted text, not a variant of it.
  const body = withSeatLine(renderPostBody(effectivePost), env);
  checkPostBody(effectivePost, body);
  const scopesExtra = unavailableScopes === undefined ? {} : { unavailable_scopes: unavailableScopes };
  if (input.dry_run) return { kind: effectivePost.kind, body, url: null, ...scopesExtra };
  return { kind: effectivePost.kind, body, url: ports.comment(input.target, body), ...scopesExtra };
}
