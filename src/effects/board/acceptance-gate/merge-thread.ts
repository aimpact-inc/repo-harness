// Worker thread entry of one publication merge; executeMergeOffThread in merge.ts starts it by URL.
// The executor waits on its children synchronously, so the Supervisor runs it here and keeps its mailbox event loop free.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { executePublicationMerge } from '../../publication/merge-executor';

if (!isMainThread && parentPort) parentPort.postMessage(executePublicationMerge(workerData));
