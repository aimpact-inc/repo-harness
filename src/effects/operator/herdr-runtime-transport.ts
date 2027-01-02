// Shared operator reads from the herdr-core selected by HC_SESSION or HC_SOCKET.
import { HC_MIN_VERSION, hcVersionCheck, type HcVersionCheck } from '../../core/terminal/herdr-pin';
import { hcReadSnapshot, hcServerStatusAsync, type HcSnapshot } from '../terminal/herdr-core';
import { RH_LABEL, RH_ROLE, type HcLabels } from '../terminal/herdr-labels';

/** The operator observes task-session terminals only; it never lists unlabeled terminals. */
export const TASK_SESSION_LABELS: HcLabels = { [RH_LABEL.role]: RH_ROLE.taskSession };

export interface HcCoreObservation { readonly core_id: string; readonly check: HcVersionCheck }

/** The answering core and its version against the package floor. Throws a `HerdrCoreError`. */
export async function observeHcCore(env: NodeJS.ProcessEnv, timeoutMs?: number): Promise<HcCoreObservation> {
  const status = await hcServerStatusAsync({ env, timeoutMs });
  return { core_id: status.core.id, check: hcVersionCheck(status.version, HC_MIN_VERSION) };
}

export type { HcSnapshot } from '../terminal/herdr-core';
/** One snapshot, shared with the local board observer. */
export const readHcSnapshot: (labels: HcLabels, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<HcSnapshot> = hcReadSnapshot;
