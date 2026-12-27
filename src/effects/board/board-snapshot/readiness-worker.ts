import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { PullRequestSelectionV2 } from '../../../core/publication/merge-readiness';
import { readinessProvider } from '../collect';
import { GhOutputLimitError, runGh, type GhInput } from '../collect-gh';
import type { BaseProtectionReadV1 } from './collect-github';
import { createKeyedSources, type ReadinessContents, type ReadinessObservation } from './keyed-sources';

export interface ReadinessWorkerData extends Pick<GhInput, 'repo_root' | 'gh_bin' | 'timeout_ms'> {
  readonly repository: string;
  readonly repositoryRestSeed?: string;
  readonly contents: ReadinessContents;
}

export interface ReadinessJob {
  readonly selection: PullRequestSelectionV2;
  readonly protection: BaseProtectionReadV1;
  readonly now: Date;
}

export type ReadinessReply = ReadinessObservation | { readonly limit: string };

if (!isMainThread && parentPort) {
  const port = parentPort;
  const input: ReadinessWorkerData = workerData;
  const updates: ReadinessContents = new Map();
  const sources = createKeyedSources(input.contents, updates);
  const read = readinessProvider(input, args => runGh(input, args), sources, input.repository, input.repositoryRestSeed);
  port.on('message', (job: ReadinessJob) => {
    try {
      port.postMessage({ ...read(job), contents: updates } satisfies ReadinessReply);
      updates.clear();
    } catch (error) {
      if (!(error instanceof GhOutputLimitError)) throw error;
      port.postMessage({ limit: error.message } satisfies ReadinessReply);
    }
  });
}
