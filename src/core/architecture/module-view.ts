import type { Json } from 'archctx-contracts';
import { canonicalize } from '../evidence/canonical-json';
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
export const SLICE_FORMATS = ['llms', 'llms-full', 'html', 'json'] as const;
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

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeJsonForScript(json: string): string {
  return json
    .replaceAll('</', '<\\/')
    .replaceAll('<!--', '\\u003c!--')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function truncateLabel(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

interface SvgLaneItem {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly status?: string;
  readonly layer: string;
  readonly redacted: boolean;
}

/**
 * Render a deterministic, zero-dependency, self-contained single-file HTML view of an architecture slice.
 * Escapes all HTML text and JSON script content and fails closed on secret detection.
 */
export function renderArchitectureSliceHtml(slice: ArchitectureSliceV1): string {
  assertNoSecretInValue(slice);
  const title = slice.selection.title ?? 'Architecture Slice';
  const lanes: Array<{ key: string; label: string; items: SvgLaneItem[] }> = [];
  const laneMap = new Map<string, SvgLaneItem[]>();

  for (const layer of slice.layers) {
    laneMap.set(layer, []);
  }
  const unlayered: SvgLaneItem[] = [];
  for (const node of slice.nodes) {
    const item: SvgLaneItem = {
      id: node.id,
      name: node.name,
      kind: node.kind,
      status: node.status,
      layer: node.layer ?? 'unlayered',
      redacted: false,
    };
    if (node.layer !== undefined && laneMap.has(node.layer)) {
      laneMap.get(node.layer)!.push(item);
    } else {
      unlayered.push(item);
    }
  }
  for (const layer of slice.layers) {
    const items = laneMap.get(layer)!;
    if (items.length > 0) lanes.push({ key: layer, label: layer, items });
  }
  if (unlayered.length > 0) {
    lanes.push({ key: 'unlayered', label: 'unlayered', items: unlayered });
  }
  if (slice.external_nodes.length > 0) {
    lanes.push({
      key: 'external',
      label: 'external (redacted)',
      items: slice.external_nodes.map((ext) => ({
        id: ext.id,
        name: ext.name,
        kind: ext.kind,
        layer: 'external',
        redacted: true,
      })),
    });
  }

  const maxCols = 4;
  const nodeW = 224;
  const nodeH = 66;
  const gapX = 22;
  const gapY = 18;
  const lanePadX = 22;
  const lanePadTop = 36;
  const lanePadBottom = 20;
  const laneGap = 24;
  const outerPad = 24;

  const maxItemsPerRow = Math.max(1, ...lanes.map((lane) => Math.min(maxCols, lane.items.length)));
  const laneWidth = lanePadX * 2 + maxItemsPerRow * nodeW + (maxItemsPerRow - 1) * gapX;
  const svgWidth = Math.max(760, outerPad * 2 + laneWidth);

  const positions = new Map<string, { x: number; y: number; cx: number; cy: number; w: number; h: number }>();
  const laneRects: Array<{ key: string; label: string; x: number; y: number; w: number; h: number; external: boolean }> = [];
  let cursorY = outerPad;

  for (const lane of lanes) {
    const rows = Math.max(1, Math.ceil(lane.items.length / maxCols));
    const laneHeight = lanePadTop + rows * nodeH + (rows - 1) * gapY + lanePadBottom;
    laneRects.push({
      key: lane.key,
      label: lane.label,
      x: outerPad,
      y: cursorY,
      w: svgWidth - outerPad * 2,
      h: laneHeight,
      external: lane.key === 'external',
    });
    lane.items.forEach((item, index) => {
      const col = index % maxCols;
      const row = Math.floor(index / maxCols);
      const x = outerPad + lanePadX + col * (nodeW + gapX);
      const y = cursorY + lanePadTop + row * (nodeH + gapY);
      positions.set(item.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2, w: nodeW, h: nodeH });
    });
    cursorY += laneHeight + laneGap;
  }
  const svgHeight = Math.max(240, cursorY - laneGap + outerPad);

  const svgLanesMarkup = laneRects.map((lane) => (
    `<g class="lane${lane.external ? ' lane-external' : ''}" data-lane="${escapeHtml(lane.key)}">`
    + `<rect x="${lane.x}" y="${lane.y}" width="${lane.w}" height="${lane.h}" rx="10" class="lane-bg"/>`
    + `<text x="${lane.x + 14}" y="${lane.y + 22}" class="lane-title">${escapeHtml(lane.label)}</text>`
    + `</g>`
  )).join('\n');

  const svgEdgesMarkup = slice.edges.map((edge) => {
    const src = positions.get(edge.source);
    const dst = positions.get(edge.target);
    if (!src || !dst) return '';
    let pathD: string;
    if (Math.abs(src.cy - dst.cy) < 12) {
      const x1 = src.cx < dst.cx ? src.x + src.w : src.x;
      const x2 = src.cx < dst.cx ? dst.x : dst.x + dst.w;
      const midX = (x1 + x2) / 2;
      const arcY = src.cy - 26;
      pathD = `M ${x1} ${src.cy} Q ${midX} ${arcY} ${x2} ${dst.cy}`;
    } else {
      const goingDown = src.cy < dst.cy;
      const y1 = goingDown ? src.y + src.h : src.y;
      const y2 = goingDown ? dst.y : dst.y + dst.h;
      const midY = (y1 + y2) / 2;
      pathD = `M ${src.cx} ${y1} C ${src.cx} ${midY}, ${dst.cx} ${midY}, ${dst.cx} ${y2}`;
    }
    const edgeTitle = `${edge.source} -> ${edge.target} (${edge.kind}): ${edge.intent}`;
    return (
      `<path class="edge${edge.cross_boundary ? ' edge-cross' : ''}" d="${pathD}"`
      + ` data-edge-id="${escapeHtml(edge.id)}" data-source="${escapeHtml(edge.source)}" data-target="${escapeHtml(edge.target)}"`
      + ` marker-end="url(#slice-arrow)"><title>${escapeHtml(edgeTitle)}</title></path>`
    );
  }).filter(Boolean).join('\n');

  const svgNodesMarkup = lanes.flatMap((lane) => lane.items.map((item) => {
    const pos = positions.get(item.id)!;
    const cardClasses = [
      'node-card',
      item.redacted ? 'node-redacted' : (item.kind === 'capability' ? 'node-capability' : 'node-component'),
    ].join(' ');
    const badgeMarkup = item.redacted
      ? `<rect x="${pos.x + pos.w - 68}" y="${pos.y + 8}" width="58" height="16" rx="4" class="badge-redacted-bg"/>`
        + `<text x="${pos.x + pos.w - 39}" y="${pos.y + 19}" text-anchor="middle" class="badge-redacted-text">REDACTED</text>`
      : `<text x="${pos.x + pos.w - 10}" y="${pos.y + 19}" text-anchor="end" class="node-kind">${escapeHtml(item.kind)}</text>`;
    return (
      `<g class="${cardClasses}" tabindex="0" role="button"`
      + ` data-node-id="${escapeHtml(item.id)}" data-layer="${escapeHtml(item.layer)}"`
      + ` data-kind="${escapeHtml(item.kind)}" data-redacted="${item.redacted ? 'true' : 'false'}">`
      + `<rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="8" class="node-rect"/>`
      + `<text x="${pos.x + 12}" y="${pos.y + 22}" class="node-name">${escapeHtml(truncateLabel(item.name, item.redacted ? 18 : 22))}</text>`
      + badgeMarkup
      + `<text x="${pos.x + 12}" y="${pos.y + 42}" class="node-id">${escapeHtml(truncateLabel(item.id, 30))}</text>`
      + (item.status ? `<text x="${pos.x + 12}" y="${pos.y + 56}" class="node-meta">${escapeHtml(item.status)}</text>` : '')
      + `</g>`
    );
  })).join('\n');

  const layerFilterButtons = [
    `<button type="button" class="filter-btn active" data-layer-filter="all">All (${slice.nodes.length + slice.external_nodes.length})</button>`,
    ...lanes.map((lane) => (
      `<button type="button" class="filter-btn" data-layer-filter="${escapeHtml(lane.key)}">${escapeHtml(lane.label)} (${lane.items.length})</button>`
    )),
  ].join('');

  const metaJson = escapeJsonForScript(canonicalize(slice));
  const shortCommit = slice.snapshot.commit.slice(0, 12);

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-muted: #f0f2f6;
    --border: #d7dce4;
    --text: #18202c;
    --text-muted: #5a6577;
    --accent: #1f5eff;
    --accent-soft: #e9f0ff;
    --cap-bg: #eef4ff;
    --cap-border: #3d6ee8;
    --comp-bg: #ffffff;
    --comp-border: #8d99ae;
    --ext-bg: #f7f4ef;
    --ext-border: #b08968;
    --redacted-bg: #fde8d7;
    --redacted-fg: #8c3d0b;
    --highlight: #d9480f;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
  header { background: var(--surface); border-bottom: 1px solid var(--border); padding: 14px 20px; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 12px; }
  header h1 { margin: 0; font-size: 18px; font-weight: 600; }
  .header-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--text-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .pill { background: var(--surface-muted); border: 1px solid var(--border); border-radius: 999px; padding: 2px 9px; }
  .pill-audience { background: var(--accent-soft); border-color: #b7cdfc; color: #1644b8; }
  .toolbar { background: var(--surface); border-bottom: 1px solid var(--border); padding: 10px 20px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .toolbar input { min-width: 240px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; }
  .filter-group { display: flex; flex-wrap: wrap; gap: 6px; }
  .filter-btn { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; color: var(--text); }
  .filter-btn.active { background: var(--accent); border-color: var(--accent); color: #ffffff; }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 370px; min-height: calc(100vh - 108px); }
  @media (max-width: 980px) { .layout { grid-template-columns: 1fr; } }
  .canvas-pane { overflow: auto; padding: 16px; }
  svg.graph { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; display: block; }
  .lane-bg { fill: var(--surface-muted); stroke: var(--border); stroke-width: 1; }
  .lane-external .lane-bg { fill: var(--ext-bg); stroke: var(--ext-border); stroke-dasharray: 6 4; }
  .lane-title { font-size: 12px; font-weight: 600; fill: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; }
  .node-card { cursor: pointer; transition: opacity 0.12s ease; }
  .node-card.dimmed { opacity: 0.18; }
  .node-card.selected .node-rect { stroke: var(--accent); stroke-width: 2.5; }
  .node-card.flow-active .node-rect { stroke: var(--highlight); stroke-width: 2.8; }
  .node-capability .node-rect { fill: var(--cap-bg); stroke: var(--cap-border); stroke-width: 1.5; }
  .node-component .node-rect { fill: var(--comp-bg); stroke: var(--comp-border); stroke-width: 1.25; }
  .node-redacted .node-rect { fill: var(--ext-bg); stroke: var(--ext-border); stroke-width: 1.5; stroke-dasharray: 5 3; }
  .node-name { font-size: 12.5px; font-weight: 600; fill: var(--text); }
  .node-id { font-size: 10.5px; fill: var(--text-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .node-kind { font-size: 10px; fill: var(--text-muted); text-transform: uppercase; }
  .node-meta { font-size: 10px; fill: var(--text-muted); }
  .badge-redacted-bg { fill: var(--redacted-bg); stroke: var(--ext-border); stroke-width: 0.8; }
  .badge-redacted-text { font-size: 8.5px; font-weight: 700; fill: var(--redacted-fg); letter-spacing: 0.04em; }
  .edge { fill: none; stroke: #6c7a89; stroke-width: 1.5; opacity: 0.78; }
  .edge-cross { stroke: var(--ext-border); stroke-dasharray: 5 4; }
  .edge.dimmed { opacity: 0.1; }
  .edge.flow-active { stroke: var(--highlight); stroke-width: 2.6; opacity: 1; }
  aside { background: var(--surface); border-left: 1px solid var(--border); padding: 16px; overflow: auto; display: flex; flex-direction: column; gap: 18px; }
  .panel { border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
  .panel h2 { margin: 0 0 8px 0; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
  .panel h3 { margin: 8px 0 4px 0; font-size: 12px; color: var(--text-muted); }
  .kv { font-size: 12.5px; line-height: 1.45; margin: 4px 0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
  .list { margin: 4px 0 0 0; padding-left: 18px; font-size: 12.5px; line-height: 1.45; }
  .redacted-banner { background: var(--redacted-bg); color: var(--redacted-fg); border: 1px solid var(--ext-border); border-radius: 6px; padding: 8px 10px; font-size: 12px; margin-bottom: 8px; }
  .flow-controls { display: flex; gap: 6px; align-items: center; margin: 8px 0; flex-wrap: wrap; }
  .flow-controls select { width: 100%; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; font-size: 12.5px; }
  .flow-btn { padding: 4px 9px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface-muted); cursor: pointer; font-size: 12px; }
  .flow-step-box { background: var(--surface-muted); border-radius: 6px; padding: 8px 10px; font-size: 12.5px; }
  pre.section3 { background: var(--surface-muted); padding: 8px; border-radius: 6px; font-size: 12px; white-space: pre-wrap; margin: 4px 0 0 0; font-family: inherit; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(title)}</h1>
  <div class="header-meta">
    ${slice.selection.audience ? `<span class="pill pill-audience">audience: ${escapeHtml(slice.selection.audience)}</span>` : ''}
    <span class="pill">${escapeHtml(slice.snapshot.source)}@${escapeHtml(shortCommit)}</span>
    <span class="pill">${escapeHtml(slice.report.selected_nodes.toString())} nodes / ${escapeHtml(slice.report.external_nodes.toString())} redacted / ${escapeHtml(slice.report.edges.toString())} edges</span>
  </div>
</header>
<div class="toolbar">
  <input id="slice-search" type="search" placeholder="Filter nodes by id, name, kind, summary..." aria-label="Filter nodes">
  <div class="filter-group" id="layer-filters">${layerFilterButtons}</div>
</div>
<main class="layout">
  <section class="canvas-pane">
    <svg class="graph" id="slice-graph" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}" role="img" aria-label="${escapeHtml(title)} architecture graph">
      <defs>
        <marker id="slice-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#6c7a89"/>
        </marker>
      </defs>
      <g id="svg-lanes">${svgLanesMarkup}</g>
      <g id="svg-edges">${svgEdgesMarkup}</g>
      <g id="svg-nodes">${svgNodesMarkup}</g>
    </svg>
  </section>
  <aside>
    <div class="panel" id="node-inspector">
      <h2>Node Inspector</h2>
      <div id="inspector-body" class="kv">Click a node in the diagram to inspect its scoped details.</div>
    </div>
    <div class="panel" id="flow-walkthrough">
      <h2>Flow Walkthrough</h2>
      <div id="flow-body" class="kv">No flows in this slice.</div>
    </div>
    <div class="panel" id="decisions-panel">
      <h2>Decisions</h2>
      <div id="decisions-body" class="kv">No decisions in this slice.</div>
    </div>
  </aside>
</main>
<script type="application/json" id="archslice-meta">${metaJson}</script>
<script>
(function () {
  var metaEl = document.getElementById('archslice-meta');
  if (!metaEl) return;
  var slice = JSON.parse(metaEl.textContent || '{}');
  var nodesById = Object.create(null);
  (slice.nodes || []).forEach(function (n) { nodesById[n.id] = n; });
  var extById = Object.create(null);
  (slice.external_nodes || []).forEach(function (n) { extById[n.id] = n; });

  var activeLayer = 'all';
  var searchQuery = '';
  var selectedNodeId = null;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function applyFilters() {
    var q = searchQuery.trim().toLowerCase();
    var visible = Object.create(null);
    document.querySelectorAll('.node-card').forEach(function (card) {
      var id = card.getAttribute('data-node-id') || '';
      var layer = card.getAttribute('data-layer') || '';
      var full = nodesById[id];
      var ext = extById[id];
      var layerOk = activeLayer === 'all' || layer === activeLayer;
      var haystack = full
        ? [full.id, full.name, full.kind, full.summary, full.domain || '', full.layer || ''].join(' ').toLowerCase()
        : ext
          ? [ext.id, ext.name, ext.kind, 'redacted'].join(' ').toLowerCase()
          : id.toLowerCase();
      var searchOk = !q || haystack.indexOf(q) !== -1;
      var match = layerOk && searchOk;
      card.classList.toggle('dimmed', !match);
      if (match) visible[id] = true;
    });
    document.querySelectorAll('.edge').forEach(function (edge) {
      var s = edge.getAttribute('data-source') || '';
      var t = edge.getAttribute('data-target') || '';
      edge.classList.toggle('dimmed', !(visible[s] && visible[t]));
    });
  }

  function renderInspector(id) {
    selectedNodeId = id;
    document.querySelectorAll('.node-card').forEach(function (card) {
      card.classList.toggle('selected', card.getAttribute('data-node-id') === id);
    });
    var body = document.getElementById('inspector-body');
    if (!body) return;
    body.textContent = '';
    var ext = extById[id];
    if (ext) {
      body.appendChild(el('div', 'redacted-banner', 'REDACTED EXTERNAL REFERENCE — details outside slice boundary are omitted.'));
      body.appendChild(el('div', 'kv', 'Name: ' + ext.name));
      body.appendChild(el('div', 'kv mono', 'ID: ' + ext.id));
      body.appendChild(el('div', 'kv', 'Kind: ' + ext.kind));
      return;
    }
    var node = nodesById[id];
    if (!node) return;
    body.appendChild(el('div', 'kv', node.name));
    body.appendChild(el('div', 'kv mono', node.id));
    body.appendChild(el('div', 'kv', 'Kind: ' + node.kind + ' | Status: ' + node.status + (node.layer ? ' | Layer: ' + node.layer : '') + (node.domain ? ' | Domain: ' + node.domain : '')));
    if (node.module_path) body.appendChild(el('div', 'kv mono', 'Doc: ' + node.module_path));
    body.appendChild(el('div', 'kv', node.summary));
    if (node.responsibilities && node.responsibilities.length) {
      body.appendChild(el('h3', '', 'Responsibilities'));
      var ul = el('ul', 'list');
      node.responsibilities.forEach(function (r) { ul.appendChild(el('li', '', r)); });
      body.appendChild(ul);
    }
    if (node.source && (node.source.include.length || node.source.exclude.length)) {
      body.appendChild(el('h3', '', 'Source Footprint'));
      if (node.source.include.length) body.appendChild(el('div', 'kv mono', 'include: ' + node.source.include.join(', ')));
      if (node.source.exclude.length) body.appendChild(el('div', 'kv mono', 'exclude: ' + node.source.exclude.join(', ')));
    }
    if (node.verification && node.verification.length) {
      body.appendChild(el('h3', '', 'Verification'));
      var vul = el('ul', 'list mono');
      node.verification.forEach(function (v) { vul.appendChild(el('li', '', v)); });
      body.appendChild(vul);
    }
    if (node.notes && node.notes.length) {
      body.appendChild(el('h3', '', 'Notes'));
      var nul = el('ul', 'list');
      node.notes.forEach(function (note) { nul.appendChild(el('li', '', note)); });
      body.appendChild(nul);
    }
    if (node.section3) {
      body.appendChild(el('h3', '', 'Section 3'));
      body.appendChild(el('pre', 'section3', node.section3));
    }
    var related = (slice.edges || []).filter(function (e) { return e.source === id || e.target === id; });
    if (related.length) {
      body.appendChild(el('h3', '', 'Relations'));
      var rul = el('ul', 'list');
      related.forEach(function (e) {
        rul.appendChild(el('li', '', e.source + ' -> ' + e.target + ' (' + e.kind + '): ' + e.intent));
      });
      body.appendChild(rul);
    }
  }

  document.querySelectorAll('.node-card').forEach(function (card) {
    var id = card.getAttribute('data-node-id');
    if (!id) return;
    card.addEventListener('click', function () { renderInspector(id); });
    card.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); renderInspector(id); }
    });
  });

  var searchInput = document.getElementById('slice-search');
  if (searchInput) {
    searchInput.addEventListener('input', function (ev) {
      searchQuery = ev.target.value || '';
      applyFilters();
    });
  }

  document.querySelectorAll('.filter-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      activeLayer = btn.getAttribute('data-layer-filter') || 'all';
      document.querySelectorAll('.filter-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
      applyFilters();
    });
  });

  var flows = slice.flows || [];
  var flowBody = document.getElementById('flow-body');
  if (flowBody && flows.length > 0) {
    flowBody.textContent = '';
    var flowIndex = 0;
    var stepIndex = -1;
    var controls = el('div', 'flow-controls');
    var select = el('select');
    flows.forEach(function (f, idx) {
      var opt = el('option', '', f.name + ' (' + f.id + ')');
      opt.value = String(idx);
      select.appendChild(opt);
    });
    var prevBtn = el('button', 'flow-btn', 'Prev');
    prevBtn.type = 'button';
    var nextBtn = el('button', 'flow-btn', 'Next');
    nextBtn.type = 'button';
    var resetBtn = el('button', 'flow-btn', 'Reset');
    resetBtn.type = 'button';
    var counter = el('span', 'mono', '');
    controls.appendChild(select);
    controls.appendChild(prevBtn);
    controls.appendChild(nextBtn);
    controls.appendChild(resetBtn);
    controls.appendChild(counter);
    var stepBox = el('div', 'flow-step-box', '');
    flowBody.appendChild(controls);
    flowBody.appendChild(stepBox);

    function highlightFlowStep() {
      document.querySelectorAll('.node-card.flow-active, .edge.flow-active').forEach(function (n) {
        n.classList.remove('flow-active');
      });
      var flow = flows[flowIndex];
      if (!flow) return;
      if (flow.applicability !== 'required' || !flow.steps.length) {
        counter.textContent = '0 / 0';
        stepBox.textContent = flow.rationale ? ('Not applicable: ' + flow.rationale) : 'No steps declared.';
        return;
      }
      if (stepIndex < 0) {
        counter.textContent = '0 / ' + flow.steps.length;
        stepBox.textContent = 'Click Next to step through ' + flow.name + '.';
        return;
      }
      var step = flow.steps[stepIndex];
      counter.textContent = (stepIndex + 1) + ' / ' + flow.steps.length;
      var pMap = Object.create(null);
      (flow.participants || []).forEach(function (p) { pMap[p.id] = p.node_id; });
      var fromNode = pMap[step.from] || step.from;
      var toNode = pMap[step.to] || step.to;
      stepBox.textContent = (stepIndex + 1) + '. ' + fromNode + ' -> ' + toNode + ': ' + step.label;
      document.querySelectorAll('.node-card').forEach(function (card) {
        var cid = card.getAttribute('data-node-id');
        if (cid === fromNode || cid === toNode) card.classList.add('flow-active');
      });
      document.querySelectorAll('.edge').forEach(function (edge) {
        if (edge.getAttribute('data-source') === fromNode && edge.getAttribute('data-target') === toNode) {
          edge.classList.add('flow-active');
        }
      });
    }

    select.addEventListener('change', function () { flowIndex = Number(select.value) || 0; stepIndex = -1; highlightFlowStep(); });
    prevBtn.addEventListener('click', function () { if (stepIndex > -1) { stepIndex -= 1; highlightFlowStep(); } });
    nextBtn.addEventListener('click', function () {
      var flow = flows[flowIndex];
      if (flow && flow.steps && stepIndex < flow.steps.length - 1) { stepIndex += 1; highlightFlowStep(); }
    });
    resetBtn.addEventListener('click', function () { stepIndex = -1; highlightFlowStep(); });
    highlightFlowStep();
  }

  var decisions = slice.decisions || [];
  var decBody = document.getElementById('decisions-body');
  if (decBody && decisions.length > 0) {
    decBody.textContent = '';
    var dul = el('ul', 'list');
    decisions.forEach(function (d) {
      dul.appendChild(el('li', '', d.id + ': ' + d.title + ' (' + (d.status || 'unknown') + ')'));
    });
    decBody.appendChild(dul);
  }
})();
</script>
</body>
</html>
`;

  if (containsSecret(html)) {
    throw new SliceError('slice_secret_detected', 'rendered HTML slice contains a secret pattern');
  }
  return html;
}
