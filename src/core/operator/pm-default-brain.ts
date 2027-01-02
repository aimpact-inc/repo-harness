import { isRecord } from '../evidence/is-record';
import { canonicalize } from '../evidence/canonical-json';
import { sha256Prefixed } from '../evidence/sha256';
import { decodePmBrainIdentity, type PmConfiguredBrain } from '../board/pm-configuration';
import { decodePmBrainChoices, type PmBrainChoice } from './pm-configuration';
import { isAgentRuntimeId } from '../board/seats-dispatch/agents-settings';
import { containsSecret } from '../security/secret-patterns';
import { SEAT_RUNTIMES, seatHostId, type SeatRuntime } from '../board/seats-settings';

export const PM_DEFAULT_BRAIN_PATH = '/api/v1/pm-default-brain';
export const OPERATOR_PM_DEFAULT_BRAIN_READ_ROUTE = /^\/api\/v1\/pm-default-brain\/read$/u;
export const OPERATOR_PM_DEFAULT_BRAIN_APPLY_ROUTE = /^\/api\/v1\/pm-default-brain\/apply$/u;
export type PmDefaultBrain = Pick<PmConfiguredBrain, 'harness' | 'model'>;

export interface PmDefaultBrainView {
  readonly revision: string;
  readonly brain: PmDefaultBrain | null;
}
/** A local adapter observation, not an installed-tool or session claim for unknown binaries. */
export type PmAgentInstallation = 'installed' | 'bundled' | 'not_found' | 'unsupported' | 'unverified';
export interface PmAgentRuntimeObservation {
  readonly harness: string;
  readonly installation: PmAgentInstallation;
  readonly pm_connectable: boolean;
  readonly seat_runtime: SeatRuntime | null;
  /** Actual reported model IDs for an installed supported seat runtime, not a recommendation catalog. */
  readonly seat_models: readonly string[];
}
export interface PmAgentBrainInventory {
  readonly choices: readonly PmBrainChoice[];
  readonly runtimes: readonly PmAgentRuntimeObservation[];
}
export interface PmDefaultBrainDiscovery extends PmDefaultBrainView, PmAgentBrainInventory {}
export function seatRuntimeForAgent(harness: string): SeatRuntime | null {
  return SEAT_RUNTIMES.find(runtime => seatHostId(runtime) === harness) ?? null;
}
export interface PmDefaultBrainResult extends PmDefaultBrainView {
  readonly brain: PmDefaultBrain;
  readonly changed: boolean;
}
export interface PmDefaultBrainRequest {
  readonly expected_revision: string;
  readonly brain: PmDefaultBrain;
}
export const pmDefaultBrainRevision = (brain: PmDefaultBrain | null): string =>
  brain === null ? 'absent' : sha256Prefixed(canonicalize(brain));
const validRevision = (revision: unknown): revision is string =>
  revision === 'absent' || typeof revision === 'string' && /^sha256:[0-9a-f]{64}$/u.test(revision);

export function decodePmDefaultBrainRequest(raw: unknown): PmDefaultBrainRequest | null {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'brain,expected_revision' || !validRevision(raw.expected_revision)) return null;
  const brain = decodePmBrainIdentity(raw.brain);
  return brain === null ? null : { brain, expected_revision: raw.expected_revision };
}
function decodeView(raw: Record<string, unknown>): PmDefaultBrainView {
  const brain = raw.brain === null ? null : decodePmBrainIdentity(raw.brain);
  if (raw.brain !== null && brain === null || raw.revision !== pmDefaultBrainRevision(brain)) throw new Error('Invalid default PM Brain identity');
  return { brain, revision: raw.revision as string };
}
export function decodePmDefaultBrainDiscovery(raw: unknown): PmDefaultBrainDiscovery {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'brain,choices,revision,runtimes' || !Array.isArray(raw.runtimes) || raw.runtimes.length > 128) throw new Error('Invalid default PM Brain discovery');
  const choices = decodePmBrainChoices(raw.choices);
  const seen = new Set<string>();
  const runtimes = raw.runtimes.map(row => {
    if (!isRecord(row) || Object.keys(row).sort().join() !== 'harness,installation,pm_connectable,seat_models,seat_runtime'
      || !isAgentRuntimeId(row.harness) || containsSecret(row.harness) || seen.has(row.harness)
      || !['installed','bundled','not_found','unsupported','unverified'].includes(String(row.installation))
      || typeof row.pm_connectable !== 'boolean' || row.seat_runtime !== seatRuntimeForAgent(row.harness)
      || !Array.isArray(row.seat_models) || row.seat_models.length > 128
      || row.seat_models.some(model => decodePmBrainIdentity({harness:row.harness,model}) === null)
      || new Set(row.seat_models).size !== row.seat_models.length || row.seat_runtime === null && row.seat_models.length !== 0
      || row.pm_connectable !== choices.some(choice => choice.harness === row.harness)) throw new Error('Invalid PM runtime observation');
    seen.add(row.harness);
    return row as unknown as PmAgentRuntimeObservation;
  });
  if (choices.some(choice => !seen.has(choice.harness))) throw new Error('Missing PM runtime observation');
  return { ...decodeView(raw), choices, runtimes };
}
export function decodePmDefaultBrainResult(raw: unknown): PmDefaultBrainResult {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'brain,changed,revision' || typeof raw.changed !== 'boolean') throw new Error('Invalid default PM Brain result');
  const view = decodeView(raw);
  if (!view.brain) throw new Error('Invalid default PM Brain result');
  return { ...view, brain: view.brain, changed: raw.changed };
}
