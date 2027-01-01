import { Worker } from 'node:worker_threads';
import type { BoardPullRequestV1, BoardV1 } from '../../../core/board/board-contract';
import { boardMergeDecisions, type BoardMergeDecisionV1, type BoardPmMergeDecision } from '../../../core/board/acceptance-gate/merge';
import { BoardSourceError } from '../../../core/board/source';
import { decodeRestPullRequest } from '../../../core/board/source-pull-request';
import {
  executePublicationMerge,
  type PublicationMergeDocument,
  type PublicationMergeFailure,
  type PublicationMergeResult,
} from '../../publication/merge-executor';
import { collectBoard, type BoardCollectInput } from '../collect';
import { BoardCollectError, GhOutputLimitError, readGhJson } from '../collect-gh';
import { readRepositoryId } from '../github-reads';

export interface BoardMergeInput extends BoardCollectInput {
  /** The pull request to merge; null takes the first eligible one in plan merge order. */
  readonly pr: number | null;
  readonly expected_head_sha?:string;
  /** Merge every eligible pull request in plan merge order after one board read. */
  readonly all?: boolean;
  /** Decide only: no merge request. */
  readonly dry_run: boolean;
  /** Optional freshly collected board snapshot from the same attention engine tick (#3901). */
  readonly board?: BoardV1;
  /** Optional GitHub numeric repository id when already resolved by the caller. */
  readonly repository_id?: number;
  /** Effect seam for tests: the merge executor. */
  readonly merge?: typeof executePublicationMerge;
}

export interface BoardMergeMergedEntryV1 {
  readonly pr: number;
  readonly merge: PublicationMergeDocument;
}

export interface BoardMergeRefusedEntryV1 {
  readonly pr: number;
  readonly merge: PublicationMergeFailure;
  readonly exit_code: 3 | 4 | 5 | 6;
}

export interface BoardMergeResultV1 {
  readonly repository?: string;
  readonly decisions: readonly BoardMergeDecisionV1[];
  /** The pull request that the command selected (or stopped at under --all); null when none is eligible. */
  readonly target: number | null;
  /** The executor document (the last merged or failing PR under --all); null when no merge request ran. */
  readonly merge: PublicationMergeResult['document'] | null;
  /** The executor exit code, 4 when no eligible target exists, 0 for a dry run with a target. */
  readonly exit_code: 0 | 3 | 4 | 5 | 6;
  /** Present when `all` is true: pull requests merged in order. */
  readonly merged?: readonly BoardMergeMergedEntryV1[];
  /** Present when `all` is true: the first pull request the executor refused or failed on; null when all merged or none ran. */
  readonly refused?: BoardMergeRefusedEntryV1 | null;
  /** Present when `all` is true: eligible pull requests not merged (untried after a stop, or planned targets in dry_run). */
  readonly remaining?: readonly number[];
}

/** Advance a board snapshot after one PR merges into the default branch so sequential plan-order units unlock without a second board read. */
function projectBoardAfterMerge(board: BoardV1, mergedPr: BoardPullRequestV1): BoardV1 {
  const closed = new Set(mergedPr.base_ref === board.default_branch ? mergedPr.closes : []);
  const repoLower = board.repository.toLowerCase();
  return {
    ...board,
    items: closed.size === 0 ? board.items : board.items.map(item => ({
      ...item,
      state: closed.has(item.number) ? 'closed' : item.state,
      blocked_by: item.blocked_by.map(edge => (
        (edge.repository ?? board.repository).toLowerCase() === repoLower && closed.has(edge.number)
          ? { ...edge, state: 'closed' as const }
          : edge
      )),
    })),
    pull_requests: board.pull_requests.map(pr => (
      pr.number === mergedPr.number ? { ...pr, state: 'merged' as const } : pr
    )),
  };
}

function planBoardMergeAll(board: BoardV1): {
  readonly decisions: readonly BoardMergeDecisionV1[];
  readonly targets: readonly BoardPullRequestV1[];
} {
  const initial = boardMergeDecisions(board);
  let simulated = board;
  const targets: BoardPullRequestV1[] = [];
  const planned = new Set<number>();
  for (;;) {
    const next = boardMergeDecisions(simulated).find(decision => decision.eligible);
    if (next === undefined) break;
    const pr = simulated.pull_requests.find(entry => entry.number === next.pr)!;
    targets.push(pr);
    planned.add(pr.number);
    simulated = projectBoardAfterMerge(simulated, pr);
  }
  if (targets.length === 0) return { decisions: initial, targets };
  const remaining = new Map(boardMergeDecisions(simulated).map(decision => [decision.pr, decision] as const));
  const decisions = initial.map((decision): BoardMergeDecisionV1 => (
    planned.has(decision.pr) ? { pr: decision.pr, eligible: true } : remaining.get(decision.pr) ?? decision
  ));
  return { decisions, targets };
}

type RefreshPinsResult =
  | { readonly ok: true; readonly head_sha: string; readonly base_sha: string }
  | { readonly ok: false; readonly failure: PublicationMergeFailure };

function refreshFailure(error: PublicationMergeFailure['error'], message: string): RefreshPinsResult {
  return { ok: false, failure: { ok: false, exit_code: 4, error, message } };
}

/** Before a later merge in `--all`, re-read only this PR's head and base so the base pin follows `main` while the head stays pinned to the board-accepted SHA. */
function refreshPullRequestPins(input: BoardMergeInput, board: BoardV1, pr: BoardPullRequestV1): RefreshPinsResult {
  let refreshed: ReturnType<typeof decodeRestPullRequest>;
  try {
    refreshed = decodeRestPullRequest(
      readGhJson(input, ['api', '--hostname', 'github.com', `repos/${board.repository}/pulls/${pr.number}`]),
      board.repository,
      pr.number,
    );
  } catch (error) {
    if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
    const code = error instanceof BoardCollectError && !(error instanceof GhOutputLimitError) ? 'provider_unavailable' : 'provider_data_incomplete';
    return refreshFailure(code, error.message);
  }
  if (refreshed.state !== 'open') return refreshFailure('pr_changed_after_readiness', `PR #${pr.number} is ${refreshed.state} after the board read`);
  if (refreshed.is_draft) return refreshFailure('pr_changed_after_readiness', `PR #${pr.number} became a draft after the board read`);
  if (refreshed.base_ref !== pr.base_ref) {
    return refreshFailure('pr_changed_after_readiness', `PR #${pr.number} base branch changed from ${pr.base_ref} to ${refreshed.base_ref} after the board read`);
  }
  if (refreshed.head_sha !== pr.head_sha) {
    return refreshFailure('pr_changed_after_readiness', `PR #${pr.number} head changed from ${pr.head_sha} to ${refreshed.head_sha} after the board read`);
  }
  return { ok: true, head_sha: refreshed.head_sha, base_sha: refreshed.base_sha };
}

type PublicationMergeRequest = Pick<Parameters<typeof executePublicationMerge>[0],
  'repo_root' | 'repository' | 'provider_repository_id' | 'pr_number' | 'expected_head_sha' | 'expected_base_sha' | 'gh_bin'>;

function mergeRequest(
  input: Pick<BoardMergeInput, 'repo_root' | 'gh_bin'>,
  board: BoardV1,
  pr: Pick<BoardPullRequestV1, 'number' | 'head_sha' | 'base_sha'>,
  providerRepositoryId: string,
): PublicationMergeRequest {
  return {
    repo_root: input.repo_root, repository: board.repository, provider_repository_id: providerRepositoryId,
    pr_number: pr.number, expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha, gh_bin: input.gh_bin,
  };
}

/** The eligible pull request that one merge takes: the requested one, or the first in plan merge order for null. */
function selectBoardMerge(board: BoardV1, requested: number | null, pm?:BoardPmMergeDecision) {
  const decisions = boardMergeDecisions(board,pm);
  const chosen = requested === null ? decisions.find(decision => decision.eligible) : decisions.find(decision => decision.pr === requested);
  const pr = chosen?.eligible === true ? board.pull_requests.find(entry => entry.number === chosen.pr)! : null;
  return { decisions, chosen, pr };
}

/** Query the current board once. Sequential merge planning would project changes to earlier units. */
export async function readBoardMergeDecision(input: BoardCollectInput, pr: number): Promise<BoardMergeDecisionV1 | undefined> {
  return selectBoardMerge(await collectBoard(input), pr).chosen;
}

function runBoardMergeAll(input: BoardMergeInput, board: BoardV1): BoardMergeResultV1 {
  const { decisions, targets } = planBoardMergeAll(board);
  if (targets.length === 0) {
    return { repository: board.repository, decisions, target: null, merge: null, exit_code: 4, merged: [], refused: null, remaining: [] };
  }
  if (input.dry_run) {
    return {
      repository: board.repository, decisions, target: targets[0]!.number, merge: null, exit_code: 0,
      merged: [], refused: null, remaining: targets.map(pr => pr.number),
    };
  }
  const providerRepositoryId = String(input.repository_id ?? readRepositoryId(input));
  const merge = input.merge ?? executePublicationMerge;
  const merged: BoardMergeMergedEntryV1[] = [];
  const stop = (prNumber: number, failure: PublicationMergeFailure, exitCode: 3 | 4 | 5 | 6, index: number): BoardMergeResultV1 => ({
    repository: board.repository, decisions, target: prNumber, merge: failure, exit_code: exitCode,
    merged, refused: { pr: prNumber, merge: failure, exit_code: exitCode },
    remaining: targets.slice(index + 1).map(entry => entry.number),
  });
  for (let index = 0; index < targets.length; index += 1) {
    const pr = targets[index]!;
    let headSha = pr.head_sha;
    let baseSha = pr.base_sha;
    if (index > 0) {
      const refreshed = refreshPullRequestPins(input, board, pr);
      if (!refreshed.ok) return stop(pr.number, refreshed.failure, refreshed.failure.exit_code, index);
      headSha = refreshed.head_sha;
      baseSha = refreshed.base_sha;
    }
    const result = merge(mergeRequest(input, board, { number: pr.number, head_sha: headSha, base_sha: baseSha }, providerRepositoryId));
    if (result.exit_code !== 0) return stop(pr.number, result.document, result.exit_code, index);
    merged.push({ pr: pr.number, merge: result.document });
  }
  const last = merged[merged.length - 1]!;
  return { repository: board.repository, decisions, target: last.pr, merge: last.merge, exit_code: 0, merged, refused: null, remaining: [] };
}

/**
 * One fresh board read, one eligibility pass, at most one merge (or every
 * eligible pull request in plan merge order with `all`). The executor keeps all
 * its own gates (base policy, branch protection, readiness, head and base pins),
 * so the board decision only narrows what it is asked to merge.
 */
export async function runBoardMerge(input: BoardMergeInput): Promise<BoardMergeResultV1> {
  if (input.all === true && input.pr !== null) throw new BoardCollectError('--all cannot be combined with --pr');
  const board = input.board ?? await collectBoard(input);
  if(input.expected_head_sha!==undefined&&(input.pr===null||input.all===true||!/^[0-9a-f]{40}$/u.test(input.expected_head_sha)
    ||board.pull_requests.find(pr=>pr.number===input.pr)?.head_sha!==input.expected_head_sha))
    throw new BoardCollectError('The exact requested PR head changed; nothing was merged.');
  if (input.all === true) return runBoardMergeAll(input, board);
  const { decisions, pr } = selectBoardMerge(board, input.pr);
  if (pr === null) return { repository: board.repository, decisions, target: null, merge: null, exit_code: 4 };
  if (input.dry_run) return { repository: board.repository, decisions, target: pr.number, merge: null, exit_code: 0 };
  const result = (input.merge ?? executePublicationMerge)(mergeRequest(input, board, pr, String(input.repository_id ?? readRepositoryId(input))));
  return { repository: board.repository, decisions, target: pr.number, merge: result.document, exit_code: result.exit_code };
}

/**
 * The executor waits on gh and git synchronously, so a caller with a shared event loop runs it in a worker thread.
 * A thread that ends without a result proves nothing about the merge request: the outcome is unknown, never a
 * refusal that a caller may retry.
 */
function executeMergeOffThread(request: PublicationMergeRequest): Promise<PublicationMergeResult> {
  return new Promise((resolve) => {
    const unknown = () => resolve({
      exit_code: 5,
      document: { ok: false, exit_code: 5, error: 'merge_outcome_unknown', message: 'the merge worker ended without a result; check the PR on GitHub' },
    });
    try {
      const worker = new Worker(new URL('./merge-thread.ts', import.meta.url), { workerData: request });
      worker.once('message', resolve);
      worker.once('error', unknown);
      worker.once('exit', unknown);
    } catch {
      unknown();
    }
  });
}

/** `runBoardMerge` of one pull request on a board that the caller already read, with the executor off the caller's event loop. */
export async function runBoardMergeOffThread(
  input: Pick<BoardMergeInput, 'repo_root' | 'gh_bin'> & { readonly board: BoardV1; readonly repository_id: number; readonly pr: number },
): Promise<BoardMergeResultV1> {
  const { board } = input;
  const { decisions, pr } = selectBoardMerge(board, input.pr);
  if (pr === null) return { repository: board.repository, decisions, target: null, merge: null, exit_code: 4 };
  const result = await executeMergeOffThread(mergeRequest(input, board, pr, String(input.repository_id)));
  return { repository: board.repository, decisions, target: pr.number, merge: result.document, exit_code: result.exit_code };
}

/** Internal logical-PM path: a fresh one-target board read and exact current
 * continuation verification after that read. Uses the same pinned publication
 * worker as native Board; no CLI option and no independent PASS fabrication. */
export async function runPmBoardMerge(input: BoardCollectInput & {
  readonly repository: string;
  readonly repository_id: number;
  readonly decision: BoardPmMergeDecision;
  readonly verify:()=>Promise<boolean>;
  readonly board?: BoardV1;
  readonly publication?: (input:PublicationMergeRequest)=>Promise<PublicationMergeResult>;
}):Promise<BoardMergeResultV1>{
  let board:BoardV1;
  try{board=input.board??await collectBoard(input);}catch{return {decisions:[],target:null,merge:null,exit_code:4};}
  const {decision}=input;
  const refused=()=>({repository:board.repository,decisions:[],target:null,merge:null,exit_code:4 as const});
  if(board.repository!==input.repository||board.parent.number!==input.parent||board.parent.repository!==undefined
    ||!/^[a-f0-9]{40}$/u.test(decision.head_sha)||board.pull_requests.find(pr=>pr.number===decision.pr)?.head_sha!==decision.head_sha)return refused();
  const {decisions,pr}=selectBoardMerge(board,decision.pr,decision);
  let verified=false;
  if(pr!==null)try{verified=await input.verify();}catch{}
  if(pr===null||!verified)return {repository:board.repository,decisions,target:null,merge:null,exit_code:4};
  const result=await (input.publication??executeMergeOffThread)(mergeRequest(input,board,pr,String(input.repository_id)));
  return {repository:board.repository,decisions,target:pr.number,merge:result.document,exit_code:result.exit_code};
}
