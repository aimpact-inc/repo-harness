import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { recordPluginSelection } from "../helpers/install-ownership";

const ROOT = join(import.meta.dir, "..", "..");
const CLI = join(ROOT, "src/cli/index.ts");

function writeExecutable(filePath: string, content: string) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function setupFakeEnvironment(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const home = join(root, "home");
  const fakeBin = join(root, "fakebin");
  mkdirSync(home, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  return { root, home, fakeBin };
}

function writeFakeCodeGraph(fakeBin: string, logFile: string) {
  writeExecutable(
    join(fakeBin, "codegraph"),
    [
      "#!/bin/bash",
      "set -euo pipefail",
      `echo "codegraph $*" >> "${logFile}"`,
      "case \"${1:-}\" in",
      "  \"--version\") echo '0.9.6' ;;",
      "  \"status\") echo 'CodeGraph Status'; echo 'Index is up to date' ;;",
      "  \"install\")",
      // codegraph 1.6.2 prints this snippet for `install --print-config codex` and writes nothing.
      "    if [[ \"$*\" == \"install --print-config codex\" ]]; then",
      "      printf '%s\\n' \"# Add to $HOME/.codex/config.toml\" '' '[mcp_servers.codegraph]' 'command = \"codegraph\"' 'args = [\"serve\", \"--mcp\"]'",
      "      exit 0",
      "    fi",
      // codegraph 1.6.2 prints this object for `install --print-config claude` and writes nothing.
      "    if [[ \"$*\" == \"install --print-config claude\" ]]; then",
      "      printf '%s\\n' \"# Add to $HOME/.claude.json\" '' '{\"mcpServers\":{\"codegraph\":{\"type\":\"stdio\",\"command\":\"codegraph\",\"args\":[\"serve\",\"--mcp\"],\"alwaysLoad\":true}}}'",
      "      exit 0",
      "    fi",
      "    exit 2 ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n")
  );
}

describe("architecture plugin guard", () => {
  test("each architecture command fails closed with the repair command before it starts a process", () => {
    const envRoot = setupFakeEnvironment("repo-harness-architecture-guard");
    const logFile = join(envRoot.root, "tool.log");
    try {
      writeFakeCodeGraph(envRoot.fakeBin, logFile);
      const commands = [
        ["arch", "projection", "status", "--json"],
        ["arch", "debt", "--json"],
        ["arch", "refactor", "recommendations", "--repo", ROOT, "--json"],
        ["arch", "codegraph", "ensure", "--repo", ROOT],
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
            env: { ...process.env, HOME: envRoot.home, PATH: `${envRoot.fakeBin}:${process.env.PATH ?? ""}` },
          });
          expect(res.status, `${repair}: ${name}`).toBe(1);
          expect(res.stdout, name).toBe("");
          expect(res.stderr, name).toContain(`rh arch needs the architecture plugin: the architecture plugin is not selected; run: ${repair}\n`);
        }
      }
      expect(() => readFileSync(logFile, "utf-8")).toThrow();
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 60000);
});
