import type { CosignProposalTargetV1 } from '../../../core/board/acceptance-gate/cosign-proposal';
import { AutopilotError, type AutopilotParkedItemV1 } from '../../../core/board/autopilot';
import { readParkedItem } from '../../../core/board/merge-hold';
import { isRecord } from '../../../core/evidence/is-record';
import {
  checkPlanSupersedes, checkPostBody, decodePostFields, renderPostBody, type BoardPostFieldsV1,
} from '../../../core/board/attention-inbox/post';
import { withSeatLine } from '../../../core/board/seats-dispatch/seat-line';
import { BoardSourceError, decodeRestRepository, type BoardCommentPageV1 } from '../../../core/board/source';
import { decodeRestPullRequest } from '../../../core/board/source-pull-request';
import { BoardCollectError, readGhJson, runGhText, type GhInput } from '../collect-gh';
import { commentWriter } from '../collaborator-permission';
import { readIssueComments } from '../github-reads';

/** The writes and reads of one post. Each is a process boundary, so the command and its tests take them in. */
export interface BoardPostPorts {
  /** Every comment of the target thread; the `Supersedes:` rule reads it. */
  readonly comments: (target: number) => BoardCommentPageV1;
  /** Whether the target number is a pull request; an acceptance disposition goes on a pull request only. */
  readonly is_pull_request: (target: number) => boolean;
  /** Posts an issue or pull request comment and returns its URL. */
  readonly comment: (target: number, body: string, repository?: string) => string;
  /** Required for proposals. Reads the selected repository, PR head and evidence thread together. */
  readonly cosign_target?: (target: number) => CosignProposalTargetV1;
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
}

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

/** Read the head after the evidence so a changed head or incomplete thread cannot pass the preflight. */
export function readCosignTarget(input: GhInput, pr: number): CosignProposalTargetV1 {
  const get = (path: string) => readGhJson(input, ['api', '--hostname', 'github.com', path]);
  const { database_id, name_with_owner: repository } = decodeRestRepository(get('repos/{owner}/{repo}'));
  const page = readIssueComments(input, repository, pr);
  const pull = decodeRestPullRequest(get(`repos/${repository}/pulls/${pr}`), repository, pr);
  if (pull.repository_id !== database_id || pull.state !== 'open' || pull.is_draft || page.comments.length !== pull.comment_count) {
    throw new BoardCollectError('board post cosign-proposal requires an open, ready pull request with a complete thread');
  }
  return { repository, repository_id: String(database_id), pr, head_sha: pull.head_sha, page, writer: commentWriter(input, repository) };
}

/** The ports of a real run: `gh api` reads the thread, `gh issue comment` posts to an issue or a pull request alike. */
export function gitHubPostPorts(repo_root: string): BoardPostPorts {
  return {
    comments: target => readIssueComments({ repo_root }, '{owner}/{repo}', target),
    is_pull_request: target => isPullRequest(repo_root, target),
    cosign_target: target => readCosignTarget({ repo_root }, target),
    comment: (target, body, repository) => runGhText({ repo_root }, [
      'issue', 'comment', String(target), ...(repository === undefined ? [] : ['--repo', repository]), '--body-file', '-',
    ], body),
  };
}

/**
 * Validate the fields, render the one comment of the kind, add the seat trace line, decode the posted text with the kind's own parser,
 * then post it to `--target`. A refused field, a plan without `Supersedes:` on a thread that already holds a plan, and text that the
 * parser does not read back identically each throw before the post, so no write happens. `--dry-run` returns the checked text instead.
 */
export function runBoardPost(input: BoardPostInput, ports: BoardPostPorts, env: NodeJS.ProcessEnv = process.env): BoardPostResultV1 {
  let target: CosignProposalTargetV1 | undefined;
  if (input.kind === 'cosign-proposal') {
    target = ports.cosign_target?.(input.target);
    if (target?.pr !== input.target) throw new BoardCollectError('board post cosign-proposal requires the target pull request');
  }
  const post: BoardPostFieldsV1 = decodePostFields(input.kind, input.fields, target);
  if (post.kind === 'disposition' && !ports.is_pull_request(input.target)) {
    throw new BoardCollectError(`board post ${post.kind}: #${input.target} is not a pull request; an acceptance disposition goes on a pull request`);
  }
  if (post.kind === 'plan') checkPlanSupersedes(post.fields, ports.comments(input.target));
  // A proposal ends at the closing JSON brace. A seat footer would invalidate it and disclose local metadata.
  const rendered = renderPostBody(post);
  const body = post.kind === 'cosign-proposal' ? rendered : withSeatLine(rendered, env);
  checkPostBody(post, body);
  if (input.dry_run) return { kind: post.kind, body, url: null };
  const url = target ? ports.comment(input.target, body, target.repository) : ports.comment(input.target, body);
  return { kind: post.kind, body, url };
}
