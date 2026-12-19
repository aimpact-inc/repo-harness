import * as mailboxContract from '../../core/board/mailbox';

/** The mailbox contract owns the single orchestrator thread id. */
export function orchestratorThreadId(): string | null {
  const value: unknown = (mailboxContract as unknown as Record<string, unknown>).ORCHESTRATOR_THREAD_ID;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
