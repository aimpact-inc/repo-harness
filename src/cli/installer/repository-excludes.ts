import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'fs';
import { basename, dirname, join, resolve, sep } from 'path';
import type { AdoptionPlan } from '../../core/adoption/operations';
import { projectIgnoreBlock, renderManagedBlock } from '../../core/adoption/managed-block';
import { markedBlock, MARKED_BLOCK_FRAGMENTS } from '../../core/host-config/marked-block';
import { HostConfigError } from '../../core/host-config/types';
import { removeRuntimeStateIgnoreBlock, RUNTIME_STATE_IGNORE_CONTENT, runtimeStateIgnoreOperation, userExcludesFilePath } from '../../effects/adoption/gitignore-plan';
import { decode, openRepositoryFileGate } from '../../effects/host-config/gate';
import { repositoryConfigPaths, repositoryExcludePath, resolveHostConfigRepository, type HostConfigRepository } from '../../effects/host-config/repository';
import { expectedOf, hostConfigPaths, observeFile, replaceTarget, resolveHostPath } from '../../effects/host-config/store';
import { snapshotHostConfigWrite } from '../../effects/host-config/transaction-files';
import { isRepoHarnessAdoptedPath, readRepoHarnessRegistryStrictSnapshot } from '../../effects/repo-registry';
import { repoHarnessHome } from '../../effects/repo-harness-home';
import { readPathRecords } from '../../effects/host-config/path-records';
import { isReleasedUserExcludesBlock } from '../../effects/upgrade/released-values';
import { globalRuntimeScope, withRuntimeTransactionLock } from '../../effects/locking/runtime-transaction-lock';
import { installProfileStatePath } from '../../effects/host-config/install-state';

const SELECTOR = 'runtime-state';
const OWNER = MARKED_BLOCK_FRAGMENTS[SELECTOR];

/** The block that rh writes now, with no final line ending. */
function runtimeStateBlock(): string {
  return renderManagedBlock(runtimeStateIgnoreOperation(''));
}

/**
 * A path with its links followed: realpath.native of the path; for a missing path, the target of a
 * dangling link (relative to the link's directory), else the resolved parent and the remaining name.
 */
function followLinks(path: string): string {
  try { return realpathSync.native(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return followLinks(resolve(dirname(path), readlinkSync(path)));
    return join(followLinks(dirname(path)), basename(path));
  }
}

/** rh refuses only a write into its own home or into a path that the install ledger records for another owner. */
function assertWriteTarget(path: string, env: NodeJS.ProcessEnv): void {
  const owned = Object.keys(readPathRecords(env));
  for (const root of [repoHarnessHome(env), dirname(installProfileStatePath(env)), ...owned]) {
    const resolved = followLinks(root);
    if (path === resolved || path.startsWith(resolved + sep)) {
      throw new Error(`excludes_target_rh_managed: ${path} is in ${root}, which rh manages; fix the link, or remove the repository from the registry, then run the command again`);
    }
  }
}

/** Writes the block of one repository, or in a preview adds the path of an edited block. The caller holds the global runtime lock. */
function writeRepositoryExclude(env: NodeJS.ProcessEnv, repository: HostConfigRepository, preview?: string[]) {
  const path = repositoryExcludePath(repository);
  const block = runtimeStateBlock();
  const gate = openRepositoryFileGate(env, repositoryConfigPaths(env, repository));
  const recorded = gate.recorded(path).find(entry => entry.selector === SELECTOR);
  const content = decode(observeFile(path).bytes, path);
  const range = markedBlock.locate(content, SELECTOR);
  if (range) {
    const inserted = content.slice(range.start, range.end);
    const normalized = inserted.replaceAll('\r\n', '\n');
    const proved = recorded ? recorded.inserted === inserted : normalized === block || isReleasedUserExcludesBlock(normalized);
    if (preview && !proved && normalized !== block) preview.push(path);
    if (!preview && proved && !recorded) {
      gate.adopt(path, { kind: 'text_block', backup: null, externalChange: false,
        fragments: [{ owner: OWNER, selector: SELECTOR, kind: 'add', inserted, preimage: inserted }] });
    }
  }
  if (preview) return undefined;
  return gate.apply([{ path, backup: 'overrides-only', fragments: [{
    owner: OWNER, selector: SELECTOR, kind: range ? 'refresh' : 'add', strategy: markedBlock, value: block,
  }] }]);
}

/**
 * Runs before a plan replaces the project `.gitignore` block. When the old block holds a rule that now
 * lives in the runtime-state block, that block is written first, so no ignored file becomes untracked.
 * `checkout` selects the clone: a refresh in a temporary worktree passes the registered checkout.
 * Returns the notices of the write; a refused write throws, and the caller must not apply the plan.
 */
export function coverMovedIgnoreRules(plan: AdoptionPlan, checkout: string, env: NodeJS.ProcessEnv): readonly string[] {
  if (!plan.operations.some(operation => operation.kind === 'appendManagedBlock' && operation.path === '.gitignore' && operation.status === 'planned')) return [];
  const ignore = join(plan.repoRoot, '.gitignore');
  if (!existsSync(ignore) || !existsSync(join(checkout, '.git'))) return [];
  const range = projectIgnoreBlock(readFileSync(ignore, 'utf8'));
  if (range.kind !== 'balanced') return [];
  const moved = new Set(RUNTIME_STATE_IGNORE_CONTENT.split('\n').filter(line => line && !line.startsWith('#')));
  if (!range.block.split('\n').some(line => moved.has(line))) return [];
  try {
    return withRuntimeTransactionLock(globalRuntimeScope(env), () => writeRepositoryExclude(env, resolveHostConfigRepository(checkout))?.notices ?? []);
  } catch (error) {
    throw new Error(`the .gitignore block keeps its rules, because the runtime-state block of .git/info/exclude cannot replace them: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * `incomplete` names each registered repository that does not hold a proved block (missing, not a
 * Git repository, or unbalanced markers); `targets` holds the exclude files that rh wrote or proved.
 */
export interface RepositoryExcludesResult { readonly status: 'ok' | 'failed'; readonly detail: string; readonly incomplete: readonly string[]; readonly targets: readonly string[] }

/**
 * Writes the runtime-state block into the exclude file of each adopted repository in the registry,
 * through the repository ledger of its clone: the record reaches the ledger before the write, so
 * uninstall finds every block that rh wrote. Historical private lists are not replayed.
 * Every caller holds the global runtime lock, so block updates are serialized.
 */
export function writeRepositoryExcludes(env: NodeJS.ProcessEnv, preview?: string[]): RepositoryExcludesResult {
  const lines: string[] = [];
  const unavailable: string[] = [];
  const owners = new Map<string, string>();
  const failed = (error: unknown) => ({ status: 'failed' as const, detail: [...lines, error instanceof Error ? error.message : String(error)].join('; '), incomplete: unavailable, targets: [...owners.keys()] });
  let repos;
  try {
    repos = [...readRepoHarnessRegistryStrictSnapshot({ env }).repos].sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) { return failed(error); }
  for (const repo of repos) {
    if (!existsSync(repo.path)) { unavailable.push(`${repo.path}: missing`); continue; }
    if (!isRepoHarnessAdoptedPath(repo.path)) continue;
    let repository: HostConfigRepository;
    try { repository = resolveHostConfigRepository(repo.path); }
    catch { unavailable.push(`${repo.path}: not a Git worktree root`); continue; }
    const path = repositoryExcludePath(repository);
    if (owners.has(path)) { lines.push(`${path}: written for ${owners.get(path)}`); continue; }
    owners.set(path, repo.path);
    try {
      const result = writeRepositoryExclude(env, repository, preview);
      if (result) lines.push(...(result.notices ?? [`${path}: ${result.written.length ? 'written' : 'current'}`]));
    } catch (error) {
      // The file stays as it is: not UTF-8, unbalanced markers, or a target that the admission refuses.
      if (!(error instanceof HostConfigError)) return failed(error);
      unavailable.push(`${path}: ${error.message}`);
    }
  }
  if (unavailable.length) lines.push(`unavailable registered repositories: ${unavailable.join(', ')}`);
  return { status: 'ok', detail: lines.join('; ') || 'no adopted repository is registered', incomplete: unavailable, targets: [...owners.keys()] };
}

/**
 * Read-only clean-reinstall preview: only the exact released RH block is
 * a retirement candidate, never the user-owned file.
 */
export function planUserExcludesRetirement(env: NodeJS.ProcessEnv): string | null {
  try {
    const excludes = userExcludesFilePath(env);
    if (!excludes.ok || !existsSync(excludes.path)) return null;
    const target = resolveHostPath(hostConfigPaths(env), excludes.path);
    const bytes = observeFile(target).bytes;
    if (bytes === null) return null;
    const removal = removeRuntimeStateIgnoreBlock(bytes.toString('latin1'));
    if (removal.status !== 'removed' || removal.editedBlock !== undefined) return null;
    // The explicit preview may run before the recognized obsolete ledger is
    // archived. It identifies a candidate only; the actual transaction checks
    // current ownership and repository-local proof before writing.
    return excludes.path;
  } catch { return null; }
}

/** One-time removal, called only by explicit clean reinstall after current
 * repository-local rules are proved. Unknown/edited user data always stays. */
export function retireUserExcludesBlock(env: NodeJS.ProcessEnv, repositories: RepositoryExcludesResult): { status: 'ok' | 'skipped'; detail: string } {
  const excludes = userExcludesFilePath(env);
  if (!excludes.ok) return { status: 'skipped', detail: `user-level Git excludes file not resolved; nothing removed: ${excludes.error}` };
  const path = excludes.path;
  try {
    if (!existsSync(path)) return { status: 'skipped', detail: `${path}: absent` };
    const target = resolveHostPath(hostConfigPaths(env), path);
    const { observation, bytes } = observeFile(target);
    const current = expectedOf(observation, target);
    if (bytes === null) return { status: 'skipped', detail: `${path}: absent` };
    const removal = removeRuntimeStateIgnoreBlock(bytes.toString('latin1'));
    if (removal.status === 'none') return { status: 'skipped', detail: `${path}: no runtime-state block` };
    if (repositories.status !== 'ok' || repositories.incomplete.length) {
      return { status: 'skipped', detail: `${path}: kept the runtime-state block until every registered repository holds its own proved block` };
    }
    if (repositories.targets.includes(target)) {
      return { status: 'skipped', detail: `${path}: kept the runtime-state block; this file is also a repository exclude file` };
    }
    if (removal.status !== 'removed' || removal.editedBlock !== undefined) {
      return { status: 'skipped', detail: `${path}: retained an unbalanced or edited block; no user data removed` };
    }
    assertWriteTarget(target, env);
    const result = Buffer.from(removal.content, 'latin1');
    snapshotHostConfigWrite(target, current, bytes, result);
    replaceTarget(target, result, current);
    return { status: 'ok', detail: `${path}: removed the runtime-state block; each adopted repository holds it in .git/info/exclude` };
  } catch (error) {
    return { status: 'skipped', detail: `${path}: kept the runtime-state block: ${error instanceof Error ? error.message : String(error)}` };
  }
}
