// Worker thread entry of one ready work read; readReadyWorkOffThread in supervisor.ts starts it by URL.
// `process.env` here is the Supervisor environment. A failed read ends the thread with its error.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readReadyWork } from '../../../effects/board/seats-dispatch/capacity-ready';
import { liveAttentionQuotaPorts } from './attention-inbox';

if (!isMainThread && parentPort) parentPort.postMessage(await readReadyWork(workerData, liveAttentionQuotaPorts()));
