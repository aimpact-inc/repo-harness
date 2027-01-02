// The file that keeps the whiteboard of one GitHub repository on this machine. The operator and the Supervisor both read and
// write it. A read needs no lock, because a write replaces the whole file. A write holds the lock for the time of the write
// only, never while GitHub is asked.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { decodeLocalBoard, type LocalBoardV1 } from '../../core/operator/whiteboard-local';
import { publishFileByRename } from '../atomic-append';
import { withCallerLock } from '../locking/exclusive-directory-lock';
import { operatorStateDir } from './write-audit';

/** A write of the file takes milliseconds. */
const FILE_LOCK_WAIT_MS = 10_000;

export interface WhiteboardFile {
  /** Null before the first read from GitHub. */
  readonly read: (github: string) => LocalBoardV1 | null;
  /** `change` gets the board as it is now and returns the next one, or null for no change. */
  readonly update: (github: string, change: (board: LocalBoardV1 | null) => LocalBoardV1 | null) => Promise<LocalBoardV1 | null>;
  /** One machine sends the changes of a repository to GitHub one after the other. */
  readonly sending: <T>(github: string, wait_ms: number, action: () => Promise<T>) => Promise<T>;
}

export function createWhiteboardFile(env: NodeJS.ProcessEnv): WhiteboardFile {
  const nameOf = (github: string) => github.toLowerCase().replace('/', '__');
  const directory = (...names: string[]) => {
    const path = join(operatorStateDir(env), ...names);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return realpathSync(path);
  };
  const pathOf = (github: string) => join(operatorStateDir(env), 'whiteboard-boards', `${nameOf(github)}.json`);
  const content = (github: string): string | null => {
    try {
      return readFileSync(pathOf(github), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const decoded = (text: string | null): LocalBoardV1 | null | 'broken' => {
    if (text === null) return null;
    try {
      return decodeLocalBoard(JSON.parse(text));
    } catch {
      return 'broken';
    }
  };
  return Object.freeze({
    read: (github: string) => {
      const board = decoded(content(github));
      return board === 'broken' ? null : board;
    },
    update: async (github: string, change: (board: LocalBoardV1 | null) => LocalBoardV1 | null) => {
      const lock = directory('whiteboard-locks', `${nameOf(github)}.file`);
      return withCallerLock(lock, lock, async () => {
        let board = decoded(content(github));
        if (board === 'broken') {
          // It can hold changes that GitHub never got, so it stays beside the new file.
          renameSync(pathOf(github), `${pathOf(github)}.broken-${Date.now()}`);
          board = null;
        }
        const next = change(board);
        if (next === null || next === board) return board;
        directory('whiteboard-boards');
        publishFileByRename(pathOf(github), Buffer.from(JSON.stringify(next)), `${pathOf(github)}.${process.pid}.${randomUUID()}.tmp`);
        return next;
      }, undefined, FILE_LOCK_WAIT_MS);
    },
    sending: (github: string, wait_ms: number, action) => {
      const lock = directory('whiteboard-locks', nameOf(github));
      return withCallerLock(lock, lock, action, undefined, wait_ms);
    },
  } satisfies WhiteboardFile);
}
