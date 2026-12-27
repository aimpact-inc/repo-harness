// Invoked by the verified Desktop archive with its own Bun, before any host CLI is on PATH.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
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
const link = join(install, "install/global/node_modules/repo-harness");
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const manifest = dir => JSON.parse(readFileSync(join(dir, relative, "package.json"), "utf8"));
const refuse = path => { throw new Error(`Preserved existing path: ${path}. Check the installation before retrying.`); };
const pkg = manifest(stage);
if (pkg.name !== "repo-harness" || !pkg.version) throw new Error("Invalid Desktop package");
const previous = stat(target);
if (previous && (!previous.isDirectory() || manifest(target).name !== pkg.name ||
  !existsSync(join(root, "desktop/cli.ts")))) refuse(target);
if (stat(link) && (!stat(link).isSymbolicLink() || !previous || realpathSync(link) !== realpathSync(root))) refuse(link);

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
if (windows) {
  for (const name of ["rh.exe", "repo-harness-hook.exe"]) if (stat(join(bin, name))) refuse(join(bin, name));
}
for (const [name, text] of Object.entries(launchers)) {
  const path = join(bin, name);
  const entry = stat(path);
  if (entry && (!entry.isFile() || readFileSync(path, "utf8") !== text)) refuse(path);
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
run(stage, "--version");
mkdirSync(dirname(target), { recursive: true });
const recovery = mkdtempSync(join(dirname(target), ".rh-install-"));
const candidate = join(recovery, basename(stage));
const backup = join(recovery, "previous");
const created = [];
let installed = false;
try {
  cpSync(stage, candidate, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
  if (mac && spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]).status !== 0) {
    throw new Error("Desktop signature verification failed after copy");
  }
  mkdirSync(bin, { recursive: true });
  mkdirSync(dirname(link), { recursive: true });
  if (previous) renameSync(target, backup);
  renameSync(candidate, target);
  installed = true;
  if (!stat(link)) {
    symlinkSync(root, link, windows ? "junction" : "dir");
    created.push(link);
  }
  for (const [name, text] of Object.entries(launchers)) {
    const path = join(bin, name);
    if (!stat(path)) {
      writeFileSync(path, text, { mode: 0o755, flag: "wx" });
      created.push(path);
    }
  }
  const state = join(process.env.REPO_HARNESS_HOME || join(home, ".repo-harness"), "install-state.json");
  run(target, existsSync(state) ? "update" : "install", "--no-external-skills");
} catch (error) {
  for (const path of created.reverse()) unlinkSync(path);
  if (installed) renameSync(target, candidate);
  if (existsSync(backup)) renameSync(backup, target);
  console.error(`Installation stopped. Recovery directory: ${recovery}`);
  throw error;
}
console.log(`Installed ${target} with rh ${pkg.version}.`);
if (previous) console.log(`Previous Desktop preserved at ${backup}`);
else rmdirSync(recovery);
console.log(`Run rh setup check and review the host hooks. CLI directory: ${bin}`);
