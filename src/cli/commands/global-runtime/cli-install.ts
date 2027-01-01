import { bunGlobalPackageRoot, isBunGlobalPackageSource } from "../../installer/skill-projection";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "fs";
import { join } from "path";
import { compareVersions, readLatestPackageVersion } from "../package-version";
import { appendOutput, homeDir, packageName, packageVersion, runProcess, withStepName } from './shared';
import type { GlobalRuntimeStep } from './types';

const PACKED_RELEASE_TARBALL = /^repo-harness-\d+\.\d+\.\d+\.tgz$/;
/** Global package installs unpack ~165 runtime packages and can exceed 120s on Windows cold caches. */
const CLI_INSTALL_TIMEOUT_MS = 300_000;
function isBunDependencyLoop(step: GlobalRuntimeStep): boolean {
  return /DependencyLoop|dependency loop/i.test(`${step.stdout ?? ""}\n${step.stderr ?? ""}`);
}

/** `npm pack --json` prints a 1-element array up to npm 11 and an object keyed by package name from npm 12. */
export function parsePackedTarballFilename(stdout: string, name = "repo-harness"): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === "object" && Object.keys(parsed).length === 1 && Object.hasOwn(parsed, name)
        ? [(parsed as Record<string, unknown>)[name]]
        : [];
    const entry = entries.length === 1 && entries[0] !== null && typeof entries[0] === "object"
      ? (entries[0] as { filename?: unknown })
      : null;
    const filename = entry?.filename;
    if (typeof filename !== "string" || filename === "" || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")) {
      return null;
    }
    return filename;
  } catch {
    return null;
  }
}
// Best-effort: readLatestPackageVersion() already swallows offline/npm-missing/
// timeout failures into `.error`, so any lookup failure just yields no hint —
// this must never turn the "skipped" step into a "failed" one.
function updateAvailableHint(version: string | null, env?: NodeJS.ProcessEnv): string {
  if (!version) return "";
  const activeEnv = env ?? process.env;
  if (activeEnv.REPO_HARNESS_CHECK_UPDATES !== "1") return "";
  const latest = readLatestPackageVersion(env);
  if (!latest.version) return "";
  const comparison = compareVersions(version, latest.version);
  if (comparison === null || comparison >= 0) return "";
  return `; latest=${latest.version} available — run: rh update`;
}

function isCheckoutSource(sourceRoot: string): boolean {
  return existsSync(join(sourceRoot, 'tsconfig.json'));
}

/** A fresh checkout or git archive lacks the artifacts produced at prepack. */
function ensureCheckoutBundles(
  sourceRoot: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv | undefined,
  version: string | null,
): GlobalRuntimeStep | null {
  const bundles = [
    { source: 'src/cli/hook-entry.ts', script: 'build:hook-bundle', artifacts: ['dist/hook-entry.js'] },
    { source: 'scripts/build-oar-process-bundle.ts', script: 'build:oar-process-bundle', artifacts: ['dist/oar-process.js', 'dist/oar-process-NOTICE.txt'] },
  ];
  const materialized = (artifact: string) => {
    try { const entry = lstatSync(join(sourceRoot, artifact)); return entry.isFile() && entry.size > 0; }
    catch { return false; }
  };
  for (const { source, script, artifacts } of bundles) {
    if (!existsSync(join(sourceRoot, source)) || artifacts.every(materialized)) continue;
    const built = runProcess(bunExecutable, ['run', script], sourceRoot, env, true, CLI_INSTALL_TIMEOUT_MS);
    if (built.status === 'ok' && artifacts.every(materialized)) continue;
    const detail = built.status === 'ok' ? `${script} did not materialize required artifacts` : `${script} failed`;
    return withStepName({ ...built, status: 'failed' }, 'install repo-harness CLI', version ? `version=${version}; ${detail}` : detail);
  }
  return null;
}

export function installCli(
  sourceRoot: string,
  cwd: string,
  bunExecutable: string,
  env?: NodeJS.ProcessEnv,
  installSpec?: string,
): GlobalRuntimeStep {
  const version = packageVersion(sourceRoot);
  const name = packageName(sourceRoot);
  if (installSpec === undefined && isBunGlobalPackageSource(sourceRoot, env)) {
    const base = version
      ? `already installed from Bun global package source; version=${version}`
      : "already installed from Bun global package source";
    return {
      step: "install repo-harness CLI",
      status: "skipped",
      detail: `${base}${updateAvailableHint(version, env)}`,
    };
  }
  if (installSpec === "repo-harness@latest" || installSpec === "repo-harness@next") {
    return installCliFromRegistry(cwd, bunExecutable, env, installSpec);
  }
  if (installSpec === undefined && !isCheckoutSource(sourceRoot)) {
    if (!version) return { step: 'install repo-harness CLI', status: 'failed', detail: `package version is unavailable from ${sourceRoot}` };
    const spec = `repo-harness@${version}`;
    const install = runProcess(bunExecutable, ['add', '-g', spec, '--no-cache'], cwd, env, true, CLI_INSTALL_TIMEOUT_MS);
    if (install.status !== 'ok') return withStepName(install, 'install repo-harness CLI', `spec=${spec}`);
    const root = bunGlobalPackageRoot(env);
    const actual = root === null ? null : packageVersion(root);
    if (actual !== version) return withStepName({ ...install, status: 'failed' }, 'install repo-harness CLI', `installed CLI version mismatch: expected=${version}; actual=${actual ?? 'unavailable'}`);
    return withStepName(install, 'install repo-harness CLI', `spec=${spec}`);
  }
  const isLocalCheckout = installSpec === undefined && existsSync(join(sourceRoot, "package.json"));
  if (isLocalCheckout) {
    const bundleFailure = ensureCheckoutBundles(sourceRoot, bunExecutable, env, version);
    if (bundleFailure !== null) return bundleFailure;
  }
  const spec = installSpec ?? (isLocalCheckout ? sourceRoot : "repo-harness");
  // Omit devDependencies when installing a local checkout globally so Bun does not
  // unpack UI/build toolchains into the user's global node_modules.
  const addArgs = [
    "add",
    "-g",
    ...(isLocalCheckout ? ["--omit=dev"] : []),
    spec,
    ...(installSpec?.startsWith("repo-harness@") ? ["--no-cache"] : []),
  ];
  const step = runProcess(bunExecutable, addArgs, cwd, env, true, CLI_INSTALL_TIMEOUT_MS);
  if (installSpec === undefined && name === "repo-harness" && step.status === "failed" && isBunDependencyLoop(step)) {
    return installCliFromPackedTarball(sourceRoot, cwd, bunExecutable, env, version, step);
  }
  return withStepName(
    step,
    "install repo-harness CLI",
    installSpec ? `spec=${installSpec}` : version ? `version=${version}` : undefined,
  );
}

function installCliFromRegistry(
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv | undefined,
  installSpec: string,
): GlobalRuntimeStep {
  const name = "install repo-harness CLI";
  const globalRoot = bunGlobalPackageRoot(env);
  if (globalRoot === null) return { step: name, status: "failed", detail: "unable to resolve Bun global package root" };
  // `bun pm view` exits non-zero in a directory without package.json, so the
  // lookup runs in the global package root that the install and readback use.
  const lookup = runProcess(bunExecutable, ["pm", "view", installSpec, "version", "--json", "--no-cache"], globalRoot, env);
  if (lookup.status !== "ok") return withStepName(lookup, name, `unable to resolve ${installSpec} from registry`);
  let expected: unknown;
  try {
    expected = JSON.parse(lookup.stdout ?? "");
  } catch {
    return withStepName({ ...lookup, status: "failed" }, name, `invalid registry version for ${installSpec}: expected a JSON version string`);
  }
  // Reject tags, ranges and paths before they can become an install argument.
  if (typeof expected !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(expected)) {
    return withStepName({ ...lookup, status: "failed" }, name, `invalid registry version for ${installSpec}: expected an exact version`);
  }
  const previous = packageVersion(globalRoot);
  const spec = `repo-harness@${expected}`;
  const install = runProcess(bunExecutable, ["add", "-g", spec, "--no-cache"], cwd, env, true, CLI_INSTALL_TIMEOUT_MS);
  if (install.status !== "ok") return withStepName(install, name, `spec=${spec}`);

  const readback = runProcess(bunExecutable, [join(globalRoot, "src", "cli", "index.ts"), "--version"], cwd, env);
  const actual = readback.stdout?.trim();
  const packageReadback = packageVersion(globalRoot);
  if (readback.status !== "ok" || actual !== expected || packageReadback !== expected) {
    return withStepName({
      ...install,
      status: "failed",
      stderr: appendOutput(install.stderr, readback.stderr),
    }, name, `spec=${spec}; installed CLI version mismatch: expected=${expected}; actual=${actual || "unavailable"}; package=${packageReadback ?? "unavailable"}`);
  }
  const result = previous === actual ? `already at ${actual}` : `${previous ?? "unavailable"} -> ${actual}`;
  return withStepName(install, name, `spec=${spec}; ${result}`);
}

function installCliFromPackedTarball(
  sourceRoot: string,
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv | undefined,
  version: string | null,
  dependencyLoopStep: GlobalRuntimeStep,
): GlobalRuntimeStep {
  const packDir = join(homeDir(env), ".repo-harness", "packages");
  const detailPrefix = version ? `version=${version}; ` : "";
  mkdirSync(packDir, { recursive: true });

  const pack = runProcess("npm", ["pack", "--json", "--pack-destination", packDir], sourceRoot, env);
  if (pack.status !== "ok") {
    return withStepName(
      {
        ...pack,
        stderr: appendOutput(dependencyLoopStep.stderr, pack.stderr),
      },
      "install repo-harness CLI",
      `${detailPrefix}dependency-loop repair pack failed`,
    );
  }
  const filename = parsePackedTarballFilename(pack.stdout ?? "");
  if (filename === null) {
    return {
      step: "install repo-harness CLI",
      status: "failed",
      command: pack.command,
      detail: `${detailPrefix}dependency-loop repair pack output invalid`,
      stdout: dependencyLoopStep.stdout,
      stderr: appendOutput(dependencyLoopStep.stderr, pack.stderr, "npm pack --json did not return a tarball filename"),
    };
  }
  const remove = runProcess(bunExecutable, ["remove", "-g", "repo-harness"], cwd, env);
  if (remove.status !== "ok") {
    return withStepName(
      {
        ...remove,
        stdout: appendOutput(dependencyLoopStep.stdout, remove.stdout),
        stderr: appendOutput(dependencyLoopStep.stderr, pack.stderr, remove.stderr),
      },
      "install repo-harness CLI",
      `${detailPrefix}dependency-loop repair remove failed`,
    );
  }
  const add = runProcess(bunExecutable, ["add", "-g", join(packDir, filename)], cwd, env, true, CLI_INSTALL_TIMEOUT_MS);
  if (add.status === "ok") removeSupersededPackedTarballs(packDir, filename);
  return withStepName(add, "install repo-harness CLI", `${detailPrefix}repaired=packed-tarball`);
}

/**
 * The global install references the tarball it installed, so that one stays.
 * Only release names that `npm pack` writes are removed; a suffixed name such
 * as a 0.10.0 archive has no ownership proof and stays for `upgrade`.
 */
function removeSupersededPackedTarballs(packDir: string, installed: string): void {
  for (const name of readdirSync(packDir)) {
    if (name === installed || !PACKED_RELEASE_TARBALL.test(name)) continue;
    const path = join(packDir, name);
    if (lstatSync(path).isFile()) rmSync(path);
  }
}
