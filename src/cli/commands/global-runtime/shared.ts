import { requireHome } from "../../../effects/repo-harness-home";
import { existsSync, lstatSync, readFileSync } from "fs";
import { delimiter, dirname, join } from "path";
import { fileURLToPath } from "url";
import type { InstallTargetSpec } from "../install";
import { runProcess as runBoundedProcess } from "../../../effects/process-runner";
import type { PluginId } from "../../../core/skill-surface/plugin-manifest";
import { parseSkillSurfaceCatalog, type SkillSurfaceCatalog, type SkillSurfaceHost } from "../../../core/skill-surface/catalog";
import type { GlobalRuntimeResult, GlobalRuntimeStep } from './types';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
/**
 * Reads and parses sourceRoot's skill-surface manifest. Parameterized by
 * sourceRoot (mirrors init.ts's identically-purposed helper; duplicated
 * rather than shared, matching this file's existing pattern of keeping its
 * own small local copies of init.ts-shaped helpers like hostIds/
 * homeDir/withProcessEnv). Does not pass an `exists` callback (pre-catalog
 * behavior here never checked package source paths on disk either).
 */
export function loadSkillSurfaceCatalog(sourceRoot: string): SkillSurfaceCatalog {
  const manifestPath = join(sourceRoot, "assets", "skill-commands", "manifest.json");
  const source = existsSync(manifestPath) ? readFileSync(manifestPath, "utf-8") : null;
  const resolution = parseSkillSurfaceCatalog(source, { declared: true });
  if (resolution.status !== "valid") {
    const detail = resolution.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join("; ");
    throw new Error(`invalid skill-surface catalog at ${manifestPath}: ${detail}`);
  }
  return resolution.catalog;
}

/** Groups external catalog packages by provider for the managed Mermaid refresh path. */
export function externalSkillGroupsFromCatalog(catalog: SkillSurfaceCatalog): ReadonlyMap<string, readonly string[]> {
  const groups = new Map<string, string[]>();
  for (const pkg of catalog.packages) {
    if (pkg.kind !== "external" || pkg.provider === null) continue;
    const list = groups.get(pkg.provider) ?? [];
    list.push(pkg.name);
    groups.set(pkg.provider, list);
  }
  return groups;
}

export function defaultSourceRoot(): string {
  return join(SCRIPT_DIR, "..", "..", "..", "..");
}
export function runProcess(
  command: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  inheritEnv = true,
  timeoutMs?: number,
): GlobalRuntimeStep {
  const result = runBoundedProcess(command, args, { cwd, env, inheritEnv, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

  return {
    step: "",
    status: result.ok ? "ok" : "failed",
    command: [...result.command],
    stdout: result.stdout,
    stderr: result.stderr || result.error,
  };
}

export function withStepName(step: GlobalRuntimeStep, name: string, detail?: string): GlobalRuntimeStep {
  return { ...step, step: name, detail: detail ?? step.detail };
}

/** The first `name` executable on `env.PATH`, or null. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  if (!env.PATH) return null;
  const extensions = process.platform === "win32"
    ? (env.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const directory of env.PATH.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
function renderStep(step: GlobalRuntimeStep): string[] {
  const lines = [`[runtime] ${step.status}: ${step.step}${step.detail ? ` - ${step.detail}` : ""}`];
  if (step.status === "failed" && step.stderr?.trim()) lines.push(step.stderr.trim());
  return lines;
}

export function finalizeRuntimeResult(steps: GlobalRuntimeStep[]): GlobalRuntimeResult {
  const lines = steps.flatMap(renderStep);
  const failed = steps.filter((step) => step.status === "failed");
  return {
    exitCode: failed.length > 0 ? 1 : 0,
    steps,
    lines,
    stdout: lines.join("\n"),
    stderr: failed.map((step) => step.stderr ?? "").filter(Boolean).join("\n"),
  };
}

export function withProcessEnv<T>(env: NodeJS.ProcessEnv | undefined, fn: () => T): T {
  if (!env) return fn();
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
export function hostIds(target: InstallTargetSpec): Array<"codex" | "claude"> {
  if (target === "codex") return ["codex"];
  if (target === "claude") return ["claude"];
  return ["claude", "codex"];
}

export function targetFromHostIds(hosts: readonly SkillSurfaceHost[]): InstallTargetSpec {
  const first = hosts[0];
  if (first !== 'codex' && first !== 'claude') throw new Error('No install host selected');
  return hosts.includes('codex') && hosts.includes('claude') ? "both" : first;
}

export function homeDir(env?: NodeJS.ProcessEnv): string {
  return requireHome(env ?? process.env);
}

function isNpxCacheSource(sourceRoot: string): boolean {
  return /[\\/]_npx[\\/]/.test(sourceRoot);
}

export function commandEnv(sourceRoot: string, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!isNpxCacheSource(sourceRoot)) return env;
  if (env?.REPO_HARNESS_LINK_INSTALLED_COPIES !== undefined) return env;
  return { ...(env ?? process.env), REPO_HARNESS_LINK_INSTALLED_COPIES: "0" };
}

export function packageVersion(sourceRoot: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

export function packageName(sourceRoot: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf-8"));
    return typeof pkg.name === "string" ? pkg.name : null;
  } catch {
    return null;
  }
}
export function appendOutput(...values: Array<string | undefined>): string | undefined {
  const output = values.filter((value) => value && value.trim()).join("\n");
  return output || undefined;
}
export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export function withPlugin(plugins: readonly PluginId[], id: PluginId): readonly PluginId[] {
  return [...new Set([...plugins, id])].sort() as PluginId[];
}
