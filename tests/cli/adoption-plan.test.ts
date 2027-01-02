import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { planAdoption } from "../../src/effects/adoption/plan";
import { GITIGNORE_MANAGED_BLOCK_CONTENT } from "../../src/effects/adoption/gitignore-plan";
import { planLegacyLeftovers, RETIRED_RUNTIME_IGNORE_RULES } from "../../src/effects/upgrade/legacy-inventory";
import { isRepoHarnessSourceCheckout } from "../../src/effects/source-checkout";
import { applyAdoptionPlan } from "../../src/effects/fs-transaction";
import type { AdoptionOperation, AdoptionPlan } from "../../src/core/adoption/operations";
import { planRepoAdoption, renderApplyReport, runAdoptionApply, runAdoptionPlan } from "../../src/cli/commands/adoption-plan";
import { readLedger, vaultPath } from "../../src/effects/host-config/store";
import { repositoryConfigPaths, resolveHostConfigRepository } from "../../src/effects/host-config/repository";
import { runConfigRestore } from "../../src/cli/commands/config";
import { shellQuote } from "../../src/core/shell-quote";
import { RELEASED_PROJECT, releasedRulesBlock, writeTree } from "../helpers/upgrade-fixtures";
import { isReleasedGlobalRulesBlock } from "../../src/effects/upgrade/released-values";
import { sha256Prefixed } from "../../src/core/evidence/sha256";

const ROOT = join(import.meta.dir, "..", "..");
const FS_TRANSACTION = join(ROOT, "src/effects/fs-transaction.ts");
const CLI = join(ROOT, "src/cli/index.ts");
/** `rh init`: the repository ledger records each write (#2903). */
const LEDGER = { record: "ledger" as const, env: process.env };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "repo-harness-adoption-plan-"));
}

function tempRepo(): string {
  const repo = tempDir();
  expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
  return repo;
}

function cleanup(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** `git add -A`, then the index under the backup root; Git reads no user or system config, so a host ignore rule cannot hide a copy. */
function stagedBackupPaths(repo: string): string[] {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  expect(spawnSync("git", ["add", "-A"], { cwd: repo, env }).status).toBe(0);
  const listed = spawnSync("git", ["ls-files", "--cached", "--", ".ai/harness/backups"], { cwd: repo, env, encoding: "utf8" });
  expect(listed.status).toBe(0);
  return listed.stdout.split("\n").filter(Boolean);
}

function planWith(repo: string, operations: readonly AdoptionOperation[]): AdoptionPlan {
  return { ...planAdoption({ repoRoot: repo, mode: "minimal" }), apply: true, operations };
}

/** Git reads no user or system config, so a host ignore rule cannot hide an untracked file. */
function cleanGitEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

const CURRENT_IGNORE_BLOCK = `# BEGIN: repo-harness generated-runtime\n${GITIGNORE_MANAGED_BLOCK_CONTENT}\n# END: repo-harness generated-runtime`;

/** A file that 0.38.0 wrote and that init retires. */
const RETIRED_FILE = "docs/reference-configs/heartbeat-triage.md";

function writeOperation(path: string, content: string): AdoptionOperation {
  return { id: `writeFile:${path}`, kind: "writeFile", path, content, reason: "test", risk: "low", status: "planned" };
}

describe("canonical adoption plan", () => {
  test("init removes every policy key outside the schema, keeps schema values byte-equal and converges", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, ".ai/harness"), { recursive: true });
      const owner = `{
  "publication": { "acceptance_merge": "on", "generated_artifacts": {"x": 1} },
  "operations": { "agent_writable_private_dirs": ["_ops/notes"], "dir": "deploy", "deploy_sql": { "dir": "deploy/sql" } },
  "external_tooling": { "herdr": { "url": "u" }, "agent_fleet": { "managed_agents": ["explorer", "orchestrator"] } },
  "sidecar_research": { "default": true },
  "guards": { "edit_plan_gate": "off" },
  "enforcement": { "worktree_guard": "advisory" },
  "merge_gate": { "enabled": true },
  "agentic_development": { "routing": { "simple": "waza" } },
  "context": { "capability_source": "archcontext", "capability_match_rule": "old" },
  "worktree_strategy": { "base_branch": "trunk", "worktree_dir_template": "../{{repo}}-wt-{{slug}}" }
}
`;
      writeFileSync(join(repo, ".ai/harness/policy.json"), owner);
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      expect(plan.warnings).toContainEqual({
        code: "unknown-policy-keys",
        message: "Removed policy keys that no reader uses: agentic_development.routing.simple, context.capability_match_rule, enforcement.worktree_guard, external_tooling.agent_fleet.managed_agents, external_tooling.herdr.url, guards.edit_plan_gate, merge_gate.enabled, operations.agent_writable_private_dirs, operations.dir, sidecar_research.default, worktree_strategy.worktree_dir_template",
        risk: "medium",
      });
      expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
      const text = readFileSync(join(repo, ".ai/harness/policy.json"), "utf8");
      expect(text).toContain(`"publication": { "acceptance_merge": "on", "generated_artifacts": {"x": 1} }`);
      expect(text).toContain(`"deploy_sql": { "dir": "deploy/sql" }`);
      expect(JSON.parse(text)).toEqual({
        publication: { acceptance_merge: "on", generated_artifacts: { x: 1 } },
        operations: { deploy_sql: { dir: "deploy/sql" } },
        context: { capability_source: "archcontext" },
        worktree_strategy: { base_branch: "trunk" },
        documentation: { language: "en" },
        internal_pr_authors: [],
      });
      const next = planAdoption({ repoRoot: repo, mode: "standard" });
      expect(next.summary.plannedTotal).toBe(0);
      expect(next.warnings.map(warning => warning.code)).not.toContain("unknown-policy-keys");
      // Minimal mode runs the same removal.
      writeFileSync(join(repo, ".ai/harness/policy.json"), JSON.stringify({ version: 1, internal_pr_authors: [] }));
      const minimal = planAdoption({ repoRoot: repo, mode: "minimal" });
      const minimalPolicy = minimal.operations.find(op => op.path === ".ai/harness/policy.json");
      if (!minimalPolicy || minimalPolicy.kind !== "writeFile") throw new Error("policy operation missing");
      expect(JSON.parse(minimalPolicy.content)).not.toHaveProperty("version");
      expect(minimal.warnings.map(warning => warning.message)).toContain("Removed policy keys that no reader uses: version");
      // A schema section stays when the removal empties it.
      writeFileSync(join(repo, ".ai/harness/policy.json"), JSON.stringify({ worktree_strategy: { merge_back: { requires_clean_check: true } }, publication: { obsolete: true } }));
      const emptied = planAdoption({ repoRoot: repo, mode: "minimal" });
      const emptiedPolicy = emptied.operations.find(op => op.path === ".ai/harness/policy.json");
      if (!emptiedPolicy || emptiedPolicy.kind !== "writeFile") throw new Error("policy operation missing");
      expect(JSON.parse(emptiedPolicy.content)).toMatchObject({ worktree_strategy: { merge_back: {} }, publication: {} });
      expect(JSON.parse(emptiedPolicy.content).publication).toEqual({});
      expect(emptied.warnings.map(warning => warning.message)).toContain("Removed policy keys that no reader uses: publication.obsolete, worktree_strategy.merge_back.requires_clean_check");
    } finally { cleanup(repo); }
  });

  test("rh init writes only policy, the registry and the ignore block", () => {
    const repo = tempRepo();
    try {
      const plan = planAdoption({ repoRoot: repo, mode: "standard" });
      expect(plan.operations.some((operation) => operation.path === ".ai/harness/policy.json")).toBe(true);
      const policyOperation = plan.operations.find((operation) => operation.path === ".ai/harness/policy.json");
      if (!policyOperation || policyOperation.kind !== "writeFile") {
        throw new Error("expected a writeFile operation for .ai/harness/policy.json");
      }
      const generatedPolicy = JSON.parse(policyOperation.content);
      expect(Object.keys(generatedPolicy)).toEqual(["context", "worktree_strategy", "documentation", "internal_pr_authors"]);
      expect(generatedPolicy.context).toEqual({ capability_source: "registry" });
      expect(Object.keys(generatedPolicy.worktree_strategy)).toEqual(["base_branch", "review_base", "merge_back"]);
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture" }));
      expect(planAdoption({ repoRoot: repo, mode: "standard" }).operations.map((operation) => `${operation.kind} ${operation.path}`)).toEqual([
        "writeFile .ai/harness/policy.json",
        "appendManagedBlock .gitignore",
        "writeFile .ai/context/capabilities.json",
      ]);
      expect(plan.operations.every((operation) => operation.rollback)).toBe(true);
      expect(plan.summary.requiresVerification).toBe(true);
    } finally {
      cleanup(repo);
    }
  });

  test("self-host source planning never schedules its canonical scripts for generated-runtime cleanup", () => {
    expect(isRepoHarnessSourceCheckout(ROOT)).toBe(true);
    const plan = planAdoption({ repoRoot: ROOT, mode: "standard" });
    expect(plan.summary.plannedTotal).toBe(0);
    expect(plan.operations).toEqual([]);
    expect(plan.warnings).toEqual([
      {
        code: "self-host-source-noop",
        message: "The repo-harness source checkout owns its workflow surfaces; downstream init is not applicable.",
        risk: "low",
      },
    ]);
  });

  test("source checkout detection requires the complete canonical package shape", () => {
    const repo = tempRepo();
    try {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo-harness" }));
      expect(isRepoHarnessSourceCheckout(repo)).toBe(false);
      // A checkout before the rh rename declares the same CLI entry under the repo-harness bin.
      for (const path of ["assets/workflow-contract.v1.json", "scripts/check-ci.sh", "src/cli/index.ts", "src/cli/hook-entry.ts", "src/effects/adoption/standard-plan.ts"]) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), "");
      }
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo-harness", bin: { "repo-harness": "src/cli/index.ts", "repo-harness-hook": "dist/hook-entry.js" } }));
      expect(isRepoHarnessSourceCheckout(repo)).toBe(true);
    } finally {
      cleanup(repo);
    }
  });

  test("standard apply leaves an empty repository with three workflow files and a recoverable transaction", () => {
    const repo = tempRepo();
    try {
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), LEDGER);

      expect(apply.ok).toBe(true);
      expect(JSON.parse(readFileSync(join(repo, '.ai/harness/policy.json'), 'utf8')).agent_runtime).toBeUndefined();
      expect(apply.restore).toBe(`rh config restore --repo ${shellQuote(realpathSync(repo))}`);
      expect(readdirSync(repo).sort()).toEqual([".ai", ".git", ".gitignore"]);
      expect(readdirSync(join(repo, ".ai/harness")).sort()).toEqual(["backups", "policy.json"]);
      expect(readdirSync(join(repo, ".ai/context"))).toEqual(["capabilities.json"]);
      expect(planAdoption({ repoRoot: repo }).summary.plannedTotal).toBe(0);
      // The evidence rule lives in the user-level runtime-state block, not the tracked block.
      expect(readFileSync(join(ROOT, "assets/templates/runtime-state.gitignore"), "utf-8")).toContain(".ai/harness/evidence/");
      expect(readFileSync(join(repo, ".gitignore"), "utf-8")).not.toContain(".ai/harness/evidence/");
      // The run keeps no manifest or copy in the checkout: its directory goes at commit.
      expect(readdirSync(join(repo, ".ai/harness/backups/fs-transaction")).filter((name) => name !== ".gitignore")).toEqual([]);
    } finally {
      cleanup(repo);
    }
  });

  test("init replaces only a balanced ignore block and restore copies later edits", () => {
    const repo = realpathSync(tempRepo());
    const env = { ...process.env, HOME: tempDir() };
    try {
      const path = join(repo, ".gitignore");
      const paths = repositoryConfigPaths(env, resolveHostConfigRepository(repo));
      const prefix = "private\\ \r\n", suffix = "\r\noutside\\ ";
      const original = prefix + "# BEGIN: repo-harness generated-runtime\r\nnode_modules/\r\nmy-rule/\r\n# END: repo-harness generated-runtime" + suffix;
      writeFileSync(path, original);
      const userPackage = '{"scripts":{"check":"mine"}}\n';
      writeFileSync(join(repo, "package.json"), userPackage);
      writeFileSync(join(repo, "CLAUDE.md"), "User guide\n");
      const run = (apply: boolean) => {
        const options = { repo, mode: "standard" as const, env };
        return (apply ? runAdoptionApply(options) : runAdoptionPlan(options)).output;
      };
      expect(run(false)).toContain("would replace edited repo-harness generated-runtime");
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(existsSync(paths.ledger)).toBe(false);
      const output = run(true);
      expect(output.split("replaced-edited:")).toHaveLength(2);
      expect(output).toContain('removed ignore lines: "my-rule/"');
      const copy = vaultPath(paths, readLedger(paths).recovery[0]!.sha256);
      expect(output).toContain(copy);
      expect(readFileSync(copy, "utf8")).toBe(original);
      const expected = prefix + "# BEGIN: repo-harness generated-runtime\r\n" +
        readFileSync(join(ROOT, "assets/templates/runtime.gitignore"), "utf8").trimEnd().replace(/\r?\n/g, "\r\n") +
        "\r\n# END: repo-harness generated-runtime" + suffix;
      expect(readFileSync(path, "utf8")).toBe(expected);
      const inode = statSync(path).ino;
      expect(run(true)).not.toContain("replaced-edited:");
      expect(statSync(path).ino).toBe(inode);
      expect(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).scripts.check).toBe("mine");
      expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toBe("User guide\n");
      const edited = expected.replace("node_modules/", "mine-again/");
      writeFileSync(path, edited);
      const restore = (dryRun: boolean) => runConfigRestore(env, path, { repo, dryRun });
      expect(restore(true).lines.join("\n")).toContain("would remove edited repo-harness generated-runtime");
      expect(readFileSync(path, "utf8")).toBe(edited);
      expect(readLedger(paths).recovery).toHaveLength(1);
      const result = restore(false);
      expect(result.exitCode, result.lines.join("\n")).toBe(0);
      expect(result.lines.join("\n")).toContain('removed ignore lines: "mine-again/"');
      expect(readFileSync(vaultPath(paths, readLedger(paths).recovery[1]!.sha256), "utf8")).toBe(edited);
      expect(readFileSync(path, "utf8")).toBe(prefix + "outside\\ ");
    } finally { cleanup(repo); cleanup(env.HOME); }
  });

  test("init refresh never seeds or removes docs/architecture/index.md and keeps a user copy", () => {
    const repo = tempRepo();
    try {
      expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), LEDGER).ok).toBe(true);
      expect(existsSync(join(repo, "docs/architecture/index.md"))).toBe(false);
      // A refresh on the adopted repository adds no placeholder either.
      expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), LEDGER).ok).toBe(true);
      expect(existsSync(join(repo, "docs/architecture/index.md"))).toBe(false);
      // An existing copy belongs to the repository: no plan operation touches it.
      mkdirSync(join(repo, "docs/architecture"), { recursive: true });
      writeFileSync(join(repo, "docs/architecture/index.md"), "# Architecture Index\n\nTeam copy.\n");
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      expect(plan.operations.some((operation) => operation.path === "docs/architecture/index.md")).toBe(false);
      expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
      expect(readFileSync(join(repo, "docs/architecture/index.md"), "utf8")).toBe("# Architecture Index\n\nTeam copy.\n");
    } finally { cleanup(repo); }
  });

  test("init refresh moves the retired runtime ignore rules to the exclude file and lists their files as leftovers", () => {
    const repo = tempRepo();
    const home = tempDir();
    const env = cleanGitEnv(home);
    try {
      expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
      // Rules that older managed blocks held and later releases retired (#1307, #4059).
      const oldRules = [".claude/.session-id", ".claude/.trace.jsonl", ".codegraph/", ".claude/.codegraph-state/", ".ai/harness/handoff/current.md",
        ".ai/harness/handoff/resume.md", ".ai/harness/active-plan", ".ai/harness/sprint/", ".claude/.active-plan", ".claude/.plan-state/", "tasks/current.md"];
      const retired = [".claude/.session-id", ".claude/.trace.jsonl", ".codegraph/codegraph.db", ".claude/.codegraph-state/index.used",
        ".ai/harness/handoff/current.md", ".ai/harness/handoff/resume.md",
        ".ai/harness/active-plan", ".ai/harness/sprint/s1.md", ".claude/.active-plan", ".claude/.plan-state/plan.json", "tasks/current.md"];
      for (const path of retired) {
        mkdirSync(join(repo, dirname(path)), { recursive: true });
        writeFileSync(join(repo, path), "old runtime state\n");
      }
      // The block as v0.38.0 rendered it: the released base block and a retired-rule section.
      const releasedRetired = [
        "",
        "# Retired runtime state that still exists; rh upgrade lists these files",
        ...RETIRED_RUNTIME_IGNORE_RULES.filter((rule) => ![".codegraph/", ".claude/.codegraph-state/", "tasks/.current.md.tmp.*"].includes(rule)),
      ];
      const end = "\n# END: repo-harness generated-runtime";
      writeFileSync(join(repo, ".gitignore"), RELEASED_PROJECT[".gitignore"]!.replace(end, `\n${releasedRetired.join("\n")}${end}`));
      const untracked = () => spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", ...retired], { cwd: repo, env, encoding: "utf8" }).stdout;
      const refresh = () => expect(runAdoptionApply({ repo, mode: "standard", explicitRepo: true, env }).report.ok).toBe(true);

      refresh();
      expect(untracked()).toBe("");
      expect(readFileSync(join(repo, ".gitignore"), "utf-8")).toBe(`${CURRENT_IGNORE_BLOCK}\n`);
      const excluded = readFileSync(join(repo, ".git/info/exclude"), "utf-8").split("\n");
      for (const rule of oldRules) expect(excluded).toContain(rule);
      const leftovers = planLegacyLeftovers({ scope: "project", cwd: repo, home: join(repo, "no-home"), packageRoot: ROOT, installOwnership: () => () => null }).items;
      for (const path of retired) {
        expect(leftovers.find((item) => item.path === join(repo, path))).toEqual(expect.objectContaining({ action: "report", ownership: "unowned" }));
      }
      expect(leftovers.filter((item) => item.retiredBy === "retired-runtime-ignore-rule")).toHaveLength(retired.length);

      // The basename-only retired directory rule (.codegraph/) also covers nested directories,
      // and the inventory never follows a link outside the repository.
      const externalDir = tempDir();
      try {
        mkdirSync(join(externalDir, ".codegraph"), { recursive: true });
        writeFileSync(join(externalDir, ".codegraph/external.db"), "external\n");
        mkdirSync(join(repo, "packages/sub/.codegraph"), { recursive: true });
        writeFileSync(join(repo, "packages/sub/.codegraph/codegraph.db"), "nested runtime state\n");
        symlinkSync(externalDir, join(repo, "packages/linked-outside"));

        refresh();
        const nestedStatus = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "packages/sub/.codegraph/codegraph.db"], { cwd: repo, env, encoding: "utf8" }).stdout;
        expect(nestedStatus).toBe("");
        const nestedLeftovers = planLegacyLeftovers({ scope: "project", cwd: repo, home: join(repo, "no-home"), packageRoot: ROOT, installOwnership: () => () => null }).items;
        expect(nestedLeftovers.find((item) => item.path === join(repo, "packages/sub/.codegraph/codegraph.db"))).toEqual(
          expect.objectContaining({ action: "report", ownership: "unowned", retiredBy: "retired-runtime-ignore-rule" }),
        );
        expect(nestedLeftovers.some((item) => item.path.includes("external.db"))).toBe(false);
      } finally {
        cleanup(externalDir);
      }
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  });

  test("old exact tracked and untracked placeholders retire in the active checkout without touching others", () => {
    const repo = tempRepo();
    const home = tempDir();
    const linked = join(home, "clean-worktree");
    const env = cleanGitEnv(home);
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env, encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
    };
    const placeholders = [".ai/harness/runs/.gitkeep", ".ai/harness/worktrees/.gitkeep"];
    const planned = (repoRoot: string) => planAdoption({ repoRoot, mode: "standard", env }).operations
      .filter((operation) => operation.status === "planned").map((operation) => [operation.kind, operation.path]);
    try {
      expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true, env }), { record: "commit", env }).ok).toBe(true);
      // A tracked file that init must restore, so both checkouts have a refresh to plan.
      rmSync(join(repo, ".ai/context/capabilities.json"));
      git("add", "-A");
      git("commit", "-q", "-m", "adopt");
      git("worktree", "add", "-q", "--detach", linked);
      writeTree(repo, { ".claude/.codegraph-state/x.used": "state\n", ...Object.fromEntries(placeholders.map((path) => [path, RELEASED_PROJECT[path]!])) });

      const expected = [["writeFile", ".ai/context/capabilities.json"],
        ...placeholders.flatMap(path => [["gitUntrack", path], ["remove", path]])];
      expect(planned(repo)).toEqual(expected);
      expect(planned(linked)).toEqual([["writeFile", ".ai/context/capabilities.json"]]);
      const leftovers = planLegacyLeftovers({ scope: "project", cwd: repo, home, packageRoot: ROOT, installOwnership: () => () => null }).items;
      for (const path of placeholders) expect(leftovers.find((item) => item.path === join(repo, path))?.action).toBe("remove");

      git("add", "-f", "--", ...placeholders);
      expect(planned(repo)).toEqual(expected);
      expect(planAdoption({ repoRoot: repo, mode: "standard", env }).warnings.some(warning => warning.code === "historical-content-review" && placeholders.some(path => warning.message.includes(path)))).toBe(false);
      // rh run from a Git hook inherits GIT_DIR; the plan still reads the index of its own repository.
      const other = tempRepo();
      const inherited = process.env.GIT_DIR;
      process.env.GIT_DIR = join(other, ".git");
      try { expect(planned(repo)).toEqual(expected); }
      finally {
        if (inherited === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = inherited;
        cleanup(other);
      }
      // Stage a customization, then put the exact obsolete bytes back in the worktree.
      const staged = placeholders[1]!;
      writeFileSync(join(repo, staged), "user staged note\n");
      git("add", "-f", "--", staged);
      writeFileSync(join(repo, staged), RELEASED_PROJECT[staged]!);
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true, env });
      const applied = applyAdoptionPlan(plan, { record: "ledger", env });
      expect(applied.ok).toBe(true);
      expect(existsSync(join(repo, placeholders[0]!))).toBe(false);
      expect(existsSync(join(repo, staged))).toBe(true);
      const index = spawnSync("git", ["show", `:${staged}`], { cwd: repo, env, encoding: "utf8" });
      expect(index.stdout).toBe("user staged note\n");
      expect(planAdoption({ repoRoot: repo, mode: "standard", env }).operations.some(op => op.path === placeholders[0])).toBe(false);
      // A mode-only staged edit is also user data, even with matching bytes.
      const modeOnly = ".ai/harness/security/.gitkeep";
      writeTree(repo, { [modeOnly]: "" });
      git("add", "-f", "--", modeOnly);
      git("update-index", "--chmod=+x", "--", modeOnly);
      const untracked = ".ai/harness/planning/.gitkeep";
      writeTree(repo, { [untracked]: "" });
      const next = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true, env }), { record: "ledger", env });
      expect(next.ok).toBe(true);
      expect(existsSync(join(repo, untracked))).toBe(false);
      expect(existsSync(join(repo, modeOnly))).toBe(true);
      const modeIndex = spawnSync("git", ["ls-files", "--stage", "--", modeOnly], { cwd: repo, env, encoding: "utf8" });
      expect(modeIndex.stdout).toContain("100755 ");
      expect(existsSync(join(repo, staged))).toBe(true);
      expect(planAdoption({ repoRoot: repo, mode: "standard", env }).operations.some(op => op.path === untracked)).toBe(false);
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  });

  test("init covers a dropped ignore rule in the exclude file first, and stop when they cannot", () => {
    const end = "\n# END: repo-harness generated-runtime";
    const released = RELEASED_PROJECT[".gitignore"]!.replace(end, `\n\n# Retired runtime state that still exists; rh upgrade lists these files\ntasks/current.md${end}`);
    const init = (repo: string, env: NodeJS.ProcessEnv) => runAdoptionApply({ repo, mode: "standard", explicitRepo: true, env }).report.errors?.[0]?.message;
    for (const refresh of [init]) {
      for (const refused of [false, true]) {
        const repo = tempRepo();
        const home = tempDir();
        const env = cleanGitEnv(home);
        const exclude = join(repo, ".git/info/exclude");
        try {
          writeTree(repo, { ".gitignore": released, "tasks/current.md": "old state\n" });
          const user = "# user\nmine\\ \n";
          if (refused) { rmSync(exclude); writeFileSync(join(home, "shared"), user); symlinkSync(join(home, "shared"), exclude); }
          else writeFileSync(exclude, user);

          const error = refresh(repo, env);
          if (refused) expect(error).toContain(`${realpathSync(join(repo, ".git/info"))}/exclude is a link`);
          else expect(error).toBeUndefined();
          expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe(refused ? released : `${CURRENT_IGNORE_BLOCK}\n`);
          expect(readFileSync(exclude, "utf8").startsWith(user)).toBe(true);
          expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "tasks"], { cwd: repo, env, encoding: "utf8" }).stdout).toBe("");
        } finally {
          cleanup(repo);
          cleanup(home);
        }
      }
    }
  });

  test("a .gitignore that is not UTF-8 needs no write when its block is current, and the preview refuses what apply refuses", () => {
    const repo = tempRepo();
    const home = tempDir();
    const opts = { repo, mode: "standard" as const, explicitRepo: true, env: cleanGitEnv(home) };
    const path = join(repo, ".gitignore");
    const comment = Buffer.from("# caf\xe9\n", "latin1");
    try {
      const current = Buffer.concat([comment, Buffer.from(`${CURRENT_IGNORE_BLOCK}\n`)]);
      writeFileSync(path, current);
      expect(runAdoptionPlan(opts).exitCode).toBe(0);
      const applied = runAdoptionApply(opts);
      expect(applied.exitCode, applied.output).toBe(0);
      expect(readFileSync(path).equals(current)).toBe(true);

      writeFileSync(path, comment);
      for (const run of [runAdoptionPlan, runAdoptionApply]) {
        const refused = run(opts);
        expect(refused.exitCode, refused.output).not.toBe(0);
        expect(refused.output).toContain("not UTF-8 text");
        expect(readFileSync(path).equals(comment)).toBe(true);
      }
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  });

  test("minimal and standard init preserve existing contract artifacts without generating them", () => {
    for (const mode of ["minimal", "standard"] as const) {
      const repo = tempRepo();
      try {
        expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode, apply: true }), LEDGER).ok).toBe(true);
        expect(existsSync(join(repo, "tasks/contracts"))).toBe(false);
        expect(existsSync(join(repo, ".claude/templates/contract.template.md"))).toBe(false);
        mkdirSync(join(repo, "tasks/contracts"), { recursive: true });
        mkdirSync(join(repo, ".claude/templates"), { recursive: true });
        writeFileSync(join(repo, "tasks/contracts/history.contract.md"), "# Historical contract\n");
        writeFileSync(join(repo, ".claude/templates/contract.template.md"), "# Local contract template\n");
        expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode, apply: true }), LEDGER).ok).toBe(true);
        expect(readFileSync(join(repo, "tasks/contracts/history.contract.md"), "utf8")).toBe("# Historical contract\n");
        expect(readFileSync(join(repo, ".claude/templates/contract.template.md"), "utf8")).toBe("# Local contract template\n");
      } finally { cleanup(repo); }
    }
  });

  test.each([
    '{"name":"publishable"}',
    '{\r\n\t"private": false, "scripts": { "check:task-workflow": "bun run custom-workflow.ts" }\r\n}\r\n',
    '{"private":true,"scripts":{"check:context-files":"rh run check-context-files","check:deploy-sql":"bash my-sql-check.sh","sync:brain":"local"}}\n',
  ])("init preserves package bytes and never plans a script or private change (%#)", (bytes) => {
    const repo = tempRepo();
    try {
      writeFileSync(join(repo, "package.json"), bytes);
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      expect(plan.operations.some(operation => operation.path === "package.json")).toBe(false);
      expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
      expect(readFileSync(join(repo, "package.json"), "utf8")).toBe(bytes);
    } finally { cleanup(repo); }
  });

  test("init preserves unchanged files of an older release and leaves host hook files; rh config restore --repo takes back what init wrote", () => {
    const repo = tempRepo();
    const home = tempDir();
    try {
      const [retired, modified] = [".ai/harness/runs/.gitkeep", RETIRED_FILE];
      const hooks = { "UserPromptSubmit": [{ hooks: [{ type: "command", command: 'bash "$repo/.ai/hooks/run-hook.sh" prompt-guard.sh' }] }] };
      const kept = { [modified]: `${RELEASED_PROJECT[modified]}owner modification\n`, ".claude/settings.json": JSON.stringify({ hooks }) };
      writeTree(repo, { [retired]: RELEASED_PROJECT[retired]!, ...kept });
      expect(spawnSync("git", ["add", "-f", "--", retired], { cwd: repo }).status).toBe(0);
      const env = { HOME: home };
      const init = runAdoptionApply({ repo, mode: "standard", explicitRepo: true, env }).report;
      expect(init.ok, JSON.stringify(init.errors)).toBe(true);
      expect(renderApplyReport(init)).toContain(`[init] warning(medium): Preserving ${modified}: `);
      expect(existsSync(join(repo, retired))).toBe(false);
      for (const [path, bytes] of Object.entries(kept)) expect(readFileSync(join(repo, path), "utf8")).toBe(bytes);
      expect(readdirSync(join(home, ".repo-harness/config/repos"))).toHaveLength(1);

      expect(runConfigRestore(env, join(repo, modified), { repo }).lines).toEqual([`[config] rh records no repository file at ${join(repo, modified)}`]);
      // The dry run lists what the apply reverts, created directories included (P6).
      const preview = runConfigRestore(env, undefined, { repo, dryRun: true });
      expect(preview.lines).toContain(`[note] ${join(realpathSync(repo), ".ai/context")}: rh created this directory; it goes when it is empty`);
      const restore = runConfigRestore(env, undefined, { repo });
      expect(restore.exitCode, restore.lines.join("\n")).toBe(0);
      expect(restore.lines.slice(0, -1)).toEqual(preview.lines.slice(0, -1));
      expect(existsSync(join(repo, ".ai/context"))).toBe(false);
      // Without a record in this worktree, a restore stops with a named error and writes nothing.
      expect(runConfigRestore(env, undefined, { repo }).lines).toEqual([`[config] rh records no repository file in ${realpathSync(repo)}`]);
      const other = tempRepo();
      try {
        expect(runConfigRestore(env, undefined, { repo: other })).toMatchObject({ exitCode: 2, json: { error: `rh records no repository file for ${realpathSync(other)}` } });
      } finally { cleanup(other); }

      // Restore takes back only what init wrote; older files are unchanged.
      expect(existsSync(join(repo, ".ai/harness/policy.json"))).toBe(false);
      expect(existsSync(join(repo, retired))).toBe(false);
      for (const [path, bytes] of Object.entries(kept)) expect(readFileSync(join(repo, path), "utf8")).toBe(bytes);
      expect(stagedBackupPaths(repo)).toEqual([]);
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  }, 30_000);

  test("planner leaves user-authored plans, legacy workflow documents and PRDs untouched", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, "docs", "prds"), { recursive: true });
      mkdirSync(join(repo, "plans"), { recursive: true });
      mkdirSync(join(repo, "tasks", "sprints"), { recursive: true });
      mkdirSync(join(repo, "_ops", "scripts"), { recursive: true });
      mkdirSync(join(repo, "scripts"), { recursive: true });
      const userFiles: Record<string, string> = {
        "docs/plan.md": "# Old plan\n",
        "docs/TODO.md": "# Old todo\n",
        "docs/prds/example.prd.md": "# PRD: Example\n",
        "plans/plan-20260101-user.md": "# User plan\n",
        "tasks/sprints/release.sprint.md": "# Sprint: Release\n",
        "_ops/scripts/deploy.sh": "#!/bin/bash\n",
        "scripts/app-owned.sh": "#!/bin/bash\necho app\n",
      };
      for (const [path, bytes] of Object.entries(userFiles)) writeFileSync(join(repo, path), bytes);

      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), LEDGER);
      expect(apply.ok).toBe(true);
      for (const [path, bytes] of Object.entries(userFiles)) expect(readFileSync(join(repo, path), "utf-8")).toBe(bytes);
      expect(existsSync(join(repo, "plans", "archive"))).toBe(false);
      expect(existsSync(join(repo, "tasks", "archive"))).toBe(false);
      expect(existsSync(join(repo, "docs", "plan.md.migrated.bak"))).toBe(false);
      expect(existsSync(join(repo, "deploy", "scripts", "deploy.sh"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test("init retires exact obsolete .ai seeds but keeps other historical copies and every modified file", () => {
    const repo = tempRepo();
    const write = (path: string, content: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const commitAll = () => {
      for (const args of [["add", "-A", "-f"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]]) {
        expect(spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: repo }).status).toBe(0);
      }
    };
    try {
      // A Windows checkout of a released stub has CRLF line endings; it is still a released stub.
      const stub = (docId: string) => `<!-- repo-harness: reference-config-stub v1 -->
# repo-harness Reference: ${docId}

> **Runtime Docs**: user-level repo-harness reference
> **Doc ID**: ${docId}
> **Source Command**: \`rh docs path ${docId}\`

This repo keeps workflow facts and runtime artifacts locally under \`.ai/\`.
Use \`rh docs show ${docId}\` for the full generic runtime guide.
`;
      write("docs/reference-configs/design-options.md", stub("design-options").replaceAll("\n", "\r\n"));
      const map = { version: 1, root_context_files: ["CLAUDE.md", "AGENTS.md"], discoverable_contexts: [
        { path: "src/AGENTS.md", purpose: "capability-contract", char_budget: 4000 },
        { path: "tasks/workstreams/**/*.md", purpose: "capability-workstream", char_budget: 1200 },
        { path: "docs/reference-configs/*.md", purpose: "deep-doc", char_budget: 900 },
      ], budgets: { root_total_chars: 12000, per_discoverable_file_chars: 1200 } };
      const generatedMap = `${JSON.stringify({ version: 1, root_context_files: ["CLAUDE.md", "AGENTS.md", "docs/spec.md", ".ai/context/capabilities.json", ".ai/harness/policy.json"], discoverable_contexts: [] }, null, 2)}\n`;
      write(".ai/context/context-map.json", generatedMap);
      write(".ai/harness/runs/.gitkeep", "");
      const kept = {
        // A stub marker alone is no proof.
        "docs/reference-configs/external-tooling.md": `${stub("external-tooling")}My notes.\n`,
        "docs/reference-configs/harness-overview.md": "# Local Operations Guide\n",
        "deploy/README.md": "# How this team deploys\n",
        "tasks/lessons.md": "# Lessons\n\n- Our own lesson.\n",
        "deploy/sql/.gitkeep": "keep: migrations land here\n",
      };
      for (const [path, content] of Object.entries(kept)) write(path, content);
      commitAll();
      // A nested checkout is another repository: equal bytes do not make its files rh files.
      expect(spawnSync("git", ["init", "-q", join(repo, "deploy/env")]).status).toBe(0);
      expect(spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "nested"], { cwd: join(repo, "deploy/env") }).status).toBe(0);
      write("deploy/env/.gitkeep", "");
      // Bytes that Git does not hold have no copy to restore from.
      write(".ai/context/capability-source-map.json", '{"version":1,"capabilities":{}}\n');

      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      const removed = () => plan.operations.filter((operation) => operation.kind === "remove").map((operation) => operation.path).sort();
      expect(removed()).toEqual([".ai/context/context-map.json", ".ai/harness/runs/.gitkeep"]);
      expect(plan.warnings.some(warning => warning.message.includes(".ai/context/context-map.json"))).toBe(false);
      expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
      expect(existsSync(join(repo, ".ai/context/context-map.json"))).toBe(false);
      expect(existsSync(join(repo, ".ai/harness/runs/.gitkeep"))).toBe(false);
      expect(readFileSync(join(repo, "docs/reference-configs/design-options.md"), "utf8")).toBe(stub("design-options").replaceAll("\n", "\r\n"));
      for (const [path, content] of Object.entries(kept)) expect(readFileSync(join(repo, path), "utf8")).toBe(content);
      expect(existsSync(join(repo, ".ai/context/capability-source-map.json"))).toBe(true);
      expect(existsSync(join(repo, "deploy/env/.gitkeep"))).toBe(true);

      // One hand-written entry, key or value keeps the whole file, and the plan reports it.
      const [entry] = map.discoverable_contexts;
      for (const [path, content] of [
        [".ai/context/context-map.json", map],
        [".ai/context/context-map.json", { ...map, budgets: { ...map.budgets, root_total_chars: 99999 } }],
        [".ai/context/context-map.json", { ...map, discoverable_contexts: [{ ...entry, char_budget: 12345 }] }],
        [".ai/context/context-map.json", { ...JSON.parse(generatedMap), version: 2 }],
        [".ai/context/context-map.json", { ...map, discoverable_contexts: [{ ...entry, purpose: "team-runbook" }] }],
        [".ai/context/context-map.json", { ...map, discoverable_contexts: [{ ...entry, owner_note: "ask Kim" }] }],
        [".ai/context/context-map.json", { ...map, discoverable_contexts: [{ ...entry, path: "docs/team-runbook.md", purpose: "deep-doc" }] }],
        [".ai/context/context-map.json", { ...map, budgets: { ...map.budgets, team_chars: 1 } }],
        [".ai/context/context-map.json", { ...map, root_context_files: ["CLAUDE.md", "docs/team-rules.md"] }],
        [".ai/context/context-map.json", { ...map, owner_notes: "keep" }],
      ] as const) {
        write(path, `${JSON.stringify(content, null, 2)}\n`);
        commitAll();
        const leftovers = planLegacyLeftovers({ scope: "project", cwd: repo, home: repo, packageRoot: ROOT, installOwnership: () => () => null }).items;
        expect(leftovers.filter((item) => item.path === join(repo, path)).map((item) => item.action), JSON.stringify(content)).toEqual(["report"]);
      }
    } finally {
      cleanup(repo);
    }
  });

  test.each(["clean", "staged-removal", "staged-edit"])("init retires only the three exact committed obsolete .ai seeds: %s", (state) => {
    const repo = tempRepo();
    const seeds = {
      ".ai/context/context-map.json": RELEASED_PROJECT[".ai/context/context-map.json"]!,
      ".ai/context/capability-source-map.json": RELEASED_PROJECT[".ai/context/capability-source-map.json"]!,
      ".ai/harness/brain-manifest.json": `${JSON.stringify({
        version: 1, project: basename(repo), mode: "repo-contract-external-knowledge",
        default_brain_path: "brain/<project>/*",
        rules: [
          "repo-local contracts, hooks, scripts, checks, and evidence remain authoritative",
          "default brain stores long-lived explanations, runbooks, decisions, references, and patterns",
        ], entries: [],
      }, null, 2)}\n`,
    };
    const paths = Object.keys(seeds).sort();
    const staged = ".ai/context/capability-source-map.json";
    const git = (...args: string[]) => spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8" });
    try {
      for (const [path, text] of Object.entries(seeds)) {
        mkdirSync(join(repo, dirname(path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      expect(git("add", "-f", ...paths).status).toBe(0);
      expect(git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "old seeds").status).toBe(0);
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      const removed = plan.operations.filter(op => op.kind === "remove").map(op => op.path).sort();
      expect(removed).toEqual(paths);
      // A user may deliberately keep a file untracked after the plan, or
      // stage an edit then restore its working bytes. Neither remains the
      // exact committed proof which authorized generated-seed retirement.
      if (state === "staged-removal") expect(git("rm", "--cached", "--", staged).status).toBe(0);
      if (state === "staged-edit") {
        writeFileSync(join(repo, staged), "user edit\n");
        expect(git("add", "--", staged).status).toBe(0);
        writeFileSync(join(repo, staged), seeds[staged]);
      }
      const applied = applyAdoptionPlan(plan, LEDGER);
      expect(applied.ok).toBe(true);
      if (state !== "clean") {
        expect(applied.results.filter(row => row.path === staged).every(row => row.status === "skipped")).toBe(true);
        expect(readFileSync(join(repo, staged), "utf8")).toBe(seeds[staged]);
        if (state === "staged-removal") expect(git("ls-files", "--", staged).stdout).toBe("");
        else expect(git("show", `:${staged}`).stdout).toBe("user edit\n");
      }
      for (const path of paths.filter(path => state === "clean" || path !== staged)) expect(existsSync(join(repo, path))).toBe(false);
      const repeat = planAdoption({ repoRoot: repo, mode: "standard" });
      expect(repeat.operations.some(op => op.kind === "remove" && paths.includes(op.path))).toBe(false);
    } finally { cleanup(repo); }
  });

  test("planner leaves custom files in retired generated-helper paths untouched", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, ".codex"), { recursive: true });
      writeFileSync(join(repo, "scripts", "check-deploy-sql-order.sh"), "#!/bin/bash\necho repo-harness custom\n");
      writeFileSync(join(repo, ".codex", "hooks.json"), '{"hooks":{"PostToolUse":"bash scripts/custom-hook.sh"}}\n');
      const plan = planAdoption({ repoRoot: repo, mode: "standard" });
      expect(plan.operations.some((operation) => operation.path === "scripts/check-deploy-sql-order.sh")).toBe(false);
      expect(plan.operations.some((operation) => operation.path === ".codex/hooks.json")).toBe(false);
      expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
      expect(readFileSync(join(repo, ".codex", "hooks.json"), "utf-8")).toContain("custom-hook.sh");
    } finally {
      cleanup(repo);
    }
  });

  for (const mode of ["minimal", "standard"] as const) {
    test(`${mode} adoption leaves existing todo files and archives unchanged`, () => {
      const repo = tempRepo();
      try {
        mkdirSync(join(repo, "tasks", "archive"), { recursive: true });
        writeFileSync(join(repo, "tasks", "todos.md"), "# Old Todos\n");
        writeFileSync(join(repo, "tasks", "todo.md"), "# Old Todo\n");
        writeFileSync(join(repo, "tasks", "archive", "legacy-tasks-todo.md"), "# User archive\n");
        expect(applyAdoptionPlan(planAdoption({ repoRoot: repo, mode, apply: true }), LEDGER).ok).toBe(true);
        expect(readFileSync(join(repo, "tasks", "todos.md"), "utf-8")).toBe("# Old Todos\n");
        expect(readFileSync(join(repo, "tasks", "todo.md"), "utf-8")).toBe("# Old Todo\n");
        expect(readFileSync(join(repo, "tasks", "archive", "legacy-tasks-todo.md"), "utf-8")).toBe("# User archive\n");
      } finally {
        cleanup(repo);
      }
    });
  }

  test("legacy planning documents are no longer imported or rearchived", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, "docs", "researches"), { recursive: true });
      mkdirSync(join(repo, "tasks"), { recursive: true });
      writeFileSync(join(repo, "docs", "TODO.md"), "# Legacy todo\n");
      writeFileSync(join(repo, "tasks", "research.md"), "# Legacy research\n");
      writeFileSync(join(repo, "docs", "researches", "legacy-research-notes.md"), "# User research\n");
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "standard", apply: true }), LEDGER);
      expect(apply.ok).toBe(true);
      expect(readFileSync(join(repo, "docs", "TODO.md"), "utf-8")).toBe("# Legacy todo\n");
      expect(readFileSync(join(repo, "tasks", "research.md"), "utf-8")).toBe("# Legacy research\n");
      expect(readFileSync(join(repo, "docs", "researches", "legacy-research-notes.md"), "utf-8")).toBe("# User research\n");
      expect(existsSync(join(repo, "tasks", "archive"))).toBe(false);
      expect(existsSync(join(repo, "plans"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test("atomic replacements preserve an existing private file mode", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, ".ai", "harness"), { recursive: true });
      const target = join(repo, ".ai", "harness", "policy.json");
      writeFileSync(target, "{}\n", { mode: 0o600 });
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "minimal", apply: true }), LEDGER);
      expect(apply.ok).toBe(true);
      expect(statSync(target).mode & 0o777).toBe(0o600);
      // The repository ledger keeps the replaced file; the restore puts it back with its mode.
      expect(runConfigRestore(LEDGER.env, target, { repo }).exitCode).toBe(0);
      expect([readFileSync(target, "utf8"), statSync(target).mode & 0o777]).toEqual(["{}\n", 0o600]);
    } finally {
      cleanup(repo);
    }
  });

  test("adoption repairs a marker-only repository, preserves its existing marker and stays undoable", () => {
    const repo = tempRepo();
    try {
      const legacy = RELEASED_PROJECT[".ai/harness/workflow-contract.json"]!;
      mkdirSync(join(repo, ".ai", "harness"), { recursive: true });
      const marker = join(repo, ".ai/harness/workflow-contract.json");
      const policy = join(repo, ".ai/harness/policy.json");
      writeFileSync(marker, legacy);
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "minimal", apply: true }), LEDGER);
      expect(apply.ok).toBe(true);
      // Keep the existing marker; only the new policy is authoritative for supported hooks.
      expect([readFileSync(marker, "utf8") === legacy, existsSync(policy)]).toEqual([true, true]);
      // The run directory ignores itself before its first entry, with no exclude block and no user-level Git ignore (#3228).
      expect(stagedBackupPaths(repo)).toEqual([]);
      expect([statSync(join(repo, ".ai/harness/backups")).mode & 0o777, statSync(join(repo, ".ai/harness/backups/.gitignore")).mode & 0o777]).toEqual([0o700, 0o600]);
      const report = { protocol: 1, command: "init", repoRoot: repo, mode: "minimal", ok: true, plan: {} } as const;
      const restore = `rh config restore --repo ${shellQuote(realpathSync(repo))}`;
      expect(renderApplyReport({ ...report, apply })).toContain(`[init] undo: ${restore}\n`);
      const next = planAdoption({ repoRoot: repo, mode: "minimal", apply: true });
      expect(next.summary.plannedTotal).toBe(0);
      expect(renderApplyReport({ ...report, apply: applyAdoptionPlan(next, LEDGER) })).not.toContain("[init] undo:");
      expect(runConfigRestore(LEDGER.env, policy, { repo }).exitCode).toBe(0);
      expect(existsSync(policy)).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test.each([false, true])("init and reinit never generate or remove a former marker (existing=%s)", (existing) => {
    const repo = realpathSync(tempRepo());
    const home = tempDir();
    const env = cleanGitEnv(home);
    try {
      const marker = join(repo, ".ai/harness/workflow-contract.json");
      const legacy = RELEASED_PROJECT[".ai/harness/workflow-contract.json"]!;
      if (existing) {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, legacy);
      }
      const options = { repo, mode: "minimal" as const, explicitRepo: true, env };
      expect(runAdoptionApply(options).report.ok).toBe(true);
      const policy = join(repo, ".ai/harness/policy.json");
      const content = readFileSync(policy, "utf8");
      expect(existsSync(marker)).toBe(existing);
      expect(runAdoptionApply(options).report.ok).toBe(true);
      expect(readFileSync(policy, "utf8")).toBe(content);
      expect(existsSync(marker)).toBe(existing);
      if (existing) expect(readFileSync(marker, "utf8")).toBe(legacy);
      expect(planAdoption({ repoRoot: repo, mode: "minimal" }).summary.plannedTotal).toBe(0);
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  });

  test("self-host is rejected before the standard scaffold is created", () => {
    const repo = tempRepo();
    try {
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "self-host", apply: true }), LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.some((result) => result.id.includes("self-host-adoption-boundary-review") && result.status === "failed")).toBe(true);
      expect(existsSync(join(repo, "docs", "spec.md"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test("init writes only at a worktree root, and outside Git only new files (#2903)", () => {
    const repo = tempRepo();
    const plain = tempDir();
    try {
      // A Git subdirectory has no ledger of its own: the dry run and the apply refuse it and name the root.
      mkdirSync(join(repo, "sub"));
      const sub = { repo: join(repo, "sub"), mode: "minimal" as const, explicitRepo: true, env: process.env };
      const refusal = `rh init writes only at a worktree root. Run: rh init --repo ${realpathSync(repo)}`;
      expect(runAdoptionPlan(sub).output).toContain(refusal);
      expect(runAdoptionApply(sub).output).toContain(refusal);
      expect(readdirSync(join(repo, "sub"))).toEqual([]);
      // A root reached through a link records the real worktree paths.
      const link = join(plain, "link");
      symlinkSync(repo, link);
      expect(applyAdoptionPlan(planAdoption({ repoRoot: link, mode: "minimal", apply: true }), LEDGER).ok).toBe(true);
      rmSync(link);

      // Outside Git, a change to an existing file has no undo, so the plan stops before any write.
      writeFileSync(join(plain, ".gitignore"), "node_modules\n");
      const changed = applyAdoptionPlan(planAdoption({ repoRoot: plain, mode: "minimal", apply: true }), LEDGER);
      expect(changed.results.find((result) => result.id === "adoption-target")?.error).toContain(`Run git init in ${plain}`);
      expect(readdirSync(plain)).toEqual([".gitignore"]);
      rmSync(join(plain, ".gitignore"));
      const created = applyAdoptionPlan(planAdoption({ repoRoot: plain, mode: "minimal", apply: true }), LEDGER);
      expect([created.ok, created.restore]).toEqual([true, undefined]);
      expect(existsSync(join(plain, ".ai/harness/policy.json"))).toBe(true);
    } finally {
      cleanup(repo);
      cleanup(plain);
    }
  });

  test("apply refuses a target created after planning instead of overwriting it", () => {
    const repo = tempRepo();
    try {
      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      writeFileSync(join(repo, ".gitignore"), "# User-authored after planning\n");
      const apply = applyAdoptionPlan(plan, LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.find((result) => result.path === ".gitignore")?.error).toContain("created after planning");
      expect(readFileSync(join(repo, ".gitignore"), "utf-8")).toBe("# User-authored after planning\n");
    } finally {
      cleanup(repo);
    }
  });

  test("apply stops at the first failed operation and rolls back the applied ones from the repository ledger", () => {
    const repo = tempRepo();
    try {
      // Invalid UTF-8 bytes prove that backup and restore are byte-exact.
      const original = Buffer.concat([Buffer.from("original ✓ "), Buffer.from([0xff, 0xfe, 0x80, 0x00]), Buffer.from("\n")]);
      writeFileSync(join(repo, "existing.txt"), original);
      // The fourth write passes preflight, then fails because the third write turns its parent into a file.
      const plan = planWith(repo, [
        writeOperation("existing.txt", "replaced\n"),
        { id: "mkdir:created-dir", kind: "mkdir", path: "created-dir", reason: "test", risk: "low", status: "planned" },
        writeOperation("blocker", "file in the way\n"),
        writeOperation("blocker/nested.txt", "never written\n"),
        writeOperation("after.txt", "never written\n"),
      ]);
      const apply = applyAdoptionPlan(plan, LEDGER);

      expect(apply.ok).toBe(false);
      expect(apply.results.map((result) => result.status)).toEqual(["applied", "applied", "applied", "failed", "planned"]);
      expect(existsSync(join(repo, "after.txt"))).toBe(false);
      expect(apply.rollback?.ok).toBe(true);
      expect(readFileSync(join(repo, "existing.txt")).equals(original)).toBe(true);
      expect(existsSync(join(repo, "created-dir"))).toBe(false);
      expect(existsSync(join(repo, "blocker"))).toBe(false);
      // A clean rollback leaves no run directory, no bytes beside a target, no staged bytes and no record (#2903).
      expect(readdirSync(repo).filter((name) => name.startsWith("existing.txt."))).toEqual([]);
      expect(readdirSync(join(repo, ".ai/harness/backups/fs-transaction")).filter((name) => name !== ".gitignore")).toEqual([]);
      expect(stagedBackupPaths(repo)).toEqual([]);
      expect(runConfigRestore(LEDGER.env, undefined, { repo }).exitCode).toBe(2);

      const report = { protocol: 1, command: "init", repoRoot: repo, mode: "minimal", ok: false, plan: {} } as const;
      expect(renderApplyReport({ ...report, apply })).toContain("[init] rollback: complete - 3 rolled back, 0 failed\n");
      expect(renderApplyReport({ ...report, apply })).not.toContain("[init] backup:");
      const incomplete = renderApplyReport({
        ...report,
        apply: {
          ...apply,
          rollback: {
            ok: false,
            results: [{
              id: "writeFile:existing.txt", kind: "writeFile", path: "existing.txt", status: "failed", action: "restore_backup",
              error: "current file hash differs from transaction content hash",
            }],
          },
        },
      });
      expect(incomplete).toContain("[init] rollback: incomplete - 0 rolled back, 1 failed\n");
      expect(incomplete).toContain("[init] rollback failed: existing.txt (restore_backup) - current file hash differs from transaction content hash\n");
      expect(incomplete).toContain("[init] not restored: existing.txt\n");
    } finally {
      cleanup(repo);
    }
  });

  // Starts a process that takes the target lock, reports it, then runs whileHeld under the lock.
  async function holdTargetLock(target: string, whileHeld: string): Promise<ReturnType<typeof Bun.spawn>> {
    const holder = Bun.spawn([process.execPath, "-e", `
      const { writeFileSync, writeSync } = require("fs");
      const { withTargetLock } = require(${JSON.stringify(FS_TRANSACTION)});
      const target = ${JSON.stringify(target)};
      withTargetLock(target, () => {
        writeSync(1, "locked\\n");
        ${whileHeld}
      });
    `], { stdout: "pipe", stderr: "inherit" });
    const reader = (holder.stdout as ReadableStream<Uint8Array>).getReader();
    let output = "";
    while (!output.includes("locked")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`lock holder exited before locking: ${output}`);
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    return holder;
  }

  test("apply reclaims a target lock left by a SIGKILLed writer", async () => {
    const repo = tempRepo();
    try {
      const target = join(repo, "locked.txt");
      writeFileSync(target, "before\n");
      const holder = await holdTargetLock(target, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
      holder.kill("SIGKILL");
      await holder.exited;
      expect(existsSync(`${target}.repo-harness.lock`)).toBe(true);

      const apply = applyAdoptionPlan(planWith(repo, [writeOperation("locked.txt", "after\n")]), LEDGER);
      expect(apply.results).toEqual([expect.objectContaining({ status: "applied" })]);
      expect(apply.ok).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("after\n");
      expect(existsSync(`${target}.repo-harness.lock`)).toBe(false);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("apply reclaims a stale empty target lock directory", () => {
    const repo = tempRepo();
    try {
      const target = join(repo, "locked.txt");
      writeFileSync(target, "before\n");
      // A writer killed between creating the lock directory and publishing its owner leaves it empty.
      const lock = `${target}.repo-harness.lock`;
      mkdirSync(lock);
      const past = new Date(Date.now() - 60_000);
      utimesSync(lock, past, past);

      const apply = applyAdoptionPlan(planWith(repo, [writeOperation("locked.txt", "after\n")]), LEDGER);
      expect(apply.ok).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("after\n");
      expect(existsSync(lock)).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test("a writer that waited for the target lock rechecks the planned content before it writes", async () => {
    const repo = tempRepo();
    try {
      const target = join(repo, "contested.txt");
      writeFileSync(target, "before\n");
      const plan = planWith(repo, [{
        ...writeOperation("contested.txt", "planned\n"),
        expectedContentHash: `sha256:${createHash("sha256").update("before\n").digest("hex")}`,
      }]);
      // Handshake: this process calls Atomics.wait first in the lock's wait loop, which it
      // reaches only after preflight and the unlocked checks passed. The holder edits the
      // target only after that call publishes the signal file, then releases the lock.
      const signal = join(repo, "applier-waits-for-lock");
      const holder = await holdTargetLock(target, `
        const { existsSync } = require("fs");
        const deadline = Date.now() + 20000;
        while (!existsSync(${JSON.stringify(signal)})) {
          if (Date.now() > deadline) process.exit(3);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        writeFileSync(target, "holder edit\\n");
      `);
      const wait = Atomics.wait;
      Atomics.wait = function (...args: unknown[]) {
        if (!existsSync(signal)) writeFileSync(signal, "");
        return Reflect.apply(wait, Atomics, args);
      } as typeof Atomics.wait;
      let apply: ReturnType<typeof applyAdoptionPlan>;
      try {
        apply = applyAdoptionPlan(plan, LEDGER);
      } finally {
        Atomics.wait = wait;
      }
      expect(await holder.exited).toBe(0);

      expect(existsSync(signal)).toBe(true);
      expect(apply.ok).toBe(false);
      expect(apply.results[0]?.error).toContain("target content changed after planning");
      expect(readFileSync(target, "utf-8")).toBe("holder edit\n");
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("preflight symlink failures never write a transaction manifest outside the repo", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    try {
      const plan = planAdoption({ repoRoot: repo, mode: "minimal", apply: true });
      symlinkSync(outside, join(repo, ".ai"));
      const apply = applyAdoptionPlan(plan, LEDGER);
      expect(apply.ok).toBe(false);
      expect(existsSync(join(outside, "harness", "backups", "fs-transaction"))).toBe(false);
    } finally {
      cleanup(repo);
      cleanup(outside);
    }
  });

  test("an unusable run directory stops before repo mutations", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, ".ai", "harness"), { recursive: true });
      writeFileSync(join(repo, ".ai", "harness", "backups"), "not a directory\n");
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "minimal", apply: true }), LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.find((result) => result.id === "transaction-dir")?.error).toContain("rh cannot keep its run directory");
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  function authorizedRetirementFixture(repo: string): AdoptionPlan {
    const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
    const expectedContentHash = `sha256:${createHash("sha256").update(readFileSync(join(repo, RETIRED_FILE))).digest("hex")}`;
    return { ...plan, operations: [...plan.operations,
      { id: "fixture-remove", kind: "remove", path: RETIRED_FILE, reason: "Authorized fixture", risk: "medium", status: "planned", expectedContentHash },
      { id: "fixture-untrack", kind: "gitUntrack", path: RETIRED_FILE, reason: "Authorized fixture index", risk: "medium", status: "planned" }] };
  }

  test("a successful run keeps a retired file and its index entry when the index holds a staged user edit", () => {
    const repo = tempRepo();
    try {
      const released = RELEASED_PROJECT[RETIRED_FILE]!;
      mkdirSync(dirname(join(repo, RETIRED_FILE)), { recursive: true });
      writeFileSync(join(repo, RETIRED_FILE), "#!/bin/sh\necho staged custom file\n");
      expect(spawnSync("git", ["add", RETIRED_FILE], { cwd: repo }).status).toBe(0);
      writeFileSync(join(repo, RETIRED_FILE), released);
      const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf-8" }).stdout;
      const stagedEntry = git("ls-files", "--stage", "--", RETIRED_FILE);

      const apply = applyAdoptionPlan(authorizedRetirementFixture(repo), LEDGER);
      expect(apply.ok).toBe(true);
      expect(apply.results.filter((result) => result.path === RETIRED_FILE).map((result) => [result.kind, result.status, Boolean(result.kept)]))
        .toEqual([["remove", "skipped", true], ["gitUntrack", "skipped", true]]);
      expect([git("ls-files", "--stage", "--", RETIRED_FILE), git("show", `:${RETIRED_FILE}`), readFileSync(join(repo, RETIRED_FILE), "utf-8")])
        .toEqual([stagedEntry, "#!/bin/sh\necho staged custom file\n", released]);
      const report = { protocol: 1, command: "init", repoRoot: repo, mode: "standard", ok: true, plan: {} } as const;
      expect(renderApplyReport({ ...report, apply })).toContain(`[init] kept: ${RETIRED_FILE} - the Git index holds other bytes than the retired rh file`);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("a failed run puts back the untracked file and its exact index entry", () => {
    const repo = tempRepo();
    try {
      const released = RELEASED_PROJECT[RETIRED_FILE]!;
      mkdirSync(dirname(join(repo, RETIRED_FILE)), { recursive: true });
      writeFileSync(join(repo, RETIRED_FILE), released);
      expect(spawnSync("git", ["add", RETIRED_FILE], { cwd: repo }).status).toBe(0);
      const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf-8" }).stdout;
      const stagedEntry = git("ls-files", "--stage", "--", RETIRED_FILE);
      const stagedBytes = git("show", `:${RETIRED_FILE}`);

      const plan = authorizedRetirementFixture(repo);
      // The last write fails: its parent is a file that the run wrote just before it.
      const failing = { ...plan, operations: [...plan.operations, writeOperation("blocker", "file in the way\n"), writeOperation("blocker/nested.txt", "never written\n")] };
      const apply = applyAdoptionPlan(failing, LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.find((result) => result.kind === "gitUntrack" && result.path === RETIRED_FILE)?.status).toBe("applied");
      expect(apply.rollback?.ok, JSON.stringify(apply.rollback?.results)).toBe(true);
      expect(git("ls-files", "--stage", "--", RETIRED_FILE)).toBe(stagedEntry);
      expect(git("show", `:${RETIRED_FILE}`)).toBe(stagedBytes);
      expect(readFileSync(join(repo, RETIRED_FILE), "utf-8")).toBe(released);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  describe("git untrack fail-closed boundaries", () => {
    function retiredRepo(): { repo: string; git: (...args: string[]) => ReturnType<typeof spawnSync> } {
      const repo = tempRepo();
      writeTree(repo, { [RETIRED_FILE]: RELEASED_PROJECT[RETIRED_FILE]! });
      const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
      expect(git("init", "-q").status).toBe(0);
      return { repo, git };
    }

    function expectRefusedBeforeMutation(repo: string, git: (...args: string[]) => ReturnType<typeof spawnSync>, message: string): void {
      const indexBefore = git("ls-files", "--stage", "--", RETIRED_FILE).stdout;
      const apply = applyAdoptionPlan(authorizedRetirementFixture(repo), LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.find((result) => result.kind === "gitUntrack" && result.path === RETIRED_FILE)?.error).toContain(message);
      expect(existsSync(join(repo, RETIRED_FILE))).toBe(true);
      expect(git("ls-files", "--stage", "--", RETIRED_FILE).stdout).toBe(indexBefore);
    }

    test("apply refuses an unmerged entry before any mutation", () => {
      const { repo, git } = retiredRepo();
      try {
        const blob = String(git("hash-object", "-w", RETIRED_FILE).stdout).trim();
        const info = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${RETIRED_FILE}\n`).join("");
        expect(spawnSync("git", ["update-index", "--index-info"], { cwd: repo, input: info }).status).toBe(0);
        expectRefusedBeforeMutation(repo, git, "unmerged");
      } finally {
        cleanup(repo);
      }
    }, 30_000);

    test("apply refuses an index entry that is not a regular file mode", () => {
      const { repo, git } = retiredRepo();
      try {
        const blob = String(spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "link-target", encoding: "utf-8" }).stdout).trim();
        expect(git("update-index", "--add", "--cacheinfo", `120000,${blob},${RETIRED_FILE}`).status).toBe(0);
        expectRefusedBeforeMutation(repo, git, "120000");
      } finally {
        cleanup(repo);
      }
    }, 30_000);

  });

  test("apply refuses a dangling symlink at a planned target instead of replacing it", () => {
    const repo = tempRepo();
    const outside = tempDir();
    try {
      symlinkSync(join(outside, "ignore"), join(repo, ".gitignore"));
      const apply = applyAdoptionPlan(planAdoption({ repoRoot: repo, mode: "minimal", apply: true }), LEDGER);
      expect(apply.ok).toBe(false);
      expect(apply.results.some((result) => result.error?.includes("symlink is not allowed"))).toBe(true);
      expect(lstatSync(join(repo, ".gitignore")).isSymbolicLink()).toBe(true);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      cleanup(repo);
      cleanup(outside);
    }
  });

});

describe("review_base authority", () => {
  function git(repo: string, ...args: string[]): void {
    expect(spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: repo }).status).toBe(0);
  }
  const onMaster = (repo: string) => git(repo, "symbolic-ref", "HEAD", "refs/heads/master");
  const committedOnMaster = (repo: string) => { onMaster(repo); git(repo, "commit", "-q", "--allow-empty", "-m", "base"); };
  const detached = (repo: string) => { committedOnMaster(repo); git(repo, "checkout", "-q", "--detach"); };
  const writePolicy = (repo: string, worktreeStrategy: object) => {
    mkdirSync(join(repo, ".ai/harness"), { recursive: true });
    writeFileSync(join(repo, ".ai/harness/policy.json"), JSON.stringify({ worktree_strategy: worktreeStrategy }));
  };
  const everyBranchKey = (branch: string) => ({ base_branch: branch, review_base: branch, merge_back: { target: branch } });

  test.each([
    ["remote HEAD wins over the current branch", (repo: string) => {
      committedOnMaster(repo);
      git(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    }, everyBranchKey("trunk")],
    ["no remote uses the current branch", committedOnMaster, everyBranchKey("master")],
    ["unborn HEAD uses its branch name", onMaster, everyBranchKey("master")],
    ["an existing key stays on a detached HEAD", (repo: string) => { detached(repo); writePolicy(repo, { review_base: "develop" }); }, { review_base: "develop" }],
    ["a missing key stays missing on a detached HEAD", (repo: string) => { detached(repo); writePolicy(repo, { base_branch: "main" }); }, { base_branch: "main" }],
    ["an existing policy reads no key from git on another branch", (repo: string) => { committedOnMaster(repo); writePolicy(repo, { review_base: "develop" }); }, { review_base: "develop" }],
    ["existing keys can differ from each other", (repo: string) => {
      committedOnMaster(repo);
      writePolicy(repo, { base_branch: "develop", review_base: "release", merge_back: { target: "main", requires_clean_check: true } });
    }, { base_branch: "develop", review_base: "release", merge_back: { target: "main" } }],
    ["merge_back keeps a missing target", (repo: string) => { committedOnMaster(repo); writePolicy(repo, { merge_back: {} }); }, { merge_back: {} }],
  ] as const)("%s", (_name, setup, branchKeys) => {
    const repo = tempRepo();
    try {
      setup(repo);
      const operation = planAdoption({ repoRoot: repo, mode: "standard" }).operations.find((entry) => entry.path === ".ai/harness/policy.json");
      if (!operation || operation.kind !== "writeFile") throw new Error("policy operation missing");
      const { base_branch, review_base, merge_back } = JSON.parse(operation.content).worktree_strategy;
      const written: object = { base_branch, review_base, merge_back };
      expect(written).toEqual(branchKeys);
    } finally {
      cleanup(repo);
    }
  });

  test.each([
    ["a detached HEAD", detached],
    ["a non-git target", (repo: string) => rmSync(join(repo, ".git"), { recursive: true, force: true })],
  ] as const)("standard init refuses %s before any write", (_name, setup) => {
    const repo = tempRepo();
    try {
      setup(repo);
      const options = { repo, mode: "standard", explicitRepo: true } as const;
      const planned = planRepoAdoption(options);
      expect(planned.error?.code).toBe("review_base_unresolved");
      expect(planned.error?.message).toContain("worktree_strategy.review_base");
      expect(planned.error?.message).toContain("git remote set-head origin --auto");
      expect(runAdoptionApply(options).report.errors?.[0]?.code).toBe("review_base_unresolved");
      expect(existsSync(join(repo, ".ai"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  test.each(["process.env", "opts.env"] as const)("GIT_DIR in %s cannot select another repository", (entry) => {
    const [foreign, repo, nonGit] = [tempRepo(), tempRepo(), tempDir()];
    const parentGitDir = process.env.GIT_DIR;
    const env = entry === "opts.env" ? { GIT_DIR: join(foreign, ".git") } : undefined;
    const plan = (target: string) => planRepoAdoption({ repo: target, mode: "standard", explicitRepo: true, env });
    try {
      git(foreign, "symbolic-ref", "HEAD", "refs/heads/foreign");
      onMaster(repo);
      if (entry === "process.env") process.env.GIT_DIR = join(foreign, ".git");
      const operation = plan(repo).plan?.operations.find((candidate) => candidate.path === ".ai/harness/policy.json");
      if (!operation || operation.kind !== "writeFile") throw new Error("policy operation missing");
      expect(JSON.parse(operation.content).worktree_strategy.review_base).toBe("master");
      expect(plan(nonGit).error?.code).toBe("review_base_unresolved");
    } finally {
      if (parentGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = parentGitDir;
      for (const path of [foreign, repo, nonGit]) cleanup(path);
    }
  });

  test("minimal mode writes a policy without branch keys and reads no ref on a non-git target", () => {
    const repo = tempRepo();
    try {
      rmSync(join(repo, ".git"), { recursive: true, force: true });
      const plan = planAdoption({ repoRoot: repo, mode: "minimal" });
      const operation = plan.operations.find((entry) => entry.path === ".ai/harness/policy.json");
      if (!operation || operation.kind !== "writeFile") throw new Error("policy operation missing");
      expect(JSON.parse(operation.content)).not.toHaveProperty("worktree_strategy");
      mkdirSync(join(repo, ".ai/harness"), { recursive: true });
      writeFileSync(join(repo, ".ai/harness/policy.json"), '{"minimum_harness_version":"0.22.1"}\n');
      const kept = planAdoption({ repoRoot: repo, mode: "minimal" }).operations.find((entry) => entry.path === ".ai/harness/policy.json");
      expect(kept?.kind === "writeFile" && JSON.parse(kept.content).minimum_harness_version).toBe("0.22.1");
      writeFileSync(join(repo, ".ai/harness/policy.json"), '{"minimum_harness_version":22}\n');
      expect(() => planAdoption({ repoRoot: repo, mode: "minimal" })).toThrow("minimum_harness_version must be a release version");
    } finally {
      cleanup(repo);
    }
  });
});

describe("init command cutover", () => {
  test("dry-run is structured and leaves the target untouched", () => {
    const repo = tempRepo();
    try {
      const result = spawnSync("bun", [CLI, "init", "--repo", repo, "--dry-run", "--json"], { cwd: ROOT, encoding: "utf-8" });
      expect(result.status).toBe(0);
      const payload = JSON.parse(result.stdout) as { apply: boolean; operations: unknown[] };
      expect(payload.apply).toBe(false);
      expect(payload.operations).toHaveLength(3);
      expect(existsSync(join(repo, ".ai"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("ordinary minimal apply uses the TypeScript transaction and retired experimental flag is absent", () => {
    const repo = tempRepo();
    const home = tempRepo();
    try {
      const apply = spawnSync("bun", [CLI, "init", "--repo", repo, "--mode", "minimal", "--no-verify", "--json"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, ".repo-harness") },
      });
      expect(apply.status).toBe(0);
      // Init leaves account configuration to `rh update` and names it.
      expect(existsSync(join(home, ".repo-harness", "config.json"))).toBe(false);
      expect(JSON.parse(apply.stdout).steps).toContainEqual(expect.objectContaining({
        step: "required Herdr skill",
        status: "skipped",
        detail: expect.stringContaining("run: rh update"),
      }));
      expect(existsSync(join(repo, ".ai", "harness", "policy.json"))).toBe(true);
      const retired = spawnSync("bun", [CLI, "init", "--experimental-ts-apply"], { cwd: ROOT, encoding: "utf-8" });
      expect(retired.status).toBe(1);
      expect(retired.stderr).toContain("unknown option");
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  }, 30_000);

  test("retired reclaim and compact flags have no compatibility CLI surface", () => {
    const repo = tempRepo();
    try {
      const result = spawnSync("bun", [CLI, "init", "--repo", repo, "--reclaim-runtime"], { cwd: ROOT, encoding: "utf-8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unknown option '--reclaim-runtime'");
      const compact = spawnSync("bun", [CLI, "init", "--repo", repo, "--compact"], { cwd: ROOT, encoding: "utf-8" });
      expect(compact.status).toBe(1);
      expect(compact.stderr).toContain("unknown option '--compact'");
      expect(existsSync(join(repo, ".ai"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("retired adopt command is fail-closed with no alias or stub", () => {
    const repo = tempRepo();
    try {
      const result = spawnSync("bun", [CLI, "adopt", "--repo", repo, "--dry-run"], { cwd: ROOT, encoding: "utf-8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unknown command 'adopt'");
      expect(existsSync(join(repo, ".ai"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  }, 30_000);

  test("interactive init is rejected before it can configure user-level runtime state", () => {
    const repo = tempRepo();
    try {
      const result = spawnSync("bun", [CLI, "init", "--repo", repo, "--interactive"], { cwd: ROOT, encoding: "utf-8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unknown option");
      expect(existsSync(join(repo, ".ai"))).toBe(false);
    } finally {
      cleanup(repo);
    }
  }, 30_000);
});

/**
 * `documentation.language` is the only datum deciding human-facing document
 * language. These cases pin its default, its env authoring path, its
 * fail-closed rejection, and the fact that an adopted repo's stored choice
 * survives re-planning.
 */
describe("documentation language policy datum", () => {
  function plannedPolicy(repo: string, env?: NodeJS.ProcessEnv): Record<string, any> {
    const plan = planAdoption({ repoRoot: repo, mode: "standard", env });
    const operation = plan.operations.find((entry) => entry.path === ".ai/harness/policy.json");
    if (!operation || operation.kind !== "writeFile") {
      throw new Error("expected a writeFile operation for .ai/harness/policy.json");
    }
    return JSON.parse(operation.content);
  }

  test("defaults to en", () => {
    const repo = tempRepo();
    try {
      expect(plannedPolicy(repo).documentation.language).toBe("en");
    } finally {
      cleanup(repo);
    }
  });

  test("REPO_HARNESS_DOCUMENTATION_LANGUAGE authors the planned value", () => {
    const repo = tempRepo();
    try {
      expect(plannedPolicy(repo, { REPO_HARNESS_DOCUMENTATION_LANGUAGE: "zh-CN" }).documentation.language).toBe("zh-CN");
      expect(plannedPolicy(repo, { REPO_HARNESS_DOCUMENTATION_LANGUAGE: "follow-user" }).documentation.language).toBe(
        "follow-user",
      );
    } finally {
      cleanup(repo);
    }
  });

  test("rejects a value outside the enum instead of falling back to the default", () => {
    const repo = tempRepo();
    try {
      expect(() => plannedPolicy(repo, { REPO_HARNESS_DOCUMENTATION_LANGUAGE: "zh-TW" })).toThrow(
        /REPO_HARNESS_DOCUMENTATION_LANGUAGE/,
      );
      expect(() => plannedPolicy(repo, { REPO_HARNESS_DOCUMENTATION_LANGUAGE: "zh-TW" })).toThrow(
        /en \| zh-CN \| follow-user/,
      );
    } finally {
      cleanup(repo);
    }
  });

  test("rejects an invalid stored value and preserves a valid one across re-planning", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, ".ai", "harness"), { recursive: true });
      writeFileSync(
        join(repo, ".ai/harness/policy.json"),
        JSON.stringify({ version: 1, documentation: { language: "zh-CN" } }, null, 2),
      );
      expect(plannedPolicy(repo).documentation.language).toBe("zh-CN");

      writeFileSync(
        join(repo, ".ai/harness/policy.json"),
        JSON.stringify({ version: 1, documentation: { language: "klingon" } }, null, 2),
      );
      expect(() => plannedPolicy(repo)).toThrow(/documentation\.language/);
    } finally {
      cleanup(repo);
    }
  });

  test("public init reads the documentation language from the process environment", () => {
    const repo = tempRepo();
    const home = tempRepo();
    try {
      const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, ".repo-harness"), REPO_HARNESS_DOCUMENTATION_LANGUAGE: "zh-CN" };
      const apply = spawnSync("bun", [CLI, "init", "--repo", repo, "--no-verify", "--json"], { cwd: ROOT, encoding: "utf-8", env });
      expect(apply.status).toBe(0);
      expect(JSON.parse(readFileSync(join(repo, ".ai/harness/policy.json"), "utf-8")).documentation.language).toBe("zh-CN");
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  }, 60_000);

  test("public init rejects an invalid exported documentation language before writes", () => {
    const repo = tempDir();
    const home = tempRepo();
    try {
      const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, ".repo-harness"), REPO_HARNESS_DOCUMENTATION_LANGUAGE: "zh-TW" };
      for (const args of [["--dry-run", "--json"], ["--no-verify", "--json"]]) {
        const result = spawnSync("bun", [CLI, "init", "--repo", repo, ...args], { cwd: ROOT, encoding: "utf-8", env });
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain("REPO_HARNESS_DOCUMENTATION_LANGUAGE");
        expect(readdirSync(repo)).toEqual([]);
      }
    } finally {
      cleanup(repo);
      cleanup(home);
    }
  }, 60_000);

  test("init preserves older root rules even when HEAD holds each copy", () => {
    const repo = tempRepo();
    try {
      const names = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"];
      const bytes = RELEASED_PROJECT["CLAUDE.md"]!;
      for (const name of names) writeFileSync(join(repo, name), bytes);
      for (const args of [["add", ...names], ["commit", "-qm", "released copies"]]) {
        expect(spawnSync("git", args, { cwd: repo }).status).toBe(0);
      }
      for (const mode of ["standard", "minimal"] as const) {
        const plan = planAdoption({ repoRoot: repo, mode, apply: true });
        expect(plan.operations.filter(op => names.includes(op.path ?? ""))).toEqual([]);
        expect(applyAdoptionPlan(plan, LEDGER).ok).toBe(true);
        for (const name of names) expect(readFileSync(join(repo, name), "utf8")).toBe(bytes);
      }
    } finally { cleanup(repo); }
  });
});

describe("adoption migration cutover", () => {
  test("planner fails closed for malformed managed JSON before writing the standard scaffold", () => {
    const repo = mkdtempSync(join(tmpdir(), "adoption-malformed-policy-"));
    try {
      mkdirSync(join(repo, ".ai/harness"), { recursive: true });
      writeFileSync(join(repo, ".ai/harness/policy.json"), "{ not-json\n");
      expect(() => planAdoption({ repoRoot: repo, mode: "standard", apply: true })).toThrow("invalid JSON in .ai/harness/policy.json");
      expect(existsSync(join(repo, "docs/spec.md"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("init preserves older generated, edited and unknown files for historical review", () => {
    const repo = mkdtempSync(join(tmpdir(), "adoption-historical-review-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
      const path = "docs/reference-configs/heartbeat-triage.md";
      const older = RELEASED_PROJECT[path]!;
      for (const bytes of [older, older + "\nUser edit.\n", "# Unknown user notes\n"]) {
        writeTree(repo, { [path]: bytes });
        expect(spawnSync("git", ["add", "--", path], { cwd: repo }).status).toBe(0);
        const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
        expect(plan.operations.some(operation => operation.path === path && operation.kind === "remove")).toBe(false);
        const apply = applyAdoptionPlan(plan, { record: "ledger", env: process.env });
        expect(apply.ok).toBe(true);
        expect(readFileSync(join(repo, path), "utf8")).toBe(bytes);
        const staged = spawnSync("git", ["show", `:${path}`], { cwd: repo, encoding: "utf8" });
        expect(staged.status).toBe(0);
        expect(staged.stdout).toBe(bytes);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the transaction primitive backs up and rolls back an explicitly authorized exact 0.46 fixture removal", () => {
    const repo = mkdtempSync(join(tmpdir(), "adoption-cleanup-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
      // This is a disposable copy of known 0.46-generated bytes, not a production
      // retirement path or authority to delete historical files during init.
      const path = "fixture/known-generated.md";
      const bytes = releasedRulesBlock().trimEnd();
      expect(isReleasedGlobalRulesBlock(bytes, null)).toBe(true);
      expect(isReleasedGlobalRulesBlock(bytes + "\nUser edit.", null)).toBe(false);
      writeTree(repo, { [path]: bytes });
      expect(spawnSync("git", ["add", "--", path], { cwd: repo }).status).toBe(0);
      const previousIndex = spawnSync("git", ["ls-files", "--stage", "--", path], { cwd: repo, encoding: "utf8" }).stdout;

      const plan = planAdoption({ repoRoot: repo, mode: "standard", apply: true });
      const operations: AdoptionOperation[] = [
        ...plan.operations,
        { id: "fixture-remove", kind: "remove", path, reason: "Authorized exact fixture retirement", risk: "medium", status: "planned", expectedContentHash: sha256Prefixed(bytes) },
        { id: "fixture-untrack", kind: "gitUntrack", path, reason: "Authorized fixture index retirement", risk: "medium", status: "planned" },
      ];
      const failAfterRemove: AdoptionOperation[] = [
        { id: "fixture-blocker", kind: "writeFile", path: "blocker", content: "file in the way\n", reason: "Fixture", risk: "low", status: "planned" },
        { id: "fixture-blocked", kind: "writeFile", path: "blocker/nested.txt", content: "never written\n", reason: "Fixture", risk: "low", status: "planned" },
      ];
      const failed = applyAdoptionPlan({ ...plan, operations: [...operations, ...failAfterRemove] }, { record: "ledger", env: process.env });
      expect(failed.ok).toBe(false);
      const removedBeforeRollback = failed.results.find(result => result.id === "fixture-remove");
      expect(removedBeforeRollback?.status).toBe("applied");
      expect(removedBeforeRollback?.backupPath).toContain(".ai/harness/backups/fs-transaction/");
      expect(failed.rollback?.ok).toBe(true);
      expect(readFileSync(join(repo, path), "utf8")).toBe(bytes);
      expect(spawnSync("git", ["ls-files", "--stage", "--", path], { cwd: repo, encoding: "utf8" }).stdout).toBe(previousIndex);

      const apply = applyAdoptionPlan({ ...plan, operations }, { record: "ledger", env: process.env });
      expect(apply.ok).toBe(true);
      const removed = apply.results.find(result => result.id === "fixture-remove");
      expect(removed?.status).toBe("applied");
      expect(removed?.backupPath).toContain(".ai/harness/backups/fs-transaction/");
      expect(existsSync(join(repo, path))).toBe(false);
      expect(spawnSync("git", ["ls-files", "--stage", "--", path], { cwd: repo, encoding: "utf8" }).stdout).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
