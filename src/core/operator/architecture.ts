import { ALL_REFACTOR_DECISION_KINDS, REFACTOR_DECISION_STATUSES, type ProjectionExpectedSnapshotV1, type RefactorDecisionStatus, type RefactorDecisionV1 } from 'archctx-contracts';
import { isGroupNode, type ModuleIndexV1, type ModuleDetailV1 } from '../architecture/module-view';

export const ARCHITECTURE_CAPABILITY_ID = /^capability\.[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const ARCHITECTURE_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const OPERATOR_ARCHITECTURE_MODULES_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/architecture\/modules$/u;
export const OPERATOR_ARCHITECTURE_MODULE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/architecture\/modules\/(capability\.[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/u;
export const OPERATOR_ARCHITECTURE_HISTORY_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/architecture\/history$/u;
export const OPERATOR_ARCHITECTURE_REFACTOR_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/architecture\/refactor$/u;

export const ARCHITECTURE_REFACTOR_STATUS_ORDER = ['accepted', 'acknowledged', 'deferred', 'resolved', 'rejected', 'waived'] as const satisfies readonly RefactorDecisionStatus[];

export type ArchitectureRefactorCountsV1 = Readonly<Record<RefactorDecisionStatus, number>>;

export interface ArchitectureRefactorDecisionV1 {
  readonly recommendation_id: string;
  readonly category: 'structural_observation' | 'refactor_proposal';
  readonly kind: RefactorDecisionV1['kind'];
  readonly subject: string;
  readonly affected_node_ids: readonly string[];
  readonly status: RefactorDecisionStatus;
  readonly metrics: Readonly<Record<string, number | null>> | null;
  readonly reason: string;
  readonly decided_at: string;
  readonly head_sha: string;
  readonly cli_verify_command: string;
}

export interface ArchitectureRefactorDecisionsV1 {
  readonly schema_version: 'repo-harness.architecture-refactor.v1';
  readonly adopted: boolean;
  readonly counts: ArchitectureRefactorCountsV1;
  readonly decisions: readonly ArchitectureRefactorDecisionV1[];
}

export const ARCHITECTURE_FAILURES = ['repository_not_found', 'capability_not_found', 'commit_not_found', 'invalid_request', 'unavailable', 'timeout',
  'model_invalid', 'model_missing', 'path_escape', 'git_read_failed',
  'model_relation_target_invalid', 'path_invalid',
  'revision_invalid', 'source_missing', 'tree_path_invalid',
  'capability_uncommitted', 'history_shallow_repository'] as const;

type Check = (value: unknown) => boolean;
const text: Check = value => typeof value === 'string';
const integer: Check = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const positive: Check = value => integer(value) && (value as number) > 0;
const bool: Check = value => typeof value === 'boolean';
const match = (pattern: RegExp): Check => value => text(value) && pattern.test(value as string);
const one = (...values: unknown[]): Check => value => values.includes(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const list = (check: Check): Check => value => Array.isArray(value) && value.every(check);
// Each object has exactly one public field set. Nested records use the same rule.
const object = (fields: Record<string, Check>): Check => value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === Object.keys(fields).length
    && Object.entries(fields).every(([key, check]) => Object.hasOwn(record, key) && check(record[key]));
};
const boundedLine = (max: number): Check => value => text(value) && (value as string).length > 0 && (value as string).length <= max
  && (value as string) === (value as string).trim() && !/[\x00-\x1f\x7f]/u.test(value as string);
const metricsMap: Check = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, metric]) =>
    boundedLine(128)(key) && (metric === null || (typeof metric === 'number' && Number.isFinite(metric))));
};
const commit = match(ARCHITECTURE_COMMIT);
const capability = match(ARCHITECTURE_CAPABILITY_ID);
const recommendationId = match(/^recommendation\.[0-9a-f]{16}$/u);
const isoTimestamp = match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u);
const path: Check = value => text(value) && !(value as string).startsWith('/') && !/^[A-Za-z]:/.test(value as string)
  && !/[\\\x00-\x1f\x7f]/.test(value as string) && (value as string).split('/').every(part => part !== '' && part !== '.' && part !== '..');
const state = object({ model_valid: one('valid', 'invalid', 'unknown'), generated_summary: one('fresh', 'stale', 'unknown'), section3: one('present', 'pending') });
const step = object({ id: text, from: text, to: text, label: text,
  evidence: object({ entrypointId: text, sourceSymbol: text, sinkId: text }) });
const flow: Check = value => object({ id: text, capabilityId: capability, name: text, applicability: one('not-applicable'), rationale: text })(value)
  || object({ id: text, capabilityId: capability, name: text, applicability: one('required'),
    participants: list(object({ id: text, nodeId: text })), steps: list(step),
    outcomes: list(object({ id: text, kind: one('success', 'error'), label: text, steps: list(step), terminal: object({ participant: text, label: text }) })) })(value);
const nodeKind: Check = value => typeof value === 'string' && value.length > 0 && value !== 'group';
const footprint = object({ include: list(text), exclude: list(text) });
const graphNode: Check = value => object({ id: text, kind: nodeKind, name: text, role: one('center', 'child', 'caller', 'callee') })(value)
  || object({ id: text, kind: one('group'), role: one('caller', 'callee'), count: positive, members: list(object({ id: text, name: text })) })(value);
const index = object({ schema_version: one('repo-harness.architecture-modules.v1'), commit,
  modules: list(object({ id: capability, domain: text, name: text, status: text, components: integer, state })) });
const detail = object({ schema_version: one('repo-harness.architecture-module.v1'), commit,
  module: object({ id: capability, name: text, status: text, summary: text, responsibilities: list(text), notes: list(text), source: footprint, verification: list(text),
    entrypoints: list(object({ id: text, path, symbols: list(object({ name: text, sinks: list(object({ id: text, path, symbol: text })) })) })),
    components: list(object({ id: text, kind: nodeKind, name: text, summary: text, source: footprint })) }),
  graph: object({ center: capability, nodes: list(graphNode), edges: list(object({ source: text, target: text, intent: text, relation_kind: text, direction: one('directed') })) }),
  flows: list(flow), section3: nullable(text), linked_docs: list(object({ path, kind: one('contract', 'plan', 'adr'), status: nullable(text) })), state });
const refactorCounts = object({ accepted: integer, acknowledged: integer, deferred: integer, resolved: integer, rejected: integer, waived: integer });
const refactorDecision = object({
  recommendation_id: recommendationId,
  category: one('structural_observation', 'refactor_proposal'),
  kind: nullable(one(...ALL_REFACTOR_DECISION_KINDS)),
  subject: boundedLine(512),
  affected_node_ids: list(boundedLine(256)),
  status: one(...REFACTOR_DECISION_STATUSES),
  metrics: nullable(metricsMap),
  reason: boundedLine(1024),
  decided_at: isoTimestamp,
  head_sha: commit,
  cli_verify_command: boundedLine(128),
});
const refactorDecisions = object({
  schema_version: one('repo-harness.architecture-refactor.v1'),
  adopted: bool,
  counts: refactorCounts,
  decisions: list(refactorDecision),
});

export function architectureRefactorVerifyCommand(id: string): string {
  return `rh arch refactor verify ${id} --json`;
}

export function compareArchitectureRefactorDecisions(left: Pick<ArchitectureRefactorDecisionV1, 'status' | 'recommendation_id'>, right: Pick<ArchitectureRefactorDecisionV1, 'status' | 'recommendation_id'>): number {
  const rank = ARCHITECTURE_REFACTOR_STATUS_ORDER.indexOf(left.status) - ARCHITECTURE_REFACTOR_STATUS_ORDER.indexOf(right.status);
  if (rank !== 0) return rank;
  return left.recommendation_id < right.recommendation_id ? -1 : left.recommendation_id > right.recommendation_id ? 1 : 0;
}

export function decodeArchitectureModuleIndex(value: unknown): ModuleIndexV1 {
  if (!index(value)) throw new Error('architecture_module_index_invalid');
  return value as ModuleIndexV1;
}
export function decodeArchitectureModuleDetail(value: unknown): ModuleDetailV1 {
  if (!detail(value)) throw new Error('architecture_module_detail_invalid');
  const result = value as ModuleDetailV1;
  const ids = new Set(result.graph.nodes.map(node => node.id));
  if (result.graph.center !== result.module.id || !ids.has(result.graph.center)
    || ids.size !== result.graph.nodes.length || result.graph.edges.some(edge => !ids.has(edge.source) || !ids.has(edge.target))
    || result.graph.nodes.some(node => isGroupNode(node) && node.count !== node.members.length)) throw new Error('architecture_module_detail_invalid');
  return result;
}
export function decodeArchitectureRefactorDecisions(value: unknown): ArchitectureRefactorDecisionsV1 {
  if (!refactorDecisions(value)) throw new Error('architecture_refactor_decisions_invalid');
  const result = value as ArchitectureRefactorDecisionsV1;
  if (!result.adopted && result.decisions.length > 0) throw new Error('architecture_refactor_decisions_invalid');
  const seen = new Set<string>();
  for (let i = 0; i < result.decisions.length; i++) {
    const item = result.decisions[i]!;
    if (seen.has(item.recommendation_id)) throw new Error('architecture_refactor_decisions_invalid');
    seen.add(item.recommendation_id);
    if ((item.category === 'structural_observation') !== (item.kind !== null)) throw new Error('architecture_refactor_decisions_invalid');
    if (item.cli_verify_command !== architectureRefactorVerifyCommand(item.recommendation_id)) throw new Error('architecture_refactor_decisions_invalid');
    if (item.affected_node_ids.some((id, idx) => idx > 0 && id <= item.affected_node_ids[idx - 1]!)) throw new Error('architecture_refactor_decisions_invalid');
    if (i > 0 && compareArchitectureRefactorDecisions(result.decisions[i - 1]!, item) >= 0) throw new Error('architecture_refactor_decisions_invalid');
  }
  for (const status of ARCHITECTURE_REFACTOR_STATUS_ORDER) {
    if (result.counts[status] !== result.decisions.filter(item => item.status === status).length) throw new Error('architecture_refactor_decisions_invalid');
  }
  return result;
}

export type ArchitectureRequest = { repository_id: string } & (
  | { kind: 'architecture_modules' }
  | { kind: 'architecture_module'; capability_id: string }
  /** One page of `archctx history`. `ref` pins later pages to the `head` of the first page. */
  | { kind: 'architecture_history'; offset: number; limit: number; ref: string | null }
  | { kind: 'architecture_refactor' }
  /**
   * One archctx contract drift packet: `debt --delta`, or `checkpoint --verify-green` after a repair.
   * With `expected_snapshot`, the read fails unless the checkout is at that archctx snapshot before and after it.
   */
  | { kind: 'architecture_drift'; verify_green: boolean; expected_snapshot: ProjectionExpectedSnapshotV1 | null }
);
// A page of at most 200 milestones stays below the 8 MB archctx stdout cap (about 16 KB per milestone here).
const HISTORY_OFFSET = /^(?:0|[1-9][0-9]{0,5})$/, HISTORY_LIMIT = /^(?:[1-9][0-9]?|1[0-9]{2}|200)$/;
export function parseArchitectureRequest(url: URL): ArchitectureRequest | null {
  const refactor = OPERATOR_ARCHITECTURE_REFACTOR_ROUTE.exec(url.pathname);
  if (refactor) {
    if (url.search !== '') throw new Error('invalid_request');
    return { kind: 'architecture_refactor', repository_id: refactor[1]! };
  }
  const history = OPERATOR_ARCHITECTURE_HISTORY_ROUTE.exec(url.pathname);
  if (history) {
    const query = url.searchParams;
    const keys = [...query.keys()];
    const offset = query.get('offset') ?? '', limit = query.get('limit') ?? '', ref = query.get('ref');
    if (keys.some(key => !['offset', 'limit', 'ref'].includes(key)) || new Set(keys).size !== keys.length
      || !HISTORY_OFFSET.test(offset) || !HISTORY_LIMIT.test(limit) || (ref !== null && !ARCHITECTURE_COMMIT.test(ref))) throw new Error('invalid_request');
    return { kind: 'architecture_history', repository_id: history[1], offset: Number(offset), limit: Number(limit), ref };
  }
  const index = OPERATOR_ARCHITECTURE_MODULES_ROUTE.exec(url.pathname);
  const detail = OPERATOR_ARCHITECTURE_MODULE_ROUTE.exec(url.pathname);
  if (!index && !detail) return null;
  if (url.search !== '') throw new Error('invalid_request');
  return index ? { kind: 'architecture_modules', repository_id: index[1] }
    : { kind: 'architecture_module', repository_id: detail![1], capability_id: detail![2] };
}
export function isArchitectureRequest(value: unknown): value is ArchitectureRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!match(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)(record.repository_id)) return false;
  if (record.kind === 'architecture_modules' || record.kind === 'architecture_refactor') return object({ kind: one(record.kind), repository_id: text })(value);
  if (record.kind === 'architecture_drift') return object({
    kind: one(record.kind), repository_id: text, verify_green: bool,
    expected_snapshot: nullable(object({ repositoryId: text, workspaceId: text, headSha: commit, worktreeDigest: match(/^sha256:[a-f0-9]{64}$/) })),
  })(value);
  if (record.kind === 'architecture_module') return object({ kind: one(record.kind), repository_id: text, capability_id: capability })(value);
  if (record.kind === 'architecture_history') {
    return object({ kind: one(record.kind), repository_id: text, offset: value => integer(value) && HISTORY_OFFSET.test(String(value)),
      limit: value => integer(value) && HISTORY_LIMIT.test(String(value)), ref: nullable(commit) })(value);
  }
  return false;
}
