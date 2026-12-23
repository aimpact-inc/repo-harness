// Worker thread entry of the tier check; resolveTierCheckAuthority in architecture-read.ts starts it by URL.
// An error that this thread throws reaches the caller as the worker `error` event.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readTierCheckResolution, type TierCheckRequest } from './architecture-read';

if (!isMainThread && parentPort) parentPort.postMessage(readTierCheckResolution(workerData as TierCheckRequest));
