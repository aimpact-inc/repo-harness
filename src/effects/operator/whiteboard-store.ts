// The one writer of a whiteboard in the operator and the Supervisor. A change goes into the file of this machine and is on the
// board at once. Sending it to GitHub is a step of its own, which can stop at any point and goes on with the next call: first
// the report comment, then the text of the issue. It reads GitHub again directly before it writes, so it never writes over a
// text that it has not merged. GitHub has no conditional edit, so two computers can still write at the same moment. Each one
// keeps what it sent until a later read shows that it stayed, and puts it back when an older text went over it. An edit in
// the browser in that same moment has no such keeper: GitHub has it only in the edit history of the issue.

import { randomUUID } from 'node:crypto';

import { isRecord } from '../../core/evidence/is-record';
import { decodeDirectionIssue, type DirectionChoiceInput, type DirectionUnavailableReason } from '../../core/operator/direction';
import { isPrivateBoardText } from '../../core/security/public-board-text';
import { holdsSecret } from '../../core/security/secret-patterns';
import { BoardEditError, boardReport, changedEntries, finishBoard, REPORT_TO_COME, type BoardReason } from '../../core/operator/whiteboard-edit';
import {
  addChange, boardLines, chosenText, firstBoard, isSettled, localSnapshot, localText, reportToCome, sharedSnapshot, WHITEBOARD_PM, withIssue, withoutFirst, withoutSettled, withReport, unresolvedPatch,
  type GoalFollowUp, type LocalBoardV1, type LocalChange,
} from '../../core/operator/whiteboard-local';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { ExclusiveLockContentionError } from '../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../repo-harness-home';
import { ghChildEnv, GH_TIMEOUT_MS, readBoardIssue, type DirectionRepositoryCache } from './direction-collector';
import { createGithubSubmit } from './github-write';
import { createWhiteboardFile } from './whiteboard-file';

export { boardLines, WHITEBOARD_PM };

export type WhiteboardChange =
  | { readonly ok: true; readonly id: string; readonly text: string; readonly entries: ReturnType<typeof changedEntries> }
  /**
   * `changed`: the board has another text than the caller saw. `same`: the change says nothing new. `private`: the new
   * text or the reason holds something that must not be public.
   */
  | { readonly ok: false; readonly code: 'changed'; readonly text: string }
  | { readonly ok: false; readonly code: 'same' | 'private' | DirectionUnavailableReason };

/** `sent`: GitHub has it. `waiting`: queued locally. `unknown`: a submission is unconfirmed. `off`: it is not on the board, and the owner sees its words. */
export type WhiteboardOutcome = { readonly state: 'sent'; readonly report: string } | { readonly state: 'waiting' | 'unknown'; readonly issue: string } | { readonly state: 'off' };

export interface WhiteboardStore {
  /** The board of this machine, without GitHub. Null when this machine has none yet. */
  readonly local: (repositoryId: string) => DirectionRepositoryCache | null;
  /** The board of this machine, or the first one from GitHub. */
  readonly open: (repositoryId: string, signal: AbortSignal) => Promise<DirectionRepositoryCache>;
  /** Exchanges the changes with GitHub, then gives the board of this machine, also when GitHub did not answer. */
  readonly read: (repositoryId: string, signal: AbortSignal) => Promise<DirectionRepositoryCache>;
  /** The board that GitHub has now, without the changes that still wait here. Without an answer of GitHub it is unavailable. */
  readonly confirmed: (repositoryId: string, signal: AbortSignal) => Promise<DirectionRepositoryCache>;
  /**
   * Puts a change on the board of this machine. `draft` gets the address that stands for the report and returns the changed
   * text. It throws `BoardEditError` for a change that cannot go on the board; nothing is written then.
   */
  readonly change: (repositoryId: string, seen: string, draft: (report: string) => string, reason: BoardReason, options?: { readonly goal?: boolean }) => Promise<WhiteboardChange>;
  /** The owner takes one side. False when the choice is gone. */
  readonly choose: (repositoryId: string, input: DirectionChoiceInput) => Promise<boolean>;
  readonly outcome: (repositoryId: string, changeId: string) => WhiteboardOutcome;
  /** Something of this machine still waits for GitHub or the PM. */
  readonly waits: (repositoryId: string) => boolean;
  /** Starts an exchange with GitHub and does not wait for it. */
  readonly send: (repositoryId: string) => void;
  readonly close: () => Promise<void>;
}

export interface WhiteboardStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly run_process?: DevActivityProcessRunner;
  readonly now?: () => Date;
  /** Tells the PM about a goal of the owner that GitHub has now. True when the PM took it. */
  readonly goal_landed?: (repositoryId: string, goal: GoalFollowUp) => Promise<boolean>;
}

/** GitHub's limit of a comment, in characters. */
const COMMENT_MAX_CHARS = 65_536;
/** The check for private text reads no longer text. */
const PART_MAX_CHARS = 20_000;
/** Another exchange takes a few calls to GitHub. */
const SEND_WAIT_MS = 60_000;
/** After this long without an answer and without the comment, the owner is asked. It is never sent again by itself. */
const REPORT_ASK_MS = 5 * 60_000;
/** The PM has a day to take a changed goal. Later the next message brings the board anyway. */
const FOLLOW_UP_MS = 24 * 60 * 60_000;
const COMMENT_PAGES = 20;
const COMMENT_PAGE = 100;

const markerLine = (marker: string) => `<!-- rh-change ${marker} -->`;

/** Why a change cannot become public, or null. */
function publicFault(before: string, planned: string, reason: BoardReason, report: string): 'private' | 'text_too_long' | 'report_too_long' | null {
  const known = new Set(before.split('\n'));
  const added = planned.split('\n').filter(line => !known.has(line)).join('\n');
  const parts = [added, reason.why, reason.affects];
  if (parts.some(part => [...part].length > PART_MAX_CHARS)) return 'text_too_long';
  if (parts.some(isPrivateBoardText) || holdsSecret(report) || (isPrivateBoardText(planned) && !isPrivateBoardText(before))) return 'private';
  return [...report].length > COMMENT_MAX_CHARS - 100 ? 'report_too_long' : null;
}

export function createWhiteboardStore(options: WhiteboardStoreOptions): WhiteboardStore {
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;
  const now = options.now ?? (() => new Date());
  const file = createWhiteboardFile(env);
  const submit = createGithubSubmit({ env, run });
  const closing = new AbortController();
  const running = new Map<string, Promise<DirectionUnavailableReason | null>>();
  const context = () => ({ now: now(), new_id: () => randomUUID() });

  const publicReport = (board: LocalBoardV1, change: LocalChange) => {
    const before = boardLines(board.issue.body);
    const planned = change.after.replaceAll(reportToCome(board.issue.url, change.id), `${board.issue.url}#issuecomment-${REPORT_TO_COME}`);
    const report = boardReport(before, planned, change.reason);
    return { report, fault: report === null ? null : publicFault(before, planned, change.reason, report) };
  };

  /** `gh` prints the text of a jq string without quotes, so each filter here selects an object. */
  const comment = async (board: LocalBoardV1, github: string, body: string, signal: AbortSignal): Promise<{ readonly url: string } | 'refused' | 'unknown'> => {
    const sent = await submit('POST', `repos/${github}/issues/${board.issue.number}/comments`, { body }, '{url: .html_url}', signal);
    if (sent.state !== 'done') return sent.state;
    const answer = sent.value;
    return isRecord(answer) && typeof answer.url === 'string' && answer.url.startsWith(`${board.issue.url}#issuecomment-`) ? { url: answer.url } : 'unknown';
  };

  /** The report with this marker; null when GitHub has none, undefined when that cannot be read. */
  const findReport = async (board: LocalBoardV1, github: string, { marker, posted_at }: LocalChange, signal: AbortSignal): Promise<string | null | undefined> => {
    const since = new Date(Date.parse(posted_at!) - 60 * 60_000).toISOString();
    for (let page = 1; page <= COMMENT_PAGES; page += 1) {
      const result = await run('gh', ['api', `repos/${github}/issues/${board.issue.number}/comments?since=${since}&per_page=${COMMENT_PAGE}&page=${page}`,
        '--jq', `{count: length, found: [.[] | select((.body // "") | contains("${markerLine(marker)}")) | .html_url]}`], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
      if (!result.ok) return undefined;
      let answer: unknown;
      try { answer = JSON.parse(result.stdout); } catch { return undefined; }
      if (!isRecord(answer) || typeof answer.count !== 'number' || !Array.isArray(answer.found)) return undefined;
      const url: unknown = answer.found[0];
      if (typeof url === 'string' && url.startsWith(`${board.issue.url}#issuecomment-`)) return url;
      if (answer.count < COMMENT_PAGE) return null;
    }
    return undefined;
  };

  /** Posts the report of the oldest change, or finds the one that GitHub has already. False when it has to wait. */
  const report = async (board: LocalBoardV1, github: string, change: LocalChange, text: string, signal: AbortSignal): Promise<boolean> => {
    const mark = (fields: Partial<LocalChange>) =>
      file.update(github, held => held && { ...held, pending: held.pending.map(each => (each.id === change.id ? { ...each, ...fields } : each)) });
    let url: string;
    if (change.posted_at !== null) {
      // Not there now is no proof that it will not come, so this only looks for it.
      const found = await findReport(board, github, change, signal);
      if (found === null && !change.unanswered && now().getTime() - Date.parse(change.posted_at) >= REPORT_ASK_MS) await mark({ unanswered: true });
      if (typeof found !== 'string') return false;
      url = found;
    } else {
      // The file says so first, so a stop after this line leaves a report to look for and not one to send.
      await mark({ posted_at: now().toISOString() });
      const answer = await comment(board, github, `${text}\n\n${markerLine(change.marker)}`, signal);
      if (answer === 'refused') await mark({ posted_at: null });
      if (typeof answer === 'string') return false;
      url = answer.url;
    }
    const own = url;
    await file.update(github, held => held && withReport(held, change.id, own));
    return true;
  };

  /** One exchange with GitHub. Gives the reason when GitHub did not give a board. */
  const exchange = async (id: string, github: string, signal: AbortSignal): Promise<DirectionUnavailableReason | null> => {
    const edited = new Set<string>();
    for (let fresh = false; !signal.aborted;) {
      if (!fresh) {
        const read = await readBoardIssue({ github, env, run, signal }, file.read(github)?.etag ?? null);
        const at = now().toISOString();
        if (read.state === 'unavailable') {
          const { reason } = read;
          if (reason === 'board_missing' || reason === 'board_ambiguous') await file.update(github, held => held && { ...held, gone: reason, etag: null, collected_at: at });
          return reason;
        }
        await file.update(github, held => read.state === 'same' ? held && withoutSettled({ ...held, collected_at: at }, now())
          : held === null ? firstBoard(read.issue, at, read.etag) : withIssue(held, read.issue, read.etag, context()));
      }
      fresh = false;
      const board = file.read(github);
      if (board === null) return 'direction_invalid';
      for (const url of board.withdrawn) {
        // A note whose answer was lost is not sent again: the owner has the words in any case.
        if (await comment(board, github, `The change in ${url} did not go on the whiteboard.`, signal) === 'refused') break;
        await file.update(github, held => held && { ...held, withdrawn: held.withdrawn.filter(each => each !== url) });
      }
      const change = board.pending[0];
      if (change === undefined) break;
      if (unresolvedPatch(board, change) !== null) break;
      // Each write is checked, also one that is tried again: the text in the file is what becomes public.
      const { report: text, fault } = publicReport(board, change);
      if (text === null || fault !== null) {
        await file.update(github, held => held && withoutFirst(held, fault === 'private' ? 'not_public' : 'not_fit', context()));
        fresh = true;
        continue;
      }
      if (change.report === null) {
        if (!await report(board, github, change, text, signal)) break;
        continue;
      }
      // Record the exact submission before transport. A lost answer remains unknown across reads and restarts.
      if (edited.has(change.id)) break;
      edited.add(change.id);
      const patch = { at: now().toISOString(), issue: board.issue.url, before: boardLines(board.issue.body), after: change.after };
      const marked = await file.update(github, held => held && held.pending[0]?.id === change.id && held.pending[0].after === change.after
        ? { ...held, pending: [{ ...held.pending[0], patch }, ...held.pending.slice(1)] } : null);
      if (marked?.pending[0]?.patch?.at !== patch.at || marked.pending[0].patch.after !== patch.after) break;
      const answer = await submit('PATCH', `repos/${github}/issues/${board.issue.number}`, { body: change.after }, '{number, title, url: .html_url, updated_at, body: (.body // "")}', signal);
      if (answer.state === 'refused') {
        await file.update(github, held => held && held.pending[0]?.id === change.id
          ? { ...held, pending: [{ ...held.pending[0], patch: null }, ...held.pending.slice(1)] } : null);
        break;
      }
      try {
        const issue = decodeDirectionIssue(answer.state === 'done' ? answer.value : null);
        await file.update(github, held => held && withIssue(held, issue, null, context()));
        fresh = true;
      } catch { /* the next read says what GitHub has */ }
    }
    const goal = file.read(github)?.follow_up ?? null;
    if (goal !== null && options.goal_landed !== undefined) {
      const over = now().getTime() - Date.parse(goal.at) > FOLLOW_UP_MS;
      if (over || await options.goal_landed(id, goal).catch(() => false)) await file.update(github, held => held && { ...held, follow_up: held.follow_up?.id === goal.id ? null : held.follow_up });
    }
    return signal.aborted ? 'github_unavailable' : null;
  };

  const nameOf = (id: string) => {
    const github = options.read_github(id);
    return typeof github === 'string' ? { github } : { reason: github === null ? 'github_unknown' as const : 'direction_pending' as const };
  };

  /** Two callers in one process share an exchange. */
  const sync = (id: string, signal: AbortSignal): Promise<DirectionUnavailableReason | null> => {
    const name = nameOf(id);
    if (name.github === undefined) return Promise.resolve(name.reason);
    const { github } = name;
    const own = running.get(github);
    if (own !== undefined) return own;
    const work = file.sending(github, SEND_WAIT_MS, () => exchange(id, github, AbortSignal.any([signal, closing.signal])))
      .catch((error: unknown) => {
        if (error instanceof ExclusiveLockContentionError) return 'github_unavailable' as const;
        throw error;
      }).finally(() => running.delete(github));
    running.set(github, work);
    return work;
  };

  const local = (id: string): DirectionRepositoryCache | null => {
    const { github } = nameOf(id);
    const board = github === undefined ? null : file.read(github);
    if (board === null) return null;
    return board.gone === null ? { state: 'ready', snapshot: localSnapshot(board, id) } : { state: 'unavailable', reason: board.gone };
  };
  const after = (id: string, reason: DirectionUnavailableReason | null): DirectionRepositoryCache => local(id) ?? { state: 'unavailable', reason: reason ?? 'direction_pending' };

  return Object.freeze({
    local,
    open: async (id: string, signal: AbortSignal) => local(id) ?? after(id, await sync(id, signal)),
    read: async (id: string, signal: AbortSignal) => after(id, await sync(id, signal)),
    confirmed: async (id: string, signal: AbortSignal) => {
      const reason = await sync(id, signal);
      if (reason !== null) return { state: 'unavailable', reason };
      const { github } = nameOf(id);
      const board = github === undefined ? null : file.read(github);
      if (board === null) return { state: 'unavailable', reason: 'direction_pending' };
      return board.gone === null ? { state: 'ready', snapshot: sharedSnapshot(board, id) } : { state: 'unavailable', reason: board.gone };
    },
    async change(id, seen, draft, reason, { goal = false } = {}) {
      const name = nameOf(id);
      if (name.github === undefined) return { ok: false, code: name.reason };
      let result: WhiteboardChange = { ok: false, code: 'direction_pending' };
      await file.update(name.github, (board) => {
        if (board === null) return null;
        if (board.gone !== null) {
          result = { ok: false, code: board.gone };
          return null;
        }
        const before = localText(board);
        if (before !== boardLines(seen)) {
          result = { ok: false, code: 'changed', text: before };
          return null;
        }
        const changeId = randomUUID();
        const stand = reportToCome(board.issue.url, changeId);
        const after = finishBoard(before, draft(stand), { pm: WHITEBOARD_PM, checked: now(), report: stand });
        const change: LocalChange = { id: changeId, at: now().toISOString(), reason, after, marker: randomUUID(), posted_at: null, report: null, patch: null, unanswered: false, again: 0, goal };
        const { report: words, fault } = publicReport({ ...board, issue: { ...board.issue, body: before } }, change);
        if (words === null || fault === 'private') {
          result = { ok: false, code: words === null ? 'same' : 'private' };
          return null;
        }
        if (fault === 'text_too_long') throw new BoardEditError('This change has more text than the check for private text reads. Change less at once.');
        if (fault === 'report_too_long') throw new BoardEditError('The report of this change is longer than a comment can hold. Change less at once.');
        result = { ok: true, id: changeId, text: after, entries: changedEntries(before, after) };
        return addChange(board, change);
      });
      return result;
    },
    async choose(id, { choice: choiceId, keep }) {
      const { github } = nameOf(id);
      if (github === undefined) return false;
      let found = false;
      await file.update(github, (board) => {
        if (board?.pending[0]?.id === choiceId && board.pending[0].unanswered && unresolvedPatch(board, board.pending[0]) === null && keep === 'mine') {
          found = true;
          return { ...board, pending: board.pending.map((each, at) => (at === 0 ? { ...each, posted_at: null, unanswered: false } : each)) };
        }
        const choice = board?.choices.find(each => each.id === choiceId);
        if (!board || choice === undefined) return null;
        found = true;
        const rest = { ...board, choices: board.choices.filter(each => each.id !== choiceId) };
        // Words that cannot be public, or that have no place any more, can only leave.
        if (keep === 'theirs' || choice.kind !== 'both_changed') return rest;
        const before = localText(board);
        const changeId = randomUUID();
        const stand = reportToCome(board.issue.url, changeId);
        const after = finishBoard(before, chosenText(board, choice, changeId), { pm: WHITEBOARD_PM, checked: now(), report: stand });
        const reason: BoardReason = { why: 'Two versions of this existed, and the owner chose this one.', decided_by: 'owner', affects: 'nothing' };
        const change: LocalChange = { id: changeId, at: now().toISOString(), reason, after, marker: randomUUID(), posted_at: null, report: null, patch: null, unanswered: false, again: 0, goal: choice.key === 'goal' };
        return publicReport({ ...board, issue: { ...board.issue, body: before } }, change).report === null ? rest : addChange(rest, change);
      });
      return found;
    },
    outcome(id, changeId) {
      const { github } = nameOf(id);
      const board = github === undefined ? null : file.read(github);
      const pending = board?.pending.find(each => each.id === changeId);
      if (board && pending && (unresolvedPatch(board, pending) !== null || (pending.posted_at !== null && pending.report === null))) return { state: 'unknown', issue: board.issue.url };
      const landed = board?.landed.find(each => each.id === changeId);
      if (landed !== undefined) return { state: 'sent', report: landed.report };
      return board?.pending.some(each => each.id === changeId) ? { state: 'waiting', issue: board.issue.url } : { state: 'off' };
    },
    waits(id) {
      const { github } = nameOf(id);
      const board = github === undefined ? null : file.read(github);
      return board !== null && board.gone === null && !isSettled(board, now());
    },
    send: (id: string) => void sync(id, closing.signal).catch(() => {}),
    close: async () => {
      closing.abort();
      await Promise.allSettled([...running.values()]);
    },
  } satisfies WhiteboardStore);
}
