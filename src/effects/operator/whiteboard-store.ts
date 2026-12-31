// The one writer of a whiteboard issue in the operator. It changes only the body of the open issue with the board label,
// and every change has its report comment. It reads GitHub again directly before a write, so it never writes over a text
// that its caller has not seen. The operators of one account write one after the other. GitHub has no conditional edit, so
// a change that somebody else makes on GitHub in the second between the last read and the edit is lost.

import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isRecord } from '../../core/evidence/is-record';
import { decodeDirectionSnapshot, type DirectionSnapshotV1, type DirectionUnavailableReason } from '../../core/operator/direction';
import { isPrivateBoardText } from '../../core/operator/public-board-text';
import { BoardEditError, boardReport, changedEntries, finishBoard, REPORT_TO_COME, type BoardReason } from '../../core/operator/whiteboard-edit';
import { hasUnredactedSecret, replaceSecrets } from '../../core/security/secret-patterns';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { ExclusiveLockContentionError, withCallerLock } from '../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../repo-harness-home';
import { ghChildEnv, GH_TIMEOUT_MS, readDirectionBoard, type DirectionRepositoryCache } from './direction-collector';
import { operatorStateDir } from './write-audit';

/** The name of the PM that the first line of the board gets. */
export const WHITEBOARD_PM = 'PM chat (rh app)';

export type WhiteboardChange =
  | { readonly ok: true; readonly report: string; readonly text: string; readonly entries: ReturnType<typeof changedEntries> }
  /**
   * `changed`: the board has another text than the caller saw. `same`: the change says nothing new. `private`: the new
   * text or the reason holds something that must not be public.
   */
  | { readonly ok: false; readonly code: 'changed'; readonly text: string }
  | { readonly ok: false; readonly code: 'same' | 'private' | 'report_failed' | 'write_failed' | DirectionUnavailableReason };

export interface WhiteboardStore {
  readonly read: (repositoryId: string, signal: AbortSignal) => Promise<DirectionRepositoryCache>;
  /**
   * `draft` gets the address of the report and returns the changed text. It throws `BoardEditError` for a change that
   * cannot go on the board; nothing is written then.
   */
  readonly change: (repositoryId: string, seen: string, draft: (report: string) => string, reason: BoardReason, signal: AbortSignal) => Promise<WhiteboardChange>;
  /** The board of the collector, or the newer one that this store wrote. */
  readonly latest: (repositoryId: string, collected: DirectionRepositoryCache) => DirectionRepositoryCache;
}

export interface WhiteboardStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly run_process?: DevActivityProcessRunner;
  readonly now?: () => Date;
}

/** GitHub's limit of a comment, in characters. */
const COMMENT_MAX_CHARS = 65_536;
/** Another change takes a few calls to GitHub. */
const LOCK_WAIT_MS = 60_000;

/** The report repeats old text of the board. A credential in it is taken off the board, so the report hides it. */
const withoutSecrets = (report: string) => (hasUnredactedSecret(report) ? replaceSecrets(report) : report);

/** GitHub's web editor writes CRLF, and blank lines at the end say nothing. */
export const boardLines = (text: string) => `${text.replace(/\r\n?/gu, '\n').trimEnd()}\n`;

export function createWhiteboardStore(options: WhiteboardStoreOptions): WhiteboardStore {
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;
  const now = options.now ?? (() => new Date());
  const written = new Map<string, DirectionSnapshotV1>();

  const read = async (id: string, signal: AbortSignal): Promise<DirectionRepositoryCache> => {
    const github = options.read_github(id);
    if (github === undefined) return { state: 'unavailable', reason: 'direction_pending' };
    return readDirectionBoard({ id, github, env, run, signal, now: now() });
  };

  /** The text goes through a private file: process arguments are visible to other programs and too short on Windows. */
  const send = async (method: 'POST' | 'PATCH', path: string, body: string, jq: string, signal: AbortSignal): Promise<unknown> => {
    const directory = join(operatorStateDir(env), 'whiteboard');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${randomUUID()}.json`);
    try {
      writeFileSync(file, JSON.stringify({ body }), { mode: 0o600, flag: 'wx' });
      const result = await run('gh', ['api', '--method', method, path, '--input', file, '--jq', jq], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
      return result.ok ? JSON.parse(result.stdout) : null;
    } catch {
      return null;
    } finally {
      rmSync(file, { force: true });
    }
  };

  /** `gh` prints the text of a jq string without quotes, so each filter here selects an object. */
  const comment = async (path: string, body: string, signal: AbortSignal): Promise<string | null> => {
    const answer = await send('POST', path, body, '{url: .html_url}', signal);
    return isRecord(answer) && typeof answer.url === 'string' ? answer.url : null;
  };

  const change = async (id: string, seen: string, draft: (report: string) => string, reason: BoardReason, signal: AbortSignal): Promise<WhiteboardChange> => {
    const current = await read(id, signal);
    if (current.state !== 'ready') return { ok: false, code: current.reason };
    const { issue } = current.snapshot;
    const before = boardLines(issue.body);
    if (before !== boardLines(seen)) return { ok: false, code: 'changed', text: before };
    const next = (report: string) => finishBoard(before, draft(report), { pm: WHITEBOARD_PM, checked: now(), report });
    // The first pass finds every fault before anything is public.
    const planned = next(`${issue.url}#issuecomment-${REPORT_TO_COME}`);
    const words = boardReport(before, planned, reason);
    if (words === null) return { ok: false, code: 'same' };
    const report = withoutSecrets(words);
    const known = new Set(before.split('\n'));
    const added = planned.split('\n').filter(line => !known.has(line)).join('\n');
    if ([added, reason.why, reason.affects].some(isPrivateBoardText) || hasUnredactedSecret(report) || (hasUnredactedSecret(planned) && !hasUnredactedSecret(before))) return { ok: false, code: 'private' };
    if ([...report].length > COMMENT_MAX_CHARS) throw new BoardEditError('The report of this change is longer than a comment can hold. Change less at once.');
    const [, github] = /^https:\/\/github\.com\/(.+)\/issues\/\d+$/u.exec(issue.url)!;
    const comments = `repos/${github}/issues/${issue.number}/comments`;
    const url = await comment(comments, report, signal);
    if (url === null || !url.startsWith(`${issue.url}#issuecomment-`)) return { ok: false, code: 'report_failed' };
    const text = next(url);
    // From here on an abort must not leave a report without its change.
    const settle = AbortSignal.timeout(4 * GH_TIMEOUT_MS);
    const withdraw = () => comment(comments, `The change in ${url} did not go on the whiteboard.`, settle);
    // Somebody can have changed the board while the report was on its way.
    const last = await read(id, settle);
    if (last.state !== 'ready' || last.snapshot.issue.url !== issue.url) {
      await withdraw();
      return { ok: false, code: 'write_failed' };
    }
    if (boardLines(last.snapshot.issue.body) !== before) {
      await withdraw();
      return { ok: false, code: 'changed', text: boardLines(last.snapshot.issue.body) };
    }
    const answer = await send('PATCH', `repos/${github}/issues/${issue.number}`, text, '{number, title, url: .html_url, updated_at, body: (.body // "")}', settle);
    let after: DirectionRepositoryCache;
    try {
      after = { state: 'ready', snapshot: decodeDirectionSnapshot({ ...current.snapshot, collected_at: now().toISOString(), issue: answer }) };
    } catch {
      // The edit can be on GitHub although its answer was lost.
      after = await read(id, settle);
    }
    if (after.state !== 'ready' || boardLines(after.snapshot.issue.body) !== text) {
      await withdraw();
      return { ok: false, code: 'write_failed' };
    }
    written.set(id, after.snapshot);
    return { ok: true, report: url, text, entries: changedEntries(before, text) };
  };

  return Object.freeze({
    read,
    async change(id, ...rest) {
      const github = options.read_github(id);
      if (typeof github !== 'string') return { ok: false, code: github === null ? 'github_unknown' : 'direction_pending' };
      const locks = join(operatorStateDir(env), 'whiteboard-locks', github.toLowerCase().replace('/', '__'));
      mkdirSync(locks, { recursive: true, mode: 0o700 });
      const own = realpathSync(locks);
      try {
        return await withCallerLock(own, own, () => change(id, ...rest), undefined, LOCK_WAIT_MS);
      } catch (error) {
        if (error instanceof ExclusiveLockContentionError) return { ok: false, code: 'write_failed' };
        throw error;
      }
    },
    latest(id, collected) {
      const own = written.get(id);
      return own !== undefined && collected.state === 'ready' && collected.snapshot.issue.url === own.issue.url
        && Date.parse(own.issue.updated_at) > Date.parse(collected.snapshot.issue.updated_at)
        ? { state: 'ready', snapshot: own } : collected;
    },
  } satisfies WhiteboardStore);
}
