/**
 * Validate the feature tree and detect removal of the file against the base.
 *
 * Usage: bun scripts/check-feature-tree.ts --base <git-ref>
 * Exit 0: pass or no tree. Exit 1: violation. Exit 2: error. An error is never a pass.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { FEATURE_TREE_PATH, parseFeatureTree } from '../src/core/ci/feature-tree';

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
  try { parseFeatureTree(readFileSync(FEATURE_TREE_PATH, 'utf8')); } catch (error) {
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
