import { syncInstalledSkillCopies } from "../../installer/skill-sync";
import type { RuntimeTransactionContext } from '../../../effects/locking/runtime-transaction-lock';
import { existsSync } from "fs";
import { retireUserExcludesBlock, writeRepositoryExcludes } from "../../installer/repository-excludes";
import { userInfo } from "os";
import { join } from "path";
import type { InstallTargetSpec } from "../install";
import { gitChildEnv } from "../../../effects/git/runner";
import type { InstallProfile } from "../../../effects/host-config/install-state";
import type { PluginId } from "../../../core/skill-surface/plugin-manifest";
import { discoverWindowsProtectedHelperContract, resolvePlatformBashBin, resolveProtectedHelperPlatform, writeWindowsProtectedHelperContract } from "../../../effects/runtime/protected-helper-platform";
import { runProcess, withStepName } from './shared';
import type { GlobalRuntimeStep } from './types';

export function syncRuntimeSkill(
  sourceRoot: string,
  plugins: readonly PluginId[],
  target: InstallTargetSpec,
  env: NodeJS.ProcessEnv = process.env,
  transaction?: string,
  profile: InstallProfile = 'local',
): GlobalRuntimeStep {
  const script = join(sourceRoot, 'scripts', 'sync-codex-installed-copies.sh');
  if (!existsSync(script)) return { step: 'sync repo-harness skill runtime', status: 'skipped', detail: 'script not found: ' + script };
  try {
    const result = syncInstalledSkillCopies(
      sourceRoot,
      {
        ...env,
        REPO_HARNESS_INSTALL_PLUGINS: plugins.join(','),
        REPO_HARNESS_HOST_PROFILE: profile,
        REPO_HARNESS_INCLUDE_PI: target === 'both' && plugins.includes('pi') ? '1' : '0',
      },
      transaction,
    );
    return { step: 'sync repo-harness skill runtime', status: result.ok ? 'ok' : 'failed', stdout: result.stdout, stderr: result.stderr };
  } catch (error) { return { step: 'sync repo-harness skill runtime', status: 'failed', detail: (error as Error).message }; }
}

const AGENT_FLEET_STEP = 'install agent fleet';
export const GLOBAL_RULES_REFRESH_STEP = 'refresh global working rules';

export const RUNTIME_IGNORE_RULES_STEP = 'write runtime ignore rules';
const RETIRE_USER_EXCLUDES_STEP = 'retire user-level runtime ignore block';

/**
 * Writes the runtime-state block into each adopted repository's `.git/info/exclude`.
 * Update then runs the one-shot removal of the block that earlier releases wrote to the user-level Git excludes file.
 */
export function writeRuntimeIgnoreRules(env: NodeJS.ProcessEnv, updateMode: boolean): GlobalRuntimeStep[] {
  const repositories = writeRepositoryExcludes(env);
  const step: GlobalRuntimeStep = { step: RUNTIME_IGNORE_RULES_STEP, status: repositories.status, detail: repositories.detail };
  return updateMode ? [step, { step: RETIRE_USER_EXCLUDES_STEP, ...retireUserExcludesBlock(env, repositories) }] : [step];
}

export function installAgentFleet(sourceRoot: string, bunExecutable: string, env: NodeJS.ProcessEnv, transaction?: string): GlobalRuntimeStep {
  const script = join(sourceRoot, 'scripts', 'install-agent-fleet.sh');
  if (!existsSync(script)) {
    return { step: AGENT_FLEET_STEP, status: 'failed', detail: `script not found: ${script}` };
  }
  let bashBin: string;
  try {
    bashBin = resolvePlatformBashBin();
  } catch (error) {
    return { step: AGENT_FLEET_STEP, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
  const run = runProcess(bashBin, [script], sourceRoot, { ...env, REPO_HARNESS_BUN_BIN: bunExecutable, REPO_HARNESS_RUNTIME_TRANSACTION: transaction });
  if (run.status === 'failed') {
    const stderrLines = (run.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    const fleetLines = stderrLines.filter((line) => line.startsWith('[fleet] ')).map((line) => line.slice('[fleet] '.length));
    const otherStderr = stderrLines.filter((line) => !line.startsWith('[fleet] ')).join('\n');
    if (fleetLines.length > 0) {
      return withStepName({ ...run, stderr: otherStderr || undefined }, AGENT_FLEET_STEP, fleetLines.join('; '));
    }
  }
  return withStepName(run, AGENT_FLEET_STEP);
}
export function configureProtectedHelperPlatform(
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  runtimeLock?: RuntimeTransactionContext,
): GlobalRuntimeStep {
  if (platform !== 'win32') {
    return {
      step: 'configure protected helper platform',
      status: 'skipped',
      detail: `native ${platform} system toolchain`,
    };
  }
  try {
    const account = userInfo();
    const contract = discoverWindowsProtectedHelperContract({ env });
    const runtime = resolveProtectedHelperPlatform({
      platform,
      accountHome: account.homedir,
      accountUsername: account.username,
      bunExecutable,
      contract,
    });
    const probeEnv: NodeJS.ProcessEnv = {
      HOME: runtime.accountHome,
      USER: runtime.accountUsername,
      LOGNAME: runtime.accountUsername,
      OS: 'Windows_NT',
      USERPROFILE: runtime.accountHome,
      USERNAME: runtime.accountUsername,
      SystemRoot: runtime.systemRoot,
      WINDIR: runtime.systemRoot,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      PATH: runtime.pathEntries.join(runtime.pathDelimiter),
      TMPDIR: runtime.tempDir,
      TEMP: runtime.tempDir,
      TMP: runtime.tempDir,
    };
    const git = runProcess(contract.git_bin, ['--version'], cwd, gitChildEnv(['--version'], probeEnv), false);
    if (git.status !== 'ok') {
      return { ...git, step: 'configure protected helper platform', detail: 'Git for Windows probe failed' };
    }
    const bash = runProcess(contract.bash_bin, ['--version'], cwd, probeEnv, false);
    if (bash.status !== 'ok') {
      return { ...bash, step: 'configure protected helper platform', detail: 'Git for Windows Bash probe failed' };
    }
    const taskkill = runProcess(runtime.taskkillBin!, ['/?'], cwd, probeEnv, false);
    if (taskkill.status !== 'ok') {
      return { ...taskkill, step: 'configure protected helper platform', detail: 'Windows taskkill probe failed' };
    }
    const written = writeWindowsProtectedHelperContract(contract, account.homedir, runtimeLock);
    return {
      step: 'configure protected helper platform',
      status: 'ok',
      detail: `${written.changed ? 'pinned' : 'verified'} ${contract.distribution} at ${contract.git_root}`,
    };
  } catch (error) {
    return {
      step: 'configure protected helper platform',
      status: 'failed',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}
