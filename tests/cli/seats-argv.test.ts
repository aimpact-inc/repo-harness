import { describe, expect, test } from "bun:test";
import { spawn, spawnSync, type SpawnSyncReturns } from "child_process";
import { createHash } from "crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "os";
import { basename, delimiter, dirname, join } from "path";
import { defaultAutopilotState } from "../../src/core/board/autopilot";
import { planAdvisorSeatDelivery } from "../../src/core/board/seats-dispatch/autopilot-tick-delivery";
import { isAdvisorSeatInReset } from "../../src/effects/board/seats-dispatch/autopilot-store";
import { AGY_READONLY_COMMAND_PREFIXES, AGY_WORKER_COMMAND_PREFIXES, agySeatCommandRules, agySeatLimits, buildSeatLaunch } from "../../src/core/board/seats-dispatch/seat-launch";
import { seatPaneName, seatTabName } from "../../src/core/board/seats-dispatch/seat-pane-name";
import { migrateSeatsConfiguration } from "../../src/effects/board/seats-dispatch/seats-migration";
import { effectiveSeatLaunch } from "../../src/cli/commands/seats-launch";
import { mailboxServicePaths } from "../../src/effects/board/mailbox-paths";
import { takeSeatMailboxKey } from "../../src/effects/seat-mailbox-key";
import { recordWorktree } from "../../src/effects/git/worktree-record";
import { SEAT_SANDBOX_SBPL_HEADER } from "../../src/effects/runtime/seat-sandbox";
import { HANDOFF_SECTIONS, SEAT_RESET_REQUEST_TTL_MS, SEAT_SESSION_SOURCES, seatResetTranscriptBytes, handoffIdentity, isSeatSessionSource, missingHandoffSections, seatHandoffPath, seatHandoffTemplate, seatResetAckPath, seatResetReason, seatResetRelaunchPath, seatResetRequestPath, seatResetSessionStartedPath, seatResetSteps, seatResumePrompt } from "../../src/core/board/seats-dispatch/seat-reset";
import { EDIT_GUARD_SCOPE_SECTION } from "../../src/cli/hook/session-context";
import { SeatResetAckError, SeatResetError, ackSeatReset, readSeatResetAck, readSeatResetSessionStarted, readSeatSession, recordSeatResetSessionStarted, recordSeatSession, runSeatReset, seatResetRequestState, writeSeatResetRequest, type SeatRelaunch, type SeatResetNotify, type SeatResetOptions } from "../../src/effects/board/seats-dispatch/seat-reset";
import { assertBoardPostSeat } from "../../src/cli/commands/board";
import { seatHandoff, seatResetLaunch, seatResetTarget } from "../../src/cli/commands/seats";
import { resolveCouncilMemberSeat } from "../../src/cli/commands/seats-runtime";
import { SEAT_RECOMMENDED_MODELS } from "../../src/core/board/recommended-models";
import { AGY_ADVISOR_ALLOWED_SEAT_TOOLS, AGY_ADVISOR_SEAT_TOOLS, AGY_WORKER_SEAT_TOOLS, DEFAULT_SEATS_CONFIG, LAUNCH_SEAT_IDS, NATIVE_SEATS_PRESET, PI_SUB_AGENT_DEFAULTS, SEAT_IDS, WORKER_SEAT_IDS, decodeSeatsConfig, defaultSeatsConfig, isCouncilSeat, isReviewSeat, isWorkerSeat } from "../../src/core/board/seats-settings";
import { decodeEffectiveSeats } from "../../src/core/board/seats-dispatch/seat-overrides";
import { SEAT_POOL_REASONS, buildSeatPool, decodeSeatPool, emptySeatPoolProbe, resolveDefaultSeatRoute, resolveDefaultSeats, resolveDefaultSeatsFromPool, seatModelBlock, seatPoolRoutes, type SeatPoolProbe } from "../../src/core/board/seats-dispatch/seat-pool";
import { applySeatsSettings, collectSeatPoolSnapshot, readSeatsConfiguration } from "../../src/effects/board/seats-dispatch/seats-configuration";
import { NATIVE_PI_AGENT_DIR_ENV } from "../../src/effects/pi-agent-dir";
import { migrateAdvisorTools, stripRetiredAdvisorTools } from "../../src/core/board/seats-dispatch/seats-settings-migration";
import { SEAT_RANGES } from "../../src/effects/board/seats-dispatch/seats-settings-ranges";
import { repoHarnessRepoIdFor } from "../../src/effects/repo-registry";
import { classifyQuotaReading, decodeCodexRateLimitsResult } from "../../src/core/board/seats-dispatch/quota";
import { effectiveSeatConfig, formatSeatRoutes, seatAccountQuotas, selectSeatRoute } from "../../src/core/board/seats-dispatch/seat-routing";
import { assertPiShell } from "../../src/effects/board/seats-dispatch/pi-shell";
import { runPiUltraSeat } from "../../src/effects/board/seats-dispatch/pi-ultra-launcher";
import { readClaudeQuota } from "../../src/effects/board/quota";
import { buildAntigravityHooks } from "../../src/cli/installer/managed-entries";
import { runUserUninstall } from "../../src/cli/installer/uninstall";
import { openHostConfigGate } from "../../src/effects/host-config/gate";
import { observeEntryIdentity } from "../../src/effects/host-config/whole-path";
import { seedGlobalPackageFixture } from "../helpers/install-ownership";
import { agyCatalogScript, type AgyCatalogFixture } from "../helpers/agy-cli-fixture";
import { removeLaunchHomes, startLaunchedMailboxService } from "../helpers/mailbox-service-fixture";

const CLI = join(import.meta.dir, "..", "..", "src/cli/index.ts");
const HOOK_ENTRY = join(import.meta.dir, "..", "..", "src/cli/hook-entry.ts");

/** A Pi seat launch probes its shell (#2370); a stub shell prints what the probe script prints on a good or a bash 3.2 shell. */
const GOOD_PROBE_OUTPUT = "RESULT[a smile :)\nthen a span `echo INJECTED-BY-BACKTICK`]";
const BAD_PROBE_OUTPUT = "RESULT[a smile :)\nthen a span INJECTED-BY-BACKTICK]";
function stubShell(home: string, name: string, output: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A HOME with an optional seats section, a nested user agent `nested-auditor`, and one enabled plugin
 * `demo` with a nameless agent (`demo:helper`) and a nested agent (`demo:review:security`).
 */
function withHome(seats: unknown, fn: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "seats-argv-"));
  try {
    if (seats !== undefined) {
      mkdirSync(join(home, ".repo-harness"));
      writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({ seats }));
    }
    const plugin = join(home, "plugin");
    mkdirSync(join(plugin, "agents", "review"), { recursive: true });
    mkdirSync(join(plugin, ".claude-plugin"));
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo" }));
    writeFileSync(join(plugin, "agents", "helper.md"), "Body without frontmatter\n");
    writeFileSync(join(plugin, "agents", "review", "security.md"), "---\nname: security\ndescription: Demo\n---\nBody\n");
    mkdirSync(join(home, ".claude", "agents", "review"), { recursive: true });
    writeFileSync(join(home, ".claude", "agents", "review", "audit.md"), "---\nname: nested-auditor\ndescription: Demo\n---\nBody\n");
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "demo@market": true } }));
    writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "demo@market": [{ scope: "user", installPath: plugin }] } }));
    mkdirSync(join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi"), { recursive: true });
    writeFileSync(join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"), "");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "good-shell", GOOD_PROBE_OUTPUT) }));
    mkdirSync(join(home, '.quota-bin'));
    writeFileSync(join(home, 'codex-used'), '51');
    writeFileSync(join(home, 'codex-credits'), 'false');
    writeFileSync(join(home, '.quota-bin', 'codex'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === 'app-server --help') process.exit(0);
if (args === '--version') { console.log('99.0.0'); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
  if (message.method === 'model/list') console.log(JSON.stringify({ id: message.id, result: { data: [{ model: 'gpt-6.1-terra' }], nextCursor: null } }));
  if (message.method === 'config/read') console.log(JSON.stringify({ id: message.id, result: { config: { model: 'gpt-6.1-terra' } } }));
  if (message.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ id: message.id, result: { rateLimits: {
    primary: { usedPercent: Number(require('node:fs').readFileSync(require('node:path').join(process.env.HOME, 'codex-used'), 'utf8')),
      windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 84 * 3600 },
    credits: { hasCredits: require('node:fs').readFileSync(require('node:path').join(process.env.HOME, 'codex-credits'), 'utf8').trim() === 'true',
      unlimited: false, balance: require('node:fs').readFileSync(require('node:path').join(process.env.HOME, 'codex-credits'), 'utf8').trim() === 'true' ? '34410.83' : '0' }
  } } }) + '\\n');
});
`);
    chmodSync(join(home, '.quota-bin', 'codex'), 0o755);
    fn(home);
  } finally {
    removeLaunchHomes([home]);
  }
}

function run(env: Record<string, string>, args: string[], cwd?: string) {
  const { CLAUDE_CONFIG_DIR: _inherited, PI_CODING_AGENT_DIR: _piDirectory, ...base } = process.env;
  const result = spawnSync(process.execPath, [CLI, "seats", "argv", ...args], { env: { ...base, ...env, BUN_INSTALL: join(env.HOME!, '.bun'), PATH: `${join(env.HOME!, '.quota-bin')}${delimiter}${env.PATH ?? base.PATH ?? ''}` }, encoding: "utf8", cwd });
  return { status: result.status, signal: result.signal, error: result.error, stdout: result.stdout, stderr: result.stderr };
}

const argv = (home: string, ...args: string[]) => run({ HOME: home }, args);
const clearQuotaCache = (home: string) => rmSync(join(home, ".repo-harness", "quota", "report.json"), { force: true });

/** Parse the JSON of a child. Without it, the failure names the exit facts of the child, which a bare `JSON.parse` drops (#4347). */
function childJson(child: Pick<ReturnType<typeof run>, "status" | "signal" | "stdout" | "stderr"> & { error?: Error }, stream: "stdout" | "stderr" = "stdout") {
  const facts = () => `exit status ${child.status}, signal ${child.signal ?? "none"}, spawn error ${child.error?.message ?? "none"}, `
    + `stdout bytes ${Buffer.byteLength(child.stdout ?? "", "utf8")}, stderr ${JSON.stringify(child.stderr)}`;
  if (stream === "stdout" && child.status !== 0) throw new Error(`the child failed before its JSON output: ${facts()}`);
  try {
    return JSON.parse(child[stream]);
  } catch (error) {
    throw new Error(`the child gave no complete JSON on ${stream} (${(error as Error).message}): ${facts()}`);
  }
}
const launch = (home: string, seat: string) => childJson(argv(home, seat, "--json"));
/** The values of `flag`, up to the next flag; empty when `flag` is absent. */
function values(args: string[], flag: string): string[] {
  const start = args.indexOf(flag);
  if (start === -1) return [];
  const end = args.findIndex((arg, index) => index > start && arg.startsWith("--"));
  return args.slice(start + 1, end);
}
const tools = (args: string[]) => values(args, "--tools");

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
};

/** The test preload sets REPO_HARNESS_HOME, so the registry of `home` is named explicitly. */
const registryEnv = (home: string) => ({ HOME: home, REPO_HARNESS_HOME: join(home, ".repo-harness") });

/** A primary checkout with one commit, a linked worktree of it, and its registry entry with `panePrefix` when given. */
function withRepository(home: string, panePrefix: string | undefined, fn: (repo: string, worktree: string) => void) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "seats-argv-repo-")));
  const worktree = `${repo}-wt`;
  try {
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "worktree", "add", "-q", worktree);
    const at = "2026-11-03T00:00:00.000Z";
    const entry = { id: repoHarnessRepoIdFor(repo), path: repo, accessMode: "read_only", source: "manual", registeredAt: at, lastSeenAt: at };
    mkdirSync(join(home, ".repo-harness"), { recursive: true });
    writeFileSync(join(home, ".repo-harness", "registered-repos.json"),
      JSON.stringify({ version: 1, authorizationRevision: 0, repos: [panePrefix === undefined ? entry : { ...entry, panePrefix }] }));
    fn(repo, worktree);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}
const denied = (args: string[]) => values(args, "--disallowedTools");
const agent = (launch: { argv: string[] }) => launch.argv.slice(launch.argv.indexOf("env"));
const IS_DARWIN = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";
const LINUX_BWRAP_USABLE = IS_LINUX && spawnSync("bwrap", ["--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore" }).status === 0;
const EXPECTED_CODEX_EDIT_SANDBOX = IS_DARWIN ? "danger-full-access" : "workspace-write";
const EXPECTED_CODEX_RO_SANDBOX = IS_DARWIN ? "danger-full-access" : "read-only";
const CLAUDE_TMP_ONLY_TEMP_ARGS = IS_DARWIN ? [`CLAUDE_CODE_TMPDIR=${realpathSync(tmpdir())}`] : [];
/** `bare` checks and drops the OS sandbox wrapper, shared unset options, and sandbox env markers. */
const UNSET_SEAT = ["env", "-u", "REPO_HARNESS_SEAT", "-u", "REPO_HARNESS_SEAT_REPOSITORY", "-u", "REPO_HARNESS_SEAT_MAILBOX_KEY", "-u", "REPO_HARNESS_SEAT_MODEL", "-u", "REPO_HARNESS_SEAT_EFFORT", "-u", "REPO_HARNESS_SEAT_STARTED_AT",
  "-u", "REPO_HARNESS_SEAT_TOOLS", "-u", "REPO_HARNESS_SEAT_EDIT_SCOPE", "-u", "REPO_HARNESS_SEAT_SANDBOX", "-u", "REPO_HARNESS_SEAT_SANDBOX_POLICY",
  "-u", "PI_SUBAGENT_EXTRA_AGENT_DIRS",
  "-u", "AGY_CLI_DISABLE_AUTO_UPDATE", "-u", "ANTHROPIC_BASE_URL", "-u", "AGY_LLM_GATEWAY_URL", "-u", "AGY_LLM_GATEWAY_API_KEY",
  "-u", "WEBHOOK_URL", "-u", "WEBHOOK_KEY", "-u", "SLACK_WEBHOOK_URL", "-u", "DISCORD_WEBHOOK_URL",
  "-u", "TELEGRAM_BOT_TOKEN", "-u", "TELEGRAM_CHAT_ID", "-u", "CLOUDFLARE_ACCOUNT_ID", "-u", "CLOUDFLARE_API_TOKEN", "-u", "OSC7577_TOKEN"];
const UNSET_SEAT_WRAPPED = ["env", "-u", "REPO_HARNESS_SEAT", "-u", "REPO_HARNESS_SEAT_REPOSITORY", "-u", "REPO_HARNESS_SEAT_MODEL", "-u", "REPO_HARNESS_SEAT_EFFORT", "-u", "REPO_HARNESS_SEAT_STARTED_AT",
  "-u", "REPO_HARNESS_SEAT_TOOLS", "-u", "REPO_HARNESS_SEAT_EDIT_SCOPE", "-u", "REPO_HARNESS_SEAT_SANDBOX", "-u", "REPO_HARNESS_SEAT_SANDBOX_POLICY",
  "-u", "PI_SUBAGENT_EXTRA_AGENT_DIRS",
  "-u", "AGY_CLI_DISABLE_AUTO_UPDATE", "-u", "ANTHROPIC_BASE_URL", "-u", "AGY_LLM_GATEWAY_URL", "-u", "AGY_LLM_GATEWAY_API_KEY",
  "-u", "WEBHOOK_URL", "-u", "WEBHOOK_KEY", "-u", "SLACK_WEBHOOK_URL", "-u", "DISCORD_WEBHOOK_URL",
  "-u", "TELEGRAM_BOT_TOKEN", "-u", "TELEGRAM_CHAT_ID", "-u", "CLOUDFLARE_ACCOUNT_ID", "-u", "CLOUDFLARE_API_TOKEN", "-u", "OSC7577_TOKEN"];
/** Every native `agy` launch pins its own switch, so an exported `false` cannot leave the background updater running (#3705). */
const AGY_NO_AUTO_UPDATE = "AGY_CLI_DISABLE_AUTO_UPDATE=true";
function unwrapSandboxPrefix(args: string[]): { readonly inner: string[]; readonly policyPath?: string } {
  if (args[1]?.endsWith("/pi-ultra-launcher.ts")) return { inner: args.slice(3) };
  if (args[0] === "/usr/bin/sandbox-exec") {
    expect(args[1]).toBe("-f");
    expect(args[2]).toMatch(/\.sb$/u);
    return { inner: args.slice(3), policyPath: args[2] };
  }
  if (args[0] === "bwrap") {
    const sep = args.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    return { inner: args.slice(sep + 1) };
  }
  return { inner: args };
}
function stripSandboxEnv(args: string[]): string[] {
  return args.filter(arg => !arg.startsWith("REPO_HARNESS_SEAT_SANDBOX=") && !arg.startsWith("REPO_HARNESS_SEAT_SANDBOX_POLICY="));
}
function bare(args: string[]): unknown[] {
  const { inner, policyPath } = unwrapSandboxPrefix(args);
  const expectedUnset = inner.includes("REPO_HARNESS_SEAT_MAILBOX_KEY") ? UNSET_SEAT : UNSET_SEAT_WRAPPED;
  expect(inner.slice(0, expectedUnset.length)).toEqual(expectedUnset);
  const rest = inner.slice(expectedUnset.length);
  if (policyPath !== undefined) {
    expect(rest).toContain("REPO_HARNESS_SEAT_SANDBOX=darwin");
    expect(rest).toContain(`REPO_HARNESS_SEAT_SANDBOX_POLICY=${policyPath}`);
  } else if (args[0] === "bwrap") {
    expect(rest).toContain("REPO_HARNESS_SEAT_SANDBOX=linux");
  }
  return stripSandboxEnv(rest);
}

const AGY_ADVISOR = { runtime: "agy", model: "gemini-4-neon-high", advisor_model: null, effort: null, tools: AGY_ADVISOR_SEAT_TOOLS, fleet: [] } as const;
const AGY_ORCHESTRATOR = { ...AGY_ADVISOR, tools: ["gh", "mcp", "net", "read", "shell", "tasks"] } as const;
const AGY_WORKER = { runtime: "agy", model: "gemini-4-neon-high", advisor_model: null, effort: null, tools: ["edit", "gh", "net", "read", "shell"], fleet: [] } as const;
const AGY_WORKER_NO_GH = { ...NATIVE_SEATS_PRESET["worker-light"]!, effort: "xhigh", tools: ["edit", "net", "read", "shell"] } as const;
const AGY_FALLBACK = { runtime: "agy", model: "gemini-helium-xhigh", advisor_model: null, effort: null, tools: ["net", "read", "shell"], fleet: [] } as const;
const PI_ULTRA_ADVISOR = { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["mcp", "net", "read", "shell"], fleet: ["deep-reasoner", "explorer"] } as const;
const PI_ULTRA_WORKER_NEON = { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: ["explorer"] } as const;
const PI_ULTRA_WORKER_NEON_DEEP = { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: ["explorer"] } as const;
const PI_WORKER_LIGHT = { runtime: "pi", model: "zai/glm-5.3-flash", advisor_model: null, effort: null, tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] } as const;
const PI_ULTRA_SEATS = { ...DEFAULT_SEATS_CONFIG, advisor: { ...PI_ULTRA_ADVISOR, fleet: [] },
  "worker-neon": { ...PI_ULTRA_WORKER_NEON, fleet: [] }, "worker-neon-deep": { ...PI_ULTRA_WORKER_NEON_DEEP, fleet: [] }, "worker-light": PI_WORKER_LIGHT };
const CLAUDE_ADVISOR = { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["mcp", "net", "read", "shell"], fleet: ["deep-reasoner", "explorer"] } as const;
/** A stored council seat whose runtime is `pi` selects the Pi route of each member that has one (#3644). */
const PI_COUNCIL = { runtime: "pi", model: "google-ai-ultra/gemini-4-carbon", advisor_model: null, effort: null, tools: ["net", "read", "shell"], fleet: [] } as const;
const AGY_COUNCIL = { ...PI_COUNCIL, runtime: "agy", model: "gemini-4-carbon-high" } as const;

test.each([
  ["unset", null, { runtime: "agy", model: "gemini-4-carbon-high", effort: null, tools: ["net", "read", "shell"], fleet: [] }],
  ["agy", AGY_COUNCIL, { runtime: "agy", model: "gemini-4-carbon-high", effort: null, tools: ["net", "read", "shell"], fleet: [] }],
  ["Claude", { ...PI_COUNCIL, runtime: "claude", model: "fable", effort: "high" }, { runtime: "agy", model: "gemini-4-carbon-high", effort: null, tools: ["net", "read", "shell"], fleet: [] }],
  ["Codex", { ...PI_COUNCIL, runtime: "codex", model: "gpt-6.3-astra", effort: "high" }, { runtime: "agy", model: "gemini-4-carbon-high", effort: null, tools: ["net", "read", "shell"], fleet: [] }],
  ["Pi (matching Carbon)", { ...PI_COUNCIL, effort: "medium" }, { runtime: "pi", model: "google-ai-ultra/gemini-4-carbon", effort: "medium" }],
  ["Pi (other model)", { ...PI_COUNCIL, model: "magpie/codex/gpt-6.3-astra", effort: "low" }, { runtime: "pi", model: "google-ai-ultra/gemini-4-carbon", effort: "high" }],
] as const)("carbon resolves its catalog route with council runtime %s", (_runtime, council, route) => {
  expect(resolveCouncilMemberSeat("carbon", { ...DEFAULT_SEATS_CONFIG, council }, {})).toMatchObject(route);
});

type AgyFixture = {
  home: string; cwd: string; agy: string; agyLog: string; hooks: string; bundle: string; tab: string; env: NodeJS.ProcessEnv;
  run: (args: string[], extra?: Record<string, string>) => ReturnType<typeof run>;
  configure: (advisor?: unknown, enabled?: boolean, overrides?: Record<string, unknown>) => void;
  catalog: (models: AgyCatalogFixture, version?: string) => void;
  agyInvocations: () => string[][];
  agyAutoUpdateValues: () => (string | null)[];
};

function withAgySeat(callback: (fixture: AgyFixture) => void) {
  return () => withHome(undefined, home => withRepository(home, "rh", (_repo, cwd) => {
    const bin = join(home, "bin");
    const setup = { ...registryEnv(home), PATH: [bin, "/usr/bin", "/bin"].join(delimiter), BUN_INSTALL: join(home, ".bun"), TMPDIR: home };
    mkdirSync(bin);
    mkdirSync(join(cwd, ".ai", "harness"), { recursive: true });
    writeFileSync(join(cwd, ".ai", "harness", "workflow-contract.json"), "{}\n");
    const hooks = join(home, ".gemini", "config", "hooks.json");
    const bundle = join(seedGlobalPackageFixture(setup, { mutable: true }), "dist", "hook-entry.js");
    mkdirSync(dirname(hooks), { recursive: true });
    writeFileSync(hooks, JSON.stringify({ "repo-harness": buildAntigravityHooks(setup) }));
    const configure = (advisor: unknown = AGY_ADVISOR, enabled = true, overrides: Record<string, unknown> = {}) => {
      writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
        agents: { enabled: enabled ? ["antigravity", "claude", "codex", "pi"] : [], uses: { review: [] } },
        seats: { ...DEFAULT_SEATS_CONFIG, advisor, ...overrides },
      }));
    };
    configure();
    const agy = join(bin, "agy");
    const agyLog = join(home, "agy-calls.jsonl");
    const agyUpdateLog = join(home, "agy-auto-update.jsonl");
    const catalog = (models: AgyCatalogFixture, version?: string) => {
      const logPrefix = `require('node:fs').appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`
        + `require('node:fs').appendFileSync(${JSON.stringify(agyUpdateLog)}, JSON.stringify(process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null) + '\\n');\n`;
      const extraScript = `if (command === 'models') process.exit(0);\nprocess.exit(93);\n`;
      writeFileSync(agy, `#!${process.execPath}\n${logPrefix}${agyCatalogScript(models, version, extraScript)}`, { mode: 0o755 });
    };
    const agyInvocations = () => existsSync(agyLog)
      ? readFileSync(agyLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[])
      : [];
    const agyAutoUpdateValues = () => existsSync(agyUpdateLog)
      ? readFileSync(agyUpdateLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string | null)
      : [];
    catalog([
      { id: "gemini-4-neon", efforts: ["high"] },
      { id: "gemini-4-carbon", efforts: ["high"] },
      { id: "gemini-helium", efforts: ["low", "medium", "high", "xhigh"] },
    ]);
    const tab = join(home, "tab.json");
    writeFileSync(join(bin, "herdr-app"), `#!${process.execPath}
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ spaces: [{ id: 'sp1', name: 'rh', folder: ${JSON.stringify(cwd)}, machine: null, active: true, tabs: [] }] }));
  process.exit(0);
}
const args = JSON.parse(process.argv[4]);
require('node:fs').appendFileSync(${JSON.stringify(tab)}, JSON.stringify(args) + '\\n');
if (process.env.AGY_HERDR_FAIL) { console.error(JSON.stringify(args)); process.exit(1); }
console.log(JSON.stringify({ tab: 'tb1', terminal: 't9', args }));
`, { mode: 0o755 });
    const run = (args: string[], extra: Record<string, string> = {}) => {
      const result = spawnSync(process.execPath, [CLI, "seats", ...args], { cwd, env: { ...setup, ...extra }, encoding: "utf8", timeout: 40_000 });
      return { status: result.status, signal: result.signal, error: result.error, stdout: result.stdout, stderr: result.stderr };
    };
    callback({ home, cwd, agy, agyLog, hooks, bundle, tab, env: setup, run, configure, catalog, agyInvocations, agyAutoUpdateValues });
  }));
}

function agyTabArgs(cwd: string, task = "Private first turn"): string[] {
  return ["launch", "advisor", "--cwd", cwd, "--task", task, "--json"];
}

describe.skipIf(process.platform === "win32")("agy multi-seat launch", () => {
  test("renders the exact labeled and unlabeled advisor argv and sends the first task once through Herdr", withAgySeat(f => {
    const task = "Private first turn";
    const labels = ["--repository-id", "1186405141"];
    const raw = f.run(["argv", "advisor", ...labels, "--json"]);
    expect(raw.status, raw.stderr).toBe(0);
    const labeled = JSON.parse(raw.stdout);
    expect(labeled.argv).not.toContain("--add-dir");
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);
    const settings = { trustedWorkspaces: [f.cwd], permissions: {
      "allow": [
        "command(hc ls)",
        "command(hc get)",
        "command(hc read)",
        "command(hc file read)",
        "command(hc wait)",
        "command(hc send)",
        "command(git log)",
        "command(git show)",
        "command(git diff)",
        "command(git status)",
        "command(git grep)",
        "command(git rev-parse)",
        "command(git ls-remote)",
        "command(git fetch)",
        "command(gh pr view)",
        "command(gh pr list)",
        "command(gh pr checks)",
        "command(gh pr diff)",
        "command(gh issue view)",
        "command(gh issue list)",
        "command(gh run view)",
        "command(gh run list)",
        "command(rh board read)",
        "command(rh board attention --parent)",
        "command(rh board parents)",
        "command(rh board cluster)",
        "command(rh board seats)",
        "command(rh board retro)",
        "command(rh doctor)",
        "command(rh quota)",
        "command(rh seats pool)",
        "command(rh mail)",
        "command(rh ask)",
        "command(rh arch projection status)",
        "command(rh arch debt)",
        "command(rh arch refactor recommendations)",
        "command(rh arch refactor list)",
        "command(rh arch refactor show)",
        "command(rh arch module list)",
        "command(rh arch module review-prompt)",
        "command(rg)",
        "command(ls)",
        "command(cat)",
        "command(rh board triage-check)",
        "command(rh board advisor-timer start)",
        "command(rh autopilot status)",
        "command(herdr-app ls)",
        "command(rh seats council)",
        "command(rh seats reset)",
        "command(rh seats handoff)",
        "command(rh arch refactor decide)",
        "command(rh board post decision)",
        "command(rh board post advisor-plan)",
        "command(rh board post hold)",
        "command(rh board post release-set-go)",
        "command(gh issue create)"
      ],
      "deny": [
        "command(gh issue close)",
        "command(gh issue comment)",
        "command(gh issue edit)",
        "command(gh pr close)",
        "command(gh pr comment)",
        "command(gh pr create)",
        "command(gh pr edit)",
        "command(gh pr merge)",
        "command(gh pr review)",
        "command(gh release create)",
        "command(git push)",
        "command(rh board --parent)",
        "command(rh board attention start)",
        "command(rh board merge)",
        "command(rh board dispatch)",
        "command(rh board review)",
        "command(rh board triage-apply)",
        "command(rh board closeout)",
        "command(rh board reap)",
        "command(rh board migrate-dependencies)",
        "command(rh seats launch)",
        "command(rh publication merge)",
        "command(rh review collect)",
        "command(rh review publish)",
        "command(gh run rerun)",
        "command(git reset --hard)",
        "command(git clean)",
        "command(rh board post plan)",
        "command(rh board post release)",
        "command(rh board post disposition)",
        "command(rh board post question)",
        "command(gh api)"
      ]
    } };
    for (const mutating of ["rh board --parent", "rh board attention start", "rh board dispatch", "rh board review", "rh board merge", "rh board closeout", "rh board reap", "rh board post", "rh board post plan", "rh board migrate-dependencies", "rh seats launch", "rh seats consult", "gh api", "gh issue comment", "gh pr comment"]) {
      expect(settings.permissions.allow).not.toContain(`command(${mutating})`);
    }
    expect(AGY_READONLY_COMMAND_PREFIXES.some(prefix => "rh board --parent 123 merge".startsWith(prefix))).toBe(false);
    expect(AGY_WORKER_COMMAND_PREFIXES.some(prefix => ["git", "gh", "hc", "rh"].includes(prefix))).toBe(false);
    expect(AGY_READONLY_COMMAND_PREFIXES.some(prefix => ["git", "gh", "hc", "rh"].includes(prefix))).toBe(false);
    expect(settings.permissions.allow).toEqual(expect.arrayContaining([
      "command(rh board read)", "command(rh board triage-check)", "command(rh board post decision)",
      "command(rh board post advisor-plan)", "command(rh board post hold)", "command(rh board post release-set-go)", "command(rh board advisor-timer start)",
      "command(rh autopilot status)", "command(herdr-app ls)", "command(gh issue create)",
    ]));
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([
      "command(rh board --parent)", "command(rh board attention start)", "command(gh api)",
      "command(gh issue comment)", "command(gh pr comment)",
    ]));
    const executable = [f.agy, "--dangerously-skip-permissions", "--model", "gemini-4-neon-high",
      "--settings", JSON.stringify(settings)];
    const seatEnv = ["REPO_HARNESS_SEAT=advisor", "REPO_HARNESS_SEAT_TOOLS=edit,gh,mcp,net,read,shell", "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only"];
    expect(stripSandboxEnv(agent(labeled))).toEqual([...UNSET_SEAT_WRAPPED, ...seatEnv, "REPO_HARNESS_SEAT_REPOSITORY=1186405141",
      "REPO_HARNESS_SEAT_MODEL=gemini-4-neon-high", AGY_NO_AUTO_UPDATE, ...executable]);
    expect(labeled.brief).toContain("Edit only your own temporary scratch files under /tmp/rh-triage/");
    expect(labeled.brief).not.toContain("/tmp/repo-harness-advisor/plans/");
    expect(labeled.brief).toContain("Never edit repository source.");
    expect(labeled.brief).toContain("Never read auth or credential files.");
    expect(labeled.brief).toContain("Follow the handoff steps printed by the Stop hook or rh seats handoff");
    const unlabeled = f.run(["argv", "advisor", "--json"]);
    expect(unlabeled.status, unlabeled.stderr).toBe(0);
    const unlabeledArgv = JSON.parse(unlabeled.stdout).argv as string[];
    if (IS_DARWIN) expect(unlabeledArgv[0]).toBe("/usr/bin/sandbox-exec");
    if (IS_LINUX) expect(unlabeledArgv[0]).toBe("bwrap");
    expect(bare(unlabeledArgv)).toEqual([...seatEnv, AGY_NO_AUTO_UPDATE, ...executable]);
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    const opened = f.run([...agyTabArgs(f.cwd, task), ...labels]);
    expect(opened.status, opened.stderr).toBe(0);
    expect(JSON.parse(readFileSync(f.tab, "utf8"))).toEqual({ name: labeled.tab, space: "sp1", folder: f.cwd,
      focus: false, argv: [...labeled.argv, "-i", task] });
    expect(opened.stdout).not.toContain(task);
    expect(JSON.parse(opened.stdout).placement).toEqual({ tab: "tb1", terminal: "t9" });
  }));

  test.each(["advisor", "worker-neon"] as const)("a native agy %s launch and its catalog probe force AGY_CLI_DISABLE_AUTO_UPDATE=true over a shell that exports false", seat => withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { "worker-neon": AGY_WORKER });
    const inherited = { AGY_CLI_DISABLE_AUTO_UPDATE: "false" };
    const raw = f.run(["argv", seat, "--json"], inherited);
    expect(raw.status, raw.stderr).toBe(0);
    const argv = JSON.parse(raw.stdout).argv as string[];
    if (IS_DARWIN) expect(argv[0]).toBe("/usr/bin/sandbox-exec");
    if (IS_LINUX) expect(argv[0]).toBe("bwrap");
    const innerArgv = agent({ argv });
    expect(innerArgv.slice(0, UNSET_SEAT.length)).toEqual(UNSET_SEAT);
    expect(argv).toContain(AGY_NO_AUTO_UPDATE);
    // The stub exits 93 for any argv other than its probe and catalog answers, and records the switch every time.
    const execArgv = IS_LINUX && !LINUX_BWRAP_USABLE ? innerArgv : argv;
    const launched = spawnSync(execArgv[0]!, execArgv.slice(1), { env: { ...f.env, ...inherited }, encoding: "utf8" });
    expect(launched.status).toBe(93);
    expect(f.agyInvocations().some(call => call[0] === "--dangerously-skip-permissions")).toBe(true);
    const observed = f.agyAutoUpdateValues();
    expect(observed.length).toBeGreaterThan(1);
    expect(observed.every(value => value === "true")).toBe(true);
  })());

  test("native agy default advisor probes the agy catalog once across default resolution, launch check, and uncached quota, while seats overrides skips probes (#4031)", withAgySeat(f => {
    writeFileSync(join(f.home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["antigravity"], uses: { review: [] } },
    }));
    f.catalog([{ id: "gemini-4-neon", efforts: ["xhigh"] }]);
    const raw = f.run(["argv", "advisor", "--json"]);
    expect(raw.status, raw.stderr).toBe(0);
    expect(JSON.parse(raw.stdout)).toMatchObject({ seat: "advisor", runtime: "agy", source: "defaults" });
    const calls = f.agyInvocations();
    expect(calls.filter(call => call[0] === "acp")).toHaveLength(1);
    expect(calls.filter(call => call[0] === "-p" && call[1] === "/usage")).toHaveLength(1);

    const overrides = f.run(["overrides", "--json"]);
    expect(overrides.status, overrides.stderr).toBe(0);
    expect(f.agyInvocations()).toHaveLength(calls.length);
  }));

  test("renders the native orchestrator argv, command rules and read-only edit scope", withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { orchestrator: AGY_ORCHESTRATOR });
    const raw = f.run(["argv", "orchestrator", "--repository-id", "1186405141", "--json"]);
    expect(raw.status, raw.stderr).toBe(0);
    const launch = JSON.parse(raw.stdout);
    expect(launch).toMatchObject({ seat: "orchestrator", runtime: "agy" });
    const argv = agent(launch);
    expect(argv).toEqual(expect.arrayContaining([
      "REPO_HARNESS_SEAT=orchestrator", "REPO_HARNESS_SEAT_TOOLS=gh,mcp,net,read,shell,tasks", "REPO_HARNESS_SEAT_EDIT_SCOPE=none",
    ]));
    expect(argv).not.toContain("--add-dir");
    expect(argv).not.toContain("--agent");
    expect(launch.brief).toContain("Never edit repository files.");
    expect(launch.brief).toContain("triage queue in your own scratch files under /tmp");
    const { permissions } = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    expect(permissions.allow).toEqual(expect.arrayContaining([
      "command(rh board attention)", "command(rh board dispatch)", "command(rh board review)",
      "command(rh seats launch)", "command(rh publication merge)", "command(rh review collect)",
      "command(rh worktrees clean)", "command(git worktree list)", "command(gh issue edit)", "command(gh run rerun)",
    ]));
    expect(permissions.deny).toEqual([
      "command(git reset --hard)", "command(git clean)", "command(gh release create)",
      "command(npm publish)", "command(bun publish)", "write_file(*)",
    ]);
  }));

  test.each(["advisor", "orchestrator"] as const)("the native agy %s can write and hash a handoff through its CLI", seat => withAgySeat(f => {
    const advisor = { ...AGY_ADVISOR, tools: AGY_ADVISOR.tools.filter(tool => tool !== "edit") };
    f.configure(advisor, true, { orchestrator: AGY_ORCHESTRATOR });
    const repository = String(9_400_000_000 + process.pid * 10 + Number(seat === "advisor"));
    const identity = { seat, repository };
    const handoff = seatHandoffPath(identity);
    const request = seatResetRequestPath(identity);
    try {
      const launch = f.run(["argv", seat, "--repository-id", repository, "--json"]);
      expect(launch.status, launch.stderr).toBe(0);
      const argv = agent(JSON.parse(launch.stdout));
      const { permissions } = JSON.parse(argv[argv.indexOf("--settings") + 1]);
      expect(permissions.allow).toContain("command(rh seats handoff)");
      expect(permissions.deny).not.toContain("command(rh seats handoff)");
      expect(argv).not.toContain("--add-dir");
      expect(argv).toContain("REPO_HARNESS_SEAT_EDIT_SCOPE=none");
      expect(permissions.deny).toContain("write_file(*)");
      const env = { ...f.env, ...Object.fromEntries(argv.filter(value => /^REPO_HARNESS_SEAT(?:_REPOSITORY)?=/u.test(value)).map(value => value.split("="))) };
      const transcript = join(f.home, ".gemini", "antigravity-cli", "brain", "handoff-fixture", ".system_generated", "logs", "transcript.jsonl");
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, '{"type":"PLANNER_RESPONSE","input_tokens":100}\n');
      recordSeatSession(identity, { host: "antigravity", sessionId: "handoff-fixture", transcriptPath: transcript,
        source: "startup", model: null, effort: null }, new Date(0));
      writeFileSync(join(f.home, "bin", "rh"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`, { mode: 0o755 });
      const runHandoff = (command: string) => spawnSync("/bin/sh", ["-c", command], { env, cwd: f.cwd, encoding: "utf8" });
      const steps = runHandoff("rh seats handoff");
      expect(steps.status, steps.stderr).toBe(0);
      const heredoc = steps.stdout.match(/rh seats handoff --write <<'RH_HANDOFF'\n[\s\S]*?\nRH_HANDOFF/u)?.[0];
      expect(heredoc).toBeDefined();
      const recorded = readFileSync(request, "utf8");
      const command = heredoc!.replaceAll("<fill in>", "Current state includes a literal $(exit 9).");
      const body = command.split("\n").slice(1, -1).join("\n") + "\n";
      const write = runHandoff(command);
      expect(write.status, write.stderr).toBe(0);
      expect(readFileSync(handoff, "utf8")).toBe(body);
      const receipt = seat === "advisor" ? "RESET-REQUEST" : "HANDOFF-WRITTEN";
      expect(write.stdout).toBe(`${receipt} ${handoff} ${createHash("sha256").update(body).digest("hex")}\n`);
      expect(readFileSync(request, "utf8")).toBe(recorded);
    } finally {
      rmSync(dirname(dirname(handoff)), { recursive: true, force: true });
    }
  })());

  test.each(["missing", "unsupported", "signed out", "unknown", "model absent", "effort mismatch", "outside opt-in", "guard absent", "guard force_ask", "host disabled"])("agy refuses %s before any agent projection or tab", (branch) => withAgySeat(f => {
    let cwd = f.cwd;
    let error: string;
    switch (branch) {
      case "missing": rmSync(f.agy); error = "seat_runtime_missing"; break;
      case "unsupported": f.catalog([], "1.4.9"); error = "seat_runtime_unsupported"; break;
      case "signed out":
        f.configure({ ...AGY_ADVISOR, model: "private-free-id" });
        f.catalog("signed_out");
        error = "seat_runtime_signed_out";
        break;
      case "unknown": f.catalog("malformed"); error = "seat_runtime_unknown"; break;
      case "model absent": f.configure({ ...AGY_ADVISOR, model: "private-free-id" }); error = "seat_model_unavailable"; break;
      case "effort mismatch": f.configure({ ...AGY_ADVISOR, effort: "medium" }); error = "seat_effort_invalid"; break;
      case "outside opt-in": cwd = f.home; error = "seat_checkout_not_opted_in"; break;
      case "guard absent": rmSync(f.hooks); error = "antigravity_guard_unready"; break;
      case "guard force_ask":
        writeFileSync(f.bundle, [
          "const fs = require('node:fs');",
          "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
          "const cmd = input.toolCall?.args?.CommandLine ?? '';",
          "console.log(JSON.stringify(cmd.includes('.env')",
          "  ? { decision: 'deny', reason: 'rh hook: the tool call is refused' }",
          "  : { decision: 'force_ask', reason: '[UserFileGuard] I2: This tool call may overwrite or remove an existing file outside the allowed roots.' }));",
        ].join("\n"));
        error = "antigravity_guard_unready";
        break;
      case "host disabled": f.configure(AGY_ADVISOR, false); error = "seat_runtime_not_enabled"; break;
    }
    const result = f.run(agyTabArgs(cwd));
    expect([result.status, result.stdout, JSON.parse(result.stderr).error]).toEqual([1, "", error]);
    expect(result.stderr).not.toContain("private");
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);
    expect(existsSync(f.tab)).toBe(false);
  })());

  test("native agy refuses 1.5.7 and accepts 1.5.8 with a listed model", withAgySeat(f => {
    const model = [{ id: "gemini-4-neon", efforts: ["high"] }];
    f.catalog(model, "1.5.7");
    const rejected = f.run(["argv", "advisor", "--json"]);
    expect(rejected.status, rejected.stdout).toBe(1);
    expect(JSON.parse(rejected.stderr)).toMatchObject({ error: "seat_runtime_unsupported", message: expect.stringContaining("1.5.8") });
    f.catalog(model, "1.5.8");
    const accepted = f.run(["argv", "advisor", "--json"]);
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout).argv).toContain(f.agy);
  }));

  test("a listed free model launches despite a stale cache, and only the local argv carries it", withAgySeat(f => {
    const model = "private-free-id";
    f.configure({ ...AGY_ADVISOR, model, tools: ["net", "read", "shell"] });
    f.catalog("signed_out");
    const negative = f.run(["pool", "--json"]);
    expect(negative.status, negative.stderr).toBe(0);
    const cache = join(f.home, ".repo-harness", "seats", "pool.json");
    const stale = JSON.stringify({ ...JSON.parse(negative.stdout), collected_at: "2026-01-01T00:00:00.000Z" });
    writeFileSync(cache, stale);
    f.catalog([model]);
    const result = f.run(agyTabArgs(f.cwd));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(model);
    expect(JSON.parse(result.stdout).model).toBe("seats.advisor.model");
    const args = JSON.parse(readFileSync(f.tab, "utf8")).argv;
    expect(args[args.indexOf("--model") + 1]).toBe(model);
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--agent");
    expect(args).toContain("REPO_HARNESS_SEAT_TOOLS=net,read,shell");
    expect(args).toContain("REPO_HARNESS_SEAT_EDIT_SCOPE=none");
    const { permissions } = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(permissions.deny).toEqual(expect.arrayContaining(["write_file(*)", "mcp(*)"]));
    expect(readFileSync(cache, "utf8")).toBe(stale);
  }));

  test("builds an agy advisor relaunch in the existing shell", withAgySeat(f => {
    const repository = "1186405141";
    const source = join(import.meta.dir, "../../src/cli/commands/seats.ts");
    const program = `import { seatResetLaunch } from ${JSON.stringify(source)};
console.log(JSON.stringify(await seatResetLaunch({ seat: "advisor", repository: "${repository}" }, process.env, process.cwd(), false)));`;
    const result = spawnSync(process.execPath, ["--eval", program], { cwd: f.cwd, env: f.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const { argv, model, runtime } = JSON.parse(result.stdout);
    expect(runtime).toBe("agy");
    expect(model).toBe("gemini-4-neon-high");
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv).not.toContain("--add-dir");
    expect(argv).not.toContain("--agent");
    expect(argv).toEqual(expect.arrayContaining([f.agy, "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only", `REPO_HARNESS_SEAT_REPOSITORY=${repository}`]));
    expect(existsSync(f.tab)).toBe(false);
  }));

  test("native agy Carbon advisor preserves its configured model and shares one cached /usage read across argv and launch", withAgySeat(f => {
    f.configure({ ...AGY_ADVISOR, model: "gemini-4-carbon-xhigh", effort: "xhigh" });
    const neonOnly = [{ id: "gemini-4-neon", efforts: ["high"] }];
    const carbon = [{ id: "gemini-4-carbon", efforts: ["xhigh"] }];
    f.catalog(neonOnly);
    const missing = f.run(["argv", "advisor", "--json"]);
    expect([missing.status, JSON.parse(missing.stderr).error]).toEqual([1, "seat_model_unavailable"]);
    f.catalog(carbon);
    const unchanged = f.run(["argv", "advisor", "--json"]);
    expect(unchanged.status, unchanged.stderr).toBe(0);
    const configured = JSON.parse(unchanged.stdout).argv;
    expect(configured[configured.indexOf("--model") + 1]).toBe("gemini-4-carbon-xhigh");
    expect(configured[configured.indexOf("--effort") + 1]).toBe("xhigh");
    const launched = f.run(agyTabArgs(f.cwd));
    expect(launched.status, launched.stderr).toBe(0);
    const calls = f.agyInvocations();
    expect(calls.filter(argv => argv[0] === "-p" && argv[1] === "/usage")).toHaveLength(1);
    for (const argv of calls) {
      expect(argv).not.toContain("/credits");
    }
  }));

  test.each(['claude-opus-5-5-high', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])('launches worker on agy with %s', model => withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { worker: { ...AGY_WORKER, model } });
    f.catalog([model]);
    const result = f.run(['argv', 'worker', '--json']);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ runtime: 'agy', argv: expect.arrayContaining([
      f.agy, '--model', model, `REPO_HARNESS_SEAT_TOOLS=${AGY_WORKER.tools.join(',')}`,
    ]) });
  })());

  test('worker-neon-deep launches the native Neon xhigh preset', withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { 'worker-neon-deep': NATIVE_SEATS_PRESET['worker-neon-deep'] });
    f.catalog([{ id: 'gemini-4-neon', efforts: ['high', 'xhigh'] }]);
    const result = f.run(['argv', 'worker-neon-deep', '--json']);
    expect(result.status, result.stderr).toBe(0);
    const { runtime, argv } = JSON.parse(result.stdout);
    expect(runtime).toBe('agy');
    expect(argv[argv.indexOf('--model') + 1]).toBe('gemini-4-neon-xhigh');
  }));

  test("native agy non-Gemini worker shares one cached /usage read and refuses --owner-exception", withAgySeat(f => {
    const model = "claude-opus-5-5-high";
    git(f.cwd, "remote", "add", "origin", "https://github.com/o/r.git");
    f.configure(AGY_ADVISOR, true, { worker: { ...AGY_WORKER, model } });
    f.catalog([model]);
    const ok = f.run(["argv", "worker", "--json"]);
    expect(ok.status, ok.stderr).toBe(0);
    const args = JSON.parse(ok.stdout).argv;
    expect(args[args.indexOf("--model") + 1]).toBe(model);
    const refused = f.run(["argv", "worker", "--repository-id", "1186405141", "--issue", "3702", "--owner-exception", "https://github.com/o/r/issues/1#issuecomment-1", "--json"]);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: "owner_exception_invalid", message: expect.stringContaining("has no quota reservation to lift") });
    const calls = f.agyInvocations();
    expect(calls.filter(argv => argv[0] === "-p" && argv[1] === "/usage")).toHaveLength(1);
    for (const argv of calls) {
      expect(argv).not.toContain("/credits");
    }
  }));

  test("agy refuses an explicit effort outside the listed model's menu before writing a profile or opening a pane", withAgySeat(f => {
    const model = "gemini-helium";
    f.configure({ ...AGY_ADVISOR, model, effort: "max" });
    f.catalog([{ id: model, efforts: ["low", "medium", "high", "xhigh"] }]);
    const refused = f.run(agyTabArgs(f.cwd));
    expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "seat_effort_invalid"]);
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);
    expect(existsSync(f.tab)).toBe(false);
  }));

  test.each(["explicit override with a different agy on PATH", "official install outside PATH"] as const)(
    "agy catalog check and launch use the same executable for %s", (branch) => withAgySeat(f => {
      const model = "claude-opus-5-5-high";
      f.configure(AGY_ADVISOR, true, { worker: { ...AGY_WORKER, model } });
      const explicit = branch.startsWith("explicit");
      const installation = join(f.home, explicit ? "override" : ".local/bin", "agy");
      mkdirSync(dirname(installation), { recursive: true });
      f.catalog([model]);
      writeFileSync(installation, readFileSync(f.agy), { mode: 0o755 });
      if (explicit) f.catalog(["gemini-4-neon"]);
      else rmSync(f.agy);
      const env: Record<string, string> = explicit ? { OAR_ANTIGRAVITY_BIN: installation } : {};
      const ok = f.run(["argv", "worker", "--json"], env);
      expect(ok.status, ok.stderr).toBe(0);
      const args = JSON.parse(ok.stdout).argv as string[];
      expect(args).toContain(installation);
      expect(args[args.indexOf("--model") + 1]).toBe(model);
      const calls = f.agyInvocations();
      expect(calls.filter(argv => argv[0] === "-p" && argv[1] === "/usage")).toHaveLength(1);
      for (const argv of calls) {
        expect(argv).not.toContain("/credits");
      }
    })(),
  );

  test("native agy workers carry workspace edit scope and gh-aware command rules", withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { "worker-neon": AGY_WORKER, "worker-light": AGY_WORKER_NO_GH });
    const raw = f.run(["argv", "worker-neon", "--repository-id", "1186405141", "--issue", "3377", "--parent", "3375", "--json"]);
    expect(raw.status, raw.stderr).toBe(0);
    const worker = JSON.parse(raw.stdout);
    const workerAgentArgs = stripSandboxEnv(agent(worker));
    expect(workerAgentArgs.slice(0, UNSET_SEAT_WRAPPED.length)).toEqual(UNSET_SEAT_WRAPPED);
    expect(workerAgentArgs.slice(UNSET_SEAT_WRAPPED.length, UNSET_SEAT_WRAPPED.length + 6)).toEqual([
      "REPO_HARNESS_SEAT=worker-neon", "REPO_HARNESS_SEAT_TOOLS=edit,gh,net,read,shell", "REPO_HARNESS_SEAT_EDIT_SCOPE=workspace", "REPO_HARNESS_SEAT_REPOSITORY=1186405141", AGY_NO_AUTO_UPDATE, f.agy,
    ]);
    expect(worker.argv).toContain("--dangerously-skip-permissions");
    expect(worker.argv).not.toContain("--mode");
    expect(worker.argv).not.toContain("accept-edits");
    expect(worker.argv).not.toContain("--add-dir");
    expect(worker.argv).not.toContain("--agent");
    expect(worker.brief).not.toContain("Do not edit files.");
    expect(worker.brief).not.toContain("Do not write to GitHub.");
    expect(worker.brief).toContain("Never read auth or credential files.");
    expect(worker.brief).toContain("Report completion or a blocker to the orchestrator with shell `rh mail send --repository-id '1186405141' --role orchestrator --purpose report --body '<message>'`. Use `--role orchestrator` with no thread argument. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command. If the send fails, keep its error output and the report evidence visible; do not fall back to a pane message. Do not call the native `send_message` tool; run `rh mail send` through `run_command`.");
    expect(worker.brief).not.toContain("hc send");
    expect(worker.brief).not.toContain("--thread-id");
    expect(worker.brief).toContain("Before push or handoff, run the required local checks once in your own worktree: for code without declared checks, use the project typecheck, build, and affected tests where available; for prose only, check the changed documents. Leave full suites and repository-declared host-sensitive checks to CI unless required locally. Report actual commands, outcomes, and gaps.");
    expect(worker.brief).not.toContain("When Stop requests a handoff");
    const parsedSettings = JSON.parse(worker.argv[worker.argv.indexOf("--settings") + 1]);
    expect(parsedSettings.permissions.allow).toEqual(expect.arrayContaining([
      "command(hc ls)", "command(hc send)",
      "command(bun)", "command(git commit)", "command(git push)", "command(gh pr create)", "command(gh run rerun)",
      ...[
        "rh arch projection status", "rh arch projection slice", "rh arch prepare", "rh arch checkpoint", "rh arch complete",
        "rh arch verify", "rh arch debt", "rh arch refactor verify", "rh arch refactor resolve", "rh capability resolve",
        "rh state", "rh doctor", "rh quota", "rh seats pool", "rh mail", "rh ask", "rh run", "bash scripts/check-ci.sh",
        "git worktree list", "git merge-tree",
        "git restore --staged -- ./", "git mv -- ./", "git stash push", "git stash list", "git stash show",
      ].map(command => `command(${command})`),
    ]));
    expect(parsedSettings.permissions.deny).not.toContain("command(git push)");
    expect(parsedSettings.permissions.deny).not.toContain("write_file(*)");
    expect(parsedSettings.permissions.deny).toContain("mcp(*)");
    expect(parsedSettings.permissions.deny).toEqual(expect.arrayContaining([
      "command(rh publication merge)", "command(rh board merge)", "command(gh pr merge)", "command(gh release create)",
      "command(gh issue close)", "command(git reset --hard)", "command(git clean)",
    ]));
    expect(worker.limits).toEqual(agySeatLimits("worker-neon", AGY_WORKER));
    expect(worker.limits.some((limit: { subject: string }) => limit.subject === "edit" || limit.subject === "gh")).toBe(false);

    // Worker with gh disabled denies git push and gh pr create and reports gh: common_commands.
    const noGhRaw = f.run(["argv", "worker-light", "--repository-id", "1186405141", "--issue", "3377", "--json"]);
    expect(noGhRaw.status, noGhRaw.stderr).toBe(0);
    const noGh = JSON.parse(noGhRaw.stdout);
    expect(noGh.argv[noGh.argv.indexOf("--model") + 1]).toBe("gemini-helium-xhigh");
    expect(noGh.argv[noGh.argv.indexOf("--effort") + 1]).toBe("xhigh");
    const noGhSettings = JSON.parse(noGh.argv[noGh.argv.indexOf("--settings") + 1]);
    expect(noGhSettings.permissions.allow).not.toContain("command(git push)");
    expect(noGhSettings.permissions.allow).not.toContain("command(gh pr create)");
    expect(noGhSettings.permissions.allow).not.toContain("command(gh run rerun)");
    expect(noGhSettings.permissions.deny).toEqual(expect.arrayContaining(["command(git push)", "command(gh pr create)", "command(gh pr merge)", "command(gh run rerun)", "command(git reset --hard)"]));
    expect(noGh.limits).toContainEqual({ subject: "gh", level: "common_commands" });
    expect(noGh.limits.some((limit: { subject: string }) => limit.subject === "edit")).toBe(false);
  }));

  test("manual agy gatekeeper launches require rh board review", withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { gatekeeper: { ...AGY_FALLBACK, model: "gemini-4-neon-xhigh" } });
    f.catalog([{ id: "gemini-4-neon", efforts: ["high", "xhigh"] }]);
    const labels = ["--repository-id", "1186405141", "--pr", "42", "--json"];
    for (const args of [
      ["argv", "gatekeeper", ...labels],
      ["launch", "gatekeeper", ...labels, "--cwd", f.cwd, "--task", "Review packet"],
    ]) {
      const refused = f.run(args);
      expect(refused.status, args[0]).toBe(1);
      expect(refused.stdout).toBe("");
      expect(JSON.parse(refused.stderr)).toMatchObject({
        error: "seat_runtime_unsupported",
        message: expect.stringContaining("rh board review"),
      });
    }
    expect(existsSync(f.tab)).toBe(false);
  }));

  test.each([
    ["gatekeeper", "gemini-4-neon-xhigh"],
    ["gatekeeper", "gemini-4-carbon-high"],
    ["gatekeeper-fallback", "gemini-helium-xhigh"],
    ["reviewer", "gemini-helium-xhigh"],
  ] as const)("%s on agy with %s carries its review identity and denies edits", (configured, model) => withAgySeat(f => {
    const reviewSeat = configured === 'reviewer' ? 'reviewer' : 'gatekeeper';
    const labels = { repositoryId: "1186405141", pr: "42" };
    const launchReview = (() => {
      if (configured === "gatekeeper-fallback") {
        f.configure(AGY_ADVISOR, true, {
          gatekeeper: { runtime: "codex", model: "gpt-6.2-sol", advisor_model: null, effort: "high", tools: ["net", "read", "shell"], fleet: [] },
          "gatekeeper-fallback": AGY_FALLBACK,
        });
        writeFileSync(join(f.home, "codex-used"), "97");
        const PATH = [join(f.home, "bin"), join(f.home, ".quota-bin"), "/usr/bin", "/bin"].join(delimiter);
        return () => f.run(["argv", "gatekeeper", "--repository-id", labels.repositoryId, "--pr", labels.pr, "--json"], { PATH });
      }
      const seat = { ...AGY_FALLBACK, model };
      f.configure(AGY_ADVISOR, true, { [configured]: seat });
      f.catalog([model]);
      const seatsSource = join(import.meta.dir, "../../src/cli/commands/seats.ts");
      const launchSource = join(import.meta.dir, "../../src/cli/commands/seats-launch.ts");
      const boundLabels = { ...labels, agyReview: { label: "fixture-binding", startup: join(f.home, "review-startup") } };
      const planned = { id: configured, seat, line: "review fixture route" };
      const script = `import { seatLaunch } from ${JSON.stringify(seatsSource)};
import { writeLaunchError } from ${JSON.stringify(launchSource)};
try {
  console.log(JSON.stringify(await seatLaunch(${JSON.stringify(reviewSeat)}, ${JSON.stringify(boundLabels)}, process.env, process.cwd(), ${JSON.stringify(planned)})));
} catch (error) { writeLaunchError(error); }`;
      return () => spawnSync(process.execPath, ["--eval", script], { cwd: f.cwd, env: f.env, encoding: "utf8" });
    })();
    const raw = launchReview();
    expect(raw.status, raw.stderr).toBe(0);
    const gk = JSON.parse(raw.stdout);
    expect(gk.runtime).toBe("agy");
    const wrapper = gk.argv.find((arg: string) => arg.includes("_RH_KEY=$("));
    if (wrapper?.includes('/bin/mkdir "$4/bound"')) {
      expect(wrapper.indexOf("export REPO_HARNESS_SEAT_MAILBOX_KEY=")).toBeGreaterThan(wrapper.indexOf('/bin/mkdir "$4/bound"'));
    }
    expect(gk.argv[gk.argv.indexOf("--model") + 1]).toBe(model);
    expect(gk.argv).not.toContain("--add-dir");
    expect(gk.argv).not.toContain("--agent");
    expect(agent(gk)).toEqual(expect.arrayContaining([
      `REPO_HARNESS_SEAT=${reviewSeat}`, "REPO_HARNESS_SEAT_TOOLS=net,read,shell", "REPO_HARNESS_SEAT_EDIT_SCOPE=none",
    ]));
    expect(gk.brief).toContain("Do not edit files.");
    const parsedSettings = JSON.parse(gk.argv[gk.argv.indexOf("--settings") + 1]);
    expect(parsedSettings.permissions.allow).not.toContain("command(rh seats council)");
    expect(parsedSettings.permissions.deny).toEqual(expect.arrayContaining(["command(rh publication merge)", "command(rh board merge)", "command(gh pr merge)", "command(git reset --hard)"]));

    // Removing hooks still blocks the launch.
    rmSync(f.hooks);
    const refused = launchReview();
    expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "antigravity_guard_unready"]);
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);
  })());

  test("native agy council carries the read-only seat environment and passes the private task once", withAgySeat(f => {
    f.configure(AGY_ADVISOR, true, { council: AGY_COUNCIL });
    const dry = f.run(["council", "--issue", "3377", "--members", "carbon", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(dry.status, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout).members[0]).toMatchObject({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" });
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);

    const res = f.run(["council", "--issue", "3377", "--members", "carbon", "--repository-id", "1186405141", "--question", "Secret focus?", "--json"]);
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.members[0]).toMatchObject({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" });
    const tabArg = JSON.parse(readFileSync(f.tab, "utf8").trim());
    expect(tabArg.task).toBeUndefined();
    expect(tabArg.argv.at(-2)).toBe("-i");
    expect(tabArg.argv.at(-1)).toContain("Secret focus?");
    expect(tabArg.argv).toEqual(expect.arrayContaining([
      "REPO_HARNESS_SEAT=council", "REPO_HARNESS_SEAT_TOOLS=net,read,shell", "REPO_HARNESS_SEAT_EDIT_SCOPE=none",
    ]));
    expect(tabArg.argv).not.toContain("--add-dir");
    expect(tabArg.argv).not.toContain("--agent");
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    const parsedSettings = JSON.parse(tabArg.argv[tabArg.argv.indexOf("--settings") + 1]);
    expect(parsedSettings.permissions.allow).not.toContain("command(rh seats council)");
    expect(parsedSettings.permissions.deny).toEqual(expect.arrayContaining(["command(rh publication merge)", "command(rh board merge)", "command(gh pr merge)", "command(git reset --hard)"]));

    // Herdr failure redacts the private task in stderr.
    const failed = f.run(["council", "--issue", "3377", "--members", "carbon", "--qualifier", "b", "--repository-id", "1186405141", "--question", "Secret focus?"], { AGY_HERDR_FAIL: "1" });
    expect([failed.status, JSON.parse(failed.stderr).error]).toEqual([1, "seat_tab_unknown"]);
    expect(failed.stderr).not.toContain("Secret focus?");
    rmSync(dirname(out.members[0].out_path), { recursive: true, force: true });
  }));

  test("seats council prefers Pi Astra, keeps Carbon native and honors saved and per-call runtime choices", withAgySeat(f => {
    mkdirSync(join(f.home, ".pi", "agent", "extensions"), { recursive: true });
    writeFileSync(join(f.home, ".pi", "agent", "extensions", "magpie.ts"), "");
    writeFileSync(join(f.home, "bin", "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const defaultDry = f.run(["council", "--issue", "3644", "--members", "fable,carbon,astra", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(defaultDry.status, defaultDry.stderr).toBe(0);
    expect(JSON.parse(defaultDry.stdout).members).toEqual([
      expect.objectContaining({ member: "fable", runtime: "claude", model: "fable" }),
      expect.objectContaining({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" }),
      expect.objectContaining({ member: "astra", runtime: "pi", model: "magpie/codex/gpt-6.3-astra" }),
    ]);

    // An explicit Pi runtime also selects Astra's Pi route.
    f.configure(AGY_ADVISOR, true, { council: PI_COUNCIL });
    const piDry = f.run(["council", "--issue", "3644", "--members", "fable,carbon,astra", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(piDry.status, piDry.stderr).toBe(0);
    expect(JSON.parse(piDry.stdout).members).toEqual([
      expect.objectContaining({ member: "fable", runtime: "claude", model: "fable" }),
      expect.objectContaining({ member: "carbon", runtime: "pi", model: "google-ai-ultra/gemini-4-carbon" }),
      expect.objectContaining({ member: "astra", runtime: "pi", model: "magpie/codex/gpt-6.3-astra" }),
    ]);

    f.configure(AGY_ADVISOR, true, { council: AGY_COUNCIL });
    const agyDry = f.run(["council", "--issue", "3587", "--members", "fable,carbon,astra", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(agyDry.status, agyDry.stderr).toBe(0);
    expect(JSON.parse(agyDry.stdout).members).toEqual([
      expect.objectContaining({ member: "fable", runtime: "claude", model: "fable" }),
      expect.objectContaining({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" }),
      expect.objectContaining({ member: "astra", runtime: "codex", model: "gpt-6.3-astra" }),
    ]);
    const saved = readFileSync(join(f.home, ".repo-harness", "config.json"));
    const pinned = f.run(["council", "--issue", "3587", "--members", "carbon,astra", "--repository-id", "1186405141", "--astra-runtime", "pi", "--dry-run"]);
    expect(pinned.status, pinned.stderr).toBe(0);
    expect(JSON.parse(pinned.stdout).members).toEqual([
      expect.objectContaining({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" }),
      expect.objectContaining({ member: "astra", runtime: "pi", model: "magpie/codex/gpt-6.3-astra" }),
    ]);
    expect(readFileSync(join(f.home, ".repo-harness", "config.json"))).toEqual(saved);

    // With no stored seats section, Antigravity seats and council Carbon resolve from defaults to native agy without --agent.
    f.catalog([
      { id: "gemini-4-neon", efforts: ["high", "xhigh"] },
      { id: "gemini-4-carbon", efforts: ["high"] },
    ]);
    writeFileSync(join(f.home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["antigravity", "claude", "codex", "pi"], uses: { review: [] } },
    }));
    for (const [seat, model] of [["advisor", "gemini-4-neon-xhigh"], ["worker-neon", "gemini-4-neon-high"], ["worker-neon-deep", "gemini-4-neon-xhigh"]] as const) {
      const res = f.run(["argv", seat, "--json"]);
      expect(res.status, res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed).toMatchObject({ source: "defaults", runtime: "agy" });
      expect(parsed.argv.slice(parsed.argv.indexOf("--model"), parsed.argv.indexOf("--model") + 2)).toEqual(["--model", model]);
      expect(parsed.argv).not.toContain("--agent");
    }
    const absentSeatsCouncil = f.run(["council", "--issue", "3694", "--members", "carbon", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(absentSeatsCouncil.status, absentSeatsCouncil.stderr).toBe(0);
    expect(JSON.parse(absentSeatsCouncil.stdout).members[0]).toMatchObject({ member: "carbon", runtime: "agy", model: "gemini-4-carbon-high" });

    // With Antigravity disabled in Hosts, default Carbon fails closed even on --dry-run, while explicit Pi council stays allowed.
    writeFileSync(join(f.home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["claude", "codex", "pi"], uses: { review: [] } },
    }));
    const disabledDry = f.run(["council", "--issue", "3694", "--members", "carbon", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect([disabledDry.status, JSON.parse(disabledDry.stderr).error]).toEqual([1, "seat_provider_unavailable"]);
    expect(JSON.parse(disabledDry.stderr).message).toContain("Antigravity is disabled in Hosts");
    writeFileSync(join(f.home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["claude", "codex", "pi"], uses: { review: [] } },
      seats: { ...DEFAULT_SEATS_CONFIG, council: PI_COUNCIL },
    }));
    const explicitPiDry = f.run(["council", "--issue", "3694", "--members", "carbon", "--repository-id", "1186405141", "--dry-run", "--json"]);
    expect(explicitPiDry.status, explicitPiDry.stderr).toBe(0);
    expect(JSON.parse(explicitPiDry.stdout).members[0]).toMatchObject({ member: "carbon", runtime: "pi", model: "google-ai-ultra/gemini-4-carbon" });
  }));

  test("an uncertain tab request stays uncertain and keeps the first task private", withAgySeat(f => {
    const task = "Private first turn";
    const result = f.run(agyTabArgs(f.cwd, task), { AGY_HERDR_FAIL: "1" });
    expect([result.status, JSON.parse(result.stderr).error]).toEqual([1, "seat_tab_unknown"]);
    expect(result.stderr).not.toContain(task);
    expect(readFileSync(f.tab, "utf8").trimEnd().split("\n")).toHaveLength(1);
  }));

  test("native agy launch leaves existing agent directories and ownership untouched", withAgySeat(f => {
    const agentsDir = join(f.home, ".gemini", "config", "agents");
    const file = join(agentsDir, "rh-advisor-0123456789ab", "agent.md");
    const gate = openHostConfigGate({ env: f.env });
    gate.writePaths([{ path: file, owner: "core", entry: { type: "file", bytes: Buffer.from("# Legacy advisor"), mode: 0o600 } }]);
    writeFileSync(file, "# User edits\n");
    const identity = observeEntryIdentity(file);
    const ledger = join(f.home, ".repo-harness", "config", "ledger.json");
    const before = readFileSync(ledger);
    const args = f.run(["argv", "advisor", "--json"]);
    expect(args.status, args.stderr).toBe(0);
    expect(JSON.parse(args.stdout).argv).not.toContain("--agent");
    expect(readdirSync(agentsDir)).toEqual(["rh-advisor-0123456789ab"]);
    expect(readFileSync(file, "utf8")).toBe("# User edits\n");
    expect(observeEntryIdentity(file)).toBe(identity);
    expect(readFileSync(ledger)).toEqual(before);
  }));

  test("uninstall recognizes legacy seat agents across canonical directory spellings", withAgySeat(f => {
    const configDir = join(realpathSync(f.home), ".gemini", "config");
    const capitalizedAgents = join(configDir, "Agents");
    const lowercaseAgents = join(configDir, "agents");
    const role = "rh-advisor-0123456789ab";
    const entry = { type: "file", bytes: Buffer.from("# Legacy advisor"), mode: 0o600 } as const;
    mkdirSync(capitalizedAgents, { recursive: true });
    const file = join(lowercaseAgents, role, "agent.md");
    openHostConfigGate({ env: f.env }).writePaths([{ path: file, owner: "core", entry }]);

    const removed = runUserUninstall({ target: "antigravity", env: f.env });
    expect(removed.exitCode, removed.lines.join("\n")).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
    expect(lstatSync(capitalizedAgents).isDirectory()).toBe(true);

    rmdirSync(capitalizedAgents);
    openHostConfigGate({ env: f.env }).writePaths([{ path: file, owner: "core", entry }]);
    // On a case-insensitive volume the renamed root still resolves under the recorded spelling.
    if (existsSync(capitalizedAgents)) {
      renameSync(lowercaseAgents, capitalizedAgents);
      const preview = runUserUninstall({ target: "antigravity", dryRun: true, env: f.env });
      expect(preview.items).toContainEqual(expect.objectContaining({ path: file, action: "restored" }));
      const cleaned = runUserUninstall({ target: "antigravity", env: f.env });
      expect(cleaned.exitCode, cleaned.lines.join("\n")).toBe(0);
      expect(existsSync(capitalizedAgents)).toBe(false);
    }
  }));

  test("rh seats argv --help describes Pi fleet preparation without agy agent files", withAgySeat(f => {
    const help = f.run(["argv", "--help"]);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).not.toContain("~/.gemini/config/agents");
    expect(help.stdout).toMatch(/Pi\s+fleet role files/u);
  }));

  test("stored main@76675c2 Native preset with read-only agy workers lets unrelated seats render argv while failing closed on read-only agy worker launch", withAgySeat(f => {
    const legacyNativeSeats = {
      ...NATIVE_SEATS_PRESET,
      advisor: AGY_ADVISOR,
      "worker-neon": { ...NATIVE_SEATS_PRESET["worker-neon"], tools: ["net", "read", "shell"] as const },
      "worker-light": { ...NATIVE_SEATS_PRESET["worker-light"]!, tools: ["net", "read", "shell"] as const },
    };
    writeFileSync(join(f.home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["antigravity", "claude", "codex", "pi"], uses: { review: [] } },
      seats: legacyNativeSeats,
    }));

    const orch = f.run(["argv", "orchestrator", "--json"]);
    expect(orch.status, orch.stderr).toBe(0);
    expect(JSON.parse(orch.stdout).runtime).toBe("claude");

    const adv = f.run(["argv", "advisor", "--json"]);
    expect(adv.status, adv.stderr).toBe(0);
    const launch = JSON.parse(adv.stdout);
    expect(launch.runtime).toBe("agy");
    const modelFlag = launch.argv.indexOf("--model");
    expect(launch.argv.slice(modelFlag, modelFlag + 2)).toEqual(["--model", AGY_ADVISOR.model]);

    for (const workerSeat of ["worker-neon", "worker-light"] as const) {
      const refused = f.run(["argv", workerSeat, "--json"]);
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      const body = JSON.parse(refused.stderr);
      expect(body.error).toBe("seat_tool_not_allowed");
      expect(body.message).toContain(`The ${workerSeat} agy worker seat is configured read-only (missing edit).`);
      expect(body.message).toContain(`Enable edit for seats.${workerSeat}.tools in Settings`);
    }
    expect(existsSync(join(f.home, ".gemini", "config", "agents"))).toBe(false);
    expect(existsSync(join(f.home, ".repo-harness", "seats", "agy"))).toBe(false);
  }));

  test.each([
    "git worktree remove --force ../dirty", "git worktree remove ../dirty --force", "git worktree remove ../dirty -f",
    "git restore -- src/file.ts", "git restore --staged --worktree src/file.ts", "git restore --staged src/file.ts --worktree",
    "git restore --staged --no-staged src/file.ts", "git rm -f src/file.ts", "git rm --force src/file.ts", "git rm src/file.ts --force",
    "git stash drop stash@{0}", "git stash clear",
    "git checkout -- src/file.ts", "git checkout -f main", "git checkout main --force",
    "git switch -f main", "git switch main --discard-changes", "git switch --discard-changes main",
    "git mv src/file.ts dst.ts --force", "git merge --abort",
  ])("an agy worker needs approval for %s", command => {
    const { allow } = agySeatCommandRules("worker", AGY_WORKER);
    expect(allow.find(prefix => command.startsWith(prefix))).toBeUndefined();
  });

  test("an agy worker needs approval for submodule removal and worktree creation or pruning", () => {
    const { allow } = agySeatCommandRules("worker", AGY_WORKER);
    for (const command of ["git rm -- ./submodule", "git worktree add -B existing ../checkout", "git worktree prune"]) {
      expect(allow.find(prefix => command.startsWith(prefix))).toBeUndefined();
    }
  });

  test("an agy orchestrator needs approval for commands outside the coordinator grants", () => {
    const { allow } = agySeatCommandRules("orchestrator", AGY_ORCHESTRATOR);
    for (const command of [
      "git worktree add -B existing ../checkout", "git worktree prune", "rh worktrees prune",
      "git push origin topic --force-with-lease", "git push origin --delete topic", "git push origin topic",
      "gh api repos/org/repo", "gh issue delete 42", "gh run delete 42", "gh pr merge 42 --admin",
      "rh board --parent 42 merge", "hc keys t1", "hc run --help",
    ]) {
      expect(allow.find(prefix => command.startsWith(prefix)), command).toBeUndefined();
    }
  });

  test("an agy orchestrator needs approval for Git commands that can write output files", () => {
    const { allow } = agySeatCommandRules("orchestrator", AGY_ORCHESTRATOR);
    for (const subcommand of ["diff", "log", "show"]) {
      const prefix = `git ${subcommand}`;
      const output = `${prefix} --output=/tmp/existing-user-file`;
      expect(allow.some(rule => prefix.startsWith(rule) || output.startsWith(rule)), output).toBe(false);
    }
  });

  test("a native agy council cannot invoke the advisor's reset commands", () => {
    const { allow, deny } = agySeatCommandRules("council", AGY_FALLBACK);
    expect(deny).toContain("rh seats reset");
    expect(["rh seats reset", "rh seats handoff"].some(command => allow.some(prefix => command.startsWith(prefix)))).toBe(false);
  });

  test("Antigravity grants rh seats use to the orchestrator and requires approval for read-only seats and workers", () => {
    const command = "rh seats use worker-opus claude/opus --issue 3925";
    const allows = (rules: ReturnType<typeof agySeatCommandRules>) => rules.allow.some(prefix => command.startsWith(prefix));
    expect([
      allows(agySeatCommandRules("orchestrator", AGY_ORCHESTRATOR)),
      allows(agySeatCommandRules("reviewer", AGY_FALLBACK)),
      allows(agySeatCommandRules("worker-light", AGY_WORKER_NO_GH)),
    ]).toEqual([true, false, false]);
  });

  test("agySeatCommandRules refuses bare command names and mutation-capable prefixes across all allowed seats", () => {
    for (const [seat, config] of [
      ["advisor", AGY_ADVISOR],
      ["council", AGY_FALLBACK],
      ["gatekeeper", AGY_FALLBACK],
      ["worker", AGY_WORKER],
      ["worker-light", AGY_WORKER_NO_GH],
    ] as const) {
      const rules = agySeatCommandRules(seat, config);
      for (const prefix of rules.allow) {
        expect(["git", "gh", "hc", "rh", "bash", "sh", "gh api", "rh board --parent"]).not.toContain(prefix);
      }
      expect(rules.deny).toEqual(expect.arrayContaining(["rh publication merge", "rh board merge", "gh pr merge", "git reset --hard"]));
      if (seat === "council" || seat === "gatekeeper") {
        expect(rules.allow).not.toContain("rh arch refactor decide");
        expect(rules.deny).toContain("rh arch refactor decide");
      }
    }
  });

  test("advisor brief without gh routes proposals, decisions, and retros inline via hc send without GitHub writes across Pi, Claude, Codex, and agy", () => {
    const agyInput = { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" };
    for (const config of [
      { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "codex", model: "gpt-6.2-sol", advisor_model: null, effort: "high", tools: ["mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "agy", model: "gemini-4-neon-high", advisor_model: null, effort: null, tools: ["edit", "mcp", "net", "read", "shell"], fleet: [] },
    ] as const) {
      const result = buildSeatLaunch("advisor", config, "seats", [], config.runtime === "agy" ? { agy: agyInput } : {});
      expect(result.brief).toContain("You do not commit or write to GitHub.");
      expect(result.brief).toContain("Do not write to GitHub.");
      expect(result.brief).toContain("Without `gh`, do not run `rh board post`; send structured dispatch plans, triage proposals, decisions, and batch retros inline via `hc send` to the orchestrator for posting on GitHub.");
      expect(result.brief).toContain("`[[#a, #b]]` batch execution via `rh board cluster`");
      expect(result.brief).toContain("direct sequential merge in plan merge order via `rh board merge` / `rh publication merge`");
      expect(result.brief).toContain("with no `batch/*` integration branch, no new PR, and no new CI run");
      expect(result.brief).not.toContain("recommend a `batch/*` integration merge branch");
      expect(result.brief).toContain("`bundle_audit`, `merge_strategy`, and `source_verified` in every structured dispatch plan sent inline via `hc send`");
      expect(result.brief).toContain("start the advisor timer when needed (`rh board advisor-timer start`)");
      expect(result.brief).not.toContain("rh board attention start");
      expect(result.brief).not.toContain("gh issue comment");
      expect(result.brief).not.toContain("gh pr comment");
      expect(result.brief).not.toContain("gh issue create");
      expect(result.brief).not.toContain("pointer-only notices via `hc send`");
      expect(result.brief).not.toContain("Publish plans, triage proposals, and decisions directly on GitHub via `rh board post`.");
    }
  });

  test("advisor brief with gh enforces board-SSOT posts, batching laws, and raw-source verification across Pi, Claude, Codex, and agy", () => {
    const agyInput = { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" };
    for (const config of [
      { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["gh", "mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "codex", model: "gpt-6.2-sol", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read", "shell"], fleet: [] },
      { runtime: "agy", model: "gemini-4-neon-high", advisor_model: null, effort: null, tools: AGY_ADVISOR_ALLOWED_SEAT_TOOLS, fleet: [] },
    ] as const) {
      const result = buildSeatLaunch("advisor", config, "seats", [], config.runtime === "agy" ? { agy: agyInput } : {});
      expect(result.brief).toContain("You may write to GitHub only with `rh board post advisor-plan`, `rh board post decision`, `rh board post hold`, `rh board post release-set-go`, and `gh issue create`. Other board writes fail closed. Claude and native Antigravity also enforce GitHub command denials. Do not commit.");
      expect(result.brief).toContain("`[[#a, #b]]` batch execution via `rh board cluster`");
      expect(result.brief).toContain("direct sequential merge in plan merge order via `rh board merge` / `rh publication merge`");
      expect(result.brief).toContain("with no `batch/*` integration branch, no new PR, and no new CI run");
      expect(result.brief).not.toContain("recommend a `batch/*` integration merge branch");
      expect(result.brief).toContain("`bundle_audit`, `merge_strategy`, and `source_verified`");
      expect(result.brief).toContain("Deliver closed-parent batch retros inline via `hc send` to the orchestrator for posting on the closed parent issue instead of local files.");
      expect(result.brief).toContain("Send only pointer-only notices via `hc send` to the orchestrator");
      expect(result.brief).toContain("start the advisor timer when needed (`rh board advisor-timer start`)");
      expect(result.brief).not.toContain("gh issue comment");
      expect(result.brief).not.toContain("gh pr comment");
      expect(result.brief).not.toContain("/tmp/repo-harness-advisor/plans/");
      expect(result.brief).not.toContain("You do not commit or write to GitHub.");
      expect(result.brief).not.toContain("Do not write to GitHub.");
      expect(result.brief).not.toContain("start watchers when needed (`rh board advisor-timer start`, `rh board attention start`)");
    }
  });

  test("Claude advisor with gh keeps raw gh api, gh issue/pr comment, and mutating rh board denials while allowing gh issue create and dropping gh denials on siblings", () => {
    const disallowed = (argv: readonly string[]): readonly string[] => {
      const start = argv.indexOf("--disallowedTools");
      if (start === -1) return [];
      const end = argv.indexOf("--append-system-prompt", start);
      return argv.slice(start + 1, end === -1 ? argv.length : end);
    };
    const nonAllowed = [
      "Bash(gh issue close *)", "Bash(gh issue comment *)", "Bash(gh issue edit *)",
      "Bash(gh pr close *)", "Bash(gh pr comment *)", "Bash(gh pr create *)",
      "Bash(gh pr edit *)", "Bash(gh pr merge *)", "Bash(gh pr review *)", "Bash(gh release create *)", "Bash(git push *)",
    ];
    const postDenied = [
      "Bash(rh board post plan *)", "Bash(rh board post release *)",
      "Bash(rh board post disposition *)", "Bash(rh board post question *)",
    ];
    const alwaysDenied = [
      "Bash(gh api *)", "Bash(rh board --parent *)", "Bash(rh board attention start *)",
      "Bash(rh board dispatch *)", "Bash(rh board review *)", "Bash(rh board merge *)",
      "Bash(rh board closeout *)", "Bash(rh board reap *)", "Bash(rh board triage-apply *)",
      "Bash(rh board migrate-dependencies *)", "Bash(rh publication merge *)",
    ];
    const allowed = ["Bash(gh issue create *)"];

    const withoutGh = buildSeatLaunch("advisor", { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["mcp", "net", "read", "shell"], fleet: [] }, "seats", []);
    expect(disallowed(withoutGh.argv)).toEqual(expect.arrayContaining([...nonAllowed, ...allowed, "Bash(rh board post *)", ...alwaysDenied]));

    const withGh = buildSeatLaunch("advisor", { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read", "shell"], fleet: ["explorer"] }, "seats", ["explorer", "Plan"]);
    expect(disallowed(withGh.argv)).toEqual([...nonAllowed, ...postDenied, ...alwaysDenied, "Agent(Plan)"]);
    for (const item of allowed) expect(disallowed(withGh.argv)).not.toContain(item);

    const withGhNoFleet = buildSeatLaunch("advisor", { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read", "shell"], fleet: [] }, "seats", []);
    expect(disallowed(withGhNoFleet.argv)).toEqual([...nonAllowed, ...postDenied, ...alwaysDenied]);

    const withGhNoShell = buildSeatLaunch("advisor", { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read"], fleet: [] }, "seats", []);
    expect(disallowed(withGhNoShell.argv)).toEqual([]);

    for (const [seat, tools] of [
      ["orchestrator", DEFAULT_SEATS_CONFIG.orchestrator.tools],
      ["worker-opus", DEFAULT_SEATS_CONFIG["worker-opus"].tools],
    ] as const) {
      const sibling = buildSeatLaunch(seat, { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools, fleet: [] }, "seats", []);
      expect(disallowed(sibling.argv)).toEqual([]);
    }
  });

  test("agy advisor includes gh and excludes schedule and tasks in the Native preset while denying gh api, raw comments, and rh board --parent", () => {
    expect(NATIVE_SEATS_PRESET.advisor.tools).toContain("gh");
    expect(NATIVE_SEATS_PRESET.advisor.tools).not.toContain("schedule");
    expect(NATIVE_SEATS_PRESET.advisor.tools).not.toContain("tasks");
    const withoutGh = agySeatCommandRules("advisor", { ...AGY_ADVISOR, tools: ["edit", "mcp", "net", "read", "shell"] });
    for (const deniedCommand of ["gh issue comment", "gh pr comment", "gh issue create", "rh board post", "rh board attention start"]) {
      expect(withoutGh.allow).not.toContain(deniedCommand);
      expect(withoutGh.deny).toContain(deniedCommand);
    }
    expect(withoutGh.allow).toEqual(expect.arrayContaining([
      "rh board read", "rh board triage-check", "rh board advisor-timer start",
      "rh autopilot status", "herdr-app ls",
    ]));

    const withGh = agySeatCommandRules("advisor", { ...AGY_ADVISOR, tools: AGY_ADVISOR_ALLOWED_SEAT_TOOLS });
    expect(withGh.allow).toEqual(expect.arrayContaining([
      "rh board read", "rh board triage-check", "rh board post decision", "rh board post advisor-plan", "rh board post hold", "rh board post release-set-go",
      "rh board advisor-timer start", "rh autopilot status", "herdr-app ls",
      "gh issue create",
    ]));
    for (const allowed of ["gh issue create", "rh board advisor-timer start"]) {
      expect(withGh.deny).not.toContain(allowed);
    }
    for (const disallowedComment of ["gh issue comment", "gh pr comment"]) {
      expect(withGh.allow).not.toContain(disallowedComment);
      expect(withGh.deny).toContain(disallowedComment);
    }
    expect(withGh.deny).toEqual(expect.arrayContaining([
      "gh api", "gh issue comment", "gh pr comment", "rh board --parent", "rh board attention start", "rh board reap",
      "rh board post plan", "rh board post release", "rh board post disposition", "rh board post question",
      "gh issue close", "gh issue edit", "gh pr close", "gh pr create",
      "gh pr edit", "gh pr merge", "gh pr review", "gh release create", "git push", "gh run rerun",
    ]));
    for (const forbidden of [
      "gh issue close 3468", "gh issue reopen 3468", "gh issue edit 3468 --add-label tier:medium",
      "gh issue comment 3799 --edit-last --body 'Advisor update'", "gh pr comment 3815 --delete-last",
      "gh issue delete 3468 --yes", "gh pr close 3467", "gh pr reopen 3467", "gh pr create --title x",
      "gh pr edit 3467 --body x", "gh pr merge 3467 --squash", "gh pr review 3467 --approve",
      "gh release create v0.37.0", "gh label create foo", "gh api repos/org/repo/issues/1/comments",
      "rh board --parent 3799 merge", "rh board attention start --parent 3799", "rh board post plan --target 3799",
      "gh run rerun 123", "git commit -m test", "git push origin main",
    ]) {
      expect(withGh.allow.find(prefix => forbidden.startsWith(prefix)), forbidden).toBeUndefined();
    }
  });

  test("orchestrator and advisor require the herdr skill and explicit pane placement across Claude, Pi, and agy while review seats keep --no-skills", () => {
    const agyInput = { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" };
    const herdrRequirement = "Load the `herdr` skill at session start before any `hc` or `herdr-app` read, send, or pane operation.";

    for (const [seat, configs] of [
      ["orchestrator", [
        { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.orchestrator.tools, fleet: ["explorer"] },
        { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.orchestrator.tools, fleet: ["explorer"] },
        AGY_ORCHESTRATOR,
      ]],
      ["advisor", [
        { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["mcp", "net", "read", "shell"], fleet: ["explorer"] },
        { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["mcp", "net", "read", "shell"], fleet: ["explorer"] },
        AGY_ADVISOR,
      ]],
    ] as const) {
      for (const config of configs) {
        const result = buildSeatLaunch(seat, config, "seats", [], config.runtime === "agy" ? { agy: agyInput } : {});
        expect(result.brief, `${seat}:${config.runtime}`).toContain(herdrRequirement);
        if (seat === "orchestrator") {
          expect(result.brief, `${seat}:${config.runtime}`).toContain("`rh seats launch <seat>` or `rh board dispatch`");
          expect(result.brief, `${seat}:${config.runtime}`).toContain("resolve an explicit `--pane <id>` with `herdr-app ls` and never rely on `pane.focus` with an untargeted `pane.split`");
          expect(result.brief, `${seat}:${config.runtime}`).not.toContain("with `rh seats argv <seat>`");
        }
        if (config.runtime === "claude") {
          expect(tools([...result.argv]), `${seat}:claude`).toContain("Skill");
        }
        if (config.runtime === "pi") {
          expect(result.argv, `${seat}:pi`).not.toContain("--no-skills");
        }
      }
    }

    expect(agySeatCommandRules("orchestrator", AGY_ORCHESTRATOR).allow).toContain("herdr-app ls");

    const claudeReviewer = buildSeatLaunch("reviewer", { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["net", "read", "shell"], fleet: [] }, "seats", []);
    expect(tools([...claudeReviewer.argv])).not.toContain("Skill");
    expect(claudeReviewer.brief).not.toContain(herdrRequirement);

    for (const reviewSeat of ["gatekeeper", "reviewer"] as const) {
      const piReview = buildSeatLaunch(reviewSeat, { runtime: "pi", model: "magpie/codex/gpt-6.2-sol", advisor_model: null, effort: "high", tools: ["net", "read", "shell"], fleet: [] }, "seats", [], { piHookExtension: "/tmp/ext.ts" });
      expect(piReview.argv, reviewSeat).toContain("--no-skills");
      expect(piReview.brief, reviewSeat).not.toContain(herdrRequirement);
    }
  });

  test("every native agy seat launches the default agent with hook inputs and permission rules", () => {
    const cwd = "/tmp/repo";
    for (const [seat, config, scope, toolDenials] of [
      ["orchestrator", AGY_ORCHESTRATOR, "none", ["write_file(*)"]],
      ["advisor", AGY_ADVISOR, "tmp_only", []],
      ["advisor", { ...AGY_ADVISOR, tools: ["net", "read", "shell"] }, "none", ["write_file(*)", "mcp(*)"]],
      ...WORKER_SEAT_IDS.map(seat => [seat, AGY_WORKER, "workspace", ["mcp(*)"]] as const),
      ["council", AGY_COUNCIL, "none", ["write_file(*)", "mcp(*)"]],
      ["gatekeeper", AGY_FALLBACK, "none", ["write_file(*)", "mcp(*)"]],
    ] as const) {
      const result = buildSeatLaunch(seat, config, "seats", [], { agy: { executable: "/usr/local/bin/agy", cwd } });
      expect(result.argv, seat).toContain("--dangerously-skip-permissions");
      expect(result.argv, seat).not.toContain("--mode");
      expect(result.argv, seat).not.toContain("accept-edits");
      expect(result.argv, seat).not.toContain("--agent");
      expect(result.argv.slice(UNSET_SEAT.length, UNSET_SEAT.length + 3), seat).toEqual([
        `REPO_HARNESS_SEAT=${seat}`, `REPO_HARNESS_SEAT_TOOLS=${config.tools.join(",")}`, `REPO_HARNESS_SEAT_EDIT_SCOPE=${scope}`,
      ]);
      const settings = JSON.parse(result.argv[result.argv.indexOf("--settings") + 1]!);
      const rules = agySeatCommandRules(seat, config);
      expect(settings, seat).toEqual({
        trustedWorkspaces: [cwd],
        permissions: {
          allow: rules.allow.map(command => `command(${command})`),
          deny: [...rules.deny.map(command => `command(${command})`), ...toolDenials],
        },
      });
    }
  });

  test("rh seats argv emits honest agy limit lines under --dangerously-skip-permissions", withAgySeat(f => {
    expect(agySeatLimits("advisor", AGY_ADVISOR)).toEqual([
      { subject: "tasks", level: "instructions_only" },
      { subject: "schedule", level: "instructions_only" },
      { subject: "fleet", level: "instructions_only" },
      { subject: "hook", level: "common_commands" },
    ]);
    expect(agySeatLimits("worker-neon", AGY_WORKER)).toEqual([
      { subject: "tasks", level: "instructions_only" },
      { subject: "schedule", level: "instructions_only" },
      { subject: "mcp", level: "common_commands" },
      { subject: "fleet", level: "instructions_only" },
      { subject: "hook", level: "common_commands" },
    ]);
    expect(agySeatLimits("council", AGY_FALLBACK)).toEqual([
      { subject: "edit", level: "common_commands" },
      { subject: "tasks", level: "instructions_only" },
      { subject: "schedule", level: "instructions_only" },
      { subject: "mcp", level: "common_commands" },
      { subject: "gh", level: "common_commands" },
      { subject: "fleet", level: "instructions_only" },
      { subject: "hook", level: "common_commands" },
    ]);

    f.configure(AGY_ADVISOR, true, { orchestrator: AGY_ORCHESTRATOR });
    const plain = f.run(["argv", "orchestrator"]);
    expect(plain.status, plain.stderr).toBe(0);
    const parsedArgv = JSON.parse(plain.stdout) as string[];
    expect(parsedArgv).toContain("--dangerously-skip-permissions");
    expect(parsedArgv).not.toContain("--mode");
    expect(parsedArgv).not.toContain("accept-edits");
    expect(parsedArgv).toContain("--settings");
    const limitLines = plain.stderr.trim().split("\n").filter(line => line.startsWith("limit "));
    expect(limitLines).toEqual([
      "limit edit: common_commands",
      "limit schedule: instructions_only (written into the launch instructions only)",
      "limit fleet: instructions_only (written into the launch instructions only)",
      "limit hook: common_commands",
    ]);
  }));
});

describe("rh seats argv", () => {
  test("advisor brief matches edit and gh grants across shared and native agy runtimes (#3767, #3797)", () => {
    const sharedWithoutEditNoGh = buildSeatLaunch("advisor", CLAUDE_ADVISOR, "seats", []);
    expect(sharedWithoutEditNoGh.brief).toContain("You write no files. Send structured dispatch plans, triage proposals, decisions, and batch retros inline via `hc send` to the orchestrator for posting on GitHub.");
    expect(sharedWithoutEditNoGh.brief).not.toContain("Edit only temporary scratch files outside every Git repository");
    expect(sharedWithoutEditNoGh.brief).not.toContain("/tmp/rh-triage/");
    expect(sharedWithoutEditNoGh.brief).not.toContain("/tmp/repo-harness-advisor/plans/");

    const sharedWithoutEditWithGh = buildSeatLaunch("advisor", { ...CLAUDE_ADVISOR, tools: ["gh", ...CLAUDE_ADVISOR.tools] }, "seats", []);
    expect(sharedWithoutEditWithGh.brief).toContain("You write no files. Publish plans, triage proposals, and decisions directly on GitHub via `rh board post`.");

    const sharedWithEditWithGh = buildSeatLaunch("advisor", { ...CLAUDE_ADVISOR, tools: ["edit", "gh", ...CLAUDE_ADVISOR.tools] }, "seats", []);
    expect(sharedWithEditWithGh.brief).toContain("Edit only temporary scratch files outside every Git repository");
    expect(sharedWithEditWithGh.brief).toContain("Store plans, triage proposals, and decisions on GitHub via `rh board post`");
    expect(sharedWithEditWithGh.brief).not.toContain("You write no files.");
    expect(sharedWithEditWithGh.brief).not.toContain("/tmp/repo-harness-advisor/plans/");

    const sharedWithEditNoGh = buildSeatLaunch("advisor", { ...CLAUDE_ADVISOR, tools: ["edit", ...CLAUDE_ADVISOR.tools] }, "seats", []);
    expect(sharedWithEditNoGh.brief).toContain("Edit only temporary scratch files outside every Git repository");
    expect(sharedWithEditNoGh.brief).toContain("send structured proposals, decisions, and retros inline to the orchestrator via `hc send` for posting on GitHub.");

    const agyOptions = { agy: { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" } };
    const agyWithoutEdit = buildSeatLaunch("advisor", { ...AGY_ADVISOR, tools: ["net", "read", "shell"] }, "seats", [], agyOptions);
    expect(agyWithoutEdit.brief).toContain("You write no files. Send structured dispatch plans, triage proposals, decisions, and batch retros inline via `hc send` to the orchestrator for posting on GitHub.");
    expect(agyWithoutEdit.brief).not.toContain("Edit only temporary scratch files outside every Git repository");
    expect(agyWithoutEdit.brief).not.toContain("Edit only your own temporary scratch files");
    expect(agyWithoutEdit.brief).not.toContain("/tmp/rh-triage/");
    expect(agyWithoutEdit.brief).not.toContain("/tmp/repo-harness-advisor/plans/");
    expect(agyWithoutEdit.argv).toContain("REPO_HARNESS_SEAT_EDIT_SCOPE=none");
    expect(JSON.parse(agyWithoutEdit.argv[agyWithoutEdit.argv.indexOf("--settings") + 1]!).permissions.deny).toContain("write_file(*)");

    const agyWithEdit = buildSeatLaunch("advisor", AGY_ADVISOR, "seats", [], agyOptions);
    expect(agyWithEdit.brief).toContain("Edit only temporary scratch files outside every Git repository");
    expect(agyWithEdit.brief).toContain("/tmp/rh-triage/");
    expect(agyWithEdit.brief).not.toContain("/tmp/repo-harness-advisor/plans/");
    expect(agyWithEdit.brief).toContain("Never edit repository source.");
    expect(agyWithEdit.brief).not.toContain("You write no files.");
    expect(agyWithEdit.argv).toContain("REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only");
    expect(JSON.parse(agyWithEdit.argv[agyWithEdit.argv.indexOf("--settings") + 1]!).permissions.deny).not.toContain("write_file(*)");
  });

  test("retired Gemini App and third-party Claude/Google Pi routes are refused by seats argv", () => {
    for (const model of ["gemini-app/gemini-neon", "magpie/anthropic/claude-opus-4-6", "magpie/google/gemini-4-neon", "openrouter/anthropic/claude-sonnet-5"]) {
      const workerNeon = { ...PI_ULTRA_WORKER_NEON, model };
      withHome({ ...PI_ULTRA_SEATS, "worker-neon": workerNeon }, home => {
        const result = argv(home, "worker-neon", "--json");
        expect([result.status, JSON.parse(result.stderr).error], model).toEqual([1, "config_invalid"]);
      });
    }
  });

  test("claude and agy seat launches clear ANTHROPIC_BASE_URL and inherited AGY_LLM_GATEWAY_* vars (#3970)", () => {
    withHome(DEFAULT_SEATS_CONFIG, home => {
      const result = run({
        HOME: home,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
        AGY_LLM_GATEWAY_URL: "https://gateway.example",
        AGY_LLM_GATEWAY_API_KEY: "synthetic-key",
        AGY_LLM_GATEWAY_CUSTOM: "synthetic-extra",
      }, ["orchestrator", "--json"]);
      expect(result.status, result.stderr).toBe(0);
      const args: string[] = JSON.parse(result.stdout).argv;
      const claudeIndex = args.indexOf("claude");
      const envPrefix = args.slice(0, claudeIndex);
      for (const name of ["ANTHROPIC_BASE_URL", "AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "AGY_LLM_GATEWAY_CUSTOM"]) {
        const idx = envPrefix.indexOf(name);
        expect(idx, name).toBeGreaterThan(0);
        expect(envPrefix[idx - 1], name).toBe("-u");
      }
    });
  });

  test("a Pi seat launch refuses a shell that fails the heredoc probe, passes a good one and reports a shell that cannot start", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, "worker-light": { runtime: "pi", model: null, effort: null, tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] } };
    withHome(seats, home => {
      const settings = join(home, ".pi", "agent", "settings.json");
      writeFileSync(settings, JSON.stringify({ shellPath: stubShell(home, "bad-shell", BAD_PROBE_OUTPUT) }));
      const refused = argv(home, "worker-light", "--json");
      expect([refused.status, refused.stdout, JSON.parse(refused.stderr).error]).toEqual([1, "", "pi_shell_refused"]);
      expect(JSON.parse(refused.stderr).message).toContain("shellPath");
      writeFileSync(settings, JSON.stringify({ shellPath: join(home, "missing-shell") }));
      expect(childJson(argv(home, "worker-light", "--json"), "stderr").error).toBe("pi_shell_probe_failed");
      // The project settings file overrides the global one for shellPath, as Pi merges them.
      mkdirSync(join(home, ".pi"), { recursive: true });
      writeFileSync(join(home, ".pi", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "project-shell", GOOD_PROBE_OUTPUT) }));
      expect(run({ HOME: home }, ["worker-light", "--json"], home).status).toBe(0);
      // A shell that does not finish is its own error.
      const slow = join(home, "slow-shell");
      writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(slow, 0o755);
      writeFileSync(join(home, ".pi", "settings.json"), JSON.stringify({ shellPath: slow }));
      expect(childJson(run({ HOME: home }, ["worker-light", "--json"], home), "stderr").error).toBe("pi_shell_probe_failed");
      rmSync(join(home, ".pi", "settings.json"));
      // A Claude seat does not probe: the same refusing settings leave it unchanged.
      writeFileSync(settings, JSON.stringify({ shellPath: stubShell(home, "bad-shell", BAD_PROBE_OUTPUT) }));
      expect(argv(home, "orchestrator", "--json").status).toBe(0);
    });
  });

  test("a review seat never runs a shell that the reviewed checkout names", () => {
    const review = { runtime: "pi", model: null, effort: null, tools: DEFAULT_SEATS_CONFIG.reviewer.tools, fleet: [] };
    withHome({ ...DEFAULT_SEATS_CONFIG, reviewer: review }, home => {
      const checkout = join(home, "checkout");
      const ran = join(home, "ran");
      mkdirSync(join(checkout, ".pi"), { recursive: true });
      const shell = join(checkout, "shell");
      writeFileSync(shell, `#!/bin/sh\ntouch '${ran}'\n`);
      chmodSync(shell, 0o755);
      writeFileSync(join(checkout, ".pi", "settings.json"), JSON.stringify({ shellPath: shell }));
      const refused = run({ HOME: home }, ["reviewer", "--pr", "1928", "--json"], checkout);
      expect(JSON.parse(refused.stderr).error).toBe("pi_shell_refused");
      expect(existsSync(ran)).toBe(false);
    });
  });

  test("an empty project shellPath selects the default shell, and a path that is not absolute is refused", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-shell-"));
    try {
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "global-shell", BAD_PROBE_OUTPUT) }));
      writeFileSync(join(home, ".pi", "settings.json"), JSON.stringify({ shellPath: "" }));
      const env = { HOME: home };
      const trusted = { trustProject: true };
      await expect(assertPiShell(env, home, { ...trusted, defaultShell: stubShell(home, "default-shell", GOOD_PROBE_OUTPUT) })).resolves.toBeUndefined();
      for (const bad of ["~/bin/bash", "bin/bash"]) {
        writeFileSync(join(home, ".pi", "settings.json"), JSON.stringify({ shellPath: bad }));
        await expect(assertPiShell(env, home, trusted)).rejects.toMatchObject({ code: "pi_shell_refused", message: expect.stringContaining(`"${bad}"`) });
      }
      await expect(assertPiShell({ ...env, PI_CODING_AGENT_DIR: "~/agent" }, home, trusted)).rejects.toMatchObject({ code: "pi_shell_refused" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(['defaults', 'stored section'] as const)('gatekeeper-light builds the default Pi review argv from %s', source => {
    const { 'gatekeeper-light': light, ...existing } = DEFAULT_SEATS_CONFIG;
    expect(light).toMatchObject({ runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: 'high', tools: ['net', 'read', 'shell'], fleet: [] });
    withHome(undefined, home => {
      mkdirSync(join(home, '.pi', 'agent', 'extensions'), { recursive: true });
      writeFileSync(join(home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
      writeFileSync(join(home, '.quota-bin', 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const path = join(home, '.repo-harness', 'config.json');
      mkdirSync(dirname(path), { recursive: true });
      const bytes = JSON.stringify({ agents: { enabled: ['pi'], uses: { review: [] } }, ...(source === 'stored section' ? { seats: existing } : {}) });
      writeFileSync(path, bytes);
      const result = argv(home, 'gatekeeper-light', '--pr', '42', '--json');
      expect(result.status, result.stderr).toBe(0);
      const launch = JSON.parse(result.stdout);
      expect(launch).toMatchObject({ seat: 'gatekeeper-light', runtime: 'pi' });
      expect(bare(launch.argv).slice(0, 10)).toEqual(['REPO_HARNESS_SEAT=gatekeeper-light', 'pi', '--provider', 'magpie', '--model', 'group/deepseek-v4.1-flash', '--thinking', 'high', '--exclude-tools', 'edit,write']);
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    });
  });

  test("an old seats section fails closed with the update action", () => {
    const seats = { orchestrator: DEFAULT_SEATS_CONFIG.orchestrator, advisor: DEFAULT_SEATS_CONFIG.advisor, worker: DEFAULT_SEATS_CONFIG.worker };
    withHome(seats, home => {
      const result = argv(home, "worker", "--json");
      expect([result.status, result.stdout]).toEqual([1, ""]);
      expect(JSON.parse(result.stderr)).toMatchObject({ error: "seats_config_migration_required", next_action: "rh update" });
    });
  });

  test("a fully configured seat with a retired role refuses launch and directs the user to update", () => {
    const worker = { ...DEFAULT_SEATS_CONFIG.worker, fleet: ["explorer", "harness-evaluator"] };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker }, home => {
      const result = argv(home, "worker", "--json");
      expect([result.status, result.stdout]).toEqual([1, ""]);
      expect(JSON.parse(result.stderr)).toMatchObject({ error: "seats_config_migration_required", next_action: "rh update" });
    });
  });

  test("an unconfigured worker-light fails with seat_not_configured", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-light': null,
      routing: { ...DEFAULT_SEATS_CONFIG.routing, important_fast: ['worker-opus', 'worker-neon', 'worker'] as const, simple_fast: ['worker'] as const } };
    withHome(seats, home => {
      const result = argv(home, "worker-light", "--json");
      expect([result.status, result.stdout]).toEqual([1, ""]);
      expect(JSON.parse(result.stderr).error).toBe("seat_not_configured");
    });
  });

  test("saving routes reject a non-Pi worker-light; its launch is judged on its own account", () => {
    const magpieWorker = defaultSeatsConfig("magpie").worker;
    for (const configured of [{ ...magpieWorker, model: 'magpie/codex/gpt-6.2-sol', effort: 'high' }, DEFAULT_SEATS_CONFIG['worker-opus']]) {
      const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-light': { ...configured, fleet: [] },
        routing: { ...DEFAULT_SEATS_CONFIG.routing, important_deep: ['worker-light'] as const, important_fast: ['worker-light'] as const, simple_fast: ['worker-light', 'worker'] as const } };
      withHome(seats, home => {
        const initial = argv(home, 'worker-light', '--json');
        expect(initial.status, initial.stderr).toBe(0);
        mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
        for (const used of [81, 95]) {
          writeFileSync(join(home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({ observed_at: new Date().toISOString(), rate_limits: {
            seven_day: { used_percentage: used, resets_at: Math.floor(Date.now() / 1000) + 3600 },
          } }));
          const quota = seatAccountQuotas([classifyQuotaReading(readClaudeQuota({ HOME: home }), Date.now())], seats.routing);
          const result = argv(home, 'worker-light', '--json');
          expect({
            routes: formatSeatRoutes(seats, quota).split('\n').filter(line => /^route important_/u.test(line)),
            launch: [result.status, result.stdout, result.stderr ? JSON.parse(result.stderr).error : null],
          }).toEqual({
            routes: configured.runtime === 'pi'
              ? ['route important_deep: worker-light (pi magpie/codex/gpt-6.2-sol high; chatgpt unknown)', 'route important_fast: worker-light (pi magpie/codex/gpt-6.2-sol high; chatgpt unknown)']
              : [`route important_deep: none (claude ${used === 95 ? 'exhausted' : 'normal'}, reserved for advisor and orchestrator)`, `route important_fast: none (claude ${used === 95 ? 'exhausted' : 'normal'}, reserved for advisor and orchestrator)`],
            launch: configured.runtime === 'pi' ? [0, expect.any(String), null]
              : [1, '', used === 95 ? 'seat_quota_exhausted' : 'seat_quota_reserved'],
          });
        }
      });
    }
  });

  test("every configured worker seat keeps its brief, labels and issue pane naming", () => {
    const seats = { ...PI_ULTRA_SEATS, 'worker-deep': PI_ULTRA_SEATS.worker, 'worker-light': { runtime: 'pi', model: null, effort: null, tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] } };
    withHome(seats, home => withRepository(home, "rh", repo => {
      for (const seat of WORKER_SEAT_IDS) {
        const result = run(registryEnv(home), [seat, "--repository-id", "1", "--issue", "1925", "--parent", "1924", "--json"], repo);
        expect(result.status, result.stderr).toBe(0);
        const value = JSON.parse(result.stdout);
        expect(value.runtime).toBe(seats[seat]?.runtime);
        if (seat === 'worker-neon-deep') {
          const modelArgs = value.argv.indexOf('--provider');
          expect(value.argv.slice(modelArgs, modelArgs + 6)).toEqual(['--provider', 'google-ai-ultra', '--model', 'gemini-4-neon', '--thinking', 'xhigh']);
        }
        expect(value.brief).toContain("You are a worker seat.");
        expect(value.brief).toContain("Report completion or a blocker to the orchestrator with shell `rh mail send --repository-id '1' --role orchestrator --purpose report --body '<message>'`. Use `--role orchestrator` with no thread argument.");
        expect(value.brief).not.toContain("hc send");
        expect(value.brief).not.toContain("--thread-id");
        expect(value.brief).toContain("project typecheck, build, and affected tests where available; for prose only, check the changed documents.");
        expect(value.brief).not.toContain("Do not call the native `send_message` tool");
        expect(value.labels).toContain(`repo-harness.seat=${seat}`);
        expect([value.name, value.tab]).toEqual(["rh-w-1925", "#1925"]);
      }
    }));
  });

  test("gatekeeper and reviewer require a PR and launch read-only reviews; gatekeeper-deep is retired", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: "codex" as const, model: "gpt-6.2-sol" } };
    withHome(seats, home => withRepository(home, "rh", repo => {
      for (const [seat, role] of [["gatekeeper", "gk"], ["reviewer", "rv"]] as const) {
        const missing = argv(home, seat, "--json");
        expect([missing.status, JSON.parse(missing.stderr).error]).toEqual([1, "pane_name_invalid"]);
        const bare = argv(home, seat, "--pr", "1925", "--json");
        expect(bare.status, bare.stderr).toBe(0);
        const result = run(registryEnv(home), [seat, "--repository-id", "1", "--pr", "1925", "--json"], repo);
        expect(result.status, result.stderr).toBe(0);
        const value = JSON.parse(result.stdout);
        expect([value.name, value.tab]).toEqual([`rh-${role}-1925`, "PR#1925"]);
        expect(value.brief).toContain("Do not edit files, commit, push, or write to GitHub. Report the verdict first");
        expect(value.brief).toContain("Keep the review read-only and end with the original RECEIPT-JSON from the review packet as your last line. You may send a short pointer to the orchestrator with shell `rh mail send --repository-id '1' --role orchestrator --purpose review_result --body '<message>'`");
        expect(value.brief).not.toContain("hc send");
        expect(value.brief).not.toContain("--thread-id");
        expect(value.brief).toContain("Stay strictly inside the PR worktree");
        expect(value.brief).toContain("never rerun passing CI checks");
        expect(value.brief).not.toContain("project typecheck, build, and affected tests");
        expect(value.brief).not.toContain("rh review publish");
        expect(value.brief).not.toContain("You are a worker seat");
        if (seat !== "reviewer") {
          expect(agent(value)).toContain(EXPECTED_CODEX_RO_SANDBOX);
          expect(agent(value)).not.toContain('web_search="disabled"');
        } else expect(tools(agent(value))).toEqual(["WebFetch", "WebSearch", "Read", "Glob", "Grep", "Bash", "Monitor", "TaskStop"]);
        expect(value.brief).not.toContain("Do not use the network.");
      }
      const retired = argv(home, "gatekeeper-deep", "--pr", "1925", "--json");
      expect([retired.status, JSON.parse(retired.stderr).error]).toEqual([1, "seat_unknown"]);
      expect(LAUNCH_SEAT_IDS).toEqual(["orchestrator", "advisor", "council", "worker", "worker-deep", "worker-opus", "worker-neon", "worker-neon-deep", "worker-light", "gatekeeper", "gatekeeper-light", "reviewer"]);
    }));
  });

  test.each(["claude", "codex", "pi"] as const)("a %s review seat states only the reply that its cosign collector accepts", runtime => {
    const config = { runtime, model: runtime === "pi" ? "magpie/codex/gpt-6.2-sol" : null, advisor_model: null, effort: null, tools: ["net", "read", "shell"], fleet: [] } as const;
    const options = { repositoryId: "1", ...(runtime === "pi" ? { piHookExtension: "/tmp/ext.ts" } : {}) };
    const ordinary = buildSeatLaunch("gatekeeper", config, "seats", [], options);
    const standalone = buildSeatLaunch("gatekeeper", config, "seats", [], { ...options, cosign: "standalone" });
    const combined = buildSeatLaunch("gatekeeper", config, "seats", [], { ...options, cosign: "combined" });
    for (const launch of [standalone, combined]) {
      // Only the instruction text may differ: the tools, sandbox and limits stay those of an ordinary review.
      const carrier = (text: string) => runtime === "codex" ? `developer_instructions=${JSON.stringify(text)}` : text;
      expect(launch.argv).toEqual(ordinary.argv.map(arg => arg === carrier(ordinary.brief) ? carrier(launch.brief) : arg));
      expect(launch.argv).toContain(carrier(launch.brief));
      expect(launch.limits).toEqual(ordinary.limits);
      expect(launch.brief).not.toContain("Report the verdict first");
      expect(launch.brief).not.toContain("as your last line");
      expect(launch.brief).toContain("Do not edit files, commit, push, or write to GitHub.");
      expect(launch.brief.split("\n\n").slice(1)).toEqual(ordinary.brief.split("\n\n").slice(1));
    }
    expect(standalone.brief).toContain("Your final reply is only the COSIGN-JSON block");
    expect(standalone.brief).not.toContain("RECEIPT-JSON");
    expect(combined.brief).toMatch(/only two blocks: first the COSIGN-JSON block .* then the original RECEIPT-JSON block/u);
    expect(ordinary.brief).not.toContain("COSIGN-JSON");
  });

  test("Pi review seats exclude edit and write tools and report the shell path as common_commands", () => {
    for (const seat of ["gatekeeper", "reviewer"] as const) {
      withHome({ ...DEFAULT_SEATS_CONFIG, [seat]: { ...DEFAULT_SEATS_CONFIG[seat], runtime: "pi", model: null, effort: null } }, home => {
        const result = argv(home, seat, "--pr", "1928", "--json");
        expect(result.status, result.stderr).toBe(0);
        const value = JSON.parse(result.stdout);
        expect(bare(value.argv).slice(0, 11)).toEqual([`REPO_HARNESS_SEAT=${seat}`, "pi", "--exclude-tools", "edit,write",
          "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
          "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"]);
        expect(value.limits).toContainEqual({ subject: "edit", level: "common_commands" });
        expect(value.limits).toContainEqual({ subject: "hook", level: "enforced" });
      });
    }
  });

  test("Pi review and worker seats refuse to launch without the installed hook extension", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: "pi", model: null, effort: null }, "worker-light": PI_WORKER_LIGHT }, home => {
      rmSync(join(home, ".bun"), { recursive: true });
      for (const [seat, ...labels] of [["reviewer", "--pr", "1928"], ["worker-light"]] as const) {
        const result = argv(home, seat, ...labels, "--json");
        expect([result.status, JSON.parse(result.stderr).error]).toEqual([1, "pi_extension_missing"]);
      }
    });
  });

  test("an exhausted gatekeeper account launches the fallback seat as the gatekeeper; gatekeeper-fallback is no launch target", () => {
    const fallback = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: "pi" as const, model: "magpie/group/deepseek-v4.1-flash", effort: null };
    withHome({ ...DEFAULT_SEATS_CONFIG, "gatekeeper-fallback": fallback }, home => {
      const gatekeeper = () => childJson(argv(home, "gatekeeper", "--pr", "2253", "--json"));
      writeFileSync(join(home, "codex-used"), "60");
      clearQuotaCache(home);
      expect(bare(gatekeeper().argv).slice(0, 6)).toEqual(["REPO_HARNESS_SEAT=gatekeeper", "codex", "-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="high"']);
      writeFileSync(join(home, "codex-used"), "97");
      clearQuotaCache(home);
      const value = gatekeeper();
      expect([value.seat, value.runtime, bare(value.argv).slice(0, 6)]).toEqual(["gatekeeper", "pi", ["REPO_HARNESS_SEAT=gatekeeper", "pi", "--provider", "magpie", "--model", "group/deepseek-v4.1-flash"]]);
      expect(value.brief).toContain("You are the gatekeeper seat.");
      const refused = argv(home, "gatekeeper-fallback", "--pr", "2253", "--json");
      expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "seat_unknown"]);
    });
  });

  test("Codex review seats open a task checkout with untrusted project settings", () => {
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: "codex" as const, model: "gpt-6.2-sol" },
      reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: "codex" as const, model: "gpt-6.2-sol" },
    };
    withHome(seats, home => withRepository(home, "rh", (repo, worktree) => {
      recordWorktree(repo, worktree, { creator: "contract", purpose: "reviewed task", task_id: "1925" });
      for (const seat of ["gatekeeper", "reviewer"]) {
        const result = run(registryEnv(home), [seat, "--repository-id", "1", "--pr", "1925", "--json"], worktree);
        expect(result.status, result.stderr).toBe(0);
        const args = agent(JSON.parse(result.stdout));
        const cd = args.indexOf("--cd");
        expect(args.slice(cd, cd + 2)).toEqual(["--cd", worktree]);
        expect(args.filter(arg => arg.startsWith("projects="))).toEqual([
          `projects={${JSON.stringify(worktree)}={trust_level="untrusted"}}`,
        ]);
      }
    }));
  });

  test("Pi worker and review seats pass the configured provider and model", () => {
    for (const seat of ["worker", "reviewer"] as const) {
      const config = { ...DEFAULT_SEATS_CONFIG[seat], runtime: "pi", model: "magpie/cursor/deepseek-v41-flash-1017", effort: null, fleet: [] };
      withHome({ ...DEFAULT_SEATS_CONFIG, [seat]: config }, home => {
        const magpie = join(home, ".pi", "agent", "extensions", "magpie.ts");
        mkdirSync(dirname(magpie));
        writeFileSync(magpie, "");
        const result = argv(home, seat, ...(seat === "reviewer" ? ["--pr", "1950"] : []), "--json");
        expect(result.status, result.stderr).toBe(0);
        const value = JSON.parse(result.stdout);
        const review = seat === "reviewer";
        expect(bare(value.argv)).toEqual([
          `REPO_HARNESS_SEAT=${seat}`,
          "pi", "--provider", "magpie", "--model", "cursor/deepseek-v41-flash-1017",
          ...(review ? ["--exclude-tools", "edit,write"] : []),
          "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"), "-e", magpie,
          ...(review ? ["--no-skills"] : []), "--no-prompt-templates", ...(review ? ["--no-context-files"] : []),
          "--no-mcp", "--append-system-prompt", value.brief,
        ]);
      });
    }
  });

  test.each([false, true])("Pi worker-light keeps project context and enables MCP only by opt-in (mcp=%s)", mcp => {
    const workerLight = mcp ? { ...PI_WORKER_LIGHT, tools: [...PI_WORKER_LIGHT.tools, "mcp"].sort() } : PI_WORKER_LIGHT;
    withHome({ ...DEFAULT_SEATS_CONFIG, "worker-light": workerLight }, home => {
      const light = launch(home, "worker-light");
      expect(bare(light.argv)).toEqual([
        "REPO_HARNESS_SEAT=worker-light",
        "pi", "--provider", "zai", "--model", "glm-5.3-flash",
        "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
        "--no-prompt-templates", ...(mcp ? ["-e", "builtin:mcp"] : ["--no-mcp"]), "--append-system-prompt", light.brief,
      ]);
      expect(light.brief).toContain("You have no sub-agents.");
    });
  });

  test.each([
    ["claude", "claude-opus-9", ["--model", "claude-opus-9"]],
    ["codex", "gpt-7-nova", ["-m", "gpt-7-nova"]],
    ["pi", "acme/mystery-1", ["--provider", "acme", "--model", "mystery-1"]],
  ] as const)("a user-set %s model id outside the recommended list reaches the argv (#3250)", (runtime, model, flags) => {
    const worker = { ...DEFAULT_SEATS_CONFIG.worker, runtime, model, fleet: [] };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker }, home => {
      const result = argv(home, "worker", "--json");
      expect(result.status, result.stderr).toBe(0);
      const args = bare(JSON.parse(result.stdout).argv);
      expect(args.slice(args.indexOf(flags[0]), args.indexOf(flags[0]) + flags.length)).toEqual([...flags]);
    });
  });

  test("a Pi GPT worker passes configured thinking and model, and draws on the ChatGPT account", () => {
    const worker = { ...DEFAULT_SEATS_CONFIG.worker, runtime: "pi" as const, model: "magpie/codex/gpt-6.1-terra", fleet: [] };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker }, home => {
      writeFileSync(join(home, 'codex-used'), '51');
      clearQuotaCache(home);
      expect(bare(launch(home, "worker").argv).slice(0, 8)).toEqual(["REPO_HARNESS_SEAT=worker", "pi", "--provider", "magpie", "--model", "codex/gpt-6.1-terra", "--thinking", "medium"]);
      writeFileSync(join(home, 'codex-used'), '10');
      clearQuotaCache(home);
      expect(bare(launch(home, "worker").argv).slice(0, 8)).toEqual(["REPO_HARNESS_SEAT=worker", "pi", "--provider", "magpie", "--model", "codex/gpt-6.1-terra", "--thinking", "medium"]);
      writeFileSync(join(home, 'codex-used'), '95');
      clearQuotaCache(home);
      const exhausted = argv(home, "worker", "--json");
      expect([exhausted.status, JSON.parse(exhausted.stderr).error]).toEqual([1, "seat_quota_exhausted"]);
    });
    const seats = { ...DEFAULT_SEATS_CONFIG, worker };
    expect(formatSeatRoutes(seats, seatAccountQuotas([], seats.routing))).toContain("route simple_fast: worker-light (agy gemini-helium-xhigh; agy_gemini unknown)");
    // The rh quota routes show only a shipped recommended id; any other id, such as a pasted secret, shows as its seat field (#3250).
    const pasted = { ...seats, worker: { ...worker, model: "magpie/o3sk-live-0123456789" }, gatekeeper: { ...seats.gatekeeper, runtime: "codex" as const, model: "o3sk-live-0123456789" },
      routing: { ...seats.routing, simple_fast: ["worker"] as const } };
    const routes = formatSeatRoutes(pasted, seatAccountQuotas([], pasted.routing));
    expect(routes).not.toContain("o3sk-live-0123456789");
    expect(routes).toContain("route simple_fast: worker (pi seats.worker.model medium; no quota data)");
    expect(routes).toContain("gatekeeper: gatekeeper (codex seats.gatekeeper.model");
    const reading = decodeCodexRateLimitsResult({ rateLimits: { primary: { usedPercent: 95, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 84 * 3600 } } }, new Date().toISOString());
    expect(formatSeatRoutes({ ...seats, routing: { ...seats.routing, simple_fast: ["worker"] as const } }, seatAccountQuotas([classifyQuotaReading(reading, Date.now())], seats.routing))).toContain("route simple_fast: none (chatgpt exhausted)");
  });

  test.each([
    ["darwin", "steady"],
    ["linux", "steady"],
    ["darwin", "transient refresh failure"],
    ["darwin", "sleep past deadline recovers"],
    ["darwin", "refresh failure past deadline"],
    ["darwin", "exit during refresh"],
    ["darwin", "native extensions"],
    ["linux", "native extensions"],
  ] as const)("Google AI Ultra launcher rotates an access-only bearer outside the %s sandbox (%s)", async (platform, scenario) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seats-pi-ultra-")));
    const home = join(root, "home");
    const state = join(home, ".repo-harness", "pi-seats");
    const scratch = join(root, "scratch");
    const repo = join(root, "repo");
    const native = join(home, ".pi", "agent");
    const nativeStore = join(native, "synthetic-provider-store");
    const finished = join(root, "finished");
    for (const path of [join(native, "sessions"), scratch, repo, state]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const nativeRecord = JSON.stringify({ "google-ai-ultra": { refresh: "synthetic-refresh-secret" } });
    writeFileSync(nativeStore, nativeRecord);
    symlinkSync(nativeStore, join(native, "auth.json"));
    for (const dir of [join(native, "npm", "node_modules", "demo"), join(native, "bin"), join(native, "skills", "in-root"), join(home, "local-pkg"), join(home, "real-skill")]) mkdirSync(dir, { recursive: true });
    symlinkSync(join(home, "real-skill"), join(home, "outside-skill"));
    writeFileSync(join(native, "AGENTS.md"), "global context\n");
    writeFileSync(join(home, "local-pkg", ".env"), "SYNTHETIC=1\n");
    writeFileSync(join(native, "mcp-auth.json"), "{}\n");
    const realExtensions = join(home, "real-extensions");
    const hasExtensions = scenario === "native extensions";
    if (hasExtensions) {
      mkdirSync(join(realExtensions, "demo"), { recursive: true });
      writeFileSync(join(realExtensions, "demo", ".env"), "SYNTHETIC=1\n");
      symlinkSync(realExtensions, join(native, "extensions"));
    }
    const packages = ["../../local-pkg", "npm:demo", { source: "../../filtered-pkg", extensions: [] }];
    const skills = ["../../outside-skill", "skills/in-root", "~/home-skill", "!skills/in-root/old"];
    writeFileSync(join(native, "settings.json"), JSON.stringify({ theme: "dark", packages, skills }));
    const pi = join(root, "pi");
    writeFileSync(pi, `#!/bin/sh
[ "$PI_CODING_AGENT_DIR" = "$TEST_NATIVE_PI" ] || exit 2
if [ "$*" = list ]; then
  [ "$PI_OFFLINE" = 1 ] || exit 5
  printf '%s\\n' 'User packages:' '  ../../local-pkg' '    ${join(home, "local-pkg")}' '  npm:demo' '    ${join(native, "npm", "node_modules", "demo")}' '  ../../filtered-pkg (filtered)' '    ${join(home, "filtered-pkg")}'
  exit 0
fi
[ "$*" = 'auth print-bearer-token --provider google-ai-ultra --min-expiry 15m' ] || exit 3
if [ -f "$TEST_REFRESHED" ]; then
  if [ -n "$TEST_FAIL_ALWAYS" ]; then
    exit 4
  fi
  if [ -n "$TEST_FAIL_ONCE" ] && [ ! -f "$TEST_FAIL_ONCE" ]; then
    touch "$TEST_FAIL_ONCE"
    exit 4
  fi
  if [ -n "$TEST_BLOCK_REFRESH" ]; then
    printf '%s\\n' "$$" > "$TEST_BLOCK_REFRESH"
    exec /bin/sleep 30
  fi
  printf '%s\\n' synthetic-second-access
else
  touch "$TEST_REFRESHED" && printf '%s\\n' synthetic-first
fi
`, { mode: 0o700 });
    const argv = ["env", platform === "darwin" ? pi : "pi", "--provider", "google-ai-ultra", "--model", "gemini-helium"];
    const path = [...(platform === "darwin" ? [] : [root]), "/usr/bin", "/bin"].join(delimiter);
    const transient = scenario === "transient refresh failure";
    const sleepPastDeadline = scenario === "sleep past deadline recovers";
    const deadlineExhausted = scenario === "refresh failure past deadline";
    const blockedRefresh = scenario === "exit during refresh" ? join(root, "refresh-pid") : undefined;
    const env = { HOME: home, PATH: path, TEST_NATIVE_PI: native, TEST_REFRESHED: join(root, "refreshed"),
      ...(transient ? { TEST_FAIL_ONCE: join(root, "failed-once") } : {}),
      ...(deadlineExhausted ? { TEST_FAIL_ALWAYS: "1" } : {}),
      ...(blockedRefresh ? { TEST_BLOCK_REFRESH: blockedRefresh } : {}) };
    let stagedRoot = "";
    let bearer = "";
    let rotations = 0;
    let fakeNow = 1_000;
    try {
      const gone = spawn("/bin/sh", ["-c", "exit 0"]);
      await once(gone, "exit");
      const stale = mkdtempSync(join(state, `rh-pi-seat-${gone.pid!}-`));
      const live = mkdtempSync(join(state, `rh-pi-seat-${process.pid}-`));
      const link = join(state, `rh-pi-seat-${gone.pid!}-linked`);
      symlinkSync(native, link);
      writeFileSync(join(stale, "synthetic-bearer"), "synthetic-orphan");
      const run = () => runPiUltraSeat({ sandbox: { host: "pi", editScope: "tmp_only", homeDir: home, tmpDir: scratch, repoRoot: repo, platform },
        agentDirectory: native, piIndex: 1, requiresZaiEnvAuth: false }, argv, env, {
        now: () => fakeNow,
        startSeat(command, args, options) {
          const agent = args.find(arg => arg.startsWith("PI_CODING_AGENT_DIR="))!.slice("PI_CODING_AGENT_DIR=".length);
          expect(args).toContain(`${NATIVE_PI_AGENT_DIR_ENV}=${native}`);
          stagedRoot = dirname(agent);
          expect(dirname(stagedRoot)).toBe(state);
          expect(existsSync(stale)).toBe(false);
          expect(existsSync(live)).toBe(true);
          expect(lstatSync(link).isSymbolicLink()).toBe(true);
          bearer = join(stagedRoot, "bearer", "token.json");
          for (const name of ["npm", "bin", "AGENTS.md"]) expect(readlinkSync(join(agent, name))).toBe(join(native, name));
          expect(existsSync(join(agent, "mcp-auth.json"))).toBe(false);
          const stagedExtensions = join(agent, "extensions");
          expect(existsSync(stagedExtensions)).toBe(hasExtensions);
          if (hasExtensions && platform === "darwin") expect(readlinkSync(stagedExtensions)).toBe(realExtensions);
          const stagedSettings = join(agent, "settings.json");
          expect(lstatSync(stagedSettings).isFile()).toBe(true);
          expect(statSync(stagedSettings).mode & 0o777).toBe(0o400);
          expect(JSON.parse(readFileSync(stagedSettings, "utf8"))).toEqual({ theme: "dark",
            packages: [join(home, "local-pkg"), "npm:demo", { source: join(home, "filtered-pkg"), extensions: [] }],
            skills: [join(home, "real-skill"), ...skills.slice(1)] });
          const emptyAuth = join(agent, "auth.json");
          expect(statSync(emptyAuth).size).toBe(3);
          expect(statSync(emptyAuth).mode & 0o777).toBe(0o400);
          expect(statSync(bearer).mode & 0o777).toBe(0o600);
          expect(statSync(bearer).size).toBe("synthetic-first".length);
          const { providers } = JSON.parse(readFileSync(join(agent, "models.json"), "utf8"));
          expect(providers["google-ai-ultra"]).toEqual({ apiKey: `!/bin/cat '${bearer}'`, authHeader: true });
          expect(JSON.stringify([args, options.env, providers])).not.toMatch(/synthetic-(?:refresh|first|second)/u);
          if (platform === "darwin") {
            expect(command).toBe("/usr/bin/sandbox-exec");
            const policy = readFileSync(args[1]!, "utf8");
            const [writes, reads] = policy.split("(deny file-read-data");
            const deniedWrites = writes!.split("(deny file-write*").at(-1);
            expect(deniedWrites).toContain(`(literal "${emptyAuth}")`);
            expect(deniedWrites).toContain(`(subpath "${dirname(bearer)}")`);
            const [deniedReads, allowedReads] = reads!.split("(allow file-read-data");
            expect(deniedReads).toContain(`(literal "${nativeStore}")`);
            expect(allowedReads).not.toContain(native);
            expect(allowedReads).toContain(`(literal "${bearer}")`);
          } else {
            expect(command).toBe("bwrap");
            const mounts = args.join("\n");
            expect(mounts).toContain(`--ro-bind\n/dev/null\n${nativeStore}`);
            expect(mounts).toContain(`--ro-bind\n${dirname(bearer)}\n${dirname(bearer)}`);
            expect(mounts).toContain(`--ro-bind-try\n${emptyAuth}\n${emptyAuth}`);
            expect(mounts).toContain(`--ro-bind\n/dev/null\n${join(home, "local-pkg", ".env")}`);
            const mountTargets = args.flatMap((arg, index) => /^--(?:ro-)?bind/u.test(arg) ? [args[index + 2]!] : []);
            for (const target of mountTargets.filter(path => path.startsWith(`${stagedRoot}/`))) {
              expect(lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
            }
            if (hasExtensions) {
              const writableAgent = mounts.indexOf(`--bind\n${agent}\n${agent}`);
              expect(writableAgent).toBeGreaterThan(-1);
              for (const path of [realExtensions, stagedExtensions]) {
                const bind = mounts.indexOf(`--ro-bind\n${realExtensions}\n${path}\n`);
                expect(bind).toBeGreaterThan(writableAgent);
                expect(mounts.indexOf(`--ro-bind\n/dev/null\n${join(path, "demo", ".env")}`)).toBeGreaterThan(bind);
              }
            }
            for (const grant of ["local-pkg", "real-skill"]) expect(mounts).toContain(`${join(home, grant)}\n${join(home, grant)}`);
          }
          return spawn("/bin/sh", ["-c", 'while [ ! -s "$1" ] && [ ! -f "$2" ]; do sleep .01; done', "sh", blockedRefresh ?? finished, finished]);
        },
        async waitForRefresh(signal, delayMs) {
          if (rotations++ === 0) {
            if (sleepPastDeadline || deadlineExhausted) fakeNow += 20 * 60_000;
            return;
          }
          if (transient && rotations === 2) {
            expect(delayMs).toBe(5_000);
            expect(statSync(bearer).size).toBe("synthetic-first".length);
            return;
          }
          if (transient || sleepPastDeadline) expect(delayMs).toBe(5 * 60_000);
          expect(statSync(bearer).size).toBe("synthetic-second-access".length);
          writeFileSync(finished, "");
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      });
      if (deadlineExhausted) {
        await expect(run()).rejects.toThrow(/pi_ultra_refresh_window_closed/u);
      } else {
        expect(await run()).toBe(0);
      }
      if (blockedRefresh !== undefined) {
        const pid = Number(readFileSync(blockedRefresh, "utf8"));
        expect(pid).toBeGreaterThan(0);
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      }
      expect(existsSync(stagedRoot)).toBe(false);
      expect(readFileSync(nativeStore, "utf8")).toBe(nativeRecord);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  test.each([
    ["a resource path that names the native directory", { skills: [".."] }, undefined],
    ["a pattern that leaves the agent directory", { prompts: ["!../shared/*.md"] }, undefined],
    ["a resource path that names HOME", { skills: ["../.."] }, undefined],
    ["a resource path that names another host's directory", { skills: ["../../.codex"] }, undefined],
    ["a resource path that holds the real MCP auth store", { skills: ["../../vault"] }, ["mcp-auth.json", "vault/store"]],
    ["a linked agent entry that names another host's directory", {}, ["skills", ".codex"]],
  ] as const)("Google AI Ultra launcher refuses %s", async (_case, settings, link) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seats-pi-ultra-settings-")));
    const home = join(root, "home");
    const native = join(home, ".pi", "agent");
    for (const path of [native, join(root, "scratch"), join(root, "repo"), join(home, ".repo-harness", "pi-seats")]) mkdirSync(path, { recursive: true, mode: 0o700 });
    for (const dir of [".codex", "vault/store"]) mkdirSync(join(home, dir), { recursive: true });
    if (link !== undefined) symlinkSync(join(home, link[1]), join(native, link[0]));
    writeFileSync(join(native, "settings.json"), JSON.stringify(settings));
    const pi = join(root, "pi");
    writeFileSync(pi, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    try {
      await expect(runPiUltraSeat({
        sandbox: { host: "pi", editScope: "tmp_only", homeDir: home, tmpDir: join(root, "scratch"), repoRoot: join(root, "repo"), platform: "darwin" },
        agentDirectory: native, piIndex: 1, requiresZaiEnvAuth: false,
      }, ["env", pi, "--provider", "google-ai-ultra", "--model", "gemini-4-hydrogen"], {
        HOME: home, PATH: ["/usr/bin", "/bin"].join(delimiter),
      })).rejects.toThrow(/pi_ultra_unsafe_settings_path/u);
      expect(readdirSync(join(home, ".repo-harness", "pi-seats"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Google AI Ultra launcher reports pi_ultra_refresh_failed when native auth.json is absent", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seats-pi-ultra-missing-auth-")));
    const home = join(root, "home");
    const scratch = join(root, "scratch");
    const repo = join(root, "repo");
    const native = join(home, ".pi", "agent");
    for (const path of [native, scratch, repo, join(home, ".repo-harness", "pi-seats")]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const pi = join(root, "pi");
    writeFileSync(pi, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    try {
      await expect(runPiUltraSeat({
        sandbox: { host: "pi", editScope: "tmp_only", homeDir: home, tmpDir: scratch, repoRoot: repo, platform: "darwin" },
        agentDirectory: native, piIndex: 1, requiresZaiEnvAuth: false,
      }, ["env", pi, "--provider", "google-ai-ultra", "--model", "gemini-helium"], {
        HOME: home, PATH: ["/usr/bin", "/bin"].join(delimiter),
      })).rejects.toThrow(/pi_ultra_refresh_failed/u);
      expect(readdirSync(join(home, ".repo-harness", "pi-seats"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a subsequent Pi launch uses the native agent directory inherited from an Ultra seat", () => {
    const workerNeon = { ...PI_ULTRA_WORKER_NEON, fleet: [] };
    withHome({ ...PI_ULTRA_SEATS, "worker-neon": workerNeon }, home => {
      const native = join(home, "custom-pi");
      mkdirSync(native);
      writeFileSync(join(native, "settings.json"), JSON.stringify({ shellPath: join(home, "good-shell") }));
      const staged = join(home, ".repo-harness", "pi-seats", "rh-pi-seat-123-abcdef", "agent");
      const env = { ...registryEnv(home), PI_CODING_AGENT_DIR: staged, [NATIVE_PI_AGENT_DIR_ENV]: native };
      const probeLog = join(home, "unexpected-pi-probe");
      const bin = join(home, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pi"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(probeLog)}, 'unexpected auth check');\n`, { mode: 0o755 });
      expect(collectSeatPoolSnapshot({ ...env, PATH: bin }).probes.find(p => p.id === "pi")?.piProviders?.["google-ai-ultra"]).toBe("unknown");
      expect(existsSync(probeLog)).toBe(false);

      const ultra = run(env, ["worker-neon", "--json"]);
      expect(ultra.status, ultra.stderr).toBe(0);
      const plan = JSON.parse(JSON.parse(ultra.stdout).argv[2]);
      expect(plan.agentDirectory).toBe(native);
      expect(plan.sandbox.hostConfigDir).toBe(native);

      const otherPi = run(env, ["worker-light", "--json"]);
      expect(otherPi.status, otherPi.stderr).toBe(0);
      expect(JSON.parse(otherPi.stdout).argv).toEqual(expect.arrayContaining([
        NATIVE_PI_AGENT_DIR_ENV, `PI_CODING_AGENT_DIR=${native}`,
      ]));
    });
  });

  test("Google AI Ultra refuses a configured fleet before writing roles or starting Pi", () => {
    withHome({ ...PI_ULTRA_SEATS, "worker-neon": PI_ULTRA_WORKER_NEON }, home => {
      const result = run({ HOME: home, ZAI_API_KEY: "" }, ["worker-neon", "--json"]);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr)).toMatchObject({ error: "pi_ultra_fleet_unsupported", message: SEAT_POOL_REASONS.pi_ultra_fleet_unsupported });
      expect(existsSync(join(home, ".repo-harness", "seats", "pi-fleet"))).toBe(false);
    });
  });

  test("an Ultra worker accepts its built-in Z.ai explorer with an inherited key", () => {
    const seats = { ...PI_ULTRA_SEATS, "worker-neon": PI_ULTRA_WORKER_NEON };
    withHome(seats, home => {
      const bin = join(home, ".quota-bin");
      const packageDirectory = join(home, "pi-subagents");
      mkdirSync(packageDirectory);
      writeFileSync(join(packageDirectory, "package.json"), JSON.stringify({ name: "pi-subagents" }));
      const packages = `User packages:\n  npm:pi-subagents\n    ${packageDirectory}`;
      writeFileSync(join(bin, "pi"), `#!${process.execPath}\nif (process.argv[2] === 'list') console.log(${JSON.stringify(packages)});\n`, { mode: 0o755 });
      const key = "synthetic-zai-key";
      const { status, stdout, stderr } = run({ ...registryEnv(home), PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`, ZAI_API_KEY: key }, ["worker-neon", "--json"]);
      expect(status, stderr).toBe(0);
      expect(stdout).not.toContain(key);
      const launch = JSON.parse(stdout);
      expect(JSON.parse(launch.argv[2])).toMatchObject({ requiresZaiEnvAuth: true });
      expect(launch.argv).toContain(packageDirectory);
      const roles = launch.argv.find((arg: string) => arg.startsWith("PI_SUBAGENT_EXTRA_AGENT_DIRS=")).split("=", 2)[1];
      expect(readFileSync(join(roles, "rh-explorer.md"), "utf8")).toContain(`model: ${JSON.stringify(PI_SUB_AGENT_DEFAULTS.explorer.model)}`);

      const pi: SeatPoolProbe = { ...emptySeatPoolProbe("pi", "available"), platform: "darwin", zaiEnvAuth: true,
        piProviders: { zai: "available", "google-ai-ultra": "available" } };
      const configured = (probe: SeatPoolProbe, config = seats) => buildSeatPool(config, [probe], new Date().toISOString()).seats
        .find(row => row.seat === "worker-neon")?.configured;
      expect(configured(pi)).toMatchObject({ in_pool: true, reason: "available" });
      expect(configured({ ...pi, zaiEnvAuth: false })).toMatchObject({ in_pool: false, reason: "pi_ultra_fleet_unsupported" });
      expect(configured(pi, { ...seats, pi_sub_agent_models: { explorer: "zai/custom-model" } }))
        .toMatchObject({ in_pool: false, reason: "pi_ultra_fleet_unsupported" });
    });
  });

  test("an isolated Ultra pool uses its staged bearer and inherited Z.ai key without a native auth probe", () => {
    withHome(undefined, home => {
      const stagedRoot = join(home, ".repo-harness", "pi-seats", "rh-pi-seat-123-abcdef");
      const agent = join(stagedRoot, "agent");
      const bearer = join(stagedRoot, "bearer", "token.json");
      mkdirSync(agent, { recursive: true });
      mkdirSync(dirname(bearer), { recursive: true });
      writeFileSync(bearer, "synthetic-ultra-bearer", { mode: 0o600 });
      const bin = join(home, "bin");
      mkdirSync(bin);
      const probeLog = join(home, "unexpected-pi-probe");
      writeFileSync(join(bin, "pi"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(probeLog)}, 'unexpected auth check');\n`, { mode: 0o755 });
      const env = { ...registryEnv(home), PATH: bin, PI_CODING_AGENT_DIR: agent,
        [NATIVE_PI_AGENT_DIR_ENV]: join(home, ".pi", "agent"), ZAI_API_KEY: "synthetic-zai-key" };
      const { probes } = collectSeatPoolSnapshot(env);
      const pi = probes.find(probe => probe.id === "pi");
      expect(pi).toMatchObject({ zaiEnvAuth: true, piProviders: { "google-ai-ultra": "available", zai: "available" } });
      const defaults = resolveDefaultSeats(probes, { enabledRuntimes: ["pi"] });
      for (const seat of ["worker-light", "gatekeeper-light"] as const) {
        expect(defaults.resolved[seat]).toMatchObject({ status: "resolved", seat: { model: "google-ai-ultra/gemini-helium" } });
      }
      utimesSync(bearer, 0, 0);
      const stale = collectSeatPoolSnapshot({ ...env, ZAI_API_KEY: "" }).probes.find(probe => probe.id === "pi");
      expect(stale).toMatchObject({ zaiEnvAuth: false, piProviders: { "google-ai-ultra": "unknown", zai: "signed_out" } });
      expect(existsSync(probeLog)).toBe(false);
    });
  });

  test("Windows Google AI Ultra is excluded by pool and board and refused by use and launch", async () => {
    const home = mkdtempSync(join(tmpdir(), "seats-ultra-windows-"));
    try {
      const env = registryEnv(home);
      mkdirSync(env.REPO_HARNESS_HOME);
      const workerNeon = { ...PI_ULTRA_WORKER_NEON, fleet: [] };
      writeFileSync(join(env.REPO_HARNESS_HOME, "config.json"), JSON.stringify({ seats: { ...PI_ULTRA_SEATS, "worker-neon": workerNeon } }));
      const configuration = readSeatsConfiguration(env);
      const probes: SeatPoolProbe[] = [{ ...emptySeatPoolProbe("pi", "available"), platform: "win32", piProviders: { "google-ai-ultra": "available" } }];
      const code = "pi_ultra_sandbox_required";
      const message = SEAT_POOL_REASONS[code];
      const pool = decodeSeatPool(buildSeatPool(configuration.seats, probes, new Date().toISOString()));
      expect(pool.seats.find(row => row.seat === "worker-neon")).toMatchObject({
        configured: { reason: code, in_pool: false }, excluded: expect.arrayContaining([expect.objectContaining({ model: workerNeon.model, status: code, reason: message })]),
      });
      const missingPiProbes: SeatPoolProbe[] = [{ ...emptySeatPoolProbe("pi", "not_installed"), platform: "win32" }];
      const missingPiPool = decodeSeatPool(buildSeatPool(configuration.seats, missingPiProbes, new Date().toISOString()));
      expect(missingPiPool.seats.find(row => row.seat === "worker-neon")).toMatchObject({
        configured: { reason: "not_installed", in_pool: false },
        excluded: expect.arrayContaining([expect.objectContaining({ model: workerNeon.model, status: "not_installed" })]),
      });
      const unknownAuthProbes: SeatPoolProbe[] = [{ ...emptySeatPoolProbe("pi", "available"), platform: "win32", piProviders: { "google-ai-ultra": "unknown" } }];
      expect(seatModelBlock("worker-neon", workerNeon, configuration.seats, unknownAuthProbes)).toContain(message);
      expect(seatModelBlock("worker-neon", workerNeon, configuration.seats, probes)).toContain(message);
      expect(seatPoolRoutes("worker-neon", { ...workerNeon, runtime: "agy", model: "gemini-4-neon-high" }, configuration, probes, seatAccountQuotas([], configuration.seats.routing))).toEqual([]);
      await expect(applySeatsSettings({ expected_revision: configuration.revision, selection: {
        seat: "worker-neon", selector: `pi/${workerNeon.model}`, audit: () => { throw new Error("unexpected audit"); },
      } }, env, { platform: "win32" })).rejects.toMatchObject({ code, message });
      await expect(effectiveSeatLaunch("worker-neon", {}, env, home, {
        platform: "win32", providerUnavailable: reason => new Error(reason),
      })).rejects.toMatchObject({ code, message });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("direct google-ai-ultra worker and advisor launches use the saved model and thinking with unknown quota", () => {
    const advisor = { ...PI_ULTRA_SEATS.advisor, model: "google-ai-ultra/gemini-4-carbon", effort: "medium" };
    withHome({ ...PI_ULTRA_SEATS, advisor }, home => {
      const log = join(home, "agy-calls");
      writeFileSync(join(home, ".quota-bin", "agy"), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(log)}, 'unexpected agy call');
`, { mode: 0o755 });
      for (const [seat, model, thinking] of [["advisor", "gemini-4-carbon", "medium"], ["worker-neon", "gemini-4-neon", "high"]]) {
        const result = argv(home, seat!, "--json");
        expect(result.status, result.stderr).toBe(0);
        const args = bare(JSON.parse(result.stdout).argv);
        expect(args.slice(args.indexOf("--provider"), args.indexOf("--provider") + 6))
          .toEqual(["--provider", "google-ai-ultra", "--model", model, "--thinking", thinking]);
        if (seat === "advisor") {
          expect(args).not.toContain("--no-extensions");
        } else {
          expect(args.slice(args.indexOf("--no-extensions"), args.indexOf("--append-system-prompt"))).toEqual([
            "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
            "--no-prompt-templates", "--no-mcp",
          ]);
        }
      }
      expect(existsSync(log)).toBe(false);
    });
  });

  test.each([
    ["npm:pi-subagents@0.89.1", "npm/node_modules/pi-subagents", true],
    ["git:github.com/nicobailon/pi-subagents", "git/github.com/nicobailon/pi-subagents", true],
    ["./fleet-package", "fleet-package", true],
    ["npm:pi-subagents", "npm/node_modules/pi-subagents", false],
  ] as const)("a Pi worker resolves %s at %s only when installed (%s)", (source, relativePath, installed) => {
    const worker = { ...DEFAULT_SEATS_CONFIG.worker, runtime: "pi", model: "zai/glm-5.3-flash" };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker }, home => {
      const agentDir = join(home, "worker-pi");
      mkdirSync(agentDir);
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: join(home, "good-shell") }));
      const packagePath = join(agentDir, relativePath);
      if (installed) {
        mkdirSync(packagePath, { recursive: true });
        writeFileSync(join(packagePath, "package.json"), JSON.stringify({ name: "pi-subagents" }));
      }
      const list = `User packages:\n  ${source}\n    ${packagePath}\n`;
      writeFileSync(join(home, ".quota-bin", "pi"), `#!${process.execPath}
if (process.argv[2] !== 'list' || process.env.PI_CODING_AGENT_DIR !== ${JSON.stringify(agentDir)}) process.exit(1);
process.stdout.write(${JSON.stringify(list)});
`, { mode: 0o755 });
      const result = run({ HOME: home, PI_CODING_AGENT_DIR: "~/worker-pi" }, ["worker", "--json"]);
      expect(result.status, result.stderr).toBe(0);
      const args = bare(JSON.parse(result.stdout).argv) as string[];
      expect(args.slice(args.indexOf("--no-extensions"), args.indexOf("--append-system-prompt"))).toEqual([
        "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
        ...(installed ? ["-e", packagePath] : []), "--no-prompt-templates", "--no-mcp",
      ]);
    });
  });

  test("a Pi advisor gets its own read-only roles on the default or overridden model", () => {
    const advisor = { ...PI_ULTRA_ADVISOR, model: PI_WORKER_LIGHT.model };
    const seats = { ...PI_ULTRA_SEATS, advisor };
    withHome(seats, home => {
      const neon = launch(home, "advisor");
      const [editScope, seatArg, toolsArg, assignment, command, providerFlag, provider, modelFlag, model] = bare(neon.argv) as string[];
      expect([editScope, seatArg, toolsArg]).toEqual([
        "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
        "REPO_HARNESS_SEAT=advisor",
        `REPO_HARNESS_SEAT_TOOLS=${advisor.tools.join(",")}`,
      ]);
      const directory = assignment!.replace("PI_SUBAGENT_EXTRA_AGENT_DIRS=", "");
      expect(directory.startsWith(join(realpathSync(home), ".repo-harness", "seats", "pi-fleet"))).toBe(true);
      expect([command, providerFlag, provider, modelFlag, model]).toEqual(["pi", "--provider", "zai", "--model", "glm-5.3-flash"]);
      expect(readdirSync(directory).sort()).toEqual(["rh-deep-reasoner.md", "rh-explorer.md"]);
      const explorer = readFileSync(join(directory, "rh-explorer.md"), "utf8");
      expect(explorer).toContain("name: rh-explorer\n");
      expect(explorer).toContain(`model: ${JSON.stringify(PI_SUB_AGENT_DEFAULTS.explorer.model)}\nthinking: high\ntools: read, grep, find, ls, bash\n`);
      const reasoner = readFileSync(join(directory, "rh-deep-reasoner.md"), "utf8");
      expect(reasoner).toContain('model: "magpie/codex/gpt-6.3-astra"\nthinking: high\ntools: read, grep, find, ls, bash\n');
      expect(neon.brief).toContain("Collect evidence through your sub-agents: `rh-deep-reasoner`, `rh-explorer`.");
      expect(neon.limits).toContainEqual({ subject: "fleet", level: "instructions_only" });

      const override = "magpie/group/deepseek-v4.1-flash";
      writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({ seats: { ...seats, pi_sub_agent_models: { explorer: override } } }));
      const overridden = String(bare(launch(home, "advisor").argv)[3]).replace("PI_SUBAGENT_EXTRA_AGENT_DIRS=", "");
      expect(overridden).not.toBe(directory);
      expect(readFileSync(join(overridden, "rh-explorer.md"), "utf8")).toContain(`model: ${JSON.stringify(override)}\n`);
      expect(readFileSync(join(overridden, "rh-deep-reasoner.md"), "utf8")).toBe(reasoner);
    });
  });

  test("Pi reset seats inject REPO_HARNESS_SEAT* with repositoryId while Pi workers export seat/repository without reset-only or edit-scope env", () => {
    const piOrchestrator = buildSeatLaunch("orchestrator", { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["read", "shell", "net", "tasks", "gh"], fleet: [] }, "seats", [], { repositoryId: "12345" });
    expect(bare([...piOrchestrator.argv]).slice(0, 6)).toEqual([
      "REPO_HARNESS_SEAT_EDIT_SCOPE=none",
      "REPO_HARNESS_SEAT=orchestrator",
      "REPO_HARNESS_SEAT_REPOSITORY=12345",
      "REPO_HARNESS_SEAT_MODEL=google-ai-ultra/gemini-4-neon",
      "REPO_HARNESS_SEAT_EFFORT=xhigh",
      "pi",
    ]);
    expect(values([...piOrchestrator.argv], "--exclude-tools")).toEqual(["ask_user_question"]);
    expect(piOrchestrator.argv).not.toContain("--no-extensions");
    expect(piOrchestrator.brief).toContain("Do not call a blocking question tool");

    const piAdvisor = buildSeatLaunch("advisor", { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["read", "shell", "net"], fleet: [] }, "seats", [], { repositoryId: "12345", piRoleDirectory: "/tmp/pi-fleet" });
    expect(bare([...piAdvisor.argv]).slice(0, 8)).toEqual([
      "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
      "REPO_HARNESS_SEAT=advisor",
      "REPO_HARNESS_SEAT_TOOLS=read,shell,net",
      "REPO_HARNESS_SEAT_REPOSITORY=12345",
      "REPO_HARNESS_SEAT_MODEL=google-ai-ultra/gemini-4-neon",
      "REPO_HARNESS_SEAT_EFFORT=xhigh",
      "PI_SUBAGENT_EXTRA_AGENT_DIRS=/tmp/pi-fleet",
      "pi",
    ]);
    expect(piAdvisor.argv.filter(arg => arg === "REPO_HARNESS_SEAT=advisor")).toHaveLength(1);
    expect(values([...piAdvisor.argv], "--exclude-tools")).toEqual([]);
    const piAdvisorUnlabeled = buildSeatLaunch("advisor", { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["read", "shell", "net"], fleet: [] }, "seats", []);
    expect(bare([...piAdvisorUnlabeled.argv]).slice(0, 4)).toEqual([
      "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
      "REPO_HARNESS_SEAT=advisor",
      "REPO_HARNESS_SEAT_TOOLS=read,shell,net",
      "pi",
    ]);
    expect(piAdvisorUnlabeled.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_REPOSITORY="))).toBe(false);
    const piWorker = buildSeatLaunch("worker", { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "xhigh", tools: ["edit", "read", "shell"], fleet: [] }, "seats", [], { repositoryId: "12345" });
    const workerBare = bare([...piWorker.argv]);
    expect(workerBare.slice(0, 3)).toEqual(["REPO_HARNESS_SEAT=worker", "REPO_HARNESS_SEAT_REPOSITORY=12345", "pi"]);
    expect(values([...piWorker.argv], "--exclude-tools")).toEqual([]);
    expect(workerBare.some(arg => typeof arg === "string" && /^REPO_HARNESS_SEAT_(?:EDIT_SCOPE|TOOLS|MODEL|EFFORT|STARTED_AT)=/u.test(arg))).toBe(false);

    const codexOrchestrator = buildSeatLaunch("orchestrator", { runtime: "codex", model: "gpt-6.2-sol", advisor_model: null, effort: "high", tools: ["read", "shell", "net", "gh"], fleet: [] }, "seats", [], { repositoryId: "12345" });
    expect(bare([...codexOrchestrator.argv]).slice(0, 2)).toEqual(["REPO_HARNESS_SEAT_EDIT_SCOPE=none", "codex"]);
    expect(codexOrchestrator.brief).toContain("Do not call a blocking question tool");
  });

  test.skipIf(process.platform === "win32")("Pi role overrides stay private under umask 022", () => {
    const advisor = { ...PI_ULTRA_ADVISOR, model: PI_WORKER_LIGHT.model };
    const override = "synthetic/example-private-model";
    withHome({ ...PI_ULTRA_SEATS, advisor, pi_sub_agent_models: { explorer: override } }, home => {
      const previousUmask = process.umask(0o022);
      try {
        const directory = String(bare(launch(home, "advisor").argv)[3]).replace("PI_SUBAGENT_EXTRA_AGENT_DIRS=", "");
        const explorer = join(directory, "rh-explorer.md");
        expect(readFileSync(explorer, "utf8")).toContain(`model: ${JSON.stringify(override)}\n`);
        expect(statSync(directory).mode & 0o777).toBe(0o700);
        expect(statSync(explorer).mode & 0o777).toBe(0o600);
        expect(statSync(join(directory, "rh-deep-reasoner.md")).mode & 0o777).toBe(0o600);

        chmodSync(directory, 0o755);
        chmodSync(explorer, 0o644);
        expect(bare(launch(home, "advisor").argv)[3]).toBe(`PI_SUBAGENT_EXTRA_AGENT_DIRS=${directory}`);
        expect(statSync(directory).mode & 0o777).toBe(0o700);
        expect(statSync(explorer).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(previousUmask);
      }
    });
  });

  test("every role name in a Pi advisor brief is the generated rh- name", () => {
    const advisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "pi" as const, model: "magpie/codex/gpt-6-astra", effort: null, fleet: ["deep-reasoner", "explorer"] };
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor }, home => {
      writeFileSync(join(home, 'codex-used'), '51');
      const { brief } = launch(home, "advisor");
      expect(brief).toContain("`rh-deep-reasoner`, `rh-explorer`");
      expect(brief).toContain("Use rh-deep-reasoner only for an independent second judgment.");
      expect(brief).not.toMatch(/(?<!rh-)deep-reasoner/u);
    });
  });

  test("Claude advisor flags follow the setting and disappear in saving mode", () => {
    // #3091: a null advisor_model outside saving mode keeps the user's own persistent Claude Code advisorModel setting.
    withHome(DEFAULT_SEATS_CONFIG, home => {
      const args = launch(home, 'worker-opus').argv;
      expect(args).not.toContain('--advisor');
      expect(args).not.toContain('CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1');
    });
    const seats = { ...DEFAULT_SEATS_CONFIG,
      'worker-opus': { ...DEFAULT_SEATS_CONFIG['worker-opus'], advisor_model: 'fable' },
      orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, advisor_model: 'fable' } };
    withHome(seats, home => {
      const args = launch(home, 'worker-opus').argv;
      expect(args.slice(args.indexOf('--advisor'), args.indexOf('--advisor') + 2)).toEqual(['--advisor', 'fable']);
      mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
      for (const used of [80, 81]) {
        writeFileSync(join(home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({ observed_at: new Date().toISOString(), rate_limits: {
          seven_day: { used_percentage: used, resets_at: Math.floor(Date.now() / 1000) + 3600 },
        } }));
        const orchestrator = launch(home, 'orchestrator').argv;
        expect(orchestrator.includes('--advisor')).toBe(used === 80);
        // #3091: saving mode also disables the advisor tool of a persistent Claude Code advisorModel setting.
        expect(orchestrator.includes('CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1')).toBe(used === 81);
        const quota = seatAccountQuotas([classifyQuotaReading(readClaudeQuota({ HOME: home }), Date.now())], seats.routing);
        expect(effectiveSeatConfig('worker-opus', seats, quota).advisor_model).toBe(used === 80 ? 'fable' : null);
      }
    });
  });

  test("quota preserves Codex models and Pi, changes Claude control-seat effort, and stops exhaustion", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: 'claude' as const, model: 'fable', effort: 'high', tools: ['mcp', 'net', 'read', 'shell'] as const },
      worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: 'codex' as const, model: 'gpt-6.1-terra', effort: 'high' },
      'worker-neon': { ...DEFAULT_SEATS_CONFIG['worker-neon'], runtime: 'claude' as const, model: 'sonnet', effort: 'medium' },
      'worker-light': PI_WORKER_LIGHT,
      gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.1-terra', effort: 'high' },
    };
    withHome(seats, home => {
      writeFileSync(join(home, 'codex-used'), '10');
      clearQuotaCache(home);
      expect(bare(launch(home, "worker").argv).slice(0, 5)).toEqual(["codex", "-m", seats.worker.model, "-c", 'model_reasoning_effort="high"']);
      writeFileSync(join(home, 'codex-used'), '51');
      clearQuotaCache(home);
      expect(bare(launch(home, "worker").argv).slice(0, 5)).toEqual(["codex", "-m", seats.worker.model, "-c", 'model_reasoning_effort="high"']);
      expect(bare(launch(home, "worker-neon").argv).slice(0, 6)).toEqual(["REPO_HARNESS_SEAT=worker-neon", "claude", "--model", "sonnet", "--effort", "medium"]);
      expect(bare(launch(home, "worker-light").argv).slice(0, 6)).toEqual(["REPO_HARNESS_SEAT=worker-light", "pi", "--provider", "zai", "--model", "glm-5.3-flash"]);
      mkdirSync(join(home, ".repo-harness", "quota"), { recursive: true });
      const claudeUsed = (used: number) => writeFileSync(join(home, ".repo-harness", "quota", "claude.json"), JSON.stringify({ observed_at: new Date().toISOString(), rate_limits: {
        seven_day: { used_percentage: used, resets_at: Math.floor(Date.now() / 1000) + 3600 },
      } }));
      // #2633: the advisor takes its config entry only in Claude hyper (50% or more left); normal gives opus high.
      for (const [used, model] of [[50, "fable"], [51, "opus"]] as const) {
        claudeUsed(used);
        const expectedPrefix = [
          "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
          "REPO_HARNESS_SEAT=advisor",
          `REPO_HARNESS_SEAT_TOOLS=${seats.advisor.tools.join(",")}`,
          ...CLAUDE_TMP_ONLY_TEMP_ARGS,
          "claude", "--model", model, "--effort", "high",
        ];
        expect(bare(launch(home, "advisor").argv).slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
      }
      for (const used of [81, 95]) {
        claudeUsed(used);
        for (const id of ['advisor', 'orchestrator', 'worker-neon']) {
          const result = argv(home, id, '--json');
          if (used === 95 || id === 'worker-neon') {
            expect([result.status, result.stdout, JSON.parse(result.stderr).error]).toEqual([1, '', used === 95 ? 'seat_quota_exhausted' : 'seat_quota_reserved']);
          } else {
            const value = JSON.parse(result.stdout);
            const start = value.argv.indexOf('claude');
            expect(value.argv.slice(start, start + 5)).toEqual(['claude', '--model', 'opus', '--effort', 'high']);
          }
        }
      }
      writeFileSync(join(home, 'codex-used'), '95');
      writeFileSync(join(home, 'codex-credits'), 'false');
      clearQuotaCache(home);
      const exhausted = argv(home, 'worker', '--json');
      expect([exhausted.status, JSON.parse(exhausted.stderr).error]).toEqual([1, 'seat_quota_exhausted']);
      expect(childJson(argv(home, 'gatekeeper', '--pr', '2630', '--json'), "stderr").error).toBe('seat_quota_exhausted');
    });
    // #2630: the stored credit mode admits the seats it names while the account is exhausted and has credits.
    for (const mode of ['review', 'all'] as const) {
      withHome({ ...seats, routing: { ...seats.routing, codex_credit_mode: mode, codex_credit_floor: 2000 } }, home => {
        writeFileSync(join(home, 'codex-used'), '95');
        writeFileSync(join(home, 'codex-credits'), 'true');
        const worker = argv(home, 'worker', '--json');
        expect([mode, worker.status, worker.stderr ? JSON.parse(worker.stderr).error : null]).toEqual([mode, mode === 'all' ? 0 : 1, mode === 'all' ? null : 'seat_quota_exhausted']);
        expect(bare(childJson(argv(home, 'gatekeeper', '--pr', '2630', '--json')).argv).slice(0, 4)).toEqual(['REPO_HARNESS_SEAT=gatekeeper', 'codex', '-m', seats.gatekeeper.model]);
        writeFileSync(join(home, 'codex-credits'), 'false');
        clearQuotaCache(home);
        expect(childJson(argv(home, 'gatekeeper', '--pr', '2630', '--json'), "stderr").error).toBe('seat_quota_exhausted');
      });
    }
  });

  test("an owner exception on this repository lifts the Claude reservation for one launch and is recorded (#2769)", () => {
    const pi = { ...PI_WORKER_LIGHT, model: 'magpie/zcode/GLM-5.4', effort: 'high' };
    const seats = { ...DEFAULT_SEATS_CONFIG, 'worker-light': pi, 'worker-deep': { ...pi, model: null },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, unavailable_pi_providers: ['magpie/zcode'] } };
    withHome(seats, home => withRepository(home, "rh", repo => {
      git(repo, "remote", "add", "origin", "https://github.com/aimpact-inc/repo-harness.git");
      mkdirSync(join(home, ".repo-harness", "quota"), { recursive: true });
      const claudeUsed = (used: number) => writeFileSync(join(home, ".repo-harness", "quota", "claude.json"), JSON.stringify({ observed_at: new Date().toISOString(), rate_limits: {
        seven_day: { used_percentage: used, resets_at: Math.floor(Date.now() / 1000) + 3600 },
      } }));
      claudeUsed(81);
      const url = "https://github.com/aimpact-inc/repo-harness/issues/2769#issuecomment-6885575441";
      const reviewer = (...args: string[]) => run(registryEnv(home), ["reviewer", "--repository-id", "1", "--pr", "2769", ...args, "--json"], repo);
      const error = (result: ReturnType<typeof run>) => [result.status, result.stdout, JSON.parse(result.stderr).error];
      const accepted = JSON.parse(reviewer("--owner-exception", url).stdout);
      expect([accepted.ownerException, accepted.labels.at(-1), accepted.argv.slice(7, 11)]).toEqual([url, `repo-harness.owner-exception=${url}`,
        [process.execPath, CLI, expect.any(String), url]]);
      // The label child holds the Supervisor key, so it starts without inherited loader variables, .env files or a bunfig.
      expect(accepted.argv[6]).toMatch(/_RH_KEY=\$\(\/usr\/bin\/env(?: -u '?[A-Za-z_][A-Za-z0-9_]*'?)+ "\$0" '--no-env-file' '--config=\/dev\/null' "\$1" seats label reviewer --repository-id 1 --pr 2769 --owner-exception "\$3" --mailbox-binding\)/u);
      expect(accepted.argv[6]).toContain('shift 3 && exec "$@"');
      expect(accepted.argv[6]).not.toContain(url);
      for (const bad of ["https://github.com/other/repo/issues/1", "https://github.com/aimpact-inc/repo-harness/issues/1 ; true", "http://github.com/aimpact-inc/repo-harness/pull/1"]) {
        expect(error(reviewer("--owner-exception", bad))).toEqual([1, "", "owner_exception_invalid"]);
      }
      expect(error(reviewer())).toEqual([1, "", "seat_quota_reserved"]);
      // The exception lifts only the reservation refusal: a Codex seat has none, and a listed Pi provider stays refused.
      expect(error(run(registryEnv(home), ["worker", "--repository-id", "1", "--issue", "2769", "--owner-exception", url, "--json"], repo))).toEqual([1, "", "owner_exception_invalid"]);
      expect(error(run(registryEnv(home), ["worker-light", "--json"], repo))).toEqual([1, "", "seat_provider_unavailable"]);
      const unknown = childJson(run(registryEnv(home), ["worker-deep", "--json"], repo), "stderr");
      expect([unknown.error, unknown.message]).toEqual(["seat_provider_unavailable", expect.stringContaining("give the seat an explicit model or empty seats.routing.unavailable_pi_providers")]);
      expect(error(run(registryEnv(home), ["reviewer", "--pr", "2769", "--owner-exception", url, "--json"], repo))).toEqual([1, "", "repository_id_required"]);
      expect(error(run(registryEnv(home), ["reviewer", "--repository-id", "1", "--owner-exception", url, "--json"], home))).toEqual([1, "", "owner_exception_invalid"]);
      git(repo, "remote", "set-url", "origin", "https://gitlab.com/aimpact-inc/repo-harness.git");
      expect(error(reviewer("--owner-exception", url))).toEqual([1, "", "owner_exception_invalid"]);
      git(repo, "remote", "set-url", "origin", "https://github.com/aimpact-inc/repo-harness.git");
      claudeUsed(97);
      expect(error(reviewer("--owner-exception", url))).toEqual([1, "", "seat_quota_exhausted"]);
    }));
  });

  test("without a seats section default advisor fails closed when no host is available; explicit Pi advisors keep limits and Claude keeps its fleet", () => {
    withHome(undefined, (home) => {
      const refused = argv(home, "advisor", "--json");
      expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "seat_provider_unavailable"]);
      expect(JSON.parse(refused.stderr).message).toContain("Antigravity is disabled in Hosts");
      withHome(PI_ULTRA_SEATS, piHome => {
        const advisor = launch(piHome, "advisor");
        expect(advisor.source).toBe("seats");
        expect(advisor.brief).toContain("You have no sub-agents.");
        expect(bare(advisor.argv).slice(0, 8)).toEqual([
          "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
          "REPO_HARNESS_SEAT=advisor",
          `REPO_HARNESS_SEAT_TOOLS=${PI_ULTRA_ADVISOR.tools.join(",")}`,
          "pi", "--provider", "google-ai-ultra", "--model", "gemini-4-neon",
        ]);
        expect(advisor.argv.at(-1)).toBe(advisor.brief);
      });
      withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, claudeHome => {
        const ca = launch(claudeHome, "advisor");
        expect(tools(ca.argv)).toEqual(["ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool", "WebFetch", "WebSearch", "Read", "Glob", "Grep",
          "Bash", "Monitor", "TaskStop", "Agent", "Skill"]);
        expect(ca.argv).not.toContain("--strict-mcp-config");
        const caMcp = JSON.parse(ca.argv[ca.argv.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
        expect(Object.keys(caMcp.mcpServers)).toEqual(["repo-harness-mailbox"]);
        expect(caMcp.mcpServers["repo-harness-mailbox"]!.command).toBe(process.execPath);
        expect(caMcp.mcpServers["repo-harness-mailbox"]!.args.slice(1)).toEqual(["mail", "mcp"]);
        expect(caMcp.mcpServers["repo-harness-mailbox"]!.args[0]).toEndWith("/src/cli/index.ts");
        expect(denied(ca.argv)).toEqual(expect.arrayContaining(["Agent(fast-worker)", "Agent(general-purpose)", "Agent(fork)",
          "Agent(nested-auditor)", "Agent(demo:helper)", "Agent(demo:review:security)", "Bash(gh pr create *)"]));
        expect(denied(ca.argv)).not.toContain("Agent(explorer)");
        expect(ca.limits).toContainEqual({ subject: "fleet", level: "named_types_only" });
        expect(ca.limits).toContainEqual({ subject: "edit", level: "common_commands" });
        expect(ca.brief).toContain("The host refuses only common commands for these limits. Keep them yourself. Do not edit files. Do not write to GitHub.");
      });
    });
  });

  test("the default Claude Opus worker excludes task and MCP tools and blocks other agent roles by name", () => {
    withHome(DEFAULT_SEATS_CONFIG, home => {
      const worker = launch(home, "worker-opus");
      expect(worker.argv).toContain("--strict-mcp-config");
      const workerMcp = JSON.parse(worker.argv[worker.argv.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
      expect(Object.keys(workerMcp.mcpServers)).toEqual(["repo-harness-mailbox"]);
      expect(workerMcp.mcpServers["repo-harness-mailbox"]!.command).toBe(process.execPath);
      expect(workerMcp.mcpServers["repo-harness-mailbox"]!.args.slice(1)).toEqual(["mail", "mcp"]);
      expect(workerMcp.mcpServers["repo-harness-mailbox"]!.args[0]).toEndWith("/src/cli/index.ts");
      expect(tools(worker.argv)).toEqual(["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Read", "Glob", "Grep", "Bash", "Monitor", "TaskStop", "Agent"]);
      expect(denied(worker.argv)).toEqual(expect.arrayContaining([
        "Agent(deep-reasoner)", "Agent(deep-worker)", "Agent(fast-worker)", "Agent(gatekeeper)", "Agent(harness-evaluator)", "Agent(root-cause-prover)",
      ]));
      expect(denied(worker.argv)).not.toContain("Agent(explorer)");
      expect(worker.brief).toContain("You may call these sub-agents: `explorer`.");
    });
  });

  test("an empty advisor fleet refuses every agent type, and a Pi seat says it has no sub-agents", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "claude" as const, model: "opus", effort: "high", tools: ["mcp", "net", "read", "shell"] as const, fleet: [] }, worker: { runtime: "pi", model: null, effort: null, tools: ["edit", "read", "shell"], fleet: [] } };
    withHome(seats, (home) => {
      const advisor = launch(home, "advisor");
      expect(advisor.source).toBe("seats");
      expect(advisor.brief).toContain("You have no sub-agents. Collect evidence yourself.");
      expect(tools(advisor.argv)).not.toContain("Agent");
      expect(denied(advisor.argv).some((rule: string) => rule.startsWith("Agent("))).toBe(false);
      const worker = launch(home, "worker");
      expect(bare(worker.argv)).toEqual([
        "REPO_HARNESS_SEAT=worker",
        "pi", "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
        "--no-prompt-templates", "--no-mcp", "--append-system-prompt", worker.brief,
      ]);
      expect(worker.brief).toContain("You have no sub-agents.");
      expect(worker.limits).toContainEqual({ subject: "gh", level: "instructions_only" });
      expect(worker.limits).toContainEqual({ subject: "mcp", level: "enforced" });
      expect(worker.brief).toContain("These limits are instructions only; the host does not enforce them. Keep them yourself. Do not use the network. Do not use the task list tools. Do not write to GitHub.");
    });
  });

  test("the orchestrator seat names its triage queue and allows exactly its groups' tools, with explorer Agent", () => {
    withHome(DEFAULT_SEATS_CONFIG, (home) => {
      const orchestrator = launch(home, "orchestrator").argv;
      expect(bare(orchestrator).slice(0, 3)).toEqual([
        "CLAUDE_CODE_TASK_LIST_ID=repo-harness-orchestrator",
        "REPO_HARNESS_SEAT_EDIT_SCOPE=none",
        "claude",
      ]);
      expect(tools(orchestrator)).toEqual(["ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool", "WebFetch", "WebSearch", "Read", "Glob", "Grep",
        "Bash", "Monitor", "TaskStop", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "Agent", "Skill"]);
      expect(denied(orchestrator)).not.toContain("Agent(explorer)");
      expect(denied(orchestrator)).toContain("Agent(deep-reasoner)");
      expect(orchestrator).not.toContain("--strict-mcp-config");
      const orchestratorMcp = JSON.parse(orchestrator[orchestrator.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
      expect(Object.keys(orchestratorMcp.mcpServers)).toEqual(["repo-harness-mailbox"]);
      expect(orchestratorMcp.mcpServers["repo-harness-mailbox"]!.command).toBe(process.execPath);
      expect(orchestratorMcp.mcpServers["repo-harness-mailbox"]!.args.slice(1)).toEqual(["mail", "mcp"]);
      expect(orchestratorMcp.mcpServers["repo-harness-mailbox"]!.args[0]).toEndWith("/src/cli/index.ts");
    });
  });

  test("the schedule group adds the Cron tools on Claude workers while orchestrator keeps schedule off and advisor excludes schedule/tasks", () => {
    const worker = { ...DEFAULT_SEATS_CONFIG.worker, runtime: "claude" as const, model: "opus", effort: "high", tools: ["edit", "mcp", "net", "read", "schedule", "shell"] };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker }, home => {
      expect(tools(launch(home, "worker").argv)).toEqual(expect.arrayContaining(["CronCreate", "CronList", "CronDelete"]));
      const off = tools(launch(home, "orchestrator").argv);
      for (const tool of ["CronCreate", "CronList", "CronDelete"]) expect(off).not.toContain(tool);
      expect(launch(home, "orchestrator").limits).toContainEqual({ subject: "schedule", level: "instructions_only" });
      expect(launch(home, "orchestrator").brief).toContain("Do not schedule recurring jobs.");
      // Shell off, MCP on: the MCP path alone keeps the limit instructions_only.
      const mcpOnly = { ...worker, tools: ["mcp", "read"] };
      withHome({ ...DEFAULT_SEATS_CONFIG, worker: mcpOnly }, home2 => expect(launch(home2, "worker").limits).toContainEqual({ subject: "schedule", level: "instructions_only" }));
    });
    expect(SEAT_RANGES.advisor.tools).not.toContain("schedule");
    expect(SEAT_RANGES.advisor.tools).not.toContain("tasks");
    for (const retiredTool of ["schedule", "tasks"] as const) {
      const legacyAdvisor = { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "claude" as const, model: "opus", effort: "high", tools: ["mcp", "net", "read", retiredTool, "shell"].sort() };
      withHome({ ...DEFAULT_SEATS_CONFIG, advisor: legacyAdvisor }, home => {
        const refused = argv(home, "advisor", "--json");
        expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "seats_config_migration_required"]);
      });
    }
  });

  test("the schedule group changes no Codex or Pi worker argv, and a stored advisor config without schedule/tasks decodes unchanged", () => {
    for (const runtime of ["codex", "pi"] as const) {
      const base = { ...DEFAULT_SEATS_CONFIG.worker, runtime, model: runtime === "pi" ? "magpie/codex/gpt-6-astra" : "gpt-6.1-terra", effort: null, fleet: [] };
      withHome({ ...DEFAULT_SEATS_CONFIG, worker: { ...base, tools: ["edit", "mcp", "net", "read", "shell"] } }, home => {
        const withoutSchedule = launch(home, "worker").argv;
        writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
          seats: { ...DEFAULT_SEATS_CONFIG, worker: { ...base, tools: ["edit", "mcp", "net", "read", "schedule", "shell"] } },
        }));
        const withSchedule = launch(home, "worker").argv;
        expect(withSchedule).toEqual(withoutSchedule);
      });
    }
    const stored = { ...PI_ULTRA_SEATS, advisor: { ...PI_ULTRA_SEATS.advisor, tools: ["mcp", "net", "read", "shell"] } };
    withHome(stored, home => expect(launch(home, "advisor").source).toBe("seats"));
  });

  test("the orchestrator brief names its fleet and its review path; a fleet keeps the Agent tool and refuses every other agent type", () => {
    const seatReview = "You do not review a PR that you dispatched; route that review to another seat.";
    const gatekeeperReview = "You do not review a PR yourself. An independent `gatekeeper` sub-agent may review a PR that you dispatched; route every other review of that PR to another seat.";
    const seatsOnly = (roles: string) => `You may call these read-only sub-agents: ${roles}. Call no other agent type. Writers and the Codex review run only in Herdr seats: dispatch them to seats through Herdr.`;
    for (const [fleet, dispatch] of [
      [[], "You do not dispatch sub-agents (the Agent tool) for execution. Dispatch work only to seats through Herdr."],
      [["explorer"], seatsOnly("`explorer`")],
    ] as const) {
      withHome({ ...DEFAULT_SEATS_CONFIG, orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, fleet } }, (home) => {
        const orchestrator = launch(home, "orchestrator");
        expect(orchestrator.brief).toContain("You push only the branch of a Codex worker seat handoff: commit its worktree diff with its message and explicit paths only, push the branch, open the PR, and push each fix round. On the owner's explicit word for one release you run the command list of `bash scripts/release-owner-steps.sh plan <version>` from the release worktree; the owner confirms the npm login. Without that word you do not tag or publish. You do not delete, or change credentials or permissions yourself.");
        expect(orchestrator.brief).not.toContain("You do not push, tag, release, delete, or change credentials or permissions.");
        expect(orchestrator.brief).toContain(seatReview);
        expect(orchestrator.brief).toContain(dispatch);
        expect(orchestrator.brief).not.toContain(gatekeeperReview);
        if (fleet.length === 0) return;
        expect(orchestrator.brief).not.toContain("Dispatch work only to seats through Herdr.");
        expect(tools(orchestrator.argv)).toContain("Agent");
        expect(denied(orchestrator.argv)).toEqual(expect.arrayContaining(["Agent(fast-worker)", "Agent(deep-worker)", "Agent(general-purpose)", "Agent(fork)"]));
        expect(denied(orchestrator.argv).filter((rule: string) => fleet.some(role => rule === `Agent(${role})`))).toEqual([]);
        expect(orchestrator.limits).toContainEqual({ subject: "fleet", level: "named_types_only" });
      });
    }
    const legacy = buildSeatLaunch("orchestrator", { ...DEFAULT_SEATS_CONFIG.orchestrator, fleet: ["gatekeeper"] }, "seats", []);
    expect(legacy.brief).toContain(seatReview);
    expect(legacy.brief).not.toContain(gatekeeperReview);
  });

  test("the Codex argv holds only flags that Codex applies; the fleet goes into the launch instructions only", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: "codex" as const, model: "gpt-6.1-terra", tools: ["edit", "read", "shell"] } };
    const handoff = "As a native Codex worker seat in a linked contract worktree, edit files and run checks only. Do not run `git fetch`, `git commit` or `git push`, and do not open a PR. Write the result under `.repo-harness/` in this worktree as one local file, bound to this assignment and a file digest. The file holds the commit subject and body draft, the PR title and body draft, the explicit file list, and the check evidence. Report only the relative path and SHA-256 digest through the authenticated assignment-bound report `rh mail send --repository-id \"$REPO_HARNESS_SEAT_REPOSITORY\" --role orchestrator --purpose report --body '<message>'`. The orchestrator verifies the digest and assignment before using the explicit paths, commits the worktree diff with that message and explicit paths only, pushes the branch and opens the PR. It is the head owner of record and pushes each fix round; no other agent pushes to that PR. You remain the content author and answer review threads through the orchestrator. Retain the local result until the orchestrator confirms receipt. Keep this no-git and no-PR boundary with no extra tool or authority.";
    withHome(seats, home => withRepository(home, "rh", (repo, worktree) => {
      recordWorktree(repo, worktree, { creator: "contract", purpose: "worker task", task_id: "1925" });
      const result = run(registryEnv(home), ["worker"], worktree);
      expect(result.status).toBe(0);
      const args: string[] = JSON.parse(result.stdout);
      const instructions = args.at(-1)!;
      expect(bare(args).slice(0, -1)).toEqual([
        "codex", "-m", "gpt-6.1-terra", "-c", 'model_reasoning_effort="medium"', "-s", EXPECTED_CODEX_EDIT_SANDBOX,
        ...(IS_DARWIN ? [] : ["-c", "sandbox_workspace_write.network_access=false"]),
        "-c", 'web_search="disabled"',
        "-c",
      ]);
      expect(instructions).toStartWith('developer_instructions="You are a worker seat.');
      expect(JSON.parse(instructions.slice("developer_instructions=".length))).toContain(handoff);
      expect(instructions).toContain("project typecheck, build, and affected tests");
      expect(JSON.parse(instructions.slice("developer_instructions=".length))).toContain(
        IS_DARWIN
          ? "These limits are instructions only; the host does not enforce them. Keep them yourself. Do not use the network. Do not use the task list tools. Do not use MCP tools. Do not write to GitHub."
          : "These limits are instructions only; the host does not enforce them. Keep them yourself. Do not use the task list tools. Do not use MCP tools. Do not write to GitHub.",
      );
      expect(result.stderr).toContain("limit fleet: instructions_only (written into the launch instructions only)");
      expect(result.stderr).toContain("limit mcp: instructions_only (written into the launch instructions only)");
      const outsideTask = run(registryEnv(home), ["worker"], repo);
      expect(outsideTask.status, outsideTask.stderr).toBe(0);
      expect((JSON.parse(outsideTask.stdout) as string[]).some(arg => arg.startsWith("projects="))).toBe(false);
    }));
    withHome({ ...seats, worker: { ...seats.worker, runtime: "claude" } }, (home) => {
      expect(launch(home, "worker").brief).not.toContain(handoff);
    });
  });

  test("without net, Codex disables web search; an MCP path keeps edit and net partial, and the fleet is always instructions only", () => {
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      advisor: { runtime: "codex", model: null, effort: null, tools: ["mcp", "read", "shell"], fleet: [] },
      worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: "codex" as const, model: "gpt-6.1-terra", tools: ["edit", "read", "shell"] },
    };
    withHome(seats, (home) => {
      const worker = launch(home, "worker");
      expect(worker.argv).toEqual(expect.arrayContaining(
        IS_DARWIN ? ["danger-full-access", 'web_search="disabled"'] : ["sandbox_workspace_write.network_access=false", 'web_search="disabled"'],
      ));
      // Under macOS outer Seatbelt, network stays open for Codex API calls so `!net` is instructions_only;
      // on Linux/Windows Codex's own sandbox applies and MCP keeps net partial (`common_commands`).
      expect(worker.limits).toContainEqual({ subject: "net", level: IS_DARWIN ? "instructions_only" : "common_commands" });
      expect(worker.brief).toContain(IS_DARWIN
        ? "Do not use the network."
        : "The host refuses only common commands for these limits. Keep them yourself. Do not use the network.");
      const advisor = launch(home, "advisor");
      expect(bare(advisor.argv).slice(0, 8)).toEqual([
        "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
        "REPO_HARNESS_SEAT=advisor",
        "REPO_HARNESS_SEAT_TOOLS=mcp,read,shell",
        "codex", "-s", EXPECTED_CODEX_RO_SANDBOX, "-c", 'web_search="disabled"',
      ]);
      expect(advisor.limits).toContainEqual({ subject: "net", level: IS_DARWIN ? "instructions_only" : "common_commands" });
      expect(advisor.limits).toContainEqual({ subject: "edit", level: "common_commands" });
      expect(advisor.limits).toContainEqual({ subject: "fleet", level: "instructions_only" });
    });
  });

  test("a writable Codex seat enables sandbox network with net, and other seats keep net", () => {
    const codexWorker = { ...DEFAULT_SEATS_CONFIG.worker, runtime: "codex" as const, model: "gpt-6.1-terra" };
    withHome({ ...DEFAULT_SEATS_CONFIG, worker: codexWorker }, (home) => {
      const worker = launch(home, "worker");
      expect(worker.argv).toEqual(expect.arrayContaining(
        IS_DARWIN ? ["danger-full-access"] : ["workspace-write", "sandbox_workspace_write.network_access=true"],
      ));
      expect(worker.argv).not.toContain('web_search="disabled"');
      expect(worker.brief).not.toContain("Do not use the network.");
    });
    const editNet = ["edit", "net", "read", "shell"];
    withHome({ ...DEFAULT_SEATS_CONFIG, worker: { ...codexWorker, tools: editNet } }, (home) => {
      expect(launch(home, "worker").argv).toEqual(expect.arrayContaining(
        IS_DARWIN ? ["danger-full-access"] : ["workspace-write", "sandbox_workspace_write.network_access=true"],
      ));
    });
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      advisor: { runtime: "codex", model: null, effort: null, tools: ["net", "read"], fleet: [] },
      worker: { runtime: "claude", model: null, effort: null, tools: editNet, fleet: [] },
    };
    withHome(seats, (home) => {
      const advisor = launch(home, "advisor").argv;
      expect(bare(advisor).slice(0, 6)).toEqual([
        "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
        "REPO_HARNESS_SEAT=advisor",
        "REPO_HARNESS_SEAT_TOOLS=net,read",
        "codex", "-s", EXPECTED_CODEX_RO_SANDBOX,
      ]);
      expect(advisor.join(" ")).not.toContain("network_access");
      expect(advisor).not.toContain('web_search="disabled"');
      expect(tools(launch(home, "worker").argv)).toEqual(expect.arrayContaining(["Edit", "WebFetch"]));
    });
    withHome({ ...seats, worker: { ...seats.worker, runtime: "pi" } }, (home) => {
      expect(bare(launch(home, "worker").argv).slice(0, 2)).toEqual(["REPO_HARNESS_SEAT=worker", "pi"]);
    });
  });

  test("on Claude, an mcp seat keeps its servers and adds the mailbox server; a seat without mcp gets only the mailbox server behind strict config", () => {
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      advisor: { runtime: "claude", model: null, effort: null, tools: ["read"], fleet: [] },
      worker: { runtime: "claude", model: null, effort: null, tools: ["mcp", "read"], fleet: [] },
    };
    withHome(seats, (home) => {
      const worker = launch(home, "worker");
      expect(tools(worker.argv)).toEqual(["ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool", "Read", "Glob", "Grep"]);
      expect(worker.argv).not.toContain("--strict-mcp-config");
      const workerMcp = JSON.parse(worker.argv[worker.argv.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
      expect(Object.keys(workerMcp.mcpServers)).toEqual(["repo-harness-mailbox"]);
      expect(workerMcp.mcpServers["repo-harness-mailbox"]!.command).toBe(process.execPath);
      expect(workerMcp.mcpServers["repo-harness-mailbox"]!.args.slice(1)).toEqual(["mail", "mcp"]);
      expect(worker.limits).toContainEqual({ subject: "edit", level: "common_commands" });
      expect(worker.brief).toContain("Keep them yourself. Do not edit files.");
      const advisor = launch(home, "advisor");
      expect(tools(advisor.argv)).toEqual(["Read", "Glob", "Grep"]);
      expect(advisor.argv).toContain("--strict-mcp-config");
      const advisorMcp = JSON.parse(advisor.argv[advisor.argv.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
      expect(Object.keys(advisorMcp.mcpServers)).toEqual(["repo-harness-mailbox"]);
      expect(advisorMcp.mcpServers["repo-harness-mailbox"]!.command).toBe(process.execPath);
      expect(advisorMcp.mcpServers["repo-harness-mailbox"]!.args.slice(1)).toEqual(["mail", "mcp"]);
      expect(advisor.argv).not.toContain("--disallowedTools");
      expect(advisor.limits).toContainEqual({ subject: "edit", level: "enforced" });
      expect(advisor.limits).toContainEqual({ subject: "net", level: "enforced" });
    });
  });

  test("the agent types come from CLAUDE_CONFIG_DIR when it is set", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      const root = join(home, "alternate");
      mkdirSync(join(root, "agents"), { recursive: true });
      writeFileSync(join(root, "agents", "other.md"), "---\nname: alternate-auditor\ndescription: Demo\n---\nBody\n");
      const advisor = childJson(run({ HOME: home, CLAUDE_CONFIG_DIR: root }, ["advisor", "--json"]));
      expect(denied(advisor.argv)).toContain("Agent(alternate-auditor)");
      expect(denied(advisor.argv)).not.toContain("Agent(nested-auditor)");
    });
  });

  test("an agent file with list and nested frontmatter fields is read by its name", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      writeFileSync(join(home, ".claude", "agents", "api.md"),
        "---\nname: api-developer\ndescription: Builds APIs: REST and RPC\nskills:\n  - api-design\n  - testing\nhooks:\n  PreToolUse:\n    - matcher: Bash\n---\nBody\n");
      expect(denied(launch(home, "advisor").argv)).toContain("Agent(api-developer)");
    });
  });

  test("an empty CLAUDE_CONFIG_DIR fails closed", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      const result = run({ HOME: home, CLAUDE_CONFIG_DIR: "" }, ["advisor", "--json"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr).error).toBe("claude_agent_types_unreadable");
    });
  });

  test("an agent name that does not parse fails closed", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      writeFileSync(join(home, "plugin", "agents", "bad.md"), "---\nname: [oops\ndescription: Demo\n---\nBody\n");
      const result = argv(home, "advisor", "--json");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr).error).toBe("claude_agent_types_unreadable");
    });
  });

  test("an enabled plugin without a manifest uses its entry name even when marked orphaned", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      rmSync(join(home, "plugin", ".claude-plugin"), { recursive: true });
      writeFileSync(join(home, "plugin", ".orphaned_at"), "1793467681012");
      const result = argv(home, "advisor", "--json");
      expect(result.status).toBe(0);
      expect(denied(JSON.parse(result.stdout).argv)).toEqual(expect.arrayContaining(["Agent(demo:helper)", "Agent(demo:review:security)"]));
    });
  });

  test("a scoped npm plugin without a manifest fails closed with the missing name cause and repair", () => {
    const key = "@scope/pkg@npm";
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      rmSync(join(home, "plugin", ".claude-plugin"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [key]: true } }));
      writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { [key]: [{ installPath: join(home, "plugin") }] } }));
      const result = argv(home, "advisor", "--json");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      const error = JSON.parse(result.stderr);
      expect(error.error).toBe("claude_agent_types_unreadable");
      expect(error.message).toContain(`entry ${key} has no manifest and its key gives no plugin name. Add a .claude-plugin/plugin.json with a name, or reinstall the plugin from a marketplace.`);
    });
  });

  test("a present plugin manifest without a name fails closed with a repair", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      const manifestPath = join(home, "plugin", ".claude-plugin", "plugin.json");
      writeFileSync(manifestPath, "{}");
      const result = argv(home, "advisor", "--json");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toEqual({ ok: false, error: "claude_agent_types_unreadable", message: `${manifestPath} has no plugin name. Reinstall or disable demo@market.` });
    });
  });

  test("a present plugin manifest name takes precedence over its entry name", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: CLAUDE_ADVISOR }, (home) => {
      writeFileSync(join(home, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "manifest-name" }));
      const rules = denied(launch(home, "advisor").argv);
      expect(rules).toContain("Agent(manifest-name:helper)");
      expect(rules).not.toContain("Agent(demo:helper)");
    });
  });

  test("the seat labels hold the GitHub repository id and the dispatch numbers, and need --repository-id", () => {
    withHome(DEFAULT_SEATS_CONFIG, (home) => {
      // With --repository-id the command also names the pane, so it runs in a registered checkout with a prefix.
      withRepository(home, "rh", (repo) => {
        const worker = childJson(run(registryEnv(home), ["worker", "--repository-id", "1186405141", "--issue", "1473", "--pr", "1521", "--parent", "1000", "--json"], repo));
        expect(worker.labels).toEqual(["repo-harness.seat=worker", "repo-harness.repository=1186405141", "repo-harness.issue=1473", "repo-harness.pr=1521", "repo-harness.parent=1000", "repo-harness.notify=on"]);
        const unbound = childJson(run(registryEnv(home), ["orchestrator", "--repository-id", "1186405141", "--json"], repo));
        expect(unbound.labels).toEqual(["repo-harness.seat=orchestrator", "repo-harness.repository=1186405141"]);
      });
      const missing = argv(home, "worker", "--issue", "1473");
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe("");
      expect(JSON.parse(missing.stderr).error).toBe("repository_id_required");
    });
  });

  test("with --repository-id the argv labels its own terminal before the agent starts; a label failure starts no agent", () => {
    withHome(defaultSeatsConfig("magpie"), (home) => {
      withRepository(home, "rh", (repo) => {
        startLaunchedMailboxService(home);
        const worker = childJson(run(registryEnv(home), ["worker", "--repository-id", "1186405141", "--parent", "1000", "--issue", "1473", "--json"], repo));
        // A fake hc and a fake agent on an explicit PATH: no real terminal is labelled or started.
        const bin = join(home, "bin"), log = join(home, "calls.log");
        mkdirSync(bin);
        for (const profile of [".profile", ".zshrc"]) writeFileSync(join(home, profile), 'export PATH="$HOME/bin:/bin:/usr/bin"\n');
        writeFileSync(join(bin, "hc"), `#!/bin/sh\nprintf 'hc %s\\n' "$*" >> "${log}"\nif [ -n "$FAKE_HC_FAIL" ]; then printf '%s' '{"error":{"kind":"not_found","message":"no terminal"}}' >&2; exit 3; fi\n`
          + `printf '%s' '{"address":"t5","state":"live","labels":{"repo-harness.seat":"worker"},"turn":0}'\n`);
        writeFileSync(join(bin, "pi"), `#!/bin/sh\nprintf 'pi %s %s %s %s %s %s\\n' "$1" "$2" "$3" "\${REPO_HARNESS_SEAT-unset}" "\${REPO_HARNESS_SEAT_STARTED_AT-unset}" "\${PI_SUBAGENT_EXTRA_AGENT_DIRS-unset}" >> "${log}"\n`);
        for (const name of ["hc", "pi"]) chmodSync(join(bin, name), 0o755);
        const label = "hc label --json -- t5 repo-harness.seat=worker repo-harness.repository=1186405141 repo-harness.issue=1473 repo-harness.parent=1000 repo-harness.notify=on";
        for (const [env, error, calls] of [
          // A worker started from a reset seat's env does not inherit the parent's seat identity, started_at, or Pi role directory (#1975, #1977).
          [{ HC_TERMINAL_ID: "t5", REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: "1186405141", REPO_HARNESS_SEAT_STARTED_AT: "123456789", PI_SUBAGENT_EXTRA_AGENT_DIRS: "/parent/pi-fleet" }, null,
            [label, `pi --provider magpie --model worker unset ${join(realpathSync(home), ".repo-harness", "seats", "pi-fleet")}`]],
          [{ HC_TERMINAL_ID: "t5", FAKE_HC_FAIL: "1" }, "label_failed", [label]],
          [{}, "terminal_unknown", []],
        ] as const) {
          writeFileSync(log, "");
          const execWorkerArgv = IS_LINUX && !LINUX_BWRAP_USABLE
            ? [...worker.argv.slice(0, worker.argv.indexOf("bwrap")), ...agent(worker)]
            : worker.argv;
          const result = spawnSync(execWorkerArgv[0], execWorkerArgv.slice(1), { env: { ...registryEnv(home), PATH: `${bin}:/bin:/usr/bin`, ...env }, encoding: "utf8", cwd: repo });
          const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
          const failure = error === null ? null : JSON.parse(result.stderr.trim().split("\n").at(-1)!);
          if (error === null) {
            expect(result.status).toBe(0);
            expect(lines[0]).toBe(label);
            expect(lines[1]).toStartWith("pi --provider magpie --model worker unset ");
          } else {
            expect([result.status === 0, failure?.error ?? null, failure?.message.startsWith("The seat did not start: ") ?? null, lines])
              .toEqual([false, error, true, [...calls]]);
          }
        }
      });
    });
  });

  test("registered Pi argv gives a direct pane launch bun, rh and hc on PATH", () => {
    withHome(defaultSeatsConfig("magpie"), home => withRepository(home, "rh", repo => {
      startLaunchedMailboxService(home);
      const launchBin = join(home, "launch-bin"), bunBin = join(home, "bun-bin"), paneBin = join(home, "pane-bin");
      mkdirSync(launchBin);
      mkdirSync(bunBin);
      mkdirSync(paneBin);
      for (const profile of [".profile", ".zshrc"]) writeFileSync(join(home, profile), 'export PATH="$HOME/pane-bin:/bin:/usr/bin"\n');
      writeFileSync(join(launchBin, "hc"), `#!/bin/sh\ncase "$1" in\n  --version) echo hc-probe;;\n  label) echo '{"address":"t5","state":"live","labels":{"repo-harness.seat":"worker-light"},"turn":0}';;\nesac\n`, { mode: 0o755 });
      writeFileSync(join(launchBin, "rh"), "#!/bin/sh\necho rh-probe\n", { mode: 0o755 });
      writeFileSync(join(bunBin, "bun"), `#!/bin/sh\nexec ${JSON.stringify(Bun.which("bun") ?? process.execPath)} "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bunBin, "rh"), "#!/bin/sh\necho shadowed-rh\n", { mode: 0o755 });
      writeFileSync(join(paneBin, "pi"), '#!/bin/sh\nset -e\ntest -z "${REPO_HARNESS_SEAT_TOOLS+x}${REPO_HARNESS_SEAT_EDIT_SCOPE+x}"\nbun --version\nrh --version\nhc --version\n', { mode: 0o755 });
      const env = registryEnv(home);
      const launch = run({ ...env, PATH: `${launchBin}:${bunBin}:/bin:/usr/bin` }, ["worker-light", "--repository-id", "1186405141", "--issue", "3300"], repo);
      expect(launch.status, launch.stderr).toBe(0);
      const parsedLaunch = JSON.parse(launch.stdout) as string[];
      const execLaunch = IS_LINUX && !LINUX_BWRAP_USABLE
        ? [...parsedLaunch.slice(0, parsedLaunch.indexOf("bwrap")), ...parsedLaunch.slice(parsedLaunch.indexOf("env"))]
        : parsedLaunch;
      const [command, ...args] = execLaunch;
      const result = spawnSync(command, args, { cwd: repo, encoding: "utf8",
        env: { ...env, ZDOTDIR: home, BUN_INSTALL: join(home, ".bun"), HC_TERMINAL_ID: "t5", PATH: `${paneBin}:/bin:/usr/bin`,
          REPO_HARNESS_SEAT_TOOLS: "read,schedule", REPO_HARNESS_SEAT_EDIT_SCOPE: "tmp_only" } });
      expect([result.status, result.stdout.trim().split("\n")]).toEqual([0, [Bun.version, "rh-probe", "hc-probe"]]);
    }));
  });

  test("the pane name and the tab name come from the registry prefix of the primary checkout, one per role", () => {
    const seats = { ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "claude" as const, model: "opus", effort: "high", tools: ["mcp", "net", "read", "shell"] as const },
      worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: "codex" as const, model: "gpt-6.1-terra" } };
    withHome(seats, (home) => {
      withRepository(home, "rh", (repo, worktree) => {
        const named = (cwd: string, ...args: string[]) => childJson(run(registryEnv(home), [...args, "--repository-id", "1186405141", "--json"], cwd));
        const orchestrator = named(repo, "orchestrator");
        expect([orchestrator.name, orchestrator.tab]).toEqual(["rh-orch", "orch"]);
        expect(stripSandboxEnv(agent(orchestrator)).slice(0, UNSET_SEAT_WRAPPED.length + 9)).toEqual([...UNSET_SEAT_WRAPPED, "CLAUDE_CODE_TASK_LIST_ID=repo-harness-orchestrator",
          "REPO_HARNESS_SEAT_EDIT_SCOPE=none", "REPO_HARNESS_SEAT=orchestrator", "REPO_HARNESS_SEAT_REPOSITORY=1186405141", "REPO_HARNESS_SEAT_MODEL=opus", "REPO_HARNESS_SEAT_EFFORT=high", "claude", "-n", "rh-orch"]);
        const advisor = named(repo, "advisor", "--parent", "1000");
        expect([advisor.name, advisor.tab]).toEqual(["rh-adv", "orch"]);
        const advisorPrefix = [...UNSET_SEAT_WRAPPED, "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only", "REPO_HARNESS_SEAT=advisor", "REPO_HARNESS_SEAT_TOOLS=mcp,net,read,shell", "REPO_HARNESS_SEAT_REPOSITORY=1186405141",
          "REPO_HARNESS_SEAT_MODEL=opus", "REPO_HARNESS_SEAT_EFFORT=high", ...CLAUDE_TMP_ONLY_TEMP_ARGS, "claude", "-n", "rh-adv"];
        expect(stripSandboxEnv(agent(advisor)).slice(0, advisorPrefix.length)).toEqual(advisorPrefix);
        // A linked worktree resolves to its primary checkout; the Codex worker has no session name flag.
        const worker = named(worktree, "worker", "--parent", "1000", "--issue", "1508", "--pr", "1521", "--qualifier", "device");
        expect([worker.name, worker.tab]).toEqual(["rh-w-1508-device", "#1508"]);
        expect(worker.argv).not.toContain("rh-w-1508-device");
        const release = named(repo, "worker", "--release", "0252");
        expect([release.name, release.tab]).toEqual(["rh-w-rel0252", "other"]);
        expect([
          seatTabName("worker", { issue: "2479" }),
          seatTabName("worker-deep"),
          seatTabName("gatekeeper", { pr: "2478" }),
          seatTabName("reviewer"),
          seatTabName("council", { issue: "42" }),
          seatTabName("orchestrator"),
          seatTabName("advisor"),
        ]).toEqual(["#2479", "other", "PR#2478", "review", "council", "orch", "orch"]);
        expect(() => seatTabName("worker", { issue: "0" })).toThrow(expect.objectContaining({ code: "pane_name_invalid" }));
        expect(() => seatTabName("gatekeeper", { pr: "abc" })).toThrow(expect.objectContaining({ code: "pane_name_invalid" }));
        expect(seatPaneName({ prefix: "rh", seat: "reviewer", pr: "1536", qualifier: "codex" })).toBe("rh-rv-1536-codex");
        expect(() => seatPaneName({ prefix: "a", seat: "reviewer", pr: "1536" })).toThrow(expect.objectContaining({ code: "pane_name_invalid" }));
        // Without --repository-id the argv has no pane name, while the base tab name still resolves (P2-unlabeled-tab-names).
        expect(launch(home, "orchestrator").argv).not.toContain("-n");
        expect([
          childJson(run(registryEnv(home), ["orchestrator", "--json"], repo)),
          childJson(run(registryEnv(home), ["advisor", "--json"], repo)),
          childJson(run(registryEnv(home), ["worker", "--json"], repo)),
          childJson(run(registryEnv(home), ["gatekeeper", "--pr", "2478", "--json"], repo)),
        ].map(entry => [entry.name, entry.tab])).toEqual([
          [null, "orch"],
          [null, "orch"],
          [null, "other"],
          [null, "PR#2478"],
        ]);
      });
    });
  });

  test("a council launch labels its issue and keeps the configured model on all three hosts", () => {
    expect([isWorkerSeat("council"), isReviewSeat("council"), isCouncilSeat("council")]).toEqual([false, false, true]);
    for (const [runtime, model] of [["pi", "magpie/codex/gpt-6.3-astra"], ["codex", "gpt-6.3-astra"], ["claude", "fable"]] as const) {
      const council = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime, model, fleet: ["explorer"] };
      withHome({ ...DEFAULT_SEATS_CONFIG, council }, home => withRepository(home, "rh", (_repo, worktree) => {
        writeFileSync(join(home, ".quota-bin", "agy"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
        const councilPackage = join(worktree, ".pi", "npm", "node_modules", "pi-subagents");
        if (runtime === "pi") {
          mkdirSync(councilPackage, { recursive: true });
          writeFileSync(join(councilPackage, "package.json"), JSON.stringify({ name: "pi-subagents" }));
          const list = `Project packages:\n  npm:pi-subagents\n    ${councilPackage}\n`;
          writeFileSync(join(home, ".quota-bin", "pi"), `#!${process.execPath}
if (process.argv[2] !== 'list' || process.cwd() !== ${JSON.stringify(worktree)}) process.exit(1);
process.stdout.write(${JSON.stringify(list)});
`, { mode: 0o755 });
        }
        const result = run(registryEnv(home), ["council", "--repository-id", "1", "--issue", "42", "--parent", "5", "--qualifier", "fable", "--json"], worktree);
        expect(result.status, result.stderr).toBe(0);
        const value = JSON.parse(result.stdout);
        expect(value).toMatchObject({ seat: "council", runtime, name: "rh-cn-42-fable", tab: "council",
          labels: ["repo-harness.seat=council", "repo-harness.repository=1", "repo-harness.issue=42", "repo-harness.parent=5", "repo-harness.notify=on"] });
        expect(value.argv.some((arg: string) => arg.includes("seats label council --repository-id 1 --issue 42 --parent 5"))).toBe(true);
        expect(value.brief).toContain("RECOMMENDATION: <one sentence> — confidence: HIGH|MEDIUM|LOW");
        expect(value.brief).toContain("caller-provided scratch file outside every Git repository and worktree");
        const args = bare(agent(value)) as string[];
        if (runtime === "pi") {
          expect(args.slice(1, 6)).toEqual(["pi", "--provider", "magpie", "--model", "codex/gpt-6.3-astra"]);
          expect(values(args, "--exclude-tools")).toEqual(["edit,write"]);
          expect(args.slice(args.indexOf("--no-extensions"), args.indexOf("--append-system-prompt"))).toEqual([
            "--no-extensions", "-e", join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"),
            "-e", councilPackage, "--no-prompt-templates", "--no-mcp",
          ]);
          expect(value.brief).toContain("`rh-explorer` in parallel");
          const directory = args[0]!.replace("PI_SUBAGENT_EXTRA_AGENT_DIRS=", "");
          expect(directory).not.toBe(args[0]);
          expect(readdirSync(directory)).toEqual(["rh-explorer.md"]);
        } else if (runtime === "codex") {
          expect(args.slice(0, 3)).toEqual(["codex", "-m", model]);
          expect(args).toContain(EXPECTED_CODEX_RO_SANDBOX);
          expect(args.some(arg => arg.startsWith("projects="))).toBe(false);
        } else {
          const expectedPrefix = [...CLAUDE_TMP_ONLY_TEMP_ARGS, "claude", "-n", "rh-cn-42-fable", "--model", model];
          expect(args.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
          expect(tools(args)).toContain("Agent");
          expect(tools(args)).not.toContain("Write");
        }
      }));
    }
  });

  test("a council seat requires an issue and a configured seat", () => {
    withHome(undefined, home => {
      const result = argv(home, "council", "--repository-id", "1", "--issue", "42", "--json");
      expect([result.status, result.stdout, JSON.parse(result.stderr).error]).toEqual([1, "", "seat_not_configured"]);
    });
    withHome({ ...DEFAULT_SEATS_CONFIG, council: { ...DEFAULT_SEATS_CONFIG.reviewer, model: "fable" } }, home => {
      for (const flags of [[], ["--pr", "99"], ["--issue", "42", "--pr", "99"], ["--issue", "42", "--release", "0050"]]) {
        const result = argv(home, "council", "--repository-id", "1", "--json", ...flags);
        expect([result.status, result.stdout, JSON.parse(result.stderr).error]).toEqual([1, "", "pane_name_invalid"]);
      }
    });
    expect(seatPaneName({ prefix: "rh", seat: "council", issue: "42", qualifier: "fable" })).toBe("rh-cn-42-fable");
    expect(() => seatPaneName({ prefix: "rh", seat: "council", issue: "0" })).toThrow(expect.objectContaining({ code: "pane_name_invalid" }));
  });

  test("seats council previews without writes and launches member panes via Herdr with auto herdr.space resolution", () => {
    withHome({ ...DEFAULT_SEATS_CONFIG, council: PI_COUNCIL }, home => withRepository(home, "rh", (repo, worktree) => {
      const bin = join(home, ".quota-bin");
      const scratch = realpathSync(mkdirSync(join(home, "scratch"), { recursive: true })!);
      const ghLog = join(home, "gh.log"), tabLog = join(home, "tab.log");
      const gh = join(bin, "gh");
      mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "extensions", "magpie.ts"), "");
      writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "agy"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const stateFile = join(home, "herdr-state.json");
      writeFileSync(stateFile, JSON.stringify({ spaces: [{ id: "sp-auto", name: "council-test", folder: worktree, machine: null, active: true, tabs: [] }], seq: 1 }));
      writeFileSync(join(bin, "hc"), `#!${process.execPath}
const fs = require('node:fs');
const sub = process.argv[2];
if (sub === 'connect') {
  const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals: [] } }));
  process.exit(0);
}
if (sub === 'run') {
  const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
  const args = process.argv.slice(3);
  const sep = args.indexOf('--');
  const flags = sep === -1 ? args : args.slice(0, sep);
  const argv = sep === -1 ? [] : args.slice(sep + 1);
  const labels = {};
  let cwd = null;
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === '--cwd') cwd = flags[++i];
    else if (flags[i] === '--label') {
      const pair = flags[++i];
      const eq = pair.indexOf('=');
      labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  const id = state.seq++;
  const pane = 'p' + id;
  const terminal = 't' + (10 + id);
  fs.appendFileSync(${JSON.stringify(tabLog)}, JSON.stringify(['hc.run', { cwd, space: labels['herdr.space'], tab: labels['herdr.tab'], keep: flags.includes('--keep'), noParent: flags.includes('--no-parent'), argv }]) + '\\n');
  const space = state.spaces.find(s => s.id === labels['herdr.space']);
  const tab = space?.tabs.find(t => t.id === labels['herdr.tab']);
  if (tab) tab.terminals.push({ terminal, pane, status: null, app: null, name: null });
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify({ address: terminal, state: 'live', cwd }));
  process.exit(0);
}
console.log(JSON.stringify({ address: 't5', state: 'live', turn: 0, labels: { 'herdr.space': 'sp-auto' } }));
`, { mode: 0o755 });
      writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\n`
        + `test -z "$GH_REPO" || exit 1\n`
        + `case "$*" in\n`
        + `  'api --hostname github.com repos/{owner}/{repo}') printf '{"id":19}' ;;\n`
        + `  'issue view 42 --json title,body') printf '{"title":"Issue","body":"Premise"}' ;;\n`
        + `  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
      writeFileSync(join(bin, "herdr-app"), `#!${process.execPath}
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ spaces: state.spaces }));
  process.exit(0);
}
const cmd = process.argv[3];
const args = JSON.parse(process.argv[4]);
fs.appendFileSync(${JSON.stringify(tabLog)}, JSON.stringify([cmd, args]) + '\\n');
const id = state.seq++;
const pane = 'p' + id;
const terminal = 't' + (10 + id);
if (cmd === 'tab.new') {
  const space = state.spaces.find(s => s.id === args.space);
  const tabId = 'tb' + id;
  if (space) space.tabs.push({ id: tabId, name: args.name ?? null, active: true, terminals: [{ terminal, pane, status: null, app: null, name: null }] });
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify({ tab: tabId, pane, terminal }));
}
`, { mode: 0o755 });
      const { CLAUDE_CONFIG_DIR: _claude, PI_CODING_AGENT_DIR: _pi, HC_TERMINAL_ID: _terminal, HERDR_ENV: _herdr, ...base } = process.env;
      const env = { ...base, ...registryEnv(home), TMPDIR: scratch, GH_REPO: "another/repo", REPO_HARNESS_GH_BIN: gh, HC_TERMINAL_ID: "t5",
        PATH: [bin, dirname(process.execPath), "/bin", "/usr/bin"].join(delimiter) };
      const council = (...args: string[]) => spawnSync(process.execPath, [CLI, "seats", "council", "--issue", "42", "--members", "fable,carbon", ...args], { env, cwd: worktree, encoding: "utf8" });

      git(repo, "remote", "add", "origin", "https://github.com/example/council-test.git");
      const dry = council("--dry-run", "--json");
      expect(dry.status, dry.stderr).toBe(0);
      const preview = JSON.parse(dry.stdout);
      const councilDir = preview.out_dir;
      expect(dirname(councilDir)).toBe(join(scratch, "rh-council", basename(repo)));
      const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).stdout.trim();
      expect(preview).toEqual({
        protocol: 2, kind: "repo-harness.seats.council", dry_run: true, seat: "council", issue: 42, parent: null,
        head_sha: head, round: 1, out_dir: councilDir, round_one_inputs: [],
        members: [
          { member: "fable", runtime: "claude", model: "fable", pane_name: "rh-cn-42-fable", tab: "council", out_path: join(councilDir, "issue-42-fable.md") },
          { member: "carbon", runtime: "pi", model: "google-ai-ultra/gemini-4-carbon", pane_name: "rh-cn-42-carbon", tab: "council", out_path: join(councilDir, "issue-42-carbon.md") },
        ],
      });
      expect(existsSync(join(scratch, "rh-council"))).toBe(false);
      expect(existsSync(join(home, ".repo-harness", "seats", "pi-fleet"))).toBe(false);
      expect(existsSync(tabLog)).toBe(false);

      const outDir = join(scratch, "out");
      const applied = council("--repository-id", "20", "--parent", "7", "--qualifier", "api", "--out-dir", outDir);
      expect(applied.status, applied.stderr).toBe(0);
      expect(applied.stdout).toContain(`rh-cn-42-fableapi → ${join(outDir, "issue-42-fable-api.md")}`);
      expect(applied.stdout).toContain(`rh-cn-42-carbonapi → ${join(outDir, "issue-42-carbon-api.md")}`);
      const ops = readFileSync(tabLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as [string, Record<string, unknown>]);
      expect(ops).toHaveLength(2);
      const [cmd0, tab0] = ops[0]!;
      const [cmd1, split1] = ops[1]!;
      expect([cmd0, tab0]).toEqual(["tab.new", expect.objectContaining({ name: "council", space: "sp-auto", folder: worktree })]);
      expect([cmd1, split1]).toEqual(["hc.run", expect.objectContaining({ cwd: worktree, space: "sp-auto", tab: "tb1", keep: true, noParent: true })]);
      expect((tab0.argv as string[]).some((arg: string) => arg.includes("seats label council --repository-id 20 --issue 42 --parent 7"))).toBe(true);
      expect(values(split1.argv as string[], "--exclude-tools")).toEqual(["edit,write"]);
      expect((split1.argv as string[]).join(" ")).not.toContain("cd --");
      expect(tab0.task).toContain(join(outDir, "issue-42-fable-api.md"));
      expect((split1.argv as string[]).at(-2)).toBe("--");
      expect((split1.argv as string[]).at(-1)).toContain(join(outDir, "issue-42-carbon-api.md"));
      const roundOne = ["fable", "carbon"].map(member => ({ member, path: join(outDir, `issue-42-${member}-api.md`) }));
      for (const peer of roundOne) writeFileSync(peer.path, peer.member);
      const critique = council("--repository-id", "20", "--parent", "7", "--qualifier", "critique", "--out-dir", outDir, "--dry-run");
      expect(critique.status, critique.stderr).toBe(0);
      expect(JSON.parse(critique.stdout)).toMatchObject({ head_sha: head, round: 2, round_one_inputs: roundOne });
      expect(readFileSync(tabLog, "utf8").trimEnd().split("\n")).toHaveLength(2);
      expect(readFileSync(ghLog, "utf8").trim().split("\n")).toEqual([
        "api --hostname github.com repos/{owner}/{repo}",
        "issue view 42 --json title,body",
        "issue view 42 --json title,body",
      ]);
      for (const checkout of [repo, worktree]) {
        const status = spawnSync("git", ["status", "--porcelain"], { cwd: checkout, env, encoding: "utf8" });
        expect([status.status, status.stdout]).toEqual([0, ""]);
      }
    }));
  });

  test("seats council refuses missing launch inputs and invalid members", () => {
    withHome(undefined, home => withRepository(home, "rh", (repo) => {
      const { CLAUDE_CONFIG_DIR: _claude, PI_CODING_AGENT_DIR: _pi, HC_TERMINAL_ID: _terminal, ...base } = process.env;
      const env = { ...base, ...registryEnv(home), PATH: [join(home, ".quota-bin"), dirname(process.execPath), "/bin", "/usr/bin"].join(delimiter) };
      const councilError = (...args: string[]) => {
        const result = spawnSync(process.execPath, [CLI, "seats", "council", ...args], { env, cwd: repo, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(1);
        return JSON.parse(result.stderr).error;
      };
      expect(councilError("--issue", "42", "--members", "neon", "--dry-run")).toBe("council_member_invalid");
      expect(councilError("--issue", "42", "--members", "fable,fable", "--dry-run")).toBe("council_member_invalid");
      expect(councilError("--issue", "42", "--members", "astra", "--astra-runtime", "agy", "--dry-run")).toBe("seat_runtime_unsupported");
      expect(councilError("--issue", "42", "--members", "carbon", "--astra-runtime", "pi", "--dry-run")).toBe("seat_runtime_unsupported");
      expect(councilError("--issue", "42", "--members", "fable", "--dry-run")).toBe("repository_id_required");
      const labels = ["--issue", "42", "--members", "fable", "--repository-id", "19"];
      expect(councilError(...labels, "--parent", "0", "--dry-run")).toBe("label_value_invalid");
      expect(councilError("--issue", "42", "--members", "fable,carbon", "--repository-id", "19", "--out", "/tmp/a.md", "--dry-run")).toBe("council_launch_invalid");
    }));
  });

  test("a Claude council keeps its configuration in saving and hyper modes", () => {
    const council = { ...DEFAULT_SEATS_CONFIG.reviewer, model: "fable", advisor_model: null, effort: "medium" };
    const seats = { ...DEFAULT_SEATS_CONFIG, council };
    const quota = seatAccountQuotas([], seats.routing);
    for (const mode of ["saving", "hyper"] as const) {
      expect(effectiveSeatConfig("council", seats, { ...quota, claude: { ...quota.claude, mode } })).toEqual(council);
    }
  });

  test("seats launch opens the seats argv launch in the Herdr.app space of its repository and fails closed without one or a tab (#3166, #4067)", () => {
    withHome(defaultSeatsConfig("magpie"), (home) => {
      withRepository(home, "rh", (repo, worktree) => {
        // A fake hc and a fake herdr-app first on PATH: no real terminal or tab is touched.
        const bin = join(home, "bin"), piBin = join(home, "pi-bin"), log = join(home, "calls.log");
        mkdirSync(bin);
        mkdirSync(piBin);
        mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
        writeFileSync(join(home, ".pi", "agent", "extensions", "magpie.ts"), "");
        writeFileSync(join(piBin, "pi"), "#!/bin/sh\nexit 0\n");
        writeFileSync(join(bin, "hc"), `#!/bin/sh\nprintf 'hc %s\\n' "$*" >> "${log}"\n`
          + `if [ "$1" = "connect" ]; then\n`
          + `  cat >/dev/null\n`
          + `  if [ -n "$FAKE_HC_CONNECT_JSON" ]; then printf '%s\\n' "$FAKE_HC_CONNECT_JSON"; else printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"hidden_finished":0,"machines":[],"terminals":[]}}'; fi\n`
          + `  exit 0\nfi\n`
          + `if [ "$4" = "t9" ]; then\n`
          + `  printf '%s' '{"address":"t9","state":"live","turn":0,"status":{"state":"idle","app":"pi"},"labels":{"repo-harness.repository":"1186405141","repo-harness.seat":"worker","repo-harness.issue":"1473","repo-harness.parent":"1000"}}'\n`
          + `  exit 0\nfi\n`
          + `printf '{"address":"t5","state":"live","turn":0,"labels":{%s}}' "\${FAKE_SPACE+\\"herdr.space\\":\\"$FAKE_SPACE\\"}"\n`);
        writeFileSync(join(bin, "herdr-app"), `#!/bin/sh\nprintf 'herdr-app %s\\n' "$*" >> "${log}"\n`
          + `if [ "$1" = "ls" ]; then\n`
          + `  if [ -n "$FAKE_HERDR_LS_FAIL" ]; then printf '%s' '{"error":"no window"}'; exit 1; fi\n`
          + `  if [ -n "$FAKE_HERDR_LS_JSON" ]; then printf '%s' "$FAKE_HERDR_LS_JSON"; else printf '%s' '{"spaces":[]}'; fi\n  exit 0\nfi\n`
          + `if [ -n "$FAKE_HERDR_FAIL" ]; then printf '%s' '{"error":"no window"}'; exit 1; fi\nprintf '%s' '{"tab":"tb1","terminal":"t9"}'\n`);
        chmodSync(join(piBin, "pi"), 0o755);
        for (const name of ["hc", "herdr-app"]) chmodSync(join(bin, name), 0o755);
        const { CLAUDE_CONFIG_DIR: _c, PI_CODING_AGENT_DIR: _p, HC_TERMINAL_ID: _t, HERDR_ENV: _h, ...base } = process.env;
        const labels = ["worker", "--repository-id", "1186405141", "--parent", "1000", "--issue", "1473"];
        const seats = (env: Record<string, string>, args: string[], runCwd = repo) => {
          writeFileSync(log, "");
          const result = spawnSync(process.execPath, [CLI, "seats", ...args], { cwd: runCwd, encoding: "utf8",
            env: { ...base, ...registryEnv(home), BUN_INSTALL: join(home, ".bun"), PATH: `${bin}${delimiter}${piBin}${delimiter}${join(home, ".quota-bin")}${delimiter}${dirname(process.execPath)}${delimiter}/bin${delimiter}/usr/bin`, ...env } });
          return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, error: result.status === 0 ? null : childJson(result, "stderr").error, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
        };
        const launchArgs = [...labels, "--cwd", worktree, "--task", "Task: issue #1473"];

        // The space comes from the seat folder's repository, never from its name or the caller's own space (#4067).
        const otherRepo = join(home, "other-repo");
        mkdirSync(otherRepo);
        git(otherRepo, "init");
        const layout = (...spaces: unknown[]) => ({ FAKE_HERDR_LS_JSON: JSON.stringify({ spaces }) });
        const same = { id: "sp-same", name: "repo-harness-wt-4043", folder: repo, machine: null, active: false, tabs: [] };
        const misnamed = { id: "sp-misnamed", name: basename(repo), folder: otherRepo, machine: null, active: true, tabs: [] };
        const withSpace = layout(misnamed, same);
        // The tab gets the seats argv argv and its issue tab name (#1473) in the space whose folder is this repository.
        const opened = seats({ ...withSpace, HC_TERMINAL_ID: "t5" }, ["launch", ...launchArgs]);
        expect([opened.status, JSON.parse(opened.stdout).placement, JSON.parse(opened.stdout).space]).toEqual([0, { tab: "tb1", terminal: "t9" }, "sp-same"]);
        expect(opened.calls.map(line => line.split(" ").slice(0, 3).join(" "))).toEqual(["herdr-app ls", "herdr-app do tab.new", "hc get --json"]);
        expect(opened.calls[2]).toBe("hc get --json -- t9");
        const argvLaunch = childJson(seats({}, ["argv", ...labels, "--json"], worktree));
        const tabPayload = JSON.parse(opened.calls[1]!.slice("herdr-app do tab.new ".length)) as {
          name: string; space: string; folder: string; argv: string[]; task: string; focus: boolean;
        };
        const startedAtArgs = tabPayload.argv.filter(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT="));
        expect(startedAtArgs).toHaveLength(1);
        expect(startedAtArgs[0]).toMatch(/^REPO_HARNESS_SEAT_STARTED_AT=[1-9][0-9]*$/u);
        expect((argvLaunch.argv as string[]).some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT="))).toBe(false);
        expect({ ...tabPayload, argv: tabPayload.argv.filter(arg => !arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT=")) }).toEqual({
          name: "#1473", space: "sp-same", folder: worktree, argv: argvLaunch.argv, task: "Task: issue #1473", focus: false });

        // No space of this repository (none, a space named after it with another folder, a remote space): no tab and no headless terminal.
        for (const env of [layout(), layout(misnamed), layout({ ...same, id: "mini-cf/sp2", machine: "mini-cf" })]) {
          const missing = seats(env, ["launch", ...launchArgs]);
          expect([missing.status, missing.error, missing.calls]).toEqual([1, "seat_space_missing", ["herdr-app ls"]]);
        }
        // `rh seats space` prints the same selection for the orchestrator and advisor start skills.
        const herdrSpace = (env: Record<string, string>) => spawnSync(process.execPath, [CLI, "seats", "space", "--cwd", worktree], { cwd: home, encoding: "utf8",
          env: { ...base, ...registryEnv(home), PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/bin${delimiter}/usr/bin`, ...env } });
        const shown = herdrSpace(withSpace);
        expect([shown.status, JSON.parse(shown.stdout)]).toEqual([0, { ok: true, id: "sp-same", name: "repo-harness-wt-4043", folder: repo }]);
        const notShown = herdrSpace(layout(misnamed));
        expect([notShown.status, notShown.stdout, JSON.parse(notShown.stderr).error]).toEqual([1, "", "seat_space_missing"]);
        // The caller cannot pick the space any more.
        const pinned = spawnSync(process.execPath, [CLI, "seats", "launch", ...launchArgs, "--space", "sp-same"], { cwd: repo, encoding: "utf8",
          env: { ...base, ...registryEnv(home), PATH: `${bin}${delimiter}${piBin}${delimiter}${dirname(process.execPath)}${delimiter}/bin${delimiter}/usr/bin` } });
        expect([pinned.status, pinned.stderr]).toEqual([1, expect.stringContaining("unknown option '--space'")]);

        // Herdr.app refuses the tab after ls succeeds: the launch fails closed as seat_tab_unknown and never falls back to hc run.
        const refused = seats({ ...withSpace, FAKE_HERDR_FAIL: "1" }, ["launch", ...launchArgs]);
        expect([refused.status, refused.error, refused.calls.map(line => line.split(" ").slice(0, 3).join(" "))]).toEqual([1, "seat_tab_unknown", ["herdr-app ls", "herdr-app do tab.new"]]);
        // Herdr.app ls fails before any mutation: fails closed as seat_tab_failed without sending tab.new.
        const lsFailed = seats({ FAKE_HERDR_LS_FAIL: "1" }, ["launch", ...launchArgs]);
        expect([lsFailed.status, lsFailed.error, lsFailed.calls]).toEqual([1, "seat_tab_failed", ["herdr-app ls"]]);
        // No herdr-app on PATH: no request was sent, so the tab surely does not exist.
        const absent = seats({ PATH: `${piBin}${delimiter}${join(home, ".quota-bin")}${delimiter}${dirname(process.execPath)}${delimiter}/bin${delimiter}/usr/bin` }, ["launch", ...launchArgs]);
        expect([absent.status, absent.error, absent.calls]).toEqual([1, "seat_tab_failed", []]);

        // Round-2 P1 (#4174): seats launch forwards --repository-id through openSeatTab to resolveRepositorySpace so a
        // HOME-launched foreign advisor in a second linked worktree space is rejected instead of beating the clean space.
        const worktree2 = join(home, "rh-wt2");
        git(repo, "worktree", "add", "-b", "wt2", worktree2);
        const tabOf = (id: string, terms: readonly string[]) => [{
          id, name: "1", active: true,
          terminals: terms.map((terminal, idx) => ({ terminal, pane: `${id}-p${idx + 1}`, name: null, status: null, app: null })),
        }];
        const spWt1 = { id: "sp-wt1", name: "wt1", folder: worktree, machine: null, active: true, tabs: tabOf("tb-wt1", ["t1"]) };
        const spWt2 = { id: "sp-wt2", name: "wt2", folder: worktree2, machine: null, active: false, tabs: tabOf("tb-wt2", ["t2", "t3"]) };
        const connectReply = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            hidden_finished: 0,
            machines: [],
            terminals: [
              { address: "t1", state: "live", labels: {}, cwd: worktree, foreground: { pid: 11, name: "zsh", argv: ["zsh"], cwd: home } },
              { address: "t2", state: "live", labels: {}, cwd: worktree2, foreground: { pid: 12, name: "zsh", argv: ["zsh"], cwd: worktree2 } },
              { address: "t3", state: "live", labels: { "repo-harness.repository": "2222222222", "repo-harness.seat": "advisor" }, cwd: home, foreground: { pid: 13, name: "zsh", argv: ["zsh"], cwd: otherRepo } },
            ],
          },
        });
        const forwarded = seats({ ...layout(spWt2, spWt1), FAKE_HC_CONNECT_JSON: connectReply }, ["launch", ...launchArgs]);
        expect([forwarded.status, forwarded.status === 0 ? JSON.parse(forwarded.stdout).space : forwarded.error]).toEqual([0, "sp-wt1"]);
        const onlyForeignAdvisor = seats({ ...layout(spWt2), FAKE_HC_CONNECT_JSON: connectReply }, ["launch", ...launchArgs]);
        expect([onlyForeignAdvisor.status, onlyForeignAdvisor.error]).toEqual([1, "seat_space_conflict"]);
        expect(onlyForeignAdvisor.calls.some(line => line.startsWith("herdr-app do"))).toBe(false);

        // Round-3 P1 (#4174): explicit --repository-id forwarding must not let a matching advisor launched in an
        // independent clone X2 outrank the clean X space when `seats launch --repository-id <X-id> --cwd <X>` runs.
        const clone2 = join(home, "rh-clone2");
        mkdirSync(clone2);
        git(clone2, "init");
        const spCleanX = { id: "sp-clean-x", name: "rh", folder: repo, machine: null, active: false, tabs: tabOf("tb-clean-x", ["t1"]) };
        const spClone2 = { id: "sp-clone2", name: "rh-clone2", folder: clone2, machine: null, active: true, tabs: tabOf("tb-clone2", ["t4"]) };
        const clone2ConnectReply = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            hidden_finished: 0,
            machines: [],
            terminals: [
              { address: "t1", state: "live", labels: {}, cwd: repo, foreground: { pid: 21, name: "zsh", argv: ["zsh"], cwd: repo } },
              { address: "t4", state: "live", labels: { "repo-harness.repository": "1186405141", "repo-harness.seat": "advisor" }, cwd: clone2, foreground: { pid: 24, name: "zsh", argv: ["zsh"], cwd: clone2 } },
            ],
          },
        });
        const keptTargetCheckout = seats({ ...layout(spClone2, spCleanX), FAKE_HC_CONNECT_JSON: clone2ConnectReply }, ["launch", ...launchArgs]);
        expect([keptTargetCheckout.status, keptTargetCheckout.status === 0 ? JSON.parse(keptTargetCheckout.stdout).space : keptTargetCheckout.error]).toEqual([0, "sp-clean-x"]);
        const onlyClone2 = seats({ ...layout(spClone2), FAKE_HC_CONNECT_JSON: clone2ConnectReply }, ["launch", ...launchArgs]);
        expect([onlyClone2.status, onlyClone2.error]).toEqual([1, "seat_space_missing"]);
        expect(onlyClone2.calls.some(line => line.startsWith("herdr-app do"))).toBe(false);

        // Round-1 P1 (#4201): a HOME-launched matching-ID advisor in clone2 visiting repoX must not outrank sp-clean-x.
        const clone2HomeVisitReply = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            hidden_finished: 0,
            machines: [],
            terminals: [
              { address: "t1", state: "live", labels: {}, cwd: repo, foreground: { pid: 21, name: "zsh", argv: ["zsh"], cwd: repo } },
              { address: "t4", state: "live", labels: { "repo-harness.repository": "1186405141", "repo-harness.seat": "advisor" }, cwd: home, foreground: { pid: 24, name: "zsh", argv: ["zsh"], cwd: repo } },
            ],
          },
        });
        const keptOverHomeVisit = seats({ ...layout(spClone2, spCleanX), FAKE_HC_CONNECT_JSON: clone2HomeVisitReply }, ["launch", ...launchArgs]);
        expect([keptOverHomeVisit.status, keptOverHomeVisit.status === 0 ? JSON.parse(keptOverHomeVisit.stdout).space : keptOverHomeVisit.error]).toEqual([0, "sp-clean-x"]);
        const onlyClone2HomeVisit = seats({ ...layout(spClone2), FAKE_HC_CONNECT_JSON: clone2HomeVisitReply }, ["launch", ...launchArgs]);
        expect([onlyClone2HomeVisit.status, onlyClone2HomeVisit.error]).toEqual([1, "seat_space_missing"]);
        expect(onlyClone2HomeVisit.calls.some(line => line.startsWith("herdr-app do"))).toBe(false);
      });
    });
  });

  test("seats launch and council enforce Option A tab naming (#<issue>, PR#<pr>, council) and 3-pane hc.run tab packing with worktree cwd (#3494)", () => {
    const seatsConfig = {
      ...defaultSeatsConfig("magpie"),
      council: PI_COUNCIL,
      reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: "pi" as const, model: "magpie/group/deepseek-v4.1-flash", effort: null },
    };
    withHome(seatsConfig, (home) => {
      withRepository(home, "rh", (repo, worktree) => {
        const bin = join(home, "bin");
        const stateFile = join(home, "herdr-state.json");
        const opsLog = join(home, "ops.log");
        const scratch = realpathSync(mkdirSync(join(home, "scratch"), { recursive: true })!);
        mkdirSync(bin);
        const gh = join(bin, "gh");
        writeFileSync(gh, `#!/bin/sh
case "$*" in
  'issue view 42 --json title,body'|'issue view 44 --json title,body') printf '{"title":"Council","body":"Review this change"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
        mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
        writeFileSync(join(home, ".pi", "agent", "extensions", "magpie.ts"), "");
        writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeFileSync(join(bin, "agy"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
        writeFileSync(stateFile, JSON.stringify({
          spaces: [{ id: "sp1", name: "repo-harness", folder: repo, machine: null, active: true, tabs: [] }],
          terminals: {},
          started: {},
          seq: 1,
        }));
        const startedPiSnippet = `function startedPi(terminal, cwd, argv) {
  const match = /seats label (\\S+)((?: --(?:repository-id|issue|pr|parent) \\d+)+)/.exec((argv || []).join(' '));
  if (!match) return null;
  const labels = { 'repo-harness.seat': match[1] };
  for (const [, key, value] of match[2].matchAll(/--(repository-id|issue|pr|parent) (\\d+)/g)) {
    labels['repo-harness.' + (key === 'repository-id' ? 'repository' : key)] = value;
  }
  return { address: terminal, name: null, state: 'live', turn: 0, status: { state: 'idle', app: 'pi' }, pid: null, foreground: null, reason: null, cwd, labels };
}`;
        writeFileSync(join(bin, "hc"), `#!${process.execPath}
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
${startedPiSnippet}
const sub = process.argv[2];
if (sub === 'ls') {
  const terminals = Object.values(state.terminals).map(t => ({ address: t.address, name: t.name, state: t.state, agent: t.agent }));
  console.log(JSON.stringify({ terminals }));
} else if (sub === 'connect') {
  const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  const wanted = Object.entries(req.params?.labels ?? {});
  const terminals = Object.values(state.terminals).filter(t => wanted.every(([key, value]) => t.labels?.[key] === value));
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals } }));
} else if (sub === 'get') {
  const addr = process.argv[process.argv.length - 1];
  const found = state.terminals[addr] ?? state.started[addr] ?? { address: addr, name: null, state: 'live', turn: 0, labels: { 'herdr.space': 'sp1' }, status: null, pid: null, foreground: null, reason: null, cwd: null };
  console.log(JSON.stringify(found));
} else if (sub === 'run') {
  const args = process.argv.slice(3);
  const sep = args.indexOf('--');
  const flags = sep === -1 ? args : args.slice(0, sep);
  const launchArgv = sep === -1 ? [] : args.slice(sep + 1);
  const labels = {};
  let cwd = null;
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === '--cwd') cwd = flags[++i];
    else if (flags[i] === '--label') {
      const pair = flags[++i];
      const eq = pair.indexOf('=');
      labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  const id = state.seq++;
  const pane = 'p' + id;
  const terminal = 't' + (10 + id);
  const started = startedPi(terminal, cwd, launchArgv);
  if (started) state.started[terminal] = started;
  fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify(['hc.run', {
    cwd,
    argv: launchArgv,
    keep: flags.includes('--keep'),
    noParent: flags.includes('--no-parent'),
    space: labels['herdr.space'] ?? null,
    tab: labels['herdr.tab'] ?? null,
  }]) + '\\n');
  if (process.env.DELAY_ADOPTION !== '1') {
    const space = state.spaces.find(s => s.id === labels['herdr.space']);
    const tab = space?.tabs.find(t => t.id === labels['herdr.tab']);
    if (tab) tab.terminals.push({ terminal, pane, status: null, app: null, name: null });
  }
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify({ address: terminal, state: 'live', cwd }));
}
`, { mode: 0o755 });
        writeFileSync(join(bin, "herdr-app"), `#!${process.execPath}
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
${startedPiSnippet}
if (process.argv[2] === 'ls') {
  console.log(JSON.stringify({ spaces: state.spaces }));
  process.exit(0);
}
const cmd = process.argv[3];
const args = JSON.parse(process.argv[4]);
fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify([cmd, args]) + '\\n');
const id = state.seq++;
const pane = 'p' + id;
const terminal = 't' + (10 + id);
const space = state.spaces.find(s => s.id === 'sp1');
if (cmd === 'tab.new') {
  const tabId = 'tb' + id;
  const started = startedPi(terminal, args.folder ?? null, args.argv);
  if (started) state.started[terminal] = started;
  space.tabs.push({ id: tabId, name: args.name ?? null, active: true, terminals: [{ terminal, pane, status: null, app: null, name: null }] });
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify({ tab: tabId, pane, terminal }));
}
`, { mode: 0o755 });
        const { CLAUDE_CONFIG_DIR: _c, PI_CODING_AGENT_DIR: _p, HC_TERMINAL_ID: _t, HERDR_ENV: _h, ...base } = process.env;
        const env = {
          ...base, ...registryEnv(home), BUN_INSTALL: join(home, ".bun"), TMPDIR: scratch,
          REPO_HARNESS_GH_BIN: gh,
          PATH: [bin, join(home, ".quota-bin"), dirname(process.execPath), "/bin", "/usr/bin"].join(delimiter),
        };
        const runSeats = (args: string[], extraEnv: Record<string, string> = {}) => {
          const result = spawnSync(process.execPath, [CLI, "seats", ...args], { cwd: repo, env: { ...env, ...extraEnv }, encoding: "utf8" });
          expect(result.status, result.stderr).toBe(0);
          return result;
        };
        const readOps = () => readFileSync(opsLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as [string, Record<string, unknown>]);

        // 1. Two workers for #2479 and #2461 under --parent 2457 open distinct tabs #2479 and #2461 (no duplicate #2457).
        // Start w1 in the primary checkout (repo) while its PR lives in worktree (P1 trigger setup).
        const w1 = childJson(runSeats(["launch", "worker", "--repository-id", "1", "--parent", "2457", "--issue", "2479", "--cwd", repo, "--task", "Task #2479"]));
        const w2 = childJson(runSeats(["launch", "worker", "--repository-id", "1", "--parent", "2457", "--issue", "2461", "--cwd", repo, "--task", "Task #2461"]));
        expect([w1.tab, w2.tab]).toEqual(["#2479", "#2461"]);
        // Record w1 as a live hc worker terminal with cwd = worktree so standalone seats launch discovers it by cwd/pr.
        const stateAfterWorkers = JSON.parse(readFileSync(stateFile, "utf8"));
        stateAfterWorkers.terminals[w1.placement.terminal] = {
          address: w1.placement.terminal, name: null, state: "live", agent: "pi", turn: 0, status: null, pid: null, foreground: null, reason: null,
          cwd: worktree, labels: { "repo-harness.repository": "1", "repo-harness.seat": "worker", "repo-harness.issue": "2479", "repo-harness.parent": "2457" },
        };
        writeFileSync(stateFile, JSON.stringify(stateAfterWorkers));

        // 2. Launching gatekeeper and reviewer for PR #2485 joins #2479 (tb1) via hc.run with --cwd worktree (--keep --no-parent).
        const gk = childJson(runSeats(["launch", "gatekeeper", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Review PR#2485 gk"]));
        const rv = childJson(runSeats(["launch", "reviewer", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Review PR#2485 rv"]));
        expect([gk.tab, rv.tab]).toEqual(["#2479", "#2479"]);

        // 3. Now #2479 has 3 panes (full): further review launches for PR #2485 open PR#2485, pack up to 3 panes, then open PR#2485 2.
        const fb1 = childJson(runSeats(["launch", "gatekeeper", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Fallback 1"]));
        const fb2 = childJson(runSeats(["launch", "gatekeeper", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Fallback 2"]));
        const fb3 = childJson(runSeats(["launch", "gatekeeper", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Fallback 3"]));
        const fb4 = childJson(runSeats(["launch", "gatekeeper", "--repository-id", "1", "--pr", "2485", "--cwd", worktree, "--task", "Fallback 4"]));
        expect([fb1.tab, fb2.tab, fb3.tab, fb4.tab]).toEqual(["PR#2485", "PR#2485", "PR#2485", "PR#2485 2"]);

        // 4. Council packs 3 panes into 'council', then a subsequent council launch opens 'council 2'.
        // Even with DELAY_ADOPTION=1 (simulating async Herdr.app adoption during a single council run), a 2-pane council tab only admits 1 more pane before overflowing to 'council 2'.
        runSeats(["council", "--issue", "42", "--members", "fable,carbon,astra", "--repository-id", "1", "--out-dir", join(scratch, "c1")]);
        runSeats(["council", "--issue", "43", "--members", "fable", "--repository-id", "1", "--out-dir", join(scratch, "c2")]);
        runSeats(["council", "--issue", "44", "--members", "fable,carbon,astra", "--repository-id", "1", "--out-dir", join(scratch, "c3")], { DELAY_ADOPTION: "1" });

        const ops = readOps();
        const reviewerLaunch = (ops[3]![1].argv as string[]).at(-1);
        expect(reviewerLaunch).toMatch(/^Review PR#2485 rv\nReview launch: [a-f0-9-]{36}$/u);
        expect((ops[4]![1].argv as string[]).at(-1)).toMatch(/^Fallback 1\nReview launch: [a-f0-9-]{36}$/u);
        expect(ops.map(([cmd, args]) => cmd === "tab.new"
          ? [cmd, args.name]
          : [cmd, args.space, args.tab, args.cwd, args.keep, args.noParent])).toEqual([
          ["tab.new", "#2479"],
          ["tab.new", "#2461"],
          ["hc.run", "sp1", "tb1", worktree, true, true],
          ["hc.run", "sp1", "tb1", worktree, true, true],
          ["tab.new", "PR#2485"],
          ["hc.run", "sp1", "tb5", worktree, true, true],
          ["hc.run", "sp1", "tb5", worktree, true, true],
          ["tab.new", "PR#2485 2"],
          ["tab.new", "council"],
          ["hc.run", "sp1", "tb9", repo, true, true],
          ["hc.run", "sp1", "tb9", repo, true, true],
          ["tab.new", "council 2"],
          // Under DELAY_ADOPTION=1, 'council 2' (tb12) starts with 1 pane -> fable & carbon join tb12 (2nd & 3rd panes), astra overflows to 'council 3'.
          ["hc.run", "sp1", "tb12", repo, true, true],
          ["hc.run", "sp1", "tb12", repo, true, true],
          ["tab.new", "council 3"],
        ]);
      });
    });
  });

  test("a name over 32 characters and an entry without a prefix fail closed", () => {
    withHome(DEFAULT_SEATS_CONFIG, (home) => {
      withRepository(home, "rhlong", (repo) => {
        const result = run(registryEnv(home), ["worker", "--repository-id", "1", "--issue", "1508", "--qualifier", "averyveryverylongslice", "--json"], repo);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(JSON.parse(result.stderr).error).toBe("pane_name_invalid");
      });
      withRepository(home, undefined, (repo) => {
        const result = run(registryEnv(home), ["orchestrator", "--repository-id", "1", "--json"], repo);
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stderr).error).toBe("pane_name_invalid");
        expect(JSON.parse(result.stderr).message).toContain("seats prefix");

        const prefix = (value: string) => spawnSync(process.execPath, [CLI, "seats", "prefix", "--repo", repo, "--pane-prefix", value], { env: { ...process.env, ...registryEnv(home) }, encoding: "utf8" });
        expect(prefix("Bad").status).toBe(1);
        const set = prefix("rhx");
        expect(set.status).toBe(0);
        expect(JSON.parse(set.stdout)).toEqual(expect.objectContaining({ ok: true, registered: true, changed: true, panePrefix: "rhx" }));
        const registry = JSON.parse(readFileSync(join(home, ".repo-harness", "registered-repos.json"), "utf8"));
        expect([registry.authorizationRevision, registry.repos[0].accessMode, registry.repos[0].panePrefix]).toEqual([0, "read_only", "rhx"]);
        expect(childJson(run(registryEnv(home), ["orchestrator", "--repository-id", "1", "--json"], repo)).name).toContain("rhx");
      });
    });
  });

  test("advisor and council briefs emit raw-evidence, analogy-break, and external-check rigor without changing tool limits or flags", () => {
    const advisorRigor = "Start from raw source files and live command output rather than summaries, probe experiment-settleable choices before proposing, distinguish candidate problems by observable signs when a request is ambiguous, and cut unverified citations or links.";
    const councilRigor = "For any borrowed pattern from another system or field, state what carries over and where the analogy breaks, and name at least one external check beyond the writer and reviewer that proves the result.";

    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "pi" as const, model: "google-ai-ultra/gemini-4-neon", effort: "high" as const, tools: ["mcp", "net", "read", "shell"] as const, fleet: [] },
      council: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: "codex" as const, model: "gpt-6.3-astra", fleet: [] },
    };
    withHome(seats, (home) => withRepository(home, "rh", (_repo, worktree) => {
      writeFileSync(join(home, ".quota-bin", "agy"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const advisorRes = argv(home, "advisor", "--json");
      expect(advisorRes.status, advisorRes.stderr).toBe(0);
      const advisor = JSON.parse(advisorRes.stdout);
      expect(advisor.brief).toContain(advisorRigor);
      expect(advisor.brief).not.toContain(councilRigor);
      expect(advisor.argv).toContain(advisor.brief);
      expect(bare(advisor.argv)).not.toContain("--exclude-tools");
      expect(bare(advisor.argv)).not.toContain("--no-skills");
      expect(advisor.limits).toEqual([
        { subject: "edit", level: "instructions_only" },
        { subject: "tasks", level: "instructions_only" },
        { subject: "gh", level: "instructions_only" },
        { subject: "fleet", level: "instructions_only" },
      ]);

      const councilRes = run(registryEnv(home), ["council", "--repository-id", "1", "--issue", "42", "--json"], worktree);
      expect(councilRes.status, councilRes.stderr).toBe(0);
      const council = JSON.parse(councilRes.stdout);
      expect(council.brief).toContain(councilRigor);
      expect(council.brief).not.toContain(advisorRigor);
      expect(bare(agent(council))).toContain(EXPECTED_CODEX_RO_SANDBOX);
      expect(bare(agent(council))).toContain(`developer_instructions=${JSON.stringify(council.brief)}`);
      expect(council.limits).toContainEqual({ subject: "edit", level: "common_commands" });

      const worker = launch(home, "worker");
      expect(worker.brief).not.toContain(advisorRigor);
      expect(worker.brief).not.toContain(councilRigor);
    }));
  });

  test("an invalid seats section fails closed", () => {
    withHome({ advisor: {} }, (home) => {
      const result = argv(home, "advisor", "--json");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr).error).toBe("config_invalid");
    });
    // The refusal names the seat field, not its value (#3244).
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: { ...PI_ULTRA_ADVISOR, model: "Claude Opus" } }, (home) => {
      expect(childJson(argv(home, "worker", "--json"), "stderr")).toMatchObject({ error: "config_invalid", message: "The seats section of the repo-harness configuration is not valid at seats.advisor.model." });
    });
    withHome({ ...DEFAULT_SEATS_CONFIG, advisor: { ...DEFAULT_SEATS_CONFIG.advisor, model: "Claude Opus" } }, (home) => {
      expect(childJson(argv(home, "worker", "--json"), "stderr")).toMatchObject({ error: "seat_model_invalid", message: "seat_model_invalid: seats.advisor.model" });
    });
  });
});

describe("rh seats handoff (#2175)", () => {
  test("it fails closed without a seat identity, a session record or a readable transcript, else records a request and prints the seat's handoff steps", () => {
    const home = mkdtempSync(join(tmpdir(), "seats-handoff-"));
    // The seat directory is fixed under /tmp; a repository id per run keeps the runs apart.
    const repository = String(8_000_000_000 + process.pid);
    const dir = join("/tmp/repo-harness-seats", repository, "orchestrator");
    const transcript = join(home, "transcript.jsonl");
    const handoff = (seat: Record<string, string>) => {
      const { REPO_HARNESS_SEAT: _seat, REPO_HARNESS_SEAT_REPOSITORY: _repository, ...base } = process.env;
      const result = spawnSync(process.execPath, [CLI, "seats", "handoff"], { env: { ...base, HOME: home, ...seat }, encoding: "utf8" });
      return { status: result.status, stdout: result.stdout, error: result.stderr === "" ? null : JSON.parse(result.stderr).error };
    };
    const seat = { REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: repository };
    try {
      const failures = [handoff({}), handoff({ REPO_HARNESS_SEAT: "worker", REPO_HARNESS_SEAT_REPOSITORY: repository }), handoff(seat)];
      mkdirSync(dir, { recursive: true });
      // A record with a readable transcript but any field unlike recordSeatSession writes it is not the SessionStart record.
      writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 10 } } })}\n`);
      const record = { session_id: "s", transcript_path: transcript, source: "startup", started_at: new Date().toISOString() };
      const { session_id: _missing, ...noSessionId } = record;
      const malformed = [{ transcript_path: transcript }, noSessionId, { ...record, source: "bogus" }, { ...record, started_at: "2024" }];
      for (const bad of malformed) {
        writeFileSync(join(dir, "session.json"), JSON.stringify(bad));
        failures.push(handoff(seat));
      }
      writeFileSync(join(dir, "session.json"), JSON.stringify(record));
      rmSync(transcript);
      failures.push(handoff(seat));
      expect(failures).toEqual([
        { status: 1, stdout: "", error: "seat_identity_missing" }, { status: 1, stdout: "", error: "seat_identity_missing" },
        { status: 1, stdout: "", error: "seat_session_unknown" },
        ...malformed.map(() => ({ status: 1, stdout: "", error: "seat_session_unknown" })),
        { status: 1, stdout: "", error: "seat_context_unknown" },
      ]);
      expect(existsSync(join(dir, "request.json"))).toBe(false);

      // A readable transcript below 32 MiB and without any assistant token count still records a reset request.
      writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
      const identity = { seat: "orchestrator", repository } as const;
      expect(handoff(seat)).toEqual({ status: 0, stdout: `${seatResetSteps(identity)}\n`, error: null });
      // The Supervisor alone restarts the orchestrator, so its steps name the recorded request and ask no peer.
      const own = seatResetSteps(identity);
      expect(own).toContain(join(dir, "request.json"));
      expect(own).toContain("rh seats input-checked <sequence>");
      expect(own).toContain("HANDOFF-WRITTEN");
      for (const denied of ["RESET-REQUEST", "hc send", "rh seats reset", "/clear", "/compact"]) expect(own).not.toContain(denied);
      const advisor = { seat: "advisor", repository } as const;
      expect(seatResetSteps(advisor)).toContain("types /clear in this session.");
      expect(seatResetSteps(advisor)).not.toContain("/compact");
      // The Stop hook prints the same steps after its size line.
      expect(seatResetReason(advisor, 1).split("\n").slice(1).join("\n")).toBe(seatResetSteps(advisor));
      const request = JSON.parse(readFileSync(join(dir, "request.json"), "utf8"));
      expect([request.transcript_path, Number.isFinite(Date.parse(request.requested_at)), request.action, request.transcript_bytes, "context_tokens" in request])
        .toEqual([transcript, true, "reset", statSync(transcript).size, false]);

      const piNow = new Date();
      const piTranscript = join(home, "pi-transcript.jsonl");
      writeFileSync(piTranscript, `${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: piNow.toISOString(), message: { role: "user", content: [{ type: "text", text: "hi" }] } })}\n`);
      recordSeatSession({ seat: "advisor", repository }, { sessionId: "pi-s", transcriptPath: piTranscript, source: "startup", host: "pi", model: "google-ai-ultra/gemini-4-neon", effort: "xhigh" }, piNow);
      expect(readSeatSession({ seat: "advisor", repository })).toMatchObject({ host: "pi", sessionId: "pi-s", transcriptPath: piTranscript });
      expect(seatHandoff({ REPO_HARNESS_SEAT: "advisor", REPO_HARNESS_SEAT_REPOSITORY: repository })).toBe(seatResetSteps({ seat: "advisor", repository }, "pi"));
      const piRequest = JSON.parse(readFileSync(join("/tmp/repo-harness-seats", repository, "advisor", "request.json"), "utf8"));
      expect(piRequest).toMatchObject({ host: "pi", action: "reset", transcript_path: piTranscript, transcript_bytes: statSync(piTranscript).size });
      expect("context_tokens" in piRequest).toBe(false);
    } finally {
      rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("rh seats ack-reset", () => {
  test("validates identity, open/unexpired/unacked request matching <request-id>, SessionStart record, symlink safety, mode 0600, and CLI --json/text output", () => {
    const home = mkdtempSync(join(tmpdir(), "seats-ack-reset-"));
    const repository = String(8_500_000_000 + process.pid);
    const identity = { seat: "advisor", repository } as const;
    const dir = join("/tmp/repo-harness-seats", repository, identity.seat);
    const oldTranscript = join(home, "old.jsonl");
    const { REPO_HARNESS_SEAT: _s, REPO_HARNESS_SEAT_REPOSITORY: _r, ...base } = process.env;
    const seatEnv = { ...base, HOME: home, REPO_HARNESS_SEAT: identity.seat, REPO_HARNESS_SEAT_REPOSITORY: repository };
    const runAck = (envPatch: Record<string, string | undefined>, ...args: string[]) => {
      const env: Record<string, string | undefined> = { ...base, HOME: home, ...envPatch };
      if (envPatch.REPO_HARNESS_SEAT === undefined) delete env.REPO_HARNESS_SEAT;
      if (envPatch.REPO_HARNESS_SEAT_REPOSITORY === undefined) delete env.REPO_HARNESS_SEAT_REPOSITORY;
      const result = spawnSync(process.execPath, [CLI, "seats", "ack-reset", ...args], { env, encoding: "utf8" });
      return {
        status: result.status,
        stdout: result.stdout,
        error: result.stderr === "" ? null : (JSON.parse(result.stderr) as { error: string }).error,
      };
    };

    try {
      const t0 = new Date(Date.now() - 60_000);
      const requestId = t0.toISOString();

      // Missing or non-reset seat identity fails closed.
      expect(runAck({ REPO_HARNESS_SEAT: undefined, REPO_HARNESS_SEAT_REPOSITORY: repository }, requestId)).toMatchObject({ status: 1, stdout: "", error: "seat_identity_missing" });
      expect(runAck({ REPO_HARNESS_SEAT: "worker", REPO_HARNESS_SEAT_REPOSITORY: repository }, requestId)).toMatchObject({ status: 1, stdout: "", error: "seat_identity_missing" });
      expect(runAck({ REPO_HARNESS_SEAT: "advisor", REPO_HARNESS_SEAT_REPOSITORY: "0" }, requestId)).toMatchObject({ status: 1, stdout: "", error: "seat_identity_missing" });
      // Another seat (orchestrator) running ack-reset for advisor's request fails closed.
      expect(runAck({ REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: repository }, requestId)).toMatchObject({ status: 1, stdout: "", error: "request_missing" });

      // Missing and invalid request.json fail closed.
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, stdout: "", error: "request_missing" });
      mkdirSync(dir, { recursive: true });
      const requestPath = seatResetRequestPath(identity);
      writeFileSync(requestPath, JSON.stringify({ requested_at: requestId, transcript_path: oldTranscript, action: "compact", host: "claude" }));
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, stdout: "", error: "request_invalid" });
      writeFileSync(requestPath, "null");
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, stdout: "", error: "request_invalid" });

      // Expired request fails closed.
      const expiredAt = new Date(Date.now() - SEAT_RESET_REQUEST_TTL_MS - 5_000);
      writeSeatResetRequest(identity, expiredAt, { host: "claude", transcriptPath: null, transcriptBytes: seatResetTranscriptBytes("claude"), action: "reset" });
      expect(runAck(seatEnv, expiredAt.toISOString())).toMatchObject({ status: 1, stdout: "", error: "request_expired" });

      // Open request: wrong <request-id> and missing SessionStart reset record fail closed.
      writeSeatResetRequest(identity, t0, { host: "claude", transcriptPath: null, transcriptBytes: seatResetTranscriptBytes("claude"), action: "reset" });
      expect(runAck(seatEnv, "2020-01-01T00:00:00.000Z")).toMatchObject({ status: 1, stdout: "", error: "request_unknown" });
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, stdout: "", error: "seat_session_unknown" });

      // Stale SessionStart reset record older than request.requestedAt fails closed.
      const startedPath = seatResetSessionStartedPath(identity, requestId);
      writeFileSync(startedPath, JSON.stringify({
        protocol: 1, request_id: requestId, seat: "advisor", repository, host: "claude", source: "clear",
        session_id: "s-stale", transcript_path: null, started_at: new Date(t0.getTime() - 1).toISOString(),
      }));
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, stdout: "", error: "seat_session_mismatch" });

      // Valid SessionStart reset record with NO transcript file on disk succeeds and writes mode-0600 ack-<ts>.json.
      expect(recordSeatResetSessionStarted(identity, { host: "claude", sessionId: "s-new", transcriptPath: null, source: "clear" }, t0)).toBe(true);
      const ackResult = runAck(seatEnv, requestId, "--json");
      expect(ackResult.status, ackResult.error ?? "").toBe(0);
      const ackPath = seatResetAckPath(identity, requestId);
      expect(JSON.parse(ackResult.stdout)).toMatchObject({
        ok: true,
        protocol: 1,
        request_id: requestId,
        requested_at: requestId,
        seat: "advisor",
        repository,
        host: "claude",
        session_id: "s-new",
        transcript_path: null,
        ack_path: ackPath,
      });
      if (process.platform !== "win32") {
        expect(statSync(ackPath).mode & 0o777).toBe(0o600);
      }
      expect(readSeatResetAck(identity, requestId)).toMatchObject({
        protocol: 1,
        request_id: requestId,
        requested_at: requestId,
        seat: "advisor",
        repository,
        host: "claude",
        session_id: "s-new",
        transcript_path: null,
      });

      // Already-acked request fails closed (write-once).
      const secondAck = runAck(seatEnv, requestId);
      expect(secondAck).toMatchObject({ status: 1, stdout: "", error: "request_already_acked" });
      expect(() => ackSeatReset(requestId, seatEnv)).toThrow(expect.objectContaining({ code: "request_already_acked" }));

      // Symlinked ack target fails closed without modifying the symlink target.
      if (process.platform !== "win32") {
        const outside = join(home, "outside.json");
        writeFileSync(outside, "untouched");
        rmSync(ackPath);
        symlinkSync(outside, ackPath);
        expect(() => ackSeatReset(requestId, seatEnv)).toThrow(SeatResetAckError);
        expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, error: "seat_ack_write_failed" });
        expect(readFileSync(outside, "utf8")).toBe("untouched");
        expect(readSeatResetAck(identity, requestId)).toBeNull();
        rmSync(ackPath);
      }

      // Plain text output and closed/released request checks.
      expect(runAck(seatEnv, requestId)).toEqual({ status: 0, stdout: `ACK-RESET advisor ${requestId} ${ackPath}\n`, error: null });
      rmSync(ackPath);
      const logPath = join(dir, "reset-log.jsonl");
      writeFileSync(logPath, `${JSON.stringify({ requested_at: requestId, kind: "no_reset", detail: "peer_declined" })}\n`);
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, error: "request_released" });
      writeFileSync(logPath, `${JSON.stringify({ requested_at: requestId, kind: "reset", detail: "cleared" })}\n`);
      expect(runAck(seatEnv, requestId)).toMatchObject({ status: 1, error: "request_closed" });
    } finally {
      rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("rh seats reset (#1972)", () => {
  let runs = 0;
  const ended = { ended: true, reason: "status", turn: 3, status: "idle" };
  const timeouts = { signalMs: 300, evidenceMs: 300, exitMs: 300, pollMs: 20 };
  type AckMode = "ok" | "none" | "wrong_request_id" | "wrong_requested_at" | "wrong_seat" | "wrong_repository" | "wrong_host" | "wrong_session_id" | "wrong_transcript" | "expired_ack" | "invalid_protocol" | "malformed_json" | "symlink" | "resumed_transcript_only";
  type AckStep = { mode: AckMode; clearPlanted?: boolean };
  type ResetInput = { path?: string; text?: string; sha256?: string; caller?: string; request?: boolean; fresh?: boolean; stale?: boolean; handoff?: boolean;
    resolveLaunch?: SeatResetOptions["resolveLaunch"]; relaunch?: SeatResetOptions["relaunch"]; before?: () => void;
    notify?: SeatResetNotify; action?: "compact" | "reset" | null; host?: "claude" | "pi" | "antigravity"; transcriptPath?: string | null };
  /**
   * A fake hc at the hc boundary: no real terminal is read or written. `/clear` and `/new` record the SessionStart reset
   * segment when `signal` is on, a relaunch line always records it, `/exit` ends claude when `exit` is on, and every resume
   * prompt invokes `rh seats ack-reset <request-id>` (when prompt number `>= evidenceFrom`, unless `answers[n]` overrides `mode`
   * to test missing, expired, mismatched, or transcript-only RESUMED scenarios).
   * `sendFail` refuses a send.
   */
  function withReset(fn: (f: { handoff: string; body: string; sha: (text: string) => string; state: (patch: Record<string, unknown>) => void;
    reset: (input?: ResetInput) => Promise<unknown>;
    resetCli: (args: string[], caller?: string) => SpawnSyncReturns<string>;
    noReset: (caller?: string, requestedAt?: string) => SpawnSyncReturns<string>;
    home: string; requestedAt: () => string; relaunchPath: () => string; sends: () => string[]; peerSends: () => string[]; calls: () => string[]; log: () => { kind: string; detail: string; notice: string; requested_at: string }[] }) => Promise<void>, seat: "advisor" | "orchestrator" = "advisor") {
    return async () => {
      const home = mkdtempSync(join(tmpdir(), "seats-reset-"));
      // The handoff path is fixed under /tmp; a repository id per run keeps the runs apart.
      const repository = String(9_000_000_000 + process.pid * 10 + (runs += 1));
      const dir = join("/tmp/repo-harness-seats", repository, seat);
      const handoff = join(dir, "handoff.md");
      try {
        mkdirSync(join(home, "bin"));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(home, "bin", "hc"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const [cmd, , ...rest] = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync("${home}/state.json", "utf8"));
fs.appendFileSync("${home}/calls.log", [cmd, ...rest].join(" ") + "\\n");
const out = value => process.stdout.write(JSON.stringify(value));
const session = (transcript, source = "clear") => {
  const host = st.host ?? "claude";
  if (st.hookRepoDir) {
    const payload = host === "antigravity"
      ? { cwd: st.hookRepoDir, conversationId: "no-transcript-conv", ...(transcript ? { transcriptPath: transcript } : {}) }
      : { cwd: st.hookRepoDir, session_id: "no-transcript-sess", source, ...(transcript ? { transcript_path: transcript } : {}) };
    const hookEnv = {
      ...process.env,
      HOME: ${JSON.stringify(home)},
      REPO_HARNESS_HOME: ${JSON.stringify(join(home, ".repo-harness"))},
      REPO_HARNESS_SEAT: ${JSON.stringify(seat)},
      REPO_HARNESS_SEAT_REPOSITORY: ${JSON.stringify(repository)},
      HOOK_HOST: host,
    };
    const res = spawnSync(process.execPath, [${JSON.stringify(HOOK_ENTRY)}, "SessionStart", "--route", "default"], {
      cwd: st.hookRepoDir,
      env: hookEnv,
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error("SessionStart hook failed: " + (res.stderr || res.stdout));
    return;
  }
  const now = new Date().toISOString();
  if (transcript !== null) {
    fs.writeFileSync("${dir}/session.json", JSON.stringify({ session_id: "s", transcript_path: transcript, source, started_at: now, ...(st.host ? { host: st.host } : {}) }));
  }
  const req = (() => { try { return JSON.parse(fs.readFileSync("${dir}/request.json", "utf8")); } catch { return null; } })();
  if (req && typeof req.requested_at === "string") {
    const startedPath = "${dir}/started-" + req.requested_at.replace(/\\D/gu, "") + ".json";
    fs.writeFileSync(startedPath, JSON.stringify({
      protocol: 1, request_id: req.requested_at, seat: ${JSON.stringify(seat)}, repository: ${JSON.stringify(repository)},
      host, source, session_id: "s", transcript_path: transcript, started_at: now,
    }));
  }
};
const writeTranscriptResumed = (transcript, promptText, host) => {
  if (!transcript) return;
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const write = entry => fs.appendFileSync(transcript, JSON.stringify(entry) + "\\n");
  if (host === "antigravity") {
    write({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", step_index: 0, content: promptText });
    write({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 1,
      tool_calls: [{ name: "run_command", args: { CommandLine: "hc send t2 RESUMED", WaitMsBeforeAsync: 1000 } }] });
    write({ type: "GENERIC", source: "MODEL", status: "DONE", step_index: 2,
      content: "Created At: 2026-11-23T16:08:20+08:00\\nCompleted At: 2026-11-23T16:08:21+08:00\\nCommand exited with code 0.\\n\\nCommand output:\\n" });
  } else if (host === "pi") {
    write({ type: "message", id: "u1", parentId: null, timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: promptText }] } });
    write({ type: "message", id: "a1", parentId: "u1", timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "hc send t2 RESUMED" } }] } });
    write({ type: "message", id: "r1", parentId: "a1", timestamp: new Date().toISOString(),
      message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "" }], isError: false } });
  } else {
    write({ type: "user", message: { role: "user", content: promptText } });
    write({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "hc send t2 RESUMED" } }] } });
    write({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", is_error: false, content: "" }] } });
  }
};
const ackFromPrompt = (promptText, step = { mode: "ok" }) => {
  const match = /\`rh seats ack-reset ([^\`\\s]+)\`/u.exec(promptText);
  if (!match) return;
  const requestId = match[1];
  const mode = step.mode ?? "ok";
  if (mode === "none") return;
  const startedPath = "${dir}/started-" + requestId.replace(/\\D/gu, "") + ".json";
  const started = JSON.parse(fs.readFileSync(startedPath, "utf8"));
  if (mode === "resumed_transcript_only") {
    writeTranscriptResumed(started.transcript_path ?? "${home}/resumed-only.jsonl", promptText, started.host);
    return;
  }
  if (mode === "ok") {
    const ackPath = "${dir}/ack-" + requestId.replace(/\\D/gu, "") + ".json";
    if (step.clearPlanted) fs.rmSync(ackPath, { force: true });
    const res = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "seats", "ack-reset", requestId, "--json"], {
      env: { ...process.env, HOME: ${JSON.stringify(home)}, REPO_HARNESS_HOME: ${JSON.stringify(join(home, ".repo-harness"))},
        REPO_HARNESS_SEAT: ${JSON.stringify(seat)}, REPO_HARNESS_SEAT_REPOSITORY: ${JSON.stringify(repository)} },
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error("ack-reset failed: " + (res.stderr || res.stdout));
    return;
  }
  const ackPath = "${dir}/ack-" + requestId.replace(/\\D/gu, "") + ".json";
  if (mode === "symlink") {
    const target = "${home}/ack-symlink-target.json";
    fs.writeFileSync(target, "{}");
    try { fs.unlinkSync(ackPath); } catch {}
    fs.symlinkSync(target, ackPath);
    return;
  }
  if (mode === "malformed_json") {
    fs.writeFileSync(ackPath, "{bad json");
    return;
  }
  const record = {
    protocol: mode === "invalid_protocol" ? 2 : 1,
    request_id: mode === "wrong_request_id" ? "2020-01-01T00:00:00.000Z" : requestId,
    requested_at: mode === "wrong_requested_at" ? "2020-01-01T00:00:00.000Z" : requestId,
    seat: mode === "wrong_seat" ? (${JSON.stringify(seat)} === "advisor" ? "orchestrator" : "advisor") : ${JSON.stringify(seat)},
    repository: mode === "wrong_repository" ? "999999" : ${JSON.stringify(repository)},
    host: mode === "wrong_host" ? (started.host === "claude" ? "pi" : "claude") : started.host,
    session_id: mode === "wrong_session_id" ? "other-session" : started.session_id,
    transcript_path: mode === "wrong_transcript" ? "${home}/other.jsonl" : started.transcript_path,
    acked_at: mode === "expired_ack" ? new Date(Date.now() - ${SEAT_RESET_REQUEST_TTL_MS} - 5000).toISOString() : new Date().toISOString(),
  };
  fs.writeFileSync(ackPath, JSON.stringify(record) + "\\n");
};
if (cmd === "ls") out({ terminals: st.terminals });
if (cmd === "get") {
  const peer = rest.at(-1) === "t2";
  const state = peer ? "live" : st.requesterState ?? "live";
  if (!peer && st.exited && Array.isArray(st.exitSequence) && st.exitSequence.length > 0) {
    st.foreground = st.exitSequence.length > 1 ? st.exitSequence.shift() : st.exitSequence[0];
  }
  const fg = state === "finished" ? null : typeof st.foreground === "object" && st.foreground !== null
    ? { cwd: "/", ...st.foreground }
    : { pid: st.foreground === "zsh" ? st.pid ?? 1 : 2, name: st.foreground, argv: [st.foreground === "node" ? "pi" : st.foreground], cwd: "/" };
  out({ address: rest.at(-1), state, labels: peer ? st.callerLabels : { "repo-harness.seat": "${seat}", "repo-harness.repository": "${repository}" },
    turn: st.turn ?? 3, cwd: st.cwd, pid: st.pid ?? 1, status: st.status, foreground: fg });
}
// wait is one result, or a sequence: the last result answers every later call.
// Wait number waitDelayAt (from 1) answers after waitDelayMs, as a message that arrives late does.
if (cmd === "wait") {
  st.waits = (st.waits ?? 0) + 1;
  if (st.waitDelayAt === st.waits) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.waitDelayMs);
  out(Array.isArray(st.wait) ? (st.wait.length > 1 ? st.wait.shift() : st.wait[0]) : st.wait);
}
// As the real hc: keys arrive as typed input; send wraps its text in an envelope, so a sent slash command is chat text.
if (cmd === "keys") {
  const line = rest.slice(2).filter(key => key !== "enter").map(key => (key === "space" ? " " : key)).join("");
  if ((line === "/clear" || line === "/new") && st.signal) session(st.noTranscript ? null : "${home}/cleared.jsonl");
  if ((line === "/clear" || line === "/new") && st.untrackOnClear) st.status = null;
  if (line === "/exit" || line === "/quit") {
    if (!fs.readdirSync("${dir}").some(name => name.startsWith("claim-"))) process.exit(1);
    if (st.exit) {
      st.exited = true;
      if (!Array.isArray(st.exitSequence) || st.exitSequence.length === 0) st.foreground = st.exitForeground ?? "zsh";
    }
  }
  if (line.startsWith("sh ")) {
    if (typeof st.foreground === "object" && st.foreground !== null && Array.isArray(st.foreground.argv) && st.foreground.argv.includes("-lic")) process.exit(1);
    if (st.destinationHost) st.host = st.destinationHost;
    st.exited = false;
    st.foreground = st.host === "antigravity" ? "agy" : st.host === "pi" ? "pi" : "claude";
    if (st.host === "antigravity") {
      st.status = { state: "idle", app: "antigravity" };
      const scriptPath = line.slice("sh ".length);
      if (st.runRelaunchScript) {
        const run = spawnSync("/bin/sh", [scriptPath], { env: process.env });
        if (run.status !== 0) process.exit(run.status ?? 1);
      } else {
        const text = fs.readFileSync(scriptPath, "utf8");
        const marker = " -i '";
        const start = text.indexOf(marker);
        const end = text.lastIndexOf("'");
        const initialPrompt = start !== -1 && end > start
          ? text.slice(start + marker.length, end).split("'" + String.fromCharCode(92) + "''").join("'")
          : null;
        if (initialPrompt !== null && st.agyNoSignal !== true) {
          const transcript = st.noTranscript ? null : "${home}/.gemini/antigravity-cli/brain/s/.system_generated/logs/transcript_full.jsonl";
          session(transcript, "startup");
          ackFromPrompt(initialPrompt, st.answers[0] ?? { mode: "ok" });
        }
      }
    } else session(st.noTranscript ? null : "${home}/relaunched-" + (st.relaunchCount = (st.relaunchCount ?? 0) + 1) + ".jsonl", "startup");
  }
  out({ status: null, turn: 4 });
}
if (cmd === "send" && st.sendFail) { process.stderr.write(JSON.stringify({ error: { kind: "blocked", message: "blocked" } })); process.exit(9); }
if (cmd === "send") {
  const target = rest[rest.length - 2];
  const text = rest[rest.length - 1];
  if (target === "t5" && text.startsWith("You are")) {
    st.prompts += 1;
    const step = st.answers[st.prompts - 1] ?? { mode: st.prompts >= st.evidenceFrom ? "ok" : "none" };
    ackFromPrompt(text, step);
  }
  out({ started: null, turn: 4 });
}
fs.writeFileSync("${home}/state.json", JSON.stringify(st));
`);
        chmodSync(join(home, "bin", "hc"), 0o755);
        const callerLabels = { "repo-harness.seat": seat === "advisor" ? "orchestrator" : "advisor", "repo-harness.repository": repository };
        let current: Record<string, unknown> = { callerLabels, terminals: [{ address: "t5", state: "live" }], cwd: home, status: { state: "done", app: "claude-code" }, wait: ended, signal: true, exit: true, foreground: "claude", prompts: 0, evidenceFrom: 1, answers: [] as AckStep[] };
        const state = (patch: Record<string, unknown>) => { current = { ...current, ...patch }; writeFileSync(join(home, "state.json"), JSON.stringify(current)); };
        state({});
        writeFileSync(join(home, "calls.log"), "");
        const body = HANDOFF_SECTIONS.map(section => `## ${section}\n\nstate\n`).join("\n");
        const sha = (text: string) => createHash("sha256").update(text).digest("hex");
        const { HERDR_ENV: _nested, ...base } = process.env;
        const seatEnv = (caller: string) => ({ ...base, ...registryEnv(home), HC_TERMINAL_ID: caller, REPO_HARNESS_SEAT: caller === "t5" ? seat : callerLabels["repo-harness.seat"],
          REPO_HARNESS_SEAT_REPOSITORY: repository, PATH: `${join(home, "bin")}:/bin:/usr/bin` });
        const resetCli = (args: string[], caller = "t2") =>
          spawnSync(process.execPath, [CLI, "seats", "reset", ...args], { env: seatEnv(caller), encoding: "utf8" });
        const noReset = (caller = "t2", expectedRequestedAt?: string) => {
          const args = [seat, "--no-reset"];
          if (expectedRequestedAt !== undefined) args.push("--requested-at", expectedRequestedAt);
          return resetCli(args, caller);
        };
        let requestedAt = Date.now() - 60_000;
        const reset = async (input: ResetInput = {}) => {
          if (input.fresh) requestedAt += 1;
          const text = input.text ?? body;
          writeFileSync(handoff, text);
          if (input.handoff === false) rmSync(handoff);
          if (input.stale === true) utimesSync(handoff, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
          rmSync(join(dir, "request.json"), { force: true });
          const reqTranscript = input.transcriptPath === undefined ? join(home, "old.jsonl") : input.transcriptPath;
          if (input.request !== false) writeFileSync(join(dir, "request.json"), JSON.stringify({ requested_at: new Date(requestedAt).toISOString(),
            ...(reqTranscript === null ? {} : { transcript_path: reqTranscript }), transcript_bytes: seatResetTranscriptBytes("claude"),
            // null writes a request without an action; "compact" writes an older compact request.
            ...(input.action === null ? {} : { action: input.action ?? "reset" }), ...(input.host === undefined ? {} : { host: input.host }) }));
          const host = input.host ?? (current.host === "pi" ? "pi" : "claude");
          if (!existsSync(join(dir, "session.json")) && reqTranscript !== null) {
            recordSeatSession({ seat, repository }, { host, sessionId: "old", transcriptPath: reqTranscript,
              source: "startup", model: null, effort: null }, new Date(0));
          }
          input.before?.();
          const runtime = host === "antigravity" ? "agy" : host;
          try {
            return await runSeatReset(input.path ?? handoff, input.sha256 ?? sha(text), {
              env: seatEnv(input.caller ?? "t2"),
              timeouts, notify: input.notify,
              resolveLaunch: input.resolveLaunch ?? (() => ({ runtime, model: async () => ({ model: "fable", effort: "high", modeKnown: true }) })),
              relaunch: input.relaunch ?? (async () => ({ argv: ["/bin/sh", "-c", `exec ${runtime}`, "x y"], runtime, model: "fable", effort: "high", modeKnown: true })),
            });
          } catch (error) {
            return { error: (error as SeatResetError).code, outcome: (error as SeatResetError).outcome };
          }
        };
        const calls = () => readFileSync(join(home, "calls.log"), "utf8").split("\n").filter(line => /^(wait|send|keys) /u.test(line));
        // What reached the requester, in order: a sent text, or a typed line.
        const sends = () => calls().filter(line => !line.startsWith("wait ") && !line.startsWith("send -- t2 ")).map(line => (line.startsWith("send ") ? line.slice("send -- t5 ".length)
          : line.slice("keys -- t5 ".length).split(" ").filter(key => key !== "enter").map(key => (key === "space" ? " " : key)).join("")));
        const peerSends = () => calls().filter(line => line.startsWith("send -- t2 ")).map(line => line.slice("send -- t2 ".length));
        const log = () => existsSync(join(dir, "reset-log.jsonl"))
          ? readFileSync(join(dir, "reset-log.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
        const currentRequestedAt = () => new Date(requestedAt).toISOString();
        const relaunchPath = () => seatResetRelaunchPath({ seat, repository }, currentRequestedAt());
        await fn({ home, handoff, body, sha, state, reset, resetCli, noReset, sends, peerSends, calls, log, relaunchPath, requestedAt: currentRequestedAt });
      } finally {
        chmodSync(dir, 0o700);
        rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    };
  }
  const prompt = (handoff: string, requestedAt: string, seat = "advisor") => seatResumePrompt(handoffIdentity(handoff) ?? { seat: seat as "advisor" | "orchestrator", repository: "1" }, requestedAt);
  const agyStatus = { state: "done", app: "antigravity" };

  test.each(["agy", "pi", "codex"] as const)("a cross-runtime destination of %s has no pre-exit startup authority", runtime => withReset(async ({ handoff, reset, sends, log, relaunchPath }) => {
    const model = () => { throw new Error("Unexpected model probe"); };
    let preparations = 0;
    const relaunch = () => { preparations++; throw new Error("Unexpected destination probe"); };
    expect(await reset({ resolveLaunch: () => ({ runtime, model }), relaunch })).toEqual({
      error: "seat_reset_destination_unavailable", outcome: "nothing_sent",
    });
    expect(preparations).toBe(0);
    expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: `${runtime} provides no pre-exit SessionStart readiness evidence` });
    expect(sends()).toEqual([]);
    expect(existsSync(relaunchPath())).toBe(false);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
  })());

  test.each([false, true])("an agy relaunch refuses a runtime change during preparation (launch failed: %s)", launchFailed => withReset(async ({ reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    let runtime: "agy" | "pi" = "agy";
    const resolveLaunch = () => ({ runtime, model: async () => ({ model: null, effort: null, modeKnown: true }) });
    const relaunch = async (): Promise<SeatRelaunch> => {
      runtime = "pi";
      if (launchFailed) throw new Error("The launch executable is unavailable.");
      return { argv: ["agy"], runtime: "agy", model: null, effort: null, modeKnown: true };
    };
    expect(await reset({ host: "antigravity", resolveLaunch, relaunch })).toEqual({ error: "seat_reset_runtime_changed", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
  })());

  test("a Pi runtime change during a failed quota check refuses /new", withReset(async ({ home, handoff, reset, state, sends, log }) => {
    const identity = { seat: "advisor", repository: basename(dirname(dirname(handoff))) } as const;
    recordSeatSession(identity, { host: "pi", sessionId: "old", transcriptPath: join(home, "old.jsonl"), source: "startup",
      model: "old", effort: null }, new Date(0));
    state({ foreground: "pi", host: "pi" });
    let runtime: "pi" | "agy" = "pi";
    const resolveLaunch = () => ({ runtime, model: async () => {
      runtime = "agy";
      throw new Error("The seat account is exhausted.");
    } });
    expect(await reset({ host: "pi", resolveLaunch })).toEqual({ error: "seat_reset_runtime_changed", outcome: "nothing_sent" });
    expect(log().map(({ kind }) => kind)).toEqual(["model_check_failed", "seat_reset_runtime_changed"]);
    expect(sends()).toEqual([]);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
  }));

  test("a cross-runtime reset without an hc checkout cannot prepare a destination", withReset(async ({ reset, state, sends, log }) => {
    state({ cwd: null, foreground: "pi", host: "pi" });
    const resolveLaunch = () => ({ runtime: "claude" as const, model: async () => { throw new Error("Unexpected model probe"); } });
    expect(await reset({ host: "pi", resolveLaunch })).toEqual({ error: "seat_reset_destination_unavailable", outcome: "nothing_sent" });
    expect(log().at(-1)?.detail).toContain("hc did not report the launch directory");
    expect(sends()).toEqual([]);
  }));

  test("overlapping agy preparations keep each claimed request's relaunch script separate", withReset(async ({ handoff, reset, state, sends, relaunchPath, requestedAt }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const olderEntered = Promise.withResolvers<void>();
    const newerEntered = Promise.withResolvers<void>();
    const older = Promise.withResolvers<SeatRelaunch>();
    const newer = Promise.withResolvers<SeatRelaunch>();
    const oldRequestedAt = requestedAt();
    const oldScript = relaunchPath();
    const first = reset({ host: "antigravity", relaunch: () => {
      olderEntered.resolve();
      return older.promise;
    } });
    await Promise.race([olderEntered.promise, first.then(result => { throw new Error(`Older run stopped before preparation: ${JSON.stringify(result)}`); })]);
    const second = reset({ host: "antigravity", fresh: true, relaunch: () => {
      newerEntered.resolve();
      return newer.promise;
    } });
    await Promise.race([newerEntered.promise, second.then(result => { throw new Error(`Newer run stopped before preparation: ${JSON.stringify(result)}`); })]);
    const newRequestedAt = requestedAt();
    const newScript = relaunchPath();
    const plan = { runtime: "agy", model: null, effort: null, modeKnown: true } as const;
    newer.resolve({ ...plan, argv: ["agy", "--model", "new"] });
    expect(await second).toMatchObject({ relaunched: true });
    older.resolve({ ...plan, argv: ["agy", "--model", "old"] });
    expect(await first).toEqual({ error: "request_closed", outcome: "nothing_sent" });
    expect(sends()).toEqual(["/exit", `sh ${newScript}`]);
    expect(readFileSync(newScript, "utf8")).toBe(`exec agy --model new -i '${prompt(handoff, newRequestedAt)}'\n`);
    expect(readFileSync(oldScript, "utf8")).toBe(`exec agy --model old -i '${prompt(handoff, oldRequestedAt)}'\n`);
  }));

  test("an agy requester stays running when agy is unavailable on the launch PATH", withReset(async ({ home, reset, state, sends, log }) => {
    mkdirSync(join(home, ".repo-harness"));
    writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
      agents: { enabled: ["antigravity"], uses: { review: [] } },
      seats: { ...DEFAULT_SEATS_CONFIG, advisor: AGY_ADVISOR },
    }));
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const env = { ...registryEnv(home), PATH: join(home, "bin") };
    const relaunch: SeatResetOptions["relaunch"] = (identity, cwd, crossRuntime) => seatResetLaunch(identity, env, cwd, crossRuntime);
    expect(await reset({ host: "antigravity", resolveLaunch: identity => seatResetTarget(identity, env), relaunch })).toEqual({
      error: "seat_reset_destination_unavailable", outcome: "nothing_sent",
    });
    expect(sends()).toEqual([]);
    expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: expect.stringContaining("Install agy before launching") });
  }));

  test("an agy relaunch refuses when its SessionStart record is missing", withReset(async ({ handoff, reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const before = () => rmSync(join(dirname(handoff), "session.json"));
    expect(await reset({ host: "antigravity", before })).toEqual({ error: "seat_reset_session_unconfirmed", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
  }));

  test.each([["antigravity", "agy"], ["claude", "claude"], ["pi", "pi"]] as const)(
    "a new session during %s launch preparation prevents direct relaunch keys", (host, runtime) => withReset(async ({ home, handoff, reset, state, sends }) => {
      const identity = { seat: "advisor", repository: basename(dirname(dirname(handoff))) } as const;
      const session = { sessionId: "s", host, transcriptPath: join(home, "old.jsonl"), source: "startup", model: "old", effort: null } as const;
      recordSeatSession(identity, session, new Date(0));
      state({ foreground: runtime, host });
      const relaunch = async () => {
        recordSeatSession(identity, { ...session, sessionId: "new", transcriptPath: join(home, "new.jsonl") }, new Date());
        return { argv: [runtime], runtime, model: "new", effort: null, modeKnown: true };
      };
      expect(await reset({ host, relaunch })).toEqual({ error: "request_closed", outcome: "no_reset" });
      expect(sends()).toEqual([expect.stringMatching(/^NO-RESET: a session segment started/u)]);
    })());

  test("an agy relaunch refuses a handoff rewritten during destination preparation", withReset(async ({ handoff, reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const relaunch = async (): Promise<SeatRelaunch> => {
      expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(true);
      writeFileSync(handoff, "## Changed after validation\n");
      return { argv: ["agy"], runtime: "agy", model: null, effort: null, modeKnown: true };
    };
    expect(await reset({ host: "antigravity", relaunch })).toEqual({ error: "handoff_sha256_mismatch", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
  }));

  test("a requester that exits during launch preparation is reported as exited", withReset(async ({ reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const relaunch = async (): Promise<SeatRelaunch> => {
      state({ requesterState: "finished", status: null });
      return { argv: ["agy"], runtime: "agy", model: null, effort: null, modeKnown: true };
    };
    expect(await reset({ host: "antigravity", relaunch })).toEqual({ error: "requester_exited", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
  }));

  test("an agy request can retry after a blocked turn refuses the exit command", withReset(async ({ handoff, reset, state, sends, relaunchPath, requestedAt }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus, wait: { ...ended, status: "blocked" } });
    expect(await reset({ host: "antigravity" })).toEqual({ error: "requester_busy", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
    state({ wait: ended });
    expect(await reset({ host: "antigravity" })).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    expect(sends()).toEqual(["/exit", `sh ${relaunchPath()}`]);
    expect(readFileSync(relaunchPath(), "utf8")).toContain(`-i '${prompt(handoff, requestedAt())}'`);
    expect(await reset({ host: "antigravity" })).toEqual({ error: "already_claimed", outcome: "nothing_sent" });
  }));

  test.each([
    ["claude", { turn: ended.turn + 1 }],
    ["pi", { status: { state: "blocked", app: "pi" } }],
  ] as const)("an in-process %s reset rechecks the requester after model resolution", (host, change) => withReset(async ({ home, handoff, reset, state, calls, sends }) => {
    const identity = { seat: "advisor", repository: basename(dirname(dirname(handoff))) } as const;
    recordSeatSession(identity, { sessionId: "s", host, transcriptPath: join(home, "old.jsonl"), source: "startup", model: "same", effort: null }, new Date(0));
    state({ foreground: host, host });
    const resolveLaunch = () => ({ runtime: host, model: async () => {
      state(change);
      return { model: "same", effort: null, modeKnown: true };
    } });
    expect(await reset({ host, resolveLaunch })).toEqual({ error: "requester_busy", outcome: "nothing_sent" });
    expect(calls()).toHaveLength(1);
    expect(sends()).toEqual([]);
  })());

  test("an agy orchestrator relaunches in the same pane, verifies durable ack, and notifies peer itself", withReset(async ({ handoff, reset, state, sends, peerSends, log, relaunchPath, requestedAt }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    expect(await reset({ host: "antigravity" })).toEqual({ requester: "t5", seat: "orchestrator", relaunched: true, logErrors: [] });
    expect(sends()).toEqual(["/exit", `sh ${relaunchPath()}`]);
    expect(peerSends()).toEqual([`RESUMED orchestrator ${requestedAt()}`]);
    expect(readFileSync(relaunchPath(), "utf8")).toContain(`-i '${prompt(handoff, requestedAt(), "orchestrator")}'`);
    expect(log()[0]).toMatchObject({ kind: "reset", detail: "relaunched" });
    const identity = handoffIdentity(handoff)!;
    expect(readSeatResetAck(identity, requestedAt())).toMatchObject({
      protocol: 1,
      request_id: requestedAt(),
      requested_at: requestedAt(),
      seat: "orchestrator",
      repository: identity.repository,
    });
  }, "orchestrator"));

  test("an agy reset refuses an untracked requester and missing or stale handoffs without typing or retaining a claim", withReset(async ({ reset, state, handoff, calls }) => {
    state({ foreground: "agy", status: null });
    expect(await reset({ host: "antigravity" })).toEqual({ error: "requester_status_untracked", outcome: "nothing_sent" });
    expect(calls()).toEqual([]);
    state({ status: agyStatus });
    expect(await reset({ host: "antigravity", handoff: false })).toEqual({ error: "handoff_missing", outcome: "rewrite_requested" });
    expect(await reset({ host: "antigravity", stale: true })).toEqual({ error: "handoff_stale", outcome: "rewrite_requested" });
    expect(calls().every(line => line.startsWith("send "))).toBe(true);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
  }));

  test("an agy reset does not type a command into a different foreground process", withReset(async ({ reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const relaunch = async (): Promise<SeatRelaunch> => {
      state({ foreground: "claude" });
      return { argv: ["agy"], runtime: "agy", model: null, effort: null, modeKnown: true };
    };
    expect(await reset({ host: "antigravity", relaunch })).toEqual({ error: "seat_reset_runtime_unsupported", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
    state({ foreground: "agy", exitForeground: "helper" });
    expect(await reset({ host: "antigravity" })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect(sends()).toEqual(["/exit"]);
  }));

  test("a nested login shell from rh seats launch is treated as shell-ready after exit (#3480)", withReset(async ({ home, handoff, reset, state, sends, log, relaunchPath }) => {
    const identity = { seat: "advisor", repository: basename(dirname(dirname(handoff))) } as const;
    // Observed #3416 shape: outer tab.new shell PID 32782 -> inner seatLoginShell PID 32865 -> agy PID 32927.
    state({
      pid: 32782,
      foreground: { pid: 32927, name: "agy", argv: ["/Users/chris/.local/bin/agy", "--mode", "accept-edits"] },
      host: "antigravity",
      status: agyStatus,
      exitSequence: [
        { pid: 32865, name: "zsh", argv: ["/bin/zsh", "-lic", '"$@"; result=$?; [ ! -t 0 ] || exec "$0" -li; exit "$result"', "/bin/zsh"] },
        { pid: 32865, name: "zsh", argv: ["/bin/zsh", "-li"] },
      ],
    });
    expect(await reset({ host: "antigravity" })).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    expect(sends()).toEqual(["/exit", `sh ${relaunchPath()}`]);
    expect(log().at(-1)).toMatchObject({ kind: "reset", detail: "relaunched" });

    // A non-interactive child shell running a command is not a waiting shell.
    state({
      pid: 32782,
      foreground: { pid: 32927, name: "agy", argv: ["/Users/chris/.local/bin/agy", "--mode", "accept-edits"] },
      host: "antigravity",
      status: agyStatus,
      exitSequence: [],
      exitForeground: { pid: 32865, name: "zsh", argv: ["/bin/zsh", "-c", "sleep 10"] },
    });
    const before = () => recordSeatSession(identity, { host: "antigravity", sessionId: "old", transcriptPath: join(home, "old.jsonl"), source: "startup", model: null, effort: null }, new Date(0));
    expect(await reset({ host: "antigravity", fresh: true, before })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect(sends().slice(-1)).toEqual(["/exit"]);
    expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: "agy_did_not_exit" });
  }));

  test("an agy 1.5.16 relaunch passes -i <prompt> to trigger lazy SessionStart and verifies ack-reset without transcript (#3480)", withReset(async ({ home, handoff, reset, state, sends, peerSends, log, relaunchPath, requestedAt }) => {
    const dir = dirname(handoff);
    const identity = { seat: "advisor", repository: basename(dirname(dir)) } as const;
    const fakeAgy = join(home, "bin", "agy-fake");
    const observedArgvPath = join(home, "observed-agy-argv.json");
    writeFileSync(fakeAgy, `#!${process.execPath}
const fs = require("fs");
const { spawnSync } = require("child_process");
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(observedArgvPath)}, JSON.stringify(argv));
const flag = argv.indexOf("-i");
if (flag === -1 || argv[flag + 1] === undefined) process.exit(0);
const promptText = argv[flag + 1];
const match = /\`rh seats ack-reset ([^\`\\s]+)\`/u.exec(promptText);
if (!match) throw new Error("missing ack-reset in prompt: " + promptText);
const requestId = match[1];
fs.writeFileSync(${JSON.stringify(join(dir, "started-")) } + requestId.replace(/\\D/gu, "") + ".json", JSON.stringify({
  protocol: 1, request_id: requestId, seat: ${JSON.stringify(identity.seat)}, repository: ${JSON.stringify(identity.repository)},
  host: "antigravity", source: "startup", session_id: "new-session", transcript_path: null, started_at: new Date().toISOString(),
}));
const res = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "seats", "ack-reset", requestId, "--json"], {
  env: { ...process.env, HOME: ${JSON.stringify(home)}, REPO_HARNESS_HOME: ${JSON.stringify(join(home, ".repo-harness"))},
    REPO_HARNESS_SEAT: ${JSON.stringify(identity.seat)}, REPO_HARNESS_SEAT_REPOSITORY: ${JSON.stringify(identity.repository)} },
  encoding: "utf8",
});
if (res.status !== 0) throw new Error(res.stderr || res.stdout);
`, { mode: 0o755 });
    state({ foreground: "agy", host: "antigravity", status: agyStatus, runRelaunchScript: true });
    const relaunch: SeatResetOptions["relaunch"] = async () => ({
      argv: [fakeAgy, "--mode", "accept-edits"], runtime: "agy", model: "gemini-4-neon-high", effort: null, modeKnown: true,
    });
    expect(await reset({ host: "antigravity", relaunch })).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    const expectedPrompt = prompt(handoff, requestedAt());
    expect(JSON.parse(readFileSync(observedArgvPath, "utf8"))).toEqual(["--mode", "accept-edits", "-i", expectedPrompt]);
    expect(sends()).toEqual(["/exit", `sh ${relaunchPath()}`]);
    expect(peerSends()).toEqual([`RESUMED advisor ${requestedAt()}`]);
    expect(log().at(-1)).toMatchObject({ kind: "reset", detail: "relaunched", session_id: "new-session" });
    expect(readSeatResetAck(identity, requestedAt())).toMatchObject({
      protocol: 1,
      request_id: requestedAt(),
      requested_at: requestedAt(),
      seat: "advisor",
      repository: identity.repository,
      host: "antigravity",
      session_id: "new-session",
      transcript_path: null,
    });

    // If agy still fails to emit SessionStart, relaunch reports no_signal.
    state({ foreground: "agy", host: "antigravity", status: agyStatus, runRelaunchScript: false, agyNoSignal: true });
    const before = () => recordSeatSession(identity, { host: "antigravity", sessionId: "old", transcriptPath: join(home, "old.jsonl"), source: "startup", model: null, effort: null }, new Date(0));
    expect(await reset({ host: "antigravity", fresh: true, before })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: "no_signal" });
  }));

  test.each([
    "none",
    "wrong_request_id",
    "wrong_requested_at",
    "wrong_seat",
    "wrong_repository",
    "wrong_host",
    "wrong_session_id",
    "wrong_transcript",
    "expired_ack",
    "invalid_protocol",
    "malformed_json",
    "symlink",
    "resumed_transcript_only",
  ] as const)(
    "an agy reset rejects missing, unverified, expired, or transcript-only ack (%s)", mode => withReset(async ({ reset, state, peerSends, log }) => {
      state({ foreground: "agy", host: "antigravity", status: agyStatus, answers: [{ mode }] });
      expect(await reset({ host: "antigravity" })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
      expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: "no_evidence" });
      expect(peerSends()).toEqual([]);
    })());

  test.each(["claude", "pi", "antigravity"] as const)(
    "%s seat completes reset via real SessionStart hook + ack-reset with no transcript file present (#4048)", host => withReset(async ({ home, handoff, reset, state, peerSends, log, requestedAt }) => {
      const dir = dirname(handoff);
      const identity = handoffIdentity(handoff)!;
      const repoDir = join(home, "repo");
      mkdirSync(join(repoDir, ".ai/harness"), { recursive: true });
      writeFileSync(join(repoDir, ".ai/harness/workflow-contract.json"), "{}\n");
      git(repoDir, "init", "-q");
      const foreground = host === "antigravity" ? "agy" : host;
      const status = host === "antigravity" ? agyStatus : { state: "done", app: host === "pi" ? "pi" : "claude-code" };
      // Real SessionStart hook (hook-entry.ts) records started-<ts>.json without any transcript_path or transcript file on disk.
      state({ foreground, host, status, noTranscript: true, hookRepoDir: repoDir, answers: [{ mode: "ok" }] });
      const runtime = host === "antigravity" ? "agy" : host;
      expect(await reset({
        host,
        transcriptPath: null,
        relaunch: async () => ({ argv: ["/bin/sh", "-c", `exec ${runtime}`, "x y"], runtime, model: "fable", effort: "high", modeKnown: true }),
      })).toEqual({ requester: "t5", seat: "advisor", relaunched: host === "antigravity", logErrors: [] });
      expect(existsSync(join(dir, "session.json"))).toBe(false);
      expect(readSeatResetSessionStarted(identity, requestedAt())).toMatchObject({
        protocol: 1,
        request_id: requestedAt(),
        seat: "advisor",
        repository: identity.repository,
        host,
        transcript_path: null,
      });
      expect(readSeatResetAck(identity, requestedAt())).toMatchObject({
        protocol: 1,
        request_id: requestedAt(),
        seat: "advisor",
        repository: identity.repository,
        host,
        transcript_path: null,
      });
      expect(log().at(-1)).toMatchObject({ kind: "reset", detail: host === "antigravity" ? "relaunched" : "cleared" });
      expect(peerSends()).toEqual([`RESUMED advisor ${requestedAt()}`]);
    })());

  test.each(["claude", "pi"] as const)(
    "a %s transcript containing hc send <peer> RESUMED with no ack does not complete reset (#4048)", host => withReset(async ({ reset, state, peerSends, log }) => {
      state({
        foreground: host,
        host,
        status: { state: "done", app: host === "pi" ? "pi" : "claude-code" },
        answers: Array.from({ length: 5 }, () => ({ mode: "resumed_transcript_only" as const })),
      });
      expect(await reset({ host })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
      expect(log().filter(entry => entry.kind === "resume").map(entry => entry.detail)).toEqual(Array(4).fill("no_evidence"));
      expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: "no_evidence" });
      expect(peerSends()).toEqual([]);
    })());

  test.each([["advisor", "antigravity-cli"], ["orchestrator", "antigravity"], ["orchestrator", "antigravity-ide"]] as const)(
    "a %s handoff reads the %s transcript and records a relaunch", (seat, surface) => withReset(async ({ home, handoff }) => {
      const directory = dirname(handoff);
      const repository = basename(dirname(directory));
      const identity = { seat, repository };
      const env = { HOME: home, REPO_HARNESS_SEAT: seat, REPO_HARNESS_SEAT_REPOSITORY: repository };
      const transcript = join(home, ".gemini", surface, "brain/test/.system_generated/logs/transcript.jsonl");
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, `${JSON.stringify({ type: "USER_INPUT", content: "below bound, no tokens" })}\n`);
      const session = { host: "antigravity", transcriptPath: transcript, source: "startup", model: null, effort: null } as const;
      recordSeatSession(identity, { ...session, sessionId: null }, new Date(0));
      expect(() => seatHandoff(env)).toThrow(expect.objectContaining({ code: "seat_context_unknown" }));
      const request = join(directory, "request.json");
      expect(existsSync(request)).toBe(false);
      recordSeatSession(identity, { ...session, sessionId: "test" }, new Date(0));
      expect(seatHandoff(env)).toBe(seatResetSteps(identity, "antigravity"));
      const parsed = JSON.parse(readFileSync(request, "utf8"));
      expect(parsed).toMatchObject({ host: "antigravity", action: "reset", transcript_path: transcript, transcript_bytes: statSync(transcript).size });
      expect("context_tokens" in parsed).toBe(false);
    }, seat)());

  test("a Pi advisor with foreground name node and argv[0] pi resets with /new and relaunches with /quit", withReset(async ({ home, handoff, reset, state, calls, sends, log, relaunchPath, requestedAt }) => {
    const directory = dirname(handoff);
    state({ foreground: 'node', host: 'pi', status: { state: 'done', app: 'pi' } });
    const before = () => {
      const request = join(directory, 'request.json');
      writeFileSync(request, JSON.stringify({ ...JSON.parse(readFileSync(request, 'utf8')), host: 'pi' }));
      writeFileSync(join(directory, 'session.json'), JSON.stringify({ host: 'pi', session_id: 's-pi',
        transcript_path: join(home, 'old.jsonl'), source: 'startup', started_at: new Date(Date.now() - 120_000).toISOString() }));
    };
    expect(await reset({ before })).toEqual({ requester: 't5', seat: 'advisor', relaunched: false, logErrors: [] });
    expect(calls()).toEqual(['wait --timeout 600 -- t5', 'keys -- t5 / n e w enter', `send -- t5 ${prompt(handoff, requestedAt())}`, `send -- t2 RESUMED advisor ${requestedAt()}`]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([['reset', 'cleared']]);

    state({ signal: false });
    expect(await reset({ before, fresh: true })).toEqual({ requester: 't5', seat: 'advisor', relaunched: true, logErrors: [] });
    const script = relaunchPath();
    expect(sends().slice(-7)).toEqual([...Array(4).fill('/new'), '/quit', `sh ${script}`, prompt(handoff, requestedAt())]);
    expect(log().at(-1)).toMatchObject({ kind: 'reset', detail: 'relaunched' });
  }));

  test("a check that finds no request, no requester or a busy requester sends nothing and logs the failure", withReset(async ({ reset, state, sends, log }) => {
    const rows = [
      [{ path: "/tmp/repo-harness-seats/x/advisor/handoff.md" }, "handoff_path_invalid"],
      [{ request: false }, "request_missing"],
      [{ caller: "t5" }, "caller_unknown"],
      [{}, "requester_not_found", { terminals: [] }],
      [{}, "requester_busy", { wait: { ...ended, ended: false, reason: "timeout" } }],
      [{}, "requester_busy", { wait: [{ ...ended, ended: false, reason: "message" }, { ...ended, ended: false, reason: "timeout" }] }],
    ] as const;
    const results = [];
    for (const [input, , patch] of rows) {
      state({ terminals: [{ address: "t5", state: "live" }], wait: ended, ...patch });
      results.push(await reset(input));
    }
    expect([results, sends()]).toEqual([rows.map(([, error]) => ({ error, outcome: "nothing_sent" })), []]);
    // An invalid handoff path names no seat, so it has no log entry.
    expect(log().map(({ kind }) => kind)).toEqual(["request_missing", "caller_unknown", "requester_not_found", "requester_busy", "requester_busy"]);
    expect(log().at(-1)?.detail).toMatch(/in 600 s \(timeout\)\.$/u);
  }));

  test("an untracked requester sends no keys and never calls hc wait", withReset(async ({ reset, state, calls, log }) => {
    state({ status: null, wait: { ...ended, ended: false, reason: "timeout" } });
    expect(await reset()).toEqual({ error: "requester_status_untracked", outcome: "nothing_sent" });
    expect(calls()).toEqual([]);
    expect(log().at(-1)).toMatchObject({ kind: "requester_status_untracked", detail: expect.stringMatching(/t5.*status: null.*claude.*hc keys.*rh seats argv advisor/u) });
  }));

  test("status lost during reset retries stops the relaunch before a second wait or /exit", withReset(async ({ reset, state, calls, sends, log }) => {
    state({ signal: false, untrackOnClear: true });
    expect(await reset()).toEqual({ error: "requester_status_untracked", outcome: "uncertain" });
    expect(calls().filter(line => line.startsWith("wait "))).toHaveLength(1);
    expect(sends()).toEqual(Array(4).fill("/clear"));
    expect(log().at(-1)?.kind).toBe("requester_status_untracked");
  }));

  test("a message to the caller ends hc wait, so the reset waits out the rest of the budget and resets (#2305)", withReset(async ({ handoff, reset, state, calls, requestedAt }) => {
    state({ wait: [{ ...ended, ended: false, reason: "message" }, ended] });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: false, logErrors: [] });
    expect(calls()).toEqual(["wait --timeout 600 -- t5", "wait --timeout 600 -- t5", "keys -- t5 / c l e a r enter", `send -- t5 ${prompt(handoff, requestedAt())}`, `send -- t2 RESUMED advisor ${requestedAt()}`]);
  }));

  test("a message to the caller during the relaunch wait gets the rest of the budget and the relaunch goes on (#2326)", withReset(async ({ handoff, reset, state, calls, sends, relaunchPath, requestedAt }) => {
    state({ signal: false, waitDelayAt: 2, waitDelayMs: 1200, wait: [ended, { ...ended, ended: false, reason: "message" }, ended] });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    const waits = calls().filter(line => line.startsWith("wait "));
    // The first wait of the relaunch ends on a message to the caller; the second gets the rest of the 600 s budget.
    const rest = Number(waits[2]?.split(" ")[2]);
    expect([waits.length, waits[1], rest !== undefined && rest > 590 && rest < 600]).toEqual([3, "wait --timeout 600 -- t5", true]);
    const script = relaunchPath();
    expect(sends()).toEqual([...Array(4).fill("/clear"), "/exit", `sh ${script}`, prompt(handoff, requestedAt())]);
  }));

  test.each([
    ["advisor", "repository", "1"], ["advisor", "repository", undefined],
    ["advisor", "seat", "advisor"], ["advisor", "seat", "worker"], ["advisor", "seat", undefined],
    ["orchestrator", "seat", "orchestrator"], ["advisor", "labels", undefined],
  ] as const)("caller mismatch: target %s, %s=%s sends no message or key", (seat, field, value) => withReset(async ({ handoff, reset, state, calls, log }) => {
    const labels: Record<string, string> = { "repo-harness.repository": dirname(dirname(handoff)).split("/").at(-1)!, "repo-harness.seat": seat === "advisor" ? "orchestrator" : "advisor" };
    if (value === undefined) delete labels[`repo-harness.${field}`];
    else labels[`repo-harness.${field}`] = value;
    state({ callerLabels: field === "labels" ? {} : labels });
    // Refuse both /clear for a valid handoff and REWRITE for a missing handoff.
    expect(await reset()).toEqual({ error: "caller_unknown", outcome: "nothing_sent" });
    expect(await reset({ handoff: false })).toEqual({ error: "caller_unknown", outcome: "nothing_sent" });
    expect(calls()).toEqual([]);
    const required = field === "labels" ? Object.entries(labels).map(([key, value]) => `${key}=${value}`) : [`repo-harness.${field}`];
    for (const label of required) expect(log().map(({ detail }) => detail)).toEqual(Array(2).fill(expect.stringContaining(label)));
  }, seat)());

  test("without a mailbox an advisor peer can reset the orchestrator in the same repository", withReset(async ({ reset, sends }) => {
    expect(await reset()).toEqual({ requester: "t5", seat: "orchestrator", relaunched: false, logErrors: [] });
    expect(sends()).toEqual(["/clear", expect.stringContaining("You are orchestrator.")]);
  }, "orchestrator"));

  function mailboxOutage(home: string): void {
    const { directory, databasePath } = mailboxServicePaths(registryEnv(home));
    mkdirSync(directory, { recursive: true });
    writeFileSync(databasePath, "");
  }

  test("a mailbox peer cannot reset, request a rewrite or release the orchestrator", withReset(async ({ home, handoff, body, sha, state, resetCli, noReset, log, requestedAt }) => {
    mailboxOutage(home);
    const identity = handoffIdentity(handoff)!;
    const transcriptPath = join(home, "old.jsonl");
    recordSeatSession(identity, { sessionId: "current", transcriptPath, source: "startup", model: null, effort: null }, new Date(0));
    writeSeatResetRequest(identity, new Date(requestedAt()), { transcriptPath, transcriptBytes: 1, action: "reset" });
    writeFileSync(handoff, body);
    const request = readFileSync(seatResetRequestPath(identity), "utf8");
    state({ wait: { ...ended, ended: false, reason: "timeout" } });
    for (const result of [resetCli([handoff, sha(body)]), resetCli([handoff, sha("wrong")]), noReset("t2", requestedAt())]) {
      expect(result.status, result.stdout).toBe(1);
      expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: "requester_held", outcome: "nothing_sent" });
    }
    expect(readFileSync(join(home, "calls.log"), "utf8")).toBe("");
    expect(log()).toEqual([]);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
    expect(readFileSync(seatResetRequestPath(identity), "utf8")).toBe(request);
    expect(seatResetRequestState(identity, transcriptPath).state).toBe("open");
  }, "orchestrator"));

  test("after three rewrites and NO-RESET, a delayed corrected handoff sends no keys or messages", withReset(async ({ handoff, reset, sha, body, state, sends, log }) => {
    state({ sendFail: true });
    expect(await reset({ handoff: false })).toEqual({ error: "message_not_sent", outcome: "uncertain" });
    state({ sendFail: false });
    const results = [
      await reset({ handoff: false }), await reset({ stale: true }), await reset({ sha256: sha("other") }),
      await reset({ text: body.replace("## Open blockers\n", "") }),
    ];
    expect(results).toEqual([
      { error: "handoff_missing", outcome: "rewrite_requested" }, { error: "handoff_stale", outcome: "rewrite_requested" },
      { error: "handoff_sha256_mismatch", outcome: "rewrite_requested" }, { error: "handoff_sections_missing", outcome: "no_reset" },
    ]);
    // The refused send counts no rewrite, so the next run asks for rewrite 1/3 again.
    expect(sends().map(text => text.split(":")[0])).toEqual(["REWRITE 1/3", "REWRITE 1/3", "REWRITE 2/3", "REWRITE 3/3", "NO-RESET"]);
    expect(log().map(({ kind, detail, notice }) => [kind, detail, notice])).toEqual([
      ["message_not_sent", expect.stringContaining("The rewrite message to t5 failed"), "not_configured"], ["rewrite", "handoff_missing", "not_configured"], ["rewrite", "handoff_stale", "not_configured"],
      ["rewrite", "handoff_sha256_mismatch", "not_configured"], ["no_reset", "handoff_sections_missing", "not_configured"],
    ]);
    const released = log().at(-1)!;
    const beforeRetry = sends();
    state({ turn: ended.turn + 1, wait: { ...ended, turn: ended.turn + 1 } });
    expect(await reset({ sha256: sha(body) })).toEqual({ error: "request_released", outcome: "nothing_sent" });
    expect(log().at(-1)?.requested_at).toBe(released.requested_at);
    expect(sends()).toEqual(beforeRetry);
    expect(readdirSync(dirname(handoff)).some(name => name.startsWith("claim-"))).toBe(false);
  }));

  test.each([
    { who: "the peer", caller: "t2", error: null },
    { who: "the advisor peer without a mailbox", caller: "t2", error: null, seat: "orchestrator" as const },
    { who: "the requesting seat", caller: "t5", error: "caller_unknown" },
  ])("--no-reset from $who records only a permitted release (#3779)", ({ caller, error, seat }) => withReset(async ({ home, handoff, calls, log, noReset }) => {
    const identity = handoffIdentity(handoff)!;
    const transcriptPath = join(home, "old.jsonl");
    const requestedAt = new Date(1_000);
    const requestData = { transcriptPath, transcriptBytes: 1, action: "reset" } as const;
    recordSeatSession(identity, { sessionId: "current", transcriptPath, source: "startup", model: null, effort: null }, new Date(0));
    if (error === null) writeSeatResetRequest(identity, new Date(0), requestData);
    writeSeatResetRequest(identity, requestedAt, requestData);
    const requestPath = seatResetRequestPath(identity);
    const request = readFileSync(requestPath, "utf8");
    expect(seatResetRequestState(identity, transcriptPath).state).toBe("open");

    if (error === null) {
      const delayed = noReset(caller, new Date(0).toISOString());
      expect(JSON.parse(delayed.stderr)).toMatchObject({ error: "request_closed" });
      expect(seatResetRequestState(identity, transcriptPath).state).toBe("open");
    }
    const result = noReset(caller, requestedAt.toISOString());
    expect(result.status).toBe(error === null ? 0 : 1);
    if (error === null) {
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, released: true });
      expect(seatResetRequestState(identity, transcriptPath).state).toBe("released");
      expect(JSON.parse(noReset(caller).stderr)).toMatchObject({ error: "request_released" });
    } else {
      expect(JSON.parse(result.stderr)).toMatchObject({ error });
      expect(seatResetRequestState(identity, transcriptPath).state).toBe("open");
    }
    expect(log().filter(event => event.kind === "no_reset").map(event => event.requested_at))
      .toEqual(error === null ? [requestedAt.toISOString()] : []);
    expect(readFileSync(requestPath, "utf8")).toBe(request);
    expect(calls()).toEqual([]);
  }, seat)());

  test.each([false, true])("a peer can release a failed reset after a key attempt and unblock the advisor timer (mailbox outage: %s)", outage => withReset(async ({ home, handoff, state, reset, noReset, sends, log }) => {
    const identity = handoffIdentity(handoff)!;
    const repo = Number(identity.repository);
    const plan = () => planAdvisorSeatDelivery({ state: defaultAutopilotState(), repository_id: repo, repository: "test/repo", parents: [],
      now: new Date(), advisor_in_reset: isAdvisorSeatInReset(repo), defer_ms: 900_000, cadence_ms: 900_000,
      terminals: { status: "observed", terminals: [{ address: "t5", name: null, agent: "antigravity", state: "live", status: "done", status_kind: null,
        status_msg: null, status_ms: null, turn: 3, cwd: null, where: null, agent_pid: null, labels: { seat: "advisor" } }] },
    }, () => "advisor tick");
    state({ foreground: "agy", host: "antigravity", status: agyStatus, exit: false });
    expect(await reset({ host: "antigravity" })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect(plan()).toMatchObject({ action: "skip", reason: "advisor_in_reset" });
    expect(await reset({ host: "antigravity" })).toEqual({ error: "already_claimed", outcome: "nothing_sent" });
    if (outage) mailboxOutage(home);
    const declined = noReset();
    expect(JSON.parse(declined.stdout || declined.stderr)).toMatchObject({ ok: true, released: true });
    expect(plan()).toMatchObject({ action: "send", terminal: "t5" });
    expect(log().filter(event => event.kind === "no_reset")).toHaveLength(1);
    expect(sends()).toEqual(["/exit"]);
  })());

  test("a release recorded during agy launch preparation stops the first key", withReset(async ({ handoff, reset, state, sends }) => {
    state({ foreground: "agy", host: "antigravity", status: agyStatus });
    const relaunch = async (): Promise<SeatRelaunch> => {
      const directory = dirname(handoff);
      const { requested_at } = JSON.parse(readFileSync(join(directory, "request.json"), "utf8"));
      writeFileSync(join(directory, "reset-log.jsonl"), `${JSON.stringify({ requested_at, kind: "no_reset", detail: "handoff_sections_missing" })}\n`);
      return { argv: ["agy"], runtime: "agy", model: null, effort: null, modeKnown: true };
    };
    expect(await reset({ host: "antigravity", relaunch })).toEqual({ error: "request_released", outcome: "nothing_sent" });
    expect(sends()).toEqual([]);
  }));

  test("with a notify config, the plugin notice port gets one call per failure", withReset(async ({ home, reset, log }) => {
    mkdirSync(join(home, ".repo-harness", "herdr"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".repo-harness", "herdr", "notify.env"), "WEBHOOK_URL='https://bot.example/routine'\nWEBHOOK_KEY='k'\n", { mode: 0o600 });
    const events: unknown[] = [];
    const notify: SeatResetNotify = async (_env, event) => { events.push(event); return "sent"; };
    expect(await reset({ handoff: false, notify })).toEqual({ error: "handoff_missing", outcome: "rewrite_requested" });
    expect(await reset({ stale: true, notify })).toEqual({ error: "handoff_stale", outcome: "rewrite_requested" });
    expect(events).toEqual([
      expect.objectContaining({ kind: "seat.reset_failed", data: expect.objectContaining({ seat: "advisor", failure: "rewrite", detail: "handoff_missing" }) }),
      expect.objectContaining({ kind: "seat.reset_failed", data: expect.objectContaining({ failure: "rewrite", detail: "handoff_stale" }) }),
    ]);
    expect(log().map(({ notice }) => notice)).toEqual(["dispatched", "dispatched"]);
  }));

  test("a valid handoff waits, sends /clear and the prompt after the new-session signal, notifies peer, and is never reset again", withReset(async ({ handoff, reset, calls, peerSends, log, requestedAt }) => {
    const identity = handoffIdentity(handoff)!;
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: false, logErrors: [] });
    // A claimed request gets no message, not even REWRITE for a stale handoff.
    expect(await reset({ stale: true })).toEqual({ error: "already_claimed", outcome: "nothing_sent" });
    expect(calls()).toEqual([
      "wait --timeout 600 -- t5",
      "keys -- t5 / c l e a r enter",
      `send -- t5 ${prompt(handoff, requestedAt())}`,
      `send -- t2 RESUMED advisor ${requestedAt()}`,
    ]);
    expect(peerSends()).toEqual([`RESUMED advisor ${requestedAt()}`]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["reset", "cleared"], ["already_claimed", "The reset request of " + log()[0]!.requested_at + " is already claimed by an earlier run."]]);
    // After reset completion is logged, a duplicate ack-reset call fails closed as closed.
    expect(() => ackSeatReset(requestedAt(), { REPO_HARNESS_SEAT: "advisor", REPO_HARNESS_SEAT_REPOSITORY: identity.repository }))
      .toThrow(expect.objectContaining({ code: "request_closed" }));
  }));

  test("an expired reset request types nothing and releases the requester with NO-RESET", withReset(async ({ home, handoff, reset, calls, log }) => {
    const expiredAt = new Date(Date.now() - SEAT_RESET_REQUEST_TTL_MS - 5_000).toISOString();
    expect(await reset({
      before: () => writeFileSync(
        join(dirname(handoff), "request.json"),
        JSON.stringify({ requested_at: expiredAt, transcript_path: join(home, "old.jsonl"), transcript_bytes: seatResetTranscriptBytes("claude"), action: "reset" }),
      ),
    })).toEqual({ error: "request_expired", outcome: "no_reset" });
    expect(calls()).toEqual([expect.stringMatching(/^send -- t5 NO-RESET: the reset request of .* expired, so nothing was typed/u)]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["no_reset", "request_expired"]]);
  }));

  test.each(["claude", "pi", "antigravity"] as const)("an older %s request with action compact types nothing and releases the requester with NO-RESET (#3757)", host => withReset(async ({ reset, state, calls, log }) => {
    const foreground = host === "antigravity" ? "agy" : host;
    const status = host === "antigravity" ? agyStatus : { state: "done", app: host === "pi" ? "pi" : "claude-code" };
    state({ foreground, host, status });
    expect(await reset({ action: "compact", host })).toEqual({ error: "request_invalid", outcome: "no_reset" });
    expect(calls()).toEqual([expect.stringMatching(/^send -- t5 NO-RESET: \/tmp\/repo-harness-seats\/.*\/request\.json has no valid time or action, so nothing was typed\. Continue your work; The host handles its context\.$/u)]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["no_reset", "request_invalid"]]);
  })());

  test("a host clear session segment newer than the request sends NO-RESET before any key, while compact is rejected as a session source", withReset(async ({ home, handoff, reset, calls, log }) => {
    expect([...SEAT_SESSION_SOURCES]).toEqual(["startup", "clear"]);
    expect(isSeatSessionSource("compact")).toBe(false);
    const segment = () => writeFileSync(join(dirname(handoff), "session.json"), JSON.stringify({ session_id: "s", transcript_path: join(home, "old.jsonl"), source: "clear", started_at: new Date().toISOString() }));
    expect(await reset({ before: segment })).toEqual({ error: "request_closed", outcome: "no_reset" });
    expect(calls()).toEqual([expect.stringMatching(/^send -- t5 NO-RESET: a session segment started/u)]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["no_reset", "request_closed"]]);
    writeFileSync(join(dirname(handoff), "session.json"), JSON.stringify({ session_id: "s-compact", transcript_path: join(home, "old.jsonl"), source: "compact", started_at: new Date().toISOString() }));
    expect(readSeatSession({ seat: "advisor", repository: basename(dirname(dirname(handoff))) })).toBeNull();
  }));

  test("a request without an action types nothing and releases the requester with NO-RESET after the peer checks (#2625)", withReset(async ({ handoff, reset, calls, log }) => {
    expect(await reset({ action: null, caller: "t5" })).toEqual({ error: "caller_unknown", outcome: "nothing_sent" });
    expect(await reset({ action: null })).toEqual({ error: "request_invalid", outcome: "no_reset" });
    expect(calls()).toEqual([expect.stringMatching(/^send -- t5 NO-RESET: \/tmp\/repo-harness-seats\/.*\/request\.json has no valid time or action/u)]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["caller_unknown", expect.any(String)], ["no_reset", "request_invalid"]]);
    // A request.json that holds JSON null takes the same path: no hc_failed, the requester gets NO-RESET.
    expect(await reset({ before: () => writeFileSync(join(dirname(handoff), "request.json"), "null") })).toEqual({ error: "request_invalid", outcome: "no_reset" });
    expect(log().at(-1)).toMatchObject({ kind: "no_reset", detail: "request_invalid" });
  }));

  test("a claim that cannot be created types nothing", withReset(async ({ handoff, reset, calls }) => {
    expect(await reset({ before: () => chmodSync(dirname(handoff), 0o500) })).toEqual({ error: "claim_failed", outcome: "nothing_sent" });
    expect(calls()).toEqual([]);
  }));

  test("a reset log that cannot be written still ends the retries after 3 in the run and is reported", withReset(async ({ handoff, reset, state, sends }) => {
    mkdirSync(join(dirname(handoff), "reset-log.jsonl"));
    state({ signal: false });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: true,
      logErrors: [...Array(4).fill(expect.stringMatching(/^resume: EISDIR/u)), expect.stringMatching(/^reset: EISDIR/u)] });
    expect(sends().filter(text => text === "/clear")).toHaveLength(4);
  }));

  test("an unacked first prompt retries and succeeds once ack-reset writes the durable ack", withReset(async ({ handoff, reset, state, sends, log, requestedAt }) => {
    state({ evidenceFrom: 2 });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: false, logErrors: [] });
    const p = prompt(handoff, requestedAt());
    expect([sends(), log().map(({ kind, detail }) => [kind, detail])]).toEqual([["/clear", p, p], [["resume", "no_evidence"], ["reset", "cleared"]]]);
  }));

  test("a prompt that is never acked is sent 3 more times, then the requester is relaunched", withReset(async ({ handoff, reset, state, sends, log, relaunchPath, requestedAt }) => {
    state({ evidenceFrom: 5 });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    const p = prompt(handoff, requestedAt());
    expect(sends()).toEqual(["/clear", ...Array(4).fill(p), "/exit", `sh ${relaunchPath()}`, p]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([...Array(4).fill(["resume", "no_evidence"]), ["reset", "relaunched"]]);
  }));

  test("only a durable ack matching request_id, seat, repository, host, expiry, and the SessionStart record confirms resumption", withReset(async ({ handoff, reset, state, sends, peerSends, log, relaunchPath, requestedAt }) => {
    state({ answers: [
      { mode: "wrong_request_id" },
      { mode: "wrong_seat" },
      { mode: "expired_ack" },
      { mode: "wrong_transcript" },
      { mode: "ok", clearPlanted: true },
    ] });
    expect(await reset()).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    const p = prompt(handoff, requestedAt());
    expect(sends()).toEqual(["/clear", ...Array(4).fill(p), "/exit", `sh ${relaunchPath()}`, p]);
    expect(peerSends()).toEqual([`RESUMED advisor ${requestedAt()}`]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([...Array(4).fill(["resume", "no_evidence"]), ["reset", "relaunched"]]);
  }));

  test("a stale ack matching an earlier /clear segment does not satisfy a relaunched startup segment", withReset(async ({ home, handoff, reset, state, peerSends, log, requestedAt }) => {
    const identity = handoffIdentity(handoff)!;
    state({ answers: [{ mode: "none" }, { mode: "none" }, { mode: "none" }, { mode: "none" }, { mode: "none" }] });
    const relaunch: SeatResetOptions["relaunch"] = async () => {
      // Plant a valid ack for the current cleared.jsonl segment before relaunch switches started-<ts>.json to relaunched-*.jsonl.
      const clearedSession = join(home, "cleared.jsonl");
      recordSeatSession(identity, { host: "claude", sessionId: "s", transcriptPath: clearedSession, source: "clear", model: null, effort: null }, new Date());
      recordSeatResetSessionStarted(identity, { host: "claude", sessionId: "s", transcriptPath: clearedSession, source: "clear" }, new Date());
      ackSeatReset(requestedAt(), { HOME: home, REPO_HARNESS_SEAT: identity.seat, REPO_HARNESS_SEAT_REPOSITORY: identity.repository });
      return { argv: ["/bin/sh", "-c", "exec claude", "x y"], runtime: "claude", model: "fable", effort: "high", modeKnown: true };
    };
    expect(await reset({ relaunch })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect(log().at(-1)).toMatchObject({ kind: "relaunch_failed", detail: "no_evidence" });
    expect(peerSends()).toEqual([]);
    expect(readSeatResetAck(identity, requestedAt())?.transcript_path).toBe(join(home, "cleared.jsonl"));
    expect(readSeatResetSessionStarted(identity, requestedAt())?.transcript_path).not.toBe(join(home, "cleared.jsonl"));
  }));

  test("the relaunch after /clear retries uses the claimed handoff without repeating its digest check", withReset(async ({ handoff, reset, state, sends, log, relaunchPath, requestedAt }) => {
    state({ signal: false });
    const relaunch = async () => {
      writeFileSync(handoff, "## Updated during recovery\n");
      return { argv: ["/bin/sh", "-c", "exec claude", "x y"], runtime: "claude" as const, model: "fable", effort: "high", modeKnown: true };
    };
    expect(await reset({ relaunch })).toEqual({ requester: "t5", seat: "advisor", relaunched: true, logErrors: [] });
    const script = relaunchPath();
    expect(sends()).toEqual([...Array(4).fill("/clear"), "/exit", `sh ${script}`, prompt(handoff, requestedAt())]);
    expect(readFileSync(script, "utf8")).toBe("exec /bin/sh -c 'exec claude' 'x y'\n");
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([...Array(4).fill(["resume", "no_signal"]), ["reset", "relaunched"]]);
  }));

  test("a relaunch argv that cannot be built types no /exit and leaves the session running", withReset(async ({ reset, state, sends, log }) => {
    state({ signal: false });
    const relaunch = async (): Promise<SeatRelaunch> => { throw new Error("The stored seats section needs a one-shot migration. Run rh update."); };
    expect(await reset({ relaunch })).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect([sends(), log().at(-1)?.kind, log().at(-1)?.detail]).toEqual([Array(4).fill("/clear"), "relaunch_failed",
      "relaunch_argv_failed: The stored seats section needs a one-shot migration. Run rh update"]);
  }));

  function resetLaunchFixture(home: string) {
    const repo = realpathSync(home);
    git(repo, "init", "-q");
    const { CLAUDE_CONFIG_DIR: _claude, PI_CODING_AGENT_DIR: _pi, ...base } = process.env;
    const bin = join(home, "bin");
    const env = { ...base, ...registryEnv(home), PATH: `${bin}:/bin:/usr/bin` };
    const advisor = { ...DEFAULT_SEATS_CONFIG.orchestrator, model: "fable", tools: ["gh", "mcp", "net", "read", "shell"], fleet: [] };
    mkdirSync(join(home, ".repo-harness"), { recursive: true });
    writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG, advisor } }));
    const at = "2026-11-03T00:00:00.000Z";
    writeFileSync(join(home, ".repo-harness", "registered-repos.json"), JSON.stringify({ version: 1, authorizationRevision: 0,
      repos: [{ id: repoHarnessRepoIdFor(repo), path: repo, accessMode: "read_only", source: "manual", registeredAt: at, lastSeenAt: at, panePrefix: "rh" }] }));
    const executable = join(bin, "claude");
    writeFileSync(executable, `#!${process.execPath}
if (process.argv[2] === "--version") console.log("2.1.319 (Claude Code)");
else if (process.argv[2] === "auth") console.log(JSON.stringify({ loggedIn: true }));
else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { request_id } = JSON.parse(line);
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id,
    response: { models: [{ value: "opus" }, { value: "fable" }] } } }));
});
`, { mode: 0o755 });
    return { env, repo, executable };
  }

  test.each([
    ["antigravity", "ready"], ["pi", "ready"], ["antigravity", "missing hook"],
    ["antigravity", "checkout changed"], ["antigravity", "executable missing"],
  ] as const)("a %s requester switches to Claude only when the destination is %s", (host, outcome) => withReset(async ({ home, handoff, reset, state, sends, log, relaunchPath, requestedAt }) => {
    const { repo, executable, env: baseEnv } = resetLaunchFixture(home);
    const env = { ...baseEnv, REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: "134201", REPO_HARNESS_SEAT_MAILBOX_KEY: "caller-mailbox-key" };
    takeSeatMailboxKey(env);
    const seatDirectory = dirname(handoff);
    const probePath = join(home, "startup-probe.json");
    const response = { type: "system", subtype: "hook_response", hook_event: "SessionStart", hook_name: "SessionStart:startup",
      outcome: "success", exit_code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart",
        additionalContext: outcome === "missing hook" ? "Unrelated hook" : EDIT_GUARD_SCOPE_SECTION.content } }) };
    if (outcome === "executable missing") rmSync(executable);
    else {
      const prelude = readFileSync(executable, "utf8").split("\n").slice(1).join("\n");
      writeFileSync(executable, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--include-hook-events")) {
  const fs = require("node:fs");
  const identity = [process.env.REPO_HARNESS_SEAT, process.env.REPO_HARNESS_SEAT_REPOSITORY];
  fs.writeFileSync(${JSON.stringify(probePath)}, JSON.stringify({ args, identity, mailboxKey: process.env.REPO_HARNESS_SEAT_MAILBOX_KEY ?? null, cwd: process.cwd() }));
  if (identity.some(Boolean)) fs.writeFileSync(${JSON.stringify(join(seatDirectory, "session.json"))}, "unexpected probe write");
  process.stdout.write(${JSON.stringify(`${JSON.stringify(response)}\n`)});
} else {
${prelude}
}
`, { mode: 0o755 });
    }
    const foreground = host === "pi" ? "node" : "agy";
    const status = host === "pi" ? { state: "done", app: "pi" } : agyStatus;
    state({ cwd: repo, foreground, host, status, destinationHost: "claude" });
    const seatState = () => readdirSync(seatDirectory, { recursive: true, withFileTypes: true }).map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isDirectory() ? null : readFileSync(path, "utf8")];
    });
    const result = await reset({ host, resolveLaunch: identity => seatResetTarget(identity, env),
      relaunch: async (identity, cwd, crossRuntime) => {
        const before = seatState();
        const launch = await seatResetLaunch(identity, env, cwd, crossRuntime);
        expect(seatState()).toEqual(before);
        if (outcome === "checkout changed") state({ cwd: join(repo, "other") });
        return launch;
      },
    });
    if (outcome !== "executable missing") {
      const probe = JSON.parse(readFileSync(probePath, "utf8"));
      expect(probe.cwd).toBe(repo);
      expect(probe.identity).toEqual([null, null]);
      expect(probe.mailboxKey).toBeNull();
      expect(probe.args.slice(-8)).toEqual(["--print", "--input-format", "stream-json", "--output-format", "stream-json",
        "--verbose", "--include-hook-events", "--no-session-persistence"]);
    }
    if (outcome === "ready") {
      expect(result).toMatchObject({ relaunched: true });
      expect(sends()).toEqual([host === "pi" ? "/quit" : "/exit", `sh ${relaunchPath()}`, prompt(handoff, requestedAt())]);
      expect(readSeatSession({ seat: "advisor", repository: basename(dirname(seatDirectory)) })).toMatchObject({
        host: "claude", transcriptPath: join(home, "relaunched-1.jsonl"),
      });
      expect(readFileSync(relaunchPath(), "utf8")).toContain(`cd ${repo} && exec `);
    } else {
      expect(result).toEqual({ error: outcome === "checkout changed" ? "seat_reset_session_unconfirmed" : "seat_reset_destination_unavailable",
        outcome: "nothing_sent" });
      expect(sends()).toEqual([]);
      expect(readdirSync(seatDirectory).some(name => name.startsWith("claim-"))).toBe(false);
      expect(log().at(-1)?.detail).toContain(outcome === "executable missing" ? "Claude Code" : outcome === "checkout changed"
        ? "no matching SessionStart" : "did not confirm the repo-harness SessionStart integration");
    }
  })());

  test("a reset from /tmp uses the requesting seat checkout to compare the effective model (#2633, #3279)", withReset(async ({ home, handoff, reset, state, sends, log, relaunchPath, requestedAt }) => {
    const dir = dirname(handoff);
    // Each fixture run records a distinct request and a session older than that request.
    const recorded = (model: string) => () => {
      writeFileSync(join(dir, "session.json"), JSON.stringify({ session_id: "s", transcript_path: join(home, "old.jsonl"), source: "startup",
        started_at: new Date(Date.now() - 120_000).toISOString(), model, effort: "high" }));
    };
    const failed: SeatResetOptions["resolveLaunch"] = () => ({ runtime: "claude", model: async () => { throw new Error("The seat account is exhausted."); } });
    const { env, repo, executable } = resetLaunchFixture(home);
    const quota = join(home, ".repo-harness", "quota", "claude.json");
    mkdirSync(dirname(quota), { recursive: true });
    const capture = (minutesAgo: number) => writeFileSync(quota, JSON.stringify({ observed_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), rate_limits: {
      seven_day: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 3600 } } }));
    const resolveLaunch: SeatResetOptions["resolveLaunch"] = identity => seatResetTarget(identity, env);
    const relaunch: SeatResetOptions["relaunch"] = (identity, cwd, crossRuntime) => seatResetLaunch(identity, env, cwd, crossRuntime);
    state({ cwd: repo });
    capture(0);
    const cleared = { requester: "t5", seat: "advisor", relaunched: false, logErrors: [] };
    const at1 = requestedAt();
    expect(await reset({ before: recorded("fable"), resolveLaunch, relaunch })).toEqual(cleared);
    expect(await reset({ before: recorded("opus"), fresh: true, resolveLaunch, relaunch })).toEqual({ ...cleared, relaunched: true });
    const at2 = requestedAt();
    const script = relaunchPath();
    expect(readFileSync(script, "utf8")).toContain(executable);
    expect(await reset({ before: recorded("opus"), fresh: true, resolveLaunch: failed, relaunch })).toEqual(cleared);
    const at3 = requestedAt();
    capture(31);
    expect(await reset({ before: recorded("fable"), fresh: true, resolveLaunch, relaunch })).toEqual(cleared);
    const at4 = requestedAt();
    expect(sends()).toEqual(["/clear", prompt(handoff, at1), "/exit", `sh ${script}`, prompt(handoff, at2), "/clear", prompt(handoff, at3),
      "/clear", prompt(handoff, at4)]);
    expect(log().map(({ kind, detail }) => [kind, detail])).toEqual([["reset", "cleared"], ["reset", "restarted"],
      ["model_check_failed", "relaunch_argv_failed: The seat account is exhausted"], ["reset", "cleared"],
      ["model_check_failed", "quota_unknown: the seat account has no fresh weekly quota reading, so the seat keeps its model"], ["reset", "cleared"]]);
  }));

  test("a tracked agent that owns the terminal PID is left running after reset retries", withReset(async ({ reset, state, sends, log }) => {
    state({ signal: false, pid: 2 });
    expect(await reset()).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect([sends(), log().at(-1)?.detail]).toEqual([Array(4).fill("/clear"), "requester_has_no_parent_shell"]);
  }));

  test("a relaunch that cannot end claude logs the failure and reports an uncertain reset", withReset(async ({ reset, state, sends, log }) => {
    state({ signal: false, exit: false });
    expect(await reset()).toEqual({ error: "resume_not_sent", outcome: "uncertain" });
    expect([sends(), log().at(-1)?.kind, log().at(-1)?.detail]).toEqual([[...Array(4).fill("/clear"), "/exit"], "relaunch_failed", "claude_did_not_exit"]);
  }));
});

test("rh seats use selects a catalog or Settings-authorized gatekeeper route and refuses other entries", () => {
  withHome(DEFAULT_SEATS_CONFIG, home => {
    const configPath = join(home, '.repo-harness', 'config.json');
    const log = join(home, 'gh-comment.json');
    const gh = join(home, 'fake-gh');
    writeFileSync(gh, '#!' + process.execPath + '\n' + 'const fs = require("node:fs");\n'
      + 'fs.writeFileSync(' + JSON.stringify(log) + ', JSON.stringify({args:process.argv.slice(2), body:fs.readFileSync(0,"utf8")}));\n'
      + 'console.log("https://example.test/comment/1");\n', { mode: 0o755 });
    const env = { ...process.env, HOME: home, REPO_HARNESS_GH_BIN: gh, REPO_HARNESS_SEAT: 'orchestrator' };
    const use = (entry: string) => spawnSync(process.execPath, [CLI, 'seats', 'use', 'gatekeeper', entry, '--issue', '3925'], { env, encoding: 'utf8' });
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    const owner = { runtime: 'pi', model: 'example-provider/private-model', effort: 'high', authorized_at: '2026-11-27T15:30:00.000Z', instruction: 'Authorize this route' };
    const agents = { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } };
    const before = JSON.stringify({ ...config, agents, seat_overrides: { gatekeeper: owner } });
    writeFileSync(configPath, before);

    const refused = use('pi/example-provider/new-model');
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stderr).error).toBe('seat_pool_entry_invalid');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(existsSync(log)).toBe(false);

    const codex = use('codex/gpt-6.3-astra');
    expect(codex.status, codex.stderr).toBe(0);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(saved.seats.gatekeeper).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra' });
    expect(saved.seat_overrides.gatekeeper).toEqual({ ...owner, active: false });
    expect(JSON.parse(readFileSync(log, 'utf8'))).toMatchObject({ args: ['issue', 'comment', '3925', '--body-file', '-'],
      body: expect.stringContaining('Old route: pi seats.gatekeeper.model high\nNew route: codex gpt-6.3-astra\nReason: route-preference\nAgent: orchestrator') });
    expect(readFileSync(log, 'utf8')).not.toContain(owner.model);
    const codexArgv = argv(home, 'gatekeeper', '--pr', '3925', '--json');
    expect(codexArgv.status, codexArgv.stderr).toBe(0);
    expect(JSON.parse(codexArgv.stdout)).toMatchObject({ runtime: 'codex' });

    const restored = use('owner');
    expect(restored.status, restored.stderr).toBe(0);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).seat_overrides.gatekeeper).toEqual(owner);
    const ownerArgv = argv(home, 'gatekeeper', '--pr', '3925', '--json');
    expect(ownerArgv.status, ownerArgv.stderr).toBe(0);
    expect(JSON.parse(ownerArgv.stdout)).toMatchObject({ runtime: 'pi', argv: expect.arrayContaining(['--provider', 'example-provider', '--model', 'private-model']) });
  });
});

describe("rh seats overrides (#3641)", () => {
  test("the google-ai-ultra migration replaces base and override models in one write", () => {
    const advisor = { ...PI_ULTRA_ADVISOR, model: "magpie/agy-cli/gemini-4-neon", fleet: [] };
    withHome({ ...PI_ULTRA_SEATS, advisor }, home => {
      const path = join(home, ".repo-harness", "config.json");
      const override = {
        runtime: "pi", model: "magpie/agy-cli/gemini-4-carbon", effort: "medium",
        authorized_at: "2026-11-27T15:30:00.000Z", instruction: "Use Carbon for the advisor",
      };
      const seats = { ...PI_ULTRA_SEATS, advisor,
        worker: { ...PI_ULTRA_SEATS.worker, runtime: "pi" as const, model: "antigravity-acp/gemini-4-neon" },
        'worker-deep': { ...PI_ULTRA_SEATS.worker, runtime: "pi" as const, model: "magpie/agy-cli/gemini-4-hydrogen" },
        'worker-neon': { ...PI_ULTRA_WORKER_NEON, model: "gemini-app/gemini-neon" },
        pi_sub_agent_models: { explorer: "antigravity-acp/gemini-4-hydrogen" },
      };
      const legacyConfig = (model: string) => JSON.stringify({ seats, seat_overrides: { advisor: { ...override, model } }, other: true }, null, 2);
      const unsupported = legacyConfig("magpie/agy-cli/claude-opus-5-5");
      writeFileSync(path, unsupported);
      expect(() => migrateSeatsConfiguration({ HOME: home })).toThrow("No google-ai-ultra model maps to seat_overrides.advisor.model");
      expect(readFileSync(path, "utf8")).toBe(unsupported);
      writeFileSync(path, legacyConfig(override.model));
      const refused = argv(home, "advisor", "--json");
      expect([refused.status, JSON.parse(refused.stderr).next_action]).toEqual([1, "rh update"]);
      expect(migrateSeatsConfiguration({ HOME: home })).toBe(true);
      const migrated = readFileSync(path, "utf8");
      expect(JSON.parse(migrated)).toEqual(JSON.parse(legacyConfig(override.model)
        .replaceAll("magpie/agy-cli/", "google-ai-ultra/")
        .replaceAll("antigravity-acp/", "google-ai-ultra/")
        .replace("gemini-app/gemini-neon", "google-ai-ultra/gemini-4-neon")));
      const launched = launch(home, "advisor");
      expect(bare(launched.argv).slice(0, 10)).toEqual([
        "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only",
        "REPO_HARNESS_SEAT=advisor",
        `REPO_HARNESS_SEAT_TOOLS=${advisor.tools.join(",")}`,
        "pi", "--provider", "google-ai-ultra", "--model", "gemini-4-carbon", "--thinking", "medium",
      ]);
      expect(migrateSeatsConfiguration({ HOME: home })).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(migrated);
      writeFileSync(path, JSON.stringify({ seat_overrides: { advisor: override } }));
      const overrideOnly = argv(home, "advisor", "--json");
      expect(JSON.parse(overrideOnly.stderr)).toMatchObject({ error: "seats_config_migration_required", message: expect.stringContaining("seat_overrides.advisor.model") });
      const retiredAcp = JSON.stringify({ seats: { ...PI_ULTRA_SEATS,
        worker: { ...PI_ULTRA_SEATS.worker, runtime: "pi", model: "antigravity-acp/gemini-4-argon" } } });
      writeFileSync(path, retiredAcp);
      expect(childJson(argv(home, "advisor", "--json"), "stderr")).toMatchObject({ error: "seats_config_migration_required",
        message: "The stored route at seats.worker.model needs a one-shot migration: antigravity-acp/gemini-4-argon uses the retired antigravity-acp Pi provider; Pi reaches Gemini only through google-ai-ultra. Run rh update." });
      expect(() => migrateSeatsConfiguration({ HOME: home })).toThrow("No google-ai-ultra model maps to seats.worker.model (antigravity-acp/gemini-4-argon)");
      expect(readFileSync(path, "utf8")).toBe(retiredAcp);
    });
  });

  test("owner override changes seats argv launch, displays read-only in seats overrides, and restores catalog route on revoke (#3641)", () => {
    const outOfCatalog = { ...DEFAULT_SEATS_CONFIG['worker-opus'], runtime: 'pi' as const, model: 'example-provider/custom-model' };
    withHome({ ...DEFAULT_SEATS_CONFIG, 'worker-opus': outOfCatalog }, home => {
      const direct = argv(home, 'worker-opus', '--json');
      expect(direct.status, direct.stderr).toBe(0);
      expect(JSON.parse(direct.stdout)).toMatchObject({ runtime: 'pi', argv: expect.arrayContaining(['--provider', 'example-provider', '--model', 'custom-model']) });
    });

    // With an active owner override record, argv honors the override and surfaces read-only metadata.
    withHome(DEFAULT_SEATS_CONFIG, home => {
      const configPath = join(home, ".repo-harness", "config.json");
      const authorizedAt = "2026-11-27T15:30:00.000Z";
      writeFileSync(configPath, JSON.stringify({
        seats: DEFAULT_SEATS_CONFIG,
        seat_overrides: {
          "worker-opus": {
            runtime: "pi",
            model: "example-provider/custom-model",
            effort: "high",
            authorized_at: authorizedAt,
            instruction: "Owner authorized custom provider",
          },
        },
      }));

      const jsonRun = argv(home, "worker-opus", "--json");
      expect(jsonRun.status, jsonRun.stderr).toBe(0);
      const launched = JSON.parse(jsonRun.stdout);
      const args = bare(launched.argv);
      const piIndex = args.indexOf("pi");
      expect(piIndex).toBeGreaterThanOrEqual(0);
      expect(args.slice(piIndex, piIndex + 7)).toEqual(["pi", "--provider", "example-provider", "--model", "custom-model", "--thinking", "high"]);
      expect(launched.ownerOverride).toEqual({
        seat: "worker-opus",
        runtime: "pi",
        model: "seats.worker-opus.model",
        effort: "high",
        authorized_at: authorizedAt,
      });

      const plainRun = argv(home, "worker-opus");
      expect(plainRun.status, plainRun.stderr).toBe(0);
      expect(plainRun.stderr).toContain(`owner override: pi seats.worker-opus.model high (authorized ${authorizedAt})`);

      const runSeats = (...seatArgs: string[]) => spawnSync(process.execPath, [CLI, "seats", ...seatArgs], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      const listText = runSeats("overrides");
      expect(listText.status, listText.stderr).toBe(0);
      expect(listText.stdout).toContain(`worker-opus: pi seats.worker-opus.model high (owner override; authorized ${authorizedAt}; catalog claude opus)`);
      expect(listText.stdout).not.toContain("example-provider/custom-model");

      const listJson = runSeats("overrides", "--json");
      expect(listJson.status, listJson.stderr).toBe(0);
      expect(JSON.parse(listJson.stdout).overrides["worker-opus"]).toMatchObject({
        runtime: "pi", model: "example-provider/custom-model", effort: "high", authorized_at: authorizedAt,
      });

      // No CLI write subcommand exists for overrides.
      const overridesHelp = runSeats("overrides", "--help");
      expect(overridesHelp.status).toBe(0);
      expect(overridesHelp.stdout).not.toMatch(/^\s+(?:set|revoke)\b/mu);

      // Removing the override record restores the catalog route.
      writeFileSync(configPath, JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
      expect(launch(home, "worker-opus").runtime).toBe("claude");
      expect(launch(home, "worker-opus").ownerOverride).toBeUndefined();
      expect(runSeats("overrides").stdout.trim()).toBe("No active owner seat overrides.");
    });
  });

  test("seats council uses the resolved council override and active override line, falling back to member catalog routing when absent (#3641)", () => {
    const councilBase = {
      runtime: "claude" as const,
      model: "fable",
      advisor_model: null,
      effort: null,
      tools: ["net", "read", "shell"] as const,
      fleet: ["explorer"] as const,
    };
    const seatsWithCouncil = { ...DEFAULT_SEATS_CONFIG, council: councilBase };
    const authorizedAt = "2026-11-27T15:30:00.000Z";
    withHome(seatsWithCouncil, home => withRepository(home, "rh", (_repo, worktree) => {
      const configPath = join(home, ".repo-harness", "config.json");
      const env = { ...process.env, ...registryEnv(home) };
      const runCouncil = (...args: string[]) => spawnSync(
        process.execPath,
        [CLI, "seats", "council", "--issue", "42", "--members", "fable", "--dry-run", "--repository-id", "19", ...args],
        { env, cwd: worktree, encoding: "utf8" },
      );

      writeFileSync(configPath, JSON.stringify({
        seats: seatsWithCouncil,
        seat_overrides: {
          council: {
            runtime: "codex",
            model: "gpt-6.2-sol",
            effort: "low",
            authorized_at: authorizedAt,
            instruction: "Owner authorized codex for council",
          },
        },
      }));

      // Council dry-run honors all three authorized override fields and surfaces the active override line.
      const overridden = runCouncil();
      expect(overridden.status, overridden.stderr).toBe(0);
      expect(JSON.parse(overridden.stdout).members).toEqual([
        expect.objectContaining({
          member: "fable",
          runtime: "codex",
          model: "gpt-6.2-sol",
          ownerOverride: {
            seat: "council",
            runtime: "codex",
            model: "gpt-6.2-sol",
            effort: "low",
            authorized_at: authorizedAt,
          },
        }),
      ]);
      expect(overridden.stderr).toContain(`owner override: codex gpt-6.2-sol low (authorized ${authorizedAt})`);
      const conflict = runCouncil("--members", "astra", "--astra-runtime", "pi");
      expect(conflict.status).toBe(1);
      expect(JSON.parse(conflict.stderr).error).toBe("seat_runtime_unsupported");

      // Launch argv carries runtime, model, and effort from the override.
      const argvRun = spawnSync(
        process.execPath,
        [CLI, "seats", "argv", "council", "--issue", "42", "--repository-id", "19", "--json"],
        { env, cwd: worktree, encoding: "utf8" },
      );
      expect(argvRun.status, argvRun.stderr).toBe(0);
      const args = JSON.parse(argvRun.stdout).argv as string[];
      expect(args.join(" ")).toContain("codex -m gpt-6.2-sol -c");
      expect(args.join(" ")).toContain('model_reasoning_effort="low"');

      // Without an active override, council uses member catalog routing and prints no override metadata.
      writeFileSync(configPath, JSON.stringify({ seats: seatsWithCouncil }));
      const restored = runCouncil();
      expect(restored.status, restored.stderr).toBe(0);
      const restoredMember = JSON.parse(restored.stdout).members[0];
      expect(restoredMember).toMatchObject({ member: "fable", runtime: "claude", model: "fable" });
      expect(restoredMember.ownerOverride).toBeUndefined();
      expect(restored.stderr).toBe("");
    }));
  });
});

describe("advisor tool migration, cross-host edit scope, pointer handoff, and briefs (#3797)", () => {
  test("migrateAdvisorTools and rh update strip retired advisor schedule/tasks tools and fail closed on malformed or insufficient sets", () => {
    expect(migrateAdvisorTools(["edit", "gh", "mcp", "net", "read", "schedule", "shell", "tasks"], "seats.advisor.tools"))
      .toEqual(["edit", "gh", "mcp", "net", "read", "shell"]);
    expect(() => migrateAdvisorTools(["schedule", "read"], "seats.advisor.tools")).toThrow("seats_config_invalid: seats.advisor.tools");
    expect(() => migrateAdvisorTools(["schedule", "tasks"], "seats.advisor.tools")).toThrow("seats_config_invalid: seats.advisor.tools");
    expect(() => migrateAdvisorTools([42, "schedule"], "seats.advisor.tools")).toThrow("seats_config_invalid: seats.advisor.tools");
    expect(stripRetiredAdvisorTools({ advisor: { tools: ["net", "read", "shell"] } })).toEqual({ advisor: { tools: ["net", "read", "shell"] } });

    withHome(undefined, home => {
      const configPath = join(home, ".repo-harness", "config.json");
      mkdirSync(dirname(configPath), { recursive: true });
      const persisted = {
        seats: {
          ...DEFAULT_SEATS_CONFIG,
          advisor: { ...DEFAULT_SEATS_CONFIG.advisor, tools: ["edit", "mcp", "net", "read", "schedule", "shell", "tasks"] },
        },
      };
      writeFileSync(configPath, JSON.stringify(persisted));
      expect(() => decodeSeatsConfig(persisted.seats)).toThrow("rh update");
      const refused = argv(home, "advisor", "--json");
      expect([refused.status, JSON.parse(refused.stderr).error]).toEqual([1, "seats_config_migration_required"]);

      expect(migrateSeatsConfiguration({ HOME: home })).toBe(true);
      const updated = JSON.parse(readFileSync(configPath, "utf8"));
      expect(updated.seats.advisor.tools).toEqual(["edit", "mcp", "net", "read", "shell"]);
      expect(decodeSeatsConfig(updated.seats).advisor.tools).toEqual(["edit", "mcp", "net", "read", "shell"]);
      expect(migrateSeatsConfiguration({ HOME: home })).toBe(false);

      for (const badTools of [
        ["schedule", "read"],
        ["net", "read", "schedule"],
      ]) {
        const badConfig = JSON.stringify({
          seats: {
            ...DEFAULT_SEATS_CONFIG,
            advisor: { ...DEFAULT_SEATS_CONFIG.advisor, tools: badTools },
          },
        });
        writeFileSync(configPath, badConfig);
        expect(() => migrateSeatsConfiguration({ HOME: home })).toThrow();
        expect(readFileSync(configPath, "utf8")).toBe(badConfig);
      }

      const insufficientClaude = JSON.stringify({
        seats: {
          ...DEFAULT_SEATS_CONFIG,
          advisor: { runtime: "claude", model: "opus", advisor_model: null, effort: "high", tools: ["gh", "schedule"], fleet: [] },
        },
      });
      writeFileSync(configPath, insufficientClaude);
      expect(() => decodeSeatsConfig(JSON.parse(insufficientClaude).seats)).toThrow("seats_config_invalid");
      expect(() => migrateSeatsConfiguration({ HOME: home })).toThrow("seats.advisor.tools");
      expect(readFileSync(configPath, "utf8")).toBe(insufficientClaude);
    });
  });

  test("Claude, Pi, Codex, and Antigravity launches set REPO_HARNESS_SEAT_EDIT_SCOPE and advisor guard env (REPO_HARNESS_SEAT + REPO_HARNESS_SEAT_TOOLS)", () => {
    const agyOptions = { agy: { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" } };
    for (const [seat, expected] of [["advisor", "REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only"], ["orchestrator", "REPO_HARNESS_SEAT_EDIT_SCOPE=none"]] as const) {
      const claudeConfig = seat === "advisor"
        ? { runtime: "claude" as const, model: "opus", advisor_model: null, effort: "high", tools: ["gh", "mcp", "net", "read", "shell"] as const, fleet: [] as const }
        : DEFAULT_SEATS_CONFIG.orchestrator;
      const piConfig = { ...claudeConfig, runtime: "pi" as const, model: "google-ai-ultra/gemini-4-neon", effort: "xhigh" };
      const codexConfig = { ...claudeConfig, runtime: "codex" as const, model: "gpt-6.2-sol", effort: "high", fleet: [] as const };
      const agyConfig = seat === "advisor" ? AGY_ADVISOR : AGY_ORCHESTRATOR;

      for (const [label, config, options] of [
        ["claude", claudeConfig, {}],
        ["pi", piConfig, {}],
        ["codex", codexConfig, {}],
        ["agy", agyConfig, agyOptions],
      ] as const) {
        const unlabeled = buildSeatLaunch(seat, config, "seats", [], options).argv;
        const labeled = buildSeatLaunch(seat, config, "seats", [], { ...options, repositoryId: "99" }).argv;
        expect(unlabeled, `${label} unlabeled ${seat}`).toContain(expected);
        expect(labeled, `${label} labeled ${seat}`).toContain(expected);
        if (seat === "advisor") {
          const expectedTools = `REPO_HARNESS_SEAT_TOOLS=${config.tools.join(",")}`;
          for (const [kind, argv] of [["unlabeled", unlabeled], ["labeled", labeled]] as const) {
            expect(argv.filter(arg => arg === "REPO_HARNESS_SEAT=advisor"), `${label} ${kind}`).toHaveLength(1);
            expect(argv, `${label} ${kind}`).toContain(expectedTools);
          }
          expect(unlabeled.some(arg => arg.startsWith("REPO_HARNESS_SEAT_REPOSITORY=")), `${label} unlabeled`).toBe(false);
          expect(labeled.includes("REPO_HARNESS_SEAT_REPOSITORY=99"), `${label} labeled`).toBe(label !== "codex");
        }
      }
    }
  });

  test("seatHandoffTemplate renders minimal board pointers without duplicated state and orchestrator/advisor briefs encode board-SSOT", () => {
    expect([...HANDOFF_SECTIONS]).toEqual(["Board pointers", "Open blockers", "Resume checklist"]);
    const template = seatHandoffTemplate();
    expect(missingHandoffSections(template)).toEqual([]);
    expect(template).toContain("Active parent: #<n>");
    expect(template).toContain("rh board read --parent <n> --json");
    for (const stale of ["## Role", "## Hard rules", "## In progress", "## Owner decisions pending"]) {
      expect(template).not.toContain(stale);
    }

    const orchBrief = buildSeatLaunch("orchestrator", DEFAULT_SEATS_CONFIG.orchestrator, "seats", []).brief;
    expect(orchBrief).toContain("`rh board read --parent <n> --json`");
    expect(orchBrief).toContain("pointer-only");
    expect(orchBrief).toContain("`orch-adv` dual sign-off");

    const advBrief = buildSeatLaunch("advisor", AGY_ADVISOR, "seats", [], { agy: { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" } }).brief;
    expect(advBrief).toContain("`rh board read --parent <n> --json`");
    expect(advBrief).toContain("`rh board triage-check --manifest <path>`");
    expect(advBrief).toContain("`orch-adv` dual sign-off");
    expect(advBrief).toContain("pointer-only notices via `hc send`");
    expect(advBrief).toContain("closed-parent batch retros");
    expect(advBrief).not.toContain("/tmp/repo-harness-advisor/plans/");
  });
});

describe("custom worker seats and rh seats add/set/remove (#3958)", () => {
  test("rh seats add --dry-run prints before/after and writes nothing; apply writes seats.custom and launches worker-claude", withAgySeat(f => {
    f.catalog([
      { id: "claude-opus-5-5", efforts: ["high"] },
      { id: "gemini-4-neon", efforts: ["high", "xhigh"] },
    ]);
    const configPath = join(f.home, ".repo-harness", "config.json");
    const beforeRaw = readFileSync(configPath, "utf8");

    const dryRun = f.run(["add", "worker-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high", "--dry-run"]);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain("dry-run (no changes written)");
    expect(dryRun.stdout).toContain("before: worker-claude: none");
    expect(dryRun.stdout).toContain("after:  worker-claude: agy claude-opus-5-5-high tools=edit,gh,net,read,shell");
    expect(dryRun.stdout).toContain("changed_keys: seats.custom.worker-claude");
    expect(readFileSync(configPath, "utf8")).toBe(beforeRaw);

    const added = f.run(["add", "worker-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high"]);
    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout).toContain("after:  worker-claude: agy claude-opus-5-5-high tools=edit,gh,net,read,shell");
    expect(added.stdout).toContain("changed_keys: seats.custom.worker-claude");
    expect(added.stdout).toMatch(/revision: sha256:[0-9a-f]{64}/u);

    const stored = JSON.parse(readFileSync(configPath, "utf8")) as { seats: { custom?: Record<string, unknown> } };
    expect(stored.seats.custom?.["worker-claude"]).toEqual({
      runtime: "agy",
      model: "claude-opus-5-5-high",
      advisor_model: null,
      effort: null,
      tools: ["edit", "gh", "net", "read", "shell"],
      fleet: [],
    });

    const resolved = f.run(["argv", "worker-claude", "--repository-id", "1186405141", "--issue", "3958", "--json"]);
    expect(resolved.status, resolved.stderr).toBe(0);
    const parsed = JSON.parse(resolved.stdout);
    expect(parsed).toMatchObject({
      seat: "worker-claude",
      runtime: "agy",
      name: "rh-w-3958",
      tab: "#3958",
      labels: expect.arrayContaining([
        "repo-harness.seat=worker-claude",
        "repo-harness.repository=1186405141",
        "repo-harness.issue=3958",
        "repo-harness.notify=on",
      ]),
    });
    expect(parsed.argv).toContain("REPO_HARNESS_SEAT=worker-claude");
    expect(parsed.argv).toContain("REPO_HARNESS_SEAT_EDIT_SCOPE=workspace");
    expect(parsed.argv[parsed.argv.indexOf("--model") + 1]).toBe("claude-opus-5-5-high");

    const launched = f.run(["launch", "worker-claude", "--repository-id", "1186405141", "--issue", "3958", "--cwd", f.cwd, "--task", "Implement #3958", "--json"]);
    expect(launched.status, launched.stderr).toBe(0);
    expect(JSON.parse(launched.stdout)).toMatchObject({
      ok: true,
      launch: { seat: "worker-claude", runtime: "agy", name: "rh-w-3958", tab: "#3958" },
      space: "sp1",
    });

    expect(seatPaneName({ prefix: "rh", seat: "worker-claude", issue: "3958" })).toBe("rh-w-3958");
    expect(seatTabName("worker-claude", { issue: "3958" })).toBe("#3958");
    expect(isWorkerSeat("worker-claude")).toBe(true);
    expect(isReviewSeat("worker-claude")).toBe(false);
    expect(isCouncilSeat("worker-claude")).toBe(false);
  }));

  test("rh seats set updates custom and built-in seats, and rh seats remove refuses routing or live terminal use", withAgySeat(f => {
    const configPath = join(f.home, ".repo-harness", "config.json");
    const add = f.run(["add", "worker-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high", "--json"]);
    expect(add.status, add.stderr).toBe(0);

    // Update custom seat tools and built-in seat effort.
    const setCustom = f.run(["set", "worker-claude", "--tools", "edit,net,read,shell", "--json"]);
    expect(setCustom.status, setCustom.stderr).toBe(0);
    expect(JSON.parse(setCustom.stdout)).toMatchObject({
      ok: true, action: "set", seat: "worker-claude", changed_keys: ["seats.custom.worker-claude.tools"],
    });
    const setBuiltin = f.run(["set", "worker-opus", "--effort", "medium", "--json"]);
    expect(setBuiltin.status, setBuiltin.stderr).toBe(0);
    expect(JSON.parse(setBuiltin.stdout)).toMatchObject({
      ok: true, action: "set", seat: "worker-opus", changed_keys: ["seats.worker-opus.effort"],
    });

    // Refuses removing a built-in seat.
    const removeBuiltin = f.run(["remove", "worker-opus"]);
    expect([removeBuiltin.status, JSON.parse(removeBuiltin.stderr).error]).toEqual([1, "seat_builtin_protected"]);

    // Put worker-claude into routing.important_deep: remove must refuse.
    const rawWithRoute = JSON.parse(readFileSync(configPath, "utf8"));
    rawWithRoute.seats.routing.important_deep = ["worker-claude", "worker-opus"];
    writeFileSync(configPath, JSON.stringify(rawWithRoute));
    const removeRouted = f.run(["remove", "worker-claude"]);
    expect([removeRouted.status, JSON.parse(removeRouted.stderr).error]).toEqual([1, "seat_in_use"]);
    expect(JSON.parse(removeRouted.stderr).message).toContain("important_deep");

    // Take worker-claude out of routing, then simulate a live hc terminal using worker-claude: remove must refuse.
    rawWithRoute.seats.routing.important_deep = ["worker-opus", "worker-neon-deep"];
    writeFileSync(configPath, JSON.stringify(rawWithRoute));
    const hcStub = join(f.home, "bin", "hc");
    writeFileSync(hcStub, `#!${process.execPath}
console.log(JSON.stringify({ terminals: [{ address: "t42", name: "rh-w-3958", state: "live", turn: 1, status: null, pid: 100, reason: null, labels: { "repo-harness.seat": "worker-claude" }, foreground: null, agent: null }] }));
`, { mode: 0o755 });
    const removeLive = f.run(["remove", "worker-claude"]);
    expect([removeLive.status, JSON.parse(removeLive.stderr).error]).toEqual([1, "seat_in_use"]);
    expect(JSON.parse(removeLive.stderr).message).toContain("t42");

    // Once no live terminal uses worker-claude, --dry-run keeps it and remove deletes it.
    writeFileSync(hcStub, `#!${process.execPath}\nconsole.log(JSON.stringify({ terminals: [] }));\n`, { mode: 0o755 });
    const dryRemove = f.run(["remove", "worker-claude", "--dry-run"]);
    expect(dryRemove.status, dryRemove.stderr).toBe(0);
    expect(dryRemove.stdout).toContain("after:  worker-claude: none");
    expect(JSON.parse(readFileSync(configPath, "utf8")).seats.custom?.["worker-claude"]).toBeDefined();

    const removed = f.run(["remove", "worker-claude", "--json"]);
    expect(removed.status, removed.stderr).toBe(0);
    expect(JSON.parse(removed.stdout)).toMatchObject({
      ok: true, action: "remove", seat: "worker-claude", changed_keys: ["seats.custom.worker-claude"],
    });
    expect(JSON.parse(readFileSync(configPath, "utf8")).seats.custom).toBeUndefined();
  }));

  test("rh seats add/set/remove refuse built-in id, bad pattern, out-of-catalog model, and stale revision without changing config", withAgySeat(f => {
    const configPath = join(f.home, ".repo-harness", "config.json");
    const beforeRaw = readFileSync(configPath, "utf8");
    const staleRev = `sha256:${"0".repeat(64)}`;
    const cases: readonly (readonly [string, string[], string])[] = [
      ["built-in id on add", ["add", "worker-opus", "--runtime", "claude", "--model", "opus"], "seat_id_invalid"],
      ["bad prefix pattern", ["add", "custom-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high"], "seat_id_invalid"],
      ["uppercase bad pattern", ["add", "worker-Claude", "--runtime", "agy", "--model", "claude-opus-5-5-high"], "seat_id_invalid"],
      ["too-long custom id", ["add", `worker-${"a".repeat(32)}`, "--runtime", "agy", "--model", "claude-opus-5-5-high"], "seat_id_invalid"],
      ["out-of-catalog agy model", ["add", "worker-claude", "--runtime", "agy", "--model", "not-in-catalog-model"], "seat_model_invalid"],
      ["out-of-catalog claude model", ["add", "worker-claude", "--runtime", "claude", "--model", "bogus-model"], "seat_model_invalid"],
      ["out-of-catalog model on set", ["set", "worker-opus", "--runtime", "claude", "--model", "bogus-model"], "seat_model_invalid"],
      ["stale expected revision on add", ["add", "worker-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high", "--expected-revision", staleRev], "revision_conflict"],
      ["stale expected revision on dry-run", ["add", "worker-claude", "--runtime", "agy", "--model", "claude-opus-5-5-high", "--expected-revision", staleRev, "--dry-run"], "revision_conflict"],
      ["stale expected revision on set", ["set", "worker-opus", "--effort", "medium", "--expected-revision", staleRev], "revision_conflict"],
    ];
    for (const [label, args, code] of cases) {
      const result = f.run(args);
      expect([label, result.status, result.stdout, JSON.parse(result.stderr).error]).toEqual([label, 1, "", code]);
    }
    expect(readFileSync(configPath, "utf8")).toBe(beforeRaw);
  }));

  test("resolveDefaultSeats resolves native-first routes from detected hosts and fails closed without inventing hosts (#4031)", () => {
    const claudeOk: SeatPoolProbe = {
      id: "claude", installation: "available", sign_in: "logged_in", models: "ok",
      listed: [{ id: "opus", disabled: false }, { id: "fable", disabled: false }],
    };
    const codexOk: SeatPoolProbe = {
      id: "codex", installation: "available", sign_in: "logged_in", models: "ok",
      listed: [{ id: "gpt-6.2-sol", disabled: false }, { id: "gpt-6.3-astra", disabled: false }],
    };
    const agyOk: SeatPoolProbe = {
      id: "agy", installation: "available", sign_in: "logged_in", models: "ok",
      listed: [
        { id: "gemini-4-neon-high", disabled: false },
        { id: "gemini-4-neon-xhigh", disabled: false },
        { id: "gemini-helium-xhigh", disabled: false },
        { id: "claude-opus-5-5-high", disabled: false },
      ],
    };
    const piMagpieOnly: SeatPoolProbe = {
      ...emptySeatPoolProbe("pi", "available"),
      piProviders: { zai: "available", magpie: "available", "google-ai-ultra": "provider_missing" },
    };
    const piUltraOnly: SeatPoolProbe = {
      ...emptySeatPoolProbe("pi", "available"),
      piProviders: { zai: "available", magpie: "provider_missing", "google-ai-ultra": "available" },
    };

    const both = [codexOk, piMagpieOnly];
    const nativeAstra = { runtime: "codex", model: "gpt-6.3-astra", effort: "high" } as const;
    const piAstra = { runtime: "pi", model: "magpie/codex/gpt-6.3-astra", effort: "high" } as const;
    const pool = buildSeatPool(DEFAULT_SEATS_CONFIG, both, new Date().toISOString());
    for (const seat of ["gatekeeper", "gatekeeper-fallback", "gatekeeper-light", "reviewer"]) {
      expect(pool.seats.find(row => row.seat === seat)!.pool.filter(entry => entry.account === "chatgpt")
        .map(entry => [entry.runtime, entry.model])).toEqual([["codex", nativeAstra.model], ["pi", piAstra.model]]);
    }
    expect(resolveCouncilMemberSeat("astra", DEFAULT_SEATS_CONFIG, {}, { probes: both })).toMatchObject(piAstra);
    expect(resolveCouncilMemberSeat("astra", DEFAULT_SEATS_CONFIG, {}, { probes: both, astraRuntime: "codex" })).toMatchObject(nativeAstra);
    expect(resolveCouncilMemberSeat("astra", DEFAULT_SEATS_CONFIG, {}, { probes: [codexOk, piUltraOnly] })).toMatchObject(nativeAstra);
    expect(() => resolveCouncilMemberSeat("astra", DEFAULT_SEATS_CONFIG, {}, { probes: [codexOk, piUltraOnly], astraRuntime: "pi" }))
      .toThrow(expect.objectContaining({ code: "seat_provider_unavailable" }));
    expect(resolveCouncilMemberSeat("astra", { ...DEFAULT_SEATS_CONFIG, council: { ...PI_COUNCIL, ...nativeAstra } }, {}, { probes: both }))
      .toMatchObject(nativeAstra);

    // Council preference does not affect the independent worker and review routes.
    const allHosts = resolveDefaultSeats([claudeOk, codexOk, agyOk, piMagpieOnly], {
      enabledRuntimes: ["antigravity", "claude", "codex", "pi"],
    });
    expect(allHosts.unavailable).toEqual({});
    expect(allHosts.seats.orchestrator).toMatchObject({ runtime: "claude", model: "opus" });
    expect(allHosts.seats.advisor).toMatchObject({ runtime: "agy", model: "gemini-4-neon-xhigh" });
    expect(allHosts.seats.worker).toMatchObject({ runtime: "codex", model: "gpt-6.3-astra" });
    expect(allHosts.seats["worker-light"]).toMatchObject({ runtime: "agy", model: "gemini-helium-xhigh" });
    expect(allHosts.seats["gatekeeper-light"]).toMatchObject({ runtime: "pi", model: "magpie/group/deepseek-v4.1-flash" });
    expect(allHosts.seats.reviewer).toMatchObject({ runtime: "claude", model: "opus" });

    // Claude + Codex with Antigravity disabled -> advisor falls back to Claude; Neon/light seats fail closed.
    const claudeCodex = resolveDefaultSeats([claudeOk, codexOk, emptySeatPoolProbe("agy", "not_installed"), emptySeatPoolProbe("pi", "not_installed")], {
      enabledRuntimes: ["claude", "codex"],
    });
    expect(claudeCodex.seats.advisor).toMatchObject({ runtime: "claude", model: "opus" });
    expect(claudeCodex.seats.worker).toMatchObject({ runtime: "codex", model: "gpt-6.3-astra" });
    expect(claudeCodex.seats["worker-deep"]).toBeNull();
    expect(claudeCodex.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(claudeCodex.seats.routing.simple_deep).toEqual(["worker-opus"]);
    expect(claudeCodex.seats.routing.simple_fast).toEqual(["worker"]);
    expect(claudeCodex.unavailable.advisor).toBeUndefined();
    expect(claudeCodex.unavailable["worker-neon"]).toContain("Antigravity is disabled in Hosts");
    expect(claudeCodex.unavailable["worker-light"]).toContain("No detected host can serve");

    // Pi + Magpie only -> Codex seats route via Magpie, worker-light via zai; Claude & Antigravity never route via Magpie.
    const piOnly = resolveDefaultSeats([
      emptySeatPoolProbe("claude", "not_installed"),
      emptySeatPoolProbe("codex", "not_installed"),
      emptySeatPoolProbe("agy", "not_installed"),
      piMagpieOnly,
    ], { enabledRuntimes: [] });
    expect(piOnly.seats.worker).toMatchObject({ runtime: "pi", model: "magpie/codex/gpt-6.3-astra" });
    expect(piOnly.seats["worker-deep"]).toBeNull();
    expect(piOnly.resolved["worker-deep"]).toEqual({ status: "optional_off", seat: null });
    expect(piOnly.seats.gatekeeper).toMatchObject({ runtime: "pi", model: "magpie/codex/gpt-6.3-astra" });
    expect(piOnly.seats["worker-light"]).toMatchObject({ runtime: "pi", model: "zai/glm-5.3-flash" });
    expect(piOnly.seats["gatekeeper-light"]).toMatchObject({ runtime: "pi", model: "magpie/group/deepseek-v4.1-flash" });
    for (const id of ["orchestrator", "advisor", "worker-opus", "worker-neon", "worker-neon-deep", "reviewer"] as const) {
      expect(piOnly.unavailable[id], id).toContain("No detected host can serve");
      expect(piOnly.unavailable[id], id).not.toContain("magpie");
    }

    // Stored worker-deep configured with gpt-6.2-sol decodes cleanly and is marked outside_recommendations in the seat pool (#4181).
    expect(SEAT_RECOMMENDED_MODELS["worker-deep"]).toEqual([
      { runtime: "claude", model: "opus" },
      { runtime: "agy", model: "gemini-4-neon-xhigh" },
      { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", effort: "xhigh" },
      { runtime: "codex", model: "gpt-6.3-astra" },
    ]);
    const storedSolDeep = decodeSeatsConfig({ ...DEFAULT_SEATS_CONFIG, "worker-deep": { ...DEFAULT_SEATS_CONFIG.worker, model: "gpt-6.2-sol", effort: "high" } });
    const solDeepPool = buildSeatPool(storedSolDeep, [claudeOk, codexOk, emptySeatPoolProbe("agy", "not_installed"), emptySeatPoolProbe("pi", "not_installed")], "2026-12-09T00:00:00.000Z");
    expect(solDeepPool.seats.find(row => row.seat === "worker-deep")?.configured).toEqual({
      field: "seats.worker-deep.model", table_entry: false, in_pool: false, reason: "outside_recommendations",
    });
    const fromPool = resolveDefaultSeatsFromPool(solDeepPool, { enabledRuntimes: ["claude", "codex"] });
    expect(fromPool.seats["worker-deep"]).toBeNull();
    expect(fromPool.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(fromPool.seats.routing.simple_fast).toEqual(["worker"]);

    // Existing active owner override on worker-deep with absent seats decodes cleanly against prior base defaults,
    // while an explicit seats["worker-deep"]: null with an active override still fails closed (#4181 R1).
    const astraDeepOverride = {
      runtime: "codex" as const,
      model: "gpt-6.3-astra",
      effort: "medium",
      authorized_at: "2026-12-08T12:00:00.000Z",
      instruction: "Authorize Astra for worker-deep",
    };
    const overrideOnlyDeep = decodeEffectiveSeats({ seat_overrides: { "worker-deep": astraDeepOverride } });
    expect(overrideOnlyDeep.seats["worker-deep"]).toMatchObject({
      runtime: "codex",
      model: "gpt-6.3-astra",
      effort: "medium",
      tools: DEFAULT_SEATS_CONFIG.worker.tools,
      fleet: DEFAULT_SEATS_CONFIG.worker.fleet,
    });
    expect(() => decodeEffectiveSeats({
      seats: { ...DEFAULT_SEATS_CONFIG, "worker-deep": null },
      seat_overrides: { "worker-deep": astraDeepOverride },
    })).toThrow("seat_overrides_invalid");

    // Active owner overrides keep worker-neon-deep and worker-light in derived default routing chains (live and cached),
    // while inactive overrides stay pruned (#4181 R1).
    const opusNeonDeepOverride = {
      runtime: "claude" as const,
      model: "opus",
      effort: "high",
      authorized_at: "2026-12-08T12:00:00.000Z",
      instruction: "Authorize Claude Opus for worker-neon-deep",
    };
    const solLightOverride = {
      runtime: "codex" as const,
      model: "gpt-6.2-sol",
      effort: "high",
      authorized_at: "2026-12-08T12:00:00.000Z",
      instruction: "Authorize Codex Sol for worker-light",
    };
    const claudeCodexProbes = [claudeOk, codexOk, emptySeatPoolProbe("agy", "not_installed"), emptySeatPoolProbe("pi", "not_installed")] as const;
    const activeOverrides = { "worker-neon-deep": opusNeonDeepOverride, "worker-light": solLightOverride };
    const overriddenDefaults = resolveDefaultSeats(claudeCodexProbes, {
      enabledRuntimes: ["claude", "codex"],
      overrides: activeOverrides,
    });
    expect(overriddenDefaults.seats.routing.important_deep).toEqual(["worker-opus", "worker-neon-deep"]);
    expect(overriddenDefaults.seats.routing.simple_deep).toEqual(["worker-neon-deep", "worker-opus"]);
    expect(overriddenDefaults.seats.routing.simple_fast).toEqual(["worker-light", "worker"]);
    const inactiveDefaults = resolveDefaultSeats(claudeCodexProbes, {
      enabledRuntimes: ["claude", "codex"],
      overrides: {
        "worker-neon-deep": { ...opusNeonDeepOverride, active: false },
        "worker-light": { ...solLightOverride, active: false },
      },
    });
    expect(inactiveDefaults.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(inactiveDefaults.seats.routing.simple_deep).toEqual(["worker-opus"]);
    expect(inactiveDefaults.seats.routing.simple_fast).toEqual(["worker"]);
    // Non-Tier-S active overrides (e.g. codex gpt-6.2-sol or reduced-effort Opus) do NOT keep unavailable
    // optional seats in derived deep chains, while non-deep overrides (worker-light) still stay (#4181 R2).
    const solNeonDeepOverride = {
      runtime: "codex" as const,
      model: "gpt-6.2-sol",
      effort: "high",
      authorized_at: "2026-12-08T12:00:00.000Z",
      instruction: "Authorize Codex Sol for worker-neon-deep",
    };
    const nonTierSDeepDefaults = resolveDefaultSeats(claudeCodexProbes, {
      enabledRuntimes: ["claude", "codex"],
      overrides: { "worker-neon-deep": solNeonDeepOverride, "worker-light": solLightOverride },
    });
    expect(nonTierSDeepDefaults.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(nonTierSDeepDefaults.seats.routing.simple_deep).toEqual(["worker-opus"]);
    expect(nonTierSDeepDefaults.seats.routing.simple_fast).toEqual(["worker-light", "worker"]);
    const reducedEffortOpusDefaults = resolveDefaultSeats(claudeCodexProbes, {
      enabledRuntimes: ["claude", "codex"],
      overrides: { "worker-neon-deep": { ...opusNeonDeepOverride, effort: "medium" } },
    });
    expect(reducedEffortOpusDefaults.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(reducedEffortOpusDefaults.seats.routing.simple_deep).toEqual(["worker-opus"]);
    const cachedWithOverrides = resolveDefaultSeatsFromPool(solDeepPool, {
      enabledRuntimes: ["claude", "codex"],
      overrides: activeOverrides,
    });
    expect(cachedWithOverrides.seats.routing.simple_deep).toEqual(["worker-neon-deep", "worker-opus"]);
    expect(cachedWithOverrides.seats.routing.simple_fast).toEqual(["worker-light", "worker"]);
    const cachedWithSolDeepOverride = resolveDefaultSeatsFromPool(solDeepPool, {
      enabledRuntimes: ["claude", "codex"],
      overrides: { "worker-neon-deep": solNeonDeepOverride, "worker-light": solLightOverride },
    });
    expect(cachedWithSolDeepOverride.seats.routing.important_deep).toEqual(["worker-opus"]);
    expect(cachedWithSolDeepOverride.seats.routing.simple_deep).toEqual(["worker-opus"]);
    expect(cachedWithSolDeepOverride.seats.routing.simple_fast).toEqual(["worker-light", "worker"]);

    // End-to-end readSeatsConfiguration (quota path) + rh seats argv worker/worker-deep on override-only default configs (#4181 R1).
    const overrideHome = mkdtempSync(join(tmpdir(), "seats-default-overrides-"));
    try {
      mkdirSync(join(overrideHome, ".repo-harness"), { recursive: true });
      writeFileSync(join(overrideHome, ".repo-harness", "config.json"), JSON.stringify({
        agents: { enabled: ["claude", "codex"], uses: { review: [] } },
        seat_overrides: { "worker-deep": astraDeepOverride, ...activeOverrides },
      }));
      const read = readSeatsConfiguration({ HOME: overrideHome }, { probes: claudeCodexProbes });
      expect(read.seats["worker-deep"]).toMatchObject({ runtime: "codex", model: "gpt-6.3-astra", effort: "medium" });
      expect(read.seats.routing.simple_deep).toEqual(["worker-neon-deep", "worker-opus"]);
      expect(read.seats.routing.simple_fast).toEqual(["worker-light", "worker"]);
      const quotas = seatAccountQuotas([], read.seats.routing);
      expect(selectSeatRoute("simple_deep", read.seats, quotas, undefined, undefined, read.overrides).id).toBe("worker-neon-deep");
      expect(selectSeatRoute("simple_fast", read.seats, quotas, undefined, undefined, read.overrides).id).toBe("worker-light");
      const codexBin = join(overrideHome, "bin");
      mkdirSync(codexBin, { recursive: true });
      writeFileSync(join(codexBin, "codex"), `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "--version") { console.log("codex-cli 99.0.0"); process.exit(0); }
if (args === "app-server --help") { console.log("Usage: codex app-server"); process.exit(0); }
if (args === "login status") { console.error("Logged in using ChatGPT"); process.exit(0); }
if (args !== "app-server --listen stdio://" && args !== "app-server") process.exit(9);
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "model/list") out({ id: m.id, result: { data: [{ model: "gpt-6.2-sol" }, { model: "gpt-6.3-astra" }], nextCursor: null } });
  else if (m.method === "config/read") out({ id: m.id, result: { config: { model: "gpt-6.2-sol" } } });
  else if (m.method === "account/rateLimits/read") {
    out({ id: m.id, result: { rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 4 * 3600 },
      secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 48 * 3600 },
      credits: { hasCredits: false, unlimited: false, balance: null },
      planType: "pro",
      rateLimitReachedType: null,
    } } });
  }
});
`, { mode: 0o755 });
      const isolatedEnv = { HOME: overrideHome, REPO_HARNESS_HOME: join(overrideHome, "state"), PATH: [codexBin, "/usr/bin", "/bin"].join(delimiter), TMPDIR: overrideHome };
      const workerArgv = spawnSync(process.execPath, [CLI, "seats", "argv", "worker", "--json"], { env: isolatedEnv, encoding: "utf8", timeout: 40_000 });
      expect(workerArgv.status, workerArgv.stderr).toBe(0);
      expect(JSON.parse(workerArgv.stdout)).toMatchObject({ seat: "worker", runtime: "codex" });
      const deepArgv = spawnSync(process.execPath, [CLI, "seats", "argv", "worker-deep", "--json"], { env: isolatedEnv, encoding: "utf8", timeout: 40_000 });
      expect(deepArgv.status, deepArgv.stderr).toBe(0);
      expect(JSON.parse(deepArgv.stdout)).toMatchObject({
        seat: "worker-deep",
        runtime: "codex",
        argv: expect.arrayContaining(["-m", "gpt-6.3-astra", 'model_reasoning_effort="medium"']),
      });
    } finally {
      rmSync(overrideHome, { recursive: true, force: true });
    }

    // Only the fleet-free Helium defaults can use Google AI Ultra.
    const ultraOnly = resolveDefaultSeats([
      emptySeatPoolProbe("claude", "not_installed"),
      emptySeatPoolProbe("codex", "not_installed"),
      emptySeatPoolProbe("agy", "not_installed"),
      piUltraOnly,
    ], { enabledRuntimes: [] });
    for (const id of ["orchestrator", "advisor", "worker-neon"] as const) {
      expect(ultraOnly.unavailable[id]).toContain(SEAT_POOL_REASONS.pi_ultra_fleet_unsupported);
    }
    expect(ultraOnly.seats["worker-light"]).toMatchObject({ runtime: "pi", model: "google-ai-ultra/gemini-helium", effort: "xhigh" });
    expect(ultraOnly.unavailable.worker).toContain("No detected host can serve");
    expect(ultraOnly.unavailable.reviewer).toContain("No detected host can serve");

    // Claude default advisor fallback also carries gh so advisor-plan/decision posts stay permitted.
    const claudeOnly = resolveDefaultSeats([
      claudeOk,
      emptySeatPoolProbe("codex", "not_installed"),
      emptySeatPoolProbe("agy", "not_installed"),
      emptySeatPoolProbe("pi", "not_installed"),
    ], { enabledRuntimes: [] });
    expect(claudeOnly.seats.advisor).toMatchObject({ runtime: "claude", model: "opus" });
    expect(claudeOnly.seats.advisor.tools).toContain("gh");

    // Disabled host in agents.enabled is skipped in favor of an enabled detected fallback.
    const codexDisabled = resolveDefaultSeatRoute("worker", [codexOk, piMagpieOnly], { enabledRuntimes: ["claude", "pi"] });
    expect(codexDisabled).toEqual({ status: "resolved", seat: expect.objectContaining({ runtime: "pi", model: "magpie/codex/gpt-6.3-astra" }) });

    // No hosts detected -> every non-optional built-in seat fails closed; optional seats stay off.
    const none = resolveDefaultSeats([
      emptySeatPoolProbe("claude", "not_installed"),
      emptySeatPoolProbe("codex", "not_installed"),
      emptySeatPoolProbe("agy", "not_installed"),
      emptySeatPoolProbe("pi", "not_installed"),
    ], { enabledRuntimes: [] });
    for (const id of SEAT_IDS) {
      if (id === "council" || id === "gatekeeper-fallback" || id === "worker-deep") {
        expect(none.resolved[id]).toEqual({ status: "optional_off", seat: null });
      } else {
        expect(none.resolved[id].status, id).toBe("unavailable");
        expect(none.unavailable[id], id).toContain(`the default ${id} seat`);
      }
    }
  });

  test("seats argv, launch, and council resolve absent seats from detected hosts, fail closed with no hosts, and keep saved seats (#4031)", () => {
    const home = mkdtempSync(join(tmpdir(), "seats-detected-hosts-"));
    const bin = join(home, "bin");
    try {
      mkdirSync(bin, { recursive: true });
      const gitBin = Bun.which("git");
      if (gitBin !== null) symlinkSync(gitBin, join(bin, "git"));
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "good-shell", GOOD_PROBE_OUTPUT) }));
      mkdirSync(join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi"), { recursive: true });
      writeFileSync(join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts"), "");

      withRepository(home, "rh", cwd => {
        const runIsolated = (args: string[]) => {
          const { CLAUDE_CONFIG_DIR: _c, PI_CODING_AGENT_DIR: _p, ...base } = process.env;
          return spawnSync(process.execPath, [CLI, "seats", ...args], {
            cwd,
            env: {
              ...base,
              HOME: home,
              REPO_HARNESS_HOME: join(home, ".repo-harness"),
              BUN_INSTALL: join(home, ".bun"),
              // The Herdr space resolves through the seat folder's git repository (#4067); PATH holds only the fakes.
              REPO_HARNESS_GIT_BIN: Bun.which("git")!,
              PATH: bin,
            },
            encoding: "utf8",
          });
        };

        // 1) No detected hosts and no saved seats -> argv and launch fail closed without inventing a host.
        for (const args of [
          ["argv", "worker", "--json"],
          ["argv", "orchestrator", "--json"],
          ["launch", "worker", "--cwd", cwd, "--task", "Check host detection", "--json"],
        ]) {
          const res = runIsolated(args);
          expect([args.join(" "), res.status, JSON.parse(res.stderr).error]).toEqual([args.join(" "), 1, "seat_provider_unavailable"]);
          expect(JSON.parse(res.stderr).message).toContain("No detected host can serve");
        }

        // 2) Pi + Magpie only (no claude/codex/agy, no saved seats) -> Codex seats use Pi+Magpie, unauthenticated Z.ai falls through to Magpie, Claude seats fail closed.
        const magpieExtension = join(home, ".pi", "agent", "extensions", "magpie.ts");
        const hookExtension = join(home, ".bun", "install", "global", "node_modules", "repo-harness", "src", "pi", "extension.ts");
        mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
        writeFileSync(magpieExtension, "");
        const writeFakePi = (opts: { readonly zaiReady: boolean; readonly ultraReady?: boolean }) => {
          writeFileSync(join(bin, "pi"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === 'list') {
  console.log("No packages installed.");
  process.exit(0);
}
if (args === 'auth check --provider google-ai-ultra --json --no-refresh') {
  console.log(JSON.stringify(${opts.ultraReady ? "{ status: 'ready', provider: 'google-ai-ultra' }" : "{ status: 'not_ready', provider: 'google-ai-ultra' }"}));
  process.exit(${opts.ultraReady ? 0 : 1});
}
if (args === 'auth check --provider zai --json --no-refresh') {
  console.log(JSON.stringify(${opts.zaiReady ? "{ status: 'ready', provider: 'zai', authType: 'api_key' }" : "{ status: 'not_ready', provider: 'zai', reason: 'credentials_not_configured' }"}));
  process.exit(${opts.zaiReady ? 0 : 1});
}
process.exit(0);
`, { mode: 0o755 });
        };
        writeFakePi({ zaiReady: false });
        writeFileSync(join(bin, "herdr-app"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "ls") { console.log(JSON.stringify({ spaces: [{ id: "sp1", name: "work", folder: ${JSON.stringify(cwd)}, tabs: [] }] })); process.exit(0); }
console.log(JSON.stringify({ tab: "tb1", pane: "pn1", terminal: "t1", space: "sp1" }));
`, { mode: 0o755 });
        writeFileSync(join(bin, "hc"), `#!${process.execPath}
console.log(JSON.stringify({ terminals: [] }));
`, { mode: 0o755 });

        const piWorker = runIsolated(["argv", "worker", "--json"]);
        expect(piWorker.status, piWorker.stderr).toBe(0);
        const piWorkerOut = JSON.parse(piWorker.stdout);
        expect(piWorkerOut).toMatchObject({ source: "defaults", runtime: "pi" });
        expect(piWorkerOut.argv).toContain("magpie");
        expect(piWorkerOut.argv).toContain("codex/gpt-6.3-astra");

        // Pi Magpie gatekeeper keeps review isolation flags AND loads both the hook and Magpie provider extensions via -e.
        const piGatekeeper = runIsolated(["argv", "gatekeeper", "--pr", "4031", "--json"]);
        expect(piGatekeeper.status, piGatekeeper.stderr).toBe(0);
        const piGatekeeperArgs = bare(JSON.parse(piGatekeeper.stdout).argv);
        expect(piGatekeeperArgs).toEqual(expect.arrayContaining([
          "--no-extensions", "-e", hookExtension, "-e", magpieExtension,
          "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
        ]));

        // Unauthenticated Z.ai skips zai/glm-5.3-flash and falls through to Pi+Magpie.
        const piLightMagpie = runIsolated(["argv", "worker-light", "--json"]);
        expect(piLightMagpie.status, piLightMagpie.stderr).toBe(0);
        expect(JSON.parse(piLightMagpie.stdout)).toMatchObject({ source: "defaults", runtime: "pi" });
        expect(JSON.parse(piLightMagpie.stdout).argv).toContain("group/deepseek-v4.1-flash");

        // Once Pi confirms Z.ai auth, worker-light selects zai/glm-5.3-flash.
        writeFakePi({ zaiReady: true });
        const piLightZai = runIsolated(["argv", "worker-light", "--json"]);
        expect(piLightZai.status, piLightZai.stderr).toBe(0);
        expect(JSON.parse(piLightZai.stdout).argv).toContain("glm-5.3-flash");

        // Pi with neither Z.ai auth nor Magpie fails closed on worker-light.
        rmSync(magpieExtension, { force: true });
        writeFakePi({ zaiReady: false });
        const piLightMissing = runIsolated(["argv", "worker-light", "--json"]);
        expect([piLightMissing.status, JSON.parse(piLightMissing.stderr).error]).toEqual([1, "seat_provider_unavailable"]);

        // Ultra can run a fleet-free light review. The default advisor has a fleet.
        writeFakePi({ zaiReady: false, ultraReady: true });
        mkdirSync(join(home, ".repo-harness"), { recursive: true });
        writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
          agents: { enabled: ["pi"], uses: { review: [] } },
        }));
        const piLightUltraReview = runIsolated(["argv", "gatekeeper-light", "--pr", "4031", "--json"]);
        expect(piLightUltraReview.status, piLightUltraReview.stderr).toBe(0);
        const piLightUltraArgs = bare(JSON.parse(piLightUltraReview.stdout).argv);
        expect(piLightUltraArgs).toContain("google-ai-ultra");
        expect(piLightUltraArgs.filter(arg => arg === "-e")).toHaveLength(1);
        expect(piLightUltraArgs).toEqual(expect.arrayContaining([
          "--no-extensions", "-e", hookExtension,
          "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
        ]));
        const piAdvisor = runIsolated(["argv", "advisor", "--json"]);
        expect([piAdvisor.status, JSON.parse(piAdvisor.stderr).error]).toEqual([1, "seat_provider_unavailable"]);
        expect(JSON.parse(piAdvisor.stderr).message).toContain(SEAT_POOL_REASONS.pi_ultra_fleet_unsupported);

        // Active owner overrides with absent config.seats apply to DEFAULT_SEATS_CONFIG, not detected defaults:
        // (a) Claude worker-neon override keeps agy preset tools/empty fleet when Pi google-ai-ultra is detected.
        // (b) Pi advisor override succeeds when Claude is detected (no seat_tool_not_allowed), and Claude default advisor carries gh.
        writeFileSync(join(bin, "claude"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '--version') { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (args === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (!args.startsWith('-p --input-format stream-json')) process.exit(9);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.request?.subtype === 'list_models') {
    console.log(JSON.stringify({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: { models: [{ value: 'opus' }, { value: 'sonnet' }] } } }));
  }
});
`, { mode: 0o755 });
        writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
          agents: { enabled: ["claude", "pi"], uses: { review: [] } },
        }));
        const claudeAdvisor = runIsolated(["argv", "advisor", "--json"]);
        expect(claudeAdvisor.status, claudeAdvisor.stderr).toBe(0);
        const claudeAdvisorArgs = JSON.parse(claudeAdvisor.stdout).argv as string[];
        expect(JSON.parse(claudeAdvisor.stdout)).toMatchObject({ source: "defaults", runtime: "claude" });
        const claudeAdvisorTools = claudeAdvisorArgs.find(arg => arg.startsWith("REPO_HARNESS_SEAT_TOOLS="));
        expect(claudeAdvisorTools).toContain("gh");
        expect(() => assertBoardPostSeat("advisor-plan", {
          REPO_HARNESS_SEAT: "advisor",
          REPO_HARNESS_SEAT_TOOLS: claudeAdvisorTools!.slice("REPO_HARNESS_SEAT_TOOLS=".length),
        })).not.toThrow();

        writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({
          agents: { enabled: ["claude", "pi"], uses: { review: [] } },
          seat_overrides: {
            advisor: { runtime: "pi", model: "magpie/codex/gpt-6.2-sol", effort: "high", authorized_at: "2026-12-06T00:00:00.000Z", instruction: "Use Pi advisor" },
            "worker-neon": { runtime: "claude", model: "sonnet", effort: "high", authorized_at: "2026-12-06T00:00:00.000Z", instruction: "Use Claude worker-neon" },
          },
        }));
        const overriddenAdvisor = runIsolated(["argv", "advisor", "--json"]);
        expect(overriddenAdvisor.status, overriddenAdvisor.stderr).toBe(0);
        const overriddenAdvisorOut = JSON.parse(overriddenAdvisor.stdout);
        expect(overriddenAdvisorOut).toMatchObject({ runtime: "pi", ownerOverride: { seat: "advisor", runtime: "pi" } });
        expect(overriddenAdvisorOut.argv).toContain(`REPO_HARNESS_SEAT_TOOLS=${AGY_ADVISOR_SEAT_TOOLS.join(",")}`);

        const overriddenNeon = runIsolated(["argv", "worker-neon", "--json"]);
        expect(overriddenNeon.status, overriddenNeon.stderr).toBe(0);
        const overriddenNeonOut = JSON.parse(overriddenNeon.stdout);
        const overriddenNeonArgs = overriddenNeonOut.argv as string[];
        expect(overriddenNeonOut).toMatchObject({ runtime: "claude", ownerOverride: { seat: "worker-neon", runtime: "claude" } });
        expect(overriddenNeonArgs).toContain("--strict-mcp-config");
        expect(overriddenNeonArgs).not.toContain("Agent");
        expect(overriddenNeonArgs).not.toContain("TaskCreate");
        expect(overriddenNeonOut.brief).toContain("You have no sub-agents.");
        expect(AGY_WORKER_SEAT_TOOLS).not.toContain("mcp");

        // Restore Pi+Magpie-only state for the remaining assertions.
        rmSync(join(bin, "claude"), { force: true });
        rmSync(join(home, ".repo-harness", "config.json"), { force: true });
        writeFileSync(magpieExtension, "");
        writeFakePi({ zaiReady: false });

        const missingClaude = runIsolated(["argv", "orchestrator", "--json"]);
        expect([missingClaude.status, JSON.parse(missingClaude.stderr).error]).toEqual([1, "seat_provider_unavailable"]);
        expect(JSON.parse(missingClaude.stderr).message).not.toContain("magpie");

        const piLaunch = runIsolated(["launch", "worker", "--cwd", cwd, "--task", "Run on Pi Magpie", "--json"]);
        expect(piLaunch.status, piLaunch.stderr).toBe(0);
        const piLaunchOut = JSON.parse(piLaunch.stdout);
        expect(piLaunchOut).toMatchObject({ ok: true, launch: { seat: "worker", runtime: "pi", source: "defaults" } });
        expect(piLaunchOut.launch.argv).toContain("magpie");
        expect(piLaunchOut.launch.argv).toContain("codex/gpt-6.3-astra");

        const astraDry = runIsolated(["council", "--issue", "4031", "--members", "astra", "--repository-id", "1186405141", "--dry-run", "--json"]);
        expect(astraDry.status, astraDry.stderr).toBe(0);
        expect(JSON.parse(astraDry.stdout).members[0]).toMatchObject({ member: "astra", runtime: "pi", model: "magpie/codex/gpt-6.3-astra" });

        const fableDry = runIsolated(["council", "--issue", "4031", "--members", "fable", "--repository-id", "1186405141", "--dry-run", "--json"]);
        expect([fableDry.status, JSON.parse(fableDry.stderr).error]).toEqual([1, "seat_provider_unavailable"]);

        // 3) Explicit saved config.seats stays unchanged even when its configured host is absent.
        mkdirSync(join(home, ".repo-harness"), { recursive: true });
        writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
        const explicitWorker = runIsolated(["argv", "worker", "--json"]);
        expect(explicitWorker.status, explicitWorker.stderr).toBe(0);
        expect(JSON.parse(explicitWorker.stdout)).toMatchObject({ source: "seats", runtime: "codex" });
        expect(JSON.parse(explicitWorker.stdout).argv).toContain("gpt-6.3-astra");
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("rh seats add and set on unsaved seats preserve detected advisor and worker-light routes instead of writing the static preset (#4031)", () => {
    const home = mkdtempSync(join(tmpdir(), "seats-add-detected-"));
    const bin = join(home, "bin");
    try {
      mkdirSync(bin, { recursive: true });
      const gitBin = Bun.which("git");
      if (gitBin !== null) symlinkSync(gitBin, join(bin, "git"));
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "good-shell", GOOD_PROBE_OUTPUT) }));
      writeFileSync(join(bin, "claude"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '--version') { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (args === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (!args.startsWith('-p --input-format stream-json')) process.exit(9);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.request?.subtype === 'list_models') {
    console.log(JSON.stringify({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: { models: [{ value: 'opus' }, { value: 'sonnet' }] } } }));
  }
});
`, { mode: 0o755 });
      writeFileSync(join(bin, "codex"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === '--version') { console.log('codex-cli 99.0.0'); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') console.log(JSON.stringify({ id: msg.id, result: {} }));
  if (msg.method === 'model/list') console.log(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-6.2-sol' }], nextCursor: null } }));
  if (msg.method === 'config/read') console.log(JSON.stringify({ id: msg.id, result: { config: { model: 'gpt-6.2-sol' } } }));
});
`, { mode: 0o755 });
      writeFileSync(join(bin, "pi"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === 'list') {
  console.log("No packages installed.");
  process.exit(0);
}
if (args === 'auth check --provider google-ai-ultra --json --no-refresh') {
  console.log(JSON.stringify({ status: 'ready', provider: 'google-ai-ultra' }));
  process.exit(0);
}
if (args === 'auth check --provider zai --json --no-refresh') {
  console.log(JSON.stringify({ status: 'not_ready', provider: 'zai', reason: 'credentials_not_configured' }));
  process.exit(1);
}
process.exit(0);
`, { mode: 0o755 });
      const configPath = join(home, ".repo-harness", "config.json");
      const writeUnsavedConfig = () => {
        mkdirSync(dirname(configPath), { recursive: true });
        writeFileSync(configPath, JSON.stringify({
          agents: { enabled: ["antigravity", "claude", "codex", "pi"], uses: { review: [] } },
        }));
      };
      writeUnsavedConfig();

      withRepository(home, "rh", cwd => {
        const runIsolated = (args: string[]) => {
          const { CLAUDE_CONFIG_DIR: _c, PI_CODING_AGENT_DIR: _p, OAR_ANTIGRAVITY_BIN: _a, ...base } = process.env;
          return spawnSync(process.execPath, [CLI, "seats", ...args], {
            cwd,
            env: {
              ...base,
              HOME: home,
              REPO_HARNESS_HOME: join(home, ".repo-harness"),
              BUN_INSTALL: join(home, ".bun"),
              PATH: bin,
            },
            encoding: "utf8",
          });
        };

        // `rh seats add` on unsaved Seats preserves the detected Claude advisor and Pi worker-light routes.
        const added = runIsolated(["add", "worker-extra", "--runtime", "claude", "--model", "opus", "--json"]);
        expect(added.status, added.stderr).toBe(0);
        const afterAdd = JSON.parse(readFileSync(configPath, "utf8")).seats;
        expect(afterAdd.advisor).toMatchObject({ runtime: "claude", model: "opus" });
        expect(afterAdd["worker-light"]).toMatchObject({ runtime: "pi", model: "google-ai-ultra/gemini-helium" });
        expect(afterAdd.custom["worker-extra"]).toMatchObject({ runtime: "claude", model: "opus" });

        const advisorArgv = runIsolated(["argv", "advisor", "--json"]);
        expect(advisorArgv.status, advisorArgv.stderr).toBe(0);
        expect(JSON.parse(advisorArgv.stdout)).toMatchObject({ source: "seats", runtime: "claude" });

        // 2) `rh seats set` on unsaved Seats also seeds from detected routes rather than the static preset.
        writeUnsavedConfig();
        const updated = runIsolated(["set", "worker", "--runtime", "claude", "--model", "opus", "--json"]);
        expect(updated.status, updated.stderr).toBe(0);
        const afterSet = JSON.parse(readFileSync(configPath, "utf8")).seats;
        expect(afterSet.worker).toMatchObject({ runtime: "claude", model: "opus" });
        expect(afterSet.advisor).toMatchObject({ runtime: "claude", model: "opus" });
        expect(afterSet["worker-light"]).toMatchObject({ runtime: "pi", model: "google-ai-ultra/gemini-helium" });
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("OS seat sandbox wraps darwin/linux launches, keeps win32 unwrapped, composes Codex outer Seatbelt, and honors dry-run (#4049)", async () => {
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, runtime: "claude" as const, model: "opus", effort: "high" },
      advisor: { ...DEFAULT_SEATS_CONFIG.advisor, runtime: "pi" as const, model: "magpie/codex/gpt-6.2-sol", effort: "high" },
      worker: { ...DEFAULT_SEATS_CONFIG.worker, runtime: "codex" as const, model: "gpt-6.2-sol", effort: "high", tools: ["edit", "read", "shell"] as const },
      reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: "codex" as const, model: "gpt-6.2-sol", effort: "high", tools: ["read", "shell"] as const },
    };
    const providerUnavailable = (message: string) => new Error(message);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seats-sandbox-4049-")));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const worktree = join(root, "worktree.with-dots");
    const scratch = join(root, "tmp");
    try {
      for (const dir of [join(home, ".repo-harness"), join(home, ".pi", "agent"), repo, scratch]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, ".repo-harness", "config.json"), JSON.stringify({ seats }));
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: stubShell(home, "good-shell", GOOD_PROBE_OUTPUT) }));
      git(repo, "init", "-q");
      git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
      git(repo, "worktree", "add", "-q", worktree);
      const at = "2026-11-03T00:00:00.000Z";
      writeFileSync(join(home, ".repo-harness", "registered-repos.json"), JSON.stringify({
        version: 1, authorizationRevision: 0,
        repos: [{ id: repoHarnessRepoIdFor(repo), path: repo, accessMode: "read_only", source: "manual", registeredAt: at, lastSeenAt: at, panePrefix: "rh" }],
      }));
      const {
        PI_CODING_AGENT_DIR: _piDir,
        CLAUDE_CONFIG_DIR: _claudeDir,
        CODEX_HOME: _codexHome,
        GH_CONFIG_DIR: _ghDir,
        XDG_CONFIG_HOME: _xdgConfig,
        REPO_HARNESS_WORKTREE_ROOT: _wtRoot,
        HC_SOCKET: _hcSocket,
        ...baseEnv
      } = process.env;
      const env: NodeJS.ProcessEnv = { ...baseEnv, ...registryEnv(home), TMPDIR: scratch };

      // 1) darwin: Codex worker uses outer Seatbelt + `-s danger-full-access`, includes worktree & git common dir, and exposes unwrapped agentArgv + sandboxWrap.
      const darwinWorker = await effectiveSeatLaunch("worker", { repositoryId: "1186405141", issue: "4049" }, env, worktree, {
        platform: "darwin", providerUnavailable,
      });
      const sbIdx = darwinWorker.launch.argv.indexOf("/usr/bin/sandbox-exec");
      expect(sbIdx).toBeGreaterThan(-1);
      const policyPath = darwinWorker.launch.argv[sbIdx + 2]!;
      expect(existsSync(policyPath)).toBe(true);
      const policyText = readFileSync(policyPath, "utf8");
      expect(policyText.startsWith(`${SEAT_SANDBOX_SBPL_HEADER}\n`)).toBe(true);
      expect(policyText).toContain(`(subpath ${JSON.stringify(realpathSync(worktree))})`);
      expect(policyText).toContain(`(subpath ${JSON.stringify(realpathSync(join(repo, ".git")))})`);
      expect(darwinWorker.agentArgv[0]).toBe("env");
      expect(darwinWorker.agentArgv).toContain("danger-full-access");
      expect(darwinWorker.agentArgv).not.toContain("workspace-write");
      const reviewCwd = realpathSync(worktree);
      const codexTrustArgs = ["--cd", reviewCwd, "-c", `projects={${JSON.stringify(reviewCwd)}={trust_level="untrusted"}}`];
      expect(darwinWorker.sandboxWrap(["/bin/true"])).toEqual(["/usr/bin/sandbox-exec", "-f", policyPath, "/bin/true"]);

      // 2) darwin: orchestrator denies repoRoot while re-allowing gitCommonDir; reviewer denies worktree & gitCommonDir and omits raw /tmp; advisor gets /tmp/rh-triage only.
      const darwinOrch = await effectiveSeatLaunch("orchestrator", {}, env, repo, { platform: "darwin", providerUnavailable });
      const orchPolicy = readFileSync(darwinOrch.launch.argv[2]!, "utf8");
      const orchDenyIdx = orchPolicy.indexOf("(deny file-write*\n");
      const orchReallowIdx = orchPolicy.indexOf("(allow file-write*\n", orchDenyIdx);
      expect(orchDenyIdx).toBeGreaterThan(-1);
      expect(orchReallowIdx).toBeGreaterThan(orchDenyIdx);
      expect(orchPolicy.slice(orchDenyIdx, orchReallowIdx)).toContain(`(subpath ${JSON.stringify(realpathSync(repo))})`);
      expect(orchPolicy.slice(orchReallowIdx, orchPolicy.indexOf("(deny file-read-data"))).toContain(`(subpath ${JSON.stringify(realpathSync(join(repo, ".git")))})`);

      const darwinRev = await effectiveSeatLaunch("reviewer", { pr: "4049" }, env, worktree, { platform: "darwin", providerUnavailable });
      const revPolicyPath = darwinRev.launch.argv[2]!;
      const revPolicy = readFileSync(revPolicyPath, "utf8");
      const revAllowBlock = revPolicy.slice(revPolicy.indexOf("(allow file-write*\n"), revPolicy.indexOf("(deny file-write*\n"));
      const revDenyBlock = revPolicy.slice(revPolicy.indexOf("(deny file-write*\n"), revPolicy.indexOf("(deny file-read-data"));
      const posixTmp = realpathSync("/tmp");
      expect(revAllowBlock).not.toContain(`(subpath ${JSON.stringify(realpathSync(worktree))})`);
      expect(revAllowBlock).not.toContain(`(subpath ${JSON.stringify(realpathSync(join(repo, ".git")))})`);
      expect(revAllowBlock).not.toContain(`(subpath ${JSON.stringify(posixTmp)})`);
      expect(revDenyBlock).toContain(`(subpath ${JSON.stringify(realpathSync(worktree))})`);
      expect(revDenyBlock).toContain(`(subpath ${JSON.stringify(realpathSync(join(repo, ".git")))})`);
      expect(revDenyBlock).toContain(`(literal ${JSON.stringify(join(home, ".codex", "config.toml"))})`);
      const cdIdx = darwinRev.agentArgv.indexOf("--cd");
      expect(darwinRev.agentArgv.slice(cdIdx, cdIdx + 4)).toEqual(codexTrustArgs);
      const claudeRev = await effectiveSeatLaunch("reviewer", { pr: "4049" }, { ...env, CLAUDE_CODE_TMPDIR: posixTmp }, worktree, {
        platform: "darwin", configuredOverride: { ...seats.orchestrator, fleet: [] }, providerUnavailable,
      });
      const claudePolicyPath = claudeRev.launch.argv[2]!;
      expect(basename(claudePolicyPath)).toStartWith("seat-claude-tmp_only-");
      const claudeFlags = claudeRev.agentArgv.slice(0, claudeRev.agentArgv.indexOf("claude"));
      expect(claudeFlags.filter(arg => arg.startsWith("CLAUDE_CODE_TMPDIR="))).toEqual([`CLAUDE_CODE_TMPDIR=${scratch}`]);
      const claudePolicy = readFileSync(claudePolicyPath, "utf8");
      const claudeAllowBlock = claudePolicy.slice(claudePolicy.indexOf("(allow file-write*\n"), claudePolicy.indexOf("(deny file-write*\n"));
      expect(claudeAllowBlock).toContain(`(subpath ${JSON.stringify(scratch)})`);
      expect(claudeAllowBlock).not.toContain(`(subpath ${JSON.stringify(posixTmp)})`);
      if (process.platform === "darwin") {
        expect(spawnSync("/usr/bin/sandbox-exec", ["-f", revPolicyPath, "/bin/sh", "-c", `echo no > "${join(worktree, "pwn.txt")}"`], { encoding: "utf8" }).status).not.toBe(0);
        expect(spawnSync("/usr/bin/sandbox-exec", ["-f", revPolicyPath, "/bin/sh", "-c", `echo no > "${join(repo, ".git", "pwn")}"`], { encoding: "utf8" }).status).not.toBe(0);
        expect(spawnSync("/usr/bin/sandbox-exec", ["-f", revPolicyPath, "/bin/sh", "-c", `echo ok > "${join(scratch, "rev.txt")}"`], { encoding: "utf8" }).status).toBe(0);
      }

      const darwinAdvisor = await effectiveSeatLaunch("advisor", {}, env, repo, { platform: "darwin", providerUnavailable });
      const advPolicy = readFileSync(darwinAdvisor.launch.argv[2]!, "utf8");
      const advAllowBlock = advPolicy.slice(advPolicy.indexOf("(allow file-write*\n"), advPolicy.indexOf("(deny file-write*\n"));
      expect(advAllowBlock).not.toContain(`(subpath ${JSON.stringify(posixTmp)})`);
      expect(advAllowBlock).toContain(`(subpath ${JSON.stringify(join(posixTmp, "rh-triage"))})`);

      // 3) dry-run (`prepareFleet: false`) writes no policy file on disk.
      const dryScratch = join(root, "dry-tmp");
      mkdirSync(dryScratch, { recursive: true });
      const dryCouncil = await effectiveSeatLaunch("council", { repositoryId: "1186405141", issue: "4049" }, { ...env, TMPDIR: dryScratch }, repo, {
        platform: "darwin", prepareFleet: false, configuredOverride: seats.reviewer, extraWritableDirs: [dryScratch], providerUnavailable,
      });
      const drySbIdx = dryCouncil.launch.argv.indexOf("/usr/bin/sandbox-exec");
      expect(drySbIdx).toBeGreaterThan(-1);
      expect(existsSync(dryCouncil.launch.argv[drySbIdx + 2]!)).toBe(false);

      // 4) linux: wraps with bwrap (`--ro-bind / /`, `--tmpfs home`), isolates host /tmp for non-orchestrator seats,
      // keeps Codex `-s workspace-write` / `read-only`, mounts non-worker checkouts, harness authority, Claude fleet,
      // and gh auth read-only, and hides/masks sibling worktrees when orchestrator shares /tmp.
      const linuxWorker = await effectiveSeatLaunch("worker", {}, env, worktree, { platform: "linux", prepareFleet: false, providerUnavailable });
      expect(linuxWorker.launch.argv[0]).toBe("bwrap");
      expect(linuxWorker.launch.argv).toContain("workspace-write");
      expect(linuxWorker.launch.argv).toContain("REPO_HARNESS_SEAT_SANDBOX=linux");
      expect(linuxWorker.launch.argv.some((arg, i) => arg === "--tmpfs" && linuxWorker.launch.argv[i + 1] === posixTmp)).toBe(true);
      expect(linuxWorker.launch.argv.some((arg, i) => arg === "--bind" && linuxWorker.launch.argv[i + 1] === posixTmp)).toBe(false);

      const homeRepo = join(home, "projects", "home-repo");
      const homeGhDir = join(home, ".config", "gh");
      const customGhDir = join(home, "custom-gh");
      const notifyEnvPath = join(home, ".repo-harness", "herdr", "notify.env");
      const matchingTmpWt = join(posixTmp, `home-repo-wt-4049-${process.pid}-${Date.now()}`);
      const foreignTmpWt = join(posixTmp, `other-repo-wt-4049-${process.pid}-${Date.now()}`);
      for (const dir of [homeRepo, homeGhDir, customGhDir, join(home, ".repo-harness", "herdr"), matchingTmpWt, foreignTmpWt]) mkdirSync(dir, { recursive: true });
      try {
        writeFileSync(join(homeGhDir, "config.yml"), "git_protocol: https\n");
        writeFileSync(join(homeGhDir, "hosts.yml"), "github.com:\n  oauth_token: test\n");
        writeFileSync(notifyEnvPath, "WEBHOOK_KEY=secret\n");
        writeFileSync(join(matchingTmpWt, ".env"), "MATCHING_WT_SECRET=1\n");
        writeFileSync(join(foreignTmpWt, ".env"), "FOREIGN_WT_SECRET=1\n");
        git(homeRepo, "init", "-q");
        git(homeRepo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
        writeFileSync(join(homeRepo, ".env"), "HOME_REPO_SECRET=1\n");
        const linuxHomeRev = await effectiveSeatLaunch("reviewer", { pr: "4049" }, env, homeRepo, { platform: "linux", prepareFleet: false, providerUnavailable });
        const revTmpfsIdx = linuxHomeRev.launch.argv.indexOf("--tmpfs");
        const revRepoIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(homeRepo));
        const revGitIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(join(homeRepo, ".git")));
        const revEnvIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(join(homeRepo, ".env")));
        const revConfigIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(join(home, ".repo-harness", "config.json")));
        const revRegistryIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(join(home, ".repo-harness", "registered-repos.json")));
        const revGhIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(homeGhDir));
        const revNotifyIdx = linuxHomeRev.launch.argv.indexOf(realpathSync(notifyEnvPath));
        expect(revRepoIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revRepoIdx - 1]).toBe("--ro-bind-try");
        expect(revGitIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revGitIdx - 1]).toBe("--ro-bind-try");
        expect(revConfigIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revConfigIdx - 1]).toBe("--ro-bind-try");
        expect(revRegistryIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revRegistryIdx - 1]).toBe("--ro-bind-try");
        expect(revGhIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revGhIdx - 1]).toBe("--ro-bind-try");
        expect(revNotifyIdx).toBeGreaterThan(revTmpfsIdx);
        expect(linuxHomeRev.launch.argv[revNotifyIdx - 2]).toBe("--ro-bind");
        expect(linuxHomeRev.launch.argv[revNotifyIdx - 1]).toBe("/dev/null");
        expect(revEnvIdx).toBeGreaterThan(revRepoIdx);
        expect(linuxHomeRev.launch.argv[revEnvIdx - 2]).toBe("--ro-bind");
        expect(linuxHomeRev.launch.argv[revEnvIdx - 1]).toBe("/dev/null");

        const linuxHomeOrch = await effectiveSeatLaunch("orchestrator", {}, env, homeRepo, { platform: "linux", prepareFleet: false, providerUnavailable });
        const orchTmpfsIdx = linuxHomeOrch.launch.argv.indexOf("--tmpfs");
        const orchRepoIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(homeRepo));
        const orchGitIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(join(homeRepo, ".git")));
        const orchConfigIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(join(home, ".repo-harness", "config.json")));
        const orchRegistryIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(join(home, ".repo-harness", "registered-repos.json")));
        const orchGhIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(homeGhDir));
        const orchClaudeAgentsIdx = linuxHomeOrch.launch.argv.indexOf(join(realpathSync(home), ".claude", "agents"));
        const orchClaudePluginsIdx = linuxHomeOrch.launch.argv.indexOf(join(realpathSync(home), ".claude", "plugins", "installed_plugins.json"));
        const orchBindTmpIdx = linuxHomeOrch.launch.argv.findIndex((arg, i) => arg === "--bind" && linuxHomeOrch.launch.argv[i + 1] === posixTmp);
        const orchHideForeignIdx = linuxHomeOrch.launch.argv.findIndex((arg, i) => arg === "--tmpfs" && linuxHomeOrch.launch.argv[i + 1] === foreignTmpWt);
        const orchMatchingWtEnvIdx = linuxHomeOrch.launch.argv.indexOf(realpathSync(join(matchingTmpWt, ".env")));
        expect(linuxHomeOrch.launch.argv[orchRepoIdx - 1]).toBe("--ro-bind-try");
        expect(linuxHomeOrch.launch.argv[orchGitIdx - 1]).toBe("--bind");
        expect(orchConfigIdx).toBeGreaterThan(orchTmpfsIdx);
        expect(linuxHomeOrch.launch.argv[orchConfigIdx - 1]).toBe("--ro-bind-try");
        expect(orchRegistryIdx).toBeGreaterThan(orchTmpfsIdx);
        expect(linuxHomeOrch.launch.argv[orchRegistryIdx - 1]).toBe("--ro-bind-try");
        expect(orchGhIdx).toBeGreaterThan(orchTmpfsIdx);
        expect(linuxHomeOrch.launch.argv[orchGhIdx - 1]).toBe("--ro-bind-try");
        expect(orchClaudeAgentsIdx).toBeGreaterThan(orchTmpfsIdx);
        expect(linuxHomeOrch.launch.argv[orchClaudeAgentsIdx - 1]).toBe("--ro-bind-try");
        expect(orchClaudePluginsIdx).toBeGreaterThan(orchTmpfsIdx);
        expect(linuxHomeOrch.launch.argv[orchClaudePluginsIdx - 1]).toBe("--ro-bind-try");
        expect(orchBindTmpIdx).toBeGreaterThan(-1);
        expect(orchHideForeignIdx).toBeGreaterThan(orchBindTmpIdx);
        expect(orchMatchingWtEnvIdx).toBeGreaterThan(orchBindTmpIdx);
        expect(linuxHomeOrch.launch.argv[orchMatchingWtEnvIdx - 2]).toBe("--ro-bind");
        expect(linuxHomeOrch.launch.argv[orchMatchingWtEnvIdx - 1]).toBe("/dev/null");
        expect(linuxHomeOrch.launch.argv).toContain(realpathSync(join(homeRepo, ".env")));

        const linuxCustomGh = await effectiveSeatLaunch("reviewer", { pr: "4049" }, { ...env, GH_CONFIG_DIR: customGhDir }, homeRepo, {
          platform: "linux", prepareFleet: false, providerUnavailable,
        });
        const customGhIdx = linuxCustomGh.launch.argv.indexOf(realpathSync(customGhDir));
        expect(customGhIdx).toBeGreaterThan(linuxCustomGh.launch.argv.indexOf("--tmpfs"));
        expect(linuxCustomGh.launch.argv[customGhIdx - 1]).toBe("--ro-bind-try");
        expect(linuxCustomGh.launch.argv).not.toContain(realpathSync(homeGhDir));

        // Symlinked $HOME executable targets (e.g. ~/.local/bin/claude -> ~/.local/share/claude/versions/...) and HC_SOCKET under isolated /tmp are preserved.
        const localBin = join(home, ".local", "bin");
        const claudeVersionDir = join(home, ".local", "share", "claude", "versions", "2.1.0");
        mkdirSync(localBin, { recursive: true });
        mkdirSync(claudeVersionDir, { recursive: true });
        writeFileSync(join(claudeVersionDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
        symlinkSync(join(claudeVersionDir, "claude"), join(localBin, "claude"));
        const sockDir = realpathSync(mkdtempSync(join(tmpdir(), "rh-sock-")));
        const hcSocketPath = join(sockDir, "hc.sock");
        let sockServer: Server | null = null;
        try {
          if (process.platform !== "win32") {
            sockServer = createServer();
            await new Promise<void>((resolveListen, rejectListen) => {
              sockServer!.once("error", rejectListen);
              sockServer!.listen(hcSocketPath, () => resolveListen());
            });
          }
          const linuxWithExecAndSock = await effectiveSeatLaunch("worker", {}, {
            ...env,
            PATH: `${localBin}${delimiter}${env.PATH ?? ""}`,
            ...(process.platform !== "win32" ? { HC_SOCKET: hcSocketPath } : {}),
          }, worktree, { platform: "linux", prepareFleet: false, providerUnavailable });
          const claudeShareIdx = linuxWithExecAndSock.launch.argv.indexOf(realpathSync(join(home, ".local", "share", "claude")));
          expect(claudeShareIdx).toBeGreaterThan(linuxWithExecAndSock.launch.argv.indexOf("--tmpfs"));
          expect(linuxWithExecAndSock.launch.argv[claudeShareIdx - 1]).toBe("--ro-bind-try");
          if (process.platform !== "win32") {
            expect(linuxWithExecAndSock.launch.argv.some((arg, i) => arg === "--bind" && linuxWithExecAndSock.launch.argv[i + 1] === hcSocketPath)).toBe(true);
            expect(linuxWithExecAndSock.launch.argv.some((arg, i) => arg === "--bind" && linuxWithExecAndSock.launch.argv[i + 1] === sockDir)).toBe(false);
          }

          // Executing the generated env prefix unsets inherited notify credentials and OSC7577_TOKEN even across terminal-mediated launches.
          if (process.platform !== "win32") {
            const cmdIdx = darwinWorker.agentArgv.indexOf("codex");
            expect(cmdIdx).toBeGreaterThan(0);
            const envPrefix = darwinWorker.agentArgv.slice(0, cmdIdx);
            const probe = spawnSync(envPrefix[0]!, [
              ...envPrefix.slice(1),
              "/bin/sh", "-c", 'printf "%s|%s|%s" "$TELEGRAM_BOT_TOKEN" "$WEBHOOK_KEY" "$OSC7577_TOKEN"',
            ], {
              env: { ...env, TELEGRAM_BOT_TOKEN: "tg-sentinel", WEBHOOK_KEY: "wh-sentinel", OSC7577_TOKEN: "osc-sentinel" },
              encoding: "utf8",
            });
            expect(probe.status, probe.stderr).toBe(0);
            expect(probe.stdout).toBe("||");
          }

          // PI_CODING_AGENT_DIR and CLAUDE_CONFIG_DIR overrides are preserved on Linux seats with proper read-only/writable splits.
          const piWork = join(home, "pi-work");
          mkdirSync(join(piWork, "extensions"), { recursive: true });
          writeFileSync(join(piWork, "settings.json"), JSON.stringify({ shellPath: stubShell(home, "good-shell-pi-work", GOOD_PROBE_OUTPUT) }));
          writeFileSync(join(piWork, "auth.json"), "{}\n");
          const linuxPiOverride = await effectiveSeatLaunch("advisor", {}, { ...env, PI_CODING_AGENT_DIR: piWork }, homeRepo, {
            platform: "linux", prepareFleet: false, providerUnavailable,
          });
          const realPiWork = realpathSync(piWork);
          expect(linuxPiOverride.launch.argv.some((arg, i) => arg === "--bind" && linuxPiOverride.launch.argv[i + 1] === realPiWork)).toBe(true);
          expect(linuxPiOverride.launch.argv).toContain(join(realPiWork, "auth.json"));
          expect(linuxPiOverride.launch.argv).toContain(join(realPiWork, "settings.json"));
          expect(linuxPiOverride.launch.argv).toContain(join(realPiWork, "extensions"));
          expect(linuxPiOverride.launch.argv).not.toContain(join(realpathSync(home), ".pi", "agent"));

          const claudeWork = join(home, "claude-work");
          const dedicatedWtRoot = join(root, "wt-root");
          mkdirSync(join(claudeWork, "agents"), { recursive: true });
          mkdirSync(dedicatedWtRoot, { recursive: true });
          writeFileSync(join(claudeWork, "settings.json"), "{}\n");
          const linuxClaudeOverride = await effectiveSeatLaunch("orchestrator", {}, {
            ...env,
            CLAUDE_CONFIG_DIR: claudeWork,
            REPO_HARNESS_WORKTREE_ROOT: dedicatedWtRoot,
          }, homeRepo, {
            platform: "linux", prepareFleet: false, providerUnavailable,
          });
          const realClaudeWork = realpathSync(claudeWork);
          expect(linuxClaudeOverride.launch.argv).toContain(join(realClaudeWork, "agents"));
          expect(linuxClaudeOverride.launch.argv).toContain(join(realClaudeWork, "settings.json"));
          expect(linuxClaudeOverride.launch.argv.some((arg, i) => arg === "--bind" && linuxClaudeOverride.launch.argv[i + 1] === join(realClaudeWork, "sessions"))).toBe(true);
        } finally {
          if (sockServer !== null) {
            await new Promise<void>(resolveClose => sockServer!.close(() => resolveClose()));
          }
          rmSync(sockDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(matchingTmpWt, { recursive: true, force: true });
        rmSync(foreignTmpWt, { recursive: true, force: true });
      }

      // 5) win32: stays unwrapped so Windows safety-hook remains the active guard; Codex keeps `-s workspace-write`.
      const winWorker = await effectiveSeatLaunch("worker", {}, env, worktree, { platform: "win32", providerUnavailable });
      expect(winWorker.launch.argv[0]).toBe("env");
      expect(winWorker.launch.argv).toContain("workspace-write");
      expect(winWorker.launch.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_SANDBOX="))).toBe(false);
      expect(winWorker.sandboxWrap(["/bin/true"])).toEqual(["/bin/true"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkerMeter seat env propagation and optional startedAtMs", () => {
  const claudeWorker = { runtime: "claude" as const, model: "opus", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] };
  const piWorker = { runtime: "pi" as const, model: "google-ai-ultra/gemini-4-neon", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] };
  const codexWorker = { runtime: "codex" as const, model: "gpt-6.2-sol", advisor_model: null, effort: "high", tools: DEFAULT_SEATS_CONFIG.worker.tools, fleet: [] };
  const agyOpts = { agy: { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" } };
  const startedAtMs = 1_760_000_000_000;

  test("buildSeatLaunch unsets REPO_HARNESS_SEAT_STARTED_AT, exports worker seat/repository on Claude/Pi/Agy, and emits startedAtMs only for positive safe integers on worker seats", () => {
    for (const [label, seat, config, extra] of [
      ["claude worker", "worker-opus", claudeWorker, {}],
      ["claude custom worker", "worker-custom", claudeWorker, {}],
      ["pi worker", "worker-neon", piWorker, {}],
      ["agy worker", "worker-neon", AGY_WORKER, agyOpts],
    ] as const) {
      // Deterministic when startedAtMs is omitted.
      const withoutTs = buildSeatLaunch(seat, config, "seats", [], { ...extra, repositoryId: "1186405141" });
      expect(withoutTs.argv.slice(0, UNSET_SEAT.length), label).toEqual(UNSET_SEAT);
      expect(withoutTs.argv, label).toContain(`REPO_HARNESS_SEAT=${seat}`);
      expect(withoutTs.argv, label).toContain("REPO_HARNESS_SEAT_REPOSITORY=1186405141");
      expect(withoutTs.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT=")), label).toBe(false);

      // Without repositoryId: exports REPO_HARNESS_SEAT but omits REPO_HARNESS_SEAT_REPOSITORY.
      const unlabeled = buildSeatLaunch(seat, config, "seats", [], extra);
      expect(unlabeled.argv, label).toContain(`REPO_HARNESS_SEAT=${seat}`);
      expect(unlabeled.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_REPOSITORY=")), label).toBe(false);

      // Valid positive safe integer startedAtMs emits REPO_HARNESS_SEAT_STARTED_AT.
      const withTs = buildSeatLaunch(seat, config, "seats", [], { ...extra, repositoryId: "1186405141", startedAtMs });
      expect(withTs.argv, label).toContain(`REPO_HARNESS_SEAT_STARTED_AT=${startedAtMs}`);

      // Invalid startedAtMs values fail closed (omitted from argv).
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        const rejected = buildSeatLaunch(seat, config, "seats", [], { ...extra, repositoryId: "1186405141", startedAtMs: bad });
        expect(rejected.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT=")), `${label} bad=${bad}`).toBe(false);
      }
    }

    // Codex workers keep -u REPO_HARNESS_SEAT_STARTED_AT and emit no started_at env.
    const codexLaunchResult = buildSeatLaunch("worker", codexWorker, "seats", [], { repositoryId: "1186405141", startedAtMs });
    expect(codexLaunchResult.argv.slice(0, UNSET_SEAT.length)).toEqual(UNSET_SEAT);
    expect(codexLaunchResult.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT="))).toBe(false);

    // Non-worker seats NEVER emit REPO_HARNESS_SEAT_STARTED_AT even when startedAtMs is supplied.
    for (const [seat, config, extra] of [
      ["orchestrator", DEFAULT_SEATS_CONFIG.orchestrator, {}],
      ["advisor", CLAUDE_ADVISOR, {}],
      ["reviewer", { ...CLAUDE_ADVISOR, tools: ["net", "read", "shell"] as const }, {}],
      ["gatekeeper", { ...piWorker, tools: ["net", "read", "shell"] as const }, {}],
      ["council", AGY_COUNCIL, agyOpts],
    ] as const) {
      const nonWorker = buildSeatLaunch(seat, config, "seats", [], { ...extra, repositoryId: "1186405141", startedAtMs });
      expect(nonWorker.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT=")), seat).toBe(false);
    }
  });

  test("rh seats argv stays deterministic without REPO_HARNESS_SEAT_STARTED_AT while effectiveSeatLaunch stamps explicit or live startedAtMs", async () => {
    const seats = { ...DEFAULT_SEATS_CONFIG, "worker-opus": claudeWorker };
    let home = "";
    try {
      withHome(seats, dir => {
        home = dir;
        withRepository(home, "rh", (repo, worktree) => {
          const first = run(registryEnv(home), ["worker-opus", "--repository-id", "1186405141", "--issue", "4200", "--json"], worktree);
          const second = run(registryEnv(home), ["worker-opus", "--repository-id", "1186405141", "--issue", "4200", "--json"], worktree);
          expect(first.status, first.stderr).toBe(0);
          expect(second.status, second.stderr).toBe(0);
          const parsedFirst = JSON.parse(first.stdout);
          const parsedSecond = JSON.parse(second.stdout);
          expect(parsedFirst.argv).toEqual(parsedSecond.argv);
          expect(parsedFirst.argv).toContain("REPO_HARNESS_SEAT=worker-opus");
          expect(parsedFirst.argv).toContain("REPO_HARNESS_SEAT_REPOSITORY=1186405141");
          expect((parsedFirst.argv as string[]).some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT="))).toBe(false);
          expect(parsedFirst.argv.slice(parsedFirst.argv.indexOf("env"), parsedFirst.argv.indexOf("env") + UNSET_SEAT_WRAPPED.length)).toEqual(UNSET_SEAT_WRAPPED);
          void repo;
        });
      });
    } finally {
      void home;
    }

    const root = mkdtempSync(join(tmpdir(), "worker-meter-effective-"));
    try {
      const effectiveHome = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(join(effectiveHome, ".repo-harness"), { recursive: true });
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
      const canonicalRepo = realpathSync(repo);
      writeFileSync(join(effectiveHome, ".repo-harness", "config.json"), JSON.stringify({ seats }));
      writeFileSync(join(effectiveHome, ".repo-harness", "registered-repos.json"), JSON.stringify({
        version: 1,
        authorizationRevision: 0,
        repos: [{ id: repoHarnessRepoIdFor(canonicalRepo), path: canonicalRepo, accessMode: "read_only", source: "manual", registeredAt: "2026-11-03T00:00:00.000Z", lastSeenAt: "2026-11-03T00:00:00.000Z", panePrefix: "rh" }],
      }));
      const env = { ...process.env, HOME: effectiveHome, REPO_HARNESS_HOME: join(effectiveHome, ".repo-harness"), TMPDIR: root };
      const providerUnavailable = (message: string) => new Error(message);

      const deterministic = await effectiveSeatLaunch("worker-opus", { repositoryId: "1186405141", issue: "4200" }, env, repo, {
        platform: "win32", prepareFleet: false, providerUnavailable,
      });
      expect(deterministic.launch.argv).toContain("REPO_HARNESS_SEAT=worker-opus");
      expect(deterministic.launch.argv).toContain("REPO_HARNESS_SEAT_REPOSITORY=1186405141");
      expect(deterministic.launch.argv.some(arg => arg.startsWith("REPO_HARNESS_SEAT_STARTED_AT="))).toBe(false);

      const explicitTs = await effectiveSeatLaunch("worker-opus", { repositoryId: "1186405141", issue: "4200" }, env, repo, {
        platform: "win32", prepareFleet: false, providerUnavailable, startedAtMs,
      });
      expect(explicitTs.launch.argv).toContain(`REPO_HARNESS_SEAT_STARTED_AT=${startedAtMs}`);

      const liveDispatch = await effectiveSeatLaunch("worker-opus", { repositoryId: "1186405141", issue: "4200" }, env, repo, {
        platform: "win32",
        prepareFleet: false,
        checkAvailability: true,
        providerUnavailable,
        preflight: {
          probes: [{ id: "claude", installation: "available", sign_in: "logged_in", models: "ok", listed: [{ id: "opus", disabled: false }] }],
          quota: {
            claude: { state: "normal", remaining: 80, mode: "normal" },
            chatgpt: { state: "unknown", remaining: null, mode: "unknown", credits: "off" },
            agy_gemini: { state: "unknown", remaining: null },
            agy_other: { state: "unknown", remaining: null },
            google_ai_ultra: { state: "unknown", remaining: null },
            gemini_app: { state: "unknown", remaining: null },
          },
        },
      });
      expect(liveDispatch.launch.argv.some(arg => /^REPO_HARNESS_SEAT_STARTED_AT=[1-9][0-9]*$/u.test(arg))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
