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
export REPO_HARNESS_TOOLING_PACKAGE_ROOT="$package_root"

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
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const argv = process.argv.slice(2);
let jsonOutput = false;
let strictReadiness = false;
let checkUpdates = false;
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
// Skills CLI reporting is opt-in. PATH resolution is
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
const PACKAGE_ROOT = process.env.REPO_HARNESS_TOOLING_PACKAGE_ROOT;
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
const ARCHCTX_CLI_PACKAGE = "archctx";
const ARCHCTX_CONTRACTS_PACKAGE = "archctx-contracts";
const ARCHCTX_MODEL_DIR = ".archcontext/model";
const ARCHCTX_NODES_DIR = ".archcontext/model/nodes";
const ARCHCTX_CAPABILITY_SOURCE_KEY = ".ai/harness/policy.json#context.capability_source";
const ARCHCTX_STATUS_COMMAND = "rh arch projection status --json";
let timeoutBin;
const HOSTS = {
  claude: { skillsDir: path.join(HOME, ".claude", "skills") },
  codex: { skillsDir: path.join(HOME, ".codex", "skills") },
};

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

function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (_error) {
    return null;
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

function detectHuacnleeCargo() {
  const { version: recommended } = require(path.join(PACKAGE_ROOT, "src/core/tools/huacnlee-cargo.json"));
  const bin = resolvePathCommand("cargo");
  const install = "rh run install-huacnlee-cargo";
  const tool = {
    name: "huacnlee/cargo", required: false, path: bin, status: "missing",
    version: null, recommended_version: recommended, latest_version: null,
    update_status: "not-checked", install_command: null, upgrade_command: null,
    reason: "Cargo not found on PATH.",
  };
  if (!bin) return { ...tool, install_command: install };
  const probe = run(bin, ["-V"], { timeoutMs: 3000, env: { CARGO_FORK_AUTO_UPDATE: "0", RUSTUP_AUTO_INSTALL: "0" } });
  const line = probe.stdout.trim();
  if (!probe.ok || !/^cargo \d+\.\d+\.\d+[^\r\n]*$/.test(line)) {
    return { ...tool, status: "unavailable", reason: "Cannot read cargo -V." };
  }
  const version = /\(huacnlee\/cargo (\d+\.\d+\.\d+-\d+), https:\/\/huacnlee\.github\.io\/cargo\/\)$/.exec(line)?.[1];
  if (!version) {
    return line.includes("huacnlee/cargo")
      ? { ...tool, status: "unavailable", reason: "Unrecognized fork version." }
      : { ...tool, status: "other", reason: "Active Cargo is not the recommended fork.", install_command: install };
  }
  tool.status = "present";
  tool.version = version;
  tool.reason = `Installed ${version}. Recommended ${recommended}.`;
  // The suffix is a numeric build number, not a SemVer prerelease.
  function newer(a, b) {
    const left = a.split(/[.-]/).map(BigInt);
    const right = b.split(/[.-]/).map(BigInt);
    const i = left.findIndex((n, index) => n !== right[index]);
    return i >= 0 && left[i] > right[i];
  }
  if (newer(recommended, version)) {
    tool.update_status = "update-available";
    tool.upgrade_command = install;
  }
  if (checkUpdates) {
    const curl = resolvePathCommand("curl");
    const result = curl && run(curl, ["-q", "-fsSL", "--max-time", "4", "https://api.github.com/repos/huacnlee/cargo/releases/latest"], { timeoutMs: 5000 });
    if (result?.ok) {
      try {
        const tag = JSON.parse(result.stdout)?.tag_name;
        tool.latest_version = typeof tag === "string" ? /^v(\d+\.\d+\.\d+-\d+)$/.exec(tag)?.[1] ?? null : null;
      } catch { /* No release evidence. */ }
    }
    if (tool.latest_version) {
      tool.reason += ` Latest ${tool.latest_version}.`;
      if (newer(tool.latest_version, version) && newer(tool.latest_version, recommended)) {
        tool.upgrade_command = "cargo self-update";
      }
      tool.update_status = tool.upgrade_command ? "update-available" : "up-to-date";
    } else {
      tool.reason += " GitHub release check unavailable.";
      if (!tool.upgrade_command) tool.update_status = "unavailable";
    }
  }
  return tool;
}

function herdrCoreCapability() {
  const capability = commandCapability("hc", "persistent agent terminals, task sessions and notify relay through herdr-core", "platform-runtime", true);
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
  runtime_capabilities: runtimeCapabilities,
  tools: {
    huacnlee_cargo: detectHuacnleeCargo(),
    herdr_skill: detectRequiredHerdrSkill(runtimeCapabilities.herdr_core),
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

  const cargo = result.tools.huacnlee_cargo;
  console.log(`huacnlee/cargo [${cargo.status}, optional] ${cargo.reason}`);
  if (cargo.install_command) console.log(`  - Install ${cargo.recommended_version}: ${cargo.install_command}`);
  if (cargo.upgrade_command) console.log(`  - Upgrade: ${cargo.upgrade_command}`);
  console.log("");

  const herdrSkill = result.tools.herdr_skill;
  console.log(`Herdr skill [${herdrSkill.status}]`);
  console.log(`  - Source: ${herdrSkill.source}`);
  for (const [host, skill] of Object.entries(herdrSkill.hosts)) console.log(`  - ${host}: ${skill.status} (${skill.path})`);
  if (herdrSkill.status !== "present") console.log(`  - Install: ${herdrSkill.install_command}`);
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
