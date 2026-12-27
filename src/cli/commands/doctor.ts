/**
 * `rh doctor` — read-only readiness diagnostics.
 *
 * Built-in checks: PATH resolution, CLI version, per-host install detection,
 * and the Codex trust status of the managed hooks.
 * Never mutates.
 */

import { bunGlobalPackageRoot, expectedSkillProjections, skillLinkMatches, type SkillProjection } from '../installer/skill-projection';
import { defaultPluginSelection, installStateStatus, readInstallState, type InstallState } from '../installer/install-profile';
import {
  openHostConfigGate,
} from '../../effects/host-config/gate';
import { ownedPath, pathRecordIsCurrent, pathRecordKey, readPathRecords } from '../../effects/host-config/path-records';
import { hostConfigPaths, readLedger } from '../../effects/host-config/store';
import { formatCodegraphRecoveryAction } from '../installer/configuration-ownership';
import { inspectHostCodegraphRetirement } from '../installer/codegraph-retirement';
import { requireHome } from '../../effects/repo-harness-home';
import { enabledPlugins, readRecordedInstallState, type InstallProfile } from '../../effects/host-config/install-state';
import { REMOTE_ONLY_GUIDANCE } from '../installer/command-environment';
import { installSelectionCommand, type PluginId, type PluginSelection } from '../../core/skill-surface/plugin-manifest';
import { hashManagedTree, installedCopyTreeOptions } from '../../effects/managed-tree';
import { parseSkillSurfaceCatalog } from '../../core/skill-surface/catalog';
import type { SkillProjectionRow, SkillProjectionState } from '../../core/skill-surface/projection-state';
import { MIN_PI_VERSION, PI_UPGRADE_HINT, piVersionSupported, type PiCapability, type PiHostUnavailableCode } from '../../pi/compat';
import { piPackagePresent } from '../installer/pi-package';
import { piExecutable, piExecutableIssue, type PiResolutionOptions } from '../../effects/pi-executable';
import { PiProbeTimeoutError, piProviderAuthStatus, probeInstalledPi } from '../../effects/pi-host-probe';
import { PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../core/board/google-ai-ultra-models';
import { piAgentDir } from '../../effects/pi-agent-dir';
import { readCodexUserHooks } from '../../effects/board/codex-hook-trust';
import { probeAgyVersion, probeCodexVersion } from '../../effects/board/seats-catalog';

import * as fs from 'fs';
import { isRepoHarnessManagedHookCommand } from '../../core/adoption/managed-hook-config';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { CODEX_HOOK_TRUST_STEP } from '../installer/targets/codex';
import { ALL_TARGETS } from '../installer/targets/registry';
import { CLI_VERSION, formatManagedHookProjectionMismatch, inspectManagedProjection, readRepoStatus, type StatusReport } from './status';
import { compareVersions, readLatestPackageVersion } from './package-version';
import { runSecurityScan } from './security';
import type { SecurityScanReport } from '../../core/security/scan-report';
import { ROUTES } from '../hook/route-registry';
import { inspectWorkflowMarker } from '../../effects/adoption/workflow-marker';
import { architecturePort, isArchitectureUnavailable } from '../../core/architecture/contracts';
import { globalArchitectureSectionPresent, readGlobalConfiguration } from '../../effects/configuration/global-configuration';
import { capabilitySourceMode, loadRegistryAuthority, readWorkflowPolicy } from '../../effects/state/resolve-effective-state';
import { readText } from '../../effects/state/collect-state-inputs';
import { hcList } from '../../effects/terminal/herdr-core';
import { readNotifyInstallRecord, relayIsLive } from '../../effects/terminal/notify-read';
import { NOTIFY_INSTALL_COMMAND, NOTIFY_START_COMMAND } from '../../core/decision/notify-relay-record';
import { CLI_NAME, RETIRED_CLI_NAME } from '../../core/skill-surface/cli-name';
import { decodeEffectiveSeats, describeEffectiveSeatsFailure } from '../../core/board/seats-dispatch/seat-overrides';
import { usableWorkerModels } from '../../core/board/seats-dispatch/seat-pool';
import { ROUTING_CLASSES, workerSeatIds, type SeatsConfigV1 } from '../../core/board/seats-settings';
import { configuredSeatsUseMagpie, readSeatPoolCache, readSeatsConfigurationForEditing, refreshSeatPool, SeatsConfigurationError } from '../../effects/board/seats-dispatch/seats-configuration';
import { readTierModels } from '../../effects/board/seats-dispatch/seats-pool-store';
import { MAGPIE_BASE_URL, MAGPIE_PORT, MAGPIE_PROVIDER } from '../../effects/review/magpie-endpoint';
import { checkAntigravityGlobalRules, checkAntigravityHooks, checkAntigravitySkills } from '../installer/targets/antigravity';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIN_CODEX_CLI_VERSION = '0.144.0';
const UPDATE_CHECK_ENV = 'REPO_HARNESS_CHECK_UPDATES';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'na';
export type DoctorTarget = 'codex' | 'claude' | 'both';

export interface DoctorCheckResult {
  id: string;
  describe: string;
  status: CheckStatus;
  detail: string;
  /** `skill-projection` and `antigravity-skills` only: the typed per-skill judgments that `detail` is generated from. */
  skills?: readonly SkillProjectionRow[];
  /** Parsed host CLI version when measured. */
  version?: string;
  /** `install-profile` only: the commands that fail closed on this host's profile. */
  remote_only?: readonly string[];
  capability?: { state: PiCapability['state']; code?: PiHostUnavailableCode };
}

export interface DoctorCheck {
  id: string;
  describe: string;
  run(): Omit<DoctorCheckResult, 'id' | 'describe'>;
}

/** Plugin checks that the composition root (src/cli/index.ts) passes in. */
export interface DoctorPorts {
  /** The board attention watcher check of the repository at `cwd` (read-only: `hc ls` and `hc get` of the watcher terminals, then `gh api` for the repository id only when a watcher terminal exists). */
  readonly attentionWatchCheck: (cwd: string) => DoctorCheckResult;
  /** The collapsed local-only command list derived from the registered CLI tree. */
  readonly localOnlyCommands: () => readonly string[];
}

export interface DoctorReport {
  checks: DoctorCheckResult[];
  summary: { ok: number; warn: number; fail: number; na: number };
}

const REGISTERED_CHECKS: DoctorCheck[] = [];

export function registerCheck(check: DoctorCheck): void {
  REGISTERED_CHECKS.push(check);
}

/** Test seam — Phase 1C tests reset after each. */
export function clearRegisteredChecks(): void {
  REGISTERED_CHECKS.length = 0;
}

function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
}

function findCommandOnPath(command: string, env = process.env): string | null {
  const pathValue = env.PATH ?? '';
  const pathExt = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of pathExt) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Keep scanning PATH.
      }
    }
  }
  return null;
}

function checkPath(): DoctorCheckResult {
  const id = 'cli-on-path';
  const describe = `${CLI_NAME} and repo-harness-hook resolvable via PATH`;
  const resolved = findCommandOnPath(CLI_NAME);
  const hook = findCommandOnPath('repo-harness-hook');
  const retired = findCommandOnPath(RETIRED_CLI_NAME);
  if (resolved && hook && !retired) {
    return { id, describe, status: 'ok', detail: `${resolved}; repo-harness-hook: ${hook}` };
  }
  const missing = [!resolved && CLI_NAME, !hook && 'repo-harness-hook'].filter(Boolean).join(' and ');
  return {
    id,
    describe,
    status: 'warn',
    detail: [
      missing && `${missing} not on PATH; reinstall the repo-harness package.`,
      retired && `The retired command ${RETIRED_CLI_NAME} is still on PATH at ${retired}; run ${CLI_NAME} update, or remove it if update reports it as not managed.`,
    ].filter(Boolean).join(' '),
  };
}

const PI_GOOGLE_AI_ULTRA_CHECK = { id: 'pi-google-ai-ultra', describe: 'Pi google-ai-ultra provider sign-in' };

/** Readiness comes only from Pi's own offline auth check; doctor reads no credential file. */
function checkPiGoogleAiUltra(env: NodeJS.ProcessEnv, options: PiResolutionOptions): DoctorCheckResult {
  switch (piProviderAuthStatus(PI_GOOGLE_AI_ULTRA_PROVIDER, env, options)) {
    case 'available': return { ...PI_GOOGLE_AI_ULTRA_CHECK, status: 'ok', detail: 'ready' };
    case 'signed_out': return { ...PI_GOOGLE_AI_ULTRA_CHECK, status: 'warn', detail: `not signed in; run: ${PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND}` };
    default: return { ...PI_GOOGLE_AI_ULTRA_CHECK, status: 'warn',
      detail: `pi auth check gave no readiness answer; run: ${PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND}` };
  }
}

export function checkPiHost(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): DoctorCheckResult[] {
  const piOptions = { repoRoot: cwd };
  const executable = piExecutable(env, piOptions);
  const resolutionError = executable ? null : piExecutableIssue(env, piOptions);
  const checks: DoctorCheckResult[] = [{ id: 'pi-path', describe: 'Pi on PATH', status: resolutionError ? 'fail' : executable ? 'ok' : 'na', detail: resolutionError ?? executable ?? 'pi not found on PATH' }];
  if (!executable) {
    const detail = resolutionError ?? 'pi not found on PATH';
    for (const id of ['pi-cli-version', 'pi-capability', 'pi-package']) checks.push({ id, describe: id, status: 'na', detail });
    checks.push({ ...PI_GOOGLE_AI_ULTRA_CHECK, status: 'na', detail });
    return checks;
  }
  try {
    const { version, ...capability } = probeInstalledPi(executable, env, piOptions);
    checks.push({ id: 'pi-cli-version', describe: 'Pi CLI version', status: piVersionSupported(version) ? 'ok' : 'fail',
      detail: piVersionSupported(version) ? `${version} >= ${MIN_PI_VERSION}` : `PI_HOST_UNSUPPORTED_VERSION: ${version}; minimum ${MIN_PI_VERSION}; ${PI_UPGRADE_HINT}`,
      ...(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? { version } : {}) });
    checks.push({ id: 'pi-capability', describe: 'Pi path resolver capability', status: capability.state === 'ready' ? 'ok' : 'fail',
      detail: capability.state === 'ready' ? capability.state : `${capability.state}: ${capability.code}`, capability });
  } catch (error) {
    const timedOut = error instanceof PiProbeTimeoutError;
    if (timedOut) checks.push({ id: 'pi-sdk-probe', describe: 'Pi SDK probe', status: 'fail', detail: error.message });
    const detail = timedOut ? 'Pi SDK probe timed out' : (error as Error).message;
    for (const id of ['pi-cli-version', 'pi-capability']) checks.push({ id, describe: id, status: timedOut ? 'na' : 'fail', detail });
  }
  try {
    const source = bunGlobalPackageRoot(env);
    const present = source !== null && piPackagePresent(source, env, piOptions);
    const directoryMissing = source !== null && !fs.existsSync(source);
    checks.push({ id: 'pi-package', describe: 'Pi repo-harness package entry', status: present && !directoryMissing ? 'ok' : 'warn',
      detail: directoryMissing ? `package directory missing: ${source}; run: rh install`
        : present ? `present: ${source}` : 'missing; run: rh install' });
  } catch (error) {
    checks.push({ id: 'pi-package', describe: 'Pi repo-harness package entry', status: 'fail', detail: String((error as Error).message) });
  }
  checks.push(checkPiGoogleAiUltra(env, piOptions));
  return checks;
}

/** The retired pi extension ran `repo-harness-hook <event> --route <route>` with stdin open, so each call waits for its timeout and fails open. */
const RETIRED_PI_INVOCATION = [
  'const HOOK_BIN = process.env.REPO_HARNESS_PI_BIN ?? "repo-harness-hook"',
  'const { stdout, stderr } = await execFileAsync(HOOK_BIN, [event, "--route", route]',
];

export function checkRetiredPiExtension(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): DoctorCheckResult {
  const id = 'pi-retired-extension';
  const describe = 'Pi extensions keep no retired repo-harness argv extension';
  let agentDir: string;
  try { agentDir = piAgentDir(env.HOME ?? env.USERPROFILE ?? os.homedir(), env); }
  catch (error) { return { id, describe, status: 'warn', detail: (error as Error).message }; }
  const extensions = path.join(agentDir, 'extensions');
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(extensions, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { id, describe, status: 'ok', detail: `no extensions directory: ${extensions}` };
    return { id, describe, status: 'warn', detail: `cannot inspect ${extensions}: ${String(error)}` };
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const stamp = now.toISOString().slice(0, 10).replaceAll('-', '');
  // pi loads a direct `*.ts` or `*.js` entry that is a file or a symlink (discoverExtensionsInDir in pi's core/extensions/loader.js).
  const retired = entries
    .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && /\.(ts|js)$/.test(entry.name))
    .map(entry => path.join(extensions, entry.name))
    .filter((file) => {
      // Line-anchored: a commented copy of either code line starts with `//` or `*`, so it does not match.
      const lines = fs.readFileSync(file, 'utf8').split('\n').map(line => line.trim());
      return RETIRED_PI_INVOCATION.every(code => lines.some(line => line.startsWith(code)));
    });
  if (retired.length === 0) return { id, describe, status: 'ok', detail: `no retired extension in ${extensions}` };
  return { id, describe, status: 'warn', detail: retired.map(file =>
    `Retired extension: ${file}. It calls repo-harness-hook with the old --route argv protocol; each call waits for its timeout and fails open. The repo-harness pi package replaces it. Run: mv -n ${quote(file)} ${quote(path.join(agentDir, `${path.basename(file)}.legacy-${stamp}`))}`).join('\n') };
}

export function checkAgyHost(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): DoctorCheckResult[] {
  const pathCheck = { id: 'agy-path', describe: 'Antigravity CLI on PATH' };
  const versionCheck = { id: 'agy-cli-version', describe: 'Antigravity CLI version' };
  const probe = probeAgyVersion(env, platform);
  if (probe.status === 'missing') {
    return [pathCheck, versionCheck].map(check => ({ ...check, status: 'na', detail: 'agy not found on PATH' }));
  }

  const found: DoctorCheckResult = { ...pathCheck, status: 'ok', detail: probe.path };
  if (probe.status === 'launch_error') {
    return [found, { ...versionCheck, status: 'warn', detail: probe.error }];
  }
  if (probe.status === 'failed') {
    return [found, { ...versionCheck, status: 'warn', detail: 'agy --version failed.' }];
  }
  const version = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(probe.stdout)?.[1];
  if (version === undefined) {
    return [found, { ...versionCheck, status: 'warn', detail: 'agy --version did not return a release version.' }];
  }
  return [found, { ...versionCheck, status: 'ok', version, detail: version }];
}

function checkVersion(): DoctorCheckResult {
  return { id: 'cli-version', describe: 'repo-harness CLI version', status: 'ok', detail: CLI_VERSION };
}

export function checkCodexCliVersion(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): DoctorCheckResult {
  const id = 'codex-cli-version';
  const describe = `Codex CLI supports generated GPT-5.6 agent profiles (>= ${MIN_CODEX_CLI_VERSION})`;
  const probe = probeCodexVersion(env, platform);
  if (probe.status === 'missing') {
    return { id, describe, status: 'na', detail: 'codex not found on PATH' };
  }
  if (probe.status === 'launch_error') return { id, describe, status: 'warn', detail: probe.error };
  if (probe.status === 'failed') {
    return { id, describe, status: 'warn', detail: `path=${probe.path}; ${probe.error}` };
  }

  const output = probe.stdout;
  const match = output.match(/^codex-cli (\d+\.\d+\.\d+)$/);
  const version = match?.[1] ?? '';
  const comparison = compareVersions(version, MIN_CODEX_CLI_VERSION);
  if (comparison === null) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `path=${probe.path}; unable to parse version from ${JSON.stringify(output)}`,
    };
  }
  if (comparison < 0) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `path=${probe.path}; current=${version}; minimum=${MIN_CODEX_CLI_VERSION}`,
      version,
    };
  }
  return {
    id,
    describe,
    status: 'ok',
    detail: `path=${probe.path}; current=${version}; minimum=${MIN_CODEX_CLI_VERSION}`,
    version,
  };
}

function checkCliUpdate(target: DoctorTarget): DoctorCheckResult {
  const id = 'cli-update';
  const describe = 'repo-harness latest version advisory';
  if (process.env[UPDATE_CHECK_ENV] !== '1') {
    return {
      id,
      describe,
      status: 'na',
      detail: `disabled; Agent can run ${UPDATE_CHECK_ENV}=1 rh doctor --json before updating`,
    };
  }

  const latest = readLatestPackageVersion();
  if (!latest.version) {
    return { id, describe, status: 'na', detail: `latest unavailable; ${latest.error ?? 'unknown error'}` };
  }

  const comparison = compareVersions(CLI_VERSION, latest.version);
  if (comparison === null) {
    return { id, describe, status: 'warn', detail: `current=${CLI_VERSION}; latest=${latest.version}; unable to compare versions` };
  }
  if (comparison < 0) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `current=${CLI_VERSION}; latest=${latest.version}; agent_action=rh update --target ${target}`,
    };
  }
  return { id, describe, status: 'ok', detail: `current=${CLI_VERSION}; latest=${latest.version}` };
}

/** The JSON path of each managed hook in a host settings object. */
function managedHookPaths(settings: Record<string, unknown>): string[] {
  const entries: string[] = [];
  for (const [event, blocks] of Object.entries(isRecord(settings.hooks) ? settings.hooks : {})) {
    if (!Array.isArray(blocks)) continue;
    for (const [blockIndex, block] of blocks.entries()) {
      if (!isRecord(block) || !Array.isArray(block.hooks)) continue;
      for (const [index, hook] of block.hooks.entries()) {
        if (isRecord(hook) && isRepoHarnessManagedHookCommand(hook.command)) {
          entries.push(`hooks[${JSON.stringify(event)}][${blockIndex}].hooks[${index}]`);
        }
      }
    }
  }
  return entries;
}

function readHostSettings(file: string): Record<string, unknown> {
  const settings = parseJsonText(fs.readFileSync(file, 'utf8'), file);
  if (!isRecord(settings)) throw new Error(`${file}: the file is not a JSON object`);
  return settings;
}

function checkCloudClaudeHooks(file: string | undefined, inactive: DoctorCheckResult): DoctorCheckResult {
  if (!file || !fs.existsSync(file)) return inactive;
  try {
    const settings = readHostSettings(file);
    const entries = managedHookPaths(settings);
    if (isRecord(settings.statusLine) && isRepoHarnessManagedHookCommand(settings.statusLine.command)) entries.push('statusLine');
    if (!entries.length) return inactive;
    return {
      ...inactive, status: 'warn',
      detail: `Repo-harness hook entries are present in ${file} (${entries.join(', ')}). No targeted rh removal command is available.`,
    };
  } catch (error) {
    return { ...inactive, status: 'fail', detail: (error as Error).message };
  }
}

function checkTargetInstall(
  target: (typeof ALL_TARGETS)[number], cloud: boolean, securityReport: SecurityScanReport,
  observed?: StatusReport['targets'][number],
): DoctorCheckResult {
  const id = `${target.id}-adapter`;
  const describe = `${target.displayName} global adapter`;
  const inactive = { id, describe, status: 'na' as const, detail: 'The cloud profile installs no hook adapters.' };
  const det = observed ?? target.detect('global');
  if (cloud && target.id === 'claude') return checkCloudClaudeHooks(det.configPath, inactive);
  if (cloud && !det.alreadyConfigured) {
    const diagnostic = securityReport.findings.find(finding => finding.filePath === det.configPath && finding.ruleId === 'invalid-json');
    if (diagnostic) {
      try {
        const recorded = openHostConfigGate().recorded(diagnostic.filePath);
        if (recorded.some(entry => entry.owner === 'core' && entry.selector.startsWith('hooks.'))) {
          return { id, describe, status: 'fail', detail: `${diagnostic.filePath}: ${diagnostic.summary}` };
        }
      } catch (error) {
        return { id, describe, status: 'fail', detail: (error as Error).message };
      }
    }
    return inactive;
  }
  if (!det.installed) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `${target.displayName} host not detected; install when host is set up`,
    };
  }
  if (!det.alreadyConfigured) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `host detected but repo-harness not installed (run: rh install --target ${target.id} --location global)`,
    };
  }
  const projection = observed?.projection ?? inspectManagedProjection(det.configPath, target.id);
  if (projection.error) return { id, describe, status: 'fail', detail: projection.error };
  if (projection.status === 'drift') {
    const reinstall = `rh install --target ${target.id} ${cloud ? '--profile local' : '--location global'}`;
    return {
      id, describe, status: 'warn',
      detail: `projection mismatch: ${projection.mismatches.map(formatManagedHookProjectionMismatch).join('; ')}. Reinstall hooks: ${reinstall}. Replace hook-lib path callers with rh run <helper>.`,
    };
  }
  return { id, describe, status: 'ok', detail: `installed at ${det.configPath}` };
}

/** Codex skips each user hook that it does not trust, so its own answer decides. rh reads the status and never writes trust. */
function checkCodexTrustState(env: NodeJS.ProcessEnv = process.env): DoctorCheckResult {
  const check = { id: 'codex-trust-state', describe: 'Codex trust status of the repo-harness hooks' };
  let installed: number;
  try {
    const file = path.join(homeDir(), '.codex', 'hooks.json');
    installed = fs.existsSync(file) ? managedHookPaths(readHostSettings(file)).length : 0;
  } catch (error) {
    return { ...check, status: 'fail', detail: (error as Error).message };
  }
  if (installed === 0) return { ...check, status: 'na', detail: 'No repo-harness hooks are installed for Codex.' };
  const codex = findCommandOnPath('codex', env);
  if (codex === null) return { ...check, status: 'na', detail: 'codex not found on PATH' };
  const listed = readCodexUserHooks(codex, env)?.filter(hook => isRepoHarnessManagedHookCommand(hook.command));
  if (listed === undefined || listed.length < installed) {
    const answer = listed === undefined ? 'Codex did not report the hook status' : `Codex lists ${listed.length} of ${installed} repo-harness hooks`;
    return { ...check, status: 'warn', detail: `Trust status unknown: ${answer}. ${CODEX_HOOK_TRUST_STEP}` };
  }
  const skipped = listed.filter(hook => !hook.enabled || (hook.trust !== 'trusted' && hook.trust !== 'managed'));
  if (skipped.length === 0) return { ...check, status: 'ok', detail: `Codex trusts ${listed.length} repo-harness hooks.` };
  const names = skipped.map(hook => `${hook.event} (${hook.enabled ? hook.trust : 'disabled'})`).join(', ');
  return { ...check, status: 'warn', detail: `Codex skips ${skipped.length} of ${listed.length} repo-harness hooks: ${names}. ${CODEX_HOOK_TRUST_STEP}` };
}

export function checkSecurityConfig(report: SecurityScanReport): DoctorCheckResult {
  const id = 'security-config';
  const describe = 'Local hook and VS Code automatic task security scan';
  const reviewed = report.reviewedFindings.length;
  if (report.status === 'ok') {
    return {
      id,
      describe,
      status: 'ok',
      detail: `scanned ${report.scannedFiles.length} files; no active findings${reviewed > 0 ? `; ${reviewed} reviewed exception(s)` : ''}`,
    };
  }

  const high = report.findings.filter((finding) => finding.severity === 'high').length;
  const fail = report.findings.filter((finding) => finding.severity === 'fail').length;
  const warn = report.findings.filter((finding) => finding.severity === 'warn').length;
  const first = report.findings[0];
  return {
    id,
    describe,
    status: report.status === 'fail' ? 'fail' : 'warn',
    detail: `${report.findings.length} finding(s): ${high} high, ${warn} warn, ${fail} fail${reviewed > 0 ? `; ${reviewed} reviewed exception(s)` : ''}; first=${first.ruleId}${first.group ? ` (group ${first.group})` : ''} at ${first.filePath}${first.ruleId === 'managed-hook-runtime-unavailable' ? `; ${first.recommendation}` : ''}`,
  };
}

function checkTypedHookRoutes({ repoRoot, optIn }: StatusReport['repo']): DoctorCheckResult {
  const id = 'typed-hook-routes';
  const describe = 'Every public hook route has exactly one typed handler';
  if (!repoRoot) {
    return { id, describe, status: 'na', detail: 'not in a git repository' };
  }
  if (!optIn) {
    return {
      id,
      describe,
      status: 'na',
      detail: 'repo is not opted in (.ai/harness/policy.json missing)',
    };
  }

  return {
    id,
    describe,
    status: 'ok',
    detail: `all ${ROUTES.length} public routes bind one typed in-process handler`,
  };
}

function skillProjectionState(projection: SkillProjection, contract: Parameters<typeof installedCopyTreeOptions>[1]): SkillProjectionState {
  const { destination, source, name, staged } = projection;
  let stat: fs.Stats;
  try { stat = fs.lstatSync(destination); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (stat.isSymbolicLink()) {
    if (!fs.existsSync(destination)) return 'dangling link';
    return skillLinkMatches(destination, source) ? 'ok link' : 'wrong link';
  }
  if (!stat.isDirectory()) return 'invalid path type';
  if (!fs.existsSync(path.join(source, 'SKILL.md'))) return 'source missing';
  const sourceHash = hashManagedTree(source, installedCopyTreeOptions(name === 'repo-harness' ? 'canonical-skill' : 'command-facade', contract));
  if (hashManagedTree(destination) !== sourceHash) return 'stale copy';
  return staged ? 'unowned real directory' : 'ok copy';
}

/** One per-skill judgment. The public row omits every path; the CLI line adds them. */
interface SkillProjectionJudgment {
  readonly row: SkillProjectionRow;
  readonly projection: SkillProjection;
  readonly ledgerDrift: boolean;
}

/** CLI text projection of one judgment. Only `ok link` names its target. */
function formatSkillProjectionJudgment({ row, projection, ledgerDrift }: SkillProjectionJudgment, selection: PluginSelection): string {
  const { destination, source } = projection;
  // The repair reinstalls the recorded selection on the default target; one broken projection narrows neither.
  const fix = installSelectionCommand(selection);
  const problems: string[] = [];
  if (!row.state.startsWith('ok ')) {
    const preserve = row.state === 'missing' || row.state === 'source missing' ? '' : `preserve or move ${destination}, then `;
    problems.push(`expected ${source}; ${preserve}run: ${fix}`);
  }
  if (ledgerDrift) problems.push(`ledger drift; inspect: rh install --state; then run: ${fix}`);
  const state = row.state === 'ok link' ? `ok link -> ${source}` : row.state;
  return `${destination}: ${state}${problems.length > 0 ? '; ' + problems.join('; ') : ''}`;
}

/** The package root whose catalog and skills the projection check reads. */
export function skillProjectionSourceRoot(env: NodeJS.ProcessEnv = process.env): string {
  const globalRoot = bunGlobalPackageRoot(env);
  return globalRoot && fs.existsSync(path.join(globalRoot, 'package.json')) ? globalRoot : PACKAGE_ROOT;
}

/** Read all selected host projections and the recorded install ownership. */
export function checkSkillProjection(target: DoctorTarget = 'both', env: NodeJS.ProcessEnv = process.env): DoctorCheckResult {
  const id = 'skill-projection';
  const describe = 'Host skills match their source and install ledger';
  try {
    const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
    const installed = readInstallState(env);
    const plugins = judgedPlugins(installed, env);
    // Without a ledger the install default is `all`.
    const selection: PluginSelection = installed?.selection ?? 'all';
    const pathRecords = installed ? readPathRecords(env) : {};
    const sourceRoot = skillProjectionSourceRoot(env);
    const contractPath = path.join(sourceRoot, 'assets', 'workflow-contract.v1.json');
    const contract = parseJsonText(fs.readFileSync(contractPath, 'utf8'), contractPath) as Record<string, unknown>;
    for (const field of ['installedCopyExcludes', 'installedCopyIncludes']) {
      if (sourceRoot !== PACKAGE_ROOT && contract[field] === undefined) {
        return { id, describe, status: 'warn', detail: `global package contract at ${contractPath} lacks ${field}; run: rh update; then run: rh upgrade` };
      }
    }
    if (!Array.isArray(contract.installedCopyExcludes) || !contract.installedCopyExcludes.every((value: unknown) => typeof value === 'string')) {
      throw new Error('invalid installed copy exclusions');
    }
    const manifestPath = path.join(sourceRoot, 'assets', 'skill-commands', 'manifest.json');
    const catalog = parseSkillSurfaceCatalog(fs.readFileSync(manifestPath, 'utf8'), { declared: true });
    if (catalog.status !== 'valid') throw new Error(`invalid skill catalog: ${manifestPath}`);
    const judgments: SkillProjectionJudgment[] = [];
    const details: string[] = [];
    const profile: InstallProfile = installed?.profile ?? 'local';
    for (const projection of expectedSkillProjections(catalog.catalog, sourceRoot, home, plugins, env, profile)) {
      if (target !== 'both' && target !== projection.host) continue;
      const state = skillProjectionState(projection, contract);
      const record = installed ? ownedPath(env, projection.destination, pathRecords) : null;
      // The ledger has no install target, so a single-target install leaves the other hosts' paths absent and unowned.
      // Without a ledger no install sets the hosts, so every projection is judged.
      if (installed && state === 'missing' && record === null) {
        details.push(`${projection.destination}: na; not in the install ledger`);
        continue;
      }
      const ledgerDrift = record !== null && !pathRecordIsCurrent(pathRecordKey(env, projection.destination), record, 'refresh');
      const judgment: SkillProjectionJudgment = {
        row: { host: projection.host, name: projection.name, state, ok: state.startsWith('ok ') && !ledgerDrift },
        projection,
        ledgerDrift,
      };
      judgments.push(judgment);
      details.push(formatSkillProjectionJudgment(judgment, selection));
    }
    let warning = judgments.some(judgment => !judgment.row.ok);
    if (installed) {
      const status = installStateStatus(installed, env);
      const drift = status.drift;
      if (drift.status === 'drift') warning = true;
      details.push(`install ledger: ${JSON.stringify(drift)}${drift.status === 'drift' ? `; inspect: rh install --state; run: ${installSelectionCommand(selection)}` : ''}`);
      const skipped = [...status.ownership_outside_root, ...status.ownership_unsupported];
      if (skipped.length) {
        warning = true;
        details.push(`install ledger: path records outside their host root or on no install surface, not acted on: ${skipped.join(', ')}; run: ${installSelectionCommand(selection)} (it records the paths again and drops these records)`);
      }
    } else {
      warning = true;
      details.push('install ledger: missing; run: rh install');
    }
    return { id, describe, status: warning ? 'warn' : 'ok', detail: details.join('\n'), skills: judgments.map(judgment => judgment.row) };
  } catch (error) {
    return { id, describe, status: 'fail', detail: `${String((error as Error).message ?? error)}; inspect: rh install --state` };
  }

}

/**
 * Loads the repository capability authority with this installed runtime,
 * through the selected authority. A model that this runtime cannot
 * parse fails here and not only in every hook. Node files that exist are not
 * proof that they load.
 */
function checkCapabilityRegistry({ repoRoot, optIn }: StatusReport['repo']): DoctorCheckResult {
  const id = 'capability-registry';
  const describe = 'This repo-harness runtime loads the repository capability model';
  if (!repoRoot) return { id, describe, status: 'na', detail: 'not in a git repository' };
  if (!optIn) {
    return { id, describe, status: 'na', detail: 'repo is not opted in (.ai/harness/policy.json missing)' };
  }
  // A declared newer minimum explains a parse error before the parser reports it.
  const gate = inspectWorkflowMarker(repoRoot);
  if (gate) return { id, describe, status: 'fail', detail: gate.message };
  const next = `Next: run rh capability resolve validate --repo ${repoRoot} --format text; fix the model, or run rh update when the model uses a shape that this runtime cannot read.`;
  try {
    const policy = readWorkflowPolicy(repoRoot);
    const mode = capabilitySourceMode(policy);
    const readSource = (relPath: string) => readText(repoRoot, relPath);
    const ownership = mode === 'archcontext' ? architecturePort('ownership') : null;
    if (ownership && isArchitectureUnavailable(ownership)) return { id, describe, status: 'fail', detail: `${mode} authority does not load: ${ownership.message}. ${next}` };
    const resolution = ownership
      ? ownership.readAuthority(repoRoot)
      : loadRegistryAuthority(repoRoot, policy, readSource);
    if (resolution.status === 'absent') return { id, describe, status: 'na', detail: 'no capability registry is declared' };
    if (resolution.status === 'invalid') {
      return { id, describe, status: 'fail', detail: `${mode} authority does not load: ${resolution.diagnostics.map((entry) => entry.message).join('; ')}. ${next}` };
    }
    return { id, describe, status: 'ok', detail: `${mode} authority loads ${resolution.registry.capabilities.length} capabilities` };
  } catch (error) {
    return { id, describe, status: 'fail', detail: `${(error as Error).message}. ${next}` };
  }
}

/** The ledger's plugins; without a ledger no install chose a selection, so the install default. */
function judgedPlugins(installed: InstallState | null, env: NodeJS.ProcessEnv): readonly PluginId[] {
  return installed ? enabledPlugins(installed) : defaultPluginSelection('both', env).plugins;
}

/** Only an unselected plugin has this row: the host projection section stays inert, and the row says whether it exists. */
export function checkArchitectureProjectionSelection(env: NodeJS.ProcessEnv): DoctorCheckResult[] {
  const setup = architecturePort('setup');
  if (!isArchitectureUnavailable(setup) || setup.code !== 'ARCHITECTURE_PLUGIN_NOT_SELECTED') return [];
  const id = 'architecture-projection';
  const describe = 'Host architecture projection configuration';
  try {
    const section = globalArchitectureSectionPresent(env);
    return [{ id, describe, status: 'na', detail: `${section.present ? `configured, not selected (${section.path})` : 'not selected'}; ${setup.message}` }];
  } catch (error) {
    return [{ id, describe, status: 'warn', detail: `${(error as Error).message}; ${setup.message}` }];
  }
}

/** Read-only: one `hc ls` call. Like every hc call, it starts a stopped hc core. */
export function notifyRelayDoctorCheck(): DoctorCheckResult {
  const id = 'herdr-notify-relay';
  const describe = 'Herdr notify relay';
  const record = readNotifyInstallRecord();
  if (record.state === 'missing') return { id, describe, status: 'na', detail: 'Herdr notify is not installed.' };
  if (record.state === 'invalid') return { id, describe, status: 'warn', detail: `The notify install record is invalid (notify_session_invalid). Run: ${NOTIFY_INSTALL_COMMAND}` };
  let relays;
  try { relays = hcList(record.relay.labels); }
  catch { return { id, describe, status: 'warn', detail: 'hc did not answer, so the relay state is unknown (hc_unavailable).' }; }
  if (!relayIsLive(relays, record.relay)) {
    return { id, describe, status: 'warn', detail: `Relay terminal ${record.relay.name} is not live (relay_stopped). Notifications are paused. Run: ${NOTIFY_START_COMMAND}` };
  }
  return { id, describe, status: 'ok', detail: `Relay terminal ${record.relay.name} is live.` };
}

export function checkSeats(env: NodeJS.ProcessEnv = process.env): DoctorCheckResult {
  const id = 'seats';
  const describe = 'Configured seats section in ~/.repo-harness/config.json';
  let config: Record<string, unknown>;
  try {
    ({ config } = readGlobalConfiguration(env));
  } catch (error) {
    return { id, describe, status: 'fail', detail: error instanceof Error ? error.message : String(error) };
  }
  if (config.seats === undefined && config.seat_overrides === undefined) {
    return { id, describe, status: 'na', detail: 'No stored seats section (using host defaults).' };
  }
  try {
    decodeEffectiveSeats(config);
    return { id, describe, status: 'ok', detail: 'Stored seats configuration is valid.' };
  } catch (error) {
    const failure = describeEffectiveSeatsFailure(error, config);
    if (failure === null) {
      return { id, describe, status: 'fail', detail: error instanceof Error ? error.message : String(error) };
    }
    const repair = failure.code === 'seats_config_migration_required'
      ? ''
      : ` Repair: ${failure.repair_command}`;
    return {
      id,
      describe,
      status: 'fail',
      detail: `${failure.code}: ${failure.message}${repair}`,
    };
  }
}

/**
 * Whether dispatch has worker seats, and whether the usable models changed after the last write of the lists. It never
 * changes the lists. With update checks on, it reads the models from the hosts; otherwise it uses the last stored pool.
 */
export function checkSeatTiers(env: NodeJS.ProcessEnv = process.env): DoctorCheckResult {
  const id = 'seat-tiers';
  const describe = 'Worker seats for the lists deep, normal, fast and frontend';
  let seats: SeatsConfigV1;
  try { seats = readSeatsConfigurationForEditing(env).base_seats; }
  catch { return { id, describe, status: 'na', detail: 'The seats section is not valid. See the seats check.' }; }
  const missing = workerSeatIds(seats).filter(worker => seats.workers[worker]!.harness === undefined);
  const result = (status: 'ok' | 'warn', detail: string): DoctorCheckResult => missing.length === 0
    ? { id, describe, status, detail }
    : { id, describe, status: 'warn', detail: `${detail} Workers without a harness choice run guided: ${missing.join(', ')}.` };
  const empty = ROUTING_CLASSES.filter(task => seats.routing[task].length === 0);
  const known = readTierModels(env);
  // After a recorded write, an empty list is the owner's choice.
  if (empty.length === ROUTING_CLASSES.length || (empty.length > 0 && known === null)) {
    return result('warn', `No worker seat in seats.routing: ${empty.join(', ')}. Dispatch refuses a task of an empty list.`);
  }
  const report = known === null ? undefined : env[UPDATE_CHECK_ENV] === '1' ? refreshSeatPool(env).report : readSeatPoolCache(env)?.report;
  if (known === null || report === undefined) return result('ok', 'The lists have worker seats.');
  const usable = usableWorkerModels(report);
  const added = usable.filter(model => !known.includes(model));
  const gone = known.filter(model => !usable.includes(model));
  if (added.length + gone.length === 0) return result('ok', `The usable models did not change after the last write of the lists (read ${report.collected_at}).`);
  return result('warn', `The usable models changed after the last write of the lists (read ${report.collected_at}). New: ${added.join(', ') || 'none'}. Gone: ${gone.join(', ') || 'none'}.`);
}

export function checkMagpie(port = MAGPIE_PORT, env: NodeJS.ProcessEnv = process.env): DoctorCheckResult {
  const result = { id: 'magpie', describe: 'magpie CLI and local gateway' };
  const guide = 'https://usemagpie.ai';
  const url = new URL('/', MAGPIE_BASE_URL);
  url.port = String(port);
  const binary = findCommandOnPath('magpie', env);
  if (binary) {
    // Keep the synchronous doctor API. The child checks only the gateway's public health route.
    const probe = spawnSync(process.execPath, ['--no-env-file', `--config=${os.devNull}`, '-e', `
      const response = await fetch(${JSON.stringify(url.href)}, { method: 'GET', redirect: 'manual' });
      const ready = response.status === 200 && (await response.json())?.name === 'magpie';
      process.exit(ready ? 0 : 1);
    `], { env: {}, stdio: 'ignore', timeout: 2000 });
    if (probe.status === 0) {
      return { ...result, status: 'ok', detail: `magpie on PATH and gateway ready at ${url.href}` };
    }
  }

  try {
    const seatUsesMagpie = configuredSeatsUseMagpie(`${MAGPIE_PROVIDER}/`, env);
    if (!seatUsesMagpie) {
      return { ...result, status: 'na', detail: 'No configured seat uses magpie.' };
    }
  } catch (error) {
    const cause = error instanceof SeatsConfigurationError ? error.cause : error;
    const seatsFailure = describeEffectiveSeatsFailure(cause);
    if (seatsFailure !== null) {
      const location = seatsFailure.field === null ? '' : ` at ${seatsFailure.field}`;
      return {
        ...result,
        status: 'warn',
        detail: `Seats configuration failed to decode (${seatsFailure.code}${location}); see the seats check. See ${guide}.`,
      };
    }
    return { ...result, status: 'warn', detail: `Cannot determine magpie use from the seat configuration. See ${guide}.` };
  }

  const detail = binary ? `Start the magpie gateway at ${url.href}` : 'Add the magpie CLI to PATH';
  return { ...result, status: 'warn', detail: `${detail}. See ${guide}.` };
}

/**
 * Report installed hosts failing the per-host CodeGraph retirement gate
 * (missing marker or still holding an intact/uninspectable rh-recorded
 * CodeGraph entry). Skipped on the cloud profile (returns null).
 */
export function checkCodegraphRetirement(
  env: NodeJS.ProcessEnv = process.env,
  target: DoctorTarget = 'both',
): DoctorCheckResult | null {
  const id = 'codegraph-retirement';
  const describe = 'CodeGraph host-config retirement markers';
  try {
    const installed = readRecordedInstallState(env);
    if (installed?.profile === 'cloud') return null;
    const paths = hostConfigPaths(env);
    const ledger = readLedger(paths);
    const { hosts, issues, recoveryHints } = inspectHostCodegraphRetirement(env, paths, ledger, target);
    if (hosts.length === 0) {
      return installed === null
        ? { id, describe, status: 'na', detail: 'no install state; run: rh install' }
        : { id, describe, status: 'na', detail: 'no installed hosts in scope' };
    }
    if (issues.length > 0) {
      const failingHosts = [...new Set(issues.map((issue) => issue.host))];
      const missing = issues.filter((issue) => issue.reason === 'missing_marker').map((issue) => issue.host);
      const other = issues.filter((issue) => issue.reason !== 'missing_marker').map((issue) => issue.detail);
      const parts = [
        ...(missing.length > 0 ? [`missing retirement marker for: ${missing.join(', ')}`] : []),
        ...other,
      ];
      const remedy = formatCodegraphRecoveryAction(failingHosts, installed !== null, recoveryHints);
      return { id, describe, status: 'warn', detail: `${parts.join('; ')}; ${remedy}` };
    }
    const retired = ledger.codegraph_retired!;
    const recorded = hosts.map((host) => `${host} (${retired[host]!.release})`).join(', ');
    return { id, describe, status: 'ok', detail: `recorded for ${recorded}` };
  } catch (error) {
    return { id, describe, status: 'fail', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** The recorded install profile, and on the cloud profile the commands that fail closed there. */
function checkInstallProfile(env: NodeJS.ProcessEnv, localOnlyCommands: () => readonly string[]): DoctorCheckResult & { profile: InstallProfile | null } {
  const id = 'install-profile';
  const describe = 'Recorded install profile and its remote-only commands';
  let profile: InstallProfile | null;
  try { profile = readRecordedInstallState(env)?.profile ?? null; }
  catch (error) { return { id, describe, status: 'fail', detail: (error as Error).message, profile: null }; }
  if (profile === null) return { id, describe, status: 'na', detail: 'no install state; run: rh install', profile };
  if (profile === 'local') return { id, describe, status: 'ok', detail: 'local: every command runs on this host', profile };
  const remoteOnly = localOnlyCommands();
  return {
    id, describe, status: 'ok', profile, remote_only: remoteOnly,
    detail: `cloud: remote-only (${REMOTE_ONLY_GUIDANCE}): ${remoteOnly.join(', ')}`,
  };
}

/** A local-host check that the cloud profile reports as remote-only instead of running it. */
function remoteOnlyCheck(id: string, describe: string): DoctorCheckResult {
  return { id, describe, status: 'na', detail: `remote-only on the cloud profile; ${REMOTE_ONLY_GUIDANCE}` };
}

export function runDoctor(
  ports: DoctorPorts, cwd: string = process.cwd(), target: DoctorTarget = 'both',
  observed?: Pick<StatusReport, 'targets' | 'repo'>,
): DoctorReport {
  const checks: DoctorCheckResult[] = [];
  const securityReport = runSecurityScan({ cwd });
  const { profile, ...installProfile } = checkInstallProfile(process.env, ports.localOnlyCommands);
  const cloud = profile === 'cloud';
  checks.push(checkPath());
  checks.push(checkVersion());
  checks.push(installProfile);
  checks.push(checkSkillProjection(target));
  checks.push(checkCodexCliVersion());
  if (target === 'both') checks.push(...checkPiHost(process.env, cwd), checkRetiredPiExtension(), ...checkAgyHost());
  checks.push(cloud ? remoteOnlyCheck('seats', 'Configured seats section in ~/.repo-harness/config.json') : checkSeats());
  if (!cloud) checks.push(checkSeatTiers());
  checks.push(cloud ? remoteOnlyCheck('magpie', 'magpie gateway for configured seats') : checkMagpie());
  checks.push(checkCliUpdate(target));
  for (const target of ALL_TARGETS) {
    if (target.supportsLocation('global')) {
      checks.push(checkTargetInstall(target, cloud, securityReport, observed?.targets.find(entry => entry.id === target.id)));
    }
  }
  const skills = observed?.targets.find(entry => entry.id === 'antigravity')?.skillProjection;
  checks.push(checkCodexTrustState(), ...checkAntigravityHooks(process.env, cloud), checkAntigravityGlobalRules(), skills ?? checkAntigravitySkills());
  if (!cloud) {
    const codegraphRetirement = checkCodegraphRetirement(process.env, target);
    if (codegraphRetirement) checks.push(codegraphRetirement);
  }
  checks.push(...checkArchitectureProjectionSelection(process.env));
  checks.push(checkSecurityConfig(securityReport));
  const repo = observed?.repo ?? readRepoStatus(cwd);
  checks.push(checkTypedHookRoutes(repo), checkCapabilityRegistry(repo));
  if (cloud) {
    checks.push(remoteOnlyCheck('herdr-notify-relay', 'Herdr notify relay'));
    checks.push(remoteOnlyCheck('board-attention-watcher', 'board attention watcher'));
  } else {
    checks.push(notifyRelayDoctorCheck());
    checks.push(ports.attentionWatchCheck(cwd));
  }
  for (const plugin of REGISTERED_CHECKS) {
    const r = plugin.run();
    checks.push({ id: plugin.id, describe: plugin.describe, ...r });
  }
  const summary = { ok: 0, warn: 0, fail: 0, na: 0 };
  for (const c of checks) summary[c.status]++;
  return { checks, summary };
}

export function formatDoctor(report: DoctorReport, asJson = false): string {
  if (asJson) return JSON.stringify(report, null, 2);
  const lines: string[] = [];
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : c.status === 'fail' ? '✗' : '-';
    lines.push(`${icon} ${c.id}: ${c.detail}`);
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.na} n/a`,
  );
  return lines.join('\n');
}
