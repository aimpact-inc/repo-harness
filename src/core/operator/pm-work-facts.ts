import type { BoardV1 } from '../board/board-contract';
import type { BoardSeatsV1 } from '../board/board-snapshot/parents';
import { issueClaim, protocolComments, type BoardCommentPageV1 } from '../board/source';
import { parseScopeChangeComment, SCOPE_CHANGE_HEADER } from '../board/seats-dispatch/dispatch-input';
import { changeConfirmation } from './pm-dispatch';

export interface ProjectWorkFacts {
  readonly repository: string;
  readonly seats: BoardSeatsV1 | null;
  readonly boards: readonly { readonly number: number; readonly value: BoardV1 | null }[] | null;
  readonly more_boards: boolean;
  readonly comments: ReadonlyMap<number, BoardCommentPageV1 | null>;
  readonly more_comments: boolean;
}

const ROWS = 40;
const section = (title: string, rows: readonly string[], empty: string) =>
  [title + ':', ...(rows.length === 0 ? [empty] : rows.slice(0, ROWS)), ...(rows.length > ROWS ? ['- ' + (rows.length - ROWS) + ' more not shown'] : [])].join('\n');

export const isProjectCommentUrl = (repository: string, issue: number, url: string): boolean => {
  const found = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9][0-9]*)#issuecomment-([1-9][0-9]*)$/u.exec(url);
  return found !== null && found[1]!.toLowerCase() === repository.toLowerCase() && found[2] === String(issue);
};

/** Observations only; no project-state decision comes from an earlier turn. */
export function projectWorkText(facts: ProjectWorkFacts): string {
  const commentUrl = (issue: number, url: string) => isProjectCommentUrl(facts.repository, issue, url);
  const parts = ['Project work from durable sources (no chat history):'];
  const seats = facts.seats;
  if (seats === null) parts.push('Live terminals: not readable now.');
  else {
    parts.push(section('Live terminals observed at ' + seats.observed_at, seats.seats.map(seat =>
      seat.seat_status === 'observed'
        ? '- ' + seat.seat + ' terminal ' + seat.address + ', issue ' + (seat.issue ?? 'unknown') + ', PR ' + (seat.pr ?? 'unknown') + ', status ' + (seat.status ?? 'unknown')
        : '- terminal ' + seat.address + ': seat or target unknown'), '- none observed'));
  }
  if (facts.boards === null) parts.push('Parent boards: not readable now.');
  else {
    if (facts.more_boards) parts.push('Parent boards: only a bounded selection is shown.');
    if (facts.boards.length === 0) parts.push('No parent boards in the observed list.');
    for (const { number, value: board } of facts.boards) {
      if (board === null) { parts.push('Parent #' + number + ': board facts not readable now.'); continue; }
      parts.push(section('Parent #' + number + ' open work (board observed ' + board.observed_at + ')',
        board.items.filter(item => item.state === 'open').map(item =>
          '- #' + item.number + ' ' + item.title + '; claim ' + item.claim.status + (item.claim.status === 'active' ? ' ' + item.claim.url + ', role ' + (item.claim.role ?? 'unknown') : '') +
          '; related PRs ' + (item.pull_requests.map(pr => '#' + pr).join(', ') || 'none observed')), '- none on this board'));
      parts.push(section('Parent #' + number + ' pull requests, exact heads and required checks', board.pull_requests.map(pr =>
        '- #' + pr.number + ' ' + pr.state + (pr.is_draft ? ' draft' : '') + ', head ' + pr.head_sha + ', Required / CI ' + pr.required_check.status + ', acceptance ' + pr.acceptance.status + '; ' + pr.url), '- none observed on this board'));
    }
  }
  const claims: string[] = [];
  const changes: string[] = [];
  for (const [issue, page] of facts.comments) {
    if (page === null) { claims.push('- #' + issue + ': comments not readable; claim and corrections unknown.'); continue; }
    const claim = issueClaim(page, issue);
    claims.push('- #' + issue + ': claim ' + claim.status + (claim.status === 'active' ? ', ' + claim.url + ', role ' + (claim.role ?? 'unknown') : '') + (page.truncated ? '; older comments not read' : ''));
    for (const change of protocolComments(page, SCOPE_CHANGE_HEADER)) {
      const parsed = parseScopeChangeComment(change);
      if (parsed === null || !commentUrl(issue, change.url)) {
        changes.push('- #' + issue + ': a scope-change comment did not parse or does not name this issue; affected workers and confirmations unknown.');
        continue;
      }
      for (const target of parsed.affects) {
        const targetPage = facts.comments.get(target);
        const confirmation = targetPage == null ? undefined : changeConfirmation({
          ...targetPage,
          comments: targetPage.comments.filter(row => Date.parse(row.created_at) >= Date.parse(change.created_at) && commentUrl(target, row.url)),
        }, change.url);
        const status = confirmation !== undefined ? 'legacy confirmation comment observed: ' + confirmation.url
          : targetPage == null || targetPage.truncated ? 'confirmation unknown (comments not fully read)' : 'no matching confirmation comment observed';
        changes.push('- Correction ' + change.url + ' affects #' + target + ': ' + status + '. Mail receipt and current worker ACK are not established by a comment.');
      }
    }
  }
  parts.push(claims.length === 0 && facts.more_comments ? 'Issue comment windows: not readable now.' : section('Issue comment windows', claims, '- none selected'));
  if (facts.more_comments || [...facts.comments.values()].some(page => page === null || page.truncated)) parts.push('Correction coverage is incomplete. Unlisted corrections or confirmations may exist.');
  parts.push(changes.length === 0 && facts.more_comments ? 'Scope corrections and exact-reference legacy confirmations: not established in the selected windows.' : section('Scope corrections and exact-reference legacy confirmations', changes, '- none observed in the selected comment windows'));
  parts.push('Only selected open and recently closed issues were eligible for this read; other historical corrections may exist.');
  parts.push('Mailbox receipt and processing state: not read by this context reader.');
  return parts.join('\n\n');
}
