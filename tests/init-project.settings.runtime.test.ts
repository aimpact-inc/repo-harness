import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { planAdoption } from "../src/effects/adoption/plan";
import { defaultPolicy } from "../src/effects/adoption/standard-plan";
import { applyAdoptionPlan } from "../src/effects/fs-transaction";
import { ARCHCTX_REQUIRED_VERSION, readArchitectureProjectionPolicy } from "../src/core/architecture/projection";

const ROOT = join(import.meta.dir, "..");

describe("init-project settings runtime", () => {
  test("create_structure should keep hook adapters user-level", () => {
    const cwd = mkdtempSync(join(tmpdir(), "init-project-settings-"));
    try {
      mkdirSync(join(cwd, ".ai/hooks"), { recursive: true });
      mkdirSync(join(cwd, ".claude"), { recursive: true });
      mkdirSync(join(cwd, ".codex"), { recursive: true });
      const customHook = "#!/bin/bash\necho custom-owner\n";
      const claudeConfig = '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"custom-claude-hook"}]}]},"ownerField":true}\n';
      const codexConfig = '{"hooks":{"UserPromptSubmit":[{"command":"custom-codex-hook"}]},"ownerField":true}\n';
      writeFileSync(join(cwd, ".ai/hooks/custom-owner-hook.sh"), customHook);
      writeFileSync(join(cwd, ".claude/settings.json"), claudeConfig);
      writeFileSync(join(cwd, ".codex/hooks.json"), codexConfig);

      const res = spawnSync(
        "/bin/bash",
        [
          "-lc",
          `
            export REPO_HARNESS_SOURCE_ONLY=1
            source "${join(ROOT, "scripts/init-project.sh")}" demo B bun >/dev/null
            create_structure
          `,
        ],
        {
          cwd,
          encoding: "utf-8",
        }
      );

      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Host hook adapters are user-level:");
      expect(readFileSync(join(cwd, ".claude/settings.json"), "utf-8")).toBe(claudeConfig);
      expect(readFileSync(join(cwd, ".codex/hooks.json"), "utf-8")).toBe(codexConfig);
      expect(readFileSync(join(cwd, ".ai/hooks/custom-owner-hook.sh"), "utf-8")).toBe(customHook);
      // rh init and the runtime writers own every workflow file.
      expect(readdirSync(cwd).sort()).toEqual([".ai", ".claude", ".codex", ".env.example", "docs"]);
      expect(readdirSync(join(cwd, ".ai/hooks"))).toEqual(["custom-owner-hook.sh"]);
      expect(readdirSync(join(cwd, "docs"))).toEqual(["CHANGELOG.md"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);

  test("create_structure then rh init keeps canonical architecture sources trackable and caches ignored", () => {
    const cwd = mkdtempSync(join(tmpdir(), "init-project-archcontext-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd }).status).toBe(0);
      const res = spawnSync(
        "/bin/bash",
        [
          "-lc",
          `
            export REPO_HARNESS_SOURCE_ONLY=1
            source "${join(ROOT, "scripts/init-project.sh")}" demo B bun >/dev/null
            create_structure
          `,
        ],
        { cwd, encoding: "utf-8" }
      );
      expect(res.status).toBe(0);
      // The scaffold leaves the .gitignore block to rh init, which runs next.
      expect(applyAdoptionPlan(planAdoption({ repoRoot: cwd, mode: "standard", apply: true }), { record: "ledger", env: process.env }).ok).toBe(true);

      const sources = [".archcontext/manifest.yaml", ".archcontext/product.yaml", ".archcontext/model/nodes/example.yaml"];
      const cache = ".archcontext/cache/index.json";
      for (const path of [...sources, cache]) {
        mkdirSync(join(cwd, path, ".."), { recursive: true });
        writeFileSync(join(cwd, path), "kind: example\n");
      }
      const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", ".archcontext"], { cwd, encoding: "utf-8" });
      expect(status.status).toBe(0);
      const untracked = status.stdout.split("\n").filter(Boolean).map((line) => line.slice(3)).sort();
      expect(untracked).toEqual([...sources].sort());
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);
  test("create_project fails closed on an unknown plan code", () => {
    const cwd = mkdtempSync(join(tmpdir(), "init-project-plan-"));
    try {
      for (const plan of ["vite-tanstack", "monorepo", "remix", "L", "c"]) {
        const res = spawnSync(
          "/bin/bash",
          ["-lc", `export REPO_HARNESS_SOURCE_ONLY=1; source "${join(ROOT, "scripts/init-project.sh")}" demo ${plan} bun >/dev/null; create_project`],
          { cwd, encoding: "utf-8" }
        );
        expect(res.status).toBe(1);
        expect(res.stdout).toContain(`Unknown plan: ${plan}`);
      }
      for (const manager of ["pnpm", "npm"]) {
        const res = spawnSync(
          "/bin/bash",
          ["-lc", `export REPO_HARNESS_SOURCE_ONLY=1; source "${join(ROOT, "scripts/init-project.sh")}" demo D ${manager} >/dev/null; create_project`],
          { cwd, encoding: "utf-8" }
        );
        expect(res.status).toBe(1);
        expect(res.stdout).toContain("Plan D is a Bun workspace");
      }
      expect(existsSync(join(cwd, "demo"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);

  test("create_project writes only the project directory for a plan with scaffold structure", () => {
    const cwd = mkdtempSync(join(tmpdir(), "init-project-manual-"));
    try {
      const res = spawnSync(
        "/bin/bash",
        ["-lc", `export REPO_HARNESS_SOURCE_ONLY=1; source "${join(ROOT, "scripts/init-project.sh")}" demo G bun >/dev/null; create_project; pwd`],
        { cwd, encoding: "utf-8" }
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Plan G: structure only.");
      expect(res.stdout.trim().endsWith("/demo")).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);

  /**
   * The archctx pin lives in the package (`ARCHCTX_REQUIRED_VERSION`). Repository
   * seeders must not author archctx execution or refactor settings, because no
   * runtime reader consumes them.
   */
  test("policy seeders author no repository archctx execution or refactor settings", () => {
    const seeders: Array<[string, Record<string, any>]> = [
      ["src/effects/adoption/standard-plan.ts", defaultPolicy("en")],
      [".ai/harness/policy.json", JSON.parse(readFileSync(join(ROOT, ".ai/harness/policy.json"), "utf-8"))],
    ];

    for (const [source, seeded] of seeders) {
      expect([source, seeded.refactor]).toEqual([source, undefined]);
      for (const key of ['projection_provider', 'projection_apply', 'projection_version', 'projection_failure_gate', 'projection_timeout_ms']) {
        expect([source, seeded.architecture?.[key]]).toEqual([source, undefined]);
      }
      expect(readArchitectureProjectionPolicy({}).requiredVersion).toBe(ARCHCTX_REQUIRED_VERSION);
    }
  });

  test("pi_maybe_install_agent_fleet prints an advisory tip and never touches HOME when install_mode is advisory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "fleet-install-advisory-"));
    const libPath = join(ROOT, "scripts/lib/project-init-lib.sh");
    const installerPath = join(ROOT, "scripts/install-agent-fleet.sh");
    const home = join(cwd, "fakehome");
    const repoDir = join(cwd, "repo");
    try {
      mkdirSync(join(repoDir, ".ai", "harness"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(repoDir, ".ai", "harness", "policy.json"),
        JSON.stringify({ external_tooling: { agent_fleet: { install_mode: "advisory" } } }, null, 2)
      );

      const res = spawnSync(
        "bash",
        [
          "-lc",
          [
            `source '${libPath}'`,
            `pi_maybe_install_agent_fleet '${repoDir}' apply '${installerPath}'`,
          ].join("\n"),
        ],
        { cwd, encoding: "utf-8", env: { ...process.env, HOME: home } }
      );

      expect(res.status).toBe(0);
      expect(res.stdout).toContain("rh run install-agent-fleet");
      expect(existsSync(join(home, ".claude", "agents"))).toBe(false);
      expect(existsSync(join(home, ".codex", "agents"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);

  test("pi_maybe_install_agent_fleet installs the managed agent fleet into HOME when install_mode is auto-install-on-init and mode is apply", () => {
    const cwd = mkdtempSync(join(tmpdir(), "fleet-install-auto-"));
    const libPath = join(ROOT, "scripts/lib/project-init-lib.sh");
    const installerPath = join(ROOT, "scripts/install-agent-fleet.sh");
    const home = join(cwd, "fakehome");
    const repoDir = join(cwd, "repo");
    const managedAgents = ["deep-reasoner", "explorer", "harness-evaluator"];
    try {
      mkdirSync(join(repoDir, ".ai", "harness"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(repoDir, ".ai", "harness", "policy.json"),
        JSON.stringify(
          {
            external_tooling: {
              agent_fleet: {
                install_mode: "auto-install-on-init",
                managed_agents: managedAgents,
              },
            },
          },
          null,
          2
        )
      );
      const res = spawnSync(
        "bash",
        [
          "-lc",
          [
            `source '${libPath}'`,
            `pi_maybe_install_agent_fleet '${repoDir}' apply '${installerPath}'`,
          ].join("\n"),
        ],
        {
          cwd,
          encoding: "utf-8",
          env: { ...process.env, HOME: home },
        }
      );

      expect(res.status).toBe(0);
      expect(readdirSync(join(home, ".claude", "agents")).sort()).toEqual(managedAgents.map(agent => `${agent}.md`));
      expect(readdirSync(join(home, ".codex", "agents")).sort()).toEqual(managedAgents.map(agent => `${agent}.toml`));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15000);
});
