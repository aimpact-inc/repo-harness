import { realPathOrResolved } from '../../../effects/path-identity';
import { delimiter, dirname, join, resolve, sep } from "path";
import { compareVersions } from "../package-version";
import { appendOutput, findOnPath, homeDir, runProcess, withStepName } from './shared';
import type { GlobalRuntimeStep } from './types';

export const MIN_BUN_VERSION = "1.4.0";
export function bunVersionIsSupported(version: string | undefined): boolean {
  if (!version) return false;
  const comparison = compareVersions(version, MIN_BUN_VERSION);
  return comparison !== null && comparison >= 0;
}
export function resolveBunExecutable(env?: NodeJS.ProcessEnv): string {
  const explicit = env?.REPO_HARNESS_BUN_EXECUTABLE ?? process.env.REPO_HARNESS_BUN_EXECUTABLE;
  if (explicit) return resolve(explicit);
  return (env && findOnPath("bun", env)) ?? process.execPath;
}

export function bindBunRuntimeEnv(env: NodeJS.ProcessEnv | undefined, bunExecutable: string): NodeJS.ProcessEnv {
  const activePath = env?.PATH ?? process.env.PATH ?? "";
  return {
    ...(env ?? process.env),
    PATH: [dirname(bunExecutable), activePath].filter(Boolean).join(delimiter),
  };
}

function pathIsWithin(candidate: string, root: string): boolean {
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const normalizedCandidate = normalize(realPathOrResolved(candidate));
  const normalizedRoot = normalize(realPathOrResolved(root));
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

function isSelfManagedBun(bunExecutable: string, env?: NodeJS.ProcessEnv): boolean {
  const bunInstall = env?.BUN_INSTALL ?? process.env.BUN_INSTALL ?? join(homeDir(env), ".bun");
  return pathIsWithin(bunExecutable, join(bunInstall, "bin"));
}

function packageManagerUpgradeInstruction(bunExecutable: string): string {
  const normalized = realPathOrResolved(bunExecutable).replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/cellar/bun/")) return "run `brew upgrade bun`, then retry";
  if (normalized.includes("/scoop/apps/bun/")) return "run `scoop update bun`, then retry";
  if (normalized.includes("/node_modules/bun/")) return "run `npm install -g bun`, then retry";
  return `upgrade Bun with the package manager that owns ${bunExecutable}, then retry`;
}

export function ensureSupportedBunRuntime(
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  bunExecutable: string,
): GlobalRuntimeStep {
  const current = runProcess(bunExecutable, ["--version"], cwd, env);
  const currentVersion = current.stdout?.trim().split(/\s+/)[0] ?? "";
  const comparison = compareVersions(currentVersion, MIN_BUN_VERSION);
  if (current.status === "ok" && bunVersionIsSupported(currentVersion)) {
    return {
      ...current,
      step: "ensure Bun runtime",
      status: "skipped",
      detail: `current=${currentVersion}; minimum=${MIN_BUN_VERSION}`,
    };
  }

  if (current.status === "failed" || comparison === null) {
    return {
      ...current,
      step: "ensure Bun runtime",
      status: "failed",
      detail: `unable to verify Bun runtime; minimum=${MIN_BUN_VERSION}; executable=${bunExecutable}`,
    };
  }

  if (!isSelfManagedBun(bunExecutable, env)) {
    const instruction = packageManagerUpgradeInstruction(bunExecutable);
    return {
      ...current,
      step: "ensure Bun runtime",
      status: "failed",
      detail: `upgrade required; current=${currentVersion}; minimum=${MIN_BUN_VERSION}; executable=${bunExecutable}`,
      stderr: appendOutput(current.stderr, `Bun is not owned by the Bun self-installer; ${instruction}.`),
    };
  }

  const upgrade = runProcess(bunExecutable, ["upgrade"], cwd, env);
  if (upgrade.status === "failed") {
    return withStepName(upgrade, "ensure Bun runtime", `upgrade required; current=${currentVersion}; minimum=${MIN_BUN_VERSION}`);
  }

  const readback = runProcess(bunExecutable, ["--version"], cwd, env);
  const upgradedVersion = readback.stdout?.trim().split(/\s+/)[0] ?? "";
  const upgradedComparison = compareVersions(upgradedVersion, MIN_BUN_VERSION);
  if (readback.status === "failed" || upgradedComparison === null || upgradedComparison < 0) {
    return {
      ...readback,
      step: "ensure Bun runtime",
      status: "failed",
      detail: `upgrade did not reach minimum=${MIN_BUN_VERSION}; found=${upgradedVersion || "unknown"}`,
    };
  }

  return {
    ...upgrade,
    step: "ensure Bun runtime",
    status: "ok",
    detail: `upgraded=${upgradedVersion}; minimum=${MIN_BUN_VERSION}`,
    stdout: appendOutput(upgrade.stdout, readback.stdout),
    stderr: appendOutput(upgrade.stderr, readback.stderr),
  };
}
export const BUN_BOOTSTRAP_STEP = "import Bun bootstrap record";
