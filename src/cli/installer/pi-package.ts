import { parseJsonText } from '../../core/evidence/file-syntax';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { piAgentDir } from '../../effects/pi-agent-dir';
import { realPathOrResolved } from '../../effects/path-identity';
import { piExecutable, type PiResolutionOptions } from '../../effects/pi-executable';
import { piUserPackageSources, runPi } from '../../effects/pi-host-probe';
import { decode, openHostConfigGate, type HostConfigGate } from '../../effects/host-config/gate';
import { expectedOf, hostConfigPaths, observeFile, replaceTarget, resolveHostPath } from '../../effects/host-config/store';
import { jsonFragment, removeJsonFragment } from '../../core/host-config/json-fragment';
import { MEASURED_INSTALLERS, type HostConfigFragmentDeclaration } from '../../effects/host-config/delegated';

/** Pi keeps npm and Git sources verbatim in its settings and writes local sources relative to them (normalizePackageSourceForSettings). */
function isRemotePiPackageSource(source: string): boolean {
  return /^(?:npm:|git:|(?:https?|ssh|git):\/\/)/u.test(source);
}

/** The package of the retired antigravity-acp provider, by npm spec or Git URL (owner, 2026-12-11). */
const RETIRED_ANTIGRAVITY_ACP_PACKAGE = /(?:^npm:|\/)pi-antigravity-acp-provider(?:\.git)?(?:[@#].*)?\/?$/u;

export function piPackagePresent(
  source: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): boolean {
  const sources = piUserPackageSources(runPi(['list'], env, options));
  if (sources.length === 0) return false;
  if (isRemotePiPackageSource(source)) return sources.includes(source);
  const expected = realPathOrResolved(source);
  const agentDir = piAgentDir(env.HOME ?? env.USERPROFILE ?? homedir(), env);
  return sources.some(entry => realPathOrResolved(resolve(agentDir, entry)) === expected);
}

export const RETIRED_PI_PROVIDER_STEP = 'release retired Pi provider package';

export interface PiPackageStep {
  readonly step: 'install Pi package' | typeof RETIRED_PI_PROVIDER_STEP;
  readonly status: 'ok' | 'skipped' | 'failed';
  readonly detail: string;
  readonly command?: readonly string[];
  readonly source: string;
  /** The ledger records the entry that this run created under owner `pi`. */
  readonly created: boolean;
}

export function piSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(piAgentDir(env.HOME ?? env.USERPROFILE ?? homedir(), env), 'settings.json');
}

function piPackageSelector(source: string, env: NodeJS.ProcessEnv): string {
  const entry = isRemotePiPackageSource(source) ? source : relative(dirname(piSettingsPath(env)), resolve(source)) || '.';
  return `packages[${entry}]`;
}

function piDeclaration(source: string, env: NodeJS.ProcessEnv): HostConfigFragmentDeclaration {
  return { path: piSettingsPath(env), owner: 'pi', selectors: [piPackageSelector(source, env)] };
}

/** The Pi package sources whose entry the ledger records under owner `pi`, each with the entry text that rh recorded: only these may an uninstall or a switch remove. */
export function recordedPiPackages(env: NodeJS.ProcessEnv = process.env, gate: HostConfigGate = openHostConfigGate({ env })): ReadonlyMap<string, string> {
  const settings = piSettingsPath(env);
  return new Map(gate.recorded(settings).flatMap((record) => {
    const entry = record.owner === 'pi' ? /^packages\[(.+)\]$/.exec(record.selector)?.[1] : undefined;
    return entry === undefined ? [] : [[isRemotePiPackageSource(entry) ? entry : resolve(dirname(settings), entry), record.inserted] as const];
  }));
}

export function ownedPiPackages(env: NodeJS.ProcessEnv = process.env, gate: HostConfigGate = openHostConfigGate({ env })): readonly string[] {
  return [...recordedPiPackages(env, gate).keys()];
}

/** The report line for a Pi version that the write set was not measured at; null at the measured version. */
export function unmeasuredPiVersionLine(
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): string | null {
  const version = runPi(['--version'], env, options);
  return version === MEASURED_INSTALLERS.pi ? null : `pi ${version} is not the measured ${MEASURED_INSTALLERS.pi}; writes outside the declared set were not measured`;
}

/** The entry text of the source in the Pi settings, by its declared selector; null when the file or the entry is absent. An unreadable file throws. */
export function piPackageEntry(source: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const settings = piSettingsPath(env);
  if (!existsSync(settings)) return null;
  const content = readFileSync(settings, 'utf8');
  const range = jsonFragment.locate(content, piPackageSelector(source, env));
  return range ? content.slice(range.start, range.end) : null;
}

export function planPiPackage(
  source: string,
  enabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): PiPackageStep {
  const base = { step: 'install Pi package' as const, source: resolve(source), created: false };
  if (!enabled) return { ...base, status: 'skipped', detail: 'Pi host not selected' };
  if (piExecutable(env, options) === null) return { ...base, status: 'skipped', detail: 'pi not found on PATH' };
  return { ...base, status: 'ok', detail: 'Pi will check the user package entry before installation', command: ['pi', 'install', base.source] };
}

export function installPiPackage(
  source: string,
  enabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
  options?: PiResolutionOptions,
): PiPackageStep {
  const plan = planPiPackage(source, enabled, env, options);
  return installPlannedPiPackage(plan, env, options, () => {
    if (piPackagePresent(plan.source, env, options)) return null;
    const manifestPath = join(plan.source, 'package.json');
    const manifest = parseJsonText(readFileSync(manifestPath, 'utf8'), manifestPath) as { name?: unknown; pi?: { extensions?: unknown } };
    if (manifest.name !== 'repo-harness' || !Array.isArray(manifest.pi?.extensions) || manifest.pi.extensions.length === 0) {
      throw new Error('installed repo-harness package has no Pi extension declaration');
    }
    return plan.source;
  }, source => piPackagePresent(source, env, options));
}

/**
 * `pi install` runs as a delegated writer: the gate records the declared
 * `packages[]` entry when the run created it, and reports a change outside it.
 * An entry that was there before stays unowned. A failure keeps the record of
 * what the run created, so the runtime transaction rollback takes it out.
 */
function installPlannedPiPackage(
  plan: PiPackageStep,
  env: NodeJS.ProcessEnv,
  options: PiResolutionOptions | undefined,
  sourceToInstall: () => string | null,
  verify: (source: string) => boolean,
): PiPackageStep {
  if (plan.status !== 'ok') return plan;
  try {
    const source = sourceToInstall();
    if (source === null) return { ...plan, detail: 'Pi user package entry already present; no duplicate added' };
    const command = ['install', source];
    const version = unmeasuredPiVersionLine(env, options);
    const declaration = piDeclaration(source, env);
    const gate = openHostConfigGate({ env });
    const recorded = () => gate.recorded(declaration.path).some((record) => record.owner === 'pi' && record.selector === declaration.selectors[0]);
    const previouslyRecorded = recorded();
    const { unattributed } = gate.delegate([declaration], () => { runPi(command, env, options); });
    if (!verify(source)) throw new Error('Pi could not verify the package after installation');
    const created = !previouslyRecorded && recorded();
    const lines = [
      created ? 'Pi user package entry installed and recorded' : 'Pi user package installed; no new ownership record',
      ...unattributed.map((diff) => `${diff.code}: ${diff.path} ${diff.sha256 ?? 'removed'}`),
      ...(version ? [version] : []),
    ];
    return { ...plan, source, command: ['pi', ...command], created, detail: lines.join('; ') };
  } catch (error) {
    return { ...plan, status: 'failed', detail: (error as Error).message };
  }
}

export type PiPackageRemoval = 'remove' | 'released' | 'edited';

/**
 * What an uninstall or a switch may do with a recorded entry (#3249), by the
 * per-fragment rule on the declared selector alone: the exact element that rh
 * recorded goes, an absent one releases its record, and other text there is
 * the user's edit. Any other element (a `~/`, `file://` or filtered spelling
 * of the same package) is never rh's, so Pi's package matching does not decide.
 */
export function piPackageRemoval(source: string, recorded: string, env: NodeJS.ProcessEnv = process.env): PiPackageRemoval {
  const entry = piPackageEntry(source, env);
  return entry === null ? 'released' : entry === recorded ? 'remove' : 'edited';
}

/**
 * Takes out only the recorded element, as a delegated write so that the gate
 * settles the record from the file that it finds after the write. `pi remove`
 * is not used: Pi 1.5.2 takes out every entry with the package identity, a
 * user's alias too. The element is checked and taken out on one read of the
 * file, and the result replaces the file atomically only while the file still
 * has those bytes, so a failed write leaves the settings and the record as they
 * were. Text at the selector that is not rh's stops the removal.
 */
export function removePiPackage(source: string, recorded: string, env: NodeJS.ProcessEnv = process.env): void {
  const declaration = piDeclaration(source, env);
  const selector = declaration.selectors[0]!;
  openHostConfigGate({ env }).delegate([declaration], ([settings]) => {
    const path = resolveHostPath(hostConfigPaths(env), settings);
    const { observation, bytes } = observeFile(path);
    if (bytes === null) return;
    const content = decode(bytes, path);
    const range = jsonFragment.locate(content, selector);
    if (range === null) return;
    if (content.slice(range.start, range.end) !== recorded) throw new Error(`the Pi package entry changed since rh wrote it; preserved: ${source}`);
    const edit = removeJsonFragment(content, selector);
    replaceTarget(path, Buffer.from(content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length), 'utf8'), expectedOf(observation, path));
  });
}

/** The recorded sources of the retired antigravity-acp provider, each with the Pi command that removes the package. */
export function planRetiredPiProvider(env: NodeJS.ProcessEnv = process.env, gate: HostConfigGate = openHostConfigGate({ env, preview: true })): readonly { readonly source: string; readonly command: string }[] {
  return ownedPiPackages(env, gate).filter((source) => RETIRED_ANTIGRAVITY_ACP_PACKAGE.test(source)).map((source) => ({ source, command: `pi remove ${source}` }));
}

export function formatRetiredPiProviderPreview(retired: ReturnType<typeof planRetiredPiProvider>): string[] {
  return retired.map(({ source, command }) => `[pi] would give up the record of the retired provider ${source} and leave the Pi settings unchanged. If the package is still installed, run: ${command}`);
}

/**
 * `rh update` gives up its record of the antigravity-acp provider, because the owner retired that provider. It does not
 * change the Pi settings: rh can't tell its own entry from the same entry that the user installed later, and the rollback
 * of an older parent can bring the record back (#4664). The detail names the Pi command that removes the package.
 */
export function retirePiAntigravityAcpPackage(env: NodeJS.ProcessEnv = process.env): PiPackageStep {
  const base = { step: RETIRED_PI_PROVIDER_STEP, created: false } as const;
  try {
    const gate = openHostConfigGate({ env });
    const retired = planRetiredPiProvider(env, gate);
    if (retired.length === 0) return { ...base, source: '', status: 'skipped', detail: 'no recorded entry of the retired provider' };
    gate.releaseFragments(piSettingsPath(env), 'pi', retired.map(({ source }) => piPackageSelector(source, env)));
    const commands = retired.map(({ command }) => command).join('; ');
    return { ...base, source: retired.map(({ source }) => source).join(', '), status: 'ok', detail: `rh no longer uses this provider and left the Pi settings unchanged. If the package is still installed, run: ${commands}` };
  } catch (error) {
    return { ...base, source: '', status: 'failed', detail: (error as Error).message };
  }
}
