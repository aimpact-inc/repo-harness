import { describe, expect, test } from 'bun:test';
import {
  acquireMailboxExecutionSlot,
  authorizeMailboxOperation,
  canReleaseMailboxExecutionSlot,
  canTransitionMailboxMessage,
  canTransitionMailboxWake,
  nextMailboxActionState,
  ORCHESTRATOR_THREAD_ID,
  type MailboxAuthority,
  type MailboxSeatBinding,
} from '../src/core/board/mailbox';

const worker = {
  repository_id: '100', thread_id: 'bundle:21', role: 'worker', assignment_id: 'dispatch-1', session_id: 'worker-session',
} as const satisfies MailboxSeatBinding;
const orchestrator = {
  repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', assignment_id: 'dispatch-2', session_id: 'coordinator-session',
} as const satisfies MailboxSeatBinding;
const gatekeeper = {
  repository_id: '100', thread_id: 'pr:22', role: 'gatekeeper', assignment_id: 'dispatch-3', session_id: 'review-session',
} as const satisfies MailboxSeatBinding;

function seatAuthority(seat: MailboxSeatBinding): MailboxAuthority {
  return { binding: { kind: 'seat', seat }, currentCallerAssignment: seat };
}

describe('mailbox caller binding', () => {
  test('refuses an unbound caller that supplies a real assignment', () => {
    expect(authorizeMailboxOperation({ binding: null }, { kind: 'read', recipient: worker })).toBe('mail_caller_unbound');
  });

  test.each([
    ['redispatch', { ...worker, assignment_id: 'dispatch-4', session_id: 'worker-replacement' }],
    ['session replacement', { ...worker, session_id: 'worker-replacement' }],
  ])('%s voids the old session binding', (_change, replacement) => {
    expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentCallerAssignment: replacement }, {
      kind: 'read', recipient: replacement,
    })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(replacement), { kind: 'read', recipient: replacement })).toBeNull();
  });

  test('reads and acknowledges within the current assignment', () => {
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'read', recipient: worker })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'read', recipient: gatekeeper })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(seatAuthority(gatekeeper), { kind: 'acknowledge', recipient: gatekeeper })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'acknowledge', recipient: worker })).toBe('mail_caller_unbound');
  });

  test('retired native send routes are denied, reports go only to the logical PM', () => {
    for (const [sender, purpose] of [[worker, 'report'], [gatekeeper, 'review_result']] as const) {
      expect(authorizeMailboxOperation({ ...seatAuthority(sender), currentRecipientAssignment: orchestrator }, {
        kind: 'send', purpose, recipient: orchestrator,
      })).toBe('mail_scope_denied');
      expect(authorizeMailboxOperation(seatAuthority(sender), { kind: 'send_pm', purpose, repository_id: sender.repository_id })).toBeNull();
    }
    expect(authorizeMailboxOperation({ ...seatAuthority(orchestrator), currentRecipientAssignment: worker }, {
      kind: 'send', purpose: 'coordinate', recipient: worker,
    })).toBe('mail_caller_unbound');
  });

  test('persisted native Orchestrator identity grants no live read, ACK, BBS or recovery authority', () => {
    for (const operation of [
      { kind:'read', recipient:orchestrator },
      { kind:'acknowledge', recipient:orchestrator },
      { kind:'inspect_message', sender:orchestrator },
      { kind:'supersede_message', sender:orchestrator },
      { kind:'bbs_context', repository_id:orchestrator.repository_id },
      { kind:'bbs_match', repository_id:orchestrator.repository_id },
      { kind:'read_execution_slots', repository_id:orchestrator.repository_id },
    ] as const) expect(authorizeMailboxOperation(seatAuthority(orchestrator), operation)).toBe('mail_caller_unbound');
  });

  test('current Workers can coordinate an exact other Worker assignment only', () => {
    const target = { ...worker, thread_id: 'issue:2', assignment_id: 'peer', session_id: 'other' };
    const send = { kind: 'send', purpose: 'coordinate', recipient: target } as const;
    expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentRecipientAssignment: target }, send)).toBeNull();
    expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentRecipientAssignment: { ...target, assignment_id: 'later' } }, send)).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentCallerAssignment: null, currentRecipientAssignment: target }, send)).toBe('mail_caller_unbound');
    for (const denied of [worker, gatekeeper, orchestrator, { ...target, repository_id: '101' }]) {
      expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentRecipientAssignment: denied }, { ...send, recipient: denied })).toBe('mail_scope_denied');
    }
    expect(authorizeMailboxOperation({ ...seatAuthority(gatekeeper), currentRecipientAssignment: target }, send)).toBe('mail_scope_denied');
    for (const purpose of ['report', 'review_result', 'feedback'] as const) {
      expect(authorizeMailboxOperation({ ...seatAuthority(worker), currentRecipientAssignment: target }, { ...send, purpose })).toBe('mail_scope_denied');
    }
  });

  test('limits a Desktop grant to its projections and refuses all message rights, including feedback', () => {
    const authority: MailboxAuthority = { binding: { kind: 'desktop', repository_ids: ['100'] }, currentRecipientAssignment: orchestrator };
    expect(authorizeMailboxOperation(authority, { kind: 'read_projection', repository_id: '100' })).toBeNull();
    expect(authorizeMailboxOperation(authority, { kind: 'read_projection', repository_id: '101' })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'read', recipient: orchestrator })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'send', purpose: 'feedback', recipient: orchestrator })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'send', purpose: 'coordinate', recipient: orchestrator })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'grant_bbs_home' })).toBe('mail_scope_denied');
  });

  test('a conversation may see only its own repository roster', () => {
    const binding = { kind: 'conversation', repository_id: '100' } as const;
    const authority = { binding, currentRecipientAssignment: orchestrator };
    const roster = { kind: 'conversation_roster', repository_id: '100' } as const;
    expect(authorizeMailboxOperation(authority, roster)).toBeNull();
    expect(authorizeMailboxOperation(authority, { ...roster, repository_id: '101' })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'read_projection', repository_id: '100' })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(authority, { kind: 'send', purpose: 'feedback', recipient: orchestrator })).toBe('mail_scope_denied');
    for (const other of [{ kind: 'supervisor' }, { kind: 'desktop', repository_ids: ['100'] }, { kind: 'seat', seat: worker }] as const) {
      const caller = { ...authority, binding: other, currentCallerAssignment: worker };
      expect(authorizeMailboxOperation(caller, roster)).toBe('mail_scope_denied');
    }
  });

  test.each(['bbs_context', 'bbs_match'] as const)('%s requires a current seat of that repository', kind => {
    const read = { kind, repository_id: '100' };
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), read)).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority({ ...orchestrator, thread_id: 'issue:1' }), read)).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { ...read, repository_id: '101' })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation({
      ...seatAuthority(orchestrator), currentCallerAssignment: { ...orchestrator, session_id: 'next' },
    }, read)).toBe('mail_caller_unbound');
    for (const seat of [worker, gatekeeper]) {
      expect(authorizeMailboxOperation(seatAuthority(seat), read)).toBeNull();
      expect(authorizeMailboxOperation(seatAuthority(seat), { ...read, repository_id: '101' })).toBe('mail_scope_denied');
      expect(authorizeMailboxOperation({ ...seatAuthority(seat), currentCallerAssignment: { ...seat, session_id: 'stale' } }, read)).toBe('mail_caller_unbound');
    }
    expect(authorizeMailboxOperation({ binding: { kind: 'supervisor' } }, read)).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({ binding: { kind: 'desktop', repository_ids: ['100'] } }, read)).toBe('mail_scope_denied');
  });

  test('allows a sender seat or the Supervisor to supersede and inspect that message', () => {
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'supersede_message', sender: worker })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'inspect_message', sender: worker })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'supersede_message', sender: worker })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'inspect_message', sender: worker })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation({ binding: { kind: 'supervisor' } }, { kind: 'supersede_message', sender: worker })).toBeNull();
    expect(authorizeMailboxOperation({ binding: { kind: 'supervisor' } }, { kind: 'inspect_message', sender: worker })).toBeNull();
  });

  test('a Supervisor cannot impersonate a direct seat sender', () => {
    const supervisor: MailboxAuthority = { binding: { kind: 'supervisor' }, currentRecipientAssignment: worker };
    expect(authorizeMailboxOperation(supervisor, { kind: 'send', purpose: 'report', recipient: worker })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(supervisor, { kind: 'supersede_message', sender: null })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'supersede_message', sender: null })).toBe('mail_scope_denied');
  });

  test('lets only the Supervisor read its execution slots', () => {
    const read = { kind: 'read_execution_slots', repository_id: '100' } as const;
    expect(authorizeMailboxOperation({ binding: { kind: 'supervisor' } }, read)).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), read)).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { ...read, repository_id: '101' })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation({ ...seatAuthority(orchestrator), currentCallerAssignment: { ...orchestrator, assignment_id: 'dispatch-4' } }, read))
      .toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(worker), read)).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(seatAuthority(gatekeeper), read)).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({ binding: { kind: 'desktop', repository_ids: ['100'] } }, read)).toBe('mail_scope_denied');
  });

  test('reserves assignment and delivery administration for the Supervisor', () => {
    const authority: MailboxAuthority = { binding: { kind: 'supervisor' } };
    expect(authorizeMailboxOperation(authority, { kind: 'manage_assignments' })).toBeNull();
    expect(authorizeMailboxOperation(authority, { kind: 'manage_delivery' })).toBeNull();
    expect(authorizeMailboxOperation(authority, { kind: 'grant_bbs_home' })).toBeNull();
    expect(authorizeMailboxOperation(authority, { kind: 'grant_factory_home' })).toBeNull();
    expect(authorizeMailboxOperation(authority, { kind: 'grant_conversation' })).toBeNull();
    expect(authorizeMailboxOperation(seatAuthority(worker), { kind: 'grant_factory_home' })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({ binding: { kind: 'desktop', repository_ids: ['100'] } }, { kind: 'grant_factory_home' })).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'grant_conversation' })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'grant_bbs_home' })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'grant_factory_home' })).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation(seatAuthority(orchestrator), { kind: 'manage_assignments' })).toBe('mail_caller_unbound');
  });
});

describe('mailbox state', () => {
  test('records acknowledgement before processing and excludes superseded mail', () => {
    expect(canTransitionMailboxMessage('queued', 'processed')).toBe(false);
    expect(canTransitionMailboxMessage('queued', 'acknowledged')).toBe(true);
    expect(canTransitionMailboxMessage('acknowledged', 'processed')).toBe(true);
    expect(canTransitionMailboxMessage('queued', 'superseded')).toBe(true);
    expect(canTransitionMailboxMessage('acknowledged', 'superseded')).toBe(true);
    expect(canTransitionMailboxMessage('processed', 'superseded')).toBe(false);
    expect(canTransitionMailboxMessage('superseded', 'acknowledged')).toBe(false);
  });

  test('reopens held wakes and keeps confirmed submission terminal', () => {
    expect(canTransitionMailboxWake('pending', 'held')).toBe(true);
    expect(canTransitionMailboxWake('held', 'pending')).toBe(true);
    expect(canTransitionMailboxWake('pending', 'sent')).toBe(true);
    expect(canTransitionMailboxWake('sent', 'pending')).toBe(false);
  });

  test('requires authoritative recovery evidence for an uncertain action', () => {
    expect(nextMailboxActionState('pending', 'start')).toBe('running');
    expect(nextMailboxActionState('running', 'unconfirmed')).toBe('outcome_unknown');
    expect(nextMailboxActionState('outcome_unknown', 'start')).toBeNull();
    expect(nextMailboxActionState('outcome_unknown', 'verified_not_run')).toBe('pending');
    expect(nextMailboxActionState('outcome_unknown', 'verified_completed')).toBe('completed');
    expect(nextMailboxActionState('completed', 'start')).toBeNull();
  });

  test('holds the slot until the same wake and session have a confirmed turn end', () => {
    const slot = acquireMailboxExecutionSlot(null, worker, 'wake-1');
    expect(slot).toEqual({ ...worker, wake_id: 'wake-1' });
    if (slot === null) throw new Error('expected the first wake to acquire the slot');

    expect(canReleaseMailboxExecutionSlot(slot, null)).toBe(false);
    expect(canReleaseMailboxExecutionSlot(slot, { ...slot, assignment_id: 'redispatched' })).toBe(false);
    const replacement = { ...worker, session_id: 'worker-replacement' };
    expect(acquireMailboxExecutionSlot(slot, replacement, 'wake-2')).toBeNull();
    expect(canReleaseMailboxExecutionSlot(slot, { ...slot, session_id: replacement.session_id })).toBe(false);
    expect(canReleaseMailboxExecutionSlot(slot, { ...slot, wake_id: 'wake-2' })).toBe(false);
    expect(canReleaseMailboxExecutionSlot(slot, slot)).toBe(true);
  });
});
