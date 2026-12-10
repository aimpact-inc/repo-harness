import { randomUUID } from 'node:crypto';
import type { ContractDriftFindingV1, ContractDriftPacketV1 } from 'archctx-contracts';
import { claudeRuntime, type Session, type SessionOptions } from '@botiverse/oar';
import { initialSessionView, promptAndWait, reduceSessionView } from '@botiverse/oar/observe';
import {
  ARCHITECTURE_REPAIR_VIEW_KIND,
  ARCHITECTURE_STEWARD_PROTOCOL,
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
  'You are an external coding agent dispatched via OAR by repo-harness Architecture Steward.',
  'Apply the minimal code refactoring required to resolve the specified archctx ContractDriftFindingV1 without weakening .archcontext/model architecture constraints.',
  'Keep unrelated files untouched and verify with the provided archctx checkpoint command before finishing.',
].join(' ');

export interface ArchitectureStewardHostOptions {
  readonly runtime: ArchitectureStewardRuntimePort;
  readonly read_drift: (repoPath: string, verifyGreen: boolean) => Promise<ContractDriftPacketV1> | ContractDriftPacketV1;
  readonly after_verified_green?: (repositoryId: string) => void;
  readonly turn_timeout_ms?: number;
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

  const trimHistory = () => {
    while (repairs.size > MAX_RETAINED_REPAIRS) {
      const oldest = repairs.keys().next().value;
      if (oldest === undefined) break;
      repairs.delete(oldest);
    }
  };

  return {
    async dispatch(input) {
      if (activeByRepo.has(input.repository_id)) {
        throw new ArchitectureStewardHostError('repair_active');
      }
      let initialPacket: ContractDriftPacketV1;
      try {
        initialPacket = await options.read_drift(input.repository_path, false);
      } catch {
        throw new ArchitectureStewardHostError('drift_unavailable');
      }
      const finding = findActiveFinding(initialPacket, input.finding_id);
      if (finding === null) {
        throw new ArchitectureStewardHostError('finding_not_active');
      }

      const repairId = randomUUID();
      const prompt = renderArchitectureOarRepairPrompt(input.repository_id, finding);
      let session: Session;
      try {
        session = await options.runtime.open(input.runtime, {
          cwd: input.repository_path,
          appendSystemPrompt: SYSTEM_PROMPT,
        });
      } catch (error) {
        if (error instanceof ArchitectureStewardHostError) throw error;
        throw new ArchitectureStewardHostError('runtime_unavailable');
      }

      liveSessions.add(session);
      const recordFrom = session.records().length;
      const controller = new AbortController();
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
      activeByRepo.set(input.repository_id, { repair_id: repairId, controller });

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
          liveSessions.delete(session);
          await session.dispose().catch(() => {});
          try {
            const afterPacket = await options.read_drift(input.repository_path, true);
            const stillPresent = findActiveFinding(afterPacket, input.finding_id) !== null;
            record.verification = !stillPresent ? 'verified_green' : 'still_drifting';
            if (record.verification === 'verified_green') {
              options.after_verified_green?.(input.repository_id);
            }
          } catch {
            record.verification = 'unavailable';
          }
          activeByRepo.delete(input.repository_id);
        }
      })();
      const tracked = job.finally(() => pendingWork.delete(tracked));
      pendingWork.add(tracked);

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
      for (const active of activeByRepo.values()) {
        active.controller.abort();
      }
      await Promise.allSettled([...pendingWork]);
      activeByRepo.clear();
      await Promise.allSettled([...liveSessions].map(session => session.dispose()));
      liveSessions.clear();
    },
  };
}
