import type { Json } from 'archctx-contracts';
import { isRecord } from '../evidence/is-record';
import { containsSecret } from '../security/secret-patterns';
import type { GeneratedSummaryFreshness } from './projection';

export class ModuleReadError extends Error {
  constructor(public readonly code: string, public readonly path?: string) { super(path ? `${code}: ${path}` : code); }
}

export type ModelNodeKind = string;

export interface ModuleState {
  model_valid: 'valid' | 'invalid' | 'unknown';
  generated_summary: 'fresh' | 'stale' | 'unknown';
  section3: 'present' | 'pending';
}
export interface ModelNode {
  id: string;
  kind: ModelNodeKind;
  name: string;
  status: string;
  summary: string;
  parent?: string;
  responsibilities?: string[];
  notes?: string[];
  source?: { include?: string[]; exclude?: string[]; entrypoints?: { id: string; path: string; symbols: { name: string; sinks: { id: string; path: string; symbol: string }[] }[] }[] };
  extensions?: { verification?: string[] };
}
export interface ModelRelation { id: string; kind: string; source: string; target: string; intent: string }
export type ModelFlow = { id: string; capabilityId: string; name: string } & (
  | { applicability: 'required'; participants: { id: string; nodeId: string }[]; steps: Json[]; outcomes: Json[] }
  | { applicability: 'not-applicable'; rationale: string }
);
type GraphRole = 'center' | 'child' | 'caller' | 'callee';
export type GraphNode = { id: string; kind: ModelNodeKind; name: string; role: GraphRole }
  | { id: string; kind: 'group'; role: 'caller' | 'callee'; count: number; members: { id: string; name: string }[] };
export type GroupGraphNode = Extract<GraphNode, { kind: 'group' }>;
export function isGroupNode(node: GraphNode): node is GroupGraphNode { return node.kind === 'group'; }
/** ArchContext reads every relation from source to target. */
export interface ModuleGraph {
  center: string;
  nodes: GraphNode[];
  edges: { source: string; target: string; intent: string; relation_kind: string; direction: 'directed' }[];
}
export interface LinkedModuleDoc { path: string; kind: 'contract' | 'plan' | 'adr'; status: string | null }
/** The declared source footprint. ArchContext owns the glob rules; this is a copy for readers. */
export interface SourceFootprint { include: string[]; exclude: string[] }
export interface ModuleComponent { id: string; kind: ModelNodeKind; name: string; summary: string; source: SourceFootprint }
export interface ModuleDetailV1 {
  schema_version: 'repo-harness.architecture-module.v1';
  commit: string;
  module: {
    id: string; name: string; status: string; summary: string; responsibilities: string[]; notes: string[];
    source: SourceFootprint; entrypoints: NonNullable<ModelNode['source']>['entrypoints']; verification: string[]; components: ModuleComponent[];
  };
  graph: ModuleGraph;
  flows: ModelFlow[];
  section3: string | null;
  linked_docs: LinkedModuleDoc[];
  state: ModuleState;
}
export interface ModuleIndexV1 {
  schema_version: 'repo-harness.architecture-modules.v1';
  commit: string;
  modules: { id: string; domain: string; name: string; status: string; components: number; state: ModuleState }[];
}

/** Without a check result the state stays unknown. A module whose document path has a stale target is stale. */
export function generatedSummaryState(freshness: GeneratedSummaryFreshness | null, docPath: string): ModuleState['generated_summary'] {
  if (freshness === null) return 'unknown';
  if (freshness.stalePaths.has(docPath)) return 'stale';
  return freshness.complete ? 'fresh' : 'unknown';
}

function footprint(node: ModelNode): SourceFootprint {
  return { include: node.source?.include ?? [], exclude: node.source?.exclude ?? [] };
}

/** Parent is containment. Only explicit relations become edges. */
export function moduleGraph(center: string, nodes: readonly ModelNode[], relations: readonly ModelRelation[]): ModuleGraph {
  const local = new Set(nodes.filter(node => node.id === center || node.parent === center).map(node => node.id));
  const edges = relations.filter(relation => local.has(relation.source) || local.has(relation.target))
    .sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const roles = new Map<string, GraphRole>();
  for (const id of local) roles.set(id, id === center ? 'center' : 'child');
  for (const edge of edges) {
    if (!local.has(edge.source)) roles.set(edge.source, 'caller');
    if (!local.has(edge.target) && !roles.has(edge.target)) roles.set(edge.target, 'callee');
  }
  const projected: GraphNode[] = [...roles].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([id, role]) => {
    const node = byId.get(id);
    if (!node) throw new ModuleReadError('model_relation_target_invalid', id);
    return { id, name: node.name, kind: node.kind, role };
  });
  const remap = new Map<string, string>();
  for (const role of ['caller', 'callee'] as const) {
    const side = projected.filter(node => node.role === role);
    if (side.length <= 8) continue;
    const members = side.slice(8).map(node => ({ id: node.id, name: 'name' in node ? node.name : node.id }));
    const id = `group.${role}.${center}`;
    members.forEach(member => remap.set(member.id, id));
    projected.push({ id, kind: 'group', role, count: members.length, members });
  }
  return {
    center,
    nodes: projected.filter(node => !remap.has(node.id)),
    edges: edges.map(edge => ({ source: remap.get(edge.source) ?? edge.source, target: remap.get(edge.target) ?? edge.target,
      intent: edge.intent, relation_kind: edge.kind, direction: 'directed' as const })),
  };
}

export function moduleDetail(commit: string, node: ModelNode, nodes: readonly ModelNode[], relations: readonly ModelRelation[],
  flows: readonly ModelFlow[], section3: string | null, linkedDocs: LinkedModuleDoc[],
  state: Pick<ModuleState, 'model_valid' | 'generated_summary'>): ModuleDetailV1 {
  const graph = moduleGraph(node.id, nodes, relations);
  const local = new Set(nodes.filter(item => item.id === node.id || item.parent === node.id).map(item => item.id));
  const components = nodes.filter(item => item.parent === node.id).sort((a, b) => a.id.localeCompare(b.id, 'en'))
    .map(item => ({ id: item.id, kind: item.kind, name: item.name, summary: item.summary, source: footprint(item) }));
  return {
    schema_version: 'repo-harness.architecture-module.v1', commit,
    module: { id: node.id, name: node.name, status: node.status, summary: node.summary,
      responsibilities: node.responsibilities ?? [], notes: node.notes ?? [], source: footprint(node),
      entrypoints: node.source?.entrypoints ?? [], verification: node.extensions?.verification ?? [], components },
    graph, flows: flows.filter(flow => flow.capabilityId === node.id || (flow.applicability === 'required' && flow.participants.some(participant => local.has(participant.nodeId))))
      .sort((a, b) => a.id.localeCompare(b.id, 'en')),
    section3, linked_docs: linkedDocs,
    state: { ...state, section3: section3 ? 'present' : 'pending' },
  };
}

export const ARCHITECTURE_SLICE_SCHEMA = 'repo-harness.architecture-slice.v1' as const;
export const SLICE_REFERENCE_POLICIES = ['omit', 'name-only', 'include'] as const;
export type SliceReferencePolicy = (typeof SLICE_REFERENCE_POLICIES)[number];
export const SLICE_HIDE_FIELDS = ['source', 'notes', 'decisions', 'flows', 'section3', 'verification'] as const;
export type SliceHideField = (typeof SLICE_HIDE_FIELDS)[number];
export const SLICE_FORMATS = ['llms', 'llms-full', 'json'] as const;
export type SliceFormat = (typeof SLICE_FORMATS)[number];

export class SliceError extends Error {
  constructor(
    public readonly code: string,
    public readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'SliceError';
  }
}

export interface SliceSelectionOptions {
  readonly capabilities?: readonly string[];
  readonly domains?: readonly string[];
  readonly exclude?: readonly string[];
  readonly references?: SliceReferencePolicy;
  readonly hide?: readonly SliceHideField[];
  readonly title?: string;
  readonly audience?: string;
}

export interface SliceSelection {
  readonly capabilities: readonly string[];
  readonly domains: readonly string[];
  readonly exclude: readonly string[];
  readonly references: SliceReferencePolicy;
  readonly hide: readonly SliceHideField[];
  readonly title?: string;
  readonly audience?: string;
}

export type SlicedNodeEntrypoint = NonNullable<NonNullable<ModelNode['source']>['entrypoints']>[number];

export interface SlicedNode {
  readonly id: string;
  readonly kind: ModelNodeKind;
  readonly name: string;
  readonly status: string;
  readonly summary: string;
  readonly layer?: string;
  readonly parent?: string;
  readonly domain?: string;
  readonly module_path?: string;
  readonly responsibilities: readonly string[];
  readonly notes?: readonly string[];
  readonly source?: SourceFootprint;
  readonly entrypoints?: readonly SlicedNodeEntrypoint[];
  readonly verification?: readonly string[];
  readonly section3?: string;
}

export interface SlicedRedactedNode {
  readonly id: string;
  readonly kind: ModelNodeKind;
  readonly name: string;
  readonly redacted: true;
}

export interface SlicedEdge {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly target: string;
  readonly intent: string;
  readonly cross_boundary: boolean;
}

export interface SlicedFlowParticipant {
  readonly id: string;
  readonly node_id: string;
}

export interface SlicedFlowStep {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string;
}

export interface SlicedFlowOutcome {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly terminal_participant: string;
  readonly terminal_label: string;
}

export interface SlicedFlow {
  readonly id: string;
  readonly capability_id: string;
  readonly name: string;
  readonly applicability: 'required' | 'not-applicable';
  readonly rationale?: string;
  readonly participants: readonly SlicedFlowParticipant[];
  readonly steps: readonly SlicedFlowStep[];
  readonly outcomes: readonly SlicedFlowOutcome[];
}

export interface SlicedDecision {
  readonly id: string;
  readonly title: string;
  readonly status: string | null;
  readonly decided_at: string | null;
  readonly applies_to: readonly string[];
  readonly supersedes: readonly string[];
  readonly path: string;
}

export interface SliceReport {
  readonly total_model_nodes: number;
  readonly selected_nodes: number;
  readonly selected_capabilities: number;
  readonly selected_components: number;
  readonly external_nodes: number;
  readonly excluded_nodes: number;
  readonly edges: number;
  readonly cross_boundary_edges: number;
  readonly flows: number;
  readonly decisions: number;
  readonly hidden_fields: readonly SliceHideField[];
}

export interface ArchitectureSliceV1 {
  readonly schema_version: typeof ARCHITECTURE_SLICE_SCHEMA;
  readonly snapshot: {
    readonly source: 'ref' | 'worktree';
    readonly commit: string;
    readonly input_digest: string;
  };
  readonly selection: SliceSelection;
  readonly layers: readonly string[];
  readonly nodes: readonly SlicedNode[];
  readonly external_nodes: readonly SlicedRedactedNode[];
  readonly edges: readonly SlicedEdge[];
  readonly flows: readonly SlicedFlow[];
  readonly decisions: readonly SlicedDecision[];
  readonly report: SliceReport;
}

const SLICE_REFERENCE_POLICY_SET: ReadonlySet<string> = new Set(SLICE_REFERENCE_POLICIES);
const SLICE_HIDE_FIELD_SET: ReadonlySet<string> = new Set(SLICE_HIDE_FIELDS);

function compareId(left: string, right: string): number {
  return left.localeCompare(right, 'en');
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function normalizeStringList(values: readonly string[] | undefined, optionName: string): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new SliceError('slice_option_invalid', `${optionName} must be an array of strings`);
  const unique = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new SliceError('slice_option_invalid', `${optionName} entries must be non-empty strings`);
    }
    unique.add(item.trim());
  }
  return [...unique].sort(compareId);
}

function normalizeOptionalLabel(value: string | undefined, optionName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new SliceError('slice_option_invalid', `${optionName} must be a string`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export type SliceNativeModelRecord = Readonly<Record<string, unknown>>;

export interface SliceCapabilityProfile {
  readonly nodeId: string;
  readonly domain: string;
  readonly modulePath: string;
  readonly verification?: readonly string[] | null;
}

export interface SliceContextDocument {
  readonly path: string;
  readonly section3: { readonly state: string; readonly body: string | null };
}

export interface SliceContextDecision {
  readonly id: string;
  readonly title: string;
  readonly status: string | null;
  readonly decidedAt: string | null;
  readonly appliesTo: readonly string[];
  readonly supersedes: readonly string[];
  readonly path: string;
}

export interface SliceContextInput {
  readonly snapshot:
    | { readonly source: 'ref'; readonly commitSha: string }
    | { readonly source: 'worktree'; readonly headSha: string };
  readonly inputDigest: string;
  readonly model: {
    readonly layers?: readonly string[];
    readonly nodes: readonly SliceNativeModelRecord[];
    readonly relations: readonly SliceNativeModelRecord[];
    readonly flows: readonly SliceNativeModelRecord[];
  };
  readonly capabilityProfiles: readonly SliceCapabilityProfile[];
  readonly documents: readonly SliceContextDocument[];
  readonly decisions: readonly SliceContextDecision[];
}

function assertNoSecretInValue(value: unknown, seen = new WeakSet<object>()): void {
  if (typeof value === 'string') {
    if (containsSecret(value)) {
      throw new SliceError('slice_secret_detected', 'selected architecture slice contains a secret pattern');
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretInValue(item, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (containsSecret(key)) {
      throw new SliceError('slice_secret_detected', 'selected architecture slice contains a secret pattern');
    }
    assertNoSecretInValue(entry, seen);
  }
}

function extractEntrypoints(raw: SliceNativeModelRecord): SlicedNodeEntrypoint[] {
  if (!isRecord(raw.source) || !Array.isArray(raw.source.entrypoints)) return [];
  const result: SlicedNodeEntrypoint[] = [];
  for (const entry of raw.source.entrypoints) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.path !== 'string') continue;
    const symbols: SlicedNodeEntrypoint['symbols'] = [];
    if (Array.isArray(entry.symbols)) {
      for (const sym of entry.symbols) {
        if (!isRecord(sym) || typeof sym.name !== 'string') continue;
        const sinks: SlicedNodeEntrypoint['symbols'][number]['sinks'] = [];
        if (Array.isArray(sym.sinks)) {
          for (const sink of sym.sinks) {
            if (!isRecord(sink) || typeof sink.id !== 'string' || typeof sink.path !== 'string' || typeof sink.symbol !== 'string') continue;
            sinks.push({ id: sink.id, path: sink.path, symbol: sink.symbol });
          }
        }
        symbols.push({ name: sym.name, sinks });
      }
    }
    result.push({ id: entry.id, path: entry.path, symbols });
  }
  return result;
}

function extractFlow(raw: SliceNativeModelRecord): SlicedFlow | null {
  if (typeof raw.id !== 'string' || typeof raw.capabilityId !== 'string' || typeof raw.name !== 'string') return null;
  if (raw.applicability === 'not-applicable') {
    return {
      id: raw.id,
      capability_id: raw.capabilityId,
      name: raw.name,
      applicability: 'not-applicable',
      ...(typeof raw.rationale === 'string' ? { rationale: raw.rationale } : {}),
      participants: [],
      steps: [],
      outcomes: [],
    };
  }
  if (raw.applicability !== 'required') return null;
  const participants: SlicedFlowParticipant[] = [];
  if (Array.isArray(raw.participants)) {
    for (const participant of raw.participants) {
      if (isRecord(participant) && typeof participant.id === 'string' && typeof participant.nodeId === 'string') {
        participants.push({ id: participant.id, node_id: participant.nodeId });
      }
    }
  }
  const steps: SlicedFlowStep[] = [];
  if (Array.isArray(raw.steps)) {
    for (const step of raw.steps) {
      if (isRecord(step) && typeof step.id === 'string' && typeof step.from === 'string' && typeof step.to === 'string') {
        steps.push({
          id: step.id,
          from: step.from,
          to: step.to,
          label: typeof step.label === 'string' ? step.label : step.id,
        });
      }
    }
  }
  const outcomes: SlicedFlowOutcome[] = [];
  if (Array.isArray(raw.outcomes)) {
    for (const outcome of raw.outcomes) {
      if (
        isRecord(outcome)
        && typeof outcome.id === 'string'
        && typeof outcome.kind === 'string'
        && typeof outcome.label === 'string'
        && isRecord(outcome.terminal)
        && typeof outcome.terminal.participant === 'string'
        && typeof outcome.terminal.label === 'string'
      ) {
        outcomes.push({
          id: outcome.id,
          kind: outcome.kind,
          label: outcome.label,
          terminal_participant: outcome.terminal.participant,
          terminal_label: outcome.terminal.label,
        });
      }
    }
  }
  return {
    id: raw.id,
    capability_id: raw.capabilityId,
    name: raw.name,
    applicability: 'required',
    participants,
    steps,
    outcomes,
  };
}

function collectWithDescendants(
  seeds: Iterable<string>,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const result = new Set<string>();
  const queue: string[] = [];
  for (const id of seeds) {
    if (!result.has(id)) {
      result.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

/**
 * Project a deterministic, audience-scoped subgraph from an ArchContext native context export.
 * Enforces strict selector validation, hard exclusions, boundary reference policies, and field hiding.
 */
export function selectArchitectureSlice(
  context: SliceContextInput,
  options: SliceSelectionOptions = {},
): ArchitectureSliceV1 {
  const references: SliceReferencePolicy = options.references === undefined ? 'name-only' : options.references;
  if (typeof references !== 'string' || !SLICE_REFERENCE_POLICY_SET.has(references)) {
    throw new SliceError('slice_option_invalid', `invalid references policy: ${String(options.references)}`);
  }

  const rawHide = options.hide ?? [];
  if (!Array.isArray(rawHide)) {
    throw new SliceError('slice_option_invalid', 'hide must be an array of field names');
  }
  const hideSet = new Set<SliceHideField>();
  for (const field of rawHide) {
    if (typeof field !== 'string' || !SLICE_HIDE_FIELD_SET.has(field)) {
      throw new SliceError('slice_option_invalid', `invalid hide field: ${String(field)}`);
    }
    hideSet.add(field as SliceHideField);
  }
  const hide = [...hideSet].sort(compareId) as SliceHideField[];

  const capabilities = normalizeStringList(options.capabilities, 'capabilities');
  const domains = normalizeStringList(options.domains, 'domains');
  const exclude = normalizeStringList(options.exclude, 'exclude');
  const title = normalizeOptionalLabel(options.title, 'title');
  const audience = normalizeOptionalLabel(options.audience, 'audience');

  const nodesById = new Map<string, SliceNativeModelRecord>();
  const childrenByParent = new Map<string, string[]>();
  const allCapabilityIds = new Set<string>();
  for (const rawNode of context.model.nodes) {
    if (typeof rawNode.id !== 'string') continue;
    nodesById.set(rawNode.id, rawNode);
    if (rawNode.kind === 'capability') allCapabilityIds.add(rawNode.id);
    if (typeof rawNode.parent === 'string') {
      const list = childrenByParent.get(rawNode.parent) ?? [];
      list.push(rawNode.id);
      childrenByParent.set(rawNode.parent, list);
    }
  }

  const profilesByNodeId = new Map<string, SliceCapabilityProfile>();
  const capabilityIdsByDomain = new Map<string, string[]>();
  for (const profile of context.capabilityProfiles) {
    profilesByNodeId.set(profile.nodeId, profile);
    const list = capabilityIdsByDomain.get(profile.domain) ?? [];
    list.push(profile.nodeId);
    capabilityIdsByDomain.set(profile.domain, list);
  }

  const section3ByDocPath = new Map<string, string>();
  for (const doc of context.documents) {
    if (doc.section3.state === 'present' && typeof doc.section3.body === 'string') {
      const trimmed = doc.section3.body.trim();
      if (trimmed.length > 0) section3ByDocPath.set(doc.path, trimmed);
    }
  }

  for (const capId of capabilities) {
    if (!allCapabilityIds.has(capId)) {
      throw new SliceError('slice_selector_unknown', `unknown capability: ${capId}`);
    }
  }
  for (const domain of domains) {
    const matched = capabilityIdsByDomain.get(domain);
    if (!matched || matched.length === 0) {
      throw new SliceError('slice_selector_unknown', `unknown domain: ${domain}`);
    }
  }

  const seedCapabilities = new Set<string>();
  if (capabilities.length === 0 && domains.length === 0) {
    for (const capId of allCapabilityIds) seedCapabilities.add(capId);
  } else {
    for (const capId of capabilities) seedCapabilities.add(capId);
    for (const domain of domains) {
      for (const capId of capabilityIdsByDomain.get(domain) ?? []) seedCapabilities.add(capId);
    }
  }

  const selectedIds = collectWithDescendants(seedCapabilities, childrenByParent);
  const excludedIds = collectWithDescendants(exclude, childrenByParent);
  for (const id of excludedIds) selectedIds.delete(id);

  const parsedRelations: Array<{ id: string; kind: string; source: string; target: string; intent: string }> = [];
  for (const rawRel of context.model.relations) {
    if (
      typeof rawRel.id !== 'string'
      || typeof rawRel.kind !== 'string'
      || typeof rawRel.source !== 'string'
      || typeof rawRel.target !== 'string'
      || typeof rawRel.intent !== 'string'
    ) continue;
    parsedRelations.push({
      id: rawRel.id,
      kind: rawRel.kind,
      source: rawRel.source,
      target: rawRel.target,
      intent: rawRel.intent,
    });
  }

  const finalNodeIds = new Set<string>(selectedIds);
  const externalIds = new Set<string>();
  const keptRelations: typeof parsedRelations = [];

  if (references === 'omit') {
    for (const rel of parsedRelations) {
      if (finalNodeIds.has(rel.source) && finalNodeIds.has(rel.target)) {
        keptRelations.push(rel);
      }
    }
  } else if (references === 'name-only') {
    for (const rel of parsedRelations) {
      const touches = finalNodeIds.has(rel.source) || finalNodeIds.has(rel.target);
      if (!touches) continue;
      if (excludedIds.has(rel.source) || excludedIds.has(rel.target)) continue;
      keptRelations.push(rel);
      if (!finalNodeIds.has(rel.source)) externalIds.add(rel.source);
      if (!finalNodeIds.has(rel.target)) externalIds.add(rel.target);
    }
  } else {
    const hop1 = new Set<string>();
    for (const rel of parsedRelations) {
      if (selectedIds.has(rel.source) && !selectedIds.has(rel.target) && !excludedIds.has(rel.target)) {
        hop1.add(rel.target);
      }
      if (selectedIds.has(rel.target) && !selectedIds.has(rel.source) && !excludedIds.has(rel.source)) {
        hop1.add(rel.source);
      }
    }
    for (const id of hop1) finalNodeIds.add(id);
    for (const rel of parsedRelations) {
      if (finalNodeIds.has(rel.source) && finalNodeIds.has(rel.target)) {
        keptRelations.push(rel);
      }
    }
  }

  if (finalNodeIds.size === 0) {
    throw new SliceError('slice_empty', 'selection produced no nodes');
  }

  const hideSource = hideSet.has('source');
  const hideNotes = hideSet.has('notes');
  const hideVerification = hideSet.has('verification');
  const hideSection3 = hideSet.has('section3');
  const hideFlows = hideSet.has('flows');
  const hideDecisions = hideSet.has('decisions');

  const nodes: SlicedNode[] = [...finalNodeIds].sort(compareId).map((id) => {
    const raw = nodesById.get(id);
    if (!raw) throw new SliceError('slice_model_invalid', `missing node record: ${id}`);
    const profile = profilesByNodeId.get(id);
    const layer = typeof raw.layer === 'string' && raw.layer.length > 0 ? raw.layer : undefined;
    const parent = typeof raw.parent === 'string' && raw.parent.length > 0 ? raw.parent : undefined;
    const rawSource = isRecord(raw.source)
      ? { include: asStringArray(raw.source.include), exclude: asStringArray(raw.source.exclude) }
      : { include: [], exclude: [] };
    const rawVerification = profile?.verification
      ?? (isRecord(raw.extensions) ? asStringArray(raw.extensions.verification) : []);
    const section3Text = profile ? section3ByDocPath.get(profile.modulePath) : undefined;

    return {
      id,
      kind: String(raw.kind),
      name: String(raw.name),
      status: String(raw.status),
      summary: String(raw.summary),
      ...(layer !== undefined ? { layer } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(profile !== undefined ? { domain: profile.domain, module_path: profile.modulePath } : {}),
      responsibilities: asStringArray(raw.responsibilities),
      ...(!hideNotes ? { notes: asStringArray(raw.notes) } : {}),
      ...(!hideSource ? { source: rawSource, entrypoints: extractEntrypoints(raw) } : {}),
      ...(!hideVerification ? { verification: [...rawVerification] } : {}),
      ...(!hideSection3 && section3Text !== undefined ? { section3: section3Text } : {}),
    };
  });

  const externalNodes: SlicedRedactedNode[] = [...externalIds].sort(compareId).map((id) => {
    const raw = nodesById.get(id);
    if (!raw) throw new SliceError('slice_model_invalid', `missing external node record: ${id}`);
    return {
      id,
      kind: String(raw.kind),
      name: String(raw.name),
      redacted: true as const,
    };
  });

  const edges: SlicedEdge[] = keptRelations
    .sort((left, right) => compareId(left.id, right.id))
    .map((rel) => ({
      id: rel.id,
      kind: rel.kind,
      source: rel.source,
      target: rel.target,
      intent: rel.intent,
      cross_boundary: externalIds.has(rel.source) || externalIds.has(rel.target),
    }));

  const flows: SlicedFlow[] = hideFlows
    ? []
    : context.model.flows
      .map(extractFlow)
      .filter((flow): flow is SlicedFlow => {
        if (flow === null) return false;
        if (excludedIds.has(flow.capability_id)) return false;
        if (flow.participants.some((participant) => excludedIds.has(participant.node_id))) return false;
        const touches = finalNodeIds.has(flow.capability_id)
          || flow.participants.some((participant) => finalNodeIds.has(participant.node_id));
        if (!touches) return false;
        if (references === 'omit' && flow.participants.some((participant) => !finalNodeIds.has(participant.node_id))) {
          return false;
        }
        return true;
      })
      .sort((left, right) => compareId(left.id, right.id));

  const decisions: SlicedDecision[] = hideDecisions
    ? []
    : context.decisions
      .filter((decision) => decision.appliesTo.some((targetId) => finalNodeIds.has(targetId)))
      .map((decision) => ({
        id: decision.id,
        title: decision.title,
        status: decision.status,
        decided_at: decision.decidedAt,
        applies_to: decision.appliesTo.filter((targetId) => !excludedIds.has(targetId)),
        supersedes: [...decision.supersedes],
        path: decision.path,
      }))
      .sort((left, right) => compareId(left.id, right.id));

  const presentLayers = new Set<string>();
  for (const node of nodes) {
    if (node.layer !== undefined) presentLayers.add(node.layer);
  }
  const orderedLayers: string[] = [];
  for (const declared of context.model.layers ?? []) {
    if (presentLayers.has(declared) && !orderedLayers.includes(declared)) {
      orderedLayers.push(declared);
    }
  }
  for (const extra of [...presentLayers].sort(compareId)) {
    if (!orderedLayers.includes(extra)) orderedLayers.push(extra);
  }

  const snapshot = context.snapshot.source === 'ref'
    ? { source: 'ref' as const, commit: context.snapshot.commitSha, input_digest: context.inputDigest }
    : { source: 'worktree' as const, commit: context.snapshot.headSha, input_digest: context.inputDigest };

  const selectedCapabilities = nodes.filter((node) => node.kind === 'capability').length;
  const selectedComponents = nodes.filter((node) => node.kind !== 'capability').length;

  const slice: ArchitectureSliceV1 = {
    schema_version: ARCHITECTURE_SLICE_SCHEMA,
    snapshot,
    selection: {
      capabilities,
      domains,
      exclude,
      references,
      hide,
      ...(title !== undefined ? { title } : {}),
      ...(audience !== undefined ? { audience } : {}),
    },
    layers: orderedLayers,
    nodes,
    external_nodes: externalNodes,
    edges,
    flows,
    decisions,
    report: {
      total_model_nodes: nodesById.size,
      selected_nodes: nodes.length,
      selected_capabilities: selectedCapabilities,
      selected_components: selectedComponents,
      external_nodes: externalNodes.length,
      excluded_nodes: [...excludedIds].filter((id) => nodesById.has(id)).length,
      edges: edges.length,
      cross_boundary_edges: edges.filter((edge) => edge.cross_boundary).length,
      flows: flows.length,
      decisions: decisions.length,
      hidden_fields: hide,
    },
  };
  assertNoSecretInValue(slice);
  return slice;
}

function sliceScopeSummary(selection: SliceSelection): string {
  const parts: string[] = [];
  if (selection.capabilities.length === 0 && selection.domains.length === 0) {
    parts.push('all capabilities');
  } else {
    if (selection.capabilities.length > 0) parts.push(`capabilities=${selection.capabilities.join(',')}`);
    if (selection.domains.length > 0) parts.push(`domains=${selection.domains.join(',')}`);
  }
  if (selection.exclude.length > 0) parts.push(`exclude=${selection.exclude.join(',')}`);
  parts.push(`references=${selection.references}`);
  if (selection.hide.length > 0) parts.push(`hide=${selection.hide.join(',')}`);
  return parts.join('; ');
}

function collectDescendantsInSlice(rootId: string, nodes: readonly SlicedNode[]): SlicedNode[] {
  const byParent = new Map<string, SlicedNode[]>();
  for (const node of nodes) {
    if (node.parent === undefined) continue;
    const list = byParent.get(node.parent) ?? [];
    list.push(node);
    byParent.set(node.parent, list);
  }
  const result: SlicedNode[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push(child);
      queue.push(child.id);
    }
  }
  return result.sort((left, right) => compareId(left.id, right.id));
}

/**
 * Render an architecture slice for worker bootstrap (`compact`) or full scoped reading (`full`).
 * Fails closed if the rendered output matches any secret pattern.
 */
export function renderArchitectureSliceLlms(
  slice: ArchitectureSliceV1,
  mode: 'compact' | 'full',
): string {
  if (mode !== 'compact' && mode !== 'full') {
    throw new SliceError('slice_option_invalid', `invalid llms render mode: ${String(mode)}`);
  }
  assertNoSecretInValue(slice);

  const lines: string[] = [];
  const heading = slice.selection.title ?? 'Architecture Slice';
  lines.push(`# ${heading}`);
  lines.push('');
  if (slice.selection.audience !== undefined) {
    lines.push(`- Audience: ${slice.selection.audience}`);
  }
  lines.push(`- Snapshot: ${slice.snapshot.source} @ ${slice.snapshot.commit}`);
  lines.push(`- Input Digest: ${slice.snapshot.input_digest}`);
  lines.push(`- Scope: ${sliceScopeSummary(slice.selection)}`);
  lines.push(
    `- Summary: ${slice.report.selected_capabilities} capabilities, ${slice.report.selected_components} components, ${slice.report.external_nodes} external, ${slice.report.edges} edges, ${slice.report.flows} flows, ${slice.report.decisions} decisions`,
  );

  const selectedIds = new Set(slice.nodes.map((node) => node.id));
  const capabilities = slice.nodes.filter((node) => node.kind === 'capability');
  const standaloneNodes = slice.nodes.filter(
    (node) => node.kind !== 'capability' && (node.parent === undefined || !selectedIds.has(node.parent)),
  );

  if (mode === 'compact') {
    lines.push('');
    lines.push('## Capabilities');
    if (capabilities.length === 0) {
      lines.push('- (none)');
    } else {
      for (const cap of capabilities) {
        const domain = cap.domain ?? 'unknown';
        const layer = cap.layer ?? 'unlayered';
        const docTag = cap.module_path ? ` [doc: ${cap.module_path}]` : '';
        const components = collectDescendantsInSlice(cap.id, slice.nodes).length;
        lines.push(`- ${cap.id} (${domain}, ${layer}, ${cap.status}): ${cap.summary}${docTag} [components: ${components}]`);
      }
    }

    if (standaloneNodes.length > 0) {
      lines.push('');
      lines.push('## Additional Selected Nodes');
      for (const node of standaloneNodes) {
        const layer = node.layer ?? 'unlayered';
        lines.push(`- ${node.id} (${node.kind}, ${layer}, ${node.status}): ${node.summary}`);
      }
    }

    if (slice.external_nodes.length > 0) {
      lines.push('');
      lines.push('## External References (Redacted)');
      for (const ext of slice.external_nodes) {
        lines.push(`- ${ext.id} (${ext.kind}): ${ext.name} [redacted]`);
      }
    }

    lines.push('');
    lines.push('## Edges');
    if (slice.edges.length === 0) {
      lines.push('- (none)');
    } else {
      for (const edge of slice.edges) {
        lines.push(`- ${edge.source} -> ${edge.target} (${edge.kind})`);
      }
    }
  } else {
    const primaryNodes = [...capabilities, ...standaloneNodes];
    lines.push('');
    lines.push('## Nodes');
    for (const node of primaryNodes) {
      lines.push('');
      lines.push(`### ${node.name} (\`${node.id}\`)`);
      const meta: string[] = [`kind: ${node.kind}`, `status: ${node.status}`];
      if (node.domain !== undefined) meta.push(`domain: ${node.domain}`);
      if (node.layer !== undefined) meta.push(`layer: ${node.layer}`);
      if (node.module_path !== undefined) meta.push(`doc: ${node.module_path}`);
      lines.push(`- ${meta.join(' | ')}`);
      lines.push(`- Summary: ${node.summary}`);

      if (node.responsibilities.length > 0) {
        lines.push('');
        lines.push('#### Responsibilities');
        for (const item of node.responsibilities) lines.push(`- ${item}`);
      }

      if (node.source !== undefined && (node.source.include.length > 0 || node.source.exclude.length > 0)) {
        lines.push('');
        lines.push('#### Source Footprint');
        if (node.source.include.length > 0) lines.push(`- Include: ${node.source.include.map((p) => `\`${p}\``).join(', ')}`);
        if (node.source.exclude.length > 0) lines.push(`- Exclude: ${node.source.exclude.map((p) => `\`${p}\``).join(', ')}`);
      }

      if (node.entrypoints !== undefined && node.entrypoints.length > 0) {
        lines.push('');
        lines.push('#### Entrypoints');
        for (const entry of node.entrypoints) {
          const symbolParts = entry.symbols.map((sym) => {
            const sinks = sym.sinks.map((sink) => `${sink.path}#${sink.symbol}`).join(', ');
            return sinks ? `${sym.name} -> ${sinks}` : sym.name;
          });
          lines.push(`- \`${entry.id}\` (\`${entry.path}\`): ${symbolParts.join('; ') || '(no symbols)'}`);
        }
      }

      if (node.verification !== undefined && node.verification.length > 0) {
        lines.push('');
        lines.push('#### Verification');
        for (const cmd of node.verification) lines.push(`- \`${cmd}\``);
      }

      if (node.notes !== undefined && node.notes.length > 0) {
        lines.push('');
        lines.push('#### Notes');
        for (const note of node.notes) lines.push(`- ${note}`);
      }

      const descendants = collectDescendantsInSlice(node.id, slice.nodes);
      if (descendants.length > 0) {
        lines.push('');
        lines.push('#### Components');
        for (const child of descendants) {
          const childLayer = child.layer ? `, ${child.layer}` : '';
          lines.push(`- **${child.name}** (\`${child.id}\`, ${child.kind}${childLayer}, ${child.status}): ${child.summary}`);
          for (const resp of child.responsibilities) lines.push(`  - Responsibility: ${resp}`);
          if (child.source !== undefined && child.source.include.length > 0) {
            lines.push(`  - Source: ${child.source.include.map((p) => `\`${p}\``).join(', ')}`);
          }
          if (child.notes !== undefined && child.notes.length > 0) {
            for (const note of child.notes) lines.push(`  - Note: ${note}`);
          }
        }
      }

      if (node.section3 !== undefined) {
        lines.push('');
        lines.push('#### Section 3');
        lines.push(node.section3);
      }
    }

    if (slice.external_nodes.length > 0) {
      lines.push('');
      lines.push('## External References (Redacted)');
      for (const ext of slice.external_nodes) {
        lines.push(`- \`${ext.id}\` (${ext.kind}): ${ext.name} [redacted]`);
      }
    }

    lines.push('');
    lines.push('## Directed Relations');
    if (slice.edges.length === 0) {
      lines.push('- (none)');
    } else {
      for (const edge of slice.edges) {
        const boundary = edge.cross_boundary ? ' [cross-boundary]' : '';
        lines.push(`- \`${edge.source}\` -> \`${edge.target}\` (${edge.kind}): ${edge.intent}${boundary}`);
      }
    }

    if (!slice.selection.hide.includes('flows')) {
      lines.push('');
      lines.push('## Flows');
      if (slice.flows.length === 0) {
        lines.push('- (none)');
      } else {
        for (const flow of slice.flows) {
          lines.push('');
          lines.push(`### ${flow.name} (\`${flow.id}\`)`);
          lines.push(`- Capability: \`${flow.capability_id}\` | Applicability: ${flow.applicability}`);
          if (flow.applicability === 'not-applicable') {
            if (flow.rationale) lines.push(`- Rationale: ${flow.rationale}`);
          } else {
            if (flow.participants.length > 0) {
              lines.push(`- Participants: ${flow.participants.map((p) => `${p.id}=\`${p.node_id}\``).join(', ')}`);
            }
            flow.steps.forEach((step, index) => {
              lines.push(`${index + 1}. \`${step.from}\` -> \`${step.to}\`: ${step.label}`);
            });
            for (const outcome of flow.outcomes) {
              lines.push(`- Outcome (${outcome.kind}): ${outcome.label} -> ${outcome.terminal_participant}: ${outcome.terminal_label}`);
            }
          }
        }
      }
    }

    if (!slice.selection.hide.includes('decisions')) {
      lines.push('');
      lines.push('## Architecture Decisions');
      if (slice.decisions.length === 0) {
        lines.push('- (none)');
      } else {
        for (const decision of slice.decisions) {
          const status = decision.status ?? 'unknown';
          const decidedAt = decision.decided_at ? `, ${decision.decided_at}` : '';
          lines.push(
            `- **${decision.id}**: ${decision.title} (${status}${decidedAt}) — applies to: ${decision.applies_to.map((id) => `\`${id}\``).join(', ')} [\`${decision.path}\`]`,
          );
        }
      }
    }
  }

  const output = `${lines.join('\n')}\n`;
  if (containsSecret(output)) {
    throw new SliceError('slice_secret_detected', 'rendered slice output contains a secret pattern');
  }
  return output;
}
