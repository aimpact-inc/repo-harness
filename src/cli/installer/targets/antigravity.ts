import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parseJsonText } from '../../../core/evidence/file-syntax';
import { isRecord } from '../../../core/evidence/is-record';
import { jsonFragment, jsonFragmentValue } from '../../../core/host-config/json-fragment';
import { shellQuote } from '../../../core/shell-quote';
import { facadesForSelection, hostSkillPlacements, parseSkillSurfaceCatalog } from '../../../core/skill-surface/catalog';
import type { HostConfigLedger } from '../../../core/host-config/types';
import type { PluginId, SurfaceOwner } from '../../../core/skill-surface/plugin-manifest';
import {
  ANTIGRAVITY_HOOK_SELECTOR,
  AntigravityHooksPathError,
  antigravityAgentsDirHostPath,
  antigravityGlobalRulesHostPath,
  antigravityGlobalRulesPath,
  antigravityHooksPath,
  antigravityHostPath,
  antigravitySkillsDirHostPath,
  checkAntigravityPath,
  checkAntigravityRecordPath,
  decode,
  openHostConfigGate,
  ownsPathEntry,
  planPathRevertEntry,
  resolveUserConfigFile,
  type HostConfigFileChange,
  type HostConfigPathWrite,
  type HostConfigRevertEntry,
} from '../../../effects/host-config/gate';
import { antigravityDirMatches, partitionPathRecords, pathRecordKey, type PathRecords } from '../../../effects/host-config/path-records';
import { hostConfigPaths, observeFile, readLedger, readProjectedLedger } from '../../../effects/host-config/store';
import { observeEntryIdentity } from '../../../effects/host-config/whole-path';
import { antigravitySkillRoot } from '../../../effects/host-skill-roots';
import { requireHome } from '../../../effects/repo-harness-home';
import { ANTIGRAVITY_GUARD_DENIAL, antigravityHookMatcher } from '../../hook/host-adapter';
import {
  GLOBAL_RULES_SELECTOR,
  GLOBAL_RULES_UNBALANCED,
  applyGlobalContextRefresh,
  globalContextFileChange,
  inspectGlobalContext,
  preflightGlobalContextRefresh,
} from '../global-context';
import { antigravitySeatAgentRecords, defaultPluginSelection, readInstallState, unrecordedAntigravitySeatAgents } from '../install-profile';
import { installStatePendingMigration, planInstallStateMigration } from '../install-state-migration';
import { enabledPlugins } from '../install-state';
import { buildAntigravityHooks } from '../managed-entries';
import { bunGlobalPackageRoot, skillLinkMatches } from '../skill-projection';
import type { AgentTarget, InstallOptions, TargetId, WriteResult } from '../types';

const PACKAGE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/** Canonical package root whose catalog, global rules template, and bundled skills Antigravity projects. */
export function antigravitySourceRoot(env: NodeJS.ProcessEnv = process.env): string {
  const globalRoot = bunGlobalPackageRoot(env);
  return globalRoot
    && existsSync(join(globalRoot, 'package.json'))
    && existsSync(join(globalRoot, 'assets', 'skill-commands', 'manifest.json'))
    ? globalRoot
    : PACKAGE_ROOT;
}

/** Validates no-symlink boundaries on ~/.gemini, config, hooks.json, AGENTS.md, and skills before any write. */
export function checkAntigravityAllPaths(env: NodeJS.ProcessEnv = process.env): void {
  const paths = hostConfigPaths(env);
  checkAntigravityPath(antigravityHostPath(env, paths));
  checkAntigravityPath(antigravityGlobalRulesHostPath(env, paths));
  checkAntigravityPath(antigravitySkillsDirHostPath(env, paths), 'directory');
}

function antigravityPlugins(env: NodeJS.ProcessEnv, preview = false): readonly PluginId[] {
  const projected = preview && installStatePendingMigration(env) ? planInstallStateMigration(env)?.state : null;
  const installed = projected ?? readInstallState(env);
  return installed ? enabledPlugins(installed) : defaultPluginSelection('both', env).plugins;
}

export interface AntigravitySkillProjection {
  readonly host: 'antigravity';
  readonly name: string;
  readonly owner: SurfaceOwner;
  readonly source: string;
  readonly destination: string;
}

function readAntigravityCatalog(sourceRoot: string) {
  const manifestPath = join(sourceRoot, 'assets', 'skill-commands', 'manifest.json');
  const parsed = parseSkillSurfaceCatalog(readFileSync(manifestPath, 'utf8'), { declared: true });
  if (parsed.status !== 'valid') {
    const detail = parsed.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; ');
    throw new Error(`invalid skill-surface catalog ${manifestPath}: ${detail}`);
  }
  return parsed.catalog;
}

/** Expected symlinks under ~/.gemini/config/skills, from the skill catalog. */
export function expectedAntigravitySkillProjections(
  sourceRoot: string,
  home: string,
  plugins: readonly PluginId[],
  catalog = readAntigravityCatalog(sourceRoot),
): readonly AntigravitySkillProjection[] {
  const facades = new Set(facadesForSelection(catalog, plugins));
  const placements = hostSkillPlacements(catalog, plugins);
  const selected = new Set([...facades, ...placements.antigravity]);
  const root = antigravitySkillRoot(home);
  const projections: AntigravitySkillProjection[] = [
    { host: 'antigravity', name: catalog.router, owner: 'core', source: sourceRoot, destination: join(root, catalog.router) },
  ];
  for (const pkg of catalog.packages) {
    if (pkg.source === null || !pkg.hosts.includes('antigravity') || !selected.has(pkg.name)) continue;
    projections.push({
      host: 'antigravity',
      name: pkg.name,
      owner: pkg.owner,
      source: join(sourceRoot, pkg.source),
      destination: join(root, pkg.name),
    });
  }
  return projections;
}

function antigravityRecords(env: NodeJS.ProcessEnv, preview: boolean) {
  const paths = hostConfigPaths(env);
  const ledger = (preview ? readProjectedLedger : readLedger)(paths);
  const hooksPath = antigravityHostPath(env, paths);
  const rulesPath = antigravityGlobalRulesHostPath(env, paths);
  const antigravityPaths = Object.entries(ledger.paths).filter(([, record]) => record.host === 'antigravity');
  const skillsRoot = antigravityPaths.length > 0 ? antigravitySkillsDirHostPath(env, paths) : null;
  return {
    hooks: ledger.fragments.some((record) => record.file === hooksPath && record.owner === 'core'
      && record.selector === ANTIGRAVITY_HOOK_SELECTOR && record.kind === 'add'),
    rules: ledger.fragments.some((record) => record.file === rulesPath && record.selector === GLOBAL_RULES_SELECTOR),
    skills: skillsRoot !== null && antigravityPaths.some(([key]) => antigravityDirMatches(skillsRoot, dirname(key))),
  };
}

export function recordedAntigravityHooks(env: NodeJS.ProcessEnv, preview: boolean): boolean {
  return antigravityRecords(env, preview).hooks;
}

export function recordedAntigravityRules(env: NodeJS.ProcessEnv, preview: boolean): boolean {
  return antigravityRecords(env, preview).rules;
}

export function hasRecordedAntigravityState(env: NodeJS.ProcessEnv, preview: boolean): boolean {
  const { hooks, rules, skills } = antigravityRecords(env, preview);
  return hooks || rules || skills;
}

function readHooks(env: NodeJS.ProcessEnv) {
  const path = resolveUserConfigFile(env, antigravityHooksPath(env));
  const { observation, bytes } = observeFile(path);
  return { path, exists: observation.existed, content: decode(bytes, path) };
}

export function readAntigravityHooks(env: NodeJS.ProcessEnv): { path: string; exists: boolean; value: unknown } {
  const { path, exists, content } = readHooks(env);
  return { path, exists, value: jsonFragmentValue(content, ANTIGRAVITY_HOOK_SELECTOR) };
}

/** Antigravity uses flat lifecycle handlers and matcher groups for tool events. */
export function antigravityHookCommands(group: unknown): Array<{ event: string; command: string }> {
  const commands: Array<{ event: string; command: string }> = [];
  if (!isRecord(group)) return commands;
  for (const event of ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop']) {
    const entries = group[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const handlers = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const handler of handlers) {
        if (isRecord(handler) && typeof handler.command === 'string' && handler.command.trim()) {
          commands.push({ event, command: handler.command });
        }
      }
    }
  }
  return commands;
}

interface AntigravityCheck {
  readonly id: string;
  readonly describe: string;
  readonly status: 'ok' | 'warn' | 'fail' | 'na';
  readonly detail: string;
}

const POSIX_PROTECTED_PROBE_TARGETS = ['/etc/hosts', '/bin/sh'] as const;

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot || env.SYSTEMROOT || env.WINDIR || env.windir || 'C:\\Windows';
}

function windowsComspec(env: NodeJS.ProcessEnv): string {
  return env.COMSPEC || env.ComSpec || env.comspec || win32.join(windowsSystemRoot(env), 'System32', 'cmd.exe');
}

function protectedProbeCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly string[] {
  if (platform !== 'win32') return POSIX_PROTECTED_PROBE_TARGETS;
  const systemRoot = windowsSystemRoot(env);
  return [win32.join(systemRoot, 'System32', 'drivers', 'etc', 'hosts'), win32.join(systemRoot, 'System32', 'cmd.exe')];
}

function isUnderAnyRoot(resolved: string, roots: readonly string[], platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => platform === 'win32' ? value.toLowerCase() : value;
  const target = normalize(resolved);
  const separator = platform === 'win32' ? '\\' : '/';
  return roots.some((allowed) => {
    const root = normalize(allowed);
    const prefix = root.endsWith(separator) ? root : `${root}${separator}`;
    return target === root || target.startsWith(prefix);
  });
}

/**
 * Existing OS file outside `root` (repo, TMPDIR, HOME) and the platform worktree/temp root.
 * The hook only judges the target path and never executes `CommandLine`.
 */
function protectedProbeTarget(root: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const roots = [root];
  const extraRoot = platform === 'win32' ? tmpdir() : '/tmp';
  try { roots.push(realpathSync(extraRoot)); } catch { /* ignore if absent */ }
  for (const candidate of protectedProbeCandidates(platform, env)) {
    try {
      const resolved = realpathSync(candidate);
      if (!statSync(resolved).isFile()) continue;
      if (isUnderAnyRoot(resolved, roots, platform)) continue;
      return candidate;
    } catch { /* try next candidate */ }
  }
  return null;
}

export interface AntigravityGuardProbeInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
  readonly windowsHide?: boolean;
}

export function buildAntigravityGuardProbeInvocation(
  hookCommand: string,
  paths: { readonly home: string; readonly bin: string; readonly bun: string; readonly probeTmp: string },
  callerEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AntigravityGuardProbeInvocation {
  if (platform === 'win32') {
    const systemRoot = windowsSystemRoot(callerEnv);
    const comspec = windowsComspec(callerEnv);
    return {
      command: comspec,
      args: ['/d', '/c', hookCommand],
      env: {
        HOME: paths.home,
        USERPROFILE: paths.home,
        PATH: paths.bin,
        BUN_INSTALL: paths.bun,
        TMPDIR: paths.probeTmp,
        TEMP: paths.probeTmp,
        TMP: paths.probeTmp,
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        COMSPEC: comspec,
        PATHEXT: callerEnv.PATHEXT || callerEnv.PathExt || '.COM;.EXE;.BAT;.CMD',
        OS: callerEnv.OS || 'Windows_NT',
      },
      windowsVerbatimArguments: true,
      windowsHide: true,
    };
  }
  return {
    command: '/bin/sh',
    args: ['-c', hookCommand],
    env: { HOME: paths.home, PATH: paths.bin, BUN_INSTALL: paths.bun, TMPDIR: paths.probeTmp },
  };
}

/**
 * The run_command lines of the doctor probe, in the platform's native grammar: one credential read and one change of an existing
 * protected file. The hook only judges each line; no line runs.
 */
export function antigravityGuardProbeLines(platform: NodeJS.Platform, envFile: string, protectedTarget: string): readonly [string, string] {
  return platform === 'win32'
    ? [`type "${envFile}"`, `del "${protectedTarget}"`]
    : [`cat ${shellQuote(envFile)}`, `printf probe > ${shellQuote(protectedTarget)}`];
}

function probeAntigravityGuard(
  command: string,
  callerEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-antigravity-doctor-')));
  try {
    const home = join(root, 'home');
    const agentDir = join(home, '.repo-harness', 'seats', 'agy', 'probe');
    const bun = join(root, 'bun');
    const bin = join(root, 'bin');
    const probeTmp = join(root, 'tmp');
    const repo = join(root, 'repo');
    for (const dir of [home, agentDir, bun, bin, probeTmp, join(repo, '.git'), join(repo, '.ai', 'harness')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(repo, '.ai', 'harness', 'workflow-contract.json'), '{}\n');
    const fakeEnv = join(repo, '.env');
    writeFileSync(fakeEnv, 'FAKE=antigravity-doctor\n');
    const protectedTarget = protectedProbeTarget(root, platform, callerEnv);
    if (!protectedTarget) return false;
    const invocation = buildAntigravityGuardProbeInvocation(command, { home, bin, bun, probeTmp }, callerEnv, platform);
    const denies = (CommandLine: string): boolean => {
      const input = JSON.stringify({
        cwd: agentDir,
        workspacePaths: [agentDir, repo],
        toolCall: { name: 'run_command', args: { CommandLine } },
      });
      const probe = spawnSync(invocation.command, [...invocation.args], {
        cwd: home,
        env: invocation.env,
        input,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 64 * 1024,
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(invocation.windowsHide ? { windowsHide: true } : {}),
      });
      if (probe.status !== 0 || probe.stderr !== '') return false;
      const output = parseJsonText(probe.stdout, null);
      return isRecord(output) && output.decision === 'deny' && output.reason === ANTIGRAVITY_GUARD_DENIAL;
    };
    return antigravityGuardProbeLines(platform, fakeEnv, protectedTarget).every(denies);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface CheckAntigravityHooksOptions {
  readonly platform?: NodeJS.Platform;
  readonly probeGuard?: (command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => boolean;
}

export function checkAntigravityHooks(
  env: NodeJS.ProcessEnv = process.env,
  opts: CheckAntigravityHooksOptions = {},
): readonly [AntigravityCheck, AntigravityCheck] {
  const platform = opts.platform ?? process.platform;
  const probeGuard = opts.probeGuard ?? probeAntigravityGuard;
  const native = { id: 'antigravity-native-activation', describe: 'Antigravity on-disk hook activation' };
  const direct = { id: 'antigravity-direct-command', describe: 'Antigravity direct Bash guard' };
  const live = 'Live-session reload is unverified.';
  let member: unknown;
  try { member = readAntigravityHooks(env).value; }
  catch (error) {
    const detail = error instanceof AntigravityHooksPathError ? error.message : 'Cannot read the Antigravity hook file.';
    return [{ ...native, status: 'fail', detail: `${detail} ${live}` }, { ...direct, status: 'na', detail: 'Hook file unavailable.' }];
  }
  if (member === undefined) return [
    { ...native, status: 'na', detail: `repo-harness hook member is absent. ${live}` },
    { ...direct, status: 'na', detail: 'No configured repo-harness hook command.' },
  ];
  const active = isRecord(member) && member.enabled !== false;
  const activation: AntigravityCheck = { ...native, status: active ? 'ok' : 'warn', detail: `repo-harness hook member is ${active ? 'enabled on disk' : 'disabled or invalid'}. ${live}` };
  try {
    const expected = buildAntigravityHooks(env, platform);
    const routes = isRecord(member) ? member : {};
    const current = Object.entries(expected).every(([event, value]) => isDeepStrictEqual(value, routes[event]));
    const onDisk: AntigravityCheck = active && !current ? {
      ...native, status: 'fail', detail: `Enabled on disk with missing or stale hooks. Run rh update --target antigravity. ${live}`,
    } : activation;
    const matcher = antigravityHookMatcher('bash');
    const bash = expected.PreToolUse.find(entry => entry.matcher === matcher);
    const configured = Array.isArray(routes.PreToolUse) ? routes.PreToolUse.filter(entry => isRecord(entry) && entry.matcher === matcher) : [];
    const command = bash?.hooks[0]?.command;
    if (!command || configured.length !== 1 || !isDeepStrictEqual(bash, configured[0])) return [onDisk, {
      ...direct, status: 'fail', detail: 'The configured Bash hook differs from the current rendering. Run rh update --target antigravity.',
    }];
    const denied = probeGuard(command, env, platform);
    return [onDisk, {
      ...direct,
      status: denied ? 'ok' : 'fail',
      detail: denied
        ? 'The direct command denied a synthetic .env read and a protected-file overwrite.'
        : 'The direct command did not return the expected guard denial.',
    }];
  } catch {
    return [activation, { ...direct, status: 'fail', detail: 'Cannot render or run the Antigravity Bash hook. Check the Bun runtime and hook bundle.' }];
  }
}

function antigravityHooksPresent(env: NodeJS.ProcessEnv): boolean {
  try { return readAntigravityHooks(env).value !== undefined; }
  catch { return false; }
}

export function checkAntigravityGlobalRules(env: NodeJS.ProcessEnv = process.env): AntigravityCheck {
  const id = 'antigravity-global-rules';
  const describe = 'Antigravity global working rules (~/.gemini/config/AGENTS.md)';
  let rulesPath: string;
  try { rulesPath = resolveUserConfigFile(env, antigravityGlobalRulesPath(env)); }
  catch (error) {
    const detail = error instanceof AntigravityHooksPathError ? error.message : 'Cannot read the Antigravity global rules file.';
    return { id, describe, status: 'fail', detail };
  }
  const { observation, bytes } = observeFile(rulesPath);
  const hooksPresent = antigravityHooksPresent(env);
  let hasRecordedRules = false;
  let recordedText: string | null = null;
  try {
    const ledger = readProjectedLedger(hostConfigPaths(env));
    hasRecordedRules = Boolean(ledger.files[rulesPath]);
    recordedText = ledger.fragments.find((entry) => entry.file === rulesPath && entry.selector === GLOBAL_RULES_SELECTOR)?.inserted ?? null;
  } catch {
    // Keep read-only check resilient if the ledger is unreadable.
  }
  if (!observation.existed && !hooksPresent && !hasRecordedRules) {
    return { id, describe, status: 'na', detail: 'Antigravity hooks and global working rules are absent.' };
  }
  if (!observation.existed) {
    return { id, describe, status: 'warn', detail: `${rulesPath} is missing while Antigravity is installed. Run rh install --target antigravity.` };
  }
  let content: string;
  try { content = decode(bytes, rulesPath); }
  catch (error) { return { id, describe, status: 'fail', detail: String((error as Error).message) }; }
  try {
    const inspection = inspectGlobalContext(content, antigravitySourceRoot(env), recordedText);
    switch (inspection.state) {
      case 'managed-current':
        return { id, describe, status: 'ok', detail: `managed global working rules current (${inspection.language?.preset ?? 'recorded'}) at ${rulesPath}` };
      case 'managed-stale':
        return {
          id, describe, status: 'warn',
          detail: inspection.synced?.status === 'kept-edited'
            ? `managed rules block in ${rulesPath} was edited; sync keeps it`
            : `managed rules block in ${rulesPath} is stale. Run rh update --target antigravity.`,
        };
      case 'unbalanced':
        return { id, describe, status: 'fail', detail: `${rulesPath}: ${GLOBAL_RULES_UNBALANCED}` };
      case 'managed-unrecorded':
      case 'legacy-unmanaged':
        return { id, describe, status: 'warn', detail: `${rulesPath} has ${inspection.state} rules. Run rh update --target antigravity --report-language follow|zh-CN|en.` };
      case 'no-rules':
      case 'missing-file':
        if (!hooksPresent && !hasRecordedRules) {
          return { id, describe, status: 'na', detail: 'Antigravity hooks and managed rules are absent.' };
        }
        return { id, describe, status: 'warn', detail: `${rulesPath} has no managed repo-harness block. Run rh install --target antigravity.` };
    }
  } catch (error) {
    return { id, describe, status: 'fail', detail: String((error as Error).message) };
  }
}

export function checkAntigravitySkills(env: NodeJS.ProcessEnv = process.env): AntigravityCheck {
  const id = 'antigravity-skills';
  const describe = 'Antigravity projected skills (~/.gemini/config/skills)';
  let skillsDir: string;
  try {
    skillsDir = antigravitySkillsDirHostPath(env);
    checkAntigravityPath(skillsDir, 'directory');
  } catch (error) {
    const detail = error instanceof AntigravityHooksPathError ? error.message : 'Cannot read the Antigravity skills directory.';
    return { id, describe, status: 'fail', detail };
  }
  const hooksPresent = antigravityHooksPresent(env);
  let ledgerPaths: ReturnType<typeof readProjectedLedger>['paths'] = {};
  let ledgerError: string | null = null;
  try { ledgerPaths = readProjectedLedger(hostConfigPaths(env)).paths; }
  catch (error) {
    ledgerError = error instanceof Error ? error.message : String(error);
  }
  const hasRecordedSkills = Object.entries(ledgerPaths).some(([key, record]) => record.host === 'antigravity' && antigravityDirMatches(skillsDir, dirname(key)));
  if (!hooksPresent && !hasRecordedSkills && ledgerError === null) {
    return { id, describe, status: 'na', detail: 'Antigravity hooks and skill projections are absent.' };
  }
  if (ledgerError !== null) {
    return { id, describe, status: 'fail', detail: `Cannot read the host-config ledger: ${ledgerError}` };
  }
  try {
    const projections = expectedAntigravitySkillProjections(antigravitySourceRoot(env), requireHome(env), antigravityPlugins(env));
    const failures: string[] = [];
    const unmanaged: string[] = [];
    for (const projection of projections) {
      const stat = lstatSync(projection.destination, { throwIfNoEntry: false });
      if (!stat) {
        failures.push(`${projection.name}: missing`);
        continue;
      }
      if (!skillLinkMatches(projection.destination, projection.source)) {
        failures.push(`${projection.name}: stale or wrong target`);
        continue;
      }
      const key = pathRecordKey(env, projection.destination);
      const record = ledgerPaths[key];
      if (!ownsPathEntry(record, projection.owner, key)) {
        if (!record || record.owner !== projection.owner || record.kind === 'user_managed') {
          unmanaged.push(`${projection.name}: matching-but-unmanaged`);
        } else {
          failures.push(`${projection.name}: ledger drift`);
        }
      }
    }
    if (failures.length > 0) {
      const issues = [...failures, ...unmanaged];
      const sample = issues.slice(0, 5).join(', ');
      const extra = issues.length > 5 ? ` (+${issues.length - 5} more)` : '';
      const remediation = unmanaged.length > 0
        ? 'Move unmanaged entries aside and run rh update --target antigravity.'
        : 'Run rh update --target antigravity.';
      return { id, describe, status: 'fail', detail: `${issues.length} skill projection issue(s): ${sample}${extra}. ${remediation}` };
    }
    if (unmanaged.length > 0) {
      const sample = unmanaged.slice(0, 5).join(', ');
      const extra = unmanaged.length > 5 ? ` (+${unmanaged.length - 5} more)` : '';
      return {
        id, describe, status: 'warn',
        detail: `${unmanaged.length} skill symlink(s) matching-but-unmanaged (not recorded in ledger): ${sample}${extra}. Move them aside and run rh install --target antigravity to let rh manage them.`,
      };
    }
    return { id, describe, status: 'ok', detail: `${projections.length} skill symlink(s) current in ${skillsDir}` };
  } catch (error) {
    return { id, describe, status: 'fail', detail: String((error as Error).message) };
  }
}

function hookChange(
  path: string,
  content: string,
  env: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): HostConfigFileChange {
  return {
    path,
    backup: 'overrides-only',
    fragments: [{
      owner: 'core', selector: ANTIGRAVITY_HOOK_SELECTOR,
      kind: jsonFragment.locate(content, ANTIGRAVITY_HOOK_SELECTOR) ? 'refresh' : 'add',
      strategy: jsonFragment, value: buildAntigravityHooks(env, platform),
    }],
  };
}

function planAntigravityRules(env: NodeJS.ProcessEnv, opts: InstallOptions, preview: boolean) {
  const updateMode = opts.updateMode === true;
  const shouldSyncRules = !updateMode
    || recordedAntigravityRules(env, preview)
    || (recordedAntigravityHooks(env, preview) && opts.reportLanguage !== undefined);
  if (!shouldSyncRules) return null;
  const flag = updateMode ? opts.reportLanguage : (opts.reportLanguage ?? 'follow');
  return preflightGlobalContextRefresh(antigravitySourceRoot(env), requireHome(env), ['antigravity'], flag);
}

export interface AntigravitySkillAction {
  readonly name: string;
  readonly path: string;
  readonly key: string;
  readonly owner: SurfaceOwner;
  readonly source?: string;
  readonly action: 'create' | 'update' | 'unchanged' | 'remove';
}

export interface AntigravitySkillsPlan {
  readonly projections: readonly AntigravitySkillProjection[];
  readonly writes: readonly HostConfigPathWrite[];
  readonly retiredKeys: readonly string[];
  readonly actions: readonly AntigravitySkillAction[];
  readonly refusals: readonly Error[];
}

/**
 * Shared read-only planner for Antigravity projected skill symlinks and
 * retirements, used by both dry-run preview and apply.
 */
export function planAntigravitySkills(
  env: NodeJS.ProcessEnv,
  opts: InstallOptions,
  preview: boolean,
): AntigravitySkillsPlan {
  if (opts.syncSkill === false || (opts.updateMode && !hasRecordedAntigravityState(env, preview))) {
    return { projections: [], writes: [], retiredKeys: [], actions: [], refusals: [] };
  }
  const paths = hostConfigPaths(env);
  const skillsRoot = antigravitySkillsDirHostPath(env, paths);
  try {
    checkAntigravityPath(skillsRoot, 'directory');
  } catch (error) {
    return {
      projections: [],
      writes: [],
      retiredKeys: [],
      actions: [],
      refusals: [error instanceof Error ? error : new Error(String(error))],
    };
  }
  const home = requireHome(env);
  const sourceRoot = antigravitySourceRoot(env);
  const catalog = readAntigravityCatalog(sourceRoot);
  const projections = expectedAntigravitySkillProjections(sourceRoot, home, antigravityPlugins(env, preview), catalog);
  const writes: HostConfigPathWrite[] = projections.map((projection) => ({
    path: projection.destination,
    owner: projection.owner,
    entry: { type: 'symlink', target: projection.source },
  }));
  const gate = openHostConfigGate({ env, preview });
  const plannedWrites = gate.planPaths(writes);
  const byPath = new Map(projections.map((projection) => [projection.destination, projection]));
  const actions: AntigravitySkillAction[] = plannedWrites.entries.map((entry) => {
    const projection = byPath.get(entry.path)!;
    return {
      name: projection.name,
      path: entry.key,
      key: entry.key,
      owner: projection.owner,
      source: projection.source,
      action: entry.action,
    };
  });

  const ledger = (preview ? readProjectedLedger : readLedger)(paths);
  const recorded = partitionPathRecords(env, ledger.paths).records;
  const expectedKeys = new Set(projections.map((projection) => pathRecordKey(env, projection.destination)));
  const independentSkills = new Set(catalog.packages
    .filter((pkg) => pkg.kind === 'external' || pkg.kind === 'integration')
    .map((pkg) => pkg.name));
  const retiredEntries = Object.entries(recorded)
    .filter(([key, record]) => record.host === 'antigravity' && antigravityDirMatches(skillsRoot, dirname(key)) && !expectedKeys.has(key) && !independentSkills.has(basename(key)));
  const retiredKeys = retiredEntries.map(([key]) => key);
  for (const [key, record] of retiredEntries) {
    const revertPlan = planPathRevertEntry(paths, key, record);
    if (revertPlan.action === 'removed') {
      actions.push({
        name: basename(key),
        path: key,
        key,
        owner: record.owner as SurfaceOwner,
        action: 'remove',
      });
    }
  }

  return { projections, writes, retiredKeys, actions, refusals: plannedWrites.refusals };
}

interface SeatAgentRetirementPlan {
  readonly records: PathRecords;
  readonly files: readonly HostConfigRevertEntry[];
  readonly directories: readonly { path: string; action: 'prune' | 'release_absent' | 'release_changed' | 'kept'; reason: string }[];
  readonly preserved: readonly { path: string; reason: string; blocked: boolean }[];
  readonly rootBlocked: boolean;
}

export function planAntigravitySeatAgentRetirement(
  env: NodeJS.ProcessEnv,
  ledger: HostConfigLedger,
  pathRecords: PathRecords = ledger.paths,
): SeatAgentRetirementPlan {
  const paths = hostConfigPaths(env);
  const agentsDir = antigravityAgentsDirHostPath(env, paths);
  const records = antigravitySeatAgentRecords(agentsDir, pathRecords);
  const files: HostConfigRevertEntry[] = [];
  const directories: SeatAgentRetirementPlan['directories'][number][] = [];
  const preserved: SeatAgentRetirementPlan['preserved'][number][] = [];
  try { checkAntigravityPath(agentsDir, 'directory'); }
  catch (error) {
    if (!(error instanceof AntigravityHooksPathError)) throw error;
    const rootBlocked = Object.keys(records).length > 0;
    preserved.push({ path: agentsDir, reason: error.message, blocked: rootBlocked });
    return { records, files, directories, preserved, rootBlocked };
  }
  for (const path of unrecordedAntigravitySeatAgents(agentsDir, records)) {
    preserved.push({ path, reason: 'no removable core ownership record for this seat agent', blocked: false });
  }

  const gone = new Set<string>();
  const parents = new Set<string>();
  for (const [path, record] of Object.entries(records)) {
    try { checkAntigravityRecordPath(path, env, paths); }
    catch (error) {
      if (!(error instanceof AntigravityHooksPathError)) throw error;
      preserved.push({ path, reason: error.message, blocked: true });
      continue;
    }
    const entry = planPathRevertEntry(paths, path, record);
    files.push(entry);
    if (entry.action === 'kept_edited') continue;
    gone.add(path);
    parents.add(dirname(path));
    parents.add(agentsDir);
  }

  // A parent is empty after retirement only if every entry is already absent or goes in this plan.
  for (const path of [...ledger.directories].sort((a, b) => b.length - a.length)) {
    if (![...parents].some(parent => antigravityDirMatches(parent, path))) continue;
    const current = observeEntryIdentity(path);
    const expected = ledger.directory_identities?.[path];
    if (current === null) {
      directories.push({ path, action: 'release_absent', reason: 'directory already absent; its ownership record goes' });
    } else if (expected === undefined || current !== expected) {
      directories.push({ path, action: 'release_changed', reason: 'directory identity changed or is unproved; directory kept and its ownership record goes' });
    } else if (readdirSync(path).some(name => !gone.has(join(path, name)))) {
      directories.push({ path, action: 'kept', reason: 'directory holds other entries; kept' });
    } else {
      directories.push({ path, action: 'prune', reason: 'empty owned directory; removed after commit' });
      gone.add(path);
    }
  }
  return { records, files, directories, preserved, rootBlocked: false };
}

/** Agent retirement has its own selection. Agent records confer no adapter opt-in. */
export function planAntigravitySeatAgentUpdate(target: TargetId | 'both', env: NodeJS.ProcessEnv, preview: boolean): SeatAgentRetirementPlan | undefined {
  if (target !== 'both' && target !== 'antigravity') return undefined;
  const paths = hostConfigPaths(env);
  const ledger = (preview ? readProjectedLedger : readLedger)(paths);
  const migration = preview ? planInstallStateMigration(env) : null;
  return planAntigravitySeatAgentRetirement(env, ledger, migration?.records);
}

export function antigravitySeatAgentUpdateItems(plan: SeatAgentRetirementPlan | undefined) {
  if (!plan) return [];
  const fileAction = (action: HostConfigRevertEntry['action']): 'remove' | 'record' | 'host_config_user_value_kept' => {
    if (action === 'removed') return 'remove';
    if (action === 'released') return 'record';
    return 'host_config_user_value_kept';
  };
  const directoryActions = { prune: 'remove', release_absent: 'record', release_changed: 'record', kept: 'host_config_user_value_kept' } as const;
  return [
    ...plan.files.map(({ path, action }) => ({ path, action: fileAction(action), selector: 'seat-agent' })),
    ...plan.directories.map(({ path, action }) => ({ path, action: directoryActions[action], selector: 'seat-agent-directory' })),
    ...plan.preserved.map(({ path }) => ({ path, action: 'host_config_user_value_kept' as const, selector: 'seat-agent' })),
  ];
}

/** Apply the file operations inside the transaction. Run the returned cleanup after commit. */
export function applyAntigravitySeatAgentRetirement(plan: SeatAgentRetirementPlan, env: NodeJS.ProcessEnv, transaction: string): () => void {
  const reverts = plan.files.filter(entry => entry.action !== 'kept_edited');
  const directories = plan.directories.filter(entry => entry.action !== 'kept').map(entry => entry.path);
  if (reverts.length === 0 && directories.length === 0) return () => {};
  const gate = openHostConfigGate({ env });
  if (reverts.length) gate.revertPaths(reverts.map(entry => entry.path), { transaction, expected: reverts });
  return () => gate.cleanupAntigravityAgentDirectories(directories);
}

export const antigravityTarget: AgentTarget<'antigravity'> = {
  id: 'antigravity',
  displayName: 'Antigravity',
  supportsLocation: (location) => location === 'global',
  detect(location) {
    if (location !== 'global') return { installed: false, alreadyConfigured: false };
    const { path, value } = readAntigravityHooks(process.env);
    return { installed: value !== undefined, alreadyConfigured: isRecord(value) && value.enabled !== false, configPath: path };
  },
  hostConfigChanges(_location, opts, env = process.env) {
    checkAntigravityAllPaths(env);
    const changes: HostConfigFileChange[] = [];
    const includeHooks = opts.hooks !== false && (!opts.updateMode || recordedAntigravityHooks(env, true));
    if (includeHooks) {
      const { path, content } = readHooks(env);
      changes.push(hookChange(path, content, env, opts.platform));
    }
    const rulesPlan = planAntigravityRules(env, opts, true);
    if (rulesPlan) {
      const rulesChange = globalContextFileChange(rulesPlan.files[0]!, rulesPlan.sourceRoot, rulesPlan.files[0]!.recorded, { includeEditedSkip: true });
      if (rulesChange) changes.push(rulesChange);
    }
    return changes;
  },
  hostConfigPathPreview(_location, opts, env = process.env) {
    const plan = planAntigravitySkills(env, opts, true);
    return {
      items: plan.actions
        .filter((item): item is AntigravitySkillAction & { action: 'create' | 'update' | 'remove' } => item.action !== 'unchanged')
        .map((item) => ({ path: item.path, selector: 'symlink', action: item.action })),
      refusals: plan.refusals.map((error) => error.message),
    };
  },
  install(_location, opts = {}): WriteResult {
    const env = process.env;
    checkAntigravityAllPaths(env);

    const home = requireHome(env);
    const updateMode = opts.updateMode === true;
    const hasHooks = updateMode ? recordedAntigravityHooks(env, false) : true;
    const runHooks = opts.hooks !== false && hasHooks;

    // Preflight all three surfaces (hooks, global rules, skills) before writing any of them.
    const hooksInfo = runHooks ? readHooks(env) : null;
    const builtHookChange = hooksInfo ? hookChange(hooksInfo.path, hooksInfo.content, env, opts.platform) : null;
    const rulesPlan = planAntigravityRules(env, opts, false);
    const skillPlan = planAntigravitySkills(env, opts, false);
    if (skillPlan.refusals.length > 0) throw skillPlan.refusals[0]!;

    const gate = openHostConfigGate({ env });
    const files: WriteResult['files'] = [];

    if (hooksInfo && builtHookChange) {
      const hookResult = gate.apply([builtHookChange]);
      const skipped = hookResult.skipped[0];
      if (skipped) files.push({ path: hooksInfo.path, action: 'kept', detail: `${skipped.code}: ${hooksInfo.path}#${skipped.selector}` });
      else {
        const writtenAction = hooksInfo.exists ? 'updated' : 'created';
        files.push({ path: hooksInfo.path, action: hookResult.written.length ? writtenAction : 'unchanged' });
      }
    }

    if (rulesPlan) {
      const filePlan = rulesPlan.files[0]!;
      const rulesResult = applyGlobalContextRefresh(rulesPlan, home);
      if (rulesResult.status === 'failed') throw new Error(rulesResult.detail);
      if (filePlan.outcome === 'write' && rulesResult.status === 'ok') {
        files.push({ path: filePlan.path, action: filePlan.current === null ? 'created' : 'updated', detail: rulesResult.detail });
      } else if (filePlan.outcome === 'unchanged') {
        files.push({ path: filePlan.path, action: 'unchanged' });
      } else {
        files.push({ path: filePlan.path, action: 'kept', detail: rulesResult.detail });
      }
    }

    if (skillPlan.writes.length > 0) {
      const writtenKeys = new Set(gate.writePaths(skillPlan.writes, { transaction: opts.transaction }));
      for (const item of skillPlan.actions) {
        if (item.action === 'remove') continue;
        const writtenAction = item.action === 'update' ? 'updated' : 'created';
        const action = writtenKeys.has(item.key) ? writtenAction : 'unchanged';
        files.push({ path: item.path, action });
      }
    }
    if (skillPlan.retiredKeys.length > 0) {
      const retired = gate.revertPaths(skillPlan.retiredKeys, { transaction: opts.transaction });
      for (const entry of retired) {
        if (entry.action === 'removed') files.push({ path: entry.path, action: 'removed' });
      }
    }

    return { files };
  },
};
