/**
 * The feature tree: what the product does for its users, as needs and features.
 * Rules: docs/reference-configs/feature-tree.md. The file holds decisions of the PM.
 * It holds no state, because state is computed from issues, pull requests and releases.
 * Pure core module (no I/O).
 */
import { parse } from 'yaml';
import { isRecord } from '../evidence/is-record';

export const FEATURE_TREE_PATH = 'docs/feature-tree.yaml' as const;
export const FEATURE_TREE_SCHEMA = 'repo-harness.feature-tree/v1' as const;
/** A need is level 1. */
export const FEATURE_TREE_MAX_LEVEL = 5;

export interface FeatureScenario {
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
  readonly cancelled: { readonly reason: string; readonly removed_by: number | null; readonly look_again: string | null } | null;
  readonly package: string | null;
  readonly features: readonly Feature[];
}

export interface JourneyStep {
  readonly step: string;
  readonly features: readonly string[];
}

export interface UserNeed {
  readonly id: string;
  readonly name: string;
  /** The start of the name of the release file that brings it to users. It counts for everything below. */
  readonly package: string | null;
  readonly journey: readonly JourneyStep[];
  readonly features: readonly Feature[];
}

export interface FeatureTree {
  readonly schema: typeof FEATURE_TREE_SCHEMA;
  readonly needs: readonly UserNeed[];
}

// An id is also the end of the GitHub label `feature:<id>`, and a label holds at most 50 characters.
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ID_LIMIT = 42;

const fail = (where: string, problem: string): never => { throw new Error(`feature tree invalid: ${where}: ${problem}`); };

function record(value: unknown, required: readonly string[], optional: readonly string[], where: string): Record<string, unknown> {
  if (!isRecord(value)) return fail(where, 'must be a map');
  for (const key of required) if (!(key in value)) fail(where, `"${key}" is missing`);
  for (const key of Object.keys(value)) if (![...required, ...optional].includes(key)) fail(where, `"${key}" is not a field`);
  return value;
}

function text(value: unknown, where: string): string {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/u.test(value) ? value : fail(where, 'must be one line of text');
}

/** A field that is absent gives an empty list. A field that is present must have an entry. */
function list(parent: Record<string, unknown>, key: string, where: string): readonly unknown[] {
  if (!(key in parent)) return [];
  const value = parent[key];
  return Array.isArray(value) && value.length > 0 ? value : fail(`${where}.${key}`, 'must be a list with at least one entry');
}

export function parseFeatureTree(source: string): FeatureTree {
  let value: unknown;
  try { value = parse(source); } catch (error) { return fail('file', error instanceof Error ? error.message : String(error)); }
  const root = record(value, ['schema', 'needs'], [], 'file');
  if (root.schema !== FEATURE_TREE_SCHEMA) fail('schema', `must be ${FEATURE_TREE_SCHEMA}`);

  const ids = new Set<string>();
  const featureIds = new Set<string>();
  const readId = (id: unknown, where: string): string => {
    if (typeof id !== 'string' || !ID.test(id) || id.length > ID_LIMIT) return fail(where, `"id" must be lower-case words with hyphens, at most ${ID_LIMIT} characters`);
    if (ids.has(id)) fail(where, `the id "${id}" is used twice`);
    ids.add(id);
    return id;
  };

  const readFeature = (raw: unknown, level: number, path: string): Feature => {
    if (level > FEATURE_TREE_MAX_LEVEL) fail(path, `is on level ${level}, and the tree has at most ${FEATURE_TREE_MAX_LEVEL} levels`);
    const item = record(raw, ['id', 'name'], ['story', 'scenarios', 'excludes', 'cancelled', 'package', 'features'], path);
    const id = readId(item.id, path);
    featureIds.add(id);
    const scenarios = list(item, 'scenarios', id).map((entry, index): FeatureScenario => {
      const where = `${id}.scenarios[${index}]`;
      const scenario = record(entry, ['name', 'given', 'when', 'then'], [], where);
      return { name: text(scenario.name, `${where}.name`), given: text(scenario.given, `${where}.given`), when: text(scenario.when, `${where}.when`), then: text(scenario.then, `${where}.then`) };
    });
    if (new Set(scenarios.map((scenario) => scenario.name)).size !== scenarios.length) fail(id, 'two scenarios have the same name');
    const features = list(item, 'features', id).map((child, index) => readFeature(child, level + 1, `${id}.features[${index}]`));
    if (features.length > 0 && (scenarios.length > 0 || 'cancelled' in item)) fail(id, 'has features, so scenarios and "cancelled" go on those features');
    if (scenarios.length > 0 && !('story' in item)) fail(id, 'has scenarios, so it needs a "story"');
    let cancelled: Feature['cancelled'] = null;
    if ('cancelled' in item) {
      const entry = record(item.cancelled, ['reason'], ['removed_by', 'look_again'], `${id}.cancelled`);
      const by = entry.removed_by;
      if (by !== undefined && !(typeof by === 'number' && Number.isSafeInteger(by) && by > 0)) fail(`${id}.cancelled.removed_by`, 'must be a pull request number');
      cancelled = {
        reason: text(entry.reason, `${id}.cancelled.reason`),
        removed_by: (by as number | undefined) ?? null,
        look_again: 'look_again' in entry ? text(entry.look_again, `${id}.cancelled.look_again`) : null,
      };
    }
    return {
      id, name: text(item.name, `${id}.name`), story: 'story' in item ? text(item.story, `${id}.story`) : null, scenarios,
      excludes: list(item, 'excludes', id).map((entry, index) => text(entry, `${id}.excludes[${index}]`)), cancelled,
      package: 'package' in item ? text(item.package, `${id}.package`) : null, features,
    };
  };

  const needs = list(root, 'needs', 'file').map((raw, index): UserNeed => {
    const path = `needs[${index}]`;
    const need = record(raw, ['id', 'name', 'features'], ['package', 'journey'], path);
    const id = readId(need.id, path);
    return {
      id, name: text(need.name, `${id}.name`), package: 'package' in need ? text(need.package, `${id}.package`) : null,
      journey: list(need, 'journey', id).map((entry, step): JourneyStep => {
        const where = `${id}.journey[${step}]`;
        const item = record(entry, ['step', 'features'], [], where);
        return { step: text(item.step, `${where}.step`), features: list(item, 'features', where).map((feature) => text(feature, `${where}.features`)) };
      }),
      features: list(need, 'features', id).map((child, child_index) => readFeature(child, 2, `${id}.features[${child_index}]`)),
    };
  });
  // A journey can pass a feature of another need, so this check needs every id.
  for (const need of needs) for (const [index, step] of need.journey.entries()) for (const feature of step.features) {
    if (!featureIds.has(feature)) fail(`${need.id}.journey[${index}]`, `names the unknown feature "${feature}"`);
  }
  return { schema: FEATURE_TREE_SCHEMA, needs };
}

type Decision = Pick<Feature, 'scenarios' | 'excludes' | 'cancelled'>;
const UNDECIDED: Decision = { scenarios: [], excludes: [], cancelled: null };

function decisions(tree: FeatureTree): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (feature: Feature): void => {
    result.set(feature.id, decisionText(feature));
    feature.features.forEach(visit);
  };
  for (const need of tree.needs) need.features.forEach(visit);
  return result;
}

const decisionText = ({ scenarios, excludes, cancelled }: Decision): string => JSON.stringify([scenarios, excludes, cancelled]);

/**
 * The features that left the tree, or whose scenarios, limits or cancellation differ.
 * A new name, another parent and a new feature without scenarios are not in the list.
 */
export function changedDecisions(base: FeatureTree, head: FeatureTree): readonly string[] {
  const before = decisions(base);
  const after = decisions(head);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((id) => after.get(id) !== (before.get(id) ?? decisionText(UNDECIDED)));
}
