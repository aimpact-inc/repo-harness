import type { BoardV1 } from '../../../core/board/board-snapshot/board';
import {
  evaluateOwnerQuestionDefaultExecution,
  expiredOwnerQuestionDefaults,
  type ExpiredOwnerQuestionDefaultV1,
  type OwnerQuestionDefaultSkipReasonV1,
} from '../../../core/board/acceptance-gate/merge';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError } from '../../../core/board/attention-inbox/post';
import { BoardSourceError, type BoardCommentPageV1 } from '../../../core/board/source';
import { BoardCollectError } from '../collect-gh';
import { gitHubPostPorts, runBoardPost, type BoardPostPorts } from './post';

/**
 * Effects runner for timed `owner_question` defaults (#3820).
 * Re-reads each target thread before posting, deduplicates by original hold comment URL
 * (in-memory + live thread comments), and posts only bounded protocol `release` or `decision`
 * comments through `runBoardPost` (never free-form shell execution).
 */
export interface OwnerQuestionDefaultPortsV1 {
  readonly comments: (target: number) => BoardCommentPageV1;
  readonly post: (input: {
    readonly target: number;
    readonly kind: 'release' | 'decision';
    readonly fields: Readonly<Record<string, unknown>>;
  }) => { readonly url: string | null; readonly body: string };
}

export type OwnerQuestionDefaultOutcomeV1 =
  | {
    readonly status: 'executed';
    readonly target_kind: ExpiredOwnerQuestionDefaultV1['target_kind'];
    readonly target_number: number;
    readonly comment_url: string;
    readonly default_action: string;
    readonly action_kind: 'release_hold' | 'record_decision';
    readonly post_kind: 'release' | 'decision';
    readonly outcome_url: string | null;
  }
  | {
    readonly status: 'skipped';
    readonly target_kind: ExpiredOwnerQuestionDefaultV1['target_kind'];
    readonly target_number: number;
    readonly comment_url: string;
    readonly default_action: string;
    readonly reason: OwnerQuestionDefaultSkipReasonV1;
  }
  | {
    readonly status: 'failed';
    readonly target_kind: ExpiredOwnerQuestionDefaultV1['target_kind'];
    readonly target_number: number;
    readonly comment_url: string;
    readonly default_action: string;
    readonly error: string;
  };

/** Production GitHub ports reusing `gitHubPostPorts` and `runBoardPost` validation and roundtrip checks. */
export function gitHubOwnerQuestionDefaultPorts(
  repo_root: string,
  env: NodeJS.ProcessEnv = process.env,
  postPorts: BoardPostPorts = gitHubPostPorts(repo_root),
): OwnerQuestionDefaultPortsV1 {
  return {
    comments: target => postPorts.comments(target),
    post: ({ target, kind, fields }) => {
      const posted = runBoardPost({ target, kind, fields, dry_run: false }, postPorts, env);
      return { url: posted.url, body: posted.body };
    },
  };
}

function isHandledRuntimeError(error: unknown): error is Error {
  return error instanceof BoardCollectError
    || error instanceof BoardSourceError
    || error instanceof BoardPostFieldsError
    || error instanceof BoardPostRoundtripError
    || error instanceof BoardPostSupersedesError;
}

/**
 * Evaluate and execute all overdue `owner_question` defaults on `board` at `now_iso`.
 * Re-reads each candidate's thread via `ports.comments` before posting and marks handled URLs in `executed`.
 */
export function executeExpiredOwnerQuestionDefaults(input: {
  readonly board: BoardV1;
  readonly now_iso: string;
  readonly ports: OwnerQuestionDefaultPortsV1;
  readonly executed?: Set<string>;
}): readonly OwnerQuestionDefaultOutcomeV1[] {
  if (input.board.autopilot === undefined) return Object.freeze([]);
  const executed = input.executed ?? new Set<string>();
  const candidates = expiredOwnerQuestionDefaults(input.board, input.now_iso);
  const outcomes: OwnerQuestionDefaultOutcomeV1[] = [];
  for (const candidate of candidates) {
    if (executed.has(candidate.comment_url)) {
      outcomes.push(Object.freeze({
        status: 'skipped',
        target_kind: candidate.target_kind,
        target_number: candidate.target_number,
        comment_url: candidate.comment_url,
        default_action: candidate.default_action,
        reason: 'already_executed',
      }));
      continue;
    }
    try {
      const thread = input.ports.comments(candidate.target_number);
      const headSha = candidate.target_kind === 'pull_request'
        ? (input.board.pull_requests.find(pr => pr.number === candidate.target_number)?.head_sha ?? null)
        : null;
      const decision = evaluateOwnerQuestionDefaultExecution({
        candidate,
        thread,
        now_iso: input.now_iso,
        head_sha: headSha,
        executed_hold_urls: executed,
      });
      if (!decision.execute) {
        if (decision.reason === 'already_executed' || decision.reason === 'already_released') {
          executed.add(candidate.comment_url);
        }
        outcomes.push(Object.freeze({
          status: 'skipped',
          target_kind: candidate.target_kind,
          target_number: candidate.target_number,
          comment_url: candidate.comment_url,
          default_action: candidate.default_action,
          reason: decision.reason,
        }));
        continue;
      }
      const posted = input.ports.post({
        target: candidate.target_number,
        kind: decision.post_kind,
        fields: decision.fields,
      });
      executed.add(candidate.comment_url);
      outcomes.push(Object.freeze({
        status: 'executed',
        target_kind: candidate.target_kind,
        target_number: candidate.target_number,
        comment_url: candidate.comment_url,
        default_action: candidate.default_action,
        action_kind: decision.kind,
        post_kind: decision.post_kind,
        outcome_url: posted.url,
      }));
    } catch (error) {
      if (!isHandledRuntimeError(error)) throw error;
      outcomes.push(Object.freeze({
        status: 'failed',
        target_kind: candidate.target_kind,
        target_number: candidate.target_number,
        comment_url: candidate.comment_url,
        default_action: candidate.default_action,
        error: error.message.slice(0, 300),
      }));
    }
  }
  return Object.freeze(outcomes);
}

/** Stateful runner retained across attention watcher windows so each hold comment URL executes at most once. */
export function createOwnerQuestionDefaultRunner(
  ports: OwnerQuestionDefaultPortsV1,
): (board: BoardV1, nowIso: string) => readonly OwnerQuestionDefaultOutcomeV1[] {
  const executed = new Set<string>();
  return (board, nowIso) => executeExpiredOwnerQuestionDefaults({ board, now_iso: nowIso, ports, executed });
}
