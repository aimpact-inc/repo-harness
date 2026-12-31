// Invoked by the verified Desktop archive with its own Bun, before any host CLI is on PATH.
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
const json = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const real = path => { try { return realpathSync(path); } catch { return null; } };

// This file exists only while a run exchanges files. It names the directories that hold the installation from before.
const journal = join(dirname(bunGlobal), ".rh-exchange.json");
function writeJournal(record) {
  const draft = `${journal}.${process.pid}`;
  writeFileSync(draft, JSON.stringify(record));
  renameSync(draft, journal);
}
/** What a global Bun command changes: the manifest, the lock and the installed names. The Desktop link does not count. */
function fingerprint(dir) {
  const names = path => existsSync(path) ? readdirSync(path).sort() : [];
  const modules = join(dir, "node_modules");
  return JSON.stringify([
    ...["package.json", "bun.lock", "bun.lockb"].map(file => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "base64") : null),
    ...names(modules).filter(name => name !== "repo-harness").map(name => name.startsWith("@") ? [name, names(join(modules, name))] : name),
  ]);
}
/** Deletes the copy of the global packages that a run made. A copy that another process changed stays, and its path is returned. */
function discardCopy(dir, print) {
  if (!stat(dir)) return [];
  if (fingerprint(dir) !== print) return [dir];
  const own = join(dir, "node_modules/repo-harness");
  if (stat(own)?.isSymbolicLink()) unlinkSync(own);
  rmSync(dir, { recursive: true, force: true });
  return [];
}
const removeEmpty = dir => { if (stat(dir)?.isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir); };
function running(pid) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Puts back what a stopped run had moved. Each step looks at the files, so a stop in here is safe too. */
function recover() {
  if (!stat(journal)) return;
  const record = json(journal);
  if (!record || (record.saved && [record.saved, record.next].some(dir => dirname(dir) !== dirname(bunGlobal))) ||
    dirname(record.candidate) !== dirname(record.backup) || !basename(dirname(record.candidate)).startsWith(".rh-install-")) refuse(journal);
  if (running(record.pid)) throw new Error(`Another installation is running (process ${record.pid}). Wait until it ends, then retry.`);
  const kept = [];
  if (record.saved) {
    const { saved, next, print } = record;
    const displaced = join(saved, "displaced");
    if (stat(join(saved, "global"))) {
      if (stat(bunGlobal)) renameSync(bunGlobal, displaced);
      renameSync(join(saved, "global"), bunGlobal);
    }
    for (const [name, text] of Object.entries(record.launchers)) {
      const path = join(bin, name);
      if (stat(path)?.isFile() && readFileSync(path, "utf8") === text) unlinkSync(path);
    }
    for (const name of readdirSync(join(saved, "bin"))) {
      const path = join(bin, name);
      if (stat(path)) {
        renameSync(path, join(saved, `displaced-${name}`));
        kept.push(join(saved, `displaced-${name}`));
      }
      renameSync(join(saved, "bin", name), path);
    }
    kept.push(...discardCopy(displaced, print), ...discardCopy(next, print));
    removeEmpty(join(saved, "bin"));
    removeEmpty(saved);
  }
  if (!stat(record.target) && stat(record.backup)) renameSync(record.backup, record.target);
  if (stat(record.backup)) kept.push(record.backup);
  // The stopped run copied the new app to this path and did not move it to its place.
  rmSync(record.candidate, { recursive: true, force: true });
  removeEmpty(dirname(record.candidate));
  unlinkSync(journal);
  console.log("An earlier installation stopped before its end. The files from before it are back.");
  for (const path of kept) console.log(`Preserved from that installation: ${path}`);
}
recover();

const previous = stat(target);
if (previous && (!previous.isDirectory() || manifest(target).name !== pkg.name ||
  !existsSync(join(root, "desktop/cli.ts")))) refuse(target);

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
// exists. Bun does this in a copy. The installation in use stays complete until the copy is ready. The copy is a sibling
// of the original, because the lock names a package from a local folder by its path relative to the global directory.
function prepareBunGlobal() {
  const saved = mkdtempSync(join(dirname(bunGlobal), ".rh-previous-"));
  const next = mkdtempSync(join(dirname(bunGlobal), ".rh-next-"));
  try {
    mkdirSync(join(saved, "bin"));
    const original = fingerprint(bunGlobal);
    cpSync(bunGlobal, next, { recursive: true, verbatimSymlinks: true });
    const result = spawnSync(join(stage, relative, "bin", windows ? "bun.exe" : "bun"), ["remove", "-g", pkg.name], {
      cwd: next, encoding: "utf8",
      env: { ...process.env, BUN_INSTALL_GLOBAL_DIR: next, BUN_INSTALL_BIN: join(saved, "bin") },
    });
    const manifest = json(join(next, "package.json"));
    if (result.status !== 0 || !manifest || manifest.dependencies?.[pkg.name] !== undefined || stat(join(next, "node_modules/repo-harness"))) {
      throw new Error(`Bun could not release the global repo-harness package: ${result.error?.message ?? result.stderr}`);
    }
    return { saved, next, original, print: fingerprint(next) };
  } catch (error) {
    // This run made both directories, and nothing has moved into them yet.
    for (const dir of [saved, next]) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Publishes the complete launcher in one step, and never over another file. */
function writeLauncher(path, text) {
  const draft = join(bin, `.${basename(path)}.${process.pid}`);
  writeFileSync(draft, text, { mode: 0o755 });
  try { linkSync(draft, path); } finally { unlinkSync(draft); }
}

run(stage, "--version");
const global = migrate ? prepareBunGlobal() : null;
mkdirSync(dirname(target), { recursive: true });
const recovery = mkdtempSync(join(dirname(target), ".rh-install-"));
const candidate = join(recovery, basename(stage));
const backup = join(recovery, "previous");
mkdirSync(dirname(bunGlobal), { recursive: true });
const record = { pid: process.pid, target, candidate, backup, launchers, ...(global && { saved: global.saved, next: global.next, print: global.print }) };
try {
  cpSync(stage, candidate, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
  if (mac && spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]).status !== 0) {
    throw new Error("Desktop signature verification failed after copy");
  }
  mkdirSync(bin, { recursive: true });
  writeJournal(record);
  if (previous) move(target, backup);
  move(candidate, target);
  if (global) {
    for (const name of oldBins) move(join(bin, name), join(global.saved, "bin", name));
    move(bunGlobal, join(global.saved, "global"));
    if (fingerprint(join(global.saved, "global")) !== global.original) {
      throw new Error("Another process changed the global Bun packages during the installation. Run the installer again.");
    }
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
      writeLauncher(path, text);
      undo.push(() => unlinkSync(path));
    }
  }
  // The new installation is complete. A stop in the host setup leaves it in use, and the next run updates it.
  unlinkSync(journal);
  // The CLI keeps this file in the home directory, also when REPO_HARNESS_HOME names another place.
  run(target, existsSync(join(home, ".repo-harness/install-state.json")) ? "update" : "install", "--no-external-skills");
} catch (error) {
  const failures = [];
  const step = action => { try { action(); } catch (failure) { failures.push(failure); } };
  step(() => writeJournal(record));
  for (const action of undo.reverse()) step(action);
  if (failures.length) {
    console.error(`Installation stopped. Recovery directory: ${recovery}`);
    if (global) console.error(`The previous CLI is in ${global.saved}`);
    throw new AggregateError([error, ...failures], "Installation failed and the previous installation was not fully restored. Run the installer again to restore it");
  }
  if (global) {
    for (const path of discardCopy(global.next, global.print)) {
      console.error(`Another process changed the global Bun packages during the installation. Its version is preserved at ${path}`);
    }
    removeEmpty(join(global.saved, "bin"));
    removeEmpty(global.saved);
  }
  // The previous app is back at its place, so this directory holds only the copy that this run made.
  rmSync(candidate, { recursive: true, force: true });
  removeEmpty(recovery);
  unlinkSync(journal);
  throw error;
}
console.log(`Installed ${target} with rh ${pkg.version}.`);
if (global) console.log(`Previous CLI from bun add -g preserved at ${global.saved}`);
if (previous) console.log(`Previous Desktop preserved at ${backup}`);
else rmdirSync(recovery);

// The installer ran the CLI with its own PATH. The next terminal has only the PATH of the user.
const same = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
const userPath = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => resolve(dir));
const local = join(home, ".local/bin");
const needed = [bin, ...(!windows && existsSync(join(local, "hc")) ? [local] : [])].filter(dir => !userPath.some(entry => same(entry, dir)));
if (needed.length) {
  console.log(windows ? `Add ${needed.join(delimiter)} to your user PATH.`
    : `Add this line to your shell profile: export PATH=${needed.map(quote).join(":")}:"$PATH"`);
}
const own = userPath.findIndex(dir => same(dir, bin));
for (const dir of userPath.slice(0, Math.max(own, 0))) {
  for (const name of windows ? ["rh.exe", "rh.cmd", "rh.ps1"] : ["rh"]) {
    if (existsSync(join(dir, name))) console.log(`Another rh comes first on your PATH: ${join(dir, name)}. Remove it, or put ${bin} before it.`);
  }
}
console.log(`Run rh setup check and review the host hooks. CLI directory: ${bin}`);
