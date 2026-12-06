import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { pluginSelectionEnv, recordPluginSelection, seedGlobalPackageFixture } from "../helpers/install-ownership";
import { writeShellExecutableFixture } from "../helpers/repo-fixture";
import { writeFakeHc } from "../helpers/fake-hc";
import { openHostConfigGate } from "../../src/effects/host-config/gate";
import { configureAntigravityCodegraphStep } from "../../src/cli/tools/codegraph";

const ROOT = join(import.meta.dir, "..", "..");
const CLI = join(ROOT, "src/cli/index.ts");

function writeExecutable(temporaryRoot: string, filePath: string, content: string) {
  writeShellExecutableFixture(temporaryRoot, filePath, content);
}

function setupFakeEnvironment(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const home = join(root, "home");
  const fakeBin = join(root, "fakebin");
  mkdirSync(home, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  recordPluginSelection({ HOME: home });
  return { root, home, fakeBin };
}

function writeFakeCodeGraph(fakeBin: string, logFile: string) {
  writeExecutable(fakeBin,
    join(fakeBin, "codegraph"),
    [
      "#!/bin/bash",
      "set -euo pipefail",
      `echo "codegraph $*" >> "${logFile}"`,
      "case \"${1:-}\" in",
      "  \"--version\") echo '0.9.6' ;;",
      "  \"status\") echo 'CodeGraph Status'; echo 'Index is up to date' ;;",
      "  \"init\"|\"sync\"|\"install\") echo 'unexpected mutation' >&2; exit 2 ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n")
  );
}

// check-agent-tooling.sh resolves `skills` from PATH (and only spawns it under
// --probe-skills-cli), so the stub has to be the binary itself, not bunx.
function writeFakeSkillsCli(fakeBin: string) {
  writeExecutable(fakeBin,
    join(fakeBin, "skills"),
    [
      "#!/bin/bash",
      "set -euo pipefail",
      "if [[ \"$*\" == \"ls -g --json\" ]]; then echo '[]'; exit 0; fi",
      "exit 1",
      "",
    ].join("\n")
  );
}

describe("arch codegraph ensure", () => {
  test("--check is read-only and exposes the shared readiness report", () => {
    const envRoot = setupFakeEnvironment("repo-harness-tools-codegraph");
    const logFile = join(envRoot.root, "tool.log");
    try {
      mkdirSync(join(envRoot.home, ".codex"), { recursive: true });
      writeFileSync(join(envRoot.home, ".codex", "config.toml"), "[mcp_servers.codegraph]\ncommand = \"codegraph\"\n");
      writeFakeCodeGraph(envRoot.fakeBin, logFile);
      writeFakeSkillsCli(envRoot.fakeBin);

      const res = spawnSync("bun", [CLI, "arch", "codegraph", "ensure", "--check", "--json", "--repo", ROOT], {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: envRoot.home,
          PATH: `${envRoot.fakeBin}:${process.env.PATH ?? ""}`,
          REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: "0",
        },
      });

      expect(res.status).toBe(0);
      const result = JSON.parse(res.stdout);
      expect(result.read_only).toBe(true);
      expect(result.changed).toBe(false);
      expect(result.codegraph.name).toBe("codegraph");
      expect(result.codegraph.source).toBe("global");
      expect(result.actions).toEqual([]);

      const log = readFileSync(logFile, "utf-8");
      expect(log).toContain("codegraph --version");
      expect(log).toContain("codegraph status .");
      expect(log).not.toContain("codegraph init");
      expect(log).not.toContain("codegraph sync");
      expect(log).not.toContain("codegraph install");
    } finally {
      rmSync(envRoot.root, { recursive: true, force: true });
    }
  }, 15000);

  test("human output names CodeGraph status", () => {
    const res = spawnSync("bun", [CLI, "arch", "codegraph", "ensure", "--check"], {
      cwd: ROOT,
      env: pluginSelectionEnv(),
      encoding: "utf-8",
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CodeGraph:");
    expect(res.stdout).toContain("Source:");
  }, 15000);
});

test.skipIf(process.platform === 'win32')('Antigravity CodeGraph configure checks opt-in, scopes the server, and refuses a linked config', () => {
  const { root, home, fakeBin } = setupFakeEnvironment('antigravity-codegraph');
  try {
    const codegraph = join(fakeBin, 'codegraph');
    const config = join(home, '.gemini', 'config', 'mcp_config.json');
    const log = join(root, 'print-config.log');
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: '0', REPO_HARNESS_CODEGRAPH_GLOBAL_BIN: codegraph, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
    seedGlobalPackageFixture(env);
    writeFakeHc(fakeBin);
    writeFakeSkillsCli(fakeBin);
    const printServer = (command: string) => writeExecutable(fakeBin, codegraph, [
      '#!/bin/bash',
      'set -euo pipefail',
      'case "$*" in',
      '  --version) echo "1.6.4" ;;',
      '  "status .") echo "Index is up to date" ;;',
      `  "install --print-config antigravity") echo "$*" >> "${log}"; printf '%s\\n' "# Add to $HOME/.gemini/config/mcp_config.json" "" '${JSON.stringify({ mcpServers: { codegraph: { command, args: ['serve', '--mcp'] } } })}' ;;`,
      '  *) exit 2 ;;',
      'esac',
    ].join('\n'));
    printServer('/opt/codegraph-first');
    const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: root, env, encoding: 'utf8' });
    const doctor = (status: 'ok' | 'warn' | 'fail' | 'na', detail?: string) => {
      const result = cli('doctor');
      const check = JSON.parse(result.stdout).checks.find((entry: { id: string }) => entry.id === 'antigravity-codegraph-mcp');
      expect(check).toMatchObject({ status });
      if (detail) expect(check.detail).toContain(detail);
      return check.detail as string;
    };
    const target = ['--target', 'antigravity'];
    const user = { personal: { command: 'my-tool' } };
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    const outside = join(root, 'standalone.json');
    const original = JSON.stringify({ mcpServers: user });
    writeFileSync(outside, original);
    symlinkSync(outside, config);
    expect(configureAntigravityCodegraphStep(root, env)).toBeUndefined();
    expect(existsSync(log)).toBe(false);
    doctor('na');
    expect(readFileSync(outside, 'utf8')).toBe(original);

    rmSync(config);
    writeFileSync(config, original);
    const adapters = cli('install', ...target, '--no-external-skills');
    expect(adapters.status, adapters.stdout + adapters.stderr).toBe(0);
    doctor('warn', 'Run rh update --configure-codegraph');
    const customCodegraph = JSON.stringify({ mcpServers: { ...user, codegraph: { command: 'my-codegraph', args: ['serve', '--mcp'] } } });
    writeFileSync(config, customCodegraph);
    const userRemedy = doctor('warn', `Edit mcpServers.codegraph in ${config}`);
    expect(userRemedy).not.toContain('rh update');
    expect(configureAntigravityCodegraphStep(root, env)).toMatchObject({ status: 'skipped', detail: expect.stringContaining('mcpServers.codegraph') });
    expect(readFileSync(config, 'utf8')).toBe(customCodegraph);
    expect(openHostConfigGate({ env }).recorded(config)).toEqual([]);
    writeFileSync(config, original);

    expect(configureAntigravityCodegraphStep(root, env)).toMatchObject({ status: 'ok', detail: 'changed' });
    const args = ['serve', '--mcp', '--path', '.'];
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ mcpServers: { ...user, codegraph: { command: '/opt/codegraph-first', args } } });

    printServer('/opt/codegraph-update');
    expect(configureAntigravityCodegraphStep(root, env)).toMatchObject({ status: 'ok', detail: 'changed' });
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ mcpServers: { ...user, codegraph: { command: '/opt/codegraph-update', args } } });
    doctor('ok');
    rmSync(config);
    symlinkSync(outside, config);
    doctor('fail');
    expect(readFileSync(outside, 'utf8')).toBe(original);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
