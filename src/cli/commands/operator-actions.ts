import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { readbackDiagram, readbackExitCode, type RenderPassOptions, type RenderPassResult } from '../../effects/operator/diagram-readback';
import { fileURLToPath } from 'node:url';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { OPERATOR_WEB_PACKAGE_NAME } from '../../core/skill-surface/plugin-manifest';
import { findInstalledPackageRoot, readPackageManifest } from './global-runtime';
import { hostConfigurationRoot, assertConfigurationPath } from '../installer/configuration-ownership';
import { globalRuntimeContextHosts, inspectGlobalContext, parseReportLanguageFlag, preflightGlobalContextRefresh, setReportingLanguage, type GlobalContextHost } from '../installer/global-context';
import { readRecordedInstallState } from '../installer/install-state';
import { recordedAntigravityRules } from '../installer/targets/antigravity';
import { antigravityGlobalRulesPath, resolveUserConfigFile } from '../../effects/host-config/gate';
import { OperatorWriteRefusal } from '../../effects/operator/write-run';
import {
  ANTIGRAVITY_ACP_LOGIN_COMMAND, ANTIGRAVITY_ACP_PACKAGE_URL, decodeAntigravityAcpPermissionMode,
  decodeAntigravityAcpToolActivityMode, type AntigravityAcpLoginResponse, type AntigravityAcpPermissionMode,
  type AntigravityAcpStatusV1, type AntigravityAcpToolActivityMode,
} from '../../core/operator/antigravity-acp';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { retryWindowsSharingRace, syncDirectoryDurably } from '../../effects/atomic-append';
import { hcGet, hcKeys, hcLabel, hcVersion, herdrAppDo, herdrAppList, isHcAddress, RH_LABEL, RH_ROLE } from '../../effects/terminal/herdr-core';
import { piAgentDir } from '../../effects/pi-agent-dir';
import { piExecutable, resolvePiPathTarget } from '../../effects/pi-executable';
import {
  installPiAntigravityPackage, piAntigravityPackages, PI_ANTIGRAVITY_SOURCE, PI_ANTIGRAVITY_VERSION,
  recordedPiPackages, runPi,
} from '../installer/pi-package';
import type { OperatorAntigravityAcpAdapter } from '../../effects/operator/antigravity-acp-route';
import { acquireRuntimeTransactionLock, globalRuntimeScope } from '../../effects/locking/runtime-transaction-lock';
import { ExclusiveLockContentionError } from '../../effects/locking/exclusive-directory-lock';
import { runRuntimeCapture, RUNTIME_CAPTURE_OWNERSHIP_UNSUPPORTED, RUNTIME_CAPTURE_PYTHON_UNAVAILABLE } from '../../effects/operator/runtime-capture';
import { runtimeCaptureId, type NativeRuntimeProvider } from '../../core/operator/runtime-capture';
import { readRepoHarnessRegistryStrictSnapshot } from '../../effects/repo-registry';
import type { CliUsageSource } from '../../effects/setup/cli-inventory';
import { HOOK_EVENT_TELEMETRY_PATH } from '../hook/event-telemetry';
import { OPERATOR_SERVER_PROTOCOL, OperatorServerError, runCleanupInvestigationJob, startOperatorServer, type CleanupReviewHost, type OperatorLanguageSettingsAdapter, type OperatorServerOptions } from '../../effects/operator/server';
export type { CleanupReviewHost } from '../../effects/operator/server';
import { OPERATOR_DEFAULT_HOST, OPERATOR_DEFAULT_MAX_CONCURRENCY, OPERATOR_DEFAULT_PORT, OPERATOR_DEFAULT_TIMEOUT_MS } from '../../core/review/operator-console-port';

export interface OperatorServeRawOptions {
  readonly host?: string;
  readonly port?: string;
  readonly maxConcurrency?: string;
  readonly timeoutMs?: string;
  readonly runtimeStatusConfig?: string;
  readonly exitOnStdinClose?: boolean;
}

export interface OperatorServeOptions extends OperatorServerOptions {
  readonly host: string;
  readonly port: number;
  readonly max_concurrency: number;
  readonly timeout_ms: number;
  /** Opt-in: shut down when stdin reaches EOF, so a killed parent cannot leave the server listening. */
  readonly exit_on_stdin_close: boolean;
}

export class OperatorArgumentError extends Error {
  readonly code = 'invalid_argument' as const;

  constructor(message: string) {
    super(message);
    this.name = 'OperatorArgumentError';
  }
}

function integerOption(
  value: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) {
    throw new OperatorArgumentError(`--${name} is required`);
  }
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new OperatorArgumentError(`--${name} must be an integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new OperatorArgumentError(`--${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

export function parseOperatorServeOptions(raw: OperatorServeRawOptions): OperatorServeOptions {
  const host = raw.host?.trim() || OPERATOR_DEFAULT_HOST;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new OperatorArgumentError('--host must be 127.0.0.1 or ::1');
  }
  const port = raw.port === undefined ? OPERATOR_DEFAULT_PORT : integerOption(raw.port, 'port', 0, 65_535);
  const maxConcurrency = raw.maxConcurrency === undefined
    ? OPERATOR_DEFAULT_MAX_CONCURRENCY
    : integerOption(raw.maxConcurrency, 'max-concurrency', 1, 16);
  const timeoutMs = raw.timeoutMs === undefined
    ? OPERATOR_DEFAULT_TIMEOUT_MS
    : integerOption(raw.timeoutMs, 'timeout-ms', 1_000, 30_000);
  if (raw.runtimeStatusConfig !== undefined && !isAbsolute(raw.runtimeStatusConfig)) throw new OperatorArgumentError('--runtime-status-config must be an absolute path');
  return {
    ...(raw.runtimeStatusConfig ? { runtime_status_config: raw.runtimeStatusConfig } : {}),
    host,
    port,
    max_concurrency: maxConcurrency,
    timeout_ms: timeoutMs,
    exit_on_stdin_close: raw.exitOnStdinClose === true,
  };
}

function outputOperatorError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const invalid = error instanceof OperatorArgumentError
    || (error instanceof OperatorServerError && error.code === 'invalid_argument');
  process.stderr.write(`${JSON.stringify({ ok: false, error: invalid ? 'invalid_argument' : 'operator_server_unavailable', message })}\n`);
  process.exitCode = invalid ? 2 : 1;
}

/** Agent use for the CLI inventory: the hook telemetry of every registered repository. An invalid registry fails the cycle. */
function registeredHookTelemetry(): readonly CliUsageSource[] {
  return readRepoHarnessRegistryStrictSnapshot().repos.map(repo => ({ repo_root: repo.path, telemetry_path: HOOK_EVENT_TELEMETRY_PATH }));
}

export function resolveOperatorAssets(
  cliPackageRoot = fileURLToPath(new URL('../../../', import.meta.url)),
): Pick<OperatorServerOptions, 'static_root' | 'static_error'> {
  const root = findInstalledPackageRoot(cliPackageRoot, OPERATOR_WEB_PACKAGE_NAME);
  if (root === null) return {};
  let version: unknown;
  try {
    version = readPackageManifest(root)?.version;
  } catch {
    return {};
  }
  if (typeof version !== 'string') return {};
  if (version !== PACKAGE_VERSION) {
    return { static_error: 'operator_assets_version_mismatch' };
  }
  return { static_root: join(root, 'dist') };
}

export function createOperatorLanguageSettings(
  env: NodeJS.ProcessEnv = process.env,
  sourceRoot = fileURLToPath(new URL('../../../', import.meta.url)),
): OperatorLanguageSettingsAdapter {
  const home = hostConfigurationRoot(env);
  const reportingHosts = (): GlobalContextHost[] => {
    const piSelected = readRecordedInstallState(env)?.plugins.some(({ id }) => id === 'pi') === true;
    const hosts: GlobalContextHost[] = [...globalRuntimeContextHosts('both', piSelected)];
    if (recordedAntigravityRules(env, true) && existsSync(resolveUserConfigFile(env, antigravityGlobalRulesPath(env)))) {
      hosts.push('antigravity');
    }
    return hosts;
  };
  return {
    readReportingLanguage() {
      const hosts = reportingHosts();
      const plan = preflightGlobalContextRefresh(sourceRoot, home, hosts, undefined);
      return { hosts: plan.files.map((file, index) => ({
        host: hosts[index]!, state: file.state,
        preset: file.state === 'unreadable' || file.current === null
          ? null : inspectGlobalContext(file.current, sourceRoot).language?.preset ?? null,
      })) };
    },
    parseReportingPreset: parseReportLanguageFlag,
    setReportingLanguage(preset) {
      return withOperatorRuntimeLock(env, 'Wait for rh update or install to finish, then save again.',
        () => setReportingLanguage(home, sourceRoot, reportingHosts(), preset));
    },
    assertPolicyPath: assertConfigurationPath,
  };
}

function withOperatorRuntimeLock<T>(env: NodeJS.ProcessEnv, nextAction: string, action: () => T): T {
  let lock;
  try { lock = acquireRuntimeTransactionLock(globalRuntimeScope(env), { waitTimeoutMs: 1 }); }
  catch (error) {
    if (!(error instanceof ExclusiveLockContentionError)) throw error;
    throw new OperatorWriteRefusal(409, 'runtime_busy', 'An install or update holds the runtime transaction lock.', nextAction);
  }
  try { return action(); }
  finally { lock.release(); }
}

function refusedAcpConfigPath(): OperatorWriteRefusal {
  return new OperatorWriteRefusal(409, 'config_path_refused', 'The Antigravity ACP config path must use a regular file and directories.',
    'Replace the linked or non-regular path before saving.');
}

function acpConfigStat(path: string): Stats | undefined {
  let stat: Stats | undefined;
  try {
    assertConfigurationPath(path, parse(path).root);
    stat = lstatSync(path, { throwIfNoEntry: false });
  } catch { throw refusedAcpConfigPath(); }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw refusedAcpConfigPath();
  return stat;
}

function readAcpConfig(path: string) {
  const stat = acpConfigStat(path);
  if (!stat) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
  catch { throw refusedAcpConfigPath(); }
  let raw: string;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino) throw refusedAcpConfigPath();
    raw = readFileSync(fd, 'utf8');
  } catch { throw refusedAcpConfigPath(); }
  finally { closeSync(fd); }
  try {
    const value = parseJsonText(raw, null);
    if (isRecord(value)) return { raw, value, stat };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new OperatorWriteRefusal(409, 'config_invalid', 'The Antigravity ACP config must be a valid JSON object.', 'Repair config.json before saving.');
}

const ACP_CONFIG_PARTS = ['antigravity-acp-provider', 'config.json'] as const;

function readAcpMigrationConfig(path: string, defaultAgentDir: string) {
  const defaultPath = join(defaultAgentDir, ...ACP_CONFIG_PARTS);
  return (path === defaultPath ? null : readAcpConfig(defaultPath))
    ?? readAcpConfig(join(defaultAgentDir, 'gemini-acp-provider', 'config.json'));
}

function writeAcpConfigField(
  path: string, defaultAgentDir: string,
  ...[field, value]: ['permissions', AntigravityAcpPermissionMode] | ['toolActivity', AntigravityAcpToolActivityMode]
): void {
  const current = readAcpConfig(path);
  const seed = current ?? readAcpMigrationConfig(path, defaultAgentDir);
  const next = renderJsonObjectUpdate(seed?.raw ?? '{}\n', { ...seed?.value, [field]: value });
  if (current?.raw === next && (current.stat.mode & 0o777) === 0o600) return;
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  acpConfigStat(path);
  const temp = join(parent, `.config-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, next);
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    retryWindowsSharingRace(() => {
      const before = current?.stat;
      const after = acpConfigStat(path);
      if (before?.dev !== after?.dev || before?.ino !== after?.ino || before?.ctimeMs !== after?.ctimeMs) {
        throw new OperatorWriteRefusal(409, 'config_path_refused', 'The Antigravity ACP config changed while saving.', 'Reload the settings and try again.');
      }
      renameSync(temp, path);
    });
    published = true;
    syncDirectoryDurably(parent);
  } finally {
    if (!published) unlinkSync(temp);
  }
}

function acpPermissionStatus(path: () => string): AntigravityAcpStatusV1['permission_mode'] {
  let value: unknown;
  try { value = readAcpConfig(path())?.value.permissions; }
  catch { return { configured: 'unreadable', effective: 'unknown', recommended: 'yolo' }; }
  if (value === undefined) return { configured: 'absent', effective: 'yolo', recommended: 'yolo' };
  try {
    const mode = decodeAntigravityAcpPermissionMode(value);
    return { configured: mode, effective: mode, recommended: 'yolo' };
  } catch {
    return { configured: 'unrecognized', effective: 'yolo', recommended: 'yolo' };
  }
}

function acpToolActivityStatus(path: () => string): AntigravityAcpStatusV1['tool_activity'] {
  let value: unknown;
  try { value = readAcpConfig(path())?.value.toolActivity; }
  catch { return { configured: 'unreadable', effective: 'unknown', recommended: 'full' }; }
  if (value === undefined) return { configured: 'absent', effective: 'compact', recommended: 'full' };
  try {
    const mode = decodeAntigravityAcpToolActivityMode(value);
    return { configured: mode, effective: mode, recommended: 'full' };
  } catch {
    return { configured: 'unrecognized', effective: 'compact', recommended: 'full' };
  }
}

const runAcpProbe = promisify(execFile);
const ACP_MODEL_COLUMNS = /^provider\s+model\s+context\s+max-out\s+thinking\s+images$/u;
const ACP_MODEL_ROW = /^antigravity-acp\s+([A-Za-z0-9][A-Za-z0-9._+-]{0,127})\s+\d+(?:\.\d+)?[KM]?\s+\d+(?:\.\d+)?[KM]?\s+(?:yes|no)\s+(?:yes|no)$/u;
const VERSION_TEXT = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/u;

function acpAuthUnknown(detail: string): AntigravityAcpStatusV1['auth'] {
  return { status: 'unknown', model_count: 0, models: [], detail };
}

async function probeAcpAuth(
  pi: NonNullable<ReturnType<typeof resolvePiPathTarget>>, home: string, env: NodeJS.ProcessEnv,
): Promise<AntigravityAcpStatusV1['auth']> {
  try {
    const { stdout } = await runAcpProbe(pi.command, [...pi.args, '--offline', '--list-models', 'antigravity-acp'], {
      cwd: home, env: { ...env, NO_COLOR: '1', FORCE_COLOR: '0' },
      timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true,
    });
    const lines = stripVTControlCharacters(stdout).trim().split(/\r?\n/u).map(line => line.trim());
    const header = lines.findIndex(line => ACP_MODEL_COLUMNS.test(line));
    if (header < 0 && !lines.some(line => line === '' || line === 'No models matching "antigravity-acp"' || line.startsWith('No models available.'))) {
      return acpAuthUnknown('Pi returned an unrecognized model list.');
    }
    const rows = header < 0 ? [] : lines.slice(header + 1).filter(line => /^antigravity-acp(?:\s|$)/u.test(line));
    const models = new Set<string>();
    for (const row of rows) {
      const id = ACP_MODEL_ROW.exec(row)?.[1];
      if (id === undefined) return acpAuthUnknown('Pi returned an unrecognized Antigravity ACP model row.');
      models.add(id);
    }
    if (models.size === 0) return { status: 'unauthenticated', model_count: 0, models: [], detail: null };
    return {
      status: 'unknown', model_count: models.size, models: [...models],
      detail: 'Pi listed models in offline mode. Run /antigravity-acp status in Pi to verify live sign-in.',
    };
  } catch {
    return acpAuthUnknown('Pi could not list Antigravity ACP models.');
  }
}

function publicAcpPackageSource(source: string): string {
  // Pi can list local paths and Git URLs with user information or query values.
  if (/^npm:pi-antigravity-acp-provider(?:@[A-Za-z0-9.*^~<>=| +_-]{1,128})?$/u.test(source)) return source;
  return 'custom package source';
}

function acpManagedRuntimeVersion(directory: string): string | null {
  try {
    const fd = openSync(join(directory, 'install-integrity.json'), constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384) return null;
      const record = parseJsonText(readFileSync(fd, 'utf8'), null);
      return isRecord(record) && typeof record.version === 'string' && VERSION_TEXT.test(record.version) ? record.version : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

function acpRuntimeStatus(home: string, env: NodeJS.ProcessEnv): AntigravityAcpStatusV1['acp_runtime'] {
  const executable = (path: string): boolean => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
    catch { return false; }
  };
  const missing = { installed: false, version: null, source: 'missing' } as const;
  const configured = env.AGY_ACP_BIN?.trim();
  if (configured !== undefined) {
    if (!configured) return missing;
    const path = configured === '~' || configured.startsWith('~/') ? join(home, configured.slice(1)) : resolve(home, configured);
    return executable(path) ? { installed: true, version: null, source: 'env' } : missing;
  }
  const binary = 'agy_acp_server.par';
  const directory = join(home, '.local', 'opt', 'agy-acp', 'current');
  if ([binary, 'agy_acp_server.exe'].some(name => executable(join(directory, name)))) {
    return { installed: true, version: acpManagedRuntimeVersion(directory), source: 'managed' };
  }
  // The provider tries the user bin before searching PATH for the same executable name.
  if (executable(join(home, '.local', 'bin', binary))) return { installed: true, version: null, source: 'path' };
  for (const pathDir of (env.PATH ?? '').split(delimiter)) {
    if (pathDir && executable(resolve(home, pathDir, binary))) return { installed: true, version: null, source: 'path' };
  }
  return missing;
}

function acpLocalHerdrSpaces(env: NodeJS.ProcessEnv) {
  const options = { env, timeoutMs: 1_000 };
  try {
    hcVersion(options);
    return herdrAppList(options).spaces.filter(space => space.machine === null);
  } catch { return null; }
}

async function launchAcpLogin(
  pi: NonNullable<ReturnType<typeof resolvePiPathTarget>>, home: string, agentDir: string, env: NodeJS.ProcessEnv, space?: string,
): Promise<AntigravityAcpLoginResponse> {
  const localSpaces = acpLocalHerdrSpaces(env);
  if (localSpaces === null) {
    throw new OperatorWriteRefusal(503, 'herdr_unavailable', 'Herdr.app or hc is unavailable.', 'Open Herdr.app and ensure hc is on PATH.');
  }
  const localSpace = space === undefined
    ? localSpaces.find(candidate => candidate.active) ?? localSpaces[0]
    : localSpaces.find(candidate => candidate.id === space);
  if (localSpace === undefined) {
    throw new OperatorWriteRefusal(422, 'herdr_space_not_local', 'No matching local Herdr space is available.', 'Open or select a local Herdr space and try again.');
  }
  const role = RH_ROLE.antigravityAcpLogin;
  // The hc core supplies the terminal environment. Pin Pi to the Operator profile.
  const argv = ['/usr/bin/env', `PI_CODING_AGENT_DIR=${agentDir}`, pi.command, ...pi.args];
  const placement = herdrAppDo('tab.new', { folder: home, name: role, argv, space: localSpace.id }, { env });
  const terminal = placement.terminal;
  if (typeof terminal !== 'string' || !isHcAddress(terminal)) throw new Error('Herdr did not return a local login terminal.');
  const options = { env, timeoutMs: 1_000 };
  hcLabel(terminal, { [RH_LABEL.role]: role }, options);
  const deadline = performance.now() + 10_000;
  do {
    const { state, status } = hcGet(terminal, options);
    if (state === 'finished') break;
    if (status?.app === 'pi' && status.state === 'idle') {
      // A slash command must reach the editor as keys because hc send adds a message envelope.
      const keys = Array.from(ANTIGRAVITY_ACP_LOGIN_COMMAND, character => character === ' ' ? 'space' : character);
      hcKeys(terminal, [...keys, 'enter'], options);
      return { launched: true, terminal, command: ANTIGRAVITY_ACP_LOGIN_COMMAND };
    }
    await Bun.sleep(100);
  } while (performance.now() < deadline);
  throw new Error('Pi did not report readiness in the login terminal.');
}

const PI_ABSENT = 'Pi is not installed on PATH.';
const ACP_PACKAGE_ABSENT = 'The Pi Antigravity ACP provider is not installed.';
const ACP_INSTALL_COMMAND = `pi install ${PI_ANTIGRAVITY_SOURCE}`;

function acpPiNotInstalled(): OperatorWriteRefusal {
  return new OperatorWriteRefusal(422, 'pi_not_installed', PI_ABSENT, 'Install Pi and restart the Operator server.');
}

function readAcpPackages(env: NodeJS.ProcessEnv) {
  try { return piAntigravityPackages(env); }
  catch { return null; }
}

export function createOperatorAntigravityAcpAdapter(env: NodeJS.ProcessEnv = process.env): OperatorAntigravityAcpAdapter {
  const home = hostConfigurationRoot(env);
  const defaultAgentDir = piAgentDir(home, {});
  const agentDir = () => {
    try { return piAgentDir(home, env); }
    catch { throw refusedAcpConfigPath(); }
  };
  const config = () => join(agentDir(), ...ACP_CONFIG_PARTS);

  async function readStatus(): Promise<AntigravityAcpStatusV1> {
    const pi = resolvePiPathTarget(env, { requireDirectLaunch: true });
    let version: string | null = null;
    if (pi) {
      try {
        const reported = runPi(['--version'], env);
        if (VERSION_TEXT.test(reported)) version = reported;
      } catch { /* The executable is present but did not report a version. */ }
    }
    const packages = pi ? readAcpPackages(env) : null;
    const selected = packages?.find(entry => entry.installed) ?? packages?.[0];
    const auth = !pi ? acpAuthUnknown(PI_ABSENT)
      : packages === null ? acpAuthUnknown('Pi could not list its user packages.')
      : !selected?.installed ? acpAuthUnknown(ACP_PACKAGE_ABSENT)
      : await probeAcpAuth(pi, home, env);
    return {
      protocol: 1, package_url: ANTIGRAVITY_ACP_PACKAGE_URL,
      pi: { installed: pi !== null, version },
      package: {
        installed: selected?.installed ?? false, configured: selected !== undefined, version: selected?.version ?? null,
        pinned_version: PI_ANTIGRAVITY_VERSION, source: PI_ANTIGRAVITY_SOURCE,
        configured_source: selected ? publicAcpPackageSource(selected.source) : null,
        pin_matches: selected?.pin === PI_ANTIGRAVITY_VERSION && selected.version === PI_ANTIGRAVITY_VERSION,
        managed_by_rh: selected !== undefined && recordedPiPackages(env).has(selected.source),
      },
      acp_runtime: acpRuntimeStatus(home, env),
      permission_mode: acpPermissionStatus(config), tool_activity: acpToolActivityStatus(config), auth,
      login: {
        herdr_available: Boolean(acpLocalHerdrSpaces(env)?.length),
        commands: { install: ACP_INSTALL_COMMAND, login: ['pi', ANTIGRAVITY_ACP_LOGIN_COMMAND], setup: ['pi', '/antigravity-acp setup'] },
      },
    };
  }

  return {
    readStatus,
    async installPackage() {
      const step = withOperatorRuntimeLock(env, 'Wait for rh update or install to finish, then try again.', () => {
        if (!piExecutable(env)) throw acpPiNotInstalled();
        return installPiAntigravityPackage(true, env);
      });
      if (step.status === 'failed') return null;
      return {
        status: await readStatus(),
        step: {
          status: step.status, created: step.created, source: publicAcpPackageSource(step.source),
          detail: step.status === 'skipped' ? 'Pi skipped the package install.' : 'Pi verified the installed package.',
        },
      };
    },
    async setPermissionMode(mode) {
      writeAcpConfigField(config(), defaultAgentDir, 'permissions', mode);
      return { status: await readStatus() };
    },
    async setToolActivityMode(mode) {
      writeAcpConfigField(config(), defaultAgentDir, 'toolActivity', mode);
      return { status: await readStatus() };
    },
    async launchLogin(space) {
      const pi = resolvePiPathTarget(env, { requireDirectLaunch: true });
      if (pi === null) throw acpPiNotInstalled();
      const packages = readAcpPackages(env);
      if (packages === null) throw new OperatorWriteRefusal(503, 'antigravity_acp_unavailable', 'Pi could not list its user packages.', 'Check the Pi installation before trying again.');
      if (!packages.some(entry => entry.installed)) throw new OperatorWriteRefusal(422, 'package_not_installed', ACP_PACKAGE_ABSENT, 'Install the provider before opening the login tab.');
      return launchAcpLogin(pi, home, agentDir(), env, space);
    },
  };
}

/**
 * Start the local server and keep the CLI alive until an interrupt signal, or
 * until stdin reaches EOF when `exit_on_stdin_close` is set: a parent that is
 * killed leaves the child one last signal to read, its own closed pipe.
 * `serve` owns the background Dev Activity, setup, notify, Bot access, CLI
 * inventory, docs, tests and rules collectors; the server stops them on close.
 */
export async function runOperatorServe(options: OperatorServeOptions): Promise<void> {
  const server = await startOperatorServer({
    ...options,
    ...resolveOperatorAssets(),
    language_settings: createOperatorLanguageSettings(options.env),
    antigravity_acp: createOperatorAntigravityAcpAdapter(options.env),
    dev_activity_collector: true,
    setup_collector: true,
    notify_collector: true,
    bot_access_collector: true,
    docs_collector: true,
    tests_collector: true,
    rules_collector: true,
    execution_collector: true,
    worktree_collector: true,
    architecture_map_collector: true,
    cli_inventory_collector: { usage_sources: registeredHookTelemetry },
  });
  process.stdout.write(`${JSON.stringify({ url: server.url, write_token: server.write_token, protocol: OPERATOR_SERVER_PROTOCOL })}\n`);
  const stdin = process.stdin;
  let shutdown: (() => void) | undefined;
  const onStdinClose = () => shutdown?.();
  try {
    await new Promise<void>((resolve, reject) => {
      let shuttingDown = false;
      shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        void server.close().then(resolve, reject);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (options.exit_on_stdin_close) {
        // `end` is EOF; `close` is also an ended or destroyed pipe. Without the flag stdin stays unread.
        stdin.once('end', onStdinClose);
        stdin.once('close', onStdinClose);
        stdin.resume();
      }
    });
  } finally {
    if (shutdown !== undefined) {
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
    }
    if (options.exit_on_stdin_close) {
      stdin.removeListener('end', onStdinClose);
      stdin.removeListener('close', onStdinClose);
      stdin.pause();
    }
  }
}

export async function serve(raw: OperatorServeRawOptions): Promise<void> {
  try {
    await runOperatorServe(parseOperatorServeOptions(raw));
  } catch (error) {
    outputOperatorError(error);
  }
}

export interface OperatorCaptureRawOptions { readonly provider: string; readonly sourceId: string; readonly snapshot: string }

export async function capture(argv: string[], raw: OperatorCaptureRawOptions): Promise<void> {
  try {
    if (!['codex', 'claude', 'pi'].includes(raw.provider) || !isAbsolute(raw.snapshot)) throw new OperatorArgumentError('Invalid capture options');
    runtimeCaptureId(raw.sourceId);
    process.exitCode = await runRuntimeCapture({ provider: raw.provider as NativeRuntimeProvider, source_id: raw.sourceId, snapshot_path: raw.snapshot, argv });
  } catch (error) {
    // Publish only fixed codes. Native payloads, paths and argv stay private.
    const code = error instanceof Error && (error.message === RUNTIME_CAPTURE_OWNERSHIP_UNSUPPORTED || error.message === RUNTIME_CAPTURE_PYTHON_UNAVAILABLE) ? error.message : 'runtime_capture_unavailable';
    process.stderr.write(`${JSON.stringify({ ok: false, error: code })}\n`);
    process.exitCode = 1;
  }
}

export async function cleanupInvestigationJob(sessionId: string, jobId: string, deadlineMs: string, reviewHost: CleanupReviewHost): Promise<void> {
  await runCleanupInvestigationJob(sessionId, jobId, Number(deadlineMs), reviewHost);
}

type RenderPassFn = (options: RenderPassOptions) => Promise<RenderPassResult>;

const READBACK_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Prints one JSON result: the PNG path, or the errors that name the element. The render
 * child is detached, so a termination signal aborts the render and the command waits for
 * its cleanup (browser group, scratch directory) before it returns.
 */
export async function diagram(file: string, deps: { readonly env?: NodeJS.ProcessEnv; readonly render?: RenderPassFn } = {}): Promise<void> {
  let text: string;
  try { text = readFileSync(file === '-' ? 0 : file, 'utf8'); }
  catch { process.stderr.write(`${JSON.stringify({ ok: false, error: 'input_unreadable' })}\n`); process.exitCode = 2; return; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const name of READBACK_SIGNALS) process.on(name, abort);
  try {
    const result = await readbackDiagram(text, { label: file === '-' ? 'stdin' : file, env: deps.env ?? process.env, signal: controller.signal, render: deps.render });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = readbackExitCode(result);
  } finally {
    for (const name of READBACK_SIGNALS) process.off(name, abort);
  }
}
