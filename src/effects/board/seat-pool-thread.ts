// Worker thread entry of one seat-pool host probe; collectSeatPoolSnapshotOffThread in seats-catalog.ts starts it by URL.
// The probe waits on its child synchronously, so the operator reads it here and keeps its HTTP event loop free.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { collectSeatPoolSnapshot } from './seats-configuration';

if (!isMainThread && parentPort) {
  parentPort.postMessage(collectSeatPoolSnapshot(workerData.env, workerData.includeAgy === true));
}
