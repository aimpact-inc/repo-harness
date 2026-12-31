/**
 * FeatureTree: checks docs/feature-tree.yaml of the candidate tree, and its change since the
 * merge-base with a base ref, against docs/reference-configs/feature-tree.md. A change that also
 * touches other files must not change what the PM decided for a feature: its scenarios, its limits,
 * its cancellation or its place in the tree file. So a coding agent cannot change its own acceptance.
 *
 * Usage: bun scripts/check-feature-tree.ts --base <git-ref>
 * Exit 0: pass or no tree. Exit 1: violation. Exit 2: error. An error is never a pass.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { FEATURE_TREE_PATH, changedDecisions, parseFeatureTree, type FeatureTree } from '../src/core/ci/feature-tree';

function git(args: readonly string[]): string {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  return result.stdout;
}

export function main(args: readonly string[]): number {
  if (args.length !== 2 || args[0] !== '--base' || !args[1] || args[1].startsWith('-')) throw new Error('usage: bun scripts/check-feature-tree.ts --base <git-ref>');
  const base = git(['merge-base', args[1], 'HEAD']).trim();
  const inBase = git(['ls-tree', '--name-only', base, '--', FEATURE_TREE_PATH]).trim() !== '';
  if (!existsSync(FEATURE_TREE_PATH)) {
    if (!inBase) { console.log('[feature-tree] no tree'); return 0; }
    console.error(`[feature-tree] ${FEATURE_TREE_PATH} was deleted. Cancel a feature in the file; do not delete the file.`);
    return 1;
  }
  let head: FeatureTree;
  try { head = parseFeatureTree(readFileSync(FEATURE_TREE_PATH, 'utf8')); } catch (error) {
    console.error(`[feature-tree] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const others = git(['diff', '--name-only', '--no-renames', base, 'HEAD']).split('\n').filter((path) => path !== '' && path !== FEATURE_TREE_PATH);
  if (inBase && others.length > 0) {
    const changed = changedDecisions(parseFeatureTree(git(['show', `${base}:${FEATURE_TREE_PATH}`])), head);
    if (changed.length > 0) {
      console.error(`[feature-tree] this change also touches ${others.length} other file(s), such as ${others[0]}, and changes what the PM decided for: ${changed.join(', ')}. Put the tree change in its own pull request.`);
      return 1;
    }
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
