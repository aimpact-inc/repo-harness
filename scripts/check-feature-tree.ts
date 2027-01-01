/**
 * Validate the feature tree and detect removal of the file against the base.
 *
 * Usage: bun scripts/check-feature-tree.ts --base <git-ref>
 * Optional proposal check: --base <exact-commit> --transition structural|owner_direction [--prune <id>:<reason> ...]
 * Exit 0: pass or no tree. Exit 1: violation. Exit 2: error. An error is never a pass.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { FEATURE_TREE_PATH, parseFeatureTree, type FeatureTree } from '../src/core/ci/feature-tree';
import { validateFeatureTreeTransition, type FeatureTreeTransition } from '../src/core/ci/feature-tree-transition';

function git(args: readonly string[]): string {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  return result.stdout;
}

const EXACT_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const usage = 'usage: bun scripts/check-feature-tree.ts --base <git-ref> [--transition structural|owner_direction [--prune <id>:<reason> ...]]';

function proposal(base: string, candidate: FeatureTree, mode: FeatureTreeTransition['mode'], prune: FeatureTreeTransition['prune']): void {
  const previous = parseFeatureTree(git(['show', base + ':' + FEATURE_TREE_PATH]));
  const history = new Map<string, FeatureTree>();
  const read = (at: string) => {
    if (at === base || history.has(at)) return;
    // Only actual immutable sources in this checkout's base history, not a
    // model assertion or arbitrary object/file. Missing history is not a pass.
    git(['merge-base', '--is-ancestor', at, base]);
    history.set(at, parseFeatureTree(git(['show', at + ':' + FEATURE_TREE_PATH])));
  };
  const walk = (node: FeatureTree['needs'][number] | FeatureTree['needs'][number]['features'][number]) => {
    node.replaces.forEach(ref => read(ref.at));
    if ('evidence' in node) node.evidence.forEach(ref => read(ref.tree_commit));
    node.features.forEach(walk);
  };
  candidate.needs.forEach(walk);
  validateFeatureTreeTransition(previous, candidate, {mode, base_commit: base, prune, history});
}

export function main(args: readonly string[]): number {
  if (args.length < 2 || args[0] !== '--base' || !args[1] || args[1].startsWith('-')) throw new Error(usage);
  let mode: FeatureTreeTransition['mode'] | undefined;
  const prunes: {id: string; reason: string}[] = [];
  if (args.length > 2) {
    if (args[2] !== '--transition' || (args[3] !== 'structural' && args[3] !== 'owner_direction') || !EXACT_COMMIT.test(args[1])) throw new Error(usage);
    mode = args[3];
    for (let i = 4; i < args.length; i += 2) {
      const value = args[i+1] ?? '';
      const colon = value.indexOf(':');
      if (mode !== 'owner_direction' || args[i] !== '--prune' || colon <= 0 || !value.slice(colon+1).trim()) throw new Error(usage);
      prunes.push({id:value.slice(0,colon), reason:value.slice(colon+1).trim()});
    }
  }
  const base = git(['merge-base', args[1], 'HEAD']).trim();
  if (mode && base !== args[1]) throw new Error('proposal base must be the exact ancestor commit');
  const inBase = git(['ls-tree', '--name-only', base, '--', FEATURE_TREE_PATH]).trim() !== '';
  if (!existsSync(FEATURE_TREE_PATH)) {
    if (!inBase && !mode) { console.log('[feature-tree] no tree'); return 0; }
    console.error(`[feature-tree] ${FEATURE_TREE_PATH} was deleted. Cancel a feature in the file; do not delete the file.`);
    return 1;
  }
  try {
    const candidate = parseFeatureTree(readFileSync(FEATURE_TREE_PATH, 'utf8'));
    if (mode) {
      if (!inBase) throw new Error('proposal transition requires an existing v2 base tree');
      proposal(base, candidate, mode, prunes.map(ref=>({...ref, at:base})));
      console.log('[feature-tree] proposal transition checked; authority and acceptance not verified');
    }
  } catch (error) {
    console.error(`[feature-tree] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log('[feature-tree] pass');
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`[feature-tree] error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
