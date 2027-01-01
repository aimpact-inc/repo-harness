import type { BbsContextV1 } from '../../../core/board/bbs';
import { renderOrchestratorHandoff, type OrchestratorBinding } from '../../../core/board/seats-dispatch/orchestrator-restart';
import type { SeatResetIdentity } from '../../../core/board/seats-dispatch/seat-reset';
import type { StartedMailboxService } from '../../../effects/board/mailbox-service';
import { readOwner } from '../../../effects/board/seats-dispatch/orchestrator-input';
import { createOrchestratorRestart, type OrchestratorRestartResult } from '../../../effects/board/seats-dispatch/orchestrator-restart';
import { readSeatSession, type SeatResetNotify } from '../../../effects/board/seats-dispatch/seat-reset';
import { recordSeatReset, seatResetLaunch, seatResetTarget } from '../seats';

export interface SupervisorRestartOptions {
  /** The Supervisor environment, never a seat environment. */
  readonly env: NodeJS.ProcessEnv;
  readonly service: Pick<StartedMailboxService, 'readOrchestratorBinding' | 'readExecutionSlots' | 'reserveOrchestratorRelaunch'>;
  readonly verifyContext: (repositoryId: string) => Promise<boolean>;
  /** In-process read of one registered repository. It throws when the repository is out of scope or not ready. */
  readonly readContext: (repositoryId: string, since?: string) => BbsContextV1;
  readonly notify?: SeatResetNotify;
}

export interface SupervisorRestart {
  isQuiescent(repositoryId:string):boolean;
  check(repositoryId: number): Promise<OrchestratorRestartResult>;
  close(): Promise<void>;
}

/** The handoff of one whole base snapshot, or null when the view cannot be read or a parent was never observed. */
export function composeOrchestratorHandoff(binding: OrchestratorBinding, readContext: SupervisorRestartOptions['readContext']): string | null {
  const records: string[] = [];
  let page: BbsContextV1 | null = null;
  // The reads run in one synchronous step, so no event can land between two pages of the snapshot.
  do {
    try {
      page = readContext(binding.repository_id, page?.cursor);
    } catch {
      return null;
    }
    if (page.repository_id !== binding.repository_id || page.freshness === 'unknown') return null;
    records.push(...page.records);
  } while (page.more);
  return renderOrchestratorHandoff({ binding, records, freshness: page.freshness, cursor: page.cursor });
}

/**
 * The restart of the orchestrators of one Supervisor. Every service read is an in-process store read: a socket request
 * from here would wait for the event loop that has to answer it.
 */
export function createSupervisorRestart({ env, service, verifyContext, readContext, notify }: SupervisorRestartOptions): SupervisorRestart {
  const restart = createOrchestratorRestart({
    env, notify, readOwner,
    executionSlots: service.readExecutionSlots,
    readBinding: service.readOrchestratorBinding,
    reserveRelaunch: service.reserveOrchestratorRelaunch,
    async composeHandoff(binding) {
      try {
        if (!await verifyContext(binding.repository_id)) return null;
      } catch {
        return null;
      }
      return composeOrchestratorHandoff(binding, readContext);
    },
    resolveLaunch: identity => seatResetTarget(identity, env),
    relaunch: (identity, checkout, crossRuntime) => seatResetLaunch(identity, env, checkout, crossRuntime),
  });
  return {
    async check(repositoryId) {
      const identity: SeatResetIdentity = { seat: 'orchestrator', repository: String(repositoryId) };
      const ending = readSeatSession(identity);
      const result = await restart.check(repositoryId);
      if (result.status === 'restarted') recordSeatReset(identity, ending, result.terminal, env);
      return result;
    },
    isQuiescent: restart.isQuiescent,
    close: restart.close,
  };
}
