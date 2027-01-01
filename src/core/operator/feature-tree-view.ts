/**
 * What the feature tree page shows: the tree file with the state of each feature.
 * Rules: docs/reference-configs/feature-tree.md. The state is computed here from
 * GitHub facts. No file and no person holds it.
 */
import type { FeatureScenario, FeatureTree, Feature, JourneyStep, FeatureCancellation, FeatureHistoryRef, FeatureEvidenceRef } from '../ci/feature-tree';
import { CANCELLATION_DISPOSITIONS, FEATURE_EVIDENCE_KINDS } from '../ci/feature-tree-kinds';
import { decodeReaders } from '../evidence/decode-readers';
import type { DirectionUnavailableReason } from './direction';

export const FEATURE_TREE_KIND = 'operator_feature_tree' as const;
export const OPERATOR_FEATURE_TREE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/feature-tree$/u;
export const featureTreePath = (repositoryId: string) => `/api/v1/repositories/${encodeURIComponent(repositoryId)}/feature-tree`;

/** An issue or a pull request names its feature with this label. The same text names a feature in a quote. */
export const FEATURE_LABEL_PREFIX = 'feature:' as const;

export const FEATURE_STATES = ['shipped', 'waiting', 'doing', 'planned', 'unknown', 'cancelled'] as const;
export type FeatureState = typeof FEATURE_STATES[number];

export type FeatureTreeUnavailableReason =
  | Exclude<DirectionUnavailableReason, 'board_missing' | 'board_ambiguous' | 'direction_invalid'>
  | 'tree_missing'
  | 'tree_invalid';

export interface FeatureNode {
  readonly id: string;
  readonly name: string;
  readonly story: string | null;
  readonly scenarios: readonly FeatureScenario[];
  readonly excludes: readonly string[];
  /** Why the PM cancelled it, and when to look again. */
  readonly cancelled: FeatureCancellation | null;
  readonly replaces: readonly FeatureHistoryRef[];
  readonly evidence: readonly (FeatureEvidenceRef & { readonly definition_matches: boolean })[];
  /** True when named work is proven present in the latest observed release with matching package; null if unknown or not applicable. */
  readonly released: boolean | null;
  readonly package: string | null;
  /** Null when it has features of its own: their states count. */
  readonly state: FeatureState | null;
  readonly features: readonly FeatureNode[];
}

export interface FeatureNeedNode {
  readonly id: string;
  readonly name: string;
  readonly journey: readonly JourneyStep[];
  readonly cancelled: FeatureCancellation | null;
  readonly replaces: readonly FeatureHistoryRef[];
  readonly features: readonly FeatureNode[];
}

export interface FeatureTreeV1 {
  readonly protocol: 1;
  readonly kind: typeof FEATURE_TREE_KIND;
  readonly repository_id: string;
  readonly collected_at: string;
  readonly needs: readonly FeatureNeedNode[];
}

/** The work that names one feature. */
export interface FeatureWork {
  /** An issue or a pull request is open, and not only planned. */
  readonly open: boolean;
  /** The commits on the default branch of its merged pull requests. */
  readonly merged: readonly string[];
  /** False when a bounded nested read did not prove all of the work facts. */
  readonly complete: boolean;
}

export interface ReleaseFacts {
  readonly files: readonly string[];
  /** The commits of the default branch that the release does not have. */
  readonly missing: ReadonlySet<string>;
  /** Merged commits whose ancestry in the actual release commit has been verified. */
  readonly included: ReadonlySet<string>;
}

/** A package is a declared release asset prefix, not a guessed platform name. */
export function matchesReleasePackage(own: string | null, files: readonly string[]): boolean {
  return own === null || files.some(file => {
    if (/\.(?:sha(?:256|512)|sig|asc)$/iu.test(file)) return false;
    return file === own || file.startsWith(own) && /^[-_.]/u.test(file.slice(own.length));
  });
}

function deliveryOf(feature: Feature, own: string | null, work: FeatureWork | undefined, release: ReleaseFacts | null): { state: FeatureState; released: boolean | null } {
  if (feature.cancelled !== null) return { state: 'cancelled', released: null };
  const merged = work?.merged ?? [];
  const complete = work?.complete !== false;
  const packed = release !== null && matchesReleasePackage(own, release.files);
  const included = packed && merged.some(commit => release.included.has(commit));
  const pending = merged.length > 0 && (!packed || merged.some(commit => release.missing.has(commit)));
  // A missing package says nothing about an older release, and an
  // unproven ancestry never establishes that any earlier work shipped.
  const unknown = !complete || merged.length > 0 && release !== null && (!packed || !included && merged.some(commit => !release.missing.has(commit)));
  const released = included ? true : unknown ? null : false;
  if (work?.open) return { state: 'doing', released };
  if (pending) return { state: 'waiting', released };
  if (unknown) return { state: 'unknown', released };
  return { state: included ? 'shipped' : 'planned', released };
}

export function withStates(tree: FeatureTree, work: ReadonlyMap<string, FeatureWork>, release: ReleaseFacts | null): readonly FeatureNeedNode[] {
  const visit = (feature: Feature, above: string | null): FeatureNode => {
    const own = feature.package ?? above;
    const delivery = feature.cancelled !== null ? { state: 'cancelled' as const, released: null } : feature.features.length > 0 ? { state: null, released: null } : deliveryOf(feature, own, work.get(feature.id), release);
    return {
      id: feature.id, name: feature.name, story: feature.story, scenarios: feature.scenarios, excludes: feature.excludes,
      cancelled: feature.cancelled, replaces: feature.replaces,
      evidence: feature.evidence.map(ref => ({ ...ref, definition_matches: ref.revision === feature.behavior_revision })),
      ...delivery, package: own,
      features: feature.cancelled !== null ? [] : feature.features.map(child => visit(child, own)),
    };
  };
  return tree.needs.map(need => ({ id: need.id, name: need.name, cancelled: need.cancelled, replaces: need.replaces, journey: need.cancelled === null ? need.journey : [], features: need.cancelled === null ? need.features.map(feature => visit(feature, need.package)) : [] }));
}

export type StateSums = Readonly<Record<FeatureState, number>>;

/** How many of the lowest features are in each state. */
export function sumStates(nodes: readonly (FeatureNode | FeatureNeedNode)[]): StateSums {
  const sums = { shipped: 0, waiting: 0, doing: 0, planned: 0, unknown: 0, cancelled: 0 };
  const visit = (node: FeatureNode | FeatureNeedNode): void => {
    if (node.cancelled !== null) sums.cancelled += 1;
    else if (!("state" in node) || node.state === null) node.features.forEach(visit);
    else sums[node.state] += 1;
  };
  nodes.forEach(visit);
  return sums;
}

export interface FoundFeature {
  /** The boxes above it, from the need down. */
  readonly above: readonly (FeatureNeedNode | FeatureNode)[];
  readonly node: FeatureNeedNode | FeatureNode;
}

export function findFeature(needs: readonly (FeatureNeedNode | FeatureNode)[], id: string): FoundFeature | null {
  const search = (nodes: readonly (FeatureNeedNode | FeatureNode)[], above: FoundFeature['above']): FoundFeature | null => {
    for (const node of nodes) {
      const found = node.id === id ? { above, node } : search(node.features, [...above, node]);
      if (found) return found;
    }
    return null;
  };
  return search(needs, []);
}

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const FEATURE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const TEXT = /\S/u;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REVISION = /^sha256:[0-9a-f]{64}$/u;

export function decodeFeatureTree(value: unknown): FeatureTreeV1 {
  const fail = (what: string): never => { throw new Error(`feature tree view invalid: ${what}`); };
  const { obj, array, nullable, oneOf, match } = decodeReaders(fail);
  const line = (text: unknown) => match(text, TEXT, 'text');
  const readCancellation = (value: unknown) => nullable(value, each => {
    const { reason, removed_by, look_again, disposition, source } = obj(each, ['reason','removed_by','look_again','disposition','source'], 'cancelled');
    if (removed_by !== null && (typeof removed_by !== 'number' || !Number.isSafeInteger(removed_by) || removed_by <= 0)) fail('removed_by');
    line(reason); nullable(look_again,line); nullable(disposition, value => oneOf(value,CANCELLATION_DISPOSITIONS,'disposition'));
    nullable(source, value => match(value,/^https:\/\/[^\s]+$/u,'cancellation source'));
  });
  const readReplaces = (value: unknown) => array(value,'replaces').forEach(raw => {
    const ref = obj(raw,['id','at'],'replacement'); match(ref.id,FEATURE_ID,'id'); match(ref.at,COMMIT,'commit');
  });
  const readFeature = (raw: unknown): void => {
    const node = obj(raw, ['id', 'name', 'story', 'scenarios', 'excludes', 'cancelled', 'replaces', 'evidence', 'state', 'released', 'package', 'features'], 'feature');
    match(node.id, FEATURE_ID, 'id');
    line(node.name);
    nullable(node.story, line);
    const scenarios = array(node.scenarios, 'scenarios').map(each => obj(each, ['id','name','given','when','then'],'scenario'));
    for (const scenario of scenarios) { match(scenario.id,FEATURE_ID,'scenario id'); [scenario.name,scenario.given,scenario.when,scenario.then].forEach(line); }
    for (const raw of array(node.evidence,'evidence')) {
      const ref = obj(raw,['scenario','revision','tree_commit','tested_commit','record_commit','record_path','kind','definition_matches'],'evidence');
      if (!scenarios.some(scenario => scenario.id === ref.scenario) || typeof ref.definition_matches !== 'boolean') fail('evidence scenario');
      match(ref.revision,REVISION,'revision'); [ref.tree_commit,ref.tested_commit,ref.record_commit].forEach(value=>match(value,COMMIT,'commit'));
      line(ref.record_path); oneOf(ref.kind,FEATURE_EVIDENCE_KINDS,'kind');
    }
    array(node.excludes, 'excludes').forEach(line);
    readCancellation(node.cancelled); readReplaces(node.replaces);
    nullable(node.package, line);
    if (node.released !== null && typeof node.released !== 'boolean') fail('released');
    const below = array(node.features, 'features');
    const state = nullable(node.state, value => oneOf(value, FEATURE_STATES, 'state'));
    if ((state === null) !== (below.length > 0) || (state === 'cancelled') !== (node.cancelled !== null)) fail('state');
    if ((state === null || state === 'cancelled') && node.released !== null ||
        state === 'shipped' && node.released !== true || state === 'planned' && node.released !== false) fail('release baseline');
    below.forEach(readFeature);
  };
  const view = obj(value, ['protocol', 'kind', 'repository_id', 'collected_at', 'needs'], 'view');
  if (view.protocol !== 1 || view.kind !== FEATURE_TREE_KIND) fail('protocol');
  match(view.repository_id, REPOSITORY_ID, 'repository_id');
  match(view.collected_at, ISO_TIME, 'collected_at');
  for (const each of array(view.needs, 'needs')) {
    const need = obj(each, ['id', 'name', 'journey', 'cancelled', 'replaces', 'features'], 'need');
    match(need.id, FEATURE_ID, 'id');
    line(need.name); readCancellation(need.cancelled); readReplaces(need.replaces);
    if (need.cancelled !== null && (array(need.features,'features').length || array(need.journey,'journey').length)) fail('cancelled need has active descendants');
    for (const step of array(need.journey, 'journey')) {
      const { id, step: text, features } = obj(step, ['id', 'step', 'features'], 'step');
      match(id, FEATURE_ID, 'step id');
      line(text);
      array(features, 'step features').forEach(id => match(id, FEATURE_ID, 'step feature'));
    }
    array(need.features, 'features').forEach(readFeature);
  }
  return value as FeatureTreeV1;
}

const STATE_WORDS: Readonly<Record<FeatureState, string>> = {
  shipped: 'in a release', waiting: 'merged, waits for a release', doing: 'in work', planned: 'not started', unknown: 'delivery unknown', cancelled: 'cancelled',
};

/** A box of the tree as text for the PM. */
export function featureText({ above, node }: FoundFeature): string {
  const line = (each: FeatureNeedNode | FeatureNode) =>
    `${each.name} (${FEATURE_LABEL_PREFIX}${each.id}${'state' in each && each.state !== null ? `, ${STATE_WORDS[each.state]}${each.released === true && each.state !== 'shipped' ? '; previous work is in the release' : ''}` : ''})`;
  const below = (nodes: readonly FeatureNode[], depth: number): string[] => nodes.flatMap(each => [`${'  '.repeat(depth)}- ${line(each)}`, ...below(each.features, depth + 1)]);
  const own = 'state' in node ? [
    ...(node.story === null ? [] : ['Story: ' + node.story]),
    ...node.scenarios.map(each => 'Done when: ' + each.name + '. Given ' + each.given + ', when ' + each.when + ', then ' + each.then + ' (scenario ' + each.id + ')'),
    ...(node.excludes.length === 0 ? [] : ['Out of scope: ' + node.excludes.join('; ')]),
    ...node.evidence.map(ref => 'Unverified evidence reference (' + ref.kind + ', ' + (ref.definition_matches ? 'matching definition' : 'historical definition') + '): ' + ref.scenario + '; tested ' + ref.tested_commit + '; record ' + ref.record_commit + ':' + ref.record_path),
  ] : [];
  const retired = node.cancelled === null ? [] : [
    'Cancelled because: ' + node.cancelled.reason,
    ...(node.cancelled.disposition === null ? [] : ['Disposition: ' + node.cancelled.disposition]),
    ...(node.cancelled.source === null ? [] : ['Source: ' + node.cancelled.source]),
    ...(node.cancelled.removed_by === null ? [] : ['Removed by PR #' + node.cancelled.removed_by]),
    ...(node.cancelled.look_again === null ? [] : ['Look again: ' + node.cancelled.look_again]),
  ];
  const lineage = node.replaces.map(ref => 'Replaces historical feature ' + ref.id + ' at ' + ref.at);
  return ['On the feature tree: ' + [...above.map(each => each.name), line(node)].join(' > '), ...own, ...retired, ...lineage, ...below(node.features, 0)].join('\n');
}
