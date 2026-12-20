// Worker thread entry of one watched review start; reviewRunner in attention-inbox.ts starts it by URL.
// The start waits on gh, hc, Herdr.app and the host CLIs synchronously. The Supervisor's event loop stays free to
// answer the mailbox, which the seat launch here also asks. `process.env` here is the scoped environment of the watch.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { runDelegatedReview, type DelegatedReviewBoard, type ReviewInput, type ReviewObserver, type ReviewResultV1 } from '../../../effects/board/acceptance-gate/review';
import { readScopeCosign } from '../../../effects/review/cosign-scope';
import { boardHostPorts } from '../../../effects/terminal/herdr-board-ports';
import { liveReviewLaunch } from './attention-inbox';

export interface ReviewStartThreadData extends Pick<ReviewInput, 'parent' | 'repo_root' | 'gh_bin' | 'timeout_ms'> {
  readonly delegated: DelegatedReviewBoard;
}

export type ReviewStartThreadMessage =
  | { readonly kind: 'event'; readonly event: Parameters<ReviewObserver>[0] }
  | { readonly kind: 'finished'; readonly result: ReviewResultV1 }
  | { readonly kind: 'failed'; readonly name: string; readonly message: string };

if (!isMainThread && parentPort) {
  const port = parentPort;
  const post = (message: ReviewStartThreadMessage) => port.postMessage(message);
  const { delegated, ...input } = workerData as ReviewStartThreadData;
  try {
    const result = await runDelegatedReview({
      readScopeCosign,
      ...input, dry_run: false, host: boardHostPorts(), launch: liveReviewLaunch(process.env),
      observe: event => post({ kind: 'event', event }),
    }, delegated);
    post({ kind: 'finished', result });
  } catch (error) {
    post(error instanceof Error ? { kind: 'failed', name: error.name, message: error.message } : { kind: 'failed', name: 'Error', message: String(error) });
  }
}
