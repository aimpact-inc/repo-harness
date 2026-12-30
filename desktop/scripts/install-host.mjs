// Invoked by the verified Desktop archive with its own Bun, before any host CLI is on PATH.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";

const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const home = homedir();
const stage = resolve(import.meta.dir, mac ? "../../../.." : "../..");
const target = process.argv[2];
if (!target || !isAbsolute(target) || basename(target) !== basename(stage)) throw new Error("Invalid Desktop destination");
const relative = mac ? "Contents/Resources/rh" : "rh";
const root = join(target, relative);
const install = process.env.BUN_INSTALL || join(home, ".bun");
if (!isAbsolute(install)) throw new Error("BUN_INSTALL must be an absolute path");
const bin = join(install, "bin");
const bunGlobal = join(install, "install/global");
const link = join(bunGlobal, "node_modules/repo-harness");
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const manifest = dir => JSON.parse(readFileSync(join(dir, relative, "package.json"), "utf8"));
const refuse = path => { throw new Error(`Preserved existing path: ${path}. Check the installation before retrying.`); };
const pkg = manifest(stage);
if (pkg.name !== "repo-harness" || !pkg.version) throw new Error("Invalid Desktop package");
const previous = stat(target);
if (previous && (!previous.isDirectory() || manifest(target).name !== pkg.name ||
  !existsSync(join(root, "desktop/cli.ts")))) refuse(target);
const json = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const real = path => { try { return realpathSync(path); } catch { return null; } };

// `bun add -g repo-harness` leaves a real directory that the global Bun manifest lists. Only that package can move.
const migrate = Boolean(stat(link)?.isDirectory() && stat(bunGlobal).isDirectory() && json(join(link, "package.json"))?.name === pkg.name &&
  typeof json(join(bunGlobal, "package.json"))?.dependencies?.[pkg.name] === "string");
// A link to this destination stays valid after the user deletes the app.
const linked = stat(link)?.isSymbolicLink() &&
  (resolve(dirname(link), readlinkSync(link)) === resolve(root) || (previous && real(link) === real(root)));
if (stat(link) && !migrate && !linked) refuse(link);

// The one package link is the location that existing skill projections and Pi resolve.
const launchers = windows ? {
  "rh.cmd": '@echo off\r\n@"%~dp0..\\install\\global\\node_modules\\repo-harness\\bin\\rh.cmd" %*\r\n',
  "repo-harness-hook.cmd": '@echo off\r\nsetlocal\r\nset "root=%~dp0..\\install\\global\\node_modules\\repo-harness"\r\n"%root%\\bin\\bun.exe" "%root%\\dist\\hook-entry.js" %*\r\n',
} : {
  rh: '#!/bin/sh\nroot=' + quote(root) + '\nexec "$root/bin/rh" "$@"\n',
  "repo-harness-hook": '#!/bin/sh\nroot=' + quote(root) + '\nexec "$root/bin/bun" "$root/dist/hook-entry.js" "$@"\n',
};
function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
// Bun creates links on POSIX and a pair of .exe and .bunx files on Windows. The .bunx file names its target in UTF-16LE.
const oldBins = [];
const bunBin = path => {
  if (!migrate) return false;
  if (!windows) return stat(path).isSymbolicLink() && Boolean(real(path)?.startsWith(realpathSync(link) + sep));
  const record = path.replace(/\.(exe|bunx)$/, ".bunx");
  return Boolean(stat(path).isFile() && stat(record)?.isFile() &&
    readFileSync(record).toString("utf16le").replaceAll("/", "\\").includes("install\\global\\node_modules\\repo-harness\\"));
};
const shims = windows ? ["rh", "repo-harness-hook"].flatMap(name => [`${name}.exe`, `${name}.bunx`]) : [];
for (const name of [...Object.keys(launchers), ...shims]) {
  const path = join(bin, name);
  const entry = stat(path);
  if (!entry || (entry.isFile() && launchers[name] !== undefined && readFileSync(path, "utf8") === launchers[name])) continue;
  if (!bunBin(path)) refuse(path);
  oldBins.push(name);
}

function run(dir, ...args) {
  const runtime = join(dir, relative);
  const tools = join(runtime, "bin");
  // A first install may have added hc after this terminal started.
  const search = [tools, bin, process.env.PATH];
  if (!windows) search.push(join(home, ".local/bin"));
  const result = spawnSync(join(tools, windows ? "bun.exe" : "bun"), ["--no-install", "--no-env-file", join(runtime, "src/cli/index.ts"), ...args], {
    cwd: home, stdio: "inherit",
    env: { ...process.env, PATH: search.filter(Boolean).join(delimiter) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Desktop CLI failed: ${args[0]}`);
}

// Each entry reverses one completed change. A failed entry does not stop the remaining entries.
const undo = [];
function move(from, to) {
  renameSync(from, to);
  undo.push(() => renameSync(to, from));
}

// Bun removes a package that its lock no longer lists, so the manifest and the lock must change together before the link
// exists. Bun does this in a copy. The installation in use stays complete until the copy is ready.
function prepareBunGlobal() {
  const saved = mkdtempSync(join(dirname(bunGlobal), ".rh-previous-"));
  const next = join(saved, "next");
  try {
    mkdirSync(join(saved, "bin"));
    cpSync(bunGlobal, next, { recursive: true, verbatimSymlinks: true });
    const result = spawnSync(join(stage, relative, "bin", windows ? "bun.exe" : "bun"), ["remove", "-g", pkg.name], {
      cwd: next, encoding: "utf8",
      env: { ...process.env, BUN_INSTALL_GLOBAL_DIR: next, BUN_INSTALL_BIN: join(saved, "bin") },
    });
    const manifest = json(join(next, "package.json"));
    if (result.status !== 0 || !manifest || manifest.dependencies?.[pkg.name] !== undefined || stat(join(next, "node_modules/repo-harness"))) {
      throw new Error(`Bun could not release the global repo-harness package: ${result.error?.message ?? result.stderr}`);
    }
    return { saved, next };
  } catch (error) {
    // This run made the whole directory, and nothing has moved into it yet.
    rmSync(saved, { recursive: true, force: true });
    throw error;
  }
}

run(stage, "--version");
const global = migrate ? prepareBunGlobal() : null;
mkdirSync(dirname(target), { recursive: true });
const recovery = mkdtempSync(join(dirname(target), ".rh-install-"));
const candidate = join(recovery, basename(stage));
const backup = join(recovery, "previous");
try {
  cpSync(stage, candidate, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
  if (mac && spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]).status !== 0) {
    throw new Error("Desktop signature verification failed after copy");
  }
  mkdirSync(bin, { recursive: true });
  if (previous) move(target, backup);
  move(candidate, target);
  if (global) {
    for (const name of oldBins) move(join(bin, name), join(global.saved, "bin", name));
    move(bunGlobal, join(global.saved, "global"));
    move(global.next, bunGlobal);
  }
  mkdirSync(dirname(link), { recursive: true });
  if (!stat(link)) {
    symlinkSync(root, link, windows ? "junction" : "dir");
    undo.push(() => unlinkSync(link));
  }
  for (const [name, text] of Object.entries(launchers)) {
    const path = join(bin, name);
    if (!stat(path)) {
      writeFileSync(path, text, { mode: 0o755, flag: "wx" });
      undo.push(() => unlinkSync(path));
    }
  }
  const state = join(process.env.REPO_HARNESS_HOME || join(home, ".repo-harness"), "install-state.json");
  run(target, existsSync(state) ? "update" : "install", "--no-external-skills");
} catch (error) {
  const failures = [];
  for (const step of undo.reverse()) {
    try { step(); } catch (failure) { failures.push(failure); }
  }
  console.error(`Installation stopped. Recovery directory: ${recovery}`);
  if (failures.length) {
    if (global) console.error(`The previous CLI is in ${global.saved}`);
    throw new AggregateError([error, ...failures], "Installation failed and the previous installation was not fully restored");
  }
  if (global) rmSync(global.saved, { recursive: true, force: true });
  throw error;
}
console.log(`Installed ${target} with rh ${pkg.version}.`);
if (global) console.log(`Previous CLI from bun add -g preserved at ${global.saved}`);
if (previous) console.log(`Previous Desktop preserved at ${backup}`);
else rmdirSync(recovery);
console.log(`Run rh setup check and review the host hooks. CLI directory: ${bin}`);
