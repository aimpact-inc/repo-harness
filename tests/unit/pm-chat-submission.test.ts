import { expect, test } from 'bun:test';
import { pmSubmissionObserved, pmSubmissionResult, type PmSubmissionAnswer } from '../../desktop/app/features/direction/pm-chat-submission';
import { PM_CHAT_PROTOCOL, PM_CHAT_VIEW_KIND, type PmChatViewV1 } from '../../src/core/operator/pm-chat';

const pending = { requestId: '00000000-0000-4000-8000-000000000001', text: 'A typed request.', quotes: ['P2'] };
const receipt = (id: string): PmSubmissionAnswer => ({
  state: 'ok', value: { turn_id: id },
});
const refuse = (status: number, code: string): PmSubmissionAnswer => ({
  state: 'refused', status, error: { code },
});

test('only the exact typed PM receipt resolves an accepted submission', () => {
  expect(pmSubmissionResult(pending, receipt(pending.requestId))).toBe('accepted');
  expect(pmSubmissionResult(pending, refuse(409, 'request_mismatch'))).toBe('conflict');
  expect(pmSubmissionResult({ ...pending, conflicted: true }, receipt(pending.requestId))).toBe('conflict');
  expect(pmSubmissionResult(pending, receipt('00000000-0000-4000-8000-000000000002'))).toBe('unknown');
  for (const answer of [
    { state: 'unreachable' }, { state: 'unreadable' }, { state: 'reload_required' },
    refuse(409, 'reconcile_required'),
    refuse(503, 'busy'), refuse(503, 'audit_unavailable'), refuse(403, 'write_token_invalid'),
    refuse(500, 'unknown_error'), refuse(502, 'invalid_response'),
  ] satisfies readonly PmSubmissionAnswer[]) {
    expect(pmSubmissionResult(pending, answer)).toBe('unknown');
  }
});

test('audited definite PM pre-acceptance refusals permit a new explicit submission', () => {
  for (const answer of [refuse(409, 'turn_active'), refuse(422, 'runtime_not_enabled'), refuse(503, 'runtime_unavailable'), refuse(409, 'quote_missing')]) {
    expect(pmSubmissionResult(pending, answer)).toBe('not_sent');
  }
  expect(pmSubmissionResult(pending, refuse(502, 'runtime_unavailable'))).toBe('unknown');
  expect(pmSubmissionResult(pending, refuse(409, 'runtime_not_enabled'))).toBe('unknown');
});

test('a positive scoped typed turn readback proves admission, while absence does not', () => {
  const view: PmChatViewV1 = {
    protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_VIEW_KIND, repository_id: 'repo-a',
    active_turn: null, turns: [],
  };
  const turn = {
    turn_id: pending.requestId, at: '2026-12-31T00:00:00.000Z', source: 'typed' as const,
    quotes: [], prompt: pending.text, state: 'completed' as const, reply: 'Done.', tool: null, changes: [],
  };
  expect(pmSubmissionObserved(pending, view)).toBe(false);
  expect(pmSubmissionObserved(pending, { ...view, turns: [turn] })).toBe(true);
  expect(pmSubmissionObserved({ ...pending, conflicted: true }, { ...view, turns: [turn] })).toBe(false);
  const failed: PmChatViewV1 = { ...view, turns: [{ ...turn, state: 'failed' }] };
  expect(pmSubmissionObserved(pending, failed)).toBe(true);
  expect(pmSubmissionObserved(pending, { ...view, turns: [{ ...turn, source: 'work' }] })).toBe(false);
  expect(pmSubmissionObserved(pending, { ...view, turns: [{ ...turn, turn_id: 'different' }] })).toBe(false);
});
