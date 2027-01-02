// Invoked by the verified Desktop archive with its own Bun, before any host CLI is on PATH.
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";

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

// This file names each directory that a run uses, from its first copy to the end of the host setup. The run after a stopped
// one reads it. The phase is "prepare" (only copies exist) or "exchange" (files move, then the host setup runs). The new app
// comes to the destination as the last step of the exchange and leaves it as the first step of a rollback. So the app at the
// destination alone tells if the installation is complete, and a later run never has to move an app away from there.
const store = dirname(bunGlobal);
const journal = join(store, ".rh-exchange.json");
const draftOf = path => `${path}.draft`;
function writeRecord(path, record) {
  writeFileSync(draftOf(path), JSON.stringify(record));
  renameSync(draftOf(path), path);
}
/** One run at a time. The system holds this lock for the process and drops it when the process ends in any way. */
function acquire() {
  mkdirSync(store, { recursive: true });
  const path = join(store, ".rh-install.lock");
  try {
    const lock = new Database(path, { create: true });
    lock.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    if (error.code === "SQLITE_BUSY") {
      console.error("Another installation is running. Wait until it ends, then retry.");
      process.exit(1);
    }
    throw new Error(`Cannot lock ${path}: ${error.message}. Nothing was installed. Make the directory writable, then retry.`);
  }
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
/**
 * The directory itself. A rename keeps it, and a directory that takes the same path later has another one. Linux gives the
 * number of a deleted directory to a new one, so the time of creation is a part of it. Bun gives 0 if the disk has no such
 * time, and then the files take its place. Their change time is new in each copy, also where a copy keeps the other times.
 * The number of the device is not a part of it, because macOS can give a disk another number after a restart.
 */
function identity(dir, files = true) {
  const { ino, birthtimeNs } = lstatSync(dir, { bigint: true });
  return `${ino}:${birthtimeNs || !files ? birthtimeNs : contents(dir, "ctimeNs")}`;
}
/** The files of an app: a file that someone adds, replaces or removes changes this. */
function contents(dir, time = "mtimeNs") {
  const hash = createHash("sha256");
  const visit = path => {
    for (const name of readdirSync(join(dir, path)).sort()) {
      const child = join(path, name);
      const entry = lstatSync(join(dir, child), { bigint: true });
      if (entry.isDirectory()) visit(child);
      else hash.update(`${child}\0${entry.size}\0${entry[time]}\n`);
    }
  };
  visit("");
  return hash.digest("hex");
}
const removeEmpty = dir => { if (stat(dir)?.isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir); };
const linksTo = (path, dir) => Boolean(stat(path)?.isSymbolicLink()) && resolve(dirname(path), readlinkSync(path)) === resolve(dir);
const launcherDraft = (name, pid) => join(bin, `.${name}.${pid}`);

const at = (path, id) => Boolean(stat(path)) && identity(path) === id;
/** Neither the app of the run nor the one from before it. The installer never moves such an app when it repairs a run. */
const foreign = ({ target, app, previous }) => Boolean(stat(target)) && !at(target, app?.identity) && !at(target, previous);

/**
 * Puts back the files from before a run. A failed run and the run after a stopped one both use it. Each step looks at the
 * files and not at a list of finished steps, so it can stop at any point and start again. The journal goes last.
 * It deletes only what the run made below a random name of its own, its launchers and its link. Everything else stays,
 * and the output names it.
 */
function restore(record) {
  const { target, candidate, backup, saved, next } = record;
  const recovery = dirname(candidate);
  const failures = [];
  const step = action => { try { action(); } catch (failure) { failures.push(failure); } };
  const remove = dir => rmSync(dir, { recursive: true, force: true });
  const changedApp = join(recovery, "changed");
  const finish = () => {
    const kept = saved && stat(saved) ? readdirSync(saved).filter(name => /^(packages|command-)/.test(name)).map(name => [name.startsWith("packages")
      ? "Another process changed the global Bun packages during the installation. Add its packages again. Its version is preserved at"
      : "Another process wrote a command during the installation. It is preserved at", join(saved, name)]) : [];
    if (foreign(record)) kept.push([FOREIGN, target]);
    if (stat(changedApp)) kept.push(["Files of the new app changed during the installation. It is preserved at", changedApp]);
    if (stat(backup)) kept.push([failures.length ? "The app from before is not back at its place. It is at" : "The app from before is preserved at", backup]);
    // The journal goes after the paths, so a stop between the two cannot hide them.
    report(kept);
    if (failures.length === 0) step(() => unlinkSync(journal));
    return failures;
  };
  if (record.phase === "prepare") {
    // The run made these directories, and nothing has moved into them.
    for (const dir of saved ? [recovery, next, saved] : [recovery]) step(() => remove(dir));
    return finish();
  }
  // Only the run itself comes here with its app at the destination. Without this step the installation stays complete.
  step(() => { if (at(target, record.app.identity)) renameSync(target, contents(target) === record.app.contents ? candidate : changedApp); });
  if (failures.length) return finish();
  for (const [name, text] of Object.entries(record.launchers)) {
    const path = join(bin, name);
    step(() => { if (stat(path)?.isFile() && readFileSync(path, "utf8") === text) unlinkSync(path); });
    step(() => rmSync(launcherDraft(name, record.pid), { force: true }));
  }
  if (record.linked) step(() => { if (linksTo(link, join(target, relative))) unlinkSync(link); });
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
        if (identity(join(saved, name), false) === record.packages && fingerprint(join(saved, name)) === record.print) discard(join(saved, name));
      }
      removeEmpty(join(saved, "bin"));
      removeEmpty(saved);
    });
  }
  step(() => { remove(candidate); removeEmpty(recovery); });
  return finish();
}
const FOREIGN = "Another app is at the destination. It stays at";
const report = kept => { for (const [text, path] of kept) console.error(`${text} ${path}`); };

// This file names the directories that complete installations left as backups. A name alone does not prove who made a
// directory, so an entry also holds its identity and its files, and only a directory that still has both can go.
const backups = join(store, ".rh-backups.json");
const isBackup = path => isAbsolute(path) && (basename(path).startsWith(".rh-install-") || (dirname(path) === store && basename(path).startsWith(".rh-previous-")));
function recordedBackups() {
  const entries = json(backups);
  return Array.isArray(entries) ? entries.filter(entry => typeof entry?.path === "string" && isBackup(entry.path)) : [];
}
/** Returns the recorded directories. The installation is complete here, so an error is only a message. */
function recordBackups(paths) {
  const fresh = paths.filter(path => path && stat(path));
  if (!fresh.length) return fresh;
  try {
    writeRecord(backups, [...recordedBackups().filter(({ path }) => !fresh.includes(path)),
      ...fresh.map(path => ({ path, identity: identity(path, false), contents: contents(path) }))]);
    return fresh;
  } catch (error) {
    report(fresh.map(path => [`This backup is not recorded (${error.message}), so no later installation removes it. Delete it when you do not need it:`, path]));
    return [];
  }
}
/** Removes the backups from before the newest one. A backup without proof stays, and the output names it. */
function removeOldBackups(newest) {
  if (!newest.length) return;
  const kept = [];
  let entries = recordedBackups().filter(({ path }) => stat(path));
  const save = () => writeRecord(backups, entries);
  for (const entry of entries.filter(({ path }) => !newest.includes(path))) {
    const { path } = entry;
    try {
      // An entry without files belongs to a removal that did not come to its end.
      if (identity(path, false) !== entry.identity || (entry.contents && contents(path) !== entry.contents)) {
        kept.push(["This older backup changed, so the installer does not remove it. Delete it when you do not need it:", path]);
        continue;
      }
      delete entry.contents;
      save();
      rmSync(path, { recursive: true, force: true });
      entries = entries.filter(other => other !== entry);
      console.log(`Removed the older backup ${path}`);
    } catch (error) {
      kept.push([`An older backup could not be removed (${error.message}). Delete it, or the next update tries again:`, path]);
    }
  }
  try {
    save();
    for (const dir of new Set([dirname(target), store])) for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (isBackup(path) && stat(path)?.isDirectory() && !entries.some(entry => entry.path === path)) {
        kept.push(["The installer has no record of this directory, so it does not remove it. Delete it when you do not need it:", path]);
      }
    }
  } catch (error) { console.error(`The older backups are not fully checked: ${error.message}`); }
  report(kept);
}

/** Ends an earlier run that stopped. */
function recover() {
  for (const path of [journal, backups]) rmSync(draftOf(path), { force: true });
  if (!stat(journal)) return;
  const record = json(journal);
  const child = (path, parent, prefix) => typeof path === "string" && dirname(path) === parent && basename(path).startsWith(prefix);
  const plain = names => names.every(name => basename(name) === name && /^(rh|repo-harness-hook)(\.\w+)?$/.test(name));
  if (![record?.target, record?.candidate, record?.backup].every(path => typeof path === "string") ||
    !["prepare", "exchange"].includes(record.phase) || !isAbsolute(record.target) ||
    !child(dirname(record.candidate), dirname(record.target), ".rh-install-") || dirname(record.backup) !== dirname(record.candidate) ||
    (record.saved && !(child(record.saved, store, ".rh-previous-") && child(record.next, store, ".rh-next-"))) ||
    !record.launchers || !Array.isArray(record.oldBins) || !plain([...Object.keys(record.launchers), ...record.oldBins]) || (record.phase === "exchange" && !record.app)) refuse(journal);
  const other = foreign(record);
  if (at(record.target, record.app?.identity)) {
    removeEmpty(dirname(record.candidate));
    console.log("An earlier installation stopped during the host setup. This run completes the setup.");
    report([record.saved, record.backup].filter(path => path && stat(path)).map(path => ["Preserved from that installation:", path]));
    recordBackups([record.saved, dirname(record.backup)]);
    unlinkSync(journal);
  } else {
    const failures = restore(record);
    if (failures.length) throw new AggregateError(failures, "An earlier installation stopped before its end, and its files are not fully restored. Correct the errors, then run the installer again");
    console.log("An earlier installation stopped before its end. The files from before it are back.");
  }
  // A normal update keeps the app that it replaces, but this run came to repair its own installation.
  if (other) throw new Error("Nothing was installed. To replace that app and keep a copy of it, run the installer again.");
}
const lock = acquire();
recover();

const previous = stat(target) ? identity(target) : null;
if (previous && (!stat(target).isDirectory() || json(join(root, "package.json"))?.name !== pkg.name ||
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
  // The program that Bun writes for a command is small, and it has this text in each version from 1.1.0.
  if (stat(`${shim}.exe`).size > 65536 || !readFileSync(`${shim}.exe`).includes("Bun failed to remap this bin to its proper location")) return false;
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
  phase: "prepare", pid: process.pid, target, candidate, backup, previous,
  // Only what this run writes. A file that is there already stays on a rollback.
  launchers: Object.fromEntries(Object.entries(launchers).filter(([name]) => !stat(join(bin, name)) || oldBins.includes(name))),
  linked: !stat(link), oldBins,
  ...(migrate && { saved, next: join(store, `.rh-next-${randomUUID()}`) }),
};
mkdirSync(dirname(target), { recursive: true });
writeRecord(journal, record);
try {
  mkdirSync(recovery, { mode: 0o700 });
  let original;
  if (migrate) ({ original, print: record.print } = prepareBunGlobal(record));
  const copy = join(recovery, "copy");
  cpSync(stage, copy, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
  const own = identity(copy);
  renameSync(copy, candidate);
  if (!at(candidate, own)) throw new Error(`The disk of ${target} gives a directory another identity when it moves, so the installer could not tell its app from another one. Nothing was installed.`);
  if (mac && spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]).status !== 0) {
    throw new Error("Desktop signature verification failed after copy");
  }
  mkdirSync(bin, { recursive: true });
  record.app = { identity: own, contents: contents(candidate) };
  if (migrate) record.packages = identity(record.next, false);
  record.phase = "exchange";
  writeRecord(journal, record);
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
  if (stat(target) ? identity(target) !== previous : previous) throw new Error("Another process changed the app at the destination during the installation. Run the installer again.");
  if (previous) renameSync(target, backup);
  renameSync(candidate, target);
  // The new installation is complete. A stop from here leaves it in use, and the next run updates it.
  // The CLI keeps this file in the home directory, also when REPO_HARNESS_HOME names another place.
  const statePath = join(home, ".repo-harness/install-state.json");
  const state = json(statePath);
  // Only recognized historical state requests the explicit clean reinstall.
  // Unknown or current state keeps the normal update path and its protections.
  const obsolete = state && ((Number.isInteger(state.protocol) && state.protocol >= 1 && state.protocol < 5)
    || (state.protocol === 5 && typeof state.core?.version === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(state.core.version)
      && Bun.semver.order(state.core.version, "0.46.0") < 0));
  if (obsolete || !existsSync(statePath)) run(target, "install", "--clean-reinstall", "--no-external-skills");
  else run(target, "update", "--no-external-skills");
} catch (error) {
  const failures = restore(record);
  if (failures.length) {
    if (at(target, record.app?.identity)) {
      throw new AggregateError([error, ...failures], "The host setup failed, and the new app could not leave its place. The new installation stays in use. Run the installer again to complete the setup");
    }
    console.error(`Installation stopped. Recovery directory: ${recovery}`);
    if (saved) console.error(`The previous CLI is in ${saved}`);
    throw new AggregateError([error, ...failures], "Installation failed and the previous installation was not fully restored. Run the installer again to restore it");
  }
  throw error;
}
console.log(`Installed ${target} with rh ${pkg.version}.`);
if (migrate) console.log(`Previous CLI from bun add -g preserved at ${saved}`);
if (previous) console.log(`Previous Desktop preserved at ${backup}`);
removeEmpty(recovery);
const newest = recordBackups([saved, recovery]);
if (newest.length) console.log("The next update removes this backup. Take what you need from it before then.");
unlinkSync(journal);
removeOldBackups(newest);
lock.close();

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
