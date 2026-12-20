import { sameMailboxSeatBinding } from '../../core/board/mailbox';
import { hcGetAsync, hcListAsync } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import { createConcurrencyLimiter } from './collect-gh';
import type { MailboxAssignmentTarget, MailboxStore } from './mailbox-store';
import { observeTerminal } from './mailbox-wake-adapter';

// A binding can still hold its launch placeholder. Session references must be opaque IDs, never paths.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function createConversationReader(store: MailboxStore, env: NodeJS.ProcessEnv) {
  const probe = createConcurrencyLimiter(4);
  return async (repositoryId: string, feedbackOnly: boolean, signal: AbortSignal): Promise<MailboxAssignmentTarget[]> => {
    // Active rows survive a pane exit. Start with the live terminals of this repository, never all historical rows.
    const terminals = await hcListAsync({
      [RH_LABEL.repository]: repositoryId,
      ...(feedbackOnly ? { [RH_LABEL.seat]: 'orchestrator' } : {}),
    }, { env, signal });
    signal.throwIfAborted();
    const targets = await Promise.all(terminals.map(({ address, state }) => probe(async () => {
      signal.throwIfAborted();
      if (state !== 'live') return null;
      const rows = store.listActiveTargetsAtAddress(address);
      const target = rows[0];
      if (rows.length !== 1 || !target || target.seat.repository_id !== repositoryId
        || (target.seat.role !== 'orchestrator' && (feedbackOnly || target.seat.role !== 'worker'))
        || !target.host || !target.native_session_id || !SESSION_ID.test(target.native_session_id)
        || !SESSION_ID.test(target.seat.session_id)) return null;
      const terminal = await hcGetAsync(address, { env, signal });
      const observation = observeTerminal(target.seat, address, terminal);
      return observation.live && observation.matched ? target : null;
    })));
    signal.throwIfAborted();
    // A pane can acquire a second assignment, or a clear can replace the session under the same assignment.
    return targets.flatMap(target => {
      if (!target?.hc_address) return [];
      const rows = store.listActiveTargetsAtAddress(target.hc_address);
      const current = rows[0];
      if (rows.length !== 1 || !current || !sameMailboxSeatBinding(target.seat, current.seat)
        || target.host !== current.host || target.hc_address !== current.hc_address
        || target.native_session_id !== current.native_session_id) return [];
      // Explicit sends check the reservation at admission, after message deduplication.
      return feedbackOnly || !store.isRelaunchReserved(current.seat.assignment_id) ? [current] : [];
    });
  };
}

export type ConversationReader = ReturnType<typeof createConversationReader>;
