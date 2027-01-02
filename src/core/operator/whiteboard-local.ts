// The whiteboard as this machine keeps it: the last text of GitHub, and the changes made here that GitHub does not have yet,
// oldest first. The page and the PM read the text after all of them. When GitHub has another text, the changes go on top of
// it again. What cannot go on top is kept as a choice for the owner, so neither side is lost in silence.

import { decodeReaders } from '../evidence/decode-readers';
import { goalFingerprint } from '../board/pm-goal-input';
import { DIRECTION_LOCAL_CHOICE_KINDS, decodeDirectionIssue, type DirectionChoiceV1, type DirectionIssue, type DirectionSnapshotV1, OPERATOR_DIRECTION_KIND } from './direction';
import { readBoardText } from './whiteboard';
import { BoardEditError, finishBoard, lineDifferences, type BoardReason } from './whiteboard-edit';
import { changedUnits, mergeBoards, placeUnit, unitText, unitWords, type BoardClash } from './whiteboard-merge';

/** The name of the PM that the first line of the board gets. */
export const WHITEBOARD_PM = 'PM chat (rh app)';
export const LOCAL_BOARD_KIND = 'whiteboard_local' as const;
const LANDED_KEPT = 20;
/** A writer reads the board directly before it writes, and a call ends after 30 s. An older text in this time is no decision. */
const SENT_NEAR_MS = 90_000;
/** A call without an answer can still arrive much later, so a change that went away in this time is shown to the owner. */
const SENT_KEPT_MS = 24 * 60 * 60_000;
const SENT_KEPT = 50;
const MAX_AGAIN = 2;

/** GitHub's web editor writes CRLF, and blank lines at the end say nothing. */
export const boardLines = (text: string) => `${text.replace(/\r\n?/gu, '\n').trimEnd()}\n`;

export interface LocalChange {
  readonly id: string;
  readonly at: string;
  readonly reason: BoardReason;
  /** The whole board after this change, on top of the change before it. */
  readonly after: string;
  /** Names the report comment, so that a comment whose answer was lost is found again. */
  readonly marker: string;
  /** When the report was sent the last time; null before the first. */
  readonly posted_at: string | null;
  readonly report: string | null;
  /** Before any body submission, persist its exact source, target and time. An unanswered submission cannot be replayed. */
  readonly patch?: { readonly at: string; readonly issue: string; readonly before: string; readonly after: string } | null;
  /** GitHub did not say whether it has the report, and does not show it. Only the owner sends it again. */
  readonly unanswered: boolean;
  /** How often it went on the board again after another computer wrote over it. */
  readonly again: number;
  /** The owner changed the goal, and the PM compares the entries with it once GitHub has it. */
  readonly goal: boolean;
}

/**
 * A change that GitHub took, until a later read shows that it stayed. GitHub has no conditional edit: another computer that
 * read the board just before can write its older text over it.
 */
export interface SentChange {
  readonly change: LocalChange;
  /** What it changed: the words of this machine, and the ones before them. */
  readonly units: readonly (BoardClash & { readonly before: string | null })[];
  readonly at: string;
  /** GitHub's own time of the write. */
  readonly updated_at: string;
}

/** One unit of a change that is not on the board, in the words of this machine. */
export interface LocalChoice extends BoardClash {
  readonly id: string;
  readonly kind: DirectionChoiceV1['kind'];
}

export interface GoalFollowUp {
  readonly id: string;
  readonly at: string;
  readonly board_issue: number;
  readonly report: string;
  readonly goal_sha256: string;
}

export interface LocalBoardV1 {
  readonly protocol: 1;
  readonly kind: typeof LOCAL_BOARD_KIND;
  /** The tag of the last read, which lets GitHub answer "the same" without a charge. */
  readonly etag: string | null;
  /** When GitHub answered last. */
  readonly collected_at: string;
  readonly issue: DirectionIssue;
  /** GitHub answered that there is no board, or more than one. */
  readonly gone: 'board_missing' | 'board_ambiguous' | null;
  readonly pending: readonly LocalChange[];
  readonly choices: readonly LocalChoice[];
  readonly sent: readonly SentChange[];
  /** The last changes that GitHub has, with their reports. */
  readonly landed: readonly { readonly id: string; readonly report: string }[];
  readonly follow_up: GoalFollowUp | null;
  /** Reports whose change did not go on the board, and the comment that says so is still to come. */
  readonly withdrawn: readonly string[];
}

/** Stands for the address of a report that is not posted yet. It opens the issue. */
export const reportToCome = (issueUrl: string, changeId: string) => `${issueUrl}#rh-change-${changeId}`;

export const localText = (board: LocalBoardV1): string => board.pending.at(-1)?.after ?? boardLines(board.issue.body);

export const firstBoard = (issue: DirectionIssue, collected_at: string, etag: string | null): LocalBoardV1 =>
  ({ protocol: 1, kind: LOCAL_BOARD_KIND, etag, collected_at, issue, gone: null, pending: [], choices: [], sent: [], landed: [], follow_up: null, withdrawn: [] });

/** Nothing waits for GitHub, the PM or a comment, and no other computer can be in the middle of a write. */
export const isSettled = (board: LocalBoardV1, now: Date) => board.pending.length === 0 && !board.sent.some((each) => now.getTime() - Date.parse(each.at) < SENT_NEAR_MS) && board.follow_up === null && board.withdrawn.length === 0;

const withChoices = (choices: readonly LocalChoice[], clashes: readonly BoardClash[], kind: LocalChoice['kind'], id: () => string): LocalChoice[] => {
  const keys = new Set(clashes.map(({ key }) => key));
  return [...choices.filter((each) => each.kind !== kind || !keys.has(each.key)), ...clashes.map((clash) => ({ ...clash, id: id(), kind }))];
};

const asClash = ({ key, section, mine }: BoardClash): BoardClash => ({ key, section, mine });

/** A new change. The writer saw both sides of a choice that it changes, so the choice is made. */
export function addChange(board: LocalBoardV1, change: LocalChange): LocalBoardV1 {
  const keys = new Set(changedUnits(localText(board), change.after).map(({ key }) => key));
  return { ...board, pending: [...board.pending, change], choices: board.choices.filter((each) => !keys.has(each.key)) };
}

/** Old pending records with an accepted report do not tell whether a body submission occurred. Preserve them conservatively. */
export function unresolvedPatch(board: LocalBoardV1, change: LocalChange): NonNullable<LocalChange['patch']> | null {
  return change.patch === undefined && change.report !== null
    ? { at: change.at, issue: board.issue.url, before: boardLines(board.issue.body), after: change.after }
    : change.patch ?? null;
}

/** The report and the body-not-yet-submitted fact are stored together. A pre-marker record with no report has not reached its body submission. */
export function withReport(board: LocalBoardV1, changeId: string, report: string): LocalBoardV1 {
  const stand = reportToCome(board.issue.url, changeId);
  return {
    ...board,
    pending: board.pending.map((each) => ({ ...each, after: each.after.replaceAll(stand, report), ...(each.id === changeId ? { report, ...(each.report === null && each.patch === undefined ? { patch: null } : {}) } : {}) })),
    choices: board.choices.map((each) => ({ ...each, mine: each.mine?.replaceAll(stand, report) ?? null })),
  };
}

/** Without the changes that stayed long enough. Call it only when GitHub has the same text. */
export const withoutSettled = (board: LocalBoardV1, now: Date): LocalBoardV1 =>
  ({ ...board, sent: board.sent.filter((each) => now.getTime() - Date.parse(each.at) < SENT_KEPT_MS) });

export interface RebaseContext {
  readonly now: Date;
  readonly new_id: () => string;
}

/** The changes of this machine on top of another text of GitHub. A change that GitHub has now leaves the list. */
export function withIssue(board: LocalBoardV1, issue: DirectionIssue, etag: string | null, { now, new_id }: RebaseContext): LocalBoardV1 {
  const collected_at = now.toISOString();
  // GitHub can give an older text for a moment after a write.
  if (issue.number === board.issue.number && Date.parse(issue.updated_at) < Date.parse(board.issue.updated_at)) return board;
  // An unanswered body write may still arrive after any local timeout. A changed or absent current body is not proof of refusal.
  const first = board.pending[0];
  const patch = first === undefined ? null : unresolvedPatch(board, first);
  if (patch !== null && first !== undefined) {
    const same = patch.issue === issue.url && boardLines(patch.after) === boardLines(issue.body);
    if (!same) return { ...board, issue, etag, collected_at, gone: null, pending: [{ ...first, patch }, ...board.pending.slice(1)] };
    // Exact submitted text includes its unique report. Only this observation settles the original operation.
    board = { ...board, issue: { ...board.issue, body: patch.before }, pending: [{ ...first, after: patch.after, patch: null }, ...board.pending.slice(1)] };
  }
  let old = boardLines(board.issue.body);
  let text = boardLines(issue.body);
  let choices: readonly LocalChoice[] = board.choices;
  let follow_up = board.follow_up;
  const pending: LocalChange[] = [];
  const landed = [...board.landed];
  const withdrawn = [...board.withdrawn];
  let sent: SentChange[] = [];
  for (const each of issue.number === board.issue.number ? board.sent : []) {
    const { change, units } = each;
    const near = Date.parse(issue.updated_at) - Date.parse(each.updated_at) <= SENT_NEAR_MS;
    // A newer change of this machine that says what GitHub has now is the reason itself.
    const own = (key: string) => board.pending.some(({ after }) => unitText(after, key) === unitText(text, key) && unitText(boardLines(board.issue.body), key) !== unitText(after, key));
    const gone = units.filter(({ key, mine }) => unitText(text, key) !== mine && !own(key));
    const back = gone.filter(({ key, before }) => unitText(text, key) === before);
    const other = gone.filter((unit) => !back.includes(unit));
    // Another value later is an edit that somebody made on top. In the same moment it can come from a writer that did not see these.
    const clashes = near ? other : [];
    if (back.length > 0 && near && change.again < MAX_AGAIN) {
      // Exactly the words before this change, directly after it: an older text went over it.
      try {
        const after = finishBoard(text, back.reduce(placeUnit, text), { pm: WHITEBOARD_PM, checked: now, report: change.report! });
        pending.push({ ...change, after, patch: null, again: change.again + 1 });
        text = after;
      } catch (error) {
        if (!(error instanceof BoardEditError)) throw error;
        choices = withChoices(choices, back.map(asClash), 'not_fit', new_id);
      }
    } else clashes.push(...back);
    choices = withChoices(choices, clashes.map(asClash), 'both_changed', new_id);
    const kept = units.filter((unit) => !gone.includes(unit));
    if (kept.length > 0 && now.getTime() - Date.parse(each.at) < SENT_KEPT_MS) sent.push({ ...each, units: kept });
  }
  for (const change of board.pending) {
    if (old === text) {
      pending.push(change);
      old = text = change.after;
      continue;
    }
    const before = old;
    const merged = mergeBoards(old, change.after, text);
    old = change.after;
    choices = withChoices(choices, merged.clashes, 'both_changed', new_id);
    const left = lineDifferences(text, merged.text).length > 0;
    if (!left && merged.clashes.length === 0) {
      // GitHub says all of it. Without a report somebody else wrote the same words.
      if (change.report === null) continue;
      const units = changedUnits(before, change.after).map((unit) => ({ ...unit, before: unitText(before, unit.key) }));
      // The words of the newer change are the ones that have to stay.
      sent = sent.map((each) => ({ ...each, units: each.units.filter(({ key }) => !units.some((unit) => unit.key === key)) })).filter((each) => each.units.length > 0);
      sent.push({ change: { ...change, after: '' }, units, at: collected_at, updated_at: issue.updated_at });
      if (change.again > 0) continue;
      landed.push({ id: change.id, report: change.report });
      if (change.goal) {
        follow_up = { id: change.id, at: collected_at, board_issue: issue.number, report: change.report, goal_sha256: goalFingerprint(readBoardText(text).goal.sentence) };
      }
      continue;
    }
    // A report names the exact change, so a smaller change gets its own.
    const again = merged.clashes.length > 0 && change.report !== null;
    if (again) withdrawn.push(change.report!);
    if (!left) continue;
    const stand = reportToCome(issue.url, change.id);
    const draft = again ? merged.text.replaceAll(change.report!, stand) : merged.text;
    const report = again ? null : change.report;
    try {
      const after = finishBoard(text, draft, { pm: WHITEBOARD_PM, checked: now, report: report ?? stand });
      pending.push({ ...change, after, report, ...(again ? { marker: new_id(), posted_at: null, unanswered: false } : {}) });
      text = after;
    } catch (error) {
      if (!(error instanceof BoardEditError)) throw error;
      choices = withChoices(choices, changedUnits(text, merged.text), 'not_fit', new_id);
      if (report !== null) withdrawn.push(report);
    }
  }
  // A choice between two equal texts is none.
  const open = choices.filter((each) => each.kind !== 'both_changed' || unitText(text, each.key) !== each.mine);
  return { ...board, etag, collected_at, issue, gone: null, pending, choices: open, sent: sent.slice(-SENT_KEPT), landed: landed.slice(-LANDED_KEPT), follow_up, withdrawn };
}

/** Takes the oldest change off the board, because GitHub cannot have it. The owner still sees its words. */
export function withoutFirst(board: LocalBoardV1, kind: 'not_public' | 'not_fit', context: RebaseContext): LocalBoardV1 {
  const [first, ...rest] = board.pending;
  if (first === undefined) return board;
  const before = boardLines(board.issue.body);
  const choices = withChoices(board.choices, changedUnits(before, first.after), kind, context.new_id);
  // The changes after it stand on its text, so they go on top of the text before it again.
  let old = first.after;
  let text = before;
  const pending: LocalChange[] = [];
  let kept: readonly LocalChoice[] = choices;
  for (const change of rest) {
    const merged = mergeBoards(old, change.after, text);
    old = change.after;
    kept = withChoices(kept, merged.clashes, 'both_changed', context.new_id);
    if (lineDifferences(text, merged.text).length === 0) continue;
    try {
      const after = finishBoard(text, merged.text, { pm: WHITEBOARD_PM, checked: context.now, report: change.report ?? reportToCome(board.issue.url, change.id) });
      pending.push({ ...change, after });
      text = after;
    } catch (error) {
      if (!(error instanceof BoardEditError)) throw error;
      kept = withChoices(kept, changedUnits(text, merged.text), 'not_fit', context.new_id);
    }
  }
  return { ...board, pending, choices: kept, withdrawn: first.report === null ? board.withdrawn : [...board.withdrawn, first.report] };
}

/** The board text with the words of this machine in the place that a choice is about. */
export function chosenText(board: LocalBoardV1, choice: LocalChoice, changeId: string): string {
  const stands = new RegExp(`${board.issue.url.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}#rh-change-[0-9a-f-]{36}`, 'gu');
  const waiting = new Set(board.pending.map(({ id }) => reportToCome(board.issue.url, id)));
  const mine = choice.mine?.replace(stands, (stand) => (waiting.has(stand) ? stand : reportToCome(board.issue.url, changeId))) ?? null;
  return placeUnit(localText(board), { ...choice, mine });
}

/** What GitHub has, without the changes that wait here. */
export const sharedSnapshot = (board: LocalBoardV1, repositoryId: string): DirectionSnapshotV1 => localSnapshot({ ...board, pending: [], choices: [] }, repositoryId);

/** What the page and the PM read. */
export function localSnapshot(board: LocalBoardV1, repositoryId: string): DirectionSnapshotV1 {
  const text = localText(board);
  const last = board.pending.at(-1);
  const choices = board.choices.map((choice): DirectionChoiceV1 => {
    const other = choice.kind === 'both_changed' ? unitText(text, choice.key) : null;
    return {
      id: choice.id, kind: choice.kind, unit: choice.key.replace(/:.*$/u, ''),
      mine: choice.mine === null ? null : unitWords(choice.key, choice.mine), theirs: other === null ? null : unitWords(choice.key, other),
    };
  });
  const [first] = board.pending;
  const patch = first === undefined ? null : unresolvedPatch(board, first);
  if (patch !== null && first !== undefined) {
    const [unit] = changedUnits(patch.before, patch.after);
    choices.push({ id: first.id, kind: 'body_not_answered', unit: unit?.key.replace(/:.*$/u, '') ?? 'words', mine: unit?.mine == null ? null : unitWords(unit.key, unit.mine), theirs: null });
  } else if (first?.unanswered) {
    const [unit] = changedUnits(boardLines(board.issue.body), first.after);
    if (unit !== undefined) choices.push({ id: first.id, kind: 'not_answered', unit: unit.key.replace(/:.*$/u, ''), mine: unit.mine === null ? null : unitWords(unit.key, unit.mine), theirs: null });
  }
  return {
    protocol: 1, kind: OPERATOR_DIRECTION_KIND, repository_id: repositoryId, collected_at: board.collected_at,
    issue: last === undefined ? board.issue : { ...board.issue, body: text, updated_at: last.at },
    ...(board.pending.length === 0 && choices.length === 0 ? {} : { local: { waiting: board.pending.length, choices } }),
  };
}

const fail = (what: string): never => { throw new Error(`local whiteboard invalid: ${what}`); };
const { obj, array, match, oneOf, nullable, bool, count } = decodeReaders(fail);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const REPORT = /^https:\/\/github\.com\/[^\s#]+\/issues\/\d+#issuecomment-\d+$/u;
const text = (value: unknown, what: string): string => (typeof value === 'string' ? value : fail(what));

function decodeChange(value: unknown): void {
  const hasPatch = typeof value === 'object' && value !== null && 'patch' in value;
  const change = obj(value, ['id', 'at', 'reason', 'after', 'marker', 'posted_at', 'report', 'unanswered', 'again', 'goal', ...(hasPatch ? ['patch'] : [])], 'change');
  if (hasPatch) nullable(change.patch, (value) => {
    const patch = obj(value, ['at', 'issue', 'before', 'after'], 'patch');
    match(patch.at, TIME, 'patch at');
    match(patch.issue, /^https:\/\/github\.com\/[^\s#]+\/issues\/\d+$/u, 'patch issue');
    text(patch.before, 'patch before'); text(patch.after, 'patch after');
  });
  match(change.id, UUID, 'change id');
  match(change.marker, UUID, 'marker');
  match(change.at, TIME, 'at');
  nullable(change.posted_at, (at) => match(at, TIME, 'posted_at'));
  nullable(change.report, (url) => match(url, REPORT, 'report'));
  bool(change.goal, 'goal');
  bool(change.unanswered, 'unanswered');
  count(change.again, 'again');
  text(change.after, 'after');
  const reason = obj(change.reason, ['why', 'decided_by', 'affects'], 'reason');
  text(reason.why, 'why');
  text(reason.affects, 'affects');
  oneOf(reason.decided_by, ['owner', 'pm'], 'decided_by');
}

export function decodeLocalBoard(value: unknown): LocalBoardV1 {
  const board = obj(value, ['protocol', 'kind', 'etag', 'collected_at', 'issue', 'gone', 'pending', 'choices', 'sent', 'landed', 'follow_up', 'withdrawn'], 'board');
  if (board.protocol !== 1 || board.kind !== LOCAL_BOARD_KIND) fail('protocol');
  nullable(board.etag, (tag) => text(tag, 'etag'));
  match(board.collected_at, TIME, 'collected_at');
  decodeDirectionIssue(board.issue);
  nullable(board.gone, (gone) => oneOf(gone, ['board_missing', 'board_ambiguous'], 'gone'));
  array(board.pending, 'pending').forEach(decodeChange);
  for (const each of array(board.sent, 'sent')) {
    const sent = obj(each, ['change', 'units', 'at', 'updated_at'], 'sent change');
    decodeChange(sent.change);
    match(sent.at, TIME, 'sent at');
    match(sent.updated_at, TIME, 'sent updated_at');
    for (const value of array(sent.units, 'units')) {
      const unit = obj(value, ['key', 'section', 'mine', 'before'], 'unit');
      text(unit.key, 'unit key');
      for (const words of [unit.section, unit.mine, unit.before]) nullable(words, (own) => text(own, 'unit words'));
    }
  }
  for (const each of array(board.choices, 'choices')) {
    const choice = obj(each, ['id', 'kind', 'key', 'section', 'mine'], 'choice');
    match(choice.id, UUID, 'choice id');
    oneOf(choice.kind, DIRECTION_LOCAL_CHOICE_KINDS, 'choice kind');
    text(choice.key, 'key');
    nullable(choice.section, (section) => text(section, 'section'));
    nullable(choice.mine, (mine) => text(mine, 'mine'));
  }
  for (const each of array(board.landed, 'landed')) {
    const landed = obj(each, ['id', 'report'], 'landed change');
    match(landed.id, UUID, 'landed id');
    match(landed.report, REPORT, 'landed report');
  }
  nullable(board.follow_up, (value) => {
    const own = obj(value, ['id', 'at', 'board_issue', 'report', 'goal_sha256'], 'follow_up');
    match(own.id, UUID, 'follow_up id');
    match(own.at, TIME, 'follow_up at');
    match(own.report, REPORT, 'follow_up report');
    text(own.goal_sha256, 'goal_sha256');
  });
  array(board.withdrawn, 'withdrawn').forEach((url) => match(url, REPORT, 'withdrawn'));
  return value as LocalBoardV1;
}
