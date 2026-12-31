// Brings the PM the news of the work that it started: a pull request that is ready, a review that ended, a question, a
// worker that is blocked or gone, a confirmed change. It reads the board that the observer already holds, and asks GitHub
// only for the confirmation of a change. The news starts one turn of the PM, so the owner reads the result without asking.

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import type { PmChatTurnV1 } from '../../core/operator/pm-chat';
import { changeNews, confirmsChange, issueNews, openChanges, trackedIssues, untold, workerTerminals } from '../../core/operator/pm-dispatch';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { replaceObservation, startObservationLoop } from '../observation-loop';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import type { BoardObserverReads } from './board-observer';
import { ghChildEnv } from './direction-collector';
import { githubGet, newestComments } from './github-read';

export const WORK_WATCH_INTERVAL_MS = 60_000;

export interface WorkWatchOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly read_board: BoardObserverReads['board'];
  /** Every turn of the conversation, oldest first. */
  readonly turns: (repositoryId: string) => readonly PmChatTurnV1[];
  /** True when only the shell of a terminal is left. */
  readonly agent_ended: (terminal: string) => Promise<boolean>;
  /** Starts the turn; it rejects when the PM is busy or cannot start, and the next cycle tries again. `seen` is the number of turns that the news follow from. */
  readonly start: (repositoryId: string, news: string, seen: number) => Promise<unknown>;
  readonly interval_ms?: number;
  readonly first_cycle_after?: Promise<void>;
  readonly run_process?: DevActivityProcessRunner;
}

export interface WorkWatchHandle {
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export function startWorkWatch(options: WorkWatchOptions): WorkWatchHandle {
  const env = ghChildEnv(options.env ?? process.env);
  const get = githubGet(env, options.run_process ?? runDevActivityProcess);

  const watch = async (id: string, signal: AbortSignal): Promise<void> => {
    const turns = options.turns(id);
    const tracked = trackedIssues(turns);
    const now = Date.now();
    const changes = openChanges(turns, now);
    if ((tracked.length === 0 && changes.length === 0) || turns.some(turn => turn.state === 'running')) return;
    const github = options.read_github(id);
    if (typeof github !== 'string' || !GITHUB_REPOSITORY.test(github)) return;
    const news: string[] = [];
    for (const issue of tracked) {
      const board = options.read_board(id, issue.parent);
      if (board.state !== 'ready') continue;
      const ended = new Set<string>();
      for (const terminal of workerTerminals(board.value, issue.issue)) if (await options.agent_ended(terminal).catch(() => false)) ended.add(terminal);
      news.push(...untold(turns, issueNews(board.value, issue, ended), issue.turn));
    }
    for (const change of changes) {
      const page = await newestComments(get, github, change.issue, signal);
      if (page !== null) news.push(...untold(turns, changeNews(change, confirmsChange(page, change.url), now), change.turn));
    }
    if (news.length > 0 && !signal.aborted) await options.start(id, [...new Set(news)].join('\n'), turns.length);
  };

  const loop = startObservationLoop<null, 'work_watch_failed'>({
    cycle: async ({ signal }) => {
      for (const { id } of readRepoHarnessRegistryStrictSnapshot({ env }).repos) {
        if (signal.aborted) break;
        // A repository whose PM is busy, disabled or unreadable must not stop the others.
        await watch(id, signal).catch(() => {});
      }
      return { state: 'observed', value: null };
    },
    keep: replaceObservation,
    failure: 'work_watch_failed',
    interval_ms: options.interval_ms ?? WORK_WATCH_INTERVAL_MS,
    first_cycle_after: options.first_cycle_after,
  });
  return Object.freeze({ settled: loop.settled, close: loop.close });
}
