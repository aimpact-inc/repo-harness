import { randomUUID } from 'node:crypto';
import type { ContractDriftFindingV1, ContractDriftPacketV1 } from 'archctx-contracts';
import { claudeRuntime, type Session, type SessionOptions } from '@botiverse/oar';
import { initialSessionView, promptAndWait, reduceSessionView } from '@botiverse/oar/observe';
import {
  ARCHITECTURE_REPAIR_USER_CONFIGURATION,
  ARCHITECTURE_REPAIR_VIEW_KIND,
  ARCHITECTURE_STEWARD_PROTOCOL,
  architectureRepairClaudeLaunchArgs,
  decodeArchitectureRepairView,
  isArchitectureRepairId,
  renderArchitectureOarRepairPrompt,
  type ArchitectureRepairRuntimeId,
  type ArchitectureRepairState,
  type ArchitectureRepairVerification,
  type ArchitectureRepairViewV1,
} from '../../core/operator/architecture-steward';
import { publicDevActivityText } from '../../core/public-projections/public-text';

export type ArchitectureStewardHostFailure =
  | 'repair_not_found'
  | 'repair_active'
  | 'finding_not_active'
  | 'drift_unavailable'
  | 'runtime_unavailable'
  | 'runtime_not_supported';

export class ArchitectureStewardHostError extends Error {
  constructor(readonly code: ArchitectureStewardHostFailure) {
    super(code);
    this.name = 'ArchitectureStewardHostError';
  }
}

export interface ArchitectureStewardRuntimePort {
  readonly open: (runtime: ArchitectureRepairRuntimeId, options: SessionOptions) => Promise<Session>;
}

const OPEN_TIMEOUT_MS = 30_000;
const DISPOSE_TIMEOUT_MS = 10_000;
export const ARCHITECTURE_REPAIR_TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_RETAINED_REPAIRS = 32;

export const claudeArchitectureStewardRuntime: ArchitectureStewardRuntimePort = {
  async open(runtime, options) {
    if (runtime !== 'claude') throw new ArchitectureStewardHostError('runtime_not_supported');
    const installation = await claudeRuntime.installation!({ timeoutMs: OPEN_TIMEOUT_MS });
    if (installation.kind !== 'available') throw new ArchitectureStewardHostError('runtime_unavailable');
    return claudeRuntime.session(installation, options);
  },
};

const SYSTEM_PROMPT = [
  'repo-harness Architecture Steward opened this session to repair one archctx contract drift finding.',
  'Make the smallest code change that resolves the finding.',
  'Do not edit .archcontext/model and do not weaken architecture constraints.',
  'Leave unrelated files untouched.',
].join(' ');

export interface ArchitectureStewardHostOptions {
  readonly runtime: ArchitectureStewardRuntimePort;
  readonly read_drift: (input: ArchitectureDriftReadTarget, verifyGreen: boolean) => Promise<ContractDriftPacketV1>;
  readonly turn_timeout_ms?: number;
}

export interface ArchitectureDriftReadTarget {
  readonly repository_id: string;
  readonly repository_path: string;
}

export interface ArchitectureRepairDispatchInput {
  readonly repository_id: string;
  readonly repository_path: string;
  readonly finding_id: string;
  readonly runtime: ArchitectureRepairRuntimeId;
}

interface RepairRecord {
  readonly repair_id: string;
  readonly repository_id: string;
  readonly finding_id: string;
  readonly runtime: ArchitectureRepairRuntimeId;
  state: ArchitectureRepairState;
  verification: ArchitectureRepairVerification;
  summary: string;
}

export interface ArchitectureStewardHost {
  readonly dispatch: (input: ArchitectureRepairDispatchInput) => Promise<{ readonly repair_id: string }>;
  readonly view: (repairId: string) => ArchitectureRepairViewV1 | null;
  readonly close: () => Promise<void>;
}

function findActiveFinding(packet: ContractDriftPacketV1, findingId: string): ContractDriftFindingV1 | null {
  return (
    packet.blockers.find((item: ContractDriftFindingV1) => item.id === findingId)
    ?? packet.advisories.find((item: ContractDriftFindingV1) => item.id === findingId)
    ?? null
  );
}

function redactSummary(raw: string): string {
  const cleaned = publicDevActivityText(raw).replace(/\s+/gu, ' ').trim();
  return cleaned.length <= 600 ? cleaned : `${cleaned.slice(0, 597)}...`;
}

/** A runtime whose dispose hangs must not keep its repository locked to one repair. */
async function disposeBounded(session: Session): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    session.dispose().catch(() => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
}

function foldAssistantReply(session: Session, fromIndex: number): string {
  let view = initialSessionView();
  for (const record of session.records().slice(fromIndex)) {
    view = reduceSessionView(view, record);
  }
  const chunks: string[] = [];
  for (const message of view.messages) {
    if (message.kind !== 'turn' && message.kind !== 'activity') continue;
    for (const section of message.sections) {
      for (const part of section.parts) {
        if (part.kind === 'text' && section.agentPath.length === 0) {
          chunks.push(part.text);
        }
      }
    }
  }
  return chunks.join(' ').trim();
}

export function createArchitectureStewardHost(options: ArchitectureStewardHostOptions): ArchitectureStewardHost {
  const repairs = new Map<string, RepairRecord>();
  const activeByRepo = new Map<string, { readonly repair_id: string; readonly controller: AbortController }>();
  const liveSessions = new Set<Session>();
  const pendingWork = new Set<Promise<void>>();
  let closed = false;

  const trimHistory = () => {
    while (repairs.size > MAX_RETAINED_REPAIRS) {
      const oldest = repairs.keys().next().value;
      if (oldest === undefined) break;
      repairs.delete(oldest);
    }
  };

  const track = (work: Promise<unknown>) => {
    const tracked: Promise<void> = work.then(() => {}, () => {}).finally(() => pendingWork.delete(tracked));
    pendingWork.add(tracked);
  };

  return {
    async dispatch(input) {
      if (closed) throw new ArchitectureStewardHostError('runtime_unavailable');
      // One repair per checkout: claim the repository before the first await,
      // so a second dispatch during the drift read or the session open is refused.
      if (activeByRepo.has(input.repository_id)) {
        throw new ArchitectureStewardHostError('repair_active');
      }
      const claim = { repair_id: randomUUID(), controller: new AbortController() };
      activeByRepo.set(input.repository_id, claim);
      const release = () => {
        if (activeByRepo.get(input.repository_id) === claim) activeByRepo.delete(input.repository_id);
      };

      let finding: ContractDriftFindingV1 | null;
      let session: Session;
      try {
        let initialPacket: ContractDriftPacketV1;
        try {
          initialPacket = await options.read_drift(input, false);
        } catch {
          throw new ArchitectureStewardHostError('drift_unavailable');
        }
        finding = findActiveFinding(initialPacket, input.finding_id);
        if (finding === null) {
          throw new ArchitectureStewardHostError('finding_not_active');
        }
        if (closed) throw new ArchitectureStewardHostError('runtime_unavailable');

        // close() waits for this open, and a session that opens after close() is disposed here.
        const opening = (async () => {
          const opened = await options.runtime.open(input.runtime, {
            cwd: input.repository_path,
            launchArgs: architectureRepairClaudeLaunchArgs(),
            userConfiguration: ARCHITECTURE_REPAIR_USER_CONFIGURATION,
            appendSystemPrompt: SYSTEM_PROMPT,
          });
          if (closed) {
            await disposeBounded(opened);
            throw new ArchitectureStewardHostError('runtime_unavailable');
          }
          liveSessions.add(opened);
          return opened;
        })();
        track(opening);
        try {
          session = await opening;
        } catch (error) {
          if (error instanceof ArchitectureStewardHostError) throw error;
          throw new ArchitectureStewardHostError('runtime_unavailable');
        }
      } catch (error) {
        release();
        throw error;
      }

      const repairId = claim.repair_id;
      const { controller } = claim;
      const prompt = renderArchitectureOarRepairPrompt(input.repository_id, finding);
      const recordFrom = session.records().length;
      const record: RepairRecord = {
        repair_id: repairId,
        repository_id: input.repository_id,
        finding_id: input.finding_id,
        runtime: input.runtime,
        state: 'running',
        verification: 'pending',
        summary: redactSummary(finding.humanSummary),
      };
      repairs.set(repairId, record);
      trimHistory();

      const timeoutMs = options.turn_timeout_ms ?? ARCHITECTURE_REPAIR_TURN_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const job = (async () => {
        try {
          const outcome = await promptAndWait(session, prompt, { signal: controller.signal });
          const completed = outcome.kind === 'ended' && outcome.outcome.kind === 'completed';
          record.state = completed ? 'completed' : 'failed';
          const reply = foldAssistantReply(session, recordFrom);
          if (reply.length > 0) {
            record.summary = redactSummary(reply);
          }
        } catch {
          record.state = 'failed';
        } finally {
          clearTimeout(timer);
          try {
            liveSessions.delete(session);
            await disposeBounded(session);
            try {
              const afterPacket = await options.read_drift(input, true);
              // The finding alone can leave while another blocker keeps the light red.
              record.verification = findActiveFinding(afterPacket, input.finding_id) === null && afterPacket.autoExtinguishReady
                ? 'verified_green'
                : 'still_drifting';
            } catch {
              record.verification = 'unavailable';
            }
          } finally {
            release();
          }
        }
      })();
      track(job);

      return { repair_id: repairId };
    },
    view(repairId) {
      if (!isArchitectureRepairId(repairId)) return null;
      const record = repairs.get(repairId);
      if (!record) return null;
      return decodeArchitectureRepairView({
        protocol: ARCHITECTURE_STEWARD_PROTOCOL,
        kind: ARCHITECTURE_REPAIR_VIEW_KIND,
        repair_id: record.repair_id,
        repository_id: record.repository_id,
        finding_id: record.finding_id,
        runtime: record.runtime,
        state: record.state,
        verification: record.verification,
        summary: record.summary,
      });
    },

    async close() {
      closed = true;
      for (const active of activeByRepo.values()) {
        active.controller.abort();
      }
      await Promise.allSettled([...pendingWork]);
      activeByRepo.clear();
      await Promise.allSettled([...liveSessions].map(disposeBounded));
      liveSessions.clear();
    },
  };
}
