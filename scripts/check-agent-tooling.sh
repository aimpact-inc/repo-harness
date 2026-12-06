#!/bin/bash
set -euo pipefail

helper_source="$0"
if [[ -n "${REPO_HARNESS_HELPER_SOURCE_PATH:-}" && -f "$REPO_HARNESS_HELPER_SOURCE_PATH" \
      && "$(basename "$REPO_HARNESS_HELPER_SOURCE_PATH")" == "$(basename "$0")" ]]; then
  helper_source="$REPO_HARNESS_HELPER_SOURCE_PATH"
fi
helper_dir="$(cd "$(dirname "$helper_source")" && pwd)"
case "$helper_dir" in
  */assets/templates/helpers)
    package_root="$(cd "$helper_dir/../../.." && pwd)"
    ;;
  */scripts)
    package_root="$(cd "$helper_dir/.." && pwd)"
    ;;
  *)
    echo "check-agent-tooling.sh cannot resolve repo-harness package root from helper path: $helper_source" >&2
    exit 1
    ;;
esac
AGENT_FLEET_SOURCE_DIR="$package_root/agents/fleet"
if [[ ! -d "$AGENT_FLEET_SOURCE_DIR" ]]; then
  echo "check-agent-tooling.sh missing packaged agent fleet source: $AGENT_FLEET_SOURCE_DIR" >&2
  exit 1
fi
export REPO_HARNESS_AGENT_FLEET_SOURCE_DIR="$AGENT_FLEET_SOURCE_DIR"

# archctx belongs to the architecture plugin. The selection comes from the
# shared shell gate, once; the report below starts its binary only for
# `selected`. Callers that already registered the plugin pass
# --architecture-selected.
# shellcheck source=lib/architecture-plugin.sh
. "$package_root/scripts/lib/architecture-plugin.sh"
probe_args=()
architecture_selected_by_caller=0
for arg in "$@"; do
  if [[ "$arg" == --architecture-selected ]]; then architecture_selected_by_caller=1; else probe_args+=("$arg"); fi
done
if [[ "$architecture_selected_by_caller" -eq 1 ]]; then
  REPO_HARNESS_ARCHITECTURE_SELECTION=selected
  REPO_HARNESS_ARCHITECTURE_SELECTION_REASON=""
else
  repo_harness_architecture_selection "$package_root"
fi
export REPO_HARNESS_ARCHITECTURE_SELECTION REPO_HARNESS_ARCHITECTURE_SELECTION_REASON

if command -v node >/dev/null 2>&1; then
  RUNTIME_BIN="$(command -v node)"
elif command -v bun >/dev/null 2>&1; then
  RUNTIME_BIN="$(command -v bun)"
elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
  RUNTIME_BIN="${HOME}/.bun/bin/bun"
else
  echo "check-agent-tooling.sh requires node or bun" >&2
  exit 1
fi

exec "$RUNTIME_BIN" - ${probe_args[@]+"${probe_args[@]}"} <<'NODE_EOF'
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const argv = process.argv.slice(2);
let jsonOutput = false;
let checkUpdates = false;
let strictReadiness = false;
let probeSkillsCli = false;
let hostMode = "both";

function usage() {
  console.log(`Usage: scripts/check-agent-tooling.sh [--json] [--check-updates] [--strict-readiness] [--probe-skills-cli] [--architecture-selected] [--host claude|codex|both]`);
}

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--json") {
    jsonOutput = true;
    continue;
  }
  if (arg === "--check-updates") {
    checkUpdates = true;
    continue;
  }
  if (arg === "--strict-readiness") {
    strictReadiness = true;
    continue;
  }
  if (arg === "--probe-skills-cli") {
    probeSkillsCli = true;
    continue;
  }
  if (arg === "--host") {
    const next = argv[index + 1];
    if (!next) {
      console.error("--host requires claude, codex, or both");
      process.exit(1);
    }
    hostMode = next;
    index += 1;
    continue;
  }
  if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  }
  console.error(`Unknown argument: ${arg}`);
  usage();
  process.exit(1);
}

if (!["claude", "codex", "both"].includes(hostMode)) {
  console.error(`Unsupported host: ${hostMode}`);
  process.exit(1);
}

const HOME = process.env.HOME ?? os.homedir();
const REPO_ROOT = process.cwd();
const SELECTED_HOSTS = hostMode === "both" ? ["claude", "codex"] : [hostMode];
// Skills CLI reporting is opt-in, like `--check-updates`. PATH resolution is
// cheap and always runs, so an absent binary is reported as `missing`; the
// `ls -g --json` call itself measured 36.8s against a real global skill set
// (the cost is in the Skills CLI, not in the former `bunx` wrapper), so the
// default run reports `not-probed` instead of paying that per invocation.
// `--probe-skills-cli` runs the real probe under a budget with headroom.
// There is no bunx fallback: an unresolved binary stays `missing` rather than
// being re-probed through a second authority.
const SKILLS_CLI_COMMAND = "skills";
const SKILLS_CLI_PROBE_ARGS = ["ls", "-g", "--json"];
const SKILLS_CLI_PROBE_TIMEOUT_MS = 45000;
const OBSIDIAN_RUNTIME_CONSUMER = "obsidian-memory";
const AGENT_FLEET_SOURCE_DIR = process.env.REPO_HARNESS_AGENT_FLEET_SOURCE_DIR;
const PACKAGE_ROOT = path.dirname(path.dirname(AGENT_FLEET_SOURCE_DIR));
const { renderHerdrSkill } = require(path.join(PACKAGE_ROOT, "src/cli/commands/herdr-skill-render.mjs"));
const {
  resolveWindowsLaunchTarget: resolveSharedWindowsLaunchTarget,
  resolveWindowsPathCommand: resolveSharedWindowsPathCommand,
  windowsTargetCheckoutRoots: computeWindowsTargetCheckoutRoots,
} = require(path.join(PACKAGE_ROOT, "src", "effects", "process-windows-launcher.mjs"));
// The release owns the hc floor: it protects this package's hc client code.
const HERDR_CORE_PIN_SOURCE = "package:src/core/terminal/herdr-core-pin.json";
const { min_version: HERDR_CORE_MIN_VERSION } = require(path.join(PACKAGE_ROOT, "src", "core", "terminal", "herdr-core-pin.json"));
const SKILL_SURFACE_MANIFEST_PATH = path.join(PACKAGE_ROOT, "assets", "skill-commands", "manifest.json");
const AGENT_FLEET_SOURCE_LABEL = "package:agents/fleet";
const AGENT_FLEET_DEFAULT_MANAGED = ["explorer", "deep-reasoner", "harness-evaluator"];
const AGENT_FLEET_INSTALL_COMMAND = "rh run install-agent-fleet";
const ARCHCTX_CLI_PACKAGE = "archctx";
const ARCHCTX_CONTRACTS_PACKAGE = "archctx-contracts";
const ARCHCTX_MODEL_DIR = ".archcontext/model";
const ARCHCTX_NODES_DIR = ".archcontext/model/nodes";
const ARCHCTX_CAPABILITY_SOURCE_KEY = ".ai/harness/policy.json#context.capability_source";
const ARCHCTX_STATUS_COMMAND = "rh arch projection status --json";
let timeoutBin;
const HOSTS = {
  claude: {
    label: "Claude Code",
    agentLabel: "Claude Code",
    skillsDir: path.join(HOME, ".claude", "skills"),
    configPath: path.join(HOME, ".claude", "settings.json"),
    agentsDir: path.join(HOME, ".claude", "agents"),
  },
  codex: {
    label: "Codex",
    agentLabel: "Codex",
    skillsDir: path.join(HOME, ".codex", "skills"),
    configPath: path.join(HOME, ".codex", "config.toml"),
    agentsDir: path.join(HOME, ".codex", "agents"),
  },
};

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (_error) {
    return "";
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_error) {
    return null;
  }
}

let cachedWindowsTargetCheckoutRoots = null;

function windowsTargetCheckoutRoots() {
  if (cachedWindowsTargetCheckoutRoots !== null) return cachedWindowsTargetCheckoutRoots;
  cachedWindowsTargetCheckoutRoots = computeWindowsTargetCheckoutRoots(REPO_ROOT, HOME, process.platform);
  return cachedWindowsTargetCheckoutRoots;
}

function exitOnWindowsLauncherRefusal(reason) {
  console.error(`check-agent-tooling.sh: ${reason}`);
  process.exit(1);
}

/**
 * Single owning Windows executable policy for every binary resolved or launched
 * by this checker, delegating to `src/effects/process-windows-launcher.mjs`.
 */
function resolveWindowsLaunchTarget(candidatePath, options = {}) {
  return resolveSharedWindowsLaunchTarget(candidatePath, {
    ...options,
    env: process.env,
    platform: process.platform,
    repoRoot: REPO_ROOT,
    home: HOME,
    checkoutRoots: windowsTargetCheckoutRoots(),
    onRefusal: options.failOnRefusal ? exitOnWindowsLauncherRefusal : undefined,
  });
}

function resolvePathTarget(command, options = {}) {
  return resolveSharedWindowsPathCommand(command, {
    allowCheckoutLocal: options.allowCheckoutLocal === true,
    requireDirectLaunch: options.requireDirectLaunch === true,
    failOnRefusal: options.failOnRefusal === true,
    packageBin: options.packageBin,
    env: process.env,
    platform: process.platform,
    repoRoot: REPO_ROOT,
    home: HOME,
    checkoutRoots: windowsTargetCheckoutRoots(),
    label: command,
  });
}

function resolvePathCommand(command, options = {}) {
  return resolvePathTarget(command, options)?.path ?? null;
}

function detectTimeoutBin() {
  if (timeoutBin !== undefined) return timeoutBin;
  // Windows ships System32\timeout.exe (pause utility), not GNU coreutils timeout.
  // spawnSync enforces timeout natively on Windows.
  if (process.platform === "win32") {
    timeoutBin = "";
    return timeoutBin;
  }
  timeoutBin = resolvePathCommand("timeout") || "";
  return timeoutBin;
}

function commandCapability(command, requiredFor, owner, required = false) {
  const binPath = resolvePathCommand(command);
  return {
    name: command,
    status: binPath ? "present" : "missing",
    path: binPath,
    owner,
    required,
    required_for: requiredFor,
  };
}

function detectSymlinkCapability() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-harness-symlink-check-"));
  const source = path.join(tmpDir, "source");
  const link = path.join(tmpDir, "link");
  try {
    fs.writeFileSync(source, "ok\n");
    fs.symlinkSync(source, link);
    return {
      name: "symlink",
      status: "supported",
      path: null,
      owner: "platform-filesystem",
      required: false,
      required_for: "installed-copy link mode and host skill aliasing; copy mode remains the fallback",
    };
  } catch (error) {
    return {
      name: "symlink",
      status: "unsupported",
      path: null,
      owner: "platform-filesystem",
      required: false,
      required_for: "installed-copy link mode and host skill aliasing; copy mode remains the fallback",
      reason: String(error?.message || error),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function resolveRunTarget(command, options = {}) {
  if (process.platform !== "win32") {
    return { path: command, command, args: [], entryPath: command, packageRoot: null, launchError: null };
  }
  const isBareCommand = !command.includes("/") && !command.includes("\\") && !/^[a-zA-Z]:/.test(command);
  if (isBareCommand) {
    return resolvePathTarget(command, {
      allowCheckoutLocal: options.allowCheckoutLocal === true,
      packageBin: options.packageBin,
    });
  }
  return resolveWindowsLaunchTarget(command, {
    allowCheckoutLocal: options.allowCheckoutLocal === true,
    packageBin: options.packageBin,
    label: command,
    failOnRefusal: true,
  });
}

function run(command, args, options = {}) {
  const target = resolveRunTarget(command, options);
  if (!target) {
    return {
      ok: false,
      status: null,
      signal: null,
      error_code: "ENOENT",
      stdout: "",
      stderr: "",
      error: `executable not found outside target checkout: ${command}`,
      timed_out: false,
    };
  }
  if (target.launchError) {
    return {
      ok: false,
      status: null,
      signal: null,
      error_code: "UNSUPPORTED_WINDOWS_SHIM",
      stdout: "",
      stderr: "",
      error: target.launchError,
      timed_out: false,
    };
  }
  const timeoutMs = options.timeoutMs ?? 0;
  const externalTimeout = timeoutMs > 0 ? detectTimeoutBin() : "";
  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const spawnCommand = externalTimeout || target.command;
  const spawnArgs = externalTimeout
    ? ["--kill-after=1s", `${timeoutSeconds}s`, target.command, ...target.args, ...args]
    : [...target.args, ...args];
  const result = spawnSync(spawnCommand, spawnArgs, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: externalTimeout ? timeoutMs + 1000 : timeoutMs,
  });

  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    signal: result.signal ?? null,
    error_code: result.error?.code ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? String(result.error.message || result.error) : "",
    timed_out: result.error?.code === "ETIMEDOUT" || result.status === 124,
  };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_error) {
    return null;
  }
}

function sha1(text) {
  return crypto.createHash("sha1").update(text).digest("hex");
}

function sha1Buffer(buffer) {
  return crypto.createHash("sha1").update(buffer).digest("hex");
}

function sha256Buffer(buffer) {
  return `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;
}

function parseSkillVersion(text) {
  const match = text.match(/^\s*version:\s*["']?([^"'\n]+)["']?/m);
  return match ? match[1].trim() : null;
}

function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (_error) {
    return null;
  }
}

function readSkillFile(filePath) {
  const content = readText(filePath);
  if (!content) {
    return {
      exists: false,
      version: null,
      hash: null,
    };
  }

  return {
    exists: true,
    version: parseSkillVersion(content),
    hash: sha1(content),
  };
}

function readFileHash(filePath) {
  try {
    return {
      exists: true,
      hash: sha1Buffer(fs.readFileSync(filePath)),
    };
  } catch (_error) {
    return {
      exists: false,
      hash: null,
    };
  }
}

function detectSkillsCli() {
  const skillsPath = resolvePathCommand(SKILLS_CLI_COMMAND);
  let status = "missing";
  if (skillsPath) {
    status = "not-probed";
    if (probeSkillsCli) {
      const result = run(skillsPath, SKILLS_CLI_PROBE_ARGS, { timeoutMs: SKILLS_CLI_PROBE_TIMEOUT_MS });
      status = result.ok ? "available" : result.timed_out ? "timed-out" : "unavailable";
    }
  }
  return {
    name: "skills_cli",
    status,
    path: skillsPath,
    owner: "external-skills-cli",
    required: false,
    required_for: "Mermaid external skill bootstrap; repo-harness reports this as an explicit exception boundary",
    command: `${SKILLS_CLI_COMMAND} ${SKILLS_CLI_PROBE_ARGS.join(" ")}`,
  };
}

// compareHcVersions in src/core/terminal/herdr-pin.ts owns numeric x.y.z order.
function versionAtLeast(actual, minimum) {
  const parse = (value) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1, 4).map(Number) ?? null;
  const left = parse(actual);
  const right = parse(minimum);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

function herdrCoreCapability() {
  const capability = commandCapability("hc", "persistent agent terminals, task sessions, review hosting and notify relay through herdr-core", "platform-runtime", true);
  capability.min_version = HERDR_CORE_MIN_VERSION;
  capability.min_version_source = HERDR_CORE_PIN_SOURCE;
  // The repair command only: `install` and `update` install a missing hc from the pin.
  if (!capability.path) capability.command = "rh update";
  else {
    try {
      const hcTarget = resolveWindowsLaunchTarget(capability.path, { label: "hc", failOnRefusal: true });
      if (!hcTarget || hcTarget.launchError) {
        capability.status = "unavailable";
        return capability;
      }
      capability.version = execFileSync(hcTarget.command, [...hcTarget.args, "--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      const reported = /^hc (\d+\.\d+\.\d+)$/.exec(capability.version)?.[1] ?? null;
      if (!reported || !versionAtLeast(reported, HERDR_CORE_MIN_VERSION)) capability.status = "unavailable";
      if (reported && !versionAtLeast(reported, HERDR_CORE_MIN_VERSION)) capability.command = `hc update --version ${HERDR_CORE_MIN_VERSION}`;
    } catch (_) { capability.status = "unavailable"; }
  }
  return capability;
}

function detectRuntimeCapabilities(skillsCli) {
  const herdrCore = herdrCoreCapability();
  return {
    herdr_core: herdrCore,
    bun: commandCapability(
      "bun",
      "repo-harness-owned global installs, local package dependency install, and test/runtime execution",
      "repo-harness",
      true
    ),
    npm: commandCapability(
      "npm",
      "npm registry readbacks, publish gates, and opt-in update checks; not used for repo-harness-owned global install repair",
      "npm-registry",
      false
    ),
    npx: commandCapability(
      "npx",
      "no repo-harness usage; Skills CLI bootstrap/update for Mermaid runs through bunx instead",
      "npm-registry",
      false
    ),
    skills_cli: skillsCli,
    bash: commandCapability(
      "bash",
      "repo-harness helper scripts, migration, setup checks, and contract verification wrappers",
      "repo-harness",
      true
    ),
    rsync: commandCapability(
      "rsync",
      "installed-copy runtime mirroring",
      "platform-filesystem",
      false
    ),
    symlink: detectSymlinkCapability(),
  };
}

function detectRequiredHerdrSkill(herdrCoreRuntime) {
  let declared = false;
  try {
    const catalog = JSON.parse(fs.readFileSync(SKILL_SURFACE_MANIFEST_PATH, "utf8"));
    declared = catalog.packages.find((entry) => entry.name === "repo-harness")?.requires?.includes("herdr") === true
      && catalog.packages.some((entry) => entry.name === "herdr" && entry.kind === "external");
  } catch (_) { /* The catalog check below reports the invalid source. */ }
  let expected = null;
  if (herdrCoreRuntime.status === "present" && herdrCoreRuntime.path) {
    const hcTarget = resolveWindowsLaunchTarget(herdrCoreRuntime.path, { label: "hc", failOnRefusal: true });
    const result = hcTarget && !hcTarget.launchError
      ? spawnSync(hcTarget.command, [...hcTarget.args, "--skill"], { encoding: "utf8", timeout: 5000 })
      : { status: 1, stdout: "" };
    if (result.status === 0) {
      try { expected = renderHerdrSkill(result.stdout); }
      catch (_) { /* Output that is not the hc manual remains unavailable. */ }
    }
  }
  const skillRoots = SELECTED_HOSTS.map(host => [host, HOSTS[host].skillsDir]);
  const sharedRoot = path.join(HOME, ".agents", "skills");
  if (SELECTED_HOSTS.includes("codex")) {
    try {
      fs.lstatSync(path.join(sharedRoot, "herdr"));
      skillRoots.push(["shared", sharedRoot]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const hosts = Object.fromEntries(skillRoots.map(([host, root]) => {
    const skillFile = path.join(root, "herdr", "SKILL.md");
    let installed = null;
    let unreadable = false;
    try {
      if (fs.existsSync(skillFile)) installed = fs.readFileSync(skillFile, "utf8");
    } catch (_) { unreadable = true; }
    return [host, {
      path: skillFile,
      status: unreadable ? "invalid" : installed === null ? "missing" : expected === null ? "unverified" : installed === expected ? "present" : "mismatch",
    }];
  }));
  const hostStatuses = Object.values(hosts).map((entry) => entry.status);
  const status = !declared ? "invalid" : expected === null ? "unavailable"
    : hostStatuses.includes("invalid") ? "invalid" : hostStatuses.includes("missing") ? "missing"
      : hostStatuses.includes("mismatch") ? "mismatch" : "present";
  return {
    name: "herdr_skill",
    status,
    reason: status === "present" ? "The hc manual and the managed caller-context policy are present on each selected host." : "The required Herdr skill is absent, unreadable, or differs from the hc manual plus the managed caller-context policy.",
    source: "hc --skill",
    required_by: "assets/skill-commands/manifest.json#repo-harness.requires",
    hosts,
    install_command: `rh update --target ${hostMode}`,
  };
}

function inspectObsidianRuntimeSkill(host, skill) {
  const skillFile = path.join(HOSTS[host].skillsDir, skill, "SKILL.md");
  const local = readSkillFile(skillFile);

  return {
    name: skill,
    path: skillFile,
    real_path: resolveRealPath(skillFile),
    present: local.exists,
    version: local.version,
    hash: local.hash,
  };
}

function detectObsidianRuntimeSkillsHost(host) {
  const meta = HOSTS[host];
  const requiredSkills = obsidianRuntimeContract().requiredSkills;
  const skills = requiredSkills.map((skill) => inspectObsidianRuntimeSkill(host, skill));
  const installedSkills = skills.filter((entry) => entry.present).map((entry) => entry.name);
  const missingSkills = skills.filter((entry) => !entry.present).map((entry) => entry.name);
  const status = missingSkills.length === 0 ? "present" : installedSkills.length > 0 ? "partial" : "missing";

  return {
    label: meta.label,
    status,
    source: meta.skillsDir,
    installed_skills: installedSkills,
    missing_skills: missingSkills,
    skills,
  };
}

function detectObsidianRuntimeSkills() {
  const contract = obsidianRuntimeContract();
  if (contract.status !== "valid") {
    return {
      name: "obsidian_runtime_skills",
      status: "invalid",
      reason: contract.reason,
      required_skills: [],
      optional_skills: [],
      required_by: OBSIDIAN_RUNTIME_CONSUMER,
      mode: "catalog-dependency-closure",
      readiness: "managed",
      vendoring_policy: "do-not-vendor-skill-body",
      install_command: "rh install --with-obsidian-skills",
      hosts: {},
    };
  }
  const hosts = {};
  for (const host of SELECTED_HOSTS) {
    hosts[host] = detectObsidianRuntimeSkillsHost(host);
  }

  const values = Object.values(hosts);
  const presentCount = values.filter((entry) => entry.status === "present").length;
  const anyInstalled = values.some((entry) => entry.installed_skills.length > 0);
  const status = values.length > 0 && presentCount === values.length
    ? "present"
    : anyInstalled
      ? "partial"
      : "missing";
  const gaps = Object.entries(hosts)
    .filter(([, entry]) => entry.missing_skills.length > 0)
    .map(([host, entry]) => `${host}: ${entry.missing_skills.join(", ")}`);

  const ledger = readInstallLedgerPaths();
  const managed = ledger.ok && ledger.paths.some((surfacePath) => {
    const normalized = surfacePath.replaceAll("\\", "/");
    return normalized.includes("/skills/") && contract.requiredSkills.includes(path.basename(surfacePath));
  });
  const target = hostMode === "both" ? "both" : hostMode;

  return {
    name: "obsidian_runtime_skills",
    status,
    reason: status === "present"
      ? `Detected all catalog-declared Obsidian skills required by ${OBSIDIAN_RUNTIME_CONSUMER} on every selected host.`
      : `Missing catalog-declared Obsidian skills required by ${OBSIDIAN_RUNTIME_CONSUMER} (${gaps.join("; ")}).`,
    required_skills: contract.requiredSkills,
    optional_skills: [],
    required_by: OBSIDIAN_RUNTIME_CONSUMER,
    mode: "catalog-dependency-closure",
    readiness: managed ? "managed" : "advisory",
    managed_receipt: managed,
    ...(ledger.ok ? {} : { install_state_error: ledger.reason }),
    install_command: `rh install --target ${target} --with-obsidian-skills`,
    vendoring_policy: "do-not-vendor-skill-body",
    hosts,
};
}

// The install ledger comes only from the host-config ledger reader and the strict
// install-state reader, run under Bun from this package. `paths` are the path-record
// keys of an install; `userManaged` maps each fleet file that the user keeps to its
// recorded hash. An unreadable ledger or state proves no managed receipt.
let installLedger = null;
function readInstallLedgerPaths() {
  installLedger ??= readInstallLedgerOnce();
  return installLedger;
}

function readInstallLedgerOnce() {
  const bun = bunExecutable();
  if (!bun) return { ok: false, reason: "bun is not available, so the install state cannot be read", paths: [], userManaged: {} };
  const script = [
    "const [profile, ledger] = process.argv.slice(1);",
    "const { agentFleetTargetPaths, readInstallState } = await import(profile);",
    "const { ownedPath, readPathRecords } = await import(ledger);",
    "try {",
    "  const records = readPathRecords(process.env);",
    "  const userManaged = Object.fromEntries(agentFleetTargetPaths().flatMap((file) => { const record = ownedPath(process.env, file, records); return record?.kind === 'user_managed' ? [[file, record.committed.sha256]] : []; }));",
    "  console.log(JSON.stringify({ ok: true, paths: readInstallState() ? Object.keys(records) : [], userManaged }));",
    "} catch (error) { console.log(JSON.stringify({ ok: false, reason: error instanceof Error ? error.message : String(error), paths: [], userManaged: {} })); }",
  ].join("\n");
  const result = run(bun, ["-e", script, path.join(PACKAGE_ROOT, "src", "cli", "installer", "install-profile.ts"), path.join(PACKAGE_ROOT, "src", "effects", "host-config", "path-records.ts")],
    { cwd: PACKAGE_ROOT, timeoutMs: 15000 });
  const answer = result.ok ? parseJson(result.stdout.trim()) : null;
  if (!answer || typeof answer !== "object") {
    return { ok: false, reason: `the install-state reader did not run: ${(result.error || result.stderr || result.stdout).trim().slice(0, 300) || `exit ${result.status}`}`, paths: [], userManaged: {} };
  }
  return answer;
}

function obsidianRuntimeContract() {
  const manifest = readJson(SKILL_SURFACE_MANIFEST_PATH);
  const packages = Array.isArray(manifest?.packages) ? manifest.packages : [];
  const consumer = packages.find((pkg) => pkg?.name === OBSIDIAN_RUNTIME_CONSUMER);
  if (!consumer || !Array.isArray(consumer.requires) || consumer.requires.length === 0) {
    return { status: "invalid", reason: `${OBSIDIAN_RUNTIME_CONSUMER} has no catalog dependency closure`, requiredSkills: [] };
  }
  const requiredSkills = consumer.requires.filter((name) => typeof name === "string");
  if (requiredSkills.length !== consumer.requires.length || new Set(requiredSkills).size !== requiredSkills.length) {
    return { status: "invalid", reason: `${OBSIDIAN_RUNTIME_CONSUMER} has an invalid catalog dependency closure`, requiredSkills: [] };
  }
  const invalid = requiredSkills.find((name) => {
    const pkg = packages.find((entry) => entry?.name === name);
    return !pkg || pkg.kind !== "external" || pkg.provider == null || !/^sha256:[0-9a-f]{64}$/.test(pkg.integrity ?? "");
  });
  if (invalid) {
    return { status: "invalid", reason: `catalog dependency ${invalid} is not a pinned external Skill`, requiredSkills: [] };
  }
  return { status: "valid", reason: null, requiredSkills };
}

function resolveManagedAgents() {
  const policy = readJson(path.join(REPO_ROOT, ".ai", "harness", "policy.json"));
  const configured = policy?.external_tooling?.agent_fleet?.managed_agents;
  if (Array.isArray(configured) && configured.length > 0 && configured.every((entry) => typeof entry === "string")) {
    return configured;
  }
  return AGENT_FLEET_DEFAULT_MANAGED;
}

function agentFleetFileExtension(host) {
  return host === "codex" ? "toml" : "md";
}

function inspectAgentFleetFile(host, agent) {
  const meta = HOSTS[host];
  const filePath = path.join(meta.agentsDir, `${agent}.${agentFleetFileExtension(host)}`);
  const local = readFileHash(filePath);
  return {
    name: agent,
    path: filePath,
    present: local.exists,
    hash: local.hash,
  };
}

function readAgentFleetSource(agent) {
  const sourcePath = path.join(AGENT_FLEET_SOURCE_DIR, `${agent}.md`);
  const source = readFileHash(sourcePath);
  if (!source.exists) {
    return { status: "source-missing", path: sourcePath, hash: null };
  }
  return { status: "read", path: sourcePath, hash: source.hash };
}

function detectAgentFleetHost(host, managedAgents) {
  const meta = HOSTS[host];
  const files = managedAgents.map((agent) => inspectAgentFleetFile(host, agent));
  const installedAgents = files.filter((entry) => entry.present).map((entry) => entry.name);
  const missingAgents = files.filter((entry) => !entry.present).map((entry) => entry.name);
  const status = missingAgents.length === 0 ? "present" : installedAgents.length > 0 ? "partial" : "missing";

  let updateStatus = "not-checked";
  let updateReason = "Update checks were skipped.";
  const driftAgents = [];
  const syncedAgents = [];
  const sourceMissingAgents = [];
  const userManagedAgents = [];

  if (checkUpdates) {
    if (host === "claude") {
      // The ledger's `user_managed` records name the files that the operator keeps.
      const ledger = readInstallLedgerPaths();
      const receipt = { ok: ledger.ok, hashes: new Map(Object.entries(ledger.userManaged ?? {})) };
      for (const entry of files) {
        if (!entry.present) continue;
        const source = readAgentFleetSource(entry.name);
        if (source.status === "source-missing") {
          sourceMissingAgents.push(entry.name);
          continue;
        }
        if (source.hash === entry.hash) {
          syncedAgents.push(entry.name);
          continue;
        }
        // Differs from the packaged source: only a `user_managed` record whose
        // sha256 matches the file's *current* installed content exempts it.
        // An unreadable ledger, a path with no record, or a hash mismatch
        // (edited again after acceptance) all fall through to drift.
        if (receipt.ok && receipt.hashes.get(entry.path) !== undefined) {
          let installedHash = null;
          try {
            installedHash = sha256Buffer(fs.readFileSync(entry.path));
          } catch (_error) {
            installedHash = null;
          }
          if (installedHash === receipt.hashes.get(entry.path)) {
            userManagedAgents.push(entry.name);
            continue;
          }
        }
        driftAgents.push(entry.name);
      }

      if (driftAgents.length > 0) {
        updateStatus = "drift";
        updateReason = `Installed Claude agent definitions differ from the packaged repo-harness fleet source for: ${driftAgents.join(", ")}.`;
      } else if (sourceMissingAgents.length > 0) {
        updateStatus = "unknown";
        updateReason = `Packaged repo-harness fleet source is missing files for: ${sourceMissingAgents.join(", ")}.`;
      } else if (syncedAgents.length > 0 || userManagedAgents.length > 0) {
        updateStatus = "up-to-date";
        updateReason = userManagedAgents.length > 0
          ? `Installed Claude agent definitions match the packaged repo-harness fleet source, with user-managed exemptions accepted via receipt for: ${userManagedAgents.join(", ")}.`
          : "Installed Claude agent definitions match the packaged repo-harness fleet source.";
      } else {
        updateStatus = "not-checked";
        updateReason = "No installed Claude agent definitions to compare.";
      }
    } else {
      updateStatus = "not-applicable";
      updateReason = "Codex agent definitions are generated artifacts derived from the packaged repo-harness fleet source; readiness checks presence while installer golden tests prove generation.";
    }
  }

  return {
    label: meta.agentLabel,
    status,
    installed_agents: installedAgents,
    missing_agents: missingAgents,
    agents: files,
    update_status: updateStatus,
    update_reason: updateReason,
    drift_agents: driftAgents,
    synced_agents: syncedAgents,
    source_missing_agents: sourceMissingAgents,
    user_managed_agents: userManagedAgents,
  };
}

function detectCodexNativeRoleRouting() {
  if (!SELECTED_HOSTS.includes("codex")) {
    return {
      status: "not-applicable",
      reason: "Codex was not selected for this tooling report.",
      evidence_path: null,
    };
  }

  const stateRoot = path.join(REPO_ROOT, ".ai", "harness", "delegation");
  const statePath = path.join(stateRoot, "native-role-routing.json");
  if (!fs.existsSync(statePath)) {
    return {
      status: "unverified",
      reason: "No repo-scoped SubagentStart role/model evidence has been recorded.",
      evidence_path: statePath,
      observations: [],
    };
  }

  const state = readJson(statePath);
  if (!state || typeof state !== "object") {
    return {
      status: "invalid",
      reason: "The repo-scoped delegation evidence file is not valid JSON.",
      evidence_path: statePath,
      observations: [],
    };
  }

  const routingState = state;
  if (routingState.schema_version !== 1
    || routingState.required !== true
    || routingState.reasoning_effort_status !== "configured_unverified") {
    return {
      status: "invalid",
      reason: "The native role/model evidence state is malformed.",
      evidence_path: statePath,
      observations: [],
    };
  }

  function resolveEvidenceDirectory(relative) {
    if (typeof relative !== "string" || !relative.trim() || path.isAbsolute(relative)) return null;
    const stateRootStat = fs.lstatSync(stateRoot);
    if (stateRootStat.isSymbolicLink() || !stateRootStat.isDirectory()) return null;
    const root = fs.realpathSync(stateRoot);
    const resolved = path.resolve(root, relative);
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) return null;
    let current = root;
    for (const segment of path.relative(root, resolved).split(path.sep)) {
      current = path.join(current, segment);
      if (!fs.existsSync(current)) return { path: resolved, exists: false };
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
      const canonical = fs.realpathSync(current);
      if (!canonical.startsWith(`${root}${path.sep}`)) return null;
    }
    return { path: current, exists: true };
  }

  const currentEvidence = resolveEvidenceDirectory(routingState.evidence_dir);
  if (!currentEvidence) {
    return {
      status: "invalid",
      reason: "The native role/model evidence directory is missing or unsafe.",
      evidence_path: statePath,
      observations: [],
    };
  }
  if (!currentEvidence.exists) {
    return {
      status: "invalid",
      reason: "The native role/model evidence pointer targets a missing directory.",
      evidence_path: currentEvidence.path,
      observations: [],
    };
  }

  function observationFiles(directory) {
    if (!fs.existsSync(directory)) return [];
    try {
      const stat = fs.lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
      const entries = fs.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.name.endsWith(".json"));
      if (entries.some((entry) => !entry.isFile())) return null;
      return entries.map((entry) => path.join(directory, entry.name)).sort();
    } catch {
      return null;
    }
  }

  const evidenceDir = currentEvidence.path;
  const files = observationFiles(evidenceDir);
  if (files === null) {
    return {
      status: "invalid",
      reason: "The native role/model evidence directory cannot be read safely.",
      evidence_path: evidenceDir,
      observations: [],
    };
  }
  if (files.length === 0) {
    return {
      status: "unverified",
      reason: "No authoritative SubagentStart role/model observation has been recorded.",
      evidence_path: evidenceDir,
      observations: [],
    };
  }

  const bounded = (value, pattern) => typeof value === "string"
    && value.length > 0
    && value.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(value)
    && pattern.test(value);
  const validDate = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
  function configDigestMatches(observation) {
    if (!/^[a-f0-9]{64}$/.test(observation.config_sha256 || "")) return false;
    const roots = [path.join(REPO_ROOT, ".codex", "agents")];
    const codexHome = process.env.CODEX_HOME || (process.env.HOME ? path.join(process.env.HOME, ".codex") : "");
    if (codexHome) roots.push(path.join(codexHome, "agents"));
    try {
      const stat = fs.lstatSync(observation.config_path);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const canonicalFile = fs.realpathSync(observation.config_path);
      const withinAllowedRoot = roots.some((root) => {
        if (!fs.existsSync(root)) return false;
        const rootStat = fs.lstatSync(root);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
        const canonicalRoot = fs.realpathSync(root);
        return canonicalFile.startsWith(`${canonicalRoot}${path.sep}`);
      });
      if (!withinAllowedRoot) return false;
      const currentDigest = crypto.createHash("sha256").update(fs.readFileSync(canonicalFile)).digest("hex");
      return currentDigest === observation.config_sha256;
    } catch {
      return false;
    }
  }
  const observations = [];
  for (const file of files) {
    const observation = readJson(file);
    const commonValid = observation
      && typeof observation === "object"
      && observation.schema_version === 1
      && observation.required === true
      && ["verified", "unavailable", "mismatch", "unverified", "invalid"].includes(observation.status)
      && typeof observation.reason === "string"
      && observation.reason.trim().length > 0
      && observation.reason.length <= 512
      && !/[\u0000-\u001f\u007f]/.test(observation.reason)
      && observation.reasoning_effort_status === "configured_unverified"
      && validDate(observation.checked_at);
    let semanticValid = commonValid;
    if (semanticValid && ["verified", "mismatch"].includes(observation.status)) {
      semanticValid = bounded(observation.agent_id, /^[A-Za-z0-9._:-]+$/)
        && bounded(observation.turn_id, /^[A-Za-z0-9._:-]+$/)
        && bounded(observation.agent_type, /^[A-Za-z0-9_-]+$/)
        && observation.agent_type !== "default"
        && bounded(observation.observed_model, /^[A-Za-z0-9._-]+$/)
        && bounded(observation.configured_model, /^[A-Za-z0-9._-]+$/)
        && typeof observation.config_path === "string"
        && path.isAbsolute(observation.config_path)
        && configDigestMatches(observation)
        && (observation.status === "verified"
          ? observation.observed_model === observation.configured_model
          : observation.observed_model !== observation.configured_model);
    } else if (semanticValid && observation.status === "unavailable") {
      semanticValid = bounded(observation.agent_id, /^[A-Za-z0-9._:-]+$/)
        && bounded(observation.turn_id, /^[A-Za-z0-9._:-]+$/)
        && observation.agent_type === "default"
        && bounded(observation.observed_model, /^[A-Za-z0-9._-]+$/)
        && observation.configured_model === null
        && observation.config_path === null
        && observation.config_sha256 === null;
    } else if (semanticValid && observation.status === "unverified") {
      const agentIdValid = observation.agent_id === null
        || bounded(observation.agent_id, /^[A-Za-z0-9._:-]+$/);
      const turnIdValid = observation.turn_id === null
        || bounded(observation.turn_id, /^[A-Za-z0-9._:-]+$/);
      const agentTypeValid = observation.agent_type === null
        || bounded(observation.agent_type, /^[A-Za-z0-9_-]+$/);
      const observedModelValid = observation.observed_model === null
        || bounded(observation.observed_model, /^[A-Za-z0-9._-]+$/);
      semanticValid = agentIdValid
        && turnIdValid
        && agentTypeValid
        && observedModelValid
        && (observation.agent_id === null
          || observation.turn_id === null
          || observation.agent_type === null
          || observation.observed_model === null)
        && observation.configured_model === null
        && observation.config_path === null
        && observation.config_sha256 === null;
    }
    if (!semanticValid) {
      return {
        status: "invalid",
        reason: "A native role/model observation is structurally or semantically invalid.",
        evidence_path: evidenceDir,
        observations: [],
      };
    }
    observations.push({ ...observation, evidence_path: file });
  }

  const precedence = ["invalid", "mismatch", "unavailable", "unverified", "verified"];
  const status = precedence.find((candidate) => observations.some((entry) => entry.status === candidate)) || "invalid";
  const counts = Object.fromEntries(precedence.map((candidate) => [
    candidate,
    observations.filter((entry) => entry.status === candidate).length,
  ]));
  const reason = observations.length === 1
    ? observations[0].reason
    : `Aggregated ${observations.length} child observations: ${precedence.map((key) => `${key}=${counts[key]}`).join(", ")}.`;
  return {
    status,
    reason,
    evidence_path: evidenceDir,
    observations,
  };
}

function detectAgentFleet() {
  const managedAgents = resolveManagedAgents();
  const hosts = {};
  for (const host of SELECTED_HOSTS) {
    hosts[host] = detectAgentFleetHost(host, managedAgents);
  }

  const values = Object.values(hosts);
  const presentCount = values.filter((entry) => entry.status === "present").length;
  const anyInstalled = values.some((entry) => entry.installed_agents.length > 0);
  const status = values.length > 0 && presentCount === values.length
    ? "present"
    : anyInstalled
      ? "partial"
      : "missing";

  return {
    name: "agent_fleet",
    status,
    reason: status === "present"
      ? "Detected all repo-harness managed agent definitions on the requested hosts."
      : status === "partial"
        ? "Some repo-harness managed agent definitions are missing on the requested hosts."
        : "No repo-harness managed agent definitions were found on the requested hosts.",
    managed_agents: managedAgents,
    source: AGENT_FLEET_SOURCE_LABEL,
    install_command: AGENT_FLEET_INSTALL_COMMAND,
    native_role_routing: detectCodexNativeRoleRouting(),
    hosts,
  };
}

const ARCHCTX_PACKAGE_BIN = { packageName: ARCHCTX_CLI_PACKAGE, binName: ARCHCTX_CLI_PACKAGE };

/**
 * archctx belongs to the architecture plugin. Without it in the recorded
 * selection its detector reports this state and resolves or runs no binary.
 */
function inactivePluginTool(name, managed) {
  return {
    name,
    status: managed.status === "not-selected" ? "not-selected" : "selection-unreadable",
    reason: managed.reason,
    plugin: "architecture",
    readiness: "inactive",
    hook_policy: "do-not-block-hooks",
  };
}

function archctxContractsVersion() {
  const pkg = readJson(path.join(REPO_ROOT, "package.json"));
  if (!pkg || typeof pkg !== "object") return null;
  return (
    pkg.devDependencies?.[ARCHCTX_CONTRACTS_PACKAGE] ||
    pkg.dependencies?.[ARCHCTX_CONTRACTS_PACKAGE] ||
    pkg.optionalDependencies?.[ARCHCTX_CONTRACTS_PACKAGE] ||
    null
  );
}

/**
 * Reads the capability authority switch this repo runs on. Advisory only: a
 * missing or malformed policy never fails the probe, it just reports what could
 * be read so the operator sees which source the resolver would use.
 */
function archctxCapabilitySource() {
  const policy = readJson(path.join(REPO_ROOT, ".ai/harness/policy.json"));
  if (!policy || typeof policy !== "object") return "unknown";
  const context = policy.context;
  if (!context || typeof context !== "object") return "registry";
  const value = context.capability_source;
  if (value === undefined) return "registry";
  return typeof value === "string" ? value : "unknown";
}

function archctxNodeCount(nodesDir) {
  try {
    return fs.readdirSync(nodesDir).filter((name) => /\.ya?ml$/.test(name)).length;
  } catch (_error) {
    return 0;
  }
}

function bunExecutable() {
  if (process.versions.bun) {
    const selfBun = resolveWindowsLaunchTarget(process.execPath, { label: "bun" })?.path ?? null;
    if (selfBun) return selfBun;
  }
  const onPath = resolvePathCommand("bun");
  if (onPath) return onPath;
  return resolveWindowsLaunchTarget(path.join(HOME, ".bun", "bin", "bun"), { label: "bun" })?.path ?? null;
}

/**
 * The package-local archctx that repo-harness runs. The provider's
 * resolvePackageLocalArchctx() is the only rule: it checks the version, the
 * Node engine contract, bin.archctx and the binary. This probe runs that
 * function under Bun from the repo-harness package root and reports its
 * answer. It also validates `<Bun global>/node_modules/archctx`, the copy that
 * `rh update` links as PATH archctx. Only that directory counts: an ancestor
 * node_modules copy is outside the Bun global install and is not the managed
 * link. The
 * runnable command, with the resolved Node path, comes from
 * `rh arch projection status --json`. The selection is the
 * one that the shell gate read above: without `selected` the probe loads no
 * provider, `selected` is false, and the archctx detector resolves and runs
 * no binary.
 */
function detectManagedArchctx() {
  const selection = process.env.REPO_HARNESS_ARCHITECTURE_SELECTION;
  const unusable = (reason) => ({ status: "invalid", selected: selection === "selected", version: null, required_version: null, bin_path: null, node_range: null, reason, command_source: ARCHCTX_STATUS_COMMAND });
  if (selection !== "selected") {
    return { ...unusable(process.env.REPO_HARNESS_ARCHITECTURE_SELECTION_REASON || "the install selection cannot be read"), status: selection === "not-selected" ? "not-selected" : "selection-unreadable" };
  }
  const bun = bunExecutable();
  if (!bun) return unusable("bun is not available, so the managed archctx cannot be resolved");
  const script = [
    "const [contracts, providers, skillProjection, consumerRoot] = process.argv.slice(1);",
    "const { architecturePort, registerArchitecturePorts } = await import(contracts);",
    "registerArchitecturePorts((await import(providers)).ARCHITECTURE_PROVIDERS);",
    "const runtime = architecturePort('runtime');",
    "const { existsSync } = await import('fs');",
    "const { resolve } = await import('path');",
    "const globalPackageRoot = (await import(skillProjection)).bunGlobalPackageRoot(process.env);",
    "const globalRoot = globalPackageRoot && resolve(globalPackageRoot, '..', '..');",
    "let linkedBinPath = null;",
    "try { if (globalRoot && existsSync(resolve(globalRoot, 'node_modules', 'archctx', 'package.json'))) linkedBinPath = runtime.resolvePackageLocalArchctx(globalRoot).binaryPath; } catch { /* An invalid copy is not the managed link. */ }",
    "try { console.log(JSON.stringify({ ok: true, required: runtime.requiredArchctxVersion, resolved: runtime.resolvePackageLocalArchctx(consumerRoot), linkedBinPath })); }",
    "catch (error) { console.log(JSON.stringify({ ok: false, required: runtime.requiredArchctxVersion, reason: error instanceof Error ? error.message : String(error), linkedBinPath })); }",
  ].join("\n");
  const result = run(bun, [
    "-e", script,
    path.join(PACKAGE_ROOT, "src", "core", "architecture", "contracts.ts"),
    path.join(PACKAGE_ROOT, "src", "effects", "architecture", "providers.ts"),
    path.join(PACKAGE_ROOT, "src", "cli", "installer", "skill-projection.ts"),
    PACKAGE_ROOT,
  ], { cwd: PACKAGE_ROOT, timeoutMs: 15000 });
  const answer = result.ok ? parseJson(result.stdout.trim()) : null;
  if (!answer || typeof answer !== "object") {
    return unusable(`the provider resolution did not run: ${(result.error || result.stderr || result.stdout).trim().slice(0, 300) || `exit ${result.status}`}`);
  }
  // The global link is validated on its own, so a failed local copy does not make it unrelated.
  if (!answer.ok) return { ...unusable(answer.reason), required_version: answer.required, linked_bin_path: answer.linkedBinPath };
  return {
    status: "present",
    selected: true,
    version: answer.resolved.version,
    required_version: answer.required,
    bin_path: answer.resolved.binaryPath,
    linked_bin_path: answer.linkedBinPath,
    node_range: answer.resolved.nodeRange,
    reason: null,
    command_source: ARCHCTX_STATUS_COMMAND,
  };
}

/** Inspect the PATH binary separately from the managed runtime. */
function detectArchctx(managed) {
  if (!managed.selected) return inactivePluginTool("archctx", managed);
  const pathTarget = resolvePathTarget(ARCHCTX_CLI_PACKAGE, {
    packageBin: ARCHCTX_PACKAGE_BIN,
    requireDirectLaunch: true,
  });
  const pathBin = pathTarget?.path ?? null;
  const versionResult = pathBin ? run(pathBin, ["--version"], { timeoutMs: 1500, packageBin: ARCHCTX_PACKAGE_BIN }) : null;
  // Some archctx builds have no --version flag and answer with a multi-line help
  // envelope at exit 0. Report an unknown version instead of storing that blob.
  const versionOutput = versionResult?.ok ? versionResult.stdout.trim() : "";
  const realBin = pathTarget && resolveRealPath(pathTarget.entryPath);
  let packageRoot = pathTarget?.packageRoot ?? (realBin && path.dirname(realBin));
  let pathVersion = null;
  if (pathTarget?.packageRoot) {
    const manifest = readJson(path.join(pathTarget.packageRoot, "package.json"));
    if (manifest?.name === "archctx") pathVersion = manifest.version ?? null;
  } else {
    while (packageRoot) {
      const manifest = readJson(path.join(packageRoot, "package.json"));
      if (manifest?.name === "archctx") { pathVersion = manifest.version ?? null; break; }
      const parent = path.dirname(packageRoot);
      if (parent === packageRoot) break;
      packageRoot = parent;
    }
  }
  pathVersion ??= versionOutput && !versionOutput.includes("\n") ? versionOutput : null;
  // `rh update` links PATH archctx to the Bun global copy at the pin; repo-harness may run a nested copy.
  const unrelated = !!pathBin && ![managed.bin_path, managed.linked_bin_path].some(bin => bin && realBin === resolveRealPath(bin));
  const warnings = [];
  if (managed.status !== "present") {
    warnings.push(`Managed archctx is not usable: ${managed.reason}. Run rh update.`);
  }
  let fixCommand = null;
  let fixNote = null;
  if (unrelated) {
    const modules = packageRoot && path.dirname(packageRoot);
    const parent = modules && path.dirname(modules);
    const prefix = modules && path.basename(modules) === 'node_modules'
      ? (process.platform === 'win32' ? parent : path.basename(parent) === 'lib' ? path.dirname(parent) : null) : null;
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    const node = prefix && path.join(prefix, 'bin', 'node');
    const npm = prefix && path.join(prefix, process.platform === 'win32' ? 'npm.cmd' : 'bin/npm');
    fixCommand = npm && fs.existsSync(npm) && (process.platform === 'win32' || fs.existsSync(node))
      ? process.platform === 'win32' ? `"${npm}" --prefix "${prefix}" -g uninstall archctx` : `${quote(node)} ${quote(npm)} --prefix ${quote(prefix)} -g uninstall archctx`
      : null;
    fixNote = fixCommand ? null : `Remove ${realBin} with the package manager that owns it.`;
    warnings.push(`PATH archctx ${pathVersion ?? "(unknown version)"} at ${pathBin} is unrelated to the managed archctx ${managed.version ?? "(missing)"}. ${fixCommand ?? fixNote}`);
  }
  const contractsPackageVersion = archctxContractsVersion();
  const capabilitySource = archctxCapabilitySource();
  const nodesDir = path.join(REPO_ROOT, ARCHCTX_NODES_DIR);
  const nodesDirPresent = fs.existsSync(nodesDir);
  const nodeCount = nodesDirPresent ? archctxNodeCount(nodesDir) : 0;
  const nodesReady = nodesDirPresent && nodeCount > 0;
  const status = capabilitySource === "archcontext" && !nodesReady ? "partial" : "present";
  const sourceReason = capabilitySource === "archcontext"
    ? nodesReady
      ? `Capability source is archcontext and ${ARCHCTX_NODES_DIR} holds ${nodeCount} node file(s).`
      : `Capability source is archcontext, but ${ARCHCTX_NODES_DIR} is missing or empty.`
    : `Capability source is ${capabilitySource}; archctx nodes are not read by the resolver.`;

  return {
    name: "archctx",
    status,
    reason: [sourceReason, ...warnings].join(" "),
    warnings,
    cli_package: ARCHCTX_CLI_PACKAGE,
    contracts_package: ARCHCTX_CONTRACTS_PACKAGE,
    contracts_scope: "release-gated-packed-schema-authority",
    install_mode: "release-gated-runtime-dependency-when-projection-enabled",
    managed,
    path_copy: pathBin ? { bin_path: pathBin, real_path: realBin, version: pathVersion, relation: unrelated ? "unrelated" : "managed", fix_command: fixCommand, fix_note: fixNote } : null,
    contracts_package_version: contractsPackageVersion,
    capability_source: capabilitySource,
    capability_source_key: ARCHCTX_CAPABILITY_SOURCE_KEY,
    model_dir: path.join(REPO_ROOT, ARCHCTX_MODEL_DIR),
    nodes_dir: path.join(REPO_ROOT, ARCHCTX_NODES_DIR),
    nodes_dir_present: nodesDirPresent,
    node_count: nodeCount,
    readiness: unrelated ? "blocked" : "advisory",
    hook_policy: "do-not-block-hooks",
    vendoring_policy: "do-not-vendor",
    impact: {
      capability_resolution: status === "present" ? "unaffected" : "archcontext-nodes-missing",
      hook_correctness: "unaffected",
    },
  };
}

const runtimeCapabilities = detectRuntimeCapabilities(detectSkillsCli());
const managedArchctx = detectManagedArchctx();
const report = {
  generated_at: new Date().toISOString(),
  repo_root: REPO_ROOT,
  hosts: SELECTED_HOSTS,
  check_updates: checkUpdates,
  runtime_capabilities: runtimeCapabilities,
  tools: {
    herdr_skill: detectRequiredHerdrSkill(runtimeCapabilities.herdr_core),
    obsidian_runtime_skills: detectObsidianRuntimeSkills(),
    agent_fleet: detectAgentFleet(),
    archctx: detectArchctx(managedArchctx),
  },
};

const strictFailures = [];
if (strictReadiness && report.runtime_capabilities.herdr_core.status !== "present") {
  const hc = report.runtime_capabilities.herdr_core;
  strictFailures.push(`hc client is ${hc.status}; ${hc.command ?? `install hc >=${hc.min_version}`} and verify hc --version`);
}
if (strictReadiness && report.tools.herdr_skill.status !== "present") {
  // The skill source is `hc --skill`, so the update command cannot repair it until hc is present.
  const repairHcFirst = report.runtime_capabilities.herdr_core.status === "present" ? "" : "install hc first, then ";
  strictFailures.push(`Herdr skill readiness is ${report.tools.herdr_skill.status}; ${repairHcFirst}run ${report.tools.herdr_skill.install_command}`);
}
if (strictReadiness && ["missing", "partial"].includes(report.tools.agent_fleet.status)) {
  strictFailures.push(`Agent fleet readiness is ${report.tools.agent_fleet.status}: ${report.tools.agent_fleet.reason}`);
}
if (
  strictReadiness
  && report.tools.obsidian_runtime_skills.readiness === "managed"
  && ["missing", "partial", "invalid"].includes(report.tools.obsidian_runtime_skills.status)
) {
  const obsidian = report.tools.obsidian_runtime_skills;
  strictFailures.push(`Managed Obsidian companion Skill readiness is ${obsidian.status}: ${obsidian.reason}`);
}
if (
  strictReadiness
  && ["unverified", "unavailable", "mismatch", "invalid"].includes(report.tools.agent_fleet.native_role_routing.status)
) {
  const routing = report.tools.agent_fleet.native_role_routing;
  strictFailures.push(`Codex native role routing is ${routing.status}: ${routing.reason}`);
}

function printText(result) {
  console.log("External Tooling Report");
  console.log(`Hosts: ${result.hosts.join(", ")}`);
  console.log("");

  console.log("Runtime capabilities");
  for (const capability of Object.values(result.runtime_capabilities || {})) {
    const required = capability.required ? "required" : "optional";
    const pathBits = capability.path ? ` at ${capability.path}` : "";
    console.log(`  - ${capability.name}: ${capability.status} (${required})${pathBits}`);
    console.log(`    owner=${capability.owner}; required_for=${capability.required_for}`);
  }
  console.log("");

  const herdrSkill = result.tools.herdr_skill;
  console.log(`Herdr skill [${herdrSkill.status}]`);
  console.log(`  - Source: ${herdrSkill.source}`);
  for (const [host, skill] of Object.entries(herdrSkill.hosts)) console.log(`  - ${host}: ${skill.status} (${skill.path})`);
  if (herdrSkill.status !== "present") console.log(`  - Install: ${herdrSkill.install_command}`);
  console.log("");

  const obsidianRuntime = result.tools.obsidian_runtime_skills;
  console.log(`Obsidian runtime skills [${obsidianRuntime.status}]`);
  console.log(`  - Required: ${obsidianRuntime.required_skills.join(", ")}`);
  console.log(`  - Required by: ${obsidianRuntime.required_by}`);
  console.log(`  - Mode: ${obsidianRuntime.mode} (${obsidianRuntime.readiness})`);
  for (const host of SELECTED_HOSTS) {
    const entry = obsidianRuntime.hosts[host];
    console.log(`  - ${entry.label}: ${entry.status} (${entry.source})`);
    if (entry.missing_skills.length) {
      console.log(`    missing: ${entry.missing_skills.join(", ")}`);
    }
  }
  if (obsidianRuntime.status !== "present") console.log(`  - Install: ${obsidianRuntime.install_command}`);
  console.log(`  - Vendoring: ${obsidianRuntime.vendoring_policy}`);
  console.log("");

  const agentFleet = result.tools.agent_fleet;
  console.log(`Agent fleet [${agentFleet.status}]`);
  console.log(`  - Managed: ${agentFleet.managed_agents.join(", ")}`);
  for (const host of SELECTED_HOSTS) {
    const entry = agentFleet.hosts[host];
    console.log(`  - ${entry.label}: ${entry.status}, ${entry.installed_agents.length}/${entry.agents.length} agents`);
    if (entry.missing_agents.length) {
      console.log(`    missing: ${entry.missing_agents.join(", ")}`);
    }
    if (entry.update_status !== "not-checked") {
      console.log(`    updates: ${entry.update_status} (${entry.update_reason})`);
    }
    if (entry.user_managed_agents.length) {
      console.log(`    user-managed (receipt): ${entry.user_managed_agents.join(", ")}`);
    }
  }
  console.log(`  - Install: ${agentFleet.install_command}`);
  if (SELECTED_HOSTS.includes("codex")) {
    console.log(`  - Codex native role routing: ${agentFleet.native_role_routing.status} (${agentFleet.native_role_routing.reason})`);
  }
  console.log("");

  const archctx = result.tools.archctx;
  if (archctx.readiness === "inactive") {
    console.log(`ArchContext [${archctx.status}]\n  - ${archctx.reason}`);
    return;
  }

  console.log(`ArchContext [${archctx.status}]${archctx.path_copy ? ` (PATH copy: ${archctx.path_copy.relation})` : ""}`);
  console.log(`  - Managed CLI: ${archctx.managed.status}${archctx.managed.version ? ` (v${archctx.managed.version})` : ""}${archctx.managed.bin_path ? ` at ${archctx.managed.bin_path}` : ""}; Node ${archctx.managed.node_range ?? "unknown"}; runnable command from ${archctx.managed.command_source}`);
  console.log(`  - PATH copy: ${archctx.path_copy ? `${archctx.path_copy.relation}${archctx.path_copy.version ? ` (v${archctx.path_copy.version})` : ""} at ${archctx.path_copy.bin_path}` : "none"}`);
  for (const warning of archctx.warnings) console.log(`  - Warning: ${warning}`);
  console.log(`  - Contracts package: ${archctx.contracts_package}${archctx.contracts_package_version ? `@${archctx.contracts_package_version}` : " (not declared)"} (${archctx.contracts_scope})`);
  console.log(`  - Capability source: ${archctx.capability_source} via ${archctx.capability_source_key}`);
  console.log(`  - Nodes: ${archctx.nodes_dir_present ? `${archctx.node_count} file(s) in ${archctx.nodes_dir}` : `missing ${archctx.nodes_dir}`}`);
  console.log(`  - Impact: capability-resolution=${archctx.impact.capability_resolution}, hooks=${archctx.impact.hook_correctness}`);
  console.log(`  - Readiness: ${archctx.readiness} (${archctx.reason})`);
}

if (jsonOutput) {
  console.log(JSON.stringify(report, null, 2));
} else {
  printText(report);
}

if (strictFailures.length > 0) {
  for (const failure of strictFailures) {
    console.error(`[readiness] ${failure}`);
  }
  process.exit(2);
}
NODE_EOF
