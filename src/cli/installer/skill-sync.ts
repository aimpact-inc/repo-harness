import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hashManagedTree, installedCopyTreeOptions, managedTreeEntries, OWNER_MARKER } from '../../effects/managed-tree';
import { parseSkillSurfaceCatalog } from '../../core/skill-surface/catalog';
import { hardDependencyPluginIds, parsePluginList } from '../../core/skill-surface/plugin-manifest';
import { requireHome } from '../../effects/repo-harness-home';
import { openHostConfigGate } from '../../effects/host-config/gate';
import { runProcess } from '../../effects/process-runner';
import { resolvePlatformBashBin } from '../../effects/runtime/protected-helper-platform';
import { planSkillSync, withHostConfigTransaction } from './install-profile';
import { parseInstallProfile } from '../../effects/host-config/install-state';
import { atomicWriteFileSync } from './shared';

/** Build a new copy in rh's transaction directory. Host publication stays at the gate. */
export function stageInstalledSkillCopy(source: string, surface: 'canonical-skill' | 'command-facade', transaction: string,
  contract: Parameters<typeof installedCopyTreeOptions>[1]): string {
  const projection = installedCopyTreeOptions(surface, contract);
  const staged = mkdtempSync(join(transaction, 'skill-copy-'));
  for (const entry of managedTreeEntries(source, projection)) {
    const destination = join(staged, entry.path);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(source, entry.path), destination, { verbatimSymlinks: true });
  }
  writeFileSync(join(staged, OWNER_MARKER), JSON.stringify({ owner: 'repo-harness', surface, content_hash: hashManagedTree(staged) }) + '\n');
  return staged;
}

/** Run the shell writer with the gate's declared destinations. */
export function syncInstalledSkillCopies(sourceRoot: string, env: NodeJS.ProcessEnv, transaction?: string,
  script = join(sourceRoot, 'scripts', 'sync-codex-installed-copies.sh')) {
  requireHome(env);
  // The planner and the shell writer build link targets from this one root string; an adopted link must be the link that the writer writes.
  const packageRoot = resolve(sourceRoot);
  const selection = env.REPO_HARNESS_INSTALL_PLUGINS;
  const plugins = selection === undefined ? hardDependencyPluginIds() : selection === '' ? [] : parsePluginList(selection);
  const profile = env.REPO_HARNESS_HOST_PROFILE === undefined || env.REPO_HARNESS_HOST_PROFILE === ''
    ? 'local'
    : parseInstallProfile(env.REPO_HARNESS_HOST_PROFILE);
  const manifest = join(packageRoot, 'assets/skill-commands/manifest.json');
  const catalog = parseSkillSurfaceCatalog(readFileSync(manifest, 'utf8'), { declared: true });
  if (catalog.status !== 'valid') throw new Error('invalid skill-surface catalog: ' + manifest);
  return withHostConfigTransaction(env, transaction, root => {
    const { declared, retired, currentLinks } = planSkillSync(plugins, env, catalog.catalog, packageRoot, profile);
    const gate = openHostConfigGate({ env });
    if (declared.some(({ path }) => /[\r\n]/.test(path))) throw new Error('skill path contains a newline');
    const run = (checkedLinks?: readonly { path: string }[]) => {
      const plan = mkdtempSync(join(root, 'skill-sync-'));
      const declaredFile = join(plan, 'declared-paths');
      const retiredFile = join(plan, 'retired-paths');
      atomicWriteFileSync(declaredFile, (checkedLinks ?? declared).map(entry => entry.path).join('\n') + '\n', { mode: 0o600 });
      atomicWriteFileSync(retiredFile, retired.join('\n') + '\n', { mode: 0o600 });
      const args = checkedLinks ? [script, '--check-current-links', declaredFile] : [script];
      const result = runProcess(env.REPO_HARNESS_SYNC_SHELL ?? resolvePlatformBashBin(), args, { cwd: packageRoot, env: { ...env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', REPO_HARNESS_SOURCE_ROOT: packageRoot,
        REPO_HARNESS_SYNC_DECLARED_PATHS_FILE: checkedLinks ? undefined : declaredFile,
        REPO_HARNESS_SYNC_RETIRED_PATHS_FILE: retiredFile } });
      if (!result.ok) throw new Error(result.stderr || result.error || 'skill sync failed');
      return result;
    };
    // Delegation publishes the ledger even when the writer leaves every link intact.
    if (currentLinks?.length) {
      const plan = gate.planPaths(currentLinks);
      if (!plan.refusals.length && plan.entries.every(entry => entry.action === 'unchanged')) return run(plan.entries);
    }
    let result: ReturnType<typeof runProcess> | undefined;
    gate.delegate(declared, () => { result = run(); }, { transaction: root });
    return result!;
  });
}
