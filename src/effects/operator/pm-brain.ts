import type { PmAttachment } from '../../core/board/pm-attachment';
import type { PmConfiguredBrain } from '../../core/board/pm-configuration';
import type { PmApprovalOffer, PmApprovalReceipt } from '../../core/board/pm-native-approval';
import type { PmApprovalLive } from '../board/pm-approval-relay';
import type { HostTool } from './host-tools';
import { isPiPmModel, runPiPmBrain } from './pi-pm-brain';
import { runOarPmBrain } from './oar-pm-brain';

/** One project-scoped native attempt. Selection is configuration, not capability evidence. */
export interface PmBrainInput extends PmConfiguredBrain {
  readonly cwd: string;
  readonly context: string;
  readonly attachments?: readonly PmAttachment[];
  readonly system_prompt: string;
  readonly attempt_id: string;
  readonly tools: readonly HostTool[];
  readonly signal: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout_ms?: number;
  /** Exact current project/action scope is admitted only immediately before this input. */
  readonly before_submit?: () => boolean;
  /** Supplied only for an explicit owner-selected host approval policy. */
  readonly holdApproval?: (offer: PmApprovalOffer, live: PmApprovalLive, signal: AbortSignal) => Promise<PmApprovalReceipt | null>;
}

/** Native turn outcome and owned process cleanup are separate from project effects. */
export interface PmBrainResult {
  readonly outcome: 'completed' | 'not_submitted' | 'unknown';
  readonly cleanup: 'confirmed' | 'unknown';
  readonly reply: string;
  readonly reason: string;
}
export type PmBrainAdapter = (input: PmBrainInput) => Promise<PmBrainResult>;

/** This is only static route eligibility. Actual adapter startup verifies model, tools and native capabilities. */
export function eligiblePmBrainChoices(brains: readonly PmConfiguredBrain[], hasOwnerRelay: boolean):
  { readonly choices: readonly PmConfiguredBrain[]; readonly reason?: undefined }
  | { readonly choices: readonly []; readonly reason: 'brain_unavailable' | 'native_approval_relay_unavailable' } {
  const configured = brains.filter(choice => choice.harness !== 'pi' || isPiPmModel(choice.model));
  if (configured.length === 0) return { choices: [], reason: 'brain_unavailable' };
  const choices = configured.filter(choice => choice.approvals !== 'host' || (choice.harness !== 'pi' && hasOwnerRelay));
  return choices.length ? { choices } : { choices: [], reason: 'native_approval_relay_unavailable' };
}

/** Dispatch exactly the selected Brain, once. Only the owning executor can admit a fallback. */
export function runPmBrain(input: PmBrainInput, adapters: { readonly pi: PmBrainAdapter; readonly oar: PmBrainAdapter } = {
  pi: runPiPmBrain, oar: runOarPmBrain,
}): Promise<PmBrainResult> {
  // Pi's pinned OAR default is in-process. Keep the existing process-owned RPC
  // adapter until an equivalent isolated native path proves cleanup and tools.
  // An explicit host relay request must not degrade to Pi's native default.
  if (input.approvals === 'host' && (input.harness === 'pi' || !input.holdApproval)) {
    return Promise.resolve({ outcome: 'not_submitted', cleanup: 'confirmed', reply: '', reason: 'native_approval_relay_unavailable' });
  }
  return (input.harness === 'pi' ? adapters.pi : adapters.oar)(input);
}
