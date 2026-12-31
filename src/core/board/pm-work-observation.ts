import type { BoardV1 } from './board-contract';
import { decodePmWorkInput, type MailboxSeatBinding, type PmWorkInput } from './mailbox';
import { isWorkerSeat } from './seats-settings';

/** A current assignment observation, not a persisted new lifecycle authority. */
export interface PmObservedWorker {
  readonly seat: MailboxSeatBinding;
  readonly hc_address: string | null;
  readonly native_session_id: string | null;
}

export interface PmWorkObservation {
  readonly work: PmWorkInput;
  readonly worker: PmObservedWorker;
}

/** One actual parent window can report its own exact worker/PR/head facts; ambiguous observations are absent. */
export function observedPmWork(repositoryId: string, github: string, board: BoardV1,
  workers: readonly PmObservedWorker[], now = Date.now()): readonly PmWorkObservation[] {
  const observed = Date.parse(board.observed_at);
  if (board.repository.toLowerCase() !== github.toLowerCase() || board.parent.repository !== undefined || board.parent.state !== 'open'
    || board.parent.url.toLowerCase() !== `https://github.com/${github}/issues/${board.parent.number}`.toLowerCase()
    || board.execution.status !== 'observed' || !Number.isFinite(observed) || observed > now + 1000 || now - observed > 120_000) return [];
  const terminals = board.execution.terminals;
  return board.items.flatMap(item => {
    const completion = item.writer_completion;
    if (item.state !== 'open' || completion === null || completion.branch === null || !item.pull_requests.includes(completion.pr)) return [];
    const prs = board.pull_requests.filter(pr => pr.number === completion.pr);
    const pr = prs[0];
    if (prs.length !== 1 || !pr || pr.state !== 'open' || pr.is_draft || pr.required_check.status !== 'success'
      || pr.head_sha !== completion.head_sha || pr.head_ref !== completion.branch
      || pr.url.toLowerCase() !== `https://github.com/${github}/pull/${pr.number}`.toLowerCase()) return [];
    const matches = workers.filter(worker => {
      const seat = worker.seat;
      if (seat.repository_id !== repositoryId || seat.role !== 'worker' || seat.session_id.startsWith('launch:')
        || worker.native_session_id === null || worker.hc_address === null || !new RegExp(`^issue:${item.number}(?::|$)`, 'u').test(seat.thread_id)) return false;
      const views = terminals.filter(terminal => terminal.address === worker.hc_address);
      const terminal = views[0];
      return views.length === 1 && terminal !== undefined && terminal.state === 'live' && terminal.seat_status === 'observed'
        && isWorkerSeat(terminal.seat) && terminal.issue === item.number && (terminal.pr === null || terminal.pr === pr.number)
        && terminal.branch === pr.head_ref;
    });
    if (matches.length !== 1) return [];
    const work = decodePmWorkInput({ source: 'work', parent: board.parent.number, issue: item.number, pr: pr.number, head_sha: pr.head_sha, fact: 'checks_green' });
    return work === null ? [] : [{ work, worker: matches[0]! }];
  });
}
