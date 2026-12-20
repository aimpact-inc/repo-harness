import {
  renderAskQuestionMailBody,
  type AskQuestionV1,
  type AskQuestionWakeObservationV1,
} from '../../../core/board/attention-inbox/ask-question';
import { ORCHESTRATOR_THREAD_ID } from '../../../core/board/mailbox';
import type { MailboxMessageRecord, MailboxWakeRecord } from '../mailbox-store';
import type { MailboxDeliveryReader } from '../mailbox-wake-dispatcher';
import { reconcileAskQuestionDeliveries, type AskQuestionWakePortV1 } from './ask-question';

function matchesQuestion(delivery: MailboxDeliveryReader, message: MailboxMessageRecord, question: AskQuestionV1): boolean {
  if (message.purpose !== 'report'
    || message.recipient.repository_id !== question.repository_id
    || message.recipient.role !== 'orchestrator' || message.recipient.thread_id !== ORCHESTRATOR_THREAD_ID) return false;
  const sender = delivery.findSeatByAssignmentId(message.sender_assignment_id);
  if (sender?.role !== 'worker' || sender.repository_id !== question.repository_id || sender.thread_id !== question.thread_id) return false;
  // A conflicting message ID is not proof that this request landed. Answers change the card after the send.
  const body = renderAskQuestionMailBody({ ...question, state: 'open', answer: null });
  return message.body === body;
}

function coversMessage(
  findMessage: MailboxDeliveryReader['findMessage'],
  wake: MailboxWakeRecord,
  message: MailboxMessageRecord,
  observedWakeId: string,
): boolean {
  if (wake.seat.assignment_id !== message.recipient.assignment_id || wake.seq < message.seq) return false;
  if (wake.message_id === message.message_id) return true;
  // The dispatcher records the first queued ID and the highest sequence for that assignment.
  const first = findMessage(wake.message_id);
  return first !== null && first.recipient.assignment_id === message.recipient.assignment_id
    && first.seq < message.seq
    && (message.state === 'queued' || message.seq === wake.seq || wake.wake_id === observedWakeId);
}

/** Read one dispatcher pass in the Supervisor. Only the dispatcher submits or retries a wake. */
export function observeMailboxQuestions(env: NodeJS.ProcessEnv, delivery: MailboxDeliveryReader): void {
  const messages = new Map<string, MailboxMessageRecord | null>();
  const findMessage = (id: string) => {
    if (!messages.has(id)) messages.set(id, delivery.findMessage(id));
    return messages.get(id) ?? null;
  };
  let wakes: readonly MailboxWakeRecord[] | undefined;
  const inspect: AskQuestionWakePortV1['inspect'] = ({ question, wake_id }) => {
    const message = findMessage(question.layers.message.message_id);
    if (message === null) return { status: 'unknown' };
    // A later batch can include still-unacknowledged mail from an earlier sent wake.
    wakes ??= [...delivery.listWakes()].sort((a, b) => a.seq - b.seq);
    let result: AskQuestionWakeObservationV1 = { status: 'absent' };
    for (const wake of wakes) {
      if (!coversMessage(findMessage, wake, message, wake_id)) continue;
      // Turn-end evidence can release the slot while the submission result is still unknown.
      if (wake.submission === 'unknown' || wake.submission === 'submitting') {
        const state = wake.state === 'closed' ? question.layers.wake.state : wake.state;
        return { status: 'observed', state, wake_id: wake.wake_id, submission_unknown: true };
      }
      if (wake.state === 'sent' || wake.submission === 'submitted') {
        return { status: 'observed', state: 'sent', wake_id: wake.wake_id };
      }
      if (wake.state !== 'closed') result = { status: 'observed', state: wake.state, wake_id: wake.wake_id };
    }
    return result;
  };
  reconcileAskQuestionDeliveries(env, {
    inspect({ question, message_id }) {
      const report = findMessage(message_id);
      if (report === null || !matchesQuestion(delivery, report, question)) return { status: 'unknown' };
      return { status: 'observed', state: report.state };
    },
  }, { inspect, recheck: inspect });
}
