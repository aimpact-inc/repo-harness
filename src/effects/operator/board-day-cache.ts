import { realpathSync, statSync } from 'node:fs';
import type { BoardDayV1 } from '../../core/board/day';
import { githubRemoteRepository } from '../../core/board/source';
import { sha256Hex } from '../../core/evidence/sha256';
import type { BoardDayReadFailure, BoardDayView } from '../../core/operator/board-day';
import { BoardCollectError } from '../board/collect-gh';
import { dayWindow, readBoardDay } from '../board/day-read';
import { selectLocalGitHubRepository } from '../board/github-reads';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';

/** An open day is read again at most this often, on a changed or unavailable shared observation. */
export const BOARD_DAY_REREAD_MS = 2 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_DAYS = 24;
const MAX_READS = 2;

export type BoardDayCache =
  | { readonly state: 'pending' }
  | { readonly state: 'unavailable'; readonly reason: Exclude<BoardDayReadFailure, 'day_pending' | 'day_invalid'> }
  | { readonly state: 'ready' | 'stale'; readonly value: BoardDayView; readonly etag: string };

interface Scope { readonly root: string; readonly repository: string; readonly identity: string }
type ScopeResult = Scope | { readonly reason: 'registry_unavailable' | 'repository_not_found' | 'day_read_failed' };

/** Resolve only local identity, without resolving any remote through GitHub. */
async function readScope(id: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ScopeResult> {
  const row = () => readRepoHarnessRegistryStrictSnapshot({ env }).repos.find(repo => repo.id === id);
  let repo;
  try { repo = row(); } catch { return { reason: 'registry_unavailable' }; }
  if (!repo) return { reason: 'repository_not_found' };
  const snapshot = (entry: typeof repo) => {
    const root = realpathSync(entry!.path);
    const stat = statSync(root);
    if (!stat.isDirectory()) throw new Error('repository root is unavailable');
    return { root, registration: [entry!.id, entry!.path, entry!.registeredAt, entry!.accessMode, stat.dev, stat.ino] };
  };
  try {
    const before = snapshot(repo);
    const local = await selectLocalGitHubRepository({ repo_root: before.root, env, signal }, url => githubRemoteRepository(url) !== null);
    const current = row();
    if (!current || local === null || local.githubRepositories.length !== 1 || signal.aborted) return { reason: 'day_read_failed' };
    const after = snapshot(current);
    if (JSON.stringify(before) !== JSON.stringify(after)) return { reason: 'day_read_failed' };
    return { root: before.root, repository: local.githubRepositories[0]!, identity: sha256Hex(JSON.stringify([before, local.remotesDigest])) };
  } catch { return { reason: 'day_read_failed' }; }
}

export interface BoardDayCacheOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly scope?: (id: string, signal: AbortSignal) => Promise<ScopeResult>;
  /** Null means the shared observation is unavailable. */
  readonly changed: (id: string) => string | null;
  readonly read?: (input: { readonly repo_root: string; readonly expected_repository: string; readonly date: string; readonly now: Date; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal }) => Promise<BoardDayV1>;
  readonly now?: () => Date;
}

interface Entry {
  readonly identity: string;
  last: BoardDayCache;
  at: number;
  seen: string | null;
  finished: boolean;
  failed: boolean;
  running: boolean;
}

function observed(state: 'ready' | 'stale', day: BoardDayV1): BoardDayCache {
  const value: BoardDayView = { state, day };
  return { state, value, etag: `"${sha256Hex(JSON.stringify(value))}"` };
}

/** The days that a page asked for. Every GET verifies local scope before it can serve a cached day. */
export function createBoardDayCache(options: BoardDayCacheOptions) {
  const read = options.read ?? readBoardDay;
  const scope = options.scope ?? ((id, signal) => readScope(id, options.env, signal));
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, Entry>();
  const lifecycle = new AbortController();
  const reads = new Set<Promise<void>>();
  const scopeReads = new Set<Promise<ScopeResult>>();
  const getScope = async (id: string) => {
    const pending = scope(id, lifecycle.signal);
    scopeReads.add(pending);
    try { return await pending; } finally { scopeReads.delete(pending); }
  };
  const forget = (id: string, identity?: string) => {
    for (const [key, entry] of entries) if (key.startsWith(`${id}#`) && entry.identity !== identity) entries.delete(key);
  };

  const due = (entry: Entry, seen: string | null, finished: boolean, at: number): boolean => {
    if (entry.running) return false;
    if (entry.last.state === 'pending') return true;
    if (entry.failed) return at - entry.at >= RETRY_MS;
    return !entry.finished && at - entry.at >= BOARD_DAY_REREAD_MS && (finished || seen === null || entry.seen !== seen);
  };

  const get = async (id: string, date: string): Promise<BoardDayCache> => {
    const started = now();
    let finished: boolean;
    try { finished = dayWindow(date, started).finished; } catch (error) {
      if (!(error instanceof BoardCollectError)) throw error;
      return { state: 'unavailable', reason: 'day_date_invalid' };
    }
    const current = await getScope(id);
    if (lifecycle.signal.aborted) return { state: 'unavailable', reason: 'day_read_failed' };
    if ('reason' in current) { forget(id); return { state: 'unavailable', reason: current.reason }; }
    forget(id, current.identity);
    const key = `${id}#${date}`;
    const entry: Entry = entries.get(key) ?? { identity: current.identity, last: { state: 'pending' }, at: 0, seen: null, finished: false, failed: false, running: false };
    entries.delete(key);
    entries.set(key, entry);
    for (const [old, value] of entries) {
      if (entries.size <= MAX_DAYS) break;
      if (!value.running && old !== key) entries.delete(old);
    }
    const seen = options.changed(id);
    if (due(entry, seen, finished, started.getTime()) && reads.size < MAX_READS) {
      Object.assign(entry, { running: true, at: started.getTime(), seen });
      const task = (async () => {
        try {
          const value = await read({ repo_root: current.root, expected_repository: current.repository, date, now: started, env: options.env, signal: lifecycle.signal });
          if (lifecycle.signal.aborted || entries.get(key) !== entry) return;
          const after = await getScope(id);
          if ('reason' in after || after.identity !== current.identity || value.repository.toLowerCase() !== current.repository) {
            if (entries.get(key) === entry) entries.delete(key);
            return;
          }
          if (lifecycle.signal.aborted || entries.get(key) !== entry) return;
          entry.last = observed('ready', value);
          entry.finished = finished;
          entry.failed = false;
        } catch {
          if (lifecycle.signal.aborted || entries.get(key) !== entry) return;
          entry.failed = true;
          entry.last = entry.last.state === 'ready' || entry.last.state === 'stale'
            ? observed('stale', entry.last.value.day) : { state: 'unavailable', reason: 'day_read_failed' };
        } finally { entry.running = false; }
      })();
      reads.add(task);
      void task.finally(() => { reads.delete(task); });
    }
    return entry.last;
  };
  return Object.assign(get, {
    async close() {
      lifecycle.abort();
      await Promise.allSettled([...scopeReads, ...reads]);
      entries.clear();
    },
  });
}
