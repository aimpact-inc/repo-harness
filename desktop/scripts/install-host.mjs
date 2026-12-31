// Invoked by the verified Desktop archive with its own Bun, before any host CLI is on PATH.
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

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
// The terminal installers name the release that they asked for.
const release = process.argv[3];
if (release !== undefined && release !== pkg.version) throw new Error(`The archive of release ${release} holds rh ${pkg.version}. Nothing was installed.`);
const json = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const real = path => { try { return realpathSync(path); } catch { return null; } };

// This file exists while a run is in progress, so a second run waits. It names each directory that the run uses.
// The phase is "prepare" (only copies exist), "exchange" (files move) or "setup" (the new installation is in use).
const store = dirname(bunGlobal);
const journal = join(store, ".rh-exchange.json");
function writeJournal(record, first = false) {
  const draft = `${journal}.${process.pid}`;
  writeFileSync(draft, JSON.stringify(record));
  if (!first) return renameSync(draft, journal);
  try { linkSync(draft, journal); } finally { unlinkSync(draft); }
}
function running(pid) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}
/** What a global Bun command changes: the manifest, the lock and the installed names. The Desktop link does not count. */
function fingerprint(dir) {
  const names = path => existsSync(path) ? readdirSync(path).sort() : [];
  const modules = join(dir, "node_modules");
  return JSON.stringify([
    Boolean(stat(join(modules, "repo-harness"))?.isDirectory()),
    ...["package.json", "bun.lock", "bun.lockb"].map(file => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "base64") : null),
    ...names(modules).filter(name => name !== "repo-harness").map(name => name.startsWith("@") ? [name, names(join(modules, name))] : name),
  ]);
}
/** The directory itself. A rename keeps it, and a directory that takes the same path later has another one. */
const identity = dir => { const { dev, ino } = lstatSync(dir, { bigint: true }); return `${dev}:${ino}`; };
/** The files of an app: a file that someone adds, replaces or removes changes this. */
function contents(dir) {
  const hash = createHash("sha256");
  const visit = path => {
    for (const name of readdirSync(join(dir, path)).sort()) {
      const child = join(path, name);
      const entry = lstatSync(join(dir, child), { bigint: true });
      if (entry.isDirectory()) visit(child);
      else hash.update(`${child}\0${entry.size}\0${entry.mtimeNs}\n`);
    }
  };
  visit("");
  return hash.digest("hex");
}
const removeEmpty = dir => { if (stat(dir)?.isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir); };
const linksTo = (path, dir) => Boolean(stat(path)?.isSymbolicLink()) && resolve(dirname(path), readlinkSync(path)) === resolve(dir);
const launcherDraft = (name, pid) => join(bin, `.${name}.${pid}`);

/**
 * Puts back the files from before a run. A failed run and the run after a stopped one both use it. Each step looks at the
 * files and not at a list of finished steps, so it can stop at any point and start again. The journal goes last.
 * It deletes only a copy of the run: a path that the run made below a name of its own, or a directory that left such a
 * path and is still the same one with the same files. Everything else stays, and the result names it.
 */
function restore(record, file = journal) {
  const { target, candidate, backup, saved, next } = record;
  const recovery = dirname(candidate);
  const failures = [];
  const step = action => { try { action(); } catch (failure) { failures.push(failure); } };
  const remove = dir => rmSync(dir, { recursive: true, force: true });
  const changedApp = join(recovery, "changed");
  let foreign = false;
  const finish = () => {
    if (failures.length === 0) step(() => unlinkSync(file));
    const kept = saved && stat(saved) ? readdirSync(saved).filter(name => /^(packages|command-)/.test(name)).map(name => [name.startsWith("packages")
      ? "Another process changed the global Bun packages during the installation. Add its packages again. Its version is preserved at"
      : "Another process wrote a command during the installation. It is preserved at", join(saved, name)]) : [];
    if (foreign) kept.push(["Another app took the place of the new one. It stays at", target]);
    if (stat(changedApp)) kept.push(["Files of the new app changed during the installation. It is preserved at", changedApp]);
    if (failures.length === 0 && stat(backup)) kept.push(["The app from before is preserved at", backup]);
    return { failures, kept };
  };
  if (record.phase === "prepare") {
    // The run made these directories, and nothing has moved into them.
    for (const dir of saved ? [recovery, next, saved] : [recovery]) step(() => remove(dir));
    return finish();
  }
  for (const [name, text] of Object.entries(record.launchers)) {
    const path = join(bin, name);
    step(() => { if (stat(path)?.isFile() && readFileSync(path, "utf8") === text) unlinkSync(path); });
    step(() => rmSync(launcherDraft(name, record.pid), { force: true }));
  }
  if (record.linked) step(() => { if (linksTo(link, join(target, relative))) unlinkSync(link); });
  step(() => {
    if (!stat(target) || stat(candidate)) return;
    // Missing files do not prove that the app at the destination is the one of this run.
    if (identity(target) === record.app.identity) renameSync(target, contents(target) === record.app.contents ? candidate : changedApp);
    else foreign = Boolean(stat(backup)) || !record.previous;
  });
  step(() => { if (stat(backup) && !stat(target)) renameSync(backup, target); });
  if (saved) {
    // Something that another process put in the place of a moved file stays in the recovery directory.
    const aside = (path, name) => {
      let to = join(saved, name);
      for (let i = 2; stat(to); i++) to = join(saved, `${name}-${i}`);
      renameSync(path, to);
    };
    step(() => {
      if (!stat(join(saved, "global"))) return;
      if (stat(bunGlobal)) aside(bunGlobal, "packages");
      renameSync(join(saved, "global"), bunGlobal);
    });
    for (const name of record.oldBins) step(() => {
      const from = join(saved, "bin", name);
      if (!stat(from)) return;
      if (stat(join(bin, name))) aside(join(bin, name), `command-${name}`);
      renameSync(from, join(bin, name));
    });
  }
  // The copies of this run can go only when each file from before is at its place.
  if (failures.length) return finish();
  if (saved) {
    const trash = join(saved, "trash");
    const discard = dir => {
      if (dir) renameSync(dir, trash);
      const own = join(trash, "node_modules/repo-harness");
      if (stat(own)?.isSymbolicLink()) unlinkSync(own);
      remove(trash);
    };
    step(() => {
      // An earlier attempt came to the end of this step.
      if (!stat(saved)) return;
      discard();
      if (stat(next)) discard(next);
      for (const name of readdirSync(saved).filter(name => name.startsWith("packages"))) {
        if (identity(join(saved, name)) === record.packages && fingerprint(join(saved, name)) === record.print) discard(join(saved, name));
      }
      removeEmpty(join(saved, "bin"));
      removeEmpty(saved);
    });
  }
  step(() => { remove(candidate); removeEmpty(recovery); });
  return finish();
}
const report = kept => { for (const [text, path] of kept) console.error(`${text} ${path}`); };

/** Ends an earlier run that stopped. */
function recover() {
  if (!stat(store)) return;
  for (const name of readdirSync(store)) {
    const pid = /^\.rh-exchange\.json\.(\d+)$/.exec(name)?.[1];
    if (pid && !running(Number(pid))) rmSync(join(store, name), { force: true });
  }
  // A recovery renames the journal to a name with its own process, so only one run of two can do it.
  const claims = readdirSync(store).filter(name => /^\.rh-exchange\.\d+\.json$/.test(name));
  const found = claims.length ? join(store, claims[0]) : journal;
  if (!stat(found)) return;
  const record = json(found);
  const child = (path, parent, prefix) => typeof path === "string" && dirname(path) === parent && basename(path).startsWith(prefix);
  const plain = names => names.every(name => basename(name) === name && /^(rh|repo-harness-hook)(\.\w+)?$/.test(name));
  if (!record || !["prepare", "exchange", "setup"].includes(record.phase) || !isAbsolute(record.target) ||
    !child(dirname(record.candidate), dirname(record.target), ".rh-install-") || dirname(record.backup) !== dirname(record.candidate) ||
    (record.saved && !(child(record.saved, store, ".rh-previous-") && child(record.next, store, ".rh-next-"))) ||
    !plain([...Object.keys(record.launchers), ...record.oldBins]) || (record.phase === "exchange" && !record.app)) refuse(found);
  const owner = claims.length ? Number(claims[0].split(".")[2]) : record.pid;
  if (running(owner)) throw new Error(`Another installation is running (process ${owner}). Wait until it ends, then retry.`);
  const file = join(store, `.rh-exchange.${process.pid}.json`);
  try { renameSync(found, file); } catch (error) {
    throw error.code === "ENOENT" ? new Error("Another installation started at the same time. Wait until it ends, then retry.") : error;
  }
  if (record.phase === "setup") {
    removeEmpty(dirname(record.candidate));
    unlinkSync(file);
    console.log("An earlier installation stopped during the host setup. Its app is in use, and this run completes the setup.");
    for (const path of [record.saved, record.backup]) if (path && stat(path)) console.log(`Preserved from that installation: ${path}`);
    return;
  }
  const { failures, kept } = restore(record, file);
  report(kept);
  if (failures.length) throw new AggregateError(failures, "An earlier installation stopped before its end, and its files are not fully restored. Correct the errors, then run the installer again");
  console.log("An earlier installation stopped before its end. The files from before it are back.");
}
recover();

const previous = stat(target);
if (previous && (!previous.isDirectory() || manifest(target).name !== pkg.name ||
  !existsSync(join(root, "desktop/cli.ts")))) refuse(target);

// `bun add -g repo-harness` leaves a real directory that the global Bun manifest lists. Only that package can move.
const migrate = Boolean(stat(link)?.isDirectory() && stat(bunGlobal).isDirectory() && json(join(link, "package.json"))?.name === pkg.name &&
  typeof json(join(bunGlobal, "package.json"))?.dependencies?.[pkg.name] === "string");
// A link to this destination stays valid after the user deletes the app.
const linked = linksTo(link, root) || (stat(link)?.isSymbolicLink() && previous && real(link) === real(root));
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
// Bun creates links on POSIX and a pair of .exe and .bunx files on Windows. The .bunx file starts with its target in UTF-16LE,
// relative to the parent of the bin directory, and a quote ends it.
const oldBins = [];
const bunBin = path => {
  if (!migrate) return false;
  if (!windows) return stat(path).isSymbolicLink() && Boolean(real(path)?.startsWith(realpathSync(link) + sep));
  const shim = path.replace(/\.(exe|bunx)$/, "");
  const entry = json(join(link, "package.json")).bin?.[basename(shim)];
  if (!entry || ![`${shim}.exe`, `${shim}.bunx`].every(file => stat(file)?.isFile())) return false;
  // Bun writes the same program for each command, so another program under one of the names is not from Bun.
  const programs = Object.keys(json(join(link, "package.json")).bin).map(name => join(bin, `${name}.exe`)).filter(file => stat(file)?.isFile());
  if (programs.some(file => !readFileSync(file).equals(readFileSync(`${shim}.exe`)))) return false;
  const named = readFileSync(`${shim}.bunx`).toString("utf16le").split('"')[0];
  return resolve(install, named).toLowerCase() === resolve(link, entry).toLowerCase();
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

// Bun removes a package that its lock no longer lists, so the manifest and the lock must change together before the link
// exists. Bun does this in a copy. The installation in use stays complete until the copy is ready. The copy is a sibling
// of the original, because the lock names a package from a local folder by its path relative to the global directory.
function prepareBunGlobal({ saved, next }) {
  // Bun links the commands of every remaining package again. Those links name the copy, so they go to a directory of their own.
  const unused = join(saved, "unused");
  mkdirSync(join(saved, "bin"), { recursive: true, mode: 0o700 });
  const original = fingerprint(bunGlobal);
  cpSync(bunGlobal, next, { recursive: true, verbatimSymlinks: true });
  chmodSync(next, stat(bunGlobal).mode & 0o777);
  const result = spawnSync(join(stage, relative, "bin", windows ? "bun.exe" : "bun"), ["remove", "-g", pkg.name], {
    cwd: next, encoding: "utf8",
    env: { ...process.env, BUN_INSTALL_GLOBAL_DIR: next, BUN_INSTALL_BIN: unused },
  });
  const manifest = json(join(next, "package.json"));
  if (result.status !== 0 || !manifest || manifest.dependencies?.[pkg.name] !== undefined || stat(join(next, "node_modules/repo-harness"))) {
    throw new Error(`Bun could not release the global repo-harness package: ${result.error?.message ?? result.stderr}`);
  }
  rmSync(unused, { recursive: true, force: true });
  return { original, print: fingerprint(next) };
}

/** Publishes the complete launcher in one step, and never over another file. */
function writeLauncher(path, text) {
  const draft = launcherDraft(basename(path), process.pid);
  writeFileSync(draft, text, { mode: 0o755 });
  try { linkSync(draft, path); } finally { unlinkSync(draft); }
}

run(stage, "--version");
const recovery = join(dirname(target), `.rh-install-${randomUUID()}`);
const candidate = join(recovery, basename(stage));
const backup = join(recovery, "previous");
const saved = migrate ? join(store, `.rh-previous-${randomUUID()}`) : null;
const record = {
  phase: "prepare", pid: process.pid, target, candidate, backup, previous: Boolean(previous),
  // Only what this run writes. A file that is there already stays on a rollback.
  launchers: Object.fromEntries(Object.entries(launchers).filter(([name]) => !stat(join(bin, name)) || oldBins.includes(name))),
  linked: !stat(link), oldBins,
  ...(migrate && { saved, next: join(store, `.rh-next-${randomUUID()}`) }),
};
const enter = phase => { record.phase = phase; writeJournal(record); };
mkdirSync(store, { recursive: true });
mkdirSync(dirname(target), { recursive: true });
try { writeJournal(record, true); } catch (error) {
  throw error.code === "EEXIST" ? new Error("Another installation started at the same time. Wait until it ends, then retry.") : error;
}
try {
  mkdirSync(recovery, { mode: 0o700 });
  let original;
  if (migrate) ({ original, print: record.print } = prepareBunGlobal(record));
  cpSync(stage, candidate, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
  if (mac && spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]).status !== 0) {
    throw new Error("Desktop signature verification failed after copy");
  }
  mkdirSync(bin, { recursive: true });
  record.app = { identity: identity(candidate), contents: contents(candidate) };
  if (migrate) record.packages = identity(record.next);
  enter("exchange");
  if (previous) renameSync(target, backup);
  renameSync(candidate, target);
  if (migrate) {
    for (const name of oldBins) renameSync(join(bin, name), join(saved, "bin", name));
    renameSync(bunGlobal, join(saved, "global"));
    if (fingerprint(join(saved, "global")) !== original) {
      throw new Error("Another process changed the global Bun packages during the installation. Run the installer again.");
    }
    renameSync(record.next, bunGlobal);
  }
  mkdirSync(dirname(link), { recursive: true });
  if (!stat(link)) symlinkSync(root, link, windows ? "junction" : "dir");
  for (const [name, text] of Object.entries(record.launchers)) writeLauncher(join(bin, name), text);
  // The new installation is complete. A stop in the host setup leaves it in use, and the next run updates it.
  enter("setup");
  // The CLI keeps this file in the home directory, also when REPO_HARNESS_HOME names another place.
  run(target, existsSync(join(home, ".repo-harness/install-state.json")) ? "update" : "install", "--no-external-skills");
} catch (error) {
  if (record.phase === "setup") {
    try { enter("exchange"); } catch (failure) { console.error(`Cannot write ${journal}: ${failure.message}`); }
  }
  const { failures, kept } = restore(record);
  report(kept);
  if (failures.length) {
    console.error(`Installation stopped. Recovery directory: ${recovery}`);
    if (saved) console.error(`The previous CLI is in ${saved}`);
    throw new AggregateError([error, ...failures], "Installation failed and the previous installation was not fully restored. Run the installer again to restore it");
  }
  throw error;
}
removeEmpty(recovery);
unlinkSync(journal);
console.log(`Installed ${target} with rh ${pkg.version}.`);
if (migrate) console.log(`Previous CLI from bun add -g preserved at ${saved}`);
if (previous) console.log(`Previous Desktop preserved at ${backup}`);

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
