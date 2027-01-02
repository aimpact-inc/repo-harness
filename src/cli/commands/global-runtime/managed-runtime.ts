import { parseJsonText } from "../../../core/evidence/file-syntax";
import type { RuntimeTransactionContext } from '../../../effects/locking/runtime-transaction-lock';
import { PACKAGE_ROOT } from "../../installer/package-root";
import { bunGlobalPackageRoot } from "../../installer/skill-projection";
import { architecturePort, isArchitectureUnavailable } from '../../../core/architecture/contracts';
import { globalConfigurationWriter } from '../../../effects/configuration/global-configuration';
import { existsSync, lstatSync, readFileSync, realpathSync } from "fs";
import { dirname, join, resolve, sep, win32 } from "path";
import type { PluginId } from "../../../core/skill-surface/plugin-manifest";
import { bindBunRuntimeEnv, resolveBunExecutable } from './bun-runtime';
import { commandEnv, homeDir, packageVersion, runProcess, withStepName } from './shared';
import type { GlobalRuntimeOptions, GlobalRuntimeStep } from './types';

export interface PackageManifest {
  name?: unknown;
  version?: unknown;
  dependencies?: unknown;
  engines?: unknown;
  bin?: unknown;
}

interface ManagedRuntimeReadback {
  status: "ready" | "package-mismatch" | "runtime-mismatch";
  detail: string;
}

export function readPackageManifest(packageRoot: string): PackageManifest {
  const path = join(packageRoot, "package.json");
  return parseJsonText(readFileSync(path, "utf-8"), path) as PackageManifest;
}

export function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function findInstalledPackageRoot(consumerRoot: string, packageName: string): string | null {
  let current = resolve(consumerRoot);
  while (true) {
    const candidate = join(current, "node_modules", packageName);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** The archctx part runs only when the architecture plugin runs in this setup. */
function readManagedRuntime(
  globalPackageRoot: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  expectedHarnessVersion: string | null,
  plugins: readonly PluginId[],
): ManagedRuntimeReadback {
  if (!existsSync(join(globalPackageRoot, "package.json"))) {
    return { status: "package-mismatch", detail: `installed repo-harness package is missing: ${globalPackageRoot}` };
  }
  const harness = readPackageManifest(globalPackageRoot);
  if (expectedHarnessVersion !== null && harness.version !== expectedHarnessVersion) {
    return { status: "package-mismatch", detail: `repo-harness version mismatch: expected ${expectedHarnessVersion}, got ${String(harness.version)}` };
  }
  const versions = [`repo-harness@${String(harness.version)}`];
  if (!plugins.includes('architecture')) return { status: "ready", detail: versions.join("; ") };
  const setup = architecturePort('setup');
  if (isArchitectureUnavailable(setup)) return { status: "runtime-mismatch", detail: setup.message };
  const archctx = setup.readManagedPackages(globalPackageRoot, cwd, env);
  if (archctx.status !== "ready") return archctx;
  return { status: "ready", detail: [...versions, ...archctx.versions].join("; ") };
}

function safeReadManagedRuntime(
  globalPackageRoot: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  expectedHarnessVersion: string | null,
  plugins: readonly PluginId[],
): ManagedRuntimeReadback {
  try {
    return readManagedRuntime(globalPackageRoot, cwd, env, expectedHarnessVersion, plugins);
  } catch (error) {
    return { status: "package-mismatch", detail: `managed dependency readback failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// Bun's V5 shim stores a UTF-16LE target, a quote and NUL, optional shebang
// data and byte lengths, and a final u16 of flags. A global bin uses a relative target.
// See Bun 1.4.4's src/install/windows-shim/BinLinkingShim.rs.
function readBunxTarget(record: Buffer): string | null {
  if (record.length < 6 || record.length % 2 !== 0) return null;
  const flags = record.readUInt16LE(record.length - 2);
  if ((flags & 0xfff8) !== (2739 << 4)) return null; // V5, relative target
  let targetBytes = record.length - 6;
  if ((flags & 4) !== 0) {
    const metadata = record.length - 10; // Two u32 lengths followed by the flags.
    if (metadata < 4) return null;
    targetBytes = record.readUInt32LE(metadata);
    const shebangBytes = record.readUInt32LE(metadata + 4);
    if (shebangBytes === 0 || shebangBytes % 2 !== 0 || targetBytes + shebangBytes + 4 !== metadata) return null;
  }
  if (targetBytes === 0 || targetBytes % 2 !== 0 || record.readUInt16LE(targetBytes) !== 34 || record.readUInt16LE(targetBytes + 2) !== 0) return null;
  const target = record.toString('utf16le', 0, targetBytes);
  return win32.parse(target).root || /[\0":]/.test(target) ? null : target;
}

// Undefined means the entry is absent. Null means files exist but ownership is unproved.
function readArchctxBinTarget(bunRoot: string, link: string, platform: NodeJS.Platform): string | null | undefined {
  const bare = lstatSync(link, { throwIfNoEntry: false });
  if (platform !== 'win32') {
    if (!bare) return undefined;
    try { return realpathSync(link); } catch { return null; }
  }
  const exe = lstatSync(`${link}.exe`, { throwIfNoEntry: false });
  const record = lstatSync(`${link}.bunx`, { throwIfNoEntry: false });
  if (!bare && !exe && !record) return undefined;
  if (bare || !exe?.isFile() || !record?.isFile()) return null;
  try {
    const target = readBunxTarget(readFileSync(`${link}.bunx`));
    // Bun resolves relative targets from the parent of the shim's directory.
    return target === null ? null : realpathSync(join(bunRoot, target.replaceAll('\\', sep)));
  } catch {
    return null;
  }
}

export function reconcileManagedArchctx(
  globalPackageRoot: string,
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv,
  initialDetail: string,
  platform: NodeJS.Platform = process.platform,
): GlobalRuntimeStep {
  const step = 'verify managed runtime dependencies';
  const bunRoot = env.BUN_INSTALL ?? join(homeDir(env), '.bun');
  const link = join(bunRoot, 'bin', 'archctx');
  const entry = platform === 'win32' ? `${link}.exe / ${link}.bunx` : link;
  // Bun can keep another copy nested under repo-harness, which repo-harness imports.
  // The launcher points to the package installed by `bun add -g archctx`.
  const managedRoot = join(bunRoot, 'install', 'global', 'node_modules', 'archctx');
  const managedPackage = (): { version: unknown; target: string } => {
    const manifest = readPackageManifest(managedRoot);
    const bin = recordValue(manifest.bin).archctx;
    if (typeof bin !== 'string') throw new Error('archctx does not declare bin.archctx');
    return { version: manifest.version, target: realpathSync(join(managedRoot, bin)) };
  };
  const conflictDetail = platform === 'win32'
    ? `${link} or its .exe/.bunx files do not match the managed archctx entry. Move or remove the conflicting files, then rerun rh update.`
    : `${link} is not the managed archctx link. Move or remove it, then rerun rh update.`;
  const conflict: GlobalRuntimeStep = { step, status: 'failed', detail: `RH_ARCHCTX_BIN_CONFLICT: ${conflictDetail}` };
  const inManagedRoot = (target: string): boolean => existsSync(managedRoot) && target.startsWith(realpathSync(managedRoot) + sep);
  try {
    const version = recordValue(readPackageManifest(globalPackageRoot).dependencies).archctx;
    if (typeof version !== 'string') throw new Error('repo-harness does not pin archctx');
    const globalManifest = readPackageManifest(join(bunRoot, 'install', 'global'));
    const existingTarget = readArchctxBinTarget(bunRoot, link, platform);
    if (existingTarget !== undefined) {
      if (existingTarget === null || !inManagedRoot(existingTarget)) return conflict;
      const current = managedPackage();
      const matches = existingTarget === current.target;
      if (platform === 'win32' && !matches) return conflict;
      if (matches && current.version === version && recordValue(globalManifest.dependencies).archctx === version) return { step, status: 'ok', detail: initialDetail };
    }
    const install = runProcess(bunExecutable, ['add', '-g', `archctx@${version}`], cwd, env);
    if (install.status !== 'ok') return withStepName(install, step, `archctx@${version}`);
    try {
      const installed = managedPackage();
      const target = readArchctxBinTarget(bunRoot, link, platform);
      if (installed.version !== version || target !== installed.target || (platform === 'win32' && !inManagedRoot(target))) {
        throw new Error('installed version or entry target does not match');
      }
    } catch (error) {
      return { step, status: 'failed', detail: `RH_ARCHCTX_BIN_READBACK: ${entry}: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { step, status: 'ok', detail: `${initialDetail}; archctx@${version}` };
  } catch (error) {
    return { step, status: 'failed', detail: `RH_ARCHCTX_BIN_INVALID: ${entry}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function reconcileManagedRuntime(
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv,
  installSpec: string,
  plugins: readonly PluginId[],
  linkArchctx = false,
): GlobalRuntimeStep {
  const globalPackageRoot = bunGlobalPackageRoot(env);
  if (globalPackageRoot === null) {
    return { step: "verify managed runtime dependencies", status: "failed", detail: "unable to resolve Bun global package root" };
  }
  const requested = installSpec.startsWith("repo-harness@") ? installSpec.slice("repo-harness@".length) : null;
  const expectedHarnessVersion = requested && requested !== "latest" && requested !== "next" ? requested : null;
  const initial = safeReadManagedRuntime(globalPackageRoot, cwd, env, expectedHarnessVersion, plugins);
  if (initial.status === "ready") {
    if (plugins.includes('architecture')) {
      if (!linkArchctx) {
        // Desktop already ships archctx. Only upgrade a previous Bun global installation.
        const bunRoot = env.BUN_INSTALL ?? join(homeDir(env), '.bun');
        const target = readArchctxBinTarget(bunRoot, join(bunRoot, 'bin', 'archctx'), process.platform);
        const globalArchctx = join(bunRoot, 'install', 'global', 'node_modules', 'archctx');
        if (!target || !existsSync(globalArchctx) || !target.startsWith(realpathSync(globalArchctx) + sep)) {
          return { step: "verify managed runtime dependencies", status: "ok", detail: initial.detail };
        }
      }
      return reconcileManagedArchctx(globalPackageRoot, cwd, bunExecutable, env, initial.detail);
    }
    return { step: "verify managed runtime dependencies", status: "ok", detail: initial.detail };
  }
  if (initial.status === "runtime-mismatch") {
    return { step: "verify managed runtime dependencies", status: "failed", detail: initial.detail };
  }
  return {
    step: "verify managed runtime dependencies",
    status: "failed",
    detail: `managed runtime mismatch: ${initial.detail}`,
    stderr: `Automatic remove/reinstall is disabled because a failed reinstall could remove the working CLI. Run \`${bunExecutable} remove -g repo-harness\`, then \`${bunExecutable} add -g ${installSpec}\`, and rerun rh update.`,
  };
}

/** The global architecture projection section follows the architecture plugin; without it the section stays as it is. */
export function configureArchitectureProjection(env: NodeJS.ProcessEnv, plugins: readonly PluginId[], runtimeLock: RuntimeTransactionContext | undefined): GlobalRuntimeStep {
  const step = 'global architecture projection';
  if (!plugins.includes('architecture')) return { step, status: 'skipped', detail: 'architecture plugin not selected' };
  const setup = architecturePort('setup');
  if (isArchitectureUnavailable(setup)) return { step, status: 'failed', detail: setup.message };
  return setup.ensureGlobalConfiguration(env, globalConfigurationWriter(env, runtimeLock));
}

export function verifyInstalledManagedRuntime(
  opts: Pick<GlobalRuntimeOptions, 'sourceRoot' | 'cwd' | 'env'> & { readonly plugins: readonly PluginId[] },
): GlobalRuntimeStep {
  const sourceRoot = opts.sourceRoot ?? PACKAGE_ROOT;
  const version = packageVersion(sourceRoot);
  if (!version) {
    return { step: 'verify managed runtime dependencies', status: 'failed', detail: `package version is unavailable from ${sourceRoot}` };
  }
  const cwd = opts.cwd ?? process.cwd();
  const bunExecutable = resolveBunExecutable(opts.env);
  const env = bindBunRuntimeEnv(commandEnv(sourceRoot, opts.env), bunExecutable);
  return reconcileManagedRuntime(cwd, bunExecutable, env, `repo-harness@${version}`, opts.plugins);
}
