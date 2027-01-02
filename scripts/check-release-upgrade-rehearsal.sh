#!/usr/bin/env bash
# Upgrade rehearsal of the 0.46 cutover: the supported published parent installs
# this checkout's unpublished candidate.
#
# It runs only on a disposable GitHub-hosted runner, as lane
# release-rehearsal of .github/workflows/probe.yml. The runner is the
# isolation: the script installs into the runner's real HOME and Bun global
# directory, changes the install records and recreates a managed link.
# GitHub discards the machine after the job.
#
# What it proves that scripts/check-tarball-install-smoke.sh does not: the
# exact published 0.46.0 parent runs
# `update --version <candidate>` with its own command name, installs the
# candidate package, the candidate reconciles the runtime, `rh --version`
# then gives the candidate, no command link of another name stays, and the
# managed archctx link moves from the parent's archctx pin to the candidate's
# pin. The parent's own `update --version <parent> --no-cli` makes that managed link
# first: `install` does not link archctx, only the update path does.
# The candidate must preserve user content on an aged install. A second
# update must leave the paths used by the rehearsal untouched.
#
# How: it packs repo-harness from a `git archive` copy of HEAD, serves the
# candidate version from a registry on 127.0.0.1, and passes every other
# request to registry.npmjs.org. The first update must fetch the tarball once.
#
# Not covered: the npm publish path and provenance, the external
# skills, standalone `hc` upgrades, and the refusal cases of one release (for example a
# stale mcp.local.json), which the release PR adds by hand. It needs network
# access to registry.npmjs.org, and it fails when the candidate version is
# already on npm: the rehearsal is only valid before the publish.
set -euo pipefail

fail() { echo "[rehearsal] FAIL: $*" >&2; exit 1; }

# Refuse other environments before inspecting HOME.
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${PROBE_LANE:-}" == release-rehearsal ]] \
  || fail "run only in the release-rehearsal lane on a disposable GitHub-hosted runner"
case "${PROBE_RUNNER:-}/${RUNNER_OS:-}" in
  ubuntu-latest/Linux|macos-15-intel/macOS) ;;
  *) fail "unsupported rehearsal runner: ${PROBE_RUNNER:-unset}/${RUNNER_OS:-unset}" ;;
esac
for tool in rh repo-harness hc; do
  found="$(command -v "$tool" || true)"
  [[ -z "$found" ]] || fail "this machine is not fresh: $tool is on PATH at $found"
done
for path in "$HOME/.repo-harness" "$HOME/.bun/install/global/node_modules/repo-harness"; do
  [[ ! -e "$path" && ! -L "$path" ]] || fail "this machine is not fresh: $path exists"
done
# The checks below read the Bun global directory under ~/.bun; Bun must install there.
# On a fresh runner that directory does not exist yet, so the precondition reads
# the variables that move it, and the parent install below proves where Bun wrote.
[[ -z "${BUN_INSTALL:-}" || "$BUN_INSTALL" == "$HOME/.bun" ]] || fail "BUN_INSTALL is $BUN_INSTALL, not $HOME/.bun"
for var in BUN_INSTALL_GLOBAL_DIR BUN_INSTALL_BIN; do
  [[ -z "${!var:-}" ]] || fail "$var is set to ${!var}; the rehearsal reads the Bun global directory under $HOME/.bun"
done
[[ -d "${RUNNER_TEMP:-}" ]] || fail "RUNNER_TEMP is not a directory; the rehearsal runs only on a GitHub-hosted runner"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d "$RUNNER_TEMP/upgrade-rehearsal.XXXXXX")"
REGISTRY_PID=""
cleanup() {
  local exit_code=$?
  if [[ -n "$REGISTRY_PID" ]]; then
    kill -TERM "$REGISTRY_PID" 2>/dev/null || true
    wait "$REGISTRY_PID" 2>/dev/null || true
  fi
  if [[ $exit_code -ne 0 && -f "$WORK/registry.log" ]]; then
    echo "[rehearsal] registry log:" >&2
    cat "$WORK/registry.log" >&2
  fi
  exit "$exit_code"
}
trap cleanup EXIT

# Candidate source: the HEAD commit of the checkout.
SRC="$WORK/src"
mkdir -p "$SRC"
git -C "$ROOT" archive HEAD | tar -x -C "$SRC"
CANDIDATE="$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).version)' "$SRC/package.json")"
[[ -n "$CANDIDATE" ]] || fail "the candidate version is empty"
ARCHCTX_PIN="$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).dependencies.archctx ?? "")' "$SRC/package.json")"
[[ -n "$ARCHCTX_PIN" ]] || fail "the candidate does not pin archctx"

NPM_REGISTRY=https://registry.npmjs.org
PARENT=0.46.0
PUBLISHED_PARENT="$(npm view "repo-harness@$PARENT" version --registry "$NPM_REGISTRY" 2>"$WORK/view-parent.err")" \
  || { cat "$WORK/view-parent.err" >&2; fail "npm view of the exact parent version failed"; }
[[ "$PUBLISHED_PARENT" == "$PARENT" ]] || fail "npm did not confirm repo-harness@$PARENT"
[[ "$PARENT" != "$CANDIDATE" ]] || fail "the cutover needs an unpublished candidate newer than $PARENT"
# Only a confirmed not-found counts as unpublished; any other error fails.
if npm view "repo-harness@$CANDIDATE" version --registry "$NPM_REGISTRY" >"$WORK/view-candidate.out" 2>&1; then
  fail "repo-harness@$CANDIDATE is already on npm"
fi
grep -q 'E404' "$WORK/view-candidate.out" \
  || { cat "$WORK/view-candidate.out" >&2; fail "npm view of the candidate failed with an error other than E404"; }
echo "[rehearsal] parent $PARENT -> candidate $CANDIDATE (archctx pin $ARCHCTX_PIN)"

# The pack script builds dist/ in the copy with a Bun cache of its own,
# so the parent install below starts from the runner's cache.
build() { env "BUN_INSTALL_CACHE_DIR=$WORK/bun-cache-build" "$@"; }
(cd "$SRC" && build bun install --frozen-lockfile >"$WORK/candidate-install.log" 2>&1) \
  || { cat "$WORK/candidate-install.log" >&2; fail "bun install of the candidate source failed"; }
PACK_DIR="$WORK/pack"
mkdir -p "$PACK_DIR"
(cd "$SRC" && build npm pack --silent --pack-destination "$PACK_DIR" >/dev/null)
CORE_TGZ="$PACK_DIR/repo-harness-$CANDIDATE.tgz"
[[ -f "$CORE_TGZ" ]] || fail "pack did not produce the candidate tarball"

cat >"$WORK/registry.ts" <<'TS_EOF'
// Args: <version> <port-file> <name>=<tarball>=<package.json> ...
const [version, portFile, ...specs] = process.argv.slice(2);
const upstreamBase = "https://registry.npmjs.org";
let base = "";
const staged = await Promise.all(specs.map(async (spec) => {
  const [name, tgz, manifestPath] = spec.split("=");
  const bytes = new Uint8Array(await Bun.file(tgz).arrayBuffer());
  const shasum = new Bun.CryptoHasher("sha1").update(bytes).digest("hex");
  const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
  return { name, bytes, shasum, integrity, manifest: await Bun.file(manifestPath).json() };
}));
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    console.log(req.method, url.pathname);
    for (const pkg of staged) {
      if (url.pathname === `/${pkg.name}`) {
        const packument = await (await fetch(`${upstreamBase}/${pkg.name}`, { headers: { accept: "application/json" } })).json();
        packument.versions[version] = {
          ...pkg.manifest,
          _id: `${pkg.name}@${version}`,
          dist: { tarball: `${base}/${pkg.name}/-/${pkg.name}-${version}.tgz`, shasum: pkg.shasum, integrity: pkg.integrity },
        };
        packument["dist-tags"].latest = version;
        return Response.json(packument);
      }
      if (url.pathname === `/${pkg.name}/-/${pkg.name}-${version}.tgz`) {
        console.log("TARBALL SERVED", pkg.name, version);
        return new Response(pkg.bytes);
      }
    }
    const upstream = await fetch(`${upstreamBase}${url.pathname}${url.search}`, {
      headers: { accept: req.headers.get("accept") ?? "application/json" },
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" },
    });
  },
});
base = `http://127.0.0.1:${server.port}`;
await Bun.write(portFile, String(server.port));
console.log("registry on", base);
TS_EOF

bun "$WORK/registry.ts" "$CANDIDATE" "$WORK/port" \
  "repo-harness=$CORE_TGZ=$SRC/package.json" \
  >"$WORK/registry.log" 2>&1 &
REGISTRY_PID=$!
for _ in $(seq 1 100); do
  [[ -s "$WORK/port" ]] && break
  kill -0 "$REGISTRY_PID" 2>/dev/null || fail "the local registry exited at start"
  sleep 0.1
done
[[ -s "$WORK/port" ]] || fail "the local registry did not start"
LOCAL_REGISTRY="http://127.0.0.1:$(cat "$WORK/port")"

# Prints the version of the archctx package that ~/.bun/bin/archctx resolves to.
archctx_link_version() {
  bun -e '
    const { realpathSync, existsSync, readFileSync } = require("node:fs");
    const { dirname, join } = require("node:path");
    let dir = dirname(realpathSync(process.argv[1]));
    while (true) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        if (pkg.name === "archctx") { console.log(pkg.version); break; }
      }
      if (dirname(dir) === dir) process.exit(1);
      dir = dirname(dir);
    }
  ' "$HOME/.bun/bin/archctx"
}

echo "[rehearsal] 1/5 install parent repo-harness@$PARENT from npm"
bun add -g "repo-harness@$PARENT" >"$WORK/parent-add.log" 2>&1 || { cat "$WORK/parent-add.log" >&2; fail "bun add of the parent failed"; }
[[ -f "$HOME/.bun/install/global/node_modules/repo-harness/package.json" ]] || fail "bun add -g did not install into $HOME/.bun/install/global"
# The exact supported parent already ships the rh CLI.
PARENT_CLI="$(bun -e 'console.log(Object.keys((await Bun.file(process.argv[1]).json()).bin).filter(name => name !== "repo-harness-hook").join(" "))' "$HOME/.bun/install/global/node_modules/repo-harness/package.json")"
[[ "$PARENT_CLI" == rh ]] || fail "the supported parent must declare the rh CLI bin"
[[ "$(command -v "$PARENT_CLI")" == "$HOME/.bun/bin/$PARENT_CLI" ]] || fail "$PARENT_CLI resolves to '$(command -v "$PARENT_CLI" || true)', not $HOME/.bun/bin/$PARENT_CLI"
[[ "$("$PARENT_CLI" --version)" == "$PARENT" ]] || fail "installed parent is not $PARENT"
# Opt in so the parent creates the managed block in the user's CLAUDE.md.
"$PARENT_CLI" install --no-cli --no-external-skills --report-language follow >"$WORK/install.log" 2>&1 || { cat "$WORK/install.log" >&2; fail "parent install failed"; }
# The macOS runner omits ~/.local/bin. The parent adds it only inside its
# install process, so each subsequent invocation needs it in this shell.
if [[ "$RUNNER_OS" == macOS ]]; then
  export PATH="$PATH:$HOME/.local/bin"
fi
# The parent's update to its own version, from npm, makes the managed archctx
# link of the parent pin, as on a user machine that ran update once.
PARENT_ARCHCTX_PIN="$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).dependencies.archctx ?? "")' "$HOME/.bun/install/global/node_modules/repo-harness/package.json")"
[[ -n "$PARENT_ARCHCTX_PIN" ]] || fail "the parent does not pin archctx"
"$PARENT_CLI" update --version "$PARENT" --no-cli --no-external-skills >"$WORK/parent-update.log" 2>&1 \
  || { cat "$WORK/parent-update.log" >&2; fail "the parent update to its own version failed"; }
BEFORE_LINK_VERSION="$(archctx_link_version 2>/dev/null || true)"
echo "[rehearsal] archctx link before update: ${BEFORE_LINK_VERSION:-absent} (parent pin $PARENT_ARCHCTX_PIN)"
[[ "$BEFORE_LINK_VERSION" == "$PARENT_ARCHCTX_PIN" ]] \
  || fail "before the update, $HOME/.bun/bin/archctx resolves to archctx '${BEFORE_LINK_VERSION:-missing}', not the parent pin $PARENT_ARCHCTX_PIN"

echo "[rehearsal] 2/5 age the parent install"
cat >"$WORK/host.ts" <<'TS_EOF'
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isManagedEntry, type HookEntry, type HooksByEvent } from "./src/src/cli/installer/managed-entries";
import type { DoctorReport } from "./src/src/cli/commands/doctor";
import { markedBlockLayout } from "./src/src/core/host-config/marked-block";
import { hostConfigPaths, readLedger, writeLedger } from "./src/src/effects/host-config/store";
import { observeEntryIdentity, observePathEntry } from "./src/src/effects/host-config/whole-path";
import { pathRecordIsCurrent, pathRecordKey } from "./src/src/effects/host-config/path-records";
import { retiredAgentFleetTargets, retiredAgentRecordCheck } from "./src/src/cli/installer/install-profile";
import { isRetiredPluginId } from "./src/src/core/skill-surface/plugin-manifest";

const home = realpathSync(process.env.HOME!);
const claude = join(home, ".claude");
const settings = join(claude, "settings.json");
const rules = join(claude, "CLAUDE.md");
const agents = join(claude, "agents");
const agent = join(agents, "rehearsal-user.md");
const userHook: HookEntry = { hooks: [{ type: "command", command: "true # rehearsal user hook", timeout: 5 }] };
const userLine = "Keep my rehearsal notes.";
const userAgent = Buffer.from("---\nname: rehearsal-user\ndescription: Keep my notes.\n---\nRead my notes.\n");
const watched = join(import.meta.dir, "watched.json");
const baseline = join(import.meta.dir, "baseline.json");
const retiring = join(import.meta.dir, "retiring.json");
const retainedFleet = join(import.meta.dir, "retained-fleet.json");
const installState = join(home, ".repo-harness/install-state.json");
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const pluginIds = (): string[] => json(installState).plugins.map((plugin: { id: string }) => {
  assert.equal(typeof plugin.id, "string", `unexpected plugin entry in ${installState}`);
  return plugin.id;
});
/** The skills that the candidate no longer ships. */
const retiredNames = new Set<string>(json(join(import.meta.dir, "src/assets/skill-commands/manifest.json")).retiredPackages.map((entry: { name: string }) => entry.name));
const state = (message: string) => console.log(`[rehearsal] state: ${message}`);

function outsideRules() {
  const text = readFileSync(rules, "utf8");
  const block = markedBlockLayout(text, "global-working-rules");
  assert(block.kind === "balanced", `missing or unbalanced managed block in ${rules}`);
  return text.slice(0, block.start) + text.slice(block.end);
}

function checkUserContent() {
  const hooks: HookEntry[] = json(settings).hooks.Stop;
  assert.equal(hooks.filter(entry => isDeepStrictEqual(entry, userHook)).length, 1, `user hook changed in ${settings}`);
  assert.equal(outsideRules().split("\n").filter(line => line === userLine).length, 1, `user line changed in ${rules}`);
  assert(lstatSync(agent).isFile() && readFileSync(agent).equals(userAgent), `user file changed at ${agent}`);
}

function age() {
  const layout = hostConfigPaths(process.env);
  const ledger = readLedger(layout);
  const records = { ...ledger.paths };
  const entries = (root: string, type: string) => Object.keys(records).sort().filter(path =>
    !retiredNames.has(basename(path)) && dirname(path) === root && records[path].host === "claude" && records[path].kind === "created" && records[path].committed.type === type);
  const [unrecorded, restored] = entries(join(claude, "skills"), "symlink");
  const isRetiredFleet = retiredAgentRecordCheck(process.env);
  const [fleet, recordedFleet, editedFleet] = entries(agents, "file").filter(path => isRetiredFleet(path, records[path]));
  assert(unrecorded && restored, `need two recorded Claude skill links in ${layout.ledger}`);
  assert(fleet && recordedFleet && editedFleet, `need three recorded Claude fleet files in ${layout.ledger}`);
  for (const path of [unrecorded, restored, fleet, recordedFleet, editedFleet]) {
    assert(pathRecordIsCurrent(path, records[path]), `missing or stale parent entry: ${path}`);
  }
  for (const path of [unrecorded, restored]) assert(statSync(path).isDirectory(), `missing skill target: ${path}`);
  for (const path of [settings, rules]) assert(lstatSync(path).isFile(), `expected regular file: ${path}`);
  const paths = new Set([settings, rules, agent, layout.ledger, unrecorded, restored, fleet, recordedFleet, editedFleet]);
  const config: { hooks: HooksByEvent } = json(settings);
  let count = 0;
  const reverseMembers = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).reverse()) as T;
  for (const group of Object.values(config.hooks)) {
    for (const [index, entry] of group.entries()) {
      if (!isManagedEntry(entry)) continue;
      // Lifecycle entries have only one member. Reorder the nested command too.
      const reordered = reverseMembers(entry);
      reordered.hooks = entry.hooks.map(reverseMembers);
      assert.notEqual(JSON.stringify(reordered), JSON.stringify(entry), `cannot reorder a hook in ${settings}`);
      group[index] = reordered;
      count++;
    }
  }
  assert(count > 0, `no rh hooks in ${settings}`);
  config.hooks.Stop.push(userHook);
  writeFileSync(settings, JSON.stringify(config, null, 2) + "\n");
  state(`hook member order: ${count} entries in ${settings}`);

  delete records[unrecorded];
  delete records[fleet];
  appendFileSync(editedFleet, "\nUser edit to former fleet role.\n");
  writeFileSync(retainedFleet, JSON.stringify(Object.fromEntries([fleet, editedFleet].map(path => [path, snapshot(path)]))));
  // Create the replacement first so the filesystem cannot reuse the old inode.
  const target = readlinkSync(restored);
  symlinkSync(target, restored + ".new");
  renameSync(restored + ".new", restored);
  assert.equal(readlinkSync(restored), target);
  assert.notEqual(observeEntryIdentity(restored), records[restored].identity, `link was not restored: ${restored}`);
  state(`restored skill link: ${restored}`);

  // Each one is unchanged here, so the update must remove the entry and its record.
  const unchanged = Object.keys(records).filter(path => (retiredNames.has(basename(path)) || isRetiredFleet(path, records[path])) && pathRecordIsCurrent(path, records[path]));
  assert(unchanged.includes(recordedFleet), `need unchanged recorded fleet proof: ${recordedFleet}`);
  writeFileSync(retiring, JSON.stringify(unchanged));
  const retiredPlugins = pluginIds().filter(isRetiredPluginId);
  state(`retired plugins that the update must drop: ${retiredPlugins.join(", ") || "none"}`);
  state(`retired skills and fleet files that the update must remove: ${unchanged.join(", ") || "none"}`);

  if (process.platform === "darwin") {
    let changed = 0;
    for (const [path, record] of Object.entries(records)) {
      if (path === restored || record.identity === undefined) continue;
      assert.equal(observeEntryIdentity(path), record.identity, `missing or stale parent identity: ${path}`);
      const identity = record.identity.replace(/^\d+/, device => String(BigInt(device) + 1n));
      assert.notEqual(identity, record.identity, `cannot change device number for ${path}`);
      records[path] = { ...record, identity };
      paths.add(path);
      changed++;
    }
    assert(paths.has(recordedFleet), `no recorded fleet identity to age in ${layout.ledger}`);
    state(`new device number: ${changed} records including ${recordedFleet}`);
  }
  writeLedger(layout, { ...ledger, paths: records });
  state(`unrecorded skill link: ${unrecorded}`);
  state(`unrecorded fleet file: ${fleet}`);

  outsideRules();
  appendFileSync(rules, "\n" + userLine + "\n");
  writeFileSync(agent, userAgent, { flag: "wx" });
  checkUserContent();
  state(`user hook, line and agent: ${settings}, ${rules}, ${agent}`);
  writeFileSync(watched, JSON.stringify([...paths]));
}

function snapshot(path: string) {
  // A digest alone misses a same-byte rewrite or a link recreated with the same target.
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  return { entry: observePathEntry(path), identity: observeEntryIdentity(path), mtime: String(stat.mtimeNs) };
}

function checkRetired(paths: string[]) {
  const expected: string[] = json(retiring);
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const records = readLedger(hostConfigPaths(process.env)).paths;
  const stay = expected.filter(path => present(path) || records[path]);
  assert(!stay.length, `unchanged retired skills or fleet records stay: ${stay.join(", ")}`);
  const preserved = json(retainedFleet);
  for (const [path, before] of Object.entries(preserved)) {
    assert(isDeepStrictEqual(snapshot(path), before), `update changed unrecorded or edited fleet file: ${path}`);
    assert(!records[path], `update retained a retired fleet ownership claim: ${path}`);
  }
  for (const { path } of retiredAgentFleetTargets(process.env)) {
    const key = pathRecordKey(process.env, path);
    assert(!records[key], `update recorded a retired fleet role: ${key}`);
    assert(!present(path) || Object.hasOwn(preserved, key), `update generated or retained an unexpected fleet file: ${path}`);
  }
  const plugins = pluginIds();
  assert(plugins.length > 0 && !plugins.some(isRetiredPluginId), `retired plugins stay: ${plugins.join(", ")}`);
  const lost = paths.filter(path => !present(path) && !expected.includes(path));
  assert(!lost.length, `update removed: ${lost.join(", ")}`);
}

function checkUpdate() {
  checkUserContent();
  const paths: string[] = json(watched);
  const { checks, summary }: DoctorReport = json(join(import.meta.dir, "doctor.json"));
  assert(Array.isArray(checks) && checks.length > 0, "missing doctor checks");
  const failed = checks.filter(check => check.status === "fail");
  assert.equal(summary.fail, failed.length, "inconsistent doctor summary");
  assert.equal(Number(process.argv[3]), failed.length ? 1 : 0, "unexpected doctor exit status");
  for (const check of failed) {
    const details = JSON.stringify(check);
    const path = paths.find(path => new RegExp(RegExp.escape(relative(home, path)) + "(?![\\w.-])").test(details));
    assert(!path, `doctor failed for ${path}: ${check.id} ${check.detail}`);
  }
  checkRetired(paths);
  writeFileSync(baseline, JSON.stringify(Object.fromEntries(paths.map(path => [path, snapshot(path)]))));
}

function checkRepeat() {
  const changes = Object.entries(json(baseline)).filter(([path, before]) => !isDeepStrictEqual(snapshot(path), before));
  assert(!changes.length, `second update wrote to: ${changes.map(([path]) => path).join(", ")}`);
}

switch (process.argv[2]) {
  case "age": age(); break;
  case "check": checkUpdate(); break;
  case "repeat": checkRepeat(); break;
  default: throw new Error("unknown rehearsal phase");
}
TS_EOF
bun "$WORK/host.ts" age || fail "could not age the parent install"

update_candidate() {
  local cli="$1" log="$2"
  env NPM_CONFIG_REGISTRY="$LOCAL_REGISTRY" BUN_CONFIG_REGISTRY="$LOCAL_REGISTRY" \
    "$cli" update --version "$CANDIDATE" --no-external-skills >"$log" 2>&1 \
    || { local code=$?; cat "$log" >&2; fail "update exited $code"; }
}

echo "[rehearsal] 3/5 parent update --version $CANDIDATE against $LOCAL_REGISTRY"
update_candidate "$PARENT_CLI" "$WORK/update.log"

echo "[rehearsal] 4/5 check the result"
[[ "$(command -v rh)" == "$HOME/.bun/bin/rh" ]] || fail "rh resolves to '$(command -v rh || true)', not $HOME/.bun/bin/rh"
[[ "$(rh --version)" == "$CANDIDATE" ]] || fail "rh --version is not $CANDIDATE after update"
[[ ! -e "$HOME/.bun/bin/repo-harness" && ! -L "$HOME/.bun/bin/repo-harness" ]] || fail "the retired repo-harness command link stays after update"
LINK_VERSION="$(archctx_link_version 2>/dev/null || true)"
[[ "$LINK_VERSION" == "$ARCHCTX_PIN" ]] || fail "$HOME/.bun/bin/archctx resolves to archctx '${LINK_VERSION:-missing}', not the pin $ARCHCTX_PIN"
echo "[rehearsal] archctx link: $BEFORE_LINK_VERSION -> $LINK_VERSION"
count="$(grep -c "^TARBALL SERVED repo-harness $CANDIDATE\$" "$WORK/registry.log" || true)"
[[ "$count" == 1 ]] || fail "registry served the repo-harness@$CANDIDATE tarball $count times, expected 1"
grep '^TARBALL SERVED' "$WORK/registry.log"
doctor_exit=0
rh doctor --json >"$WORK/doctor.json" || doctor_exit=$?
bun "$WORK/host.ts" check "$doctor_exit" || fail "candidate host check failed"

echo "[rehearsal] 5/5 repeat rh update --version $CANDIDATE"
update_candidate rh "$WORK/repeat.log"
bun "$WORK/host.ts" repeat || fail "the second update changed the host"
echo "[rehearsal] OK: $PARENT -> $CANDIDATE"
