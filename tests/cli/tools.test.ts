import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { recordPluginSelection } from "../helpers/install-ownership";

const ROOT = join(import.meta.dir, "..", "..");
const CLI = join(ROOT, "src/cli/index.ts");

function setupFakeEnvironment(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home };
}

describe("architecture plugin guard", () => {
  test("each architecture command fails closed with the repair command before it starts a process", () => {
    const envRoot = setupFakeEnvironment("repo-harness-architecture-guard");
    try {
      const commands = [
        ["arch", "projection", "status", "--json"],
        ["arch", "debt", "--json"],
        ["arch", "refactor", "recommendations", "--repo", ROOT, "--json"],
        ["arch", "module", "list", "--json"],
        ["arch", "module", "review-prompt", "capability.runtime-harness.architecture", "--json"],
      ];
      // No install state, then a recorded selection without the plugin.
      for (const [selection, repair] of [
        [null, "rh install"],
        [["product"], "rh install --plugins architecture,product"],
      ] as const) {
        if (selection) recordPluginSelection({ HOME: envRoot.home }, selection);
        for (const args of commands) {
          const name = args.slice(0, 3).join(" ");
          const res = spawnSync("bun", [CLI, ...args], {
            cwd: ROOT, encoding: "utf-8",
            env: { ...process.env, HOME: envRoot.home },
          });
          expect(res.status, `${repair}: ${name}`).toBe(1);
          expect(res.stdout, name).toBe("");
          expect(res.stderr, name).toContain(`rh arch needs the architecture plugin: the architecture plugin is not selected; run: ${repair}\n`);
        }
      }
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 60000);

  test("retired rh arch codegraph fails as an unknown subcommand", () => {
    const envRoot = setupFakeEnvironment("repo-harness-retired-arch-codegraph");
    try {
      recordPluginSelection({ HOME: envRoot.home }, ["architecture"]);
      for (const args of [["arch", "codegraph"], ["arch", "codegraph", "ensure", "--repo", ROOT]]) {
        const res = spawnSync("bun", [CLI, ...args], {
          cwd: ROOT,
          encoding: "utf-8",
          env: { ...process.env, HOME: envRoot.home },
        });
        expect(res.status, args.join(" ")).not.toBe(0);
        expect(res.stderr, args.join(" ")).toContain("codegraph");
      }
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 30000);
});
