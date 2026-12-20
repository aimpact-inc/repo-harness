import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { SeatReceipt } from './review-collect';
import { publishReceipt, ReviewPublishError, type ReviewPublishInput, type ReviewPublishResult } from './review-publish';
import { createGhRunner } from './review-publish-gh';

export type ReceiptJob = Pick<ReviewPublishInput, 'repoRoot' | 'prNumber' | 'ghBin' | 'seat'>
  & Pick<SeatReceipt, 'receipt' | 'profile'> & { readonly cancelled: Int32Array };

export type ReceiptReply = ReviewPublishResult | { readonly ok: false; readonly error: ConstructorParameters<typeof ReviewPublishError> };

function publish({ repoRoot, prNumber, ghBin, seat, receipt, profile, cancelled }: ReceiptJob): ReceiptReply {
  const run = createGhRunner(repoRoot, ghBin);
  try {
    return publishReceipt({
      repoRoot, prNumber, seat,
      ghRunner: (args, input) => {
        // A synchronous provider call cannot handle a message. Stop between calls and let the publisher release its lock.
        if (Atomics.load(cancelled, 0)) throw new Error('Supervisor stopped review publication');
        return run(args, input);
      },
    }, receipt, profile);
  } catch (error) {
    if (!(error instanceof ReviewPublishError)) throw error;
    return { ok: false, error: [error.code, error.message, error.exitCode, error.posted, error.details] };
  }
}

if (!isMainThread && parentPort) parentPort.postMessage(publish(workerData));
