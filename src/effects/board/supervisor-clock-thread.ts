// Worker thread entry of one due clock duty; runDutyOffThread in supervisor-clock.ts starts it by URL.
// `process.env` here is the Supervisor environment.

import { once } from 'node:events';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { CapacityError, type CapacityErrorCode } from '../../core/board/seats-dispatch/capacity';
import { boardHostPorts } from '../terminal/herdr-board-ports';
import { runOwnerInboxDigest, type OwnerDigestNotify, type OwnerNotifyDeliveryV1 } from './attention-inbox/owner-inbox';
import { createScheduledCapacitySnapshotRunner } from './seats-dispatch/capacity';

export type ClockDuty =
  | { readonly kind: 'capacity_snapshot'; readonly at: Date }
  | { readonly kind: 'owner_digest'; readonly at: Date; readonly repo_root: string; readonly repository_id: number };

export type ClockDutyMessage =
  | { readonly kind: 'notify'; readonly event: Parameters<OwnerDigestNotify>[1] }
  | { readonly kind: 'finished'; readonly result: unknown }
  | { readonly kind: 'failed'; readonly message: string; readonly capacity_code?: CapacityErrorCode };

export type ClockNotifyAnswer = { readonly delivery: OwnerNotifyDeliveryV1 } | { readonly error: string };

if (!isMainThread && parentPort) {
  const port = parentPort;
  const post = (message: ClockDutyMessage) => port.postMessage(message);
  // The composition root gives the notification channel to the Supervisor only, so the thread asks it to send.
  const notify: OwnerDigestNotify = async (_env, event) => {
    const answered = once(port, 'message');
    post({ kind: 'notify', event });
    const [answer] = await answered as [ClockNotifyAnswer];
    if ('error' in answer) throw new Error(answer.error);
    return answer.delivery;
  };
  const duty = workerData as ClockDuty;
  try {
    post({
      kind: 'finished',
      result: duty.kind === 'capacity_snapshot'
        ? await createScheduledCapacitySnapshotRunner()(duty.at)
        : await runOwnerInboxDigest({
          repo_root: duty.repo_root, repository_id: duty.repository_id, host: boardHostPorts(), at: duty.at, real_now: () => duty.at, notify,
        }),
    });
  } catch (error) {
    post({
      kind: 'failed', message: error instanceof Error ? error.message : String(error),
      ...(error instanceof CapacityError ? { capacity_code: error.code } : {}),
    });
  }
}
