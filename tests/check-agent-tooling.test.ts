import { renderHerdrSkill } from "../src/cli/commands/herdr-skill-render.mjs";
import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  lstatSync,
  unlinkSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { installStateFixturePath, recordPluginSelection, seedPathRecords } from "./helpers/install-ownership";
import { pathRecordHost, pathRecordKey } from "../src/effects/host-config/path-records";
import { createHash } from "crypto";
import { runSubagentContext } from "../src/cli/hook/subagent-context";
import { createStateInputCollector } from "../src/effects/loop/state-input-collector";
import { resolveHookEffectiveState } from "../src/cli/hook/runtime";
import { writeShellExecutableFixture } from "./helpers/repo-fixture";
import { versions } from "../src/cli/installer/install-profile";
import { HC_MIN_VERSION } from "../src/core/terminal/herdr-pin";
import type { PluginId } from "../src/core/skill-surface/plugin-manifest";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/check-agent-tooling.sh");
const MANAGED_AGENTS = ["explorer", "deep-reasoner", "harness-evaluator"];
const FLEET_SOURCE_DIR = join(ROOT, "agents/fleet");
// The first lines of `hc --skill` from the pinned herdr-core 0.1.17 release.
const HERDR_SKILL = "# hc manual (herdr-core)\n\nThe current manual for herdr-core's CLI, `hc`.\n`$HC_TERMINAL_ID` is your address. Terminals you start are your children.\n";

test("strict readiness rejects a missing required Herdr skill", () => {
  const envRoot = setupFakeEnvironment("check-agent-tooling-herdr-skill");
  try {
    rmSync(join(envRoot.home, ".codex", "skills", "herdr"), { recursive: true, force: true });
    const res = spawnSync("bash", [SCRIPT, "--json", "--strict-readiness", "--host", "codex"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
    });
    expect(res.status).toBe(2);
    const report = JSON.parse(res.stdout);
    expect(report.tools.herdr_skill.status).toBe("missing");
    expect(report.tools.herdr_skill.hosts.codex.status).toBe("missing");
    expect(res.stderr).toContain("Herdr skill readiness is missing");

    const skillDir = join(envRoot.home, ".codex", "skills", "herdr");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: herdr\n---\nWrong body.\n");
    const drift = spawnSync("bash", [SCRIPT, "--json", "--strict-readiness", "--host", "codex"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
    });
    expect(drift.status).toBe(2);
    expect(JSON.parse(drift.stdout).tools.herdr_skill.status).toBe("mismatch");
    expect(JSON.parse(drift.stdout).tools.herdr_skill.hosts.codex.status).toBe("mismatch");

    rmSync(join(skillDir, "SKILL.md"));
    mkdirSync(join(skillDir, "SKILL.md"));
    const unreadable = spawnSync("bash", [SCRIPT, "--json", "--strict-readiness", "--host", "codex"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
    });
    expect(unreadable.status).toBe(2);
    expect(JSON.parse(unreadable.stdout).tools.herdr_skill.status).toBe("invalid");

    // The expected text comes only from the hc manual; classic skill output gives no expected text.
    writeExecutable(envRoot.root, join(envRoot.fakeBin, "hc"), `#!/bin/sh\nif [ "$1" = --skill ]; then printf '%s\\n' '---' 'name: herdr' '---' 'Check HERDR_ENV before control.'; else printf 'hc ${HC_MIN_VERSION}\\n'; fi\n`);
    const classic = spawnSync("bash", [SCRIPT, "--json", "--strict-readiness", "--host", "codex"], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
    });
    expect(JSON.parse(classic.stdout).tools.herdr_skill.status).toBe("unavailable");
  } finally {
    rmSync(envRoot.root, { recursive: true, force: true });
  }
});

test("readiness rejects a stale shared Herdr skill even when both host copies are current", () => {
  const fixture = setupFakeEnvironment("check-agent-tooling-shared-herdr");
  try {
    const shared = join(fixture.home, ".agents", "skills", "herdr");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "SKILL.md"), HERDR_SKILL);
    const check = (host = "both", json = true) => spawnSync("bash", [SCRIPT, ...(json ? ["--json"] : []), "--strict-readiness", "--host", host], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PATH: fixture.fakeBin },
    });
    const stale = check();
    expect(stale.status).toBe(2);
    const report = JSON.parse(stale.stdout).tools.herdr_skill;
    expect(report.hosts.codex.status).toBe("present");
    expect(report.hosts.claude.status).toBe("present");
    expect(report.hosts.shared.status).toBe("mismatch");
    expect(report.status).toBe("mismatch");
    const claudeOnly = JSON.parse(check("claude").stdout).tools.herdr_skill;
    expect(claudeOnly.status).toBe("present");
    expect(claudeOnly.hosts.shared).toBeUndefined();
    expect(check("both", false).stdout).toContain("shared: mismatch");
    writeFileSync(join(shared, "SKILL.md"), renderHerdrSkill(HERDR_SKILL));
    const fixed = check();
    expect(JSON.parse(fixed.stdout).tools.herdr_skill.status).toBe("present");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

function sha256File(filePath: string) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function sha256Text(content: string) {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/** The fleet files that the user keeps, as `user_managed` path records; `valid: false` writes a shape that the ledger reader rejects. */
function writeUserManagedRecords(home: string, files: Array<{ path: string; sha256: string }>, valid = true) {
  const env = { HOME: home };
  seedPathRecords(env, Object.fromEntries(files.map(({ path, sha256 }) => [pathRecordKey(env, path), {
    owner: "core", host: pathRecordHost(env, path)!, kind: "user_managed" as const, baseline: { state: "unknown" as const },
    // A `user_managed` record is always a file.
    committed: valid ? { type: "file" as const, sha256 } : { type: "directory" as const, sha256 },
  }])));
}

function writeExecutable(temporaryRoot: string, filePath: string, content: string) {
  writeShellExecutableFixture(temporaryRoot, filePath, content);
}

function writeOfficialCodexPluginFixture(pluginRoot: string) {
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  mkdirSync(join(pluginRoot, ".claude-plugin"), { recursive: true });
  mkdirSync(join(pluginRoot, "schemas"), { recursive: true });
  writeFileSync(join(pluginRoot, "scripts", "codex-companion.mjs"), "// fixture\n");
  writeFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({
    name: "codex",
    version: "1.0.6",
    author: { name: "OpenAI" },
  }));
  writeFileSync(join(pluginRoot, "schemas", "review-output.schema.json"), JSON.stringify({
    required: ["verdict", "summary", "findings", "next_steps"],
    properties: {
      verdict: { enum: ["approve", "needs-attention"] },
      findings: { items: { properties: { severity: { enum: ["critical", "high", "medium", "low"] } } } },
    },
  }));
}

/** `plugins` is the recorded install selection; null records none. */
function setupFakeEnvironment(prefix: string, plugins: readonly PluginId[] | null = ["architecture"]) {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const home = join(root, "home");
  const fakeBin = join(root, "fakebin");

  mkdirSync(home, { recursive: true });
  if (plugins) recordPluginSelection({ HOME: home }, plugins);
  mkdirSync(fakeBin, { recursive: true });
  for (const utility of ["dirname", "basename", "node", "bun", "git", "bash", "sh", "which", "uname", "cat", "sleep"]) {
    const actual = Bun.which(utility);
    if (actual) symlinkSync(actual, join(fakeBin, utility));
  }
  // A fake hc first on PATH keeps the developer's herdr-core out of the report.
  writeExecutable(root, join(fakeBin, "hc"), `#!/bin/sh\nif [ "${'${1:-}'}" = --skill ]; then printf '%s' '${HERDR_SKILL.replaceAll("'", "'\\''")}'; else printf 'hc ${HC_MIN_VERSION}\\n'; fi\n`);
  for (const host of [".claude", ".codex"]) {
    const skillDir = join(home, host, "skills", "herdr");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), renderHerdrSkill(HERDR_SKILL));
  }
  writeOfficialCodexPluginFixture(join(home, ".claude/plugins/cache/openai-codex/codex/1.0.6"));
  writeExecutable(root,
    join(fakeBin, "timeout"),
    [
      "#!/bin/bash",
      "set -euo pipefail",
      "if [[ \"${1:-}\" == --kill-after=* ]]; then shift; fi",
      "if [[ \"${1:-}\" == *s ]]; then shift; fi",
      "exec \"$@\"",
      "",
    ].join("\n")
  );
  writeExecutable(root,
    join(fakeBin, "claude"),
    [
      "#!/bin/bash",
      "if [[ \"$*\" == \"plugin list --json\" ]]; then",
      `  printf '%s\\n' '${JSON.stringify([{ id: "codex@openai-codex", version: "1.0.6", enabled: true, installPath: join(home, ".claude/plugins/cache/openai-codex/codex/1.0.6") }])}'`,
      "  exit 0",
      "fi",
      "exit 9",
      "",
    ].join("\n")
  );

  return { root, home, fakeBin };
}

function writeFakeSkillsCli(fakeBin: string, logFile: string, exitCode = 0) {
  writeExecutable(fakeBin,
    join(fakeBin, "skills"),
    [
      "#!/bin/bash",
      `echo "skills $*" >> "${logFile}"`,
      '[[ "$*" == "ls -g --json" ]] || exit 2',
      "echo '[]'",
      `exit ${exitCode}`,
      "",
    ].join("\n")
  );
}

// A `skills` stub that never returns, used to prove the probe budget is
// enforced. Pair it with writeCappedFakeTimeout so the run is bounded in
// test time instead of the full production budget.
function writeHangingFakeSkillsCli(fakeBin: string) {
  writeExecutable(fakeBin,
    join(fakeBin, "skills"),
    // `exec` matters: without it the killed wrapper leaves an orphaned `sleep`
    // holding the inherited stdout pipe, and spawnSync waits for EOF anyway.
    ["#!/bin/bash", "exec sleep 120", ""].join("\n")
  );
}

// Stands in for GNU `timeout` with a shortened cap: the script asks for its
// production budget, this stub enforces 2s and returns 124 like the real
// binary, so the timed-out mapping is exercised without waiting out the real
// 45s budget.
function writeCappedFakeTimeout(fakeBin: string, capSeconds = 2) {
  writeExecutable(fakeBin,
    join(fakeBin, "timeout"),
    [
      "#!/bin/bash",
      "if [[ \"${1:-}\" == --kill-after=* ]]; then shift; fi",
      "if [[ \"${1:-}\" == *s ]]; then shift; fi",
      "\"$@\" &",
      "child=$!",
      `( sleep ${capSeconds}; kill -9 "$child" 2>/dev/null ) &`,
      "watcher=$!",
      "status=0",
      "wait \"$child\" 2>/dev/null || status=$?",
      "kill \"$watcher\" 2>/dev/null || true",
      "if [[ \"$status\" -ge 128 ]]; then exit 124; fi",
      "exit \"$status\"",
      "",
    ].join("\n")
  );
}

function writeFixturePolicy(repoRoot: string, policy: Record<string, unknown> = {}) {
  mkdirSync(join(repoRoot, ".ai/harness"), { recursive: true });
  writeFileSync(join(repoRoot, ".ai/harness/policy.json"), `${JSON.stringify(policy, null, 2)}\n`);
}

function writeArchctxRepo(repoRoot: string, capabilitySource: "registry" | "archcontext") {
  writeFixturePolicy(repoRoot, { version: 1, context: { capability_source: capabilitySource } });
  writeFileSync(
    join(repoRoot, "package.json"),
    JSON.stringify({ devDependencies: { "archctx-contracts": "0.3.0" } }, null, 2)
  );
}

function installFleetForClaude(home: string) {
  mkdirSync(join(home, ".claude", "agents"), { recursive: true });
  for (const agent of MANAGED_AGENTS) {
    copyFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), join(home, ".claude", "agents", `${agent}.md`));
  }
}

describe("check-agent-tooling", () => {
  test("reports active tooling without retired detectors", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling");
    try {
      mkdirSync(join(envRoot.root, ".ai", "harness"), { recursive: true });
      copyFileSync(join(ROOT, ".ai", "harness", "policy.json"), join(envRoot.root, ".ai", "harness", "policy.json"));
      copyFileSync(join(ROOT, "package.json"), join(envRoot.root, "package.json"));
      mkdirSync(join(envRoot.home, ".claude"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex"), { recursive: true });
      writeFileSync(join(envRoot.home, ".claude", "settings.json"), "{}\n");
      const skillsCliLog = join(envRoot.root, "skills-cli.log");
      writeFakeSkillsCli(envRoot.fakeBin, skillsCliLog);

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "both"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(Object.keys(report.runtime_capabilities)).toEqual(
        expect.arrayContaining(["bun", "npm", "npx", "skills_cli", "bash", "rsync", "symlink"])
      );
      expect(report.runtime_capabilities.bun.required).toBe(true);
      expect(report.runtime_capabilities.npx.owner).toBe("npm-registry");
      // Default run: PATH resolution still happens (cheap), the probe itself
      // does not. The absent log proves no spawn was paid for.
      expect(report.runtime_capabilities.skills_cli.status).toBe("not-probed");
      expect(report.runtime_capabilities.skills_cli.path).toBe(join(envRoot.fakeBin, "skills"));
      expect(report.runtime_capabilities.skills_cli.command).toBe("skills ls -g --json");
      expect(report.runtime_capabilities.npx.required_for).toContain("for Mermaid runs through bunx");
      expect(report.runtime_capabilities.skills_cli.required_for).toContain("Mermaid external skill bootstrap");
      expect(existsSync(skillsCliLog)).toBe(false);
      expect(report.runtime_capabilities.rsync.required).toBe(false);
      expect(report.runtime_capabilities.symlink.required_for).toContain("copy mode remains the fallback");
      expect(report.tools).not.toHaveProperty("gstack");
      expect(report.tools).not.toHaveProperty("waza");
      expect(report.tools).not.toHaveProperty("codex_automation_profile");
      expect(report.tools.herdr_skill.status).toBe("present");
      expect(report.tools.herdr_skill.hosts.claude.status).toBe("present");
      expect(report.tools.herdr_skill.hosts.codex.status).toBe("present");
      expect(report.tools).not.toHaveProperty("official_codex_plugin");
      expect(report.tools.obsidian_runtime_skills.required_skills).toEqual(["obsidian-markdown", "obsidian-cli"]);
      expect(report.tools.obsidian_runtime_skills.mode).toBe("catalog-dependency-closure");
      expect(report.tools.obsidian_runtime_skills.readiness).toBe("advisory");
      expect(report.tools.obsidian_runtime_skills.install_command)
        .toBe("rh install --target both --with-obsidian-skills");
      expect(readFileSync(SCRIPT, "utf-8")).not.toContain("OBSIDIAN_RUNTIME_SKILLS");
      expect(report.tools).not.toHaveProperty("gbrain");
      expect(report.tools).not.toHaveProperty("codegraph");

      const textRes = spawnSync("bash", [SCRIPT, "--host", "both"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(textRes.status).toBe(0);
      expect(textRes.stdout.toLowerCase()).not.toContain("gstack");
      expect(textRes.stdout).not.toContain("CodeGraph");
      expect(textRes.stdout).not.toContain("Waza");
      expect(textRes.stdout).not.toContain("Codex automation profile");
      expect(textRes.stdout).not.toContain("Official Codex plugin");
      expect(textRes.stdout).toContain("rh install --target both --with-obsidian-skills");

      const removedFlagRes = spawnSync("bash", [SCRIPT, "--allow-windows-repo-local-codegraph"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(removedFlagRes.status).toBe(1);
      expect(removedFlagRes.stderr).toContain("Unknown argument: --allow-windows-repo-local-codegraph");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("managed Obsidian companion receipt turns missing projected Skills into a strict readiness failure", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-obsidian-managed");
    try {
      mkdirSync(join(envRoot.home, ".repo-harness"), { recursive: true });
      const statePath = installStateFixturePath({ HOME: envRoot.home });
      writeFileSync(statePath, JSON.stringify({
        protocol: 5,
        ...versions(["strategy-memory"]),
        selection: ["strategy-memory"],
        transaction_id: "obsidian-receipt",
        applied_at: "2026-01-01T00:00:00.000Z",
        previous: null,
      }));
      const managed = join(envRoot.home, ".agents", "skills", "obsidian-markdown");
      seedPathRecords({ HOME: envRoot.home }, { [pathRecordKey({ HOME: envRoot.home }, managed)]: {
        owner: "strategy-memory", host: "staged", kind: "created", baseline: { state: "unknown" },
        committed: { type: "symlink", target: join(envRoot.root, "obsidian-markdown-source") },
      } });

      const res = spawnSync("bash", [SCRIPT, "--json", "--strict-readiness", "--host", "codex"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Managed Obsidian companion Skill readiness is missing");
      const report = JSON.parse(res.stdout);
      expect(report.tools.obsidian_runtime_skills.readiness).toBe("managed");
      expect(report.tools.obsidian_runtime_skills.managed_receipt).toBe(true);
      expect(report.tools.obsidian_runtime_skills.install_state_error).toBeUndefined();

      // A state that the strict reader rejects proves no receipt and names the reader error.
      writeFileSync(statePath, JSON.stringify({ protocol: 2, ownership_manifest: [] }));
      const rejected = spawnSync("bash", [SCRIPT, "--json", "--host", "codex"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      const rejectedSkills = JSON.parse(rejected.stdout).tools.obsidian_runtime_skills;
      expect(rejectedSkills.managed_receipt).toBe(false);
      expect(rejectedSkills.install_state_error).toContain("protocol 2");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15_000);

  test.each([
    { exitCode: 0, status: "available" },
    { exitCode: 1, status: "unavailable" },
  ])("--probe-skills-cli reports the resolved Skills CLI as $status", ({ exitCode, status }) => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-skills-cli-probe");
    try {
      const skillsCliLog = join(envRoot.root, "skills-cli.log");
      writeFakeSkillsCli(envRoot.fakeBin, skillsCliLog, exitCode);

      const res = spawnSync("bash", [SCRIPT, "--json", "--probe-skills-cli", "--host", "codex"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.runtime_capabilities.skills_cli.status).toBe(status);
      expect(report.runtime_capabilities.skills_cli.path).toBe(join(envRoot.fakeBin, "skills"));
      expect(report.tools).not.toHaveProperty("waza");
      expect(report.tools).not.toHaveProperty("codex_automation_profile");
      expect(readFileSync(skillsCliLog, "utf-8")).toContain("skills ls -g --json");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("reports the Skills CLI as timed-out when the probed binary exceeds the budget", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-skills-cli-timeout");
    try {
      writeHangingFakeSkillsCli(envRoot.fakeBin);
      writeCappedFakeTimeout(envRoot.fakeBin);

      const res = spawnSync("bash", [SCRIPT, "--json", "--probe-skills-cli", "--host", "codex"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.runtime_capabilities.skills_cli.status).toBe("timed-out");
      expect(report.runtime_capabilities.skills_cli.path).toBe(join(envRoot.fakeBin, "skills"));
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 30000);

  test("reports the Skills CLI as missing when no skills binary is on PATH", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-skills-cli-missing");
    try {
      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "codex"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.runtime_capabilities.skills_cli.status).toBe("missing");
      expect(report.runtime_capabilities.skills_cli.path).toBe(null);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("uses only read-only probes during update checks", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-updates");
    const logFile = join(envRoot.root, "tool.log");
    try {
      writeFileSync(join(envRoot.home, ".claude", "settings.json"), "{}\n");
      writeFileSync(logFile, "");

      if (lstatSync(join(envRoot.fakeBin, 'git')).isSymbolicLink()) unlinkSync(join(envRoot.fakeBin, 'git'));
      writeExecutable(envRoot.root,
        join(envRoot.fakeBin, "git"),
        [
          "#!/bin/bash",
          `echo "git $*" >> "${logFile}"`,
          "exit 1",
          "",
        ].join("\n"),
      );

      writeFakeSkillsCli(envRoot.fakeBin, logFile);
      writeExecutable(envRoot.root, join(envRoot.fakeBin, "curl"), `#!/bin/bash\nprintf '%s\\n' "curl $*" >> "${logFile}"\nexit 22\n`);

      const res = spawnSync("bash", [SCRIPT, "--json", "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      const log = readFileSync(logFile, "utf-8");
      expect(log).not.toContain("git ");
      expect(log).not.toContain("https://raw.githubusercontent.com/tw93/Waza/");
      expect(log).not.toContain("setup");
      expect(log).not.toContain("skills check");
      expect(log).not.toContain("skills update");
      expect(log).not.toContain("codegraph");
      expect(log).not.toContain("npm ");
      expect(report.check_updates).toBe(true);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("fails strict readiness when the managed agent fleet is missing from an empty agents directory", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-missing");
    try {
      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(2);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.status).toBe("missing");
      expect(report.tools.agent_fleet.managed_agents).toEqual(MANAGED_AGENTS);
      expect(report.tools.agent_fleet.hosts.claude.status).toBe("missing");
      expect(report.tools.agent_fleet.hosts.claude.missing_agents).toEqual(MANAGED_AGENTS);
      expect(res.stderr).toContain("Agent fleet readiness is missing");
      expect(res.stderr.toLowerCase()).toContain("fleet");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("fails strict readiness when the managed agent fleet is only partially installed", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-partial");
    try {
      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      for (const agent of ["deep-reasoner", "harness-evaluator"]) {
        copyFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), join(envRoot.home, ".claude", "agents", `${agent}.md`));
      }

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(2);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.status).toBe("partial");
      expect(report.tools.agent_fleet.hosts.claude.status).toBe("partial");
      expect(report.tools.agent_fleet.hosts.claude.installed_agents).toEqual(["deep-reasoner", "harness-evaluator"]);
      expect(report.tools.agent_fleet.hosts.claude.missing_agents).toEqual([
        "explorer",
      ]);
      expect(res.stderr).toContain("Agent fleet readiness is partial");
      expect(res.stderr.toLowerCase()).toContain("fleet");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("requires native role evidence before strict readiness passes for an installed Codex fleet", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-present");
    try {
      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        copyFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), join(envRoot.home, ".claude", "agents", `${agent}.md`));
      }
      for (const agent of MANAGED_AGENTS) {
        copyFileSync(join(ROOT, ".codex", "agents", `${agent}.toml`), join(envRoot.home, ".codex", "agents", `${agent}.toml`));
      }
      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "both", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(2);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.status).toBe("present");
      expect(report.tools.agent_fleet.hosts.claude.status).toBe("present");
      expect(report.tools.agent_fleet.hosts.claude.installed_agents).toEqual(MANAGED_AGENTS);
      expect(report.tools.agent_fleet.hosts.codex.status).toBe("present");
      expect(report.tools.agent_fleet.hosts.codex.installed_agents).toEqual(MANAGED_AGENTS);
      expect(report.tools.agent_fleet.hosts.codex.missing_agents).toEqual([]);
      expect(report.tools.agent_fleet.source).toBe("package:agents/fleet");
      expect(report.tools.agent_fleet.install_command).toBe("rh run install-agent-fleet");
      expect(report.tools.agent_fleet.native_role_routing.status).toBe("unverified");
      expect(res.stderr).toContain("Codex native role routing is unverified");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("fails strict readiness on aggregated negative or malformed Codex role-routing evidence and accepts verified evidence", () => {
    for (const testCase of [
      { evidenceStatus: "unavailable", reportedStatus: "unavailable", exitCode: 2 },
      { evidenceStatus: "mismatch", reportedStatus: "mismatch", exitCode: 2 },
      { evidenceStatus: "unverified", reportedStatus: "unverified", exitCode: 2 },
      { evidenceStatus: "malformed-verified", reportedStatus: "invalid", exitCode: 2 },
      { evidenceStatus: "malformed-unverified", reportedStatus: "invalid", exitCode: 2 },
      { evidenceStatus: "verified-config-drift", reportedStatus: "invalid", exitCode: 2 },
      { evidenceStatus: "pointer-missing-effort", reportedStatus: "invalid", exitCode: 2, omitPointerEffort: true },
      { evidenceStatus: "observation-missing-effort", reportedStatus: "invalid", exitCode: 2, omitObservationEffort: true },
      { evidenceStatus: "verified", reportedStatus: "verified", exitCode: 0 },
    ]) {
      const envRoot = setupFakeEnvironment(`check-agent-tooling-role-${testCase.evidenceStatus}`);
      try {
        writeFixturePolicy(envRoot.root);
        mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
        for (const agent of MANAGED_AGENTS) {
          copyFileSync(
            join(ROOT, ".codex", "agents", `${agent}.toml`),
            join(envRoot.home, ".codex", "agents", `${agent}.toml`),
          );
        }
        const delegationRoot = join(envRoot.root, ".ai", "harness", "delegation");
        const evidenceDir = join(delegationRoot, "role-routing", "fixture-current");
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(
          join(delegationRoot, "native-role-routing.json"),
          `${JSON.stringify({
            schema_version: 1,
            required: true,
            status: "unverified",
            reason: "awaiting observations",
            evidence_dir: "role-routing/fixture-current",
            ...("omitPointerEffort" in testCase ? {} : { reasoning_effort_status: "configured_unverified" }),
          }, null, 2)}\n`,
        );
        const semanticStatus = ["malformed-verified", "verified-config-drift", "pointer-missing-effort", "observation-missing-effort"].includes(testCase.evidenceStatus)
          ? "verified"
          : testCase.evidenceStatus === "malformed-unverified"
            ? "unverified"
            : testCase.evidenceStatus;
        writeFileSync(
          join(evidenceDir, "agent-a.json"),
          `${JSON.stringify({
            schema_version: 1,
            required: true,
            status: semanticStatus,
            reason: `fixture ${testCase.evidenceStatus}`,
            agent_id: semanticStatus === "unverified" ? null : "agent-a",
            turn_id: semanticStatus === "unverified" ? null : "turn-a",
            agent_type: semanticStatus === "unavailable" ? "default" : semanticStatus === "unverified" ? null : "harness-evaluator",
            observed_model: semanticStatus === "unverified" ? null : semanticStatus === "mismatch" ? "gpt-5.6-sol" : "gpt-5.6-terra",
            configured_model: semanticStatus === "unavailable" || testCase.evidenceStatus === "unverified" ? null : "gpt-5.6-terra",
            config_path: testCase.evidenceStatus === "malformed-verified"
              ? null
              : semanticStatus === "unavailable" || testCase.evidenceStatus === "unverified"
                ? null
                : join(envRoot.home, ".codex", "agents", "harness-evaluator.toml"),
            config_sha256: semanticStatus === "unavailable" || testCase.evidenceStatus === "malformed-verified" || testCase.evidenceStatus === "unverified"
              ? null
              : sha256File(join(envRoot.home, ".codex", "agents", "harness-evaluator.toml")),
            ...("omitObservationEffort" in testCase ? {} : { reasoning_effort_status: "configured_unverified" }),
            checked_at: "2026-07-12T00:00:00.000Z",
          }, null, 2)}\n`,
        );
        if (testCase.evidenceStatus === "verified-config-drift") {
          const configPath = join(envRoot.home, ".codex", "agents", "harness-evaluator.toml");
          writeFileSync(configPath, `${readFileSync(configPath, "utf8")}# drift\n`);
        }

        const res = spawnSync("bash", [SCRIPT, "--json", "--host", "codex", "--strict-readiness"], {
          cwd: envRoot.root,
          encoding: "utf-8",
          env: {
            ...process.env,
            HOME: envRoot.home,
            PATH: envRoot.fakeBin,
          },
        });

        expect(res.status).toBe(testCase.exitCode);
        const report = JSON.parse(res.stdout);
        expect(report.tools.agent_fleet.status).toBe("present");
        expect(report.tools.agent_fleet.native_role_routing.status).toBe(testCase.reportedStatus);
        if (testCase.exitCode === 2) {
          expect(res.stderr).toContain(`Codex native role routing is ${testCase.reportedStatus}`);
        } else {
          expect(res.stderr).not.toContain("Codex native role routing is");
        }
      } finally {
        rmSync(envRoot.root, { recursive: true, force: true });
      }
    }
  }, 30000);

  test("accepts the top-level evidence pointer written by a real SubagentStart handler", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-hook-e2e");
    try {
      writeFixturePolicy(envRoot.root);
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        copyFileSync(
          join(ROOT, ".codex", "agents", `${agent}.toml`),
          join(envRoot.home, ".codex", "agents", `${agent}.toml`),
        );
      }
      const collector = () => createStateInputCollector({
        repoRoot: envRoot.root,
        resolveEffectiveState: () => resolveHookEffectiveState(envRoot.root, Date.now()),
      });
      const hook = runSubagentContext({
        collector: collector(),
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
          HOOK_HOST: "codex",
        },
        payload: {
          hook_event_name: "SubagentStart",
          session_id: "session-hook-e2e",
          turn_id: "turn-hook-e2e",
          agent_id: "agent-hook-e2e",
          agent_type: "harness-evaluator",
          model: "gpt-6.3-astra",
        },
        identity: { host: "codex", sessionId: "session-hook-e2e", runId: null, turnId: "turn-hook-e2e" },
      });
      expect(hook.exitCode).toBe(0);
      expect(hook.additionalContext).toContain("[repo-harness:native-role-routing] verified");

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "codex", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.native_role_routing.status).toBe("verified");
      expect(report.tools.agent_fleet.native_role_routing.observations).toEqual([
        expect.objectContaining({
          agent_type: "harness-evaluator",
          observed_model: "gpt-6.3-astra",
          reasoning_effort_status: "configured_unverified",
        }),
      ]);

      const incompleteHook = runSubagentContext({
        collector: collector(),
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
          HOOK_HOST: "codex",
        },
        payload: {
          hook_event_name: "SubagentStart",
          session_id: "session-hook-e2e",
          agent_type: "harness-evaluator",
          model: "gpt-5.6-luna",
        },
        identity: { host: "codex", sessionId: "session-hook-e2e", runId: null, turnId: null },
      });
      expect(incompleteHook.additionalContext).toContain("[repo-harness:native-role-routing] unverified");

      const incompleteRes = spawnSync("bash", [SCRIPT, "--json", "--host", "codex", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(incompleteRes.status).toBe(2);
      const incompleteReport = JSON.parse(incompleteRes.stdout);
      expect(incompleteReport.tools.agent_fleet.native_role_routing.status).toBe("unverified");
      expect(incompleteReport.tools.agent_fleet.native_role_routing.observations).toHaveLength(2);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("does not revive a historical canary when the current evidence scope is empty", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-role-aggregate");
    try {
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        copyFileSync(join(ROOT, ".codex", "agents", `${agent}.toml`), join(envRoot.home, ".codex", "agents", `${agent}.toml`));
      }
      const delegationRoot = join(envRoot.root, ".ai", "harness", "delegation");
      const previousDir = join(delegationRoot, "role-routing", "previous");
      mkdirSync(previousDir, { recursive: true });
      const base = {
        schema_version: 1,
        required: true,
        turn_id: "turn-a",
        reasoning_effort_status: "configured_unverified",
        checked_at: "2026-07-12T00:00:00.000Z",
      };
      writeFileSync(join(previousDir, "negative.json"), `${JSON.stringify({
        ...base,
        status: "unavailable",
        reason: "default child",
        agent_id: "agent-negative",
        agent_type: "default",
        observed_model: "gpt-5.6-sol",
        configured_model: null,
        config_path: null,
        config_sha256: null,
      })}\n`);
      writeFileSync(join(previousDir, "verified.json"), `${JSON.stringify({
        ...base,
        status: "verified",
        reason: "verified child",
        agent_id: "agent-verified",
        agent_type: "harness-evaluator",
        observed_model: "gpt-5.6-sol",
        configured_model: "gpt-5.6-sol",
        config_path: join(envRoot.home, ".codex", "agents", "harness-evaluator.toml"),
        config_sha256: sha256File(join(envRoot.home, ".codex", "agents", "harness-evaluator.toml")),
      })}\n`);
      mkdirSync(join(delegationRoot, "role-routing", "empty-current"), { recursive: true });
      writeFileSync(join(delegationRoot, "native-role-routing.json"), `${JSON.stringify({
        schema_version: 1,
        required: true,
        status: "unverified",
        reason: "awaiting observations",
        evidence_dir: "role-routing/empty-current",
        reasoning_effort_status: "configured_unverified",
      })}\n`);

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "codex", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(res.status).toBe(2);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.native_role_routing.status).toBe("unverified");
      expect(report.tools.agent_fleet.native_role_routing.observations).toHaveLength(0);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("fails closed when the native evidence pointer targets a missing scope", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-role-dangling");
    try {
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        copyFileSync(join(ROOT, ".codex", "agents", `${agent}.toml`), join(envRoot.home, ".codex", "agents", `${agent}.toml`));
      }
      const delegationRoot = join(envRoot.root, ".ai", "harness", "delegation");
      mkdirSync(delegationRoot, { recursive: true });
      writeFileSync(join(delegationRoot, "native-role-routing.json"), `${JSON.stringify({
        schema_version: 1,
        required: true,
        status: "unverified",
        reason: "awaiting observations",
        evidence_dir: "role-routing/missing-current",
        reasoning_effort_status: "configured_unverified",
      })}\n`);

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "codex", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(res.status).toBe(2);
      const report = JSON.parse(res.stdout);
      expect(report.tools.agent_fleet.native_role_routing.status).toBe("invalid");
      expect(report.tools.agent_fleet.native_role_routing.reason).toContain("missing directory");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("classifies Claude agent drift against the packaged repo-owned source without network access", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-updates");
    try {
      const localContent: Record<string, string> = {};
      for (const agent of MANAGED_AGENTS) {
        localContent[agent] = readFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), "utf-8");
      }
      localContent["harness-evaluator"] += "\n# local drift\n";

      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        writeFileSync(join(envRoot.home, ".claude", "agents", `${agent}.md`), localContent[agent]);
        writeFileSync(join(envRoot.home, ".codex", "agents", `${agent}.toml`), `name = "${agent}"\n`);
      }

      const res = spawnSync("bash", [SCRIPT, "--json", "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      const claude = report.tools.agent_fleet.hosts.claude;
      expect(claude.update_status).toBe("drift");
      expect(claude.drift_agents).toEqual(["harness-evaluator"]);
      expect(claude.synced_agents).toEqual([
        "explorer",
        "deep-reasoner",
      ]);
      expect(claude.source_missing_agents).toEqual([]);
      expect(claude.user_managed_agents).toEqual([]);
      const codex = report.tools.agent_fleet.hosts.codex;
      expect(codex.update_status).toBe("not-applicable");
      expect(codex.drift_agents).toEqual([]);
      expect(codex.synced_agents).toEqual([]);
      expect(codex.user_managed_agents).toEqual([]);

      expect(readFileSync(SCRIPT, "utf-8")).not.toContain("Fable-agents");
      expect(readFileSync(SCRIPT, "utf-8")).not.toContain("fetchAgentFleetUpstream");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("exempts files covered by a valid user-managed receipt from drift and reports up-to-date", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-receipt-valid");
    try {
      const localContent: Record<string, string> = {};
      for (const agent of MANAGED_AGENTS) {
        localContent[agent] = readFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), "utf-8");
      }
      localContent["deep-reasoner"] += "\n# user-managed customization\n";
      localContent["explorer"] += "\n# user-managed customization\n";

      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        writeFileSync(join(envRoot.home, ".claude", "agents", `${agent}.md`), localContent[agent]);
        writeFileSync(join(envRoot.home, ".codex", "agents", `${agent}.toml`), `name = "${agent}"\n`);
      }

      writeUserManagedRecords(envRoot.home, [
        {
          path: join(envRoot.home, ".claude", "agents", "deep-reasoner.md"),
          sha256: sha256Text(localContent["deep-reasoner"]),
        },
        {
          path: join(envRoot.home, ".claude", "agents", "explorer.md"),
          sha256: sha256Text(localContent["explorer"]),
        },
      ]);

      const res = spawnSync("bash", [SCRIPT, "--json", "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      const claude = report.tools.agent_fleet.hosts.claude;
      expect(claude.update_status).toBe("up-to-date");
      expect(claude.drift_agents).toEqual([]);
      expect(claude.user_managed_agents).toEqual(["explorer", "deep-reasoner"]);
      expect(claude.synced_agents).toEqual([
        "harness-evaluator",
      ]);
      expect(claude.source_missing_agents).toEqual([]);
      expect(claude.update_reason).toContain("explorer, deep-reasoner");
      const codex = report.tools.agent_fleet.hosts.codex;
      expect(codex.user_managed_agents).toEqual([]);

      const textRes = spawnSync("bash", [SCRIPT, "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });
      expect(textRes.status).toBe(0);
      expect(textRes.stdout).toContain("user-managed (receipt): explorer, deep-reasoner");
      expect(textRes.stdout).not.toContain("updates: drift");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("keeps drift when a receipt entry's sha256 no longer matches the installed file", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-receipt-stale-hash");
    try {
      const localContent: Record<string, string> = {};
      for (const agent of MANAGED_AGENTS) {
        localContent[agent] = readFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), "utf-8");
      }
      const acceptedContent = `${localContent["harness-evaluator"]}\n# accepted customization\n`;
      localContent["harness-evaluator"] = `${acceptedContent}\n# edited again after acceptance\n`;

      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        writeFileSync(join(envRoot.home, ".claude", "agents", `${agent}.md`), localContent[agent]);
        writeFileSync(join(envRoot.home, ".codex", "agents", `${agent}.toml`), `name = "${agent}"\n`);
      }

      // The record holds the hash of the previously accepted bytes, not the
      // file's current (further-edited) content, so it must not exempt it.
      writeUserManagedRecords(envRoot.home, [
        {
          path: join(envRoot.home, ".claude", "agents", "harness-evaluator.md"),
          sha256: sha256Text(acceptedContent),
        },
      ]);

      const res = spawnSync("bash", [SCRIPT, "--json", "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      const claude = report.tools.agent_fleet.hosts.claude;
      expect(claude.update_status).toBe("drift");
      expect(claude.drift_agents).toEqual(["harness-evaluator"]);
      expect(claude.user_managed_agents).toEqual([]);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("fails closed on a malformed ledger and exempts nothing even if a hash would otherwise match", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-fleet-receipt-invalid");
    try {
      const localContent: Record<string, string> = {};
      for (const agent of MANAGED_AGENTS) {
        localContent[agent] = readFileSync(join(FLEET_SOURCE_DIR, `${agent}.md`), "utf-8");
      }
      localContent["deep-reasoner"] += "\n# user-managed customization\n";

      mkdirSync(join(envRoot.home, ".claude", "agents"), { recursive: true });
      mkdirSync(join(envRoot.home, ".codex", "agents"), { recursive: true });
      for (const agent of MANAGED_AGENTS) {
        writeFileSync(join(envRoot.home, ".claude", "agents", `${agent}.md`), localContent[agent]);
        writeFileSync(join(envRoot.home, ".codex", "agents", `${agent}.toml`), `name = "${agent}"\n`);
      }

      // The hash matches the current file exactly, but the record's shape is
      // invalid: the whole ledger must be rejected rather than exempting the
      // one entry that "would" match.
      writeUserManagedRecords(
        envRoot.home,
        [
          {
            path: join(envRoot.home, ".claude", "agents", "deep-reasoner.md"),
            sha256: sha256Text(localContent["deep-reasoner"]),
          },
        ],
        false
      );

      const res = spawnSync("bash", [SCRIPT, "--json", "--check-updates", "--host", "both"], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      const claude = report.tools.agent_fleet.hosts.claude;
      expect(claude.update_status).toBe("drift");
      expect(claude.drift_agents).toEqual(["deep-reasoner"]);
      expect(claude.user_managed_agents).toEqual([]);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("resolves and runs no archctx binary unless the recorded selection includes the architecture plugin", () => {
    const cases: Array<{ name: string; plugins: readonly PluginId[] | null; unreadable?: true; caller?: true; providerLoadFails?: true; status: string; reason: string }> = [
      { name: "no-state", plugins: null, status: "not-selected", reason: "the architecture plugin is not selected; run: rh install" },
      { name: "other-plugin", plugins: ["product"], status: "not-selected", reason: "the architecture plugin is not selected; run: rh install" },
      { name: "unreadable", plugins: null, unreadable: true, status: "selection-unreadable", reason: "the install selection cannot be read" },
      { name: "selected", plugins: ["architecture"], status: "present", reason: "" },
      // An install applies the selection before it records it; its plugin code passes the flag.
      { name: "caller", plugins: null, caller: true, status: "present", reason: "" },
      // The selection reads as selected, but the provider import fails.
      { name: "provider-load", plugins: ["architecture"], providerLoadFails: true, status: "invalid", reason: "the provider resolution did not run: error: Cannot find module" },
    ];
    for (const entry of cases) {
      const envRoot = setupFakeEnvironment(`check-agent-tooling-selection-${entry.name}`, entry.plugins);
      try {
        const log = join(envRoot.root, "plugin-binaries.log");
        writeArchctxRepo(envRoot.root, "registry");
        writeExecutable(envRoot.root, join(envRoot.fakeBin, "archctx"), `#!/bin/sh\necho "archctx $*" >> "${log}"\necho 0.5.13\n`);
        if (entry.unreadable) {
          mkdirSync(join(envRoot.home, ".repo-harness"), { recursive: true });
          writeFileSync(installStateFixturePath({ HOME: envRoot.home }), "{");
        }
        if (entry.providerLoadFails) {
          if (lstatSync(join(envRoot.fakeBin, 'bun')).isSymbolicLink()) unlinkSync(join(envRoot.fakeBin, 'bun'));
          writeExecutable(envRoot.root, join(envRoot.fakeBin, "bun"), `#!/bin/sh\nfor a in "$@"; do case "$a" in */effects/architecture/providers.ts) echo "error: Cannot find module './archctx-runtime'" >&2; exit 1;; esac; done\nexec "${process.execPath}" "$@"\n`);
        }
        const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude", ...(entry.caller ? ["--architecture-selected"] : [])], {
          cwd: envRoot.root,
          encoding: "utf-8",
          env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
        });

        expect(res.status).toBe(0);
        const tools = JSON.parse(res.stdout).tools;
        expect(tools).not.toHaveProperty("codegraph");
        const { archctx } = tools;
        if (entry.status === "present") {
          // The positive control: with the plugin archctx runs its binary.
          expect(readFileSync(log, "utf-8")).toBe("archctx --version\n");
          expect(archctx.status).toBe("present");
          continue;
        }
        if (entry.status === "invalid") {
          expect(archctx.managed).toMatchObject({ status: "invalid", selected: true });
          expect(archctx.managed.reason).toContain(entry.reason);
          expect(archctx.readiness).not.toBe("inactive");
          continue;
        }
        expect(existsSync(log)).toBe(false);
        expect(archctx).toMatchObject({ status: entry.status, readiness: "inactive", plugin: "architecture" });
        expect(archctx.reason).toContain(entry.reason);
      } finally {
        rmSync(envRoot.root, { recursive: true, force: true });
      }
    }
  }, 60000);

  test("reports archctx as present under the registry capability source and keeps strict readiness green", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-archctx-registry");
    try {
      writeArchctxRepo(envRoot.root, "registry");
      installFleetForClaude(envRoot.home);
      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      // archctx is advisory: it never contributes to strictFailures, so a fully
      // ready environment still exits 0 regardless of the archctx status.
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.tools.archctx.status).toBe("present");
      expect(report.tools.archctx.path_copy).toBeNull();
      expect(report.tools.archctx.capability_source).toBe("registry");
      expect(report.tools.archctx.readiness).toBe("advisory");
      expect(report.tools.archctx.nodes_dir_present).toBe(false);
      expect(report.tools.archctx.node_count).toBe(0);
      expect(report.tools.archctx.contracts_package_version).toBe("0.3.0");
      expect(report.tools.archctx.impact.hook_correctness).toBe("unaffected");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("reports the managed archctx and marks a PATH copy of another version as unrelated", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-archctx-path-copy");
    try {
      writeArchctxRepo(envRoot.root, "registry");
      const packageRoot = join(envRoot.root, 'lib', 'node_modules', 'archctx');
      mkdirSync(join(packageRoot, 'bin'), { recursive: true });
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'archctx', version: '0.5.13' }));
      writeExecutable(envRoot.root, join(packageRoot, 'bin', 'archctx'), "#!/bin/sh\necho help\necho help\n");
      symlinkSync(join(packageRoot, 'bin', 'archctx'), join(envRoot.fakeBin, 'archctx'));
      mkdirSync(join(envRoot.root, 'bin'), { recursive: true });
      writeExecutable(envRoot.root, join(envRoot.root, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');
      writeExecutable(envRoot.root, join(envRoot.root, 'bin', 'node'), '#!/bin/sh\nexit 0\n');

      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
      });

      expect(res.status).toBe(0);
      const archctx = JSON.parse(res.stdout).tools.archctx;
      const packaged = JSON.parse(readFileSync(join(ROOT, "node_modules", "archctx", "package.json"), "utf-8"));
      expect(archctx.managed).toMatchObject({
        status: "present",
        version: packaged.version,
        required_version: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).dependencies.archctx,
        node_range: packaged.engines.node,
        command_source: "rh arch projection status --json",
      });
      expect(archctx.path_copy).toMatchObject({ bin_path: join(envRoot.fakeBin, "archctx"), real_path: join(packageRoot, 'bin', 'archctx'), version: "0.5.13", relation: "unrelated" });
      expect(archctx.warnings).toHaveLength(1);
      expect(archctx.warnings[0]).toContain(`PATH archctx 0.5.13 at ${join(envRoot.fakeBin, "archctx")} is unrelated to the managed archctx ${packaged.version}`);
      expect(archctx.reason).toContain(archctx.warnings[0]);
      expect(archctx.status).toBe("present");
      expect(archctx.path_copy.fix_command).toContain(`--prefix '${envRoot.root}' -g uninstall archctx`);
      expect(archctx.readiness).toBe('blocked');
      rmSync(join(envRoot.fakeBin, 'archctx'));
      symlinkSync(archctx.managed.bin_path, join(envRoot.fakeBin, 'archctx'));
      const managed = spawnSync("bash", [SCRIPT, "--json", "--host", "claude"], {
        cwd: envRoot.root, encoding: 'utf8', env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
      });
      const managedArchctx = JSON.parse(managed.stdout).tools.archctx;
      expect(managedArchctx.status).toBe('present');
      expect(managedArchctx.path_copy.relation).toBe('managed');
      expect(managedArchctx.warnings).toEqual([]);
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  // An off-pin nested copy fails on its own; the valid global link stays managed. An off-pin global link
  // stays unrelated, and so does a pinned copy in an ancestor node_modules when the Bun global copy is absent.
  for (const [layout, globalOnPin, nestedOnPin] of [["hoisted only", true, true], ["hoisted plus nested", true, true], ["hoisted plus off-pin nested", true, false], ["off-pin hoisted", false, true], ["ancestor only", true, true]] as const) {
    test(`classifies the PATH link to the Bun global archctx (${layout})`, () => {
      const envRoot = setupFakeEnvironment("check-agent-tooling-archctx-hoisted");
      try {
        writeArchctxRepo(envRoot.root, "registry");
        const packaged = JSON.parse(readFileSync(join(ROOT, "node_modules", "archctx", "package.json"), "utf-8"));
        const writeArchctxCopy = (dir: string, onPin: boolean) => {
          const version = onPin ? packaged.version : "0.0.0-off-pin";
          mkdirSync(join(dir, "bin"), { recursive: true });
          writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "archctx", version, engines: packaged.engines, bin: { archctx: "./bin/archctx.mjs" } }));
          writeExecutable(envRoot.root, join(dir, "bin", "archctx.mjs"), `#!/bin/sh\necho ${version}\n`);
        };
        const globalModules = join(envRoot.home, ".bun", "install", "global", "node_modules");
        const linkedCopy = layout === "ancestor only" ? join(envRoot.home, "node_modules", "archctx") : join(globalModules, "archctx");
        writeArchctxCopy(linkedCopy, globalOnPin);
        symlinkSync(join(linkedCopy, "bin", "archctx.mjs"), join(envRoot.fakeBin, "archctx"));
        // Hoisted only runs the source checkout; hoisted plus nested runs the installed package with its nested copy.
        let script = SCRIPT;
        if (layout.includes("nested")) {
          const packageRoot = join(globalModules, "repo-harness");
          mkdirSync(join(packageRoot, "scripts"), { recursive: true });
          copyFileSync(SCRIPT, join(packageRoot, "scripts", "check-agent-tooling.sh"));
          for (const dir of ["agents", "assets", "src"]) symlinkSync(join(ROOT, dir), join(packageRoot, dir));
          symlinkSync(join(ROOT, "scripts", "lib"), join(packageRoot, "scripts", "lib"));
          writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "repo-harness" }));
          writeArchctxCopy(join(packageRoot, "node_modules", "archctx"), nestedOnPin);
          script = join(packageRoot, "scripts", "check-agent-tooling.sh");
        }

        const res = spawnSync("bash", [script, "--json", "--host", "claude"], {
          cwd: envRoot.root, encoding: "utf-8", env: { ...process.env, HOME: envRoot.home, BUN_INSTALL: "", PATH: envRoot.fakeBin },
        });

        expect(res.status).toBe(0);
        const archctx = JSON.parse(res.stdout).tools.archctx;
        expect(archctx.managed.status).toBe(nestedOnPin ? "present" : "invalid");
        if (globalOnPin && layout !== "ancestor only") {
          expect(archctx.path_copy).toMatchObject({ relation: "managed", fix_command: null, fix_note: null });
          expect(archctx.warnings).toEqual(nestedOnPin ? [] : [expect.stringContaining("Managed archctx is not usable")]);
        } else {
          expect(archctx.path_copy.relation).toBe("unrelated");
          expect(archctx.warnings).toEqual([expect.stringMatching(/is unrelated to the managed archctx .*Remove /)]);
        }
        if (nestedOnPin && globalOnPin && layout !== "ancestor only") expect(archctx.readiness).toBe("advisory");
      } finally {
        rmSync(envRoot.root, { recursive: true, force: true });
      }
    }, 15000);
  }

  test("reports a managed archctx with the right version but a missing binary as invalid", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-archctx-missing-binary");
    try {
      writeArchctxRepo(envRoot.root, "registry");
      // A repo-harness package root whose archctx package declares a binary that is not installed.
      const packageRoot = join(envRoot.root, "package");
      mkdirSync(join(packageRoot, "scripts"), { recursive: true });
      copyFileSync(SCRIPT, join(packageRoot, "scripts", "check-agent-tooling.sh"));
      for (const dir of ["agents", "assets", "src"]) symlinkSync(join(ROOT, dir), join(packageRoot, dir));
      symlinkSync(join(ROOT, "scripts", "lib"), join(packageRoot, "scripts", "lib"));
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "repo-harness" }));
      const packaged = JSON.parse(readFileSync(join(ROOT, "node_modules", "archctx", "package.json"), "utf-8"));
      const archctxRoot = join(packageRoot, "node_modules", "archctx");
      mkdirSync(archctxRoot, { recursive: true });
      writeFileSync(join(archctxRoot, "package.json"), JSON.stringify({ name: "archctx", version: packaged.version, engines: packaged.engines, bin: { archctx: "./bin/archctx.mjs" } }));
      writeExecutable(envRoot.root, join(envRoot.fakeBin, "archctx"), "#!/bin/sh\necho 0.5.13\n");

      const res = spawnSync("bash", [join(packageRoot, "scripts", "check-agent-tooling.sh"), "--json", "--host", "claude"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: { ...process.env, HOME: envRoot.home, PATH: envRoot.fakeBin },
      });

      expect(res.status).toBe(0);
      const archctx = JSON.parse(res.stdout).tools.archctx;
      const missing = join(realpathSync(packageRoot), "node_modules", "archctx", "bin", "archctx.mjs");
      expect(archctx.managed).toMatchObject({ status: "invalid", version: null, bin_path: null, reason: `package-local archctx@${packaged.version} binary is missing: ${missing}` });
      expect(archctx.warnings).toContain(`Managed archctx is not usable: ${archctx.managed.reason}. Run rh update.`);
      // Capability status and PATH ownership are reported independently.
      expect(archctx.status).toBe("present");
      expect(archctx.path_copy).toMatchObject({ relation: "unrelated", fix_command: null });
      expect(archctx.path_copy.fix_note).toContain("package manager that owns it");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("reports archctx as partial when the archcontext source has no model nodes but still exits 0 under strict readiness", () => {
    const envRoot = setupFakeEnvironment("check-agent-tooling-archctx-missing-model");
    try {
      writeArchctxRepo(envRoot.root, "archcontext");
      installFleetForClaude(envRoot.home);
      const res = spawnSync("bash", [SCRIPT, "--json", "--host", "claude", "--strict-readiness"], {
        cwd: envRoot.root,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: envRoot.fakeBin,
        },
      });

      // Advisory proof: a partial archctx status must not add a strict failure.
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.tools.archctx.status).toBe("partial");
      expect(report.tools.archctx.capability_source).toBe("archcontext");
      expect(report.tools.archctx.nodes_dir_present).toBe(false);
      expect(report.tools.archctx.reason).toContain(".archcontext/model/nodes");
      expect(res.stderr).not.toContain("[readiness]");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);
});

test.each([
  // [status, hc --version output, retired policy pin, repair command]
  ["present", `hc ${HC_MIN_VERSION}`, null, undefined],
  ["unavailable", "hc 0.1.15", null, `hc update --version ${HC_MIN_VERSION}`],
  ["unavailable", "not a version", null, undefined],
  ["missing", null, null, "rh update"],
  // The retired repository key is never read: the package pin decides.
  ["present", `hc ${HC_MIN_VERSION}`, "99.0.0", undefined],
  ["unavailable", "hc 0.1.15", "0.1.0", `hc update --version ${HC_MIN_VERSION}`],
])("herdr-core is the required herdr runtime capability: %s (hc %s, retired policy pin %s)", (status, hcVersion, retiredPin, command) => {
  const fixture = setupFakeEnvironment("herdr-core-runtime");
  try {
    rmSync(join(fixture.fakeBin, "hc"));
    if (hcVersion) writeExecutable(fixture.root, join(fixture.fakeBin, "hc"), `#!/bin/sh\nprintf '${hcVersion}\\n'\n`);
    // An explicit utility PATH keeps the developer's herdr and hc installations out of the report.
    for (const utility of ["dirname", "basename", "node", "bun", "git", "bash", "sh", "which", "uname"]) {
      const actual = Bun.which(utility);
      if (actual && !existsSync(join(fixture.fakeBin, utility))) symlinkSync(actual, join(fixture.fakeBin, utility));
    }
    writeFixturePolicy(fixture.root, retiredPin ? { external_tooling: { herdr_core: { min_version: retiredPin } } } : {});
    const result = spawnSync("/bin/bash", [SCRIPT, "--json", "--strict-readiness", "--host", "claude"], {
      cwd: fixture.root, encoding: "utf8", env: { ...process.env, HOME: fixture.home, PATH: fixture.fakeBin }, timeout: 15_000,
    });
    const report = JSON.parse(result.stdout);
    const herdrCore = report.runtime_capabilities.herdr_core;
    expect(herdrCore.name).toBe("hc");
    expect(herdrCore.required).toBe(true);
    expect(herdrCore.status).toBe(status);
    expect(herdrCore.min_version).toBe(HC_MIN_VERSION);
    expect(herdrCore.min_version_source).toBe("package:src/core/terminal/herdr-core-pin.json");
    if (hcVersion) expect(herdrCore.version).toBe(hcVersion);
    expect(herdrCore.command).toBe(command);
    if (status === "present") {
      expect(result.stderr).not.toContain("herdr-core");
    } else {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`hc client is ${status}; ${command ?? `install hc >=${HC_MIN_VERSION}`} and verify hc --version`);
      expect(result.stderr).toContain("Herdr skill readiness is unavailable; install hc first, then run rh update --target claude");
    }
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
}, 20_000);
