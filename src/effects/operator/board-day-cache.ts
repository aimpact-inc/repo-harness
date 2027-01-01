import type { BoardDayV1 } from '../../core/board/day';
import { sha256Hex } from '../../core/evidence/sha256';
import type { BoardDayReadFailure } from '../../core/operator/board-day';
import { BoardCollectError } from '../board/collect-gh';
import { dayWindow, readBoardDay } from '../board/day-read';

/** A day that is not finished is read again at most this often, and only when `changed` gives another value. */
export const BOARD_DAY_REREAD_MS = 2 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_DAYS = 24;
const MAX_READS = 2;

export type BoardDayCache =
  | { readonly state: 'pending' }
  | { readonly state: 'unavailable'; readonly reason: Exclude<BoardDayReadFailure, 'day_pending' | 'day_invalid'> }
  | { readonly state: 'ready'; readonly value: BoardDayV1; readonly etag: string };

export interface BoardDayCacheOptions {
  readonly env: NodeJS.ProcessEnv;
  /** The path of a registered repository, or null. It throws when the registry cannot be read. */
  readonly repository: (id: string) => string | null;
  /** A value that is different when the shared observation of the repository is different. This read adds no poll. */
  readonly changed: (id: string) => string;
  readonly read?: (input: { readonly repo_root: string; readonly date: string; readonly now: Date; readonly env: NodeJS.ProcessEnv }) => Promise<BoardDayV1>;
  readonly now?: () => Date;
}

interface Entry {
  last: BoardDayCache;
  /** The time and the observation at the start of the last read. */
  at: number;
  seen: string;
  finished: boolean;
  failed: boolean;
  running: boolean;
}

/** The days that a page asked for. A GET answers from memory and starts a read only when the day has none or is out of date. */
export function createBoardDayCache(options: BoardDayCacheOptions) {
  const read = options.read ?? readBoardDay;
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, Entry>();

  const due = (entry: Entry, id: string, finished: boolean, at: number): boolean => {
    if (entry.running) return false;
    if (entry.last.state === 'pending') return true;
    if (entry.failed) return at - entry.at >= RETRY_MS;
    return !entry.finished && at - entry.at >= BOARD_DAY_REREAD_MS && (finished || entry.seen !== options.changed(id));
  };

  return (id: string, date: string): BoardDayCache => {
    const started = now();
    let finished: boolean;
    try { finished = dayWindow(date, started).finished; } catch (error) {
      if (!(error instanceof BoardCollectError)) throw error;
      return { state: 'unavailable', reason: 'day_date_invalid' };
    }
    let root: string | null;
    try { root = options.repository(id); } catch { return { state: 'unavailable', reason: 'registry_unavailable' }; }
    if (root === null) return { state: 'unavailable', reason: 'repository_not_found' };
    const key = `${id}#${date}`;
    const entry: Entry = entries.get(key) ?? { last: { state: 'pending' }, at: 0, seen: '', finished: false, failed: false, running: false };
    entries.delete(key);
    entries.set(key, entry);
    for (const [old, value] of entries) {
      if (entries.size <= MAX_DAYS) break;
      if (!value.running && old !== key) entries.delete(old);
    }
    if (due(entry, id, finished, started.getTime()) && [...entries.values()].filter(value => value.running).length < MAX_READS) {
      Object.assign(entry, { running: true, at: started.getTime(), seen: options.changed(id) });
      void read({ repo_root: root, date, now: started, env: options.env }).then((value) => {
        entry.last = { state: 'ready', value, etag: `"${sha256Hex(JSON.stringify(value))}"` };
        entry.finished = finished;
        entry.failed = false;
      }, () => {
        entry.failed = true;
        // A failed second read keeps the day that is already read; its `observed_at` shows the age.
        if (entry.last.state !== 'ready') entry.last = { state: 'unavailable', reason: 'day_read_failed' };
      }).finally(() => { entry.running = false; });
    }
    return entry.last;
  };
}
