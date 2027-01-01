import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { planAdoption } from "../src/effects/adoption/plan";
import { applyAdoptionPlan } from "../src/effects/fs-transaction";

const ROOT = join(import.meta.dir, "..");
const SCAFFOLD_PARITY_TIMEOUT_MS = 15000;

describe("scaffold assets", () => {
  test("rh init writes the managed ignore block and keeps the scaffold package", () => {
    const repo = mkdtempSync(join(tmpdir(), "init-fresh-"));
    try {
      expect(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status).toBe(0);
      writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "demo" }, null, 2)}\n`);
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

      expect(JSON.parse(readFileSync(join(repo, "package.json"), "utf-8"))).toEqual({ name: "demo" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, SCAFFOLD_PARITY_TIMEOUT_MS);
});
