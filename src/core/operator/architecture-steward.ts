import type {
  ActiveIntentSummaryV1,
  ContractDriftFindingV1,
  ContractDriftPacketV1,
  DriftComparisonScope,
  DriftFindingKind,
  DriftLight,
  DriftVisualLensKind,
  IntentSeverity,
} from 'archctx-contracts';
import {
  DRIFT_COMPARISON_SCOPES,
  DRIFT_FINDING_KINDS,
  DRIFT_LIGHTS,
  DRIFT_VISUAL_LENS_KINDS,
  INTENT_SEVERITIES,
} from 'archctx-contracts';
import { isRecord } from '../evidence/is-record';
import { isPublicRepoPath, publicDevActivityText } from '../public-projections/public-text';
export const ARCHITECTURE_CONTRACT_DRIFT_PROTOCOL = 2 as const;
export const ARCHITECTURE_CONTRACT_DRIFT_KIND = 'architecture_contract_drift' as const;
/**
 * What archctx's own intent check covers. `unconfigured`: the repository has no
 * intent profile, so nothing was checked. `unavailable`: archctx could not
 * evaluate the profiles. Neither is a pass.
 */
export const ARCHITECTURE_INTENT_MEASUREMENTS = ['evaluated', 'unconfigured', 'unavailable'] as const satisfies readonly ContractDriftPacketV1['measurement'][];
export type ArchitectureIntentMeasurement = (typeof ARCHITECTURE_INTENT_MEASUREMENTS)[number];

const REPOSITORY_ID_SOURCE = '([A-Za-z0-9][A-Za-z0-9._-]{0,127})';

export const OPERATOR_ARCHITECTURE_DRIFT_ROUTE = new RegExp(
  `^\\/api\\/v1\\/repositories\\/${REPOSITORY_ID_SOURCE}\\/architecture\\/drift$`,
  'u',
);
const REPOSITORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const FINDING_ID_PATTERN = /^drift_[a-f0-9]{16}$/u;
const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const TEXT_MAX_CHARS = 4096;

export interface PublicArchitectureDriftFindingV1 {
  readonly id: string;
  readonly kind: DriftFindingKind;
  readonly visual_lens: DriftVisualLensKind;
  readonly affected_nodes: readonly string[];
  readonly diff_attribution: {
    readonly file: string | null;
    readonly added_lines: readonly number[];
    readonly offending_specifier: string | null;
  };
  readonly blast_radius: {
    readonly upstream_callers: readonly string[];
    readonly downstream_targets: readonly string[];
  };
  readonly human_summary: string;
  readonly agent_repair_directive: {
    readonly why: string;
    readonly how_to_fix: string;
    readonly verify_command: string;
  };
  readonly profile_id: string | null;
  readonly invariant_id: string | null;
  readonly severity: IntentSeverity | null;
}

export interface ArchitectureContractDriftViewV1 {
  readonly protocol: typeof ARCHITECTURE_CONTRACT_DRIFT_PROTOCOL;
  readonly kind: typeof ARCHITECTURE_CONTRACT_DRIFT_KIND;
  readonly repository_id: string;
  readonly base_sha: string;
  readonly head_sha: string;
  /** The intent state only. The constraint verdict of the working tree is in the architecture map. */
  readonly measurement: ArchitectureIntentMeasurement;
  readonly light: DriftLight;
  readonly auto_extinguish_ready: boolean;
  readonly active_intents: readonly ActiveIntentSummaryV1[];
  readonly blockers: readonly PublicArchitectureDriftFindingV1[];
  readonly advisories: readonly PublicArchitectureDriftFindingV1[];
  readonly provenance: {
    readonly comparison_scope: DriftComparisonScope;
    readonly projection_fresh: boolean;
    readonly files_evaluated: number;
    readonly hunks_evaluated: number;
  };
  readonly packet_digest: string;
}

function redactText(value: string): string {
  const cleaned = publicDevActivityText(value).trim();
  return cleaned.length <= TEXT_MAX_CHARS ? cleaned : cleaned.slice(0, TEXT_MAX_CHARS);
}

function projectFinding(finding: ContractDriftFindingV1): PublicArchitectureDriftFindingV1 {
  return Object.freeze({
    id: finding.id,
    kind: finding.kind,
    visual_lens: finding.visualLens,
    affected_nodes: Object.freeze(finding.affectedNodes.map(redactText).filter(Boolean)),
    diff_attribution: Object.freeze({
      file: isPublicRepoPath(finding.diffAttribution.file) ? finding.diffAttribution.file : null,
      added_lines: Object.freeze([...finding.diffAttribution.addedLines]),
      offending_specifier:
        finding.diffAttribution.offendingSpecifier === null
          ? null
          : redactText(finding.diffAttribution.offendingSpecifier),
    }),
    blast_radius: Object.freeze({
      upstream_callers: Object.freeze(finding.blastRadius.upstreamCallers.map(redactText).filter(Boolean)),
      downstream_targets: Object.freeze(finding.blastRadius.downstreamTargets.map(redactText).filter(Boolean)),
    }),
    human_summary: redactText(finding.humanSummary),
    agent_repair_directive: Object.freeze({
      why: redactText(finding.agentRepairDirective.why),
      how_to_fix: redactText(finding.agentRepairDirective.howToFix),
      verify_command: redactText(finding.agentRepairDirective.verifyCommand),
    }),
    profile_id: finding.profileId ? redactText(finding.profileId) : null,
    invariant_id: finding.invariantId ? redactText(finding.invariantId) : null,
    severity: finding.severity ?? null,
  });
}

/**
 * Redacts a live `ContractDriftPacketV1` into a browser-safe snapshot: omits
 * `worktreePath` completely and scrubs every prose and path field.
 */
export function projectPublicContractDrift(
  repositoryId: string,
  packet: ContractDriftPacketV1,
): ArchitectureContractDriftViewV1 {
  return decodeArchitectureContractDriftView({
    protocol: ARCHITECTURE_CONTRACT_DRIFT_PROTOCOL,
    kind: ARCHITECTURE_CONTRACT_DRIFT_KIND,
    repository_id: repositoryId,
    base_sha: redactText(packet.baseSha),
    head_sha: redactText(packet.headSha),
    measurement: packet.measurement,
    light: packet.light,
    auto_extinguish_ready: packet.autoExtinguishReady,
    active_intents: packet.activeIntents.map((intent: ActiveIntentSummaryV1) => ({
      id: redactText(intent.id),
      title: redactText(intent.title),
    })),
    blockers: packet.blockers.map(projectFinding),
    advisories: packet.advisories.map(projectFinding),
    provenance: {
      comparison_scope: packet.provenance.comparisonScope,
      projection_fresh: packet.provenance.projectionFresh,
      files_evaluated: packet.provenance.filesEvaluated,
      hunks_evaluated: packet.provenance.hunksEvaluated,
    },
    packet_digest: packet.packetDigest,
  });
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function boundedString(value: unknown, min = 1, max = TEXT_MAX_CHARS): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function decodePublicFinding(value: unknown): PublicArchitectureDriftFindingV1 {
  if (
    !isRecord(value)
    || !exactKeys(value, [
      'id',
      'kind',
      'visual_lens',
      'affected_nodes',
      'diff_attribution',
      'blast_radius',
      'human_summary',
      'agent_repair_directive',
      'profile_id',
      'invariant_id',
      'severity',
    ])
    || typeof value.id !== 'string'
    || !FINDING_ID_PATTERN.test(value.id)
    || !(DRIFT_FINDING_KINDS as readonly unknown[]).includes(value.kind)
    || !(DRIFT_VISUAL_LENS_KINDS as readonly unknown[]).includes(value.visual_lens)
    || !Array.isArray(value.affected_nodes)
    || !value.affected_nodes.every(item => boundedString(item))
    || !isRecord(value.diff_attribution)
    || !exactKeys(value.diff_attribution, ['file', 'added_lines', 'offending_specifier'])
    || !(value.diff_attribution.file === null || (typeof value.diff_attribution.file === 'string' && isPublicRepoPath(value.diff_attribution.file)))
    || !Array.isArray(value.diff_attribution.added_lines)
    || !value.diff_attribution.added_lines.every(positiveInt)
    || !(value.diff_attribution.offending_specifier === null || boundedString(value.diff_attribution.offending_specifier))
    || !isRecord(value.blast_radius)
    || !exactKeys(value.blast_radius, ['upstream_callers', 'downstream_targets'])
    || !Array.isArray(value.blast_radius.upstream_callers)
    || !value.blast_radius.upstream_callers.every(item => boundedString(item))
    || !Array.isArray(value.blast_radius.downstream_targets)
    || !value.blast_radius.downstream_targets.every(item => boundedString(item))
    || !boundedString(value.human_summary)
    || !isRecord(value.agent_repair_directive)
    || !exactKeys(value.agent_repair_directive, ['why', 'how_to_fix', 'verify_command'])
    || !boundedString(value.agent_repair_directive.why)
    || !boundedString(value.agent_repair_directive.how_to_fix)
    || !boundedString(value.agent_repair_directive.verify_command)
    || !(value.profile_id === null || boundedString(value.profile_id))
    || !(value.invariant_id === null || boundedString(value.invariant_id))
    || !(value.severity === null || (INTENT_SEVERITIES as readonly unknown[]).includes(value.severity))
  ) {
    throw new Error('architecture_contract_drift_invalid');
  }
  return Object.freeze({
    id: value.id,
    kind: value.kind as DriftFindingKind,
    visual_lens: value.visual_lens as DriftVisualLensKind,
    affected_nodes: Object.freeze([...(value.affected_nodes as string[])]),
    diff_attribution: Object.freeze({
      file: value.diff_attribution.file as string | null,
      added_lines: Object.freeze([...(value.diff_attribution.added_lines as number[])]),
      offending_specifier: value.diff_attribution.offending_specifier as string | null,
    }),
    blast_radius: Object.freeze({
      upstream_callers: Object.freeze([...(value.blast_radius.upstream_callers as string[])]),
      downstream_targets: Object.freeze([...(value.blast_radius.downstream_targets as string[])]),
    }),
    human_summary: value.human_summary,
    agent_repair_directive: Object.freeze({
      why: value.agent_repair_directive.why,
      how_to_fix: value.agent_repair_directive.how_to_fix,
      verify_command: value.agent_repair_directive.verify_command,
    }),
    profile_id: value.profile_id as string | null,
    invariant_id: value.invariant_id as string | null,
    severity: value.severity as IntentSeverity | null,
  });
}

export function decodeArchitectureContractDriftView(value: unknown): ArchitectureContractDriftViewV1 {
  if (
    !isRecord(value)
    || !exactKeys(value, [
      'protocol',
      'kind',
      'repository_id',
      'base_sha',
      'head_sha',
      'measurement',
      'light',
      'auto_extinguish_ready',
      'active_intents',
      'blockers',
      'advisories',
      'provenance',
      'packet_digest',
    ])
    || value.protocol !== ARCHITECTURE_CONTRACT_DRIFT_PROTOCOL
    || value.kind !== ARCHITECTURE_CONTRACT_DRIFT_KIND
    || typeof value.repository_id !== 'string'
    || !REPOSITORY_ID_PATTERN.test(value.repository_id)
    || !boundedString(value.base_sha)
    || !boundedString(value.head_sha)
    || !(ARCHITECTURE_INTENT_MEASUREMENTS as readonly unknown[]).includes(value.measurement)
    || !(DRIFT_LIGHTS as readonly unknown[]).includes(value.light)
    || typeof value.auto_extinguish_ready !== 'boolean'
    || !Array.isArray(value.active_intents)
    || !Array.isArray(value.blockers)
    || !Array.isArray(value.advisories)
    || !isRecord(value.provenance)
    || !exactKeys(value.provenance, ['comparison_scope', 'projection_fresh', 'files_evaluated', 'hunks_evaluated'])
    || !(DRIFT_COMPARISON_SCOPES as readonly unknown[]).includes(value.provenance.comparison_scope)
    || typeof value.provenance.projection_fresh !== 'boolean'
    || !nonNegativeInt(value.provenance.files_evaluated)
    || !nonNegativeInt(value.provenance.hunks_evaluated)
    || typeof value.packet_digest !== 'string'
    || !SHA256_DIGEST_PATTERN.test(value.packet_digest)
  ) {
    throw new Error('architecture_contract_drift_invalid');
  }
  const activeIntents = value.active_intents.map((entry): ActiveIntentSummaryV1 => {
    if (!isRecord(entry) || !exactKeys(entry, ['id', 'title']) || !boundedString(entry.id) || !boundedString(entry.title)) {
      throw new Error('architecture_contract_drift_invalid');
    }
    return Object.freeze({ id: entry.id, title: entry.title });
  });
  return Object.freeze({
    protocol: ARCHITECTURE_CONTRACT_DRIFT_PROTOCOL,
    kind: ARCHITECTURE_CONTRACT_DRIFT_KIND,
    repository_id: value.repository_id,
    base_sha: value.base_sha,
    head_sha: value.head_sha,
    measurement: value.measurement as ArchitectureIntentMeasurement,
    light: value.light as DriftLight,
    auto_extinguish_ready: value.auto_extinguish_ready,
    active_intents: Object.freeze(activeIntents),
    blockers: Object.freeze(value.blockers.map(decodePublicFinding)),
    advisories: Object.freeze(value.advisories.map(decodePublicFinding)),
    provenance: Object.freeze({
      comparison_scope: value.provenance.comparison_scope as DriftComparisonScope,
      projection_fresh: value.provenance.projection_fresh,
      files_evaluated: value.provenance.files_evaluated,
      hunks_evaluated: value.provenance.hunks_evaluated,
    }),
    packet_digest: value.packet_digest,
  });
}

/** A UI handoff describes observed evidence, never permission. Compare the exact current packet. */
export function observedArchitectureFinding(view: ArchitectureContractDriftViewV1, repositoryId: string, findingId: string, digest: string): PublicArchitectureDriftFindingV1 | null {
  if (view.repository_id !== repositoryId || view.measurement !== 'evaluated' || view.packet_digest !== digest) return null;
  return [...view.blockers, ...view.advisories].find(finding => finding.id === findingId) ?? null;
}
