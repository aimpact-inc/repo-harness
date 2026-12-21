import { describe, test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { spawnSync } from "child_process";
import { planAdoption } from "../src/effects/adoption/plan";
import { applyAdoptionPlan } from "../src/effects/fs-transaction";
import { MANAGED_PACKAGE_SCRIPTS, RETIRED_PACKAGE_SCRIPT_KEYS } from "../src/core/adoption/package-scripts";
import { ROUTING_CLASSES, defaultSeatsConfig } from "../src/core/board/seats-settings";
import { dispatchInputRelativePath } from "../src/core/board/seats-dispatch/dispatch-input";

const ROOT = join(import.meta.dir, "..");
const SCAFFOLD_PARITY_TIMEOUT_MS = 15000;

function collectFiles(root: string, current = root): string[] {
  const entries = readdirSync(current).sort();
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(current, entry);
    const relPath = `./${relative(root, fullPath)}`.replaceAll("\\", "/");
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectFiles(root, fullPath));
      continue;
    }
    files.push(relPath);
  }

  return files;
}

describe("issue-flow skill parity", () => {
  const skillRoot = join(ROOT, "assets/skills/repo-harness-issue-flow");

  test("documents each default worker chain and omits retired routes", () => {
    const orchestrator = readFileSync(join(skillRoot, "references/orchestrator.md"), "utf-8");
    const { routing } = defaultSeatsConfig();
    for (const route of ROUTING_CLASSES) {
      const chain = routing[route].map((seat) => `\`${seat}\``).join(" → ");
      expect(orchestrator).toContain(`| \`${route}\` | ${chain} |`);
    }
    for (const file of collectFiles(skillRoot).filter((path) => path.endsWith(".md"))) {
      const text = readFileSync(join(skillRoot, file), "utf-8");
      expect(text).not.toMatch(/terra|worker-light.*important_fast/);
    }
  });

  test("keeps the worker cold-start input aligned with dispatch", () => {
    const worker = readFileSync(join(skillRoot, "references/worker.md"), "utf-8");
    const [, startup] = worker.split(/^## [12]\. /m);
    const leadIssue = 4185;
    const inputPath = dispatchInputRelativePath(leadIssue).replace(`${leadIssue}.md`, "<lead-issue>.md");
    expect(startup).toContain(`1. Read \`${inputPath}\` first`);
    expect(Buffer.byteLength(worker, "utf-8")).toBeLessThan(16_384);
  });
});

describe("scaffold assets", () => {
  test("project structures name the current stack parts", () => {
    const runtimeConsole = readFileSync(
      join(ROOT, "assets/project-structures/ai-native-runtime-console.txt"),
      "utf-8"
    );
    const productCopilot = readFileSync(
      join(ROOT, "assets/project-structures/ai-native-product-copilot.txt"),
      "utf-8"
    );
    const collaborativeEditor = readFileSync(
      join(ROOT, "assets/project-structures/ai-native-collaborative-editor.txt"),
      "utf-8"
    );
    const sidecarKernel = readFileSync(
      join(ROOT, "assets/project-structures/ai-native-sidecar-kernel.txt"),
      "utf-8"
    );
    const startWorkers = readFileSync(
      join(ROOT, "assets/project-structures/tanstack-start-workers.txt"),
      "utf-8"
    );
    expect(runtimeConsole).toContain("Bun/Hono");
    expect(productCopilot).toContain("business action");
    expect(collaborativeEditor).toContain("Plate");
    expect(collaborativeEditor).toContain("Loro");
    expect(sidecarKernel).toContain("MCP/HTTP");
    expect(startWorkers).toContain("apps/web");
    expect(startWorkers).toContain("index.tsx           # / SSR");
    expect(startWorkers).toContain("app.tsx             # /app client-only");
    expect(startWorkers).toContain("ssr: false");
    expect(startWorkers).toContain("cloudflare.config.ts");
    expect(startWorkers).toContain("cf deploy");
    expect(startWorkers).not.toContain("wrangler");
  });

  test("rh init writes the managed ignore block and package scripts", () => {
    const repo = mkdtempSync(join(tmpdir(), "init-fresh-"));
    try {
      expect(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status).toBe(0);
      // A stack generator writes package.json; rh init only edits an existing one.
      writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "demo", scripts: { "check:task-workflow": "repo-harness run check-task-workflow --strict" } }, null, 2)}\n`);
      expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), { record: "ledger", env: process.env }).ok).toBe(true);

      const gitignore = readFileSync(join(repo, ".gitignore"), "utf-8");
      expect(gitignore).toContain("# BEGIN: repo-harness generated-runtime");
      expect(gitignore).not.toContain(".claude/.codegraph-state/");
      // The checks cache rules live in the user-level runtime-state block, not the tracked block.
      const runtimeState = readFileSync(join(ROOT, "assets/templates/runtime-state.gitignore"), "utf-8");
      expect(runtimeState).toContain(".ai/harness/checks/*.latest.json");
      expect(runtimeState).toContain(".ai/harness/checks/*.latest.md");
      expect(gitignore).not.toContain(".ai/harness/checks/*.latest.json");
      expect(gitignore).not.toContain(".ai/harness/chatgpt/bridge-extension/");
      expect(gitignore).toContain(".repo-harness/");
      expect(gitignore).not.toContain(".repo-harness/chatgpt-browser.local.json");
      expect(gitignore).toContain(".codex/*");
      expect(gitignore).not.toContain("!.codex/hooks.json");
      expect(gitignore).toContain("_ref/");
      expect(gitignore).not.toContain(".codegraph/");
      expect(gitignore).toContain("_ops/");
      expect(gitignore).not.toContain("_ops/secrets/");
      expect(gitignore).not.toContain("!_ops/env/.env.example");

      expect(gitignore).not.toContain("tasks/.current.md.tmp.*");
      expect(gitignore).not.toContain("tasks/current.md");
      expect(gitignore).not.toContain(".claude/.plan-state/");
      expect(gitignore).not.toContain(".ai/harness/state/");
      expect(gitignore).toContain(".archcontext/");
      expect(gitignore).not.toContain("# repo-harness generated helper wrappers");
      expect(gitignore).not.toContain("scripts/check-task-workflow.sh");
      expect(gitignore).not.toContain("scripts/prepare-codex-handoff.sh");
      expect(gitignore).not.toContain("scripts/repo-harness/");
      expect(gitignore).not.toContain("tasks/notes");
      expect(gitignore).not.toContain("docs/researches");

      const scripts = JSON.parse(readFileSync(join(repo, "package.json"), "utf-8")).scripts;
      expect(scripts).toEqual(MANAGED_PACKAGE_SCRIPTS);
      for (const key of RETIRED_PACKAGE_SCRIPT_KEYS) expect(scripts[key]).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, SCAFFOLD_PARITY_TIMEOUT_MS);
});
