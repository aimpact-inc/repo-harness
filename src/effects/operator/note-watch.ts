// Moves a whiteboard note on when its condition is met. Code checks only a condition that names GitHub facts; the PM
// judges every other one in the conversation. A met condition starts one turn of the PM, which moves the note into the
// chart. The conversation keeps that turn, so a note that was answered never starts another one.

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { noteAnswered, shortQuote, type PmChatViewV1 } from '../../core/operator/pm-chat';
import { readBoardText, type BoardNote } from '../../core/operator/whiteboard';
import { noteFacts, type NoteFact } from '../../core/operator/whiteboard-note';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { replaceObservation, startObservationLoop } from '../observation-loop';
import { repoHarnessHome } from '../repo-harness-home';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import { ghChildEnv, GH_TIMEOUT_MS, type DirectionRepositoryCache } from './direction-collector';

export const NOTE_WATCH_INTERVAL_MS = 10 * 60_000;

export interface NoteWatchOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_board: (repositoryId: string) => DirectionRepositoryCache;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly view: (repositoryId: string) => PmChatViewV1;
  /** Starts the turn; it rejects when the PM is busy or cannot start, and the next cycle tries again. */
  readonly start: (repositoryId: string, note: BoardNote) => Promise<unknown>;
  readonly first_cycle_after?: Promise<void>;
  readonly interval_ms?: number;
  readonly run_process?: DevActivityProcessRunner;
}

export interface NoteWatchHandle {
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export function startNoteWatch(options: NoteWatchOptions): NoteWatchHandle {
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;

  const isTrue = async (github: string, fact: NoteFact, signal: AbortSignal): Promise<boolean> => {
    const [path, jq] = fact.kind === 'released'
      ? [`releases/tags/${fact.tag}`, '.draft == false']
      : [`issues/${fact.number}`, fact.kind === 'merged' ? '.pull_request.merged_at != null' : '.state == "closed"'];
    const result = await run('gh', ['api', `repos/${github}/${path}`, '--jq', jq], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
    return result.ok && result.stdout.trim() === 'true';
  };

  const watch = async (id: string, signal: AbortSignal): Promise<void> => {
    const board = options.read_board(id);
    const github = options.read_github(id);
    if (board.state !== 'ready' || typeof github !== 'string' || !GITHUB_REPOSITORY.test(github)) return;
    let notes: readonly BoardNote[];
    try { notes = readBoardText(board.snapshot.issue.body).notes; } catch { return; }
    const due = notes.flatMap(note => ((facts => (facts === null ? [] : [{ note, facts }]))(note.when === null ? null : noteFacts(note.when))));
    if (due.length === 0) return;
    const { turns, active_turn: active } = options.view(id);
    if (active !== null) return;
    for (const { note, facts } of due) {
      // The view holds the newest turns only; the start looks at every turn.
      if (noteAnswered(turns, shortQuote({ id: note.id, title: note.text }))) continue;
      let met = true;
      for (const fact of facts) met = met && !signal.aborted && await isTrue(github, fact, signal);
      if (!met || signal.aborted) continue;
      await options.start(id, note);
      // One turn at a time: the next due note waits for the next cycle.
      return;
    }
  };

  const loop = startObservationLoop<null, 'note_watch_failed'>({
    cycle: async ({ signal }) => {
      for (const { id } of readRepoHarnessRegistryStrictSnapshot({ env }).repos) {
        if (signal.aborted) break;
        // A repository whose PM is busy, disabled or unreadable must not stop the others.
        await watch(id, signal).catch(() => {});
      }
      return { state: 'observed', value: null };
    },
    keep: replaceObservation,
    failure: 'note_watch_failed',
    interval_ms: options.interval_ms ?? NOTE_WATCH_INTERVAL_MS,
    first_cycle_after: options.first_cycle_after,
  });
  return Object.freeze({ settled: loop.settled, close: loop.close });
}
