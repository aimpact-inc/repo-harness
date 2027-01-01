import type { BoardReapHostPortsV1 } from '../../../core/board/board-contract';
import { collectBoardObservation } from '../../../effects/board/collect';
import { createKeyedSources } from '../../../effects/board/board-snapshot/keyed-sources';
import { withExecutionSlots } from '../../../effects/board/execution-slots';
import type { SupervisorBoardOptions } from '../../../effects/board/mailbox-daemon';
import { supervisorObservationCollector } from '../../../effects/board/supervisor';
import { AttentionWatchError } from '../../../effects/board/supervisor-loop';
import { hcEvents } from '../../../effects/terminal/herdr-core';

/** Every effect of a Supervisor observation window uses this checkout, this slot reader and the repository observer. */
export function supervisorComposition(
  rawHost: BoardReapHostPortsV1,
): SupervisorBoardOptions['compose'] {
  return (scope, _service, env, signal, slots, observe) => {
    const { parent, repositoryId, repoRoot } = scope;
    const id = String(repositoryId);
    const scoped = (read: BoardReapHostPortsV1['seatTerminals']) => (repository: string) => {
      if (repository !== id) throw new AttentionWatchError('Board read changed the selected repository');
      return read(repository);
    };
    const host = withExecutionSlots({
      ...rawHost,
      seatTerminals: scoped(rawHost.seatTerminals),
      closeoutTerminals: scoped(rawHost.closeoutTerminals),
    }, slots);
    const sources = createKeyedSources();
    const read = supervisorObservationCollector(scope, signal,
      () => collectBoardObservation({ repo_root: repoRoot, parent, host, env }, sources), observe);
    return {
      collect: read,
      subscribe_events: (labels, onItem) => hcEvents(labels, onItem, { env, signal }),
      env,
    };
  };
}
