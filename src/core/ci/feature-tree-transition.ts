/** Pure authoring proposal check. Not a merge gate or a grant to write. */
import type { FeatureTree, Feature, UserNeed, FeatureHistoryRef } from './feature-tree';
import { canonicalize } from '../evidence/canonical-json';

type Indexed = { node: Feature | UserNeed; parent: string | null; inactive: boolean; semantic: string };
function index(tree: FeatureTree): Map<string, Indexed> {
  const result = new Map<string, Indexed>();
  const visit = (node: Feature | UserNeed, parent: string | null, inherited: boolean, packageAbove: string | null) => {
    const inactive = inherited || node.cancelled !== null;
    const own = node.package ?? packageAbove;
    const semantic = 'behavior_revision' in node
      ? canonicalize({ behavior: node.behavior_revision, leaf: node.features.length === 0, cancelled: node.cancelled, replaces: node.replaces })
      : canonicalize({ need: node.name, package: own, journey: node.journey, cancelled: node.cancelled, replaces: node.replaces });
    result.set(node.id,{node,parent,inactive,semantic});
    node.features.forEach(child => visit(child,node.id,inactive,own));
  };
  tree.needs.forEach(need=>visit(need,null,false,null));
  return result;
}
export interface FeatureTreeTransition {
  readonly mode: 'structural' | 'owner_direction';
  readonly base_commit: string;
  /** Explicit highest removed subtree roots, all pinned to the exact base. */
  readonly prune: readonly (FeatureHistoryRef & { readonly reason: string })[];
  /** Actual immutable same-project trees resolved by the future writer; never inferred from model input. */
  readonly history: ReadonlyMap<string,FeatureTree>;
}

/** Throws on an inconsistent proposal. A future writer must establish authority,
 * current head and historical completeness independently before calling it. */
export function validateFeatureTreeTransition(base: FeatureTree, candidate: FeatureTree, change: FeatureTreeTransition): void {
  const old = index(base), next = index(candidate);
  const fail = (message: string): never => { throw new Error('feature tree transition: ' + message); };
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(change.base_commit)) fail('invalid base commit');
  const prune = new Set(change.prune.map(ref=>ref.id));
  if (prune.size !== change.prune.length) fail('duplicate prune');
  for(const ref of change.prune) {
    if(ref.at !== change.base_commit || !ref.reason.trim() || !old.has(ref.id) || next.has(ref.id)) fail('prune must bind a removed base node');
  }
  const wasPruned = (id: string): boolean => {
    let current: string | null = id;
    while(current !== null) { if(prune.has(current)) return true; current = old.get(current)?.parent ?? null; }
    return false;
  };
  for(const [id, before] of old) {
    const after = next.get(id);
    if(!after) {
      if(change.mode === 'structural' || !wasPruned(id)) fail('removal needs explicit prune: ' + id);
      continue;
    }
    if(('behavior_revision' in before.node) !== ('behavior_revision' in after.node)) fail('stable id changed kind: ' + id);
    if(change.mode === 'structural' && (before.semantic !== after.semantic || before.inactive !== after.inactive)) fail('semantic change needs owner direction: ' + id);
    if(change.mode === 'structural' && 'evidence' in before.node && 'evidence' in after.node) {
      const retained = new Set(after.node.evidence.map(canonicalize));
      if(before.node.evidence.some(ref=>!retained.has(canonicalize(ref)))) fail('evidence removal needs explicit owner direction: ' + id);
    }
  }
  const oldHistorically = new Set<string>();
  for(const tree of change.history.values()) for(const id of index(tree).keys()) oldHistorically.add(id);
  const historyIndex = new Map<string,Map<string,Indexed>>();
  for(const [at, tree] of change.history) historyIndex.set(at,index(tree));
  const at = (commit: string) => commit === change.base_commit ? old : historyIndex.get(commit);
  for(const [id, after] of next) {
    if(!old.has(id) && (change.mode === 'structural' || oldHistorically.has(id))) fail('new or reused id: ' + id);
    const prior = old.get(id)?.node;
    for(const ref of after.node.replaces) {
      if(!prior?.replaces.some(existing=>existing.id===ref.id && existing.at===ref.at) && !at(ref.at)?.has(ref.id)) fail('unverified replacement target: ' + ref.id);
      if(next.has(ref.id) && !next.get(ref.id)!.inactive) fail('replacement target is active: ' + ref.id);
    }
    if ('evidence' in after.node) for(const ref of after.node.evidence) {
      if (prior && 'evidence' in prior && prior.evidence.some(each=>canonicalize(each)===canonicalize(ref))) continue;
      const source = at(ref.tree_commit)?.get(id)?.node;
      if(!source || !('behavior_revision' in source) || source.behavior_revision!==ref.revision || !source.scenarios.some(scenario=>scenario.id===ref.scenario))
        fail('unverified evidence definition: ' + id + '/' + ref.scenario);
      // Exact record bytes and tested implementation still require actual receipt
      // verification by the future writer. Definition identity alone is not PASS.
    }
  }
}
