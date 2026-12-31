/**
 * The work that the PM starts from the whiteboard page. The turns of the
 * conversation hold what the PM did, so they are the only record: what is still
 * in work, which worker must confirm a change and which news the PM has not had
 * all follow from them and from the board of the parent issue.
 */
import type { BoardV1 } from '../board/board-contract';
import { seatTurnState } from '../board/seats-dispatch/desk';
import { isReviewSeat, isWorkerSeat } from '../board/seats-settings';
import { field, protocolComments, type BoardCommentPageV1 } from '../board/source';
import type { PmChatTurnV1 } from './pm-chat';
import { SCOPE_CHANGE_HEADER } from '../board/seats-dispatch/dispatch-input';

/** A statement of an instruction, with the page that it comes from. */
export interface PmStatement {
  readonly text: string;
  readonly source: string;
}

export interface PmInstruction {
  readonly goal: PmStatement;
  readonly limits: readonly PmStatement[];
  readonly done_when: readonly PmStatement[];
  readonly modules: readonly string[];
}

const statement = ({ text, source }: PmStatement) => `${text} ([source](${source}))`;
const list = (title: string, rows: readonly string[]) => (rows.length === 0 ? [] : ['', `${title}:`, ...rows.map(row => `- ${row}`)]);

/** The comment on the issue. The dispatch gives the worker the comments of its issue, so it reads this one first. */
export const renderInstruction = ({ goal, limits, done_when: done, modules }: PmInstruction): string =>
  ['**Instruction from the PM**', '', `Goal: ${statement(goal)}`, ...list('Limits', limits.map(statement)), ...list('Done when', done.map(statement)), ...list('Modules', modules)].join('\n');

const quote = (text: string) => text.split('\n').map(line => `> ${line}`.trimEnd());

/** The report of a change of an issue, in the form that rh reads for a scope change. It keeps the old words. */
export function renderIssueChange(input: { readonly edits: readonly { readonly old_text: string; readonly new_text: string }[]; readonly why: string; readonly affects: readonly number[] }): string {
  return [
    SCOPE_CHANGE_HEADER, 'Re: coordinator decision', 'Changed: the body of this issue; the old and the new words are below',
    `Why: ${input.why}`, `Affects: ${input.affects.map(number => `#${number}`).join(', ')}`,
    ...input.edits.flatMap(edit => ['', 'Old:', ...quote(edit.old_text), '', 'New:', ...quote(edit.new_text)]),
  ].join('\n');
}

const CONFIRMED_HEADER = `${SCOPE_CHANGE_HEADER} confirmed`;

/** What a worker gets in its terminal. It carries no words of an issue, only where to read them. */
export const changeNotice = (issue: number, changed: number, url: string): string =>
  `The PM wrote on issue #${changed}: ${url} Read it before you go on. Then post a comment on issue #${issue} with these two lines, so that the PM knows that you have it:\n${CONFIRMED_HEADER}\nRe: ${url}`;

export const changeConfirmation = (page: BoardCommentPageV1, url: string) =>
  protocolComments(page, CONFIRMED_HEADER).find(comment => field(comment.body, 'Re') === url);

export const confirmsChange = (page: BoardCommentPageV1, url: string): boolean =>
  changeConfirmation(page, url) !== undefined;

type Turns = readonly PmChatTurnV1[];
/** A line of news that broke off with its turn is told again, but not for ever. */
const NEWS_ATTEMPTS = 3;

/** The lines that the PM has not had since the turn `from`. */
export function untold(turns: Turns, lines: readonly string[], from = 0): readonly string[] {
  const news = turns.slice(from).filter(turn => turn.source === 'work');
  return lines.filter((line) => {
    const had = news.filter(turn => turn.prompt.split('\n').includes(line));
    return had.length < NEWS_ATTEMPTS && had.every(turn => turn.state === 'failed');
  });
}

export interface TrackedIssue {
  readonly issue: number;
  readonly parent: number;
  /** The instruction of its dispatch. */
  readonly url: string;
  /** The index of the turn that dispatched it. */
  readonly turn: number;
  readonly at: string;
}

const closedLine = (issue: number) => `Issue #${issue} is closed.`;

/** The issues that the PM dispatched and that are neither stopped, merged nor known to be closed. */
export function trackedIssues(turns: Turns): readonly TrackedIssue[] {
  const tracked = new Map<number, TrackedIssue>();
  turns.forEach((turn, index) => {
    if (turn.source === 'work' && turn.state !== 'failed') {
      for (const issue of [...tracked.keys()]) if (turn.prompt.split('\n').includes(closedLine(issue))) tracked.delete(issue);
    }
    for (const action of turn.actions ?? []) {
      if (action.kind === 'dispatched' && action.parent !== null) tracked.set(action.number, { issue: action.number, parent: action.parent, url: action.url, turn: index, at: turn.at });
      else if (action.kind === 'stopped') tracked.delete(action.number);
      else if (action.kind === 'merged') for (const issue of action.issues) tracked.delete(issue);
    }
  });
  return [...tracked.values()];
}

/** A worker needs time to open its terminal and to appear on the board. */
const START_MS = 10 * 60_000;

/** The live terminals of the workers of one issue. One can outlive its agent as an open shell. */
export const workerTerminals = (board: BoardV1, issue: number): readonly string[] =>
  (board.execution.status === 'observed' ? board.execution.terminals : [])
    .filter(each => each.state === 'live' && each.seat_status === 'observed' && isWorkerSeat(each.seat) && each.issue === issue).map(each => each.address);

/**
 * What the board says about one tracked issue that needs the PM. A state that the worker goes on from is no news.
 * `ended` holds the terminals whose agent is gone.
 */
export function issueNews(board: BoardV1, { issue, at }: TrackedIssue, ended: ReadonlySet<string>): readonly string[] {
  const item = board.items.find(each => each.number === issue);
  if (item === undefined) return [];
  if (item.state === 'closed') return [closedLine(issue)];
  const lines: string[] = [];
  const terminals = board.execution.status === 'observed' ? board.execution.terminals.filter(each => each.state === 'live') : null;
  const prs = board.pull_requests.filter(pr => item.pull_requests.includes(pr.number) && pr.state !== 'closed');
  for (const pr of prs) {
    const name = `Pull request #${pr.number} of issue #${issue}`;
    if (pr.state === 'merged') { lines.push(`${name} is merged.`); continue; }
    if (pr.open_questions.status === 'observed') lines.push(...pr.open_questions.questions.map(({ url }) => `A question to you on ${name.toLowerCase()}: ${url}`));
    if (pr.is_draft) continue;
    const head = pr.head_sha.slice(0, 9);
    // A review terminal stays open after its result is on the pull request.
    const records = pr.review_records;
    const recorded = (seat: string) => records.status === 'observed' && records.head[seat === 'reviewer' ? 'reviewer' : 'gatekeeper'];
    const reviewed = (terminals ?? []).flatMap(each => (each.seat_status === 'observed' && isReviewSeat(each.seat) && each.pr === pr.number && seatTurnState(each.status) === 'over' && !recorded(each.seat)
      ? [`${name}, head ${head}: the ${each.seat} in terminal ${each.address} has finished and its result is not collected.`] : []));
    if (pr.review_fail !== null) lines.push(`${name}, head ${head}: the review found problems: ${pr.review_fail.url}`);
    lines.push(...reviewed);
    if (pr.review_fail === null && reviewed.length === 0 && pr.required_check.status === 'success') lines.push(`${name}, head ${head}: the checks are green and it is ${pr.acceptance.status === 'accepted' ? 'accepted' : 'not accepted yet'}.`);
  }
  if (item.open_questions.status === 'observed') lines.push(...item.open_questions.questions.map(({ url }) => `A question to you on issue #${issue}: ${url}`));
  if (item.claim_status.status_kind === 'observed' && item.claim_status.status.startsWith('blocked')) lines.push(`The worker of issue #${issue} is blocked: ${item.claim_status.url}`);
  const working = terminals === null || workerTerminals(board, issue).some(address => !ended.has(address));
  if (prs.length === 0 && !working && Date.parse(board.observed_at) - Date.parse(at) > START_MS) lines.push(`The worker of issue #${issue} has ended without a pull request.`);
  return lines;
}

export interface OpenChange {
  /** The issue whose worker was told. */
  readonly issue: number;
  readonly url: string;
  readonly turn: number;
  readonly at: string;
}

const CONFIRM_MS = 30 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const confirmedLine = ({ issue, url }: OpenChange) => `The worker of issue #${issue} confirmed the change ${url}`;

/** The changes that a worker was told of and has not confirmed, as far as the PM knows. */
export function openChanges(turns: Turns, now: number): readonly OpenChange[] {
  const over = (issue: number, from: number) => turns.slice(from).some(turn => (turn.actions ?? []).some(({ kind, number, issues }) => (kind === 'stopped' && number === issue) || (kind === 'merged' && issues.includes(issue))));
  return turns.flatMap((turn, index) => (now - Date.parse(turn.at) > GIVE_UP_MS ? [] : (turn.actions ?? []).filter(action => action.kind === 'issue_changed')
    .flatMap(action => action.issues.filter(issue => !over(issue, index)).map(issue => ({ issue, url: action.url, turn: index, at: turn.at })))))
    .filter(change => untold(turns, [confirmedLine(change)], change.turn).length > 0);
}

/** No answer is news of its own, never a confirmation. */
export function changeNews(change: OpenChange, confirmed: boolean, now: number): readonly string[] {
  if (confirmed) return [confirmedLine(change)];
  return now - Date.parse(change.at) > CONFIRM_MS ? [`The worker of issue #${change.issue} has not confirmed the change ${change.url}`] : [];
}
