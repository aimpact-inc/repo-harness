/**
 * The feature tree: what the product does for its users, as needs and features.
 * Rules: docs/reference-configs/feature-tree.md. The file holds decisions of the PM.
 * It holds no state, because state is computed from issues, pull requests and releases.
 * Pure core module (no I/O).
 */
import { parse } from 'yaml';
import { isRecord } from '../evidence/is-record';
import { canonicalize } from '../evidence/canonical-json';
import { sha256Prefixed } from '../evidence/sha256';

export const FEATURE_TREE_PATH = 'docs/feature-tree.yaml' as const;
export const FEATURE_TREE_SCHEMA = 'repo-harness.feature-tree/v2' as const;
/** Defensive recursion and byte budgets, not limits on product shape. */
const MAX_PARSE_DEPTH = 64;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_NODES = 20_000;

import { CANCELLATION_DISPOSITIONS, FEATURE_EVIDENCE_KINDS } from './feature-tree-kinds';
export { CANCELLATION_DISPOSITIONS, FEATURE_EVIDENCE_KINDS } from './feature-tree-kinds';
export interface FeatureHistoryRef { readonly id: string; readonly at: string }
export interface FeatureCancellation {
  readonly reason: string;
  readonly disposition: typeof CANCELLATION_DISPOSITIONS[number] | null;
  /** Same-project issue, PR or committed source; a pointer, not a claim of verification. */
  readonly source: string | null;
  readonly removed_by: number | null;
  readonly look_again: string | null;
}
export interface FeatureEvidenceRef {
  readonly scenario: string;
  readonly revision: string;
  readonly tree_commit: string;
  readonly tested_commit: string;
  readonly record_commit: string;
  readonly record_path: string;
  readonly kind: typeof FEATURE_EVIDENCE_KINDS[number];
}

export interface FeatureScenario {
  readonly id: string;
  readonly name: string;
  readonly given: string;
  readonly when: string;
  readonly then: string;
}

export interface Feature {
  readonly id: string;
  readonly name: string;
  readonly story: string | null;
  readonly scenarios: readonly FeatureScenario[];
  readonly excludes: readonly string[];
  readonly cancelled: FeatureCancellation | null;
  readonly replaces: readonly FeatureHistoryRef[];
  readonly evidence: readonly FeatureEvidenceRef[];
  /** Computed from the exact acceptance semantics; never authored in YAML. */
  readonly behavior_revision: string;
  readonly package: string | null;
  readonly features: readonly Feature[];
}

export interface JourneyStep {
  readonly id: string;
  readonly step: string;
  readonly features: readonly string[];
}

export interface UserNeed {
  readonly id: string;
  readonly name: string;
  /** The start of the name of the release file that brings it to users. It counts for everything below. */
  readonly package: string | null;
  readonly journey: readonly JourneyStep[];
  readonly cancelled: FeatureCancellation | null;
  readonly replaces: readonly FeatureHistoryRef[];
  readonly features: readonly Feature[];
}

export interface FeatureTree {
  readonly schema: typeof FEATURE_TREE_SCHEMA;
  readonly needs: readonly UserNeed[];
}

// An id is also the end of the GitHub label `feature:<id>`, and a label holds at most 50 characters.
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ID_LIMIT = 42;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REVISION = /^sha256:[0-9a-f]{64}$/u;

const fail = (where: string, problem: string): never => { throw new Error(`feature tree invalid: ${where}: ${problem}`); };

function record(value: unknown, required: readonly string[], optional: readonly string[], where: string): Record<string, unknown> {
  if (!isRecord(value)) return fail(where, 'must be a map');
  for (const key of required) if (!(key in value)) fail(where, `"${key}" is missing`);
  for (const key of Object.keys(value)) if (![...required, ...optional].includes(key)) fail(where, `"${key}" is not a field`);
  return value;
}

function text(value: unknown, where: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fail(where, 'must be nonempty text');
}
function idText(value: unknown, where: string): string {
  if (typeof value !== 'string' || !ID.test(value) || value.length > ID_LIMIT) return fail(where, `"id" must be lower-case words with hyphens, at most ${ID_LIMIT} characters`);
  return value;
}
function commit(value: unknown, where: string): string {
  return typeof value === 'string' && COMMIT.test(value) ? value : fail(where, 'must be a full Git commit id');
}
function sourcePath(value: unknown, where: string): string {
  const path = text(value, where);
  return !/[:\\\x00-\x1f]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
    ? path : fail(where, 'must be a repository-relative file path');
}
function cancellation(item: Record<string, unknown>, id: string): FeatureCancellation | null {
  if (!('cancelled' in item)) return null;
  const entry = record(item.cancelled, ['reason'], ['disposition', 'source', 'removed_by', 'look_again'], `${id}.cancelled`);
  const by = entry.removed_by;
  if (by !== undefined && !(typeof by === 'number' && Number.isSafeInteger(by) && by > 0)) fail(`${id}.cancelled.removed_by`, 'must be a pull request number');
  const disposition = entry.disposition;
  if (disposition !== undefined && !CANCELLATION_DISPOSITIONS.includes(disposition as never)) fail(`${id}.cancelled.disposition`, 'unknown disposition');
  const source = 'source' in entry ? text(entry.source, `${id}.cancelled.source`) : null;
  if (source !== null && !/^https:\/\/[^\s]+$/u.test(source)) fail(`${id}.cancelled.source`, 'must be an exact HTTPS source reference');
  return { reason: text(entry.reason, `${id}.cancelled.reason`), disposition: (disposition as FeatureCancellation['disposition']) ?? null, source,
    removed_by: (by as number | undefined) ?? null, look_again: 'look_again' in entry ? text(entry.look_again, `${id}.cancelled.look_again`) : null };
}
function replacements(item: Record<string, unknown>, id: string): readonly FeatureHistoryRef[] {
  const refs = list(item, 'replaces', id).map((value, index) => {
    const where = `${id}.replaces[${index}]`;
    const ref = record(value, ['id', 'at'], [], where);
    return { id: idText(ref.id, where), at: commit(ref.at, where) };
  });
  if (refs.some(ref => ref.id === id) || new Set(refs.map(ref => ref.id)).size !== refs.length) fail(id, 'self or duplicate replacement');
  return refs;
}
function evidence(item: Record<string, unknown>, id: string, scenarios: readonly FeatureScenario[]): readonly FeatureEvidenceRef[] {
  return list(item, 'evidence', id).map((value, index) => {
    const where = `${id}.evidence[${index}]`;
    const ref = record(value, ['scenario', 'revision', 'tree_commit', 'tested_commit', 'record_commit', 'record_path', 'kind'], [], where);
    if (!scenarios.some(scenario => scenario.id === ref.scenario)) fail(where, 'names an unknown scenario');
    if (typeof ref.revision !== 'string' || !REVISION.test(ref.revision)) fail(where, 'must name a behavior revision');
    if (!FEATURE_EVIDENCE_KINDS.includes(ref.kind as never)) fail(where, 'unknown evidence kind');
    return { scenario: ref.scenario as string, revision: ref.revision as string, tree_commit: commit(ref.tree_commit, where),
      tested_commit: commit(ref.tested_commit, where), record_commit: commit(ref.record_commit, where),
      record_path: sourcePath(ref.record_path, where), kind: ref.kind as FeatureEvidenceRef['kind'] };
  });
}

export function featureBehaviorRevision(feature: Pick<Feature,'name'|'story'|'scenarios'|'excludes'>, effectivePackage: string | null): string {
  const scenarios = [...feature.scenarios].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ id, given, when, then }) => ({ id, given, when, then }));
  // With an explicit behavioral contract, the display title is not evidence.
  // A name-only outcome still has no other statement of its intent.
  const intent = feature.story ?? (scenarios.length === 0 ? feature.name : null);
  return sha256Prefixed(canonicalize({ intent, scenarios, excludes: [...feature.excludes].sort(), package: effectivePackage }));
}

/** A field that is absent gives an empty list. A field that is present must have an entry. */
function list(parent: Record<string, unknown>, key: string, where: string): readonly unknown[] {
  if (!(key in parent)) return [];
  const value = parent[key];
  return Array.isArray(value) && value.length > 0 ? value : fail(`${where}.${key}`, 'must be a list with at least one entry');
}

export function parseFeatureTree(source: string): FeatureTree {
  if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) fail('file', 'source exceeds parser budget');
  let value: unknown;
  try { value = parse(source, { maxAliasCount: 100 }); } catch (error) { return fail('file', error instanceof Error ? error.message : String(error)); }
  const root = record(value, ['schema', 'needs'], [], 'file');
  if (root.schema !== FEATURE_TREE_SCHEMA) fail('schema', `must be ${FEATURE_TREE_SCHEMA}`);

  const ids = new Set<string>();
  const featureIds = new Set<string>();
  const activeIds = new Set<string>();
  const allReplacements = new Map<string, readonly FeatureHistoryRef[]>();
  const readId = (raw: unknown, where: string): string => {
    const id = idText(raw, where);
    if (ids.size >= MAX_NODES) fail(where, 'node budget exceeded');
    if (ids.has(id)) fail(where, `the id "${id}" is used twice`);
    ids.add(id);
    return id;
  };

  const readFeature = (raw: unknown, level: number, path: string, inactive: boolean, inheritedPackage: string | null): Feature => {
    if (level > MAX_PARSE_DEPTH) fail(path, 'parser nesting budget exceeded');
    const item = record(raw, ['id', 'name'], ['story', 'scenarios', 'excludes', 'cancelled', 'package', 'features', 'replaces', 'evidence'], path);
    const id = readId(item.id, path);
    featureIds.add(id);
    const ownPackage = 'package' in item ? text(item.package, id + '.package') : null;
    const cancelled = cancellation(item, id);
    const replaces = replacements(item, id);
    allReplacements.set(id, replaces);
    if (!inactive && cancelled === null) activeIds.add(id);
    const scenarios = list(item, 'scenarios', id).map((entry, index): FeatureScenario => {
      const where = `${id}.scenarios[${index}]`;
      const scenario = record(entry, ['id', 'name', 'given', 'when', 'then'], [], where);
      return { id: idText(scenario.id, where), name: text(scenario.name, `${where}.name`), given: text(scenario.given, `${where}.given`), when: text(scenario.when, `${where}.when`), then: text(scenario.then, `${where}.then`) };
    });
    if (new Set(scenarios.map(scenario => scenario.id)).size !== scenarios.length) fail(id, 'duplicate scenario id');
    const features = list(item, 'features', id).map((child, index) => readFeature(child, level + 1, `${id}.features[${index}]`, inactive || cancelled !== null, ownPackage ?? inheritedPackage));
    if (features.length > 0 && scenarios.length > 0) fail(id, 'has features, so scenarios go on those features');
    const parsed = {
      id, name: text(item.name, `${id}.name`), story: 'story' in item ? text(item.story, `${id}.story`) : null, scenarios,
      excludes: list(item, 'excludes', id).map((entry, index) => text(entry, `${id}.excludes[${index}]`)), cancelled, replaces, evidence: evidence(item, id, scenarios),
      package: ownPackage, features,
    };
    return { ...parsed, behavior_revision: featureBehaviorRevision(parsed, ownPackage ?? inheritedPackage) };
  };

  const needs = list(root, 'needs', 'file').map((raw, index): UserNeed => {
    const path = `needs[${index}]`;
    const need = record(raw, ['id', 'name'], ['features', 'package', 'journey', 'cancelled', 'replaces'], path);
    const id = readId(need.id, path);
    const ownPackage = 'package' in need ? text(need.package, id + '.package') : null;
    const cancelled = cancellation(need, id);
    const replaces = replacements(need, id);
    allReplacements.set(id,replaces);
    if (cancelled === null) {
      activeIds.add(id);
      if (!('features' in need)) fail(path, 'active need requires features');
    }
    return {
      id, name: text(need.name, `${id}.name`), cancelled, replaces, package: 'package' in need ? text(need.package, `${id}.package`) : null,
      journey: list(need, 'journey', id).map((entry, step): JourneyStep => {
        const where = `${id}.journey[${step}]`;
        const item = record(entry, ['id', 'step', 'features'], [], where);
        return { id: idText(item.id, where), step: text(item.step, `${where}.step`), features: list(item, 'features', where).map((feature) => text(feature, `${where}.features`)) };
      }),
      features: list(need, 'features', id).map((child, child_index) => readFeature(child, 2, `${id}.features[${child_index}]`, cancelled !== null, ownPackage)),
    };
  });
  // A journey can pass another need's feature; only references from active journeys must still be active.
  for (const need of needs) {
    if (new Set(need.journey.map(step => step.id)).size !== need.journey.length) fail(need.id, 'duplicate journey step id');
    if (need.cancelled !== null) continue;
    for (const [index, step] of need.journey.entries()) for (const feature of step.features) {
      if (!featureIds.has(feature)) fail(`${need.id}.journey[${index}]`, `names the unknown feature "${feature}"`);
      if (!activeIds.has(feature)) fail(`${need.id}.journey[${index}]`, `names an inactive feature "${feature}"`);
    }
  }
  // Historical refs need not still exist in the current tree, but never replace an active target.
  for (const [id, refs] of allReplacements) for (const ref of refs)
    if (activeIds.has(ref.id)) fail(id, 'replacement target is still active');
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string, depth: number): void => {
    if (done.has(id)) return;
    if (visiting.has(id)) fail(id, 'replacement cycle');
    if (depth > MAX_PARSE_DEPTH) fail(id, 'replacement nesting budget exceeded');
    visiting.add(id);
    for (const ref of allReplacements.get(id) ?? []) visit(ref.id, depth + 1);
    visiting.delete(id); done.add(id);
  };
  for (const id of allReplacements.keys()) visit(id,0);
  return { schema: FEATURE_TREE_SCHEMA, needs };
}
