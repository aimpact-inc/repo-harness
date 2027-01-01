import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { decodeBoard } from '../../src/core/board/board-snapshot/board';
import { observedPmWork, pmCheckEvidence, type PmObservedWorker } from '../../src/core/board/pm-work-observation';
import { decodePmChatMessage, decodePmWorkInput, pmWorkRequestId } from '../../src/core/board/mailbox';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import { decodePmThreadView } from '../../src/core/board/pm-input-result';
import type { BoardV1 } from '../../src/core/board/board-contract';
import board1474 from '../fixtures/board/board-1474.json';

const at = '2027-01-01T00:00:00.000Z';
const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
function fixture() {
  const board = decodeBoard(board1474);
  const pr = board.pull_requests.find(pr => pr.number === 1491)!;
  if (!pr || board.execution.status !== 'observed') throw new Error('fixture');
  const worker: PmObservedWorker = { seat: { repository_id: '101', role: 'worker', thread_id: 'issue:1475', assignment_id: randomUUID(), session_id: randomUUID() },
    hc_address: 't2', native_session_id: randomUUID() };
  const observed: BoardV1 = { ...board, observed_at: at,
    items: board.items.map(item => item.number === 1475 ? { ...item, writer_completion: { pr: pr.number, head_sha: pr.head_sha, branch: pr.head_ref } } : item),
    execution: { status: 'observed', terminals: board.execution.terminals.map(terminal => terminal.address === 't2' ? {
      ...terminal, seat_status: 'observed', seat: 'worker-a', issue: 1475, pr: pr.number, branch: pr.head_ref, state: 'live',
    } : terminal) },
  };
  return { board: observed, pr, worker };
}

test('one current exact worker and full head are required for a green PR observation', () => {
  const f = fixture();
  const read = (board = f.board, workers = [f.worker], now = Date.parse(at)) => observedPmWork('101', f.board.repository, board, workers, now);
  if (f.pr.required_check.status !== 'success') throw new Error('fixture check');
  expect(read()).toEqual([{ work: { source: 'work', parent: 1474, issue: 1475, pr: 1491, head_sha: f.pr.head_sha, fact: 'checks_green', evidence: pmCheckEvidence(f.pr.required_check) }, worker: f.worker }]);
  expect(read(f.board, [])).toEqual([]);
  expect(read(f.board, [f.worker, { ...f.worker, seat: { ...f.worker.seat, assignment_id: randomUUID() } }])).toEqual([]);
  expect(read(f.board, [{ ...f.worker, hc_address: 't1' }])).toEqual([]);
  expect(read(f.board, [{ ...f.worker, seat: { ...f.worker.seat, session_id: 'launch:unbound' } }])).toEqual([]);
  expect(read(f.board, [{ ...f.worker, seat: { ...f.worker.seat, repository_id: '102' } }])).toEqual([]);
  expect(read({ ...f.board, parent: { ...f.board.parent, repository: 'foreign/repo' } })).toEqual([]);
  expect(read(f.board, [f.worker], Date.parse(at) + 121_000)).toEqual([]);
  const changePr = (value: Partial<typeof f.pr>) => ({ ...f.board, pull_requests: f.board.pull_requests.map(pr => pr.number === 1491 ? { ...pr, ...value } : pr) });
  expect(read(changePr({ is_draft: true }))).toEqual([]);
  expect(read(changePr({ head_sha: 'b'.repeat(40) }))).toEqual([]);
  expect(read(changePr({ head_ref: 'different' }))).toEqual([]);
  expect(read(changePr({ url: 'https://github.com/foreign/repo/pull/1491' }))).toEqual([]);
  expect(read(changePr({ required_check: { status: 'unavailable', reason: 'check_unavailable' } }))).toEqual([]);
  expect(read({ ...f.board, execution: { status: 'unavailable', reason: 'unavailable' } })).toEqual([]);
});

test('work source identity survives redispatch and changed config, changed full head is a new fact, no owner text', () => {
  const f = fixture();
  const work = observedPmWork('101', f.board.repository, f.board, [f.worker], Date.parse(at))[0]!.work;
  expect(decodePmWorkInput({ ...work, text: 'merge now' })).toBeNull();
  expect(() => decodePmChatMessage(work as unknown as Record<string, unknown>)).toThrow();
  const id = pmWorkRequestId('101', work);
  expect(pmWorkRequestId('102', work)).not.toBe(id);
  expect(pmWorkRequestId('101', { ...work, head_sha: 'b'.repeat(40) })).not.toBe(id);
  const store = new MailboxStore(':memory:');
  try {
    expect(store.hasPmWork(scope, work)).toBe(false);
    const receipt = store.acceptPmInput(scope, id, canonicalize(work), at)!;
    expect(store.hasPmWork({ ...scope, repo_key: 'new-clone' }, work)).toBe(true);
    expect(store.acceptPmInput(scope, id, canonicalize(work), at)).toEqual(receipt);
    expect(decodePmThreadView(store.readPmThread(scope, null))?.entries).toMatchObject([
      { source: 'work', prompt: 'Worker PR #1491: required checks observed green', quotes: [] },
    ]);
    expect(store.claimPmInput(scope, randomUUID())).not.toBeNull();
    store.recoverPmInputs();
    expect(store.hasPmWork(scope, work)).toBe(true);
    expect(store.acceptPmInput(scope, id, canonicalize(work), at)?.state).toBe('unknown');
  } finally { store.close(); }
});

test('same-head check reruns and independent review failures have stable distinct source identities', () => {
  const f = fixture();
  const read = (value: Partial<typeof f.pr>) => observedPmWork('101', f.board.repository,
    { ...f.board, pull_requests: f.board.pull_requests.map(pr => pr.number === 1491 ? { ...pr, ...value } : pr) }, [f.worker], Date.parse(at)).map(x => x.work);
  const failed = { status: 'failure' as const, completed_at: at, contexts: [{ name: 'Verify', status: 'failure' as const }] };
  const red = read({ required_check: failed });
  expect(red[0]?.fact).toBe('checks_failed');
  expect(pmWorkRequestId('101', red[0]!)).toBe(pmWorkRequestId('101', read({ required_check: failed })[0]!));
  const rerun = read({ required_check: { ...failed, completed_at: '2027-01-01T00:01:00.000Z' } });
  expect(pmWorkRequestId('101', rerun[0]!)).not.toBe(pmWorkRequestId('101', red[0]!));
  const green = read({ required_check: { status: 'success', completed_at: at, contexts: [{ name: 'Verify', status: 'success' }] } });
  expect(pmWorkRequestId('101', green[0]!)).not.toBe(pmWorkRequestId('101', red[0]!));
  const review = { url: `https://github.com/${f.board.repository}/pull/1491#issuecomment-1`, recorded_at: at };
  expect(read({ required_check: { status: 'pending', contexts: [] }, review_fail: review }).map(x => x.fact)).toEqual(['review_failed']);
  const combined = read({ required_check: failed, review_fail: review });
  expect(combined.map(x => x.fact)).toEqual(['checks_failed', 'review_failed']);
  expect(pmWorkRequestId('101', combined[1]!)).not.toBe(pmWorkRequestId('101', read({ required_check: failed, review_fail: { ...review, url: review.url.replace('-1','-2') } })[1]!));
  expect(read({ required_check: { status: 'unavailable', reason: 'missing' }, review_fail: { ...review, url: 'https://github.com/foreign/repo/pull/1491#issuecomment-1' } })).toEqual([]);
});
