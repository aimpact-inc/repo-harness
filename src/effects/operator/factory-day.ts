import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEV_ACTIVITY_SHIPPED_WINDOW_MS, type DevActivitySnapshotV2 } from '../../core/dev-activity/types';
import { sha256Hex } from '../../core/evidence/sha256';
import {
  decodeFactoryRecord, EMPTY_FACTORY_RECORD, mergeFactoryRecords, projectFactoryDay, recordFactoryObservation,
  type FactoryDayV2, type FactoryLaunch, type FactoryRecord,
} from '../../core/dev-activity/factory-day';
import { publishFileByRename } from '../atomic-append';
import { readAdmittedRepositoryIds } from '../board/bbs-cache';
import { readLifecycleIndex, type IndexedEvent } from '../board/board-snapshot/lifecycle-index';
import { BoardCollectError } from '../board/collect-gh';
import { dayWindow, workerStarts } from '../board/day-read';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import { GITHUB_GAP_MS } from './github-pace';
import { errorBody, jsonHeaders, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { operatorStateDir, prepareOperatorStateDir } from './write-audit';

/** The recorded day of every registered project; `?date=<YYYY-MM-DD>` is required. It reads local records only. */
export const OPERATOR_FACTORY_DAY_PATH = '/api/v1/factory/day' as const;

/** How often the saved observation is compared with the last one. It reads memory, never GitHub. */
const OBSERVE_MS = 30_000;
/** An observation without a change is saved this often, so a restart knows when this machine last looked. */
const SAVE_MS = 10 * 60_000;
const KEEP_DAYS = 8;
const DAY_MS = 86_400_000;
/** GitHub is asked about a quiet project once an hour. An answer that is clearly older means that GitHub could not be read. */
const ANSWER_AGE_MS = GITHUB_GAP_MS.quiet * 1.5;
const REVIEWERS: ReadonlySet<string> = new Set(['gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer']);

export const factoryRecordPath = (env: NodeJS.ProcessEnv): string => join(operatorStateDir(env), 'factory-record.json');

const two = (value: number): string => String(value).padStart(2, '0');
const localDate = (at: number): string => {
  const day = new Date(at);
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
};

/** A file that does not decode counts as absent: the next observation starts a new record. */
function loadRecord(env: NodeJS.ProcessEnv): { readonly protocol: 1 } & FactoryRecord {
  try { return { protocol: 1, ...decodeFactoryRecord(JSON.parse(readFileSync(factoryRecordPath(env), 'utf8'))) }; }
  catch { return { protocol: 1, ...EMPTY_FACTORY_RECORD }; }
}

function saveRecord(env: NodeJS.ProcessEnv, record: FactoryRecord): void {
  const path = join(prepareOperatorStateDir(env), 'factory-record.json');
  publishFileByRename(path, Buffer.from(JSON.stringify({ protocol: 1, repositories: record.repositories })), `${path}.${randomUUID()}.tmp`);
}

/** The record without the times at which nothing changed. */
const content = (record: FactoryRecord): string => JSON.stringify(record.repositories, (key, value: unknown) => (key === 'at' ? undefined : value));

/** Only a confirmed start is work. A launch proves no more than a dispatch, except for a review seat of a named pull request. */
export function factoryLaunches(events: readonly IndexedEvent[]): readonly FactoryLaunch[] {
  const starts = workerStarts(events).map((start): FactoryLaunch => ({
    id: start.receipt, kind: 'work_started', at: new Date(start.at).toISOString(), seat: start.seat, agent: start.runtime, model: start.model,
    issue: start.issues[0] ?? null, pull_request: start.pull_request,
    ...(start.linked_at !== undefined && { linked_at: new Date(start.linked_at).toISOString() }),
  }));
  return [...starts, ...events.flatMap((event): FactoryLaunch[] => {
    if (event.kind !== 'seat.lifecycle') return [];
    const base = { at: new Date(event.at).toISOString(), seat: event.seat, issue: event.issues[0] ?? null, pull_request: event.pr };
    if (event.phase === 'launch' && event.pr !== null && REVIEWERS.has(event.seat)) return [{ ...base, id: `launch:${event.at}:${event.seat}`, kind: 'review_started', agent: event.model, model: event.model }];
    return [];
  })];
}

export interface FactoryDaySource {
  readonly read: (date: string) => FactoryDayV2;
  readonly close: () => void;
}

/** Keeps the local record of what each observation changed, and answers one day of it. */
export function createFactoryDay(options: {
  readonly env: NodeJS.ProcessEnv;
  /** The saved Dev Activity observation. This module never asks for a new one. */
  readonly activity: () => DevActivitySnapshotV2;
  readonly now?: () => Date;
  readonly interval_ms?: number;
}): FactoryDaySource {
  const { env } = options;
  const now = options.now ?? (() => new Date());
  let seen: string | null = null;
  let savedAt = -Infinity;
  let record: FactoryRecord | null = null;

  const observe = (): FactoryRecord => {
    const activity = options.activity();
    if (record !== null && (activity.status === 'unavailable' || activity.collected_at === null || activity.collected_at === seen)) return record;
    // Another operator of this home can have saved a newer observation.
    const persisted = loadRecord(env);
    const before = record === null ? persisted : mergeFactoryRecords(persisted, record);
    const at = now().getTime();
    const next = recordFactoryObservation(before, activity, new Date(at - KEEP_DAYS * DAY_MS).toISOString());
    record = next;
    seen = activity.collected_at;
    if (next !== before && (content(next) !== content(persisted) || at - savedAt >= SAVE_MS)) {
      // A read-only or full disk does not stop the page: the record then lives until this process ends.
      try { saveRecord(env, next); savedAt = at; } catch { /* the next change tries again */ }
    }
    return next;
  };

  const launches = (): ReadonlyMap<string, readonly FactoryLaunch[]> => {
    let ids: ReadonlyMap<string, number>;
    try { ids = readAdmittedRepositoryIds(env); } catch { return new Map(); }
    return new Map([...ids].map(([id, number]) => {
      try { return [id, factoryLaunches(readLifecycleIndex(number, env) ?? [])] as const; }
      catch (error) { if (!(error instanceof BoardCollectError)) throw error; return [id, []] as const; }
    }));
  };

  const read = (date: string): FactoryDayV2 => {
    const at = now();
    const { from, to, finished } = dayWindow(date, at);
    const current = observe();
    const starts = launches();
    const activity = options.activity();
    const registered = readRepoHarnessRegistryStrictSnapshot({ env }).repos;
    const earlier = registered.flatMap(repo => [
      ...(current.repositories[repo.id]?.events.map(event => event.at) ?? []),
      ...(starts.get(repo.id)?.filter(launch => launch.kind === 'work_started').map(launch => launch.at) ?? []),
    ]).map(time => Date.parse(time)).filter(time => time < from.getTime() && time >= at.getTime() - KEEP_DAYS * DAY_MS);
    return projectFactoryDay({
      date, from: from.toISOString(), to: to.toISOString(), record: current,
      previous: earlier.length ? localDate(earlier.reduce((a, b) => Math.max(a, b))) : null,
      repositories: registered.map(repo => {
        const github = activity.repositories.find(row => row.repository_id === repo.id)?.sources.find(source => source.kind === 'github');
        // The account-scoped projection drops merged rows outside its rolling seven-day window.
        // A finished day needs an answer from after its end. A day that still runs is counted up to its last answer, and it
        // names the time of that answer. The snapshot keeps an old answer when GitHub gives no new one.
        const needed = finished ? to.getTime() : Math.max(from.getTime(), at.getTime() - ANSWER_AGE_MS);
        const observed = github?.status === 'ok' && github.observed_at !== null ? Date.parse(github.observed_at) : null;
        const collected = activity.collected_at === null ? null : Date.parse(activity.collected_at);
        const answered = observed !== null && observed >= needed && collected !== null && collected - DEV_ACTIVITY_SHIPPED_WINDOW_MS <= from.getTime();
        // A local-only project with no PR record has no current GitHub source. It does not certify any completed day.
        const local = !finished && github?.status === 'not_configured' && !Object.keys(current.repositories[repo.id]?.pulls ?? {}).length;
        return {
          repository_id: repo.id, merges_complete: answered || local, launches: starts.get(repo.id) ?? [],
          merges_read_at: !finished && observed !== null ? new Date(observed).toISOString() : null,
        };
      }),
    });
  };

  const timer = setInterval(() => { try { observe(); } catch { /* a GET reports the failure */ } }, options.interval_ms ?? OBSERVE_MS);
  timer.unref?.();
  return { read, close: () => clearInterval(timer) };
}

/** An open page asks again all day. It gets a new answer for a new record, and every ten minutes for the time. */
const TIME_STEP_MS = 10 * 60_000;

export function createFactoryDayRead(source: FactoryDaySource): (read: OperatorRead) => boolean {
  return ({ request, response, headOnly, url }) => {
    if (url.pathname !== OPERATOR_FACTORY_DAY_PATH) return false;
    const date = url.searchParams.get('date');
    if ([...url.searchParams.keys()].length !== 1 || date === null) {
      sendRefusal(request, response, 400, errorBody('day_date_invalid', 'The factory day needs one calendar day.', 'Use ?date=YYYY-MM-DD.'), headOnly);
      return true;
    }
    let day: FactoryDayV2;
    try { day = source.read(date); } catch (error) {
      if (error instanceof BoardCollectError) sendRefusal(request, response, 400, errorBody('day_date_invalid', 'The day must be one of the last seven days.', 'Use ?date=YYYY-MM-DD.'), headOnly);
      else sendRefusal(request, response, 503, errorBody('factory_day_unavailable', 'The records of this day are not readable.', 'Reload the page.'), headOnly);
      return true;
    }
    const etag = `"${sha256Hex(JSON.stringify({ ...day, to: Math.floor(Date.parse(day.to) / TIME_STEP_MS) }))}"`;
    if (request.headers['if-none-match'] === etag) { response.writeHead(304, { ...jsonHeaders(), ETag: etag }); response.end(); }
    else sendJson(response, 200, day, headOnly, { ETag: etag });
    return true;
  };
}
