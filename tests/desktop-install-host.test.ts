import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { Database } from "bun:sqlite";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const WINDOWS = process.platform === "win32";
const BUN = WINDOWS ? "bun.exe" : "bun";

let home: string;
let runtime: string;
let target: string;
let global: string;
let bin: string;
let link: string;

function env(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home,
    HOME: home, USERPROFILE: home, BUN_INSTALL: join(home, ".bun"), REPO_HARNESS_HOME: join(home, "separate-harness-home"),
  };
}

function writeCli(root: string, version: string): void {
  mkdirSync(join(root, "src/cli"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "repo-harness", version, bin: { rh: "src/cli/index.ts", "repo-harness-hook": "dist/hook-entry.js" },
  }));
  // The file "fail" in HOME makes one command fail, and a file such as "during-install.ts" runs during that command.
  writeFileSync(join(root, "src/cli/index.ts"), `#!/usr/bin/env bun
import { spawnSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
const command = process.argv[2];
appendFileSync(join(homedir(), "calls"), "${version} " + process.argv.slice(2).join(" ") + "\\n");
const packages = join(homedir(), "add-during-" + command);
if (existsSync(packages)) spawnSync(process.execPath, ["add", "-g", readFileSync(packages, "utf8")]);
const hc = join(homedir(), "hc-from-install");
if (command === "install" && existsSync(hc)) {
  mkdirSync(join(homedir(), ".local/bin"), { recursive: true });
  writeFileSync(join(homedir(), ".local/bin/hc"), "#!/bin/sh\\necho hc\\n", { mode: 0o755 });
}
const during = join(homedir(), "during-" + command + ".ts");
if (existsSync(during)) await import(during);
const fail = join(homedir(), "fail");
if (existsSync(fail) && readFileSync(fail, "utf8") === command) process.exit(7);
if (command === "--version") console.log("${version}");
`);
  writeFileSync(join(root, "dist/hook-entry.js"), "#!/usr/bin/env bun\n");
}

/** Builds the unpacked Desktop archive. Its CLI only records its calls. */
function stageApp(version: string): void {
  rmSync(join(home, "stage"), { recursive: true, force: true });
  runtime = join(home, "stage", "Repo Harness", "rh");
  writeCli(runtime, version);
  mkdirSync(join(runtime, "desktop"));
  mkdirSync(join(runtime, "bin"));
  writeFileSync(join(runtime, "desktop/cli.ts"), "");
  copyFileSync(join(ROOT, "desktop/scripts/install-host.mjs"), join(runtime, "desktop/install-host.mjs"));
  const bun = join(runtime, "bin", BUN);
  if (!WINDOWS) {
    symlinkSync(realpathSync(process.execPath), bun);
    writeFileSync(join(runtime, "bin/rh"), '#!/bin/sh\nbin=${0%/*}\nexec "$bin/bun" "$bin/../src/cli/index.ts" "$@"\n', { mode: 0o755 });
  } else {
    try { linkSync(process.execPath, bun); } catch { copyFileSync(process.execPath, bun); }
    writeFileSync(join(runtime, "bin/rh.cmd"), '@echo off\r\n"%~dp0bun.exe" "%~dp0..\\src\\cli\\index.ts" %*\r\n');
  }
}

function install({ preload = [] as string[], extra = {} as NodeJS.ProcessEnv, release = [] as string[] } = {}): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ["--no-install", "--no-env-file", ...preload, join(runtime, "desktop/install-host.mjs"), target, ...release], { encoding: "utf8", env: { ...env(), ...extra }, cwd: home });
  return { status: result.status, output: result.stdout + result.stderr };
}

/** Runs the real Bun, so the package, the shims, the manifest and the lock are those of a real global install. */
function bunGlobal(...args: string[]): void {
  const result = spawnSync(process.execPath, [...args], { encoding: "utf8", env: env(), cwd: home });
  expect(result.status, result.stderr).toBe(0);
}

function pack(name: string, write: (root: string) => void): string {
  const root = join(home, `pack-${name}`, "package");
  mkdirSync(root, { recursive: true });
  write(root);
  // GNU tar on Windows reads the colon of an absolute path as a remote host.
  expect(spawnSync("tar", ["-czf", `../${name}.tgz`, "package"], { cwd: join(root, "..") }).status).toBe(0);
  return join(home, `${name}.tgz`);
}

function installGlobalCli(): void {
  bunGlobal("add", "-g", pack("other", root => {
    writeFileSync(join(root, "package.json"), '{"name":"other","version":"1.0.0","bin":{"other":"index.js"}}');
    writeFileSync(join(root, "index.js"), '#!/usr/bin/env bun\nconsole.log("other");\n');
  }));
  bunGlobal("add", "-g", pack("cli", root => writeCli(root, "0.45.0")));
}

const LOCK = ".rh-install.lock";
const BACKUPS = ".rh-backups.json";
const journal = () => join(home, ".bun/install/.rh-exchange.json");
const phase = () => existsSync(journal()) ? JSON.parse(readFileSync(journal(), "utf8")).phase : null;
const leftovers = () => readdirSync(join(home, ".bun/install")).filter(name => name.startsWith(".rh-") && name !== LOCK);
const appVersion = (app: string) => existsSync(app) ? JSON.parse(readFileSync(join(app, "rh/package.json"), "utf8")).version : null;
const inode = (path: string) => lstatSync(path, { bigint: true }).ino;

/** Every path, link target and file below the Bun directory, except its download cache, the empty lock file and the list of backups. */
function snapshot(root = join(home, ".bun")): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap(name => {
    const path = join(root, name);
    if (name === "cache" || name === LOCK || name === BACKUPS) return [];
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return [`${path} -> ${readlinkSync(path)}`];
    return entry.isDirectory() ? [path, ...snapshot(path)] : [`${path} ${Bun.hash(readFileSync(path))}`];
  });
}

function command(name: string): string {
  const result = WINDOWS
    ? spawnSync("cmd.exe", ["/d", "/c", name, "--version"], { encoding: "utf8", env: { ...env(), PATH: `${bin};${process.env.PATH}` } })
    : spawnSync(join(bin, name), ["--version"], { encoding: "utf8", env: env() });
  return (result.stdout ?? "").trim();
}
const rh = () => command("rh");

/** Windows holds the files of a process for a moment after its end. */
function clear(path: string): void {
  for (let wait = 0; ; wait += 100) {
    try { return rmSync(path, { recursive: true, force: true }); } catch (error) {
      if (!WINDOWS || wait >= 10_000 || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      Bun.sleepSync(100);
    }
  }
}

/**
 * Ends the installer without cleanup after its n-th change of a file. A recursive copy or deletion has one more stop, in
 * the middle of it.
 */
function stopAfter(count: number, disk = ""): ReturnType<typeof install> & { ended: boolean } {
  // A killed process has the exit code 1 on Windows, as a failed run has. The file tells them apart.
  const marker = join(home, "stopped");
  rmSync(marker, { force: true });
  const preload = join(home, "stop.ts");
  writeFileSync(preload, `import fs from "node:fs";
import { join } from "node:path";
import { mock } from "bun:test";
const real = { ...fs };
let left = Number(process.env.STOP_AFTER);
const count = () => {
  if (--left !== 0) return;
  real.writeFileSync(process.env.STOP_MARKER, "");
  process.kill(process.pid, "SIGKILL");
};
const changed = Object.fromEntries(["chmodSync", "cpSync", "linkSync", "mkdirSync", "renameSync", "rmSync", "rmdirSync", "symlinkSync", "unlinkSync", "writeFileSync"].map(name => [name, (...args) => {
  if (name === "cpSync" && !real.existsSync(args[1])) {
    real.mkdirSync(args[1], { recursive: true });
    count();
    real.rmdirSync(args[1]);
  }
  if (name === "rmSync" && real.lstatSync(args[0], { throwIfNoEntry: false })?.isDirectory()) {
    for (const child of real.readdirSync(args[0]).slice(0, 1)) real.rmSync(join(args[0], child), { recursive: true });
    if (process.env.FAKE_DISK === "stuck") throw new Error("the disk is stuck");
    count();
  }
  const result = real[name](...args);
  count();
  return result;
}]));
// "stuck": the deletion of a directory stops in the middle. "reuse": no time of creation, and one number for every directory. "restarted": the disk has another device number. "moving": a rename gives a directory a new time.
const lstatSync = (path, options) => {
  const entry = real.lstatSync(path, options);
  if (options?.bigint && process.env.FAKE_DISK === "reuse") { entry.ino = 1n; entry.birthtimeNs = 0n; }
  if (options?.bigint && process.env.FAKE_DISK === "restarted") entry.dev += 1n;
  if (options?.bigint && process.env.FAKE_DISK === "moving") entry.birthtimeNs = BigInt(Bun.hash.crc32(path));
  return entry;
};
mock.module("node:fs", () => ({ ...real, ...changed, lstatSync }));
`);
  const result = install({ preload: ["--preload", preload], extra: { STOP_AFTER: String(count), STOP_MARKER: marker, FAKE_DISK: disk } });
  return { ...result, ended: !existsSync(marker) };
}

const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n");

// The macOS layout needs a signed bundle. The migration code is the same there as on Linux.
describe.skipIf(process.platform === "darwin")("Desktop host installer", () => {
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "rh-install-host-")));
    target = join(home, "apps", "Repo Harness");
    bin = join(home, ".bun", "bin");
    global = join(home, ".bun", "install", "global");
    link = join(global, "node_modules", "repo-harness");
    stageApp("0.46.0");
  });
  afterEach(() => clear(home));

  test("installs on a host without a CLI, then replaces the app and keeps the previous one", () => {
    expect(install()).toMatchObject({ status: 0 });
    expect(rh()).toBe("0.46.0");
    expect(realpathSync(link)).toBe(realpathSync(join(target, "rh")));
    expect(calls()).toContain("0.46.0 install --clean-reinstall --no-external-skills");
    const first = snapshot();

    mkdirSync(join(home, ".repo-harness"));
    writeFileSync(join(home, ".repo-harness/install-state.json"), "{}");
    stageApp("0.47.0");
    const second = install();
    expect(second.status, second.output).toBe(0);
    expect(rh()).toBe("0.47.0");
    expect(calls()).toContain("0.47.0 update --no-external-skills");
    expect(snapshot()).toEqual(first);
    const saved = /Previous Desktop preserved at (.*)/.exec(second.output)![1]!;
    expect(JSON.parse(readFileSync(join(saved, "rh/package.json"), "utf8")).version).toBe("0.46.0");
  }, 60_000);

  test("a pre-floor installation invokes the trusted clean reinstall instead of update", () => {
    mkdirSync(join(home, ".repo-harness"));
    writeFileSync(join(home, ".repo-harness/install-state.json"), JSON.stringify({ protocol: 5, core: { version: "0.45.0" } }));
    stageApp("0.47.0");
    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(calls()).toContain("0.47.0 install --clean-reinstall --no-external-skills");
  }, 60_000);

  test("refuses an archive that holds another version than the release", () => {
    const other = install({ release: ["0.46.1"] });
    expect(other.status).not.toBe(0);
    expect(other.output).toContain("The archive of release 0.46.1 holds rh 0.46.0");
    expect(existsSync(target)).toBe(false);
    expect(install({ release: ["0.46.0"] })).toMatchObject({ status: 0 });
  }, 60_000);

  test("moves a CLI from bun add -g aside and keeps the other global packages", () => {
    installGlobalCli();
    expect(rh()).toBe("0.45.0");
    const before = snapshot(global).map(line => line.slice(global.length));

    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(rh()).toBe("0.46.0");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(bin).sort()).toEqual(WINDOWS ? ["other.bunx", "other.exe", "repo-harness-hook.cmd", "rh.cmd"] : ["other", "repo-harness-hook", "rh"]);
    expect(command("other")).toBe("other");
    const manifest = JSON.parse(readFileSync(join(global, "package.json"), "utf8"));
    expect(Object.keys(manifest.dependencies)).toEqual(["other"]);
    expect(existsSync(join(global, "node_modules/other/package.json"))).toBe(true);
    const saved = /Previous CLI from bun add -g preserved at (.*)/.exec(result.output)![1]!;
    expect(snapshot(join(saved, "global")).map(line => line.slice(join(saved, "global").length))).toEqual(before);
    expect(readdirSync(join(saved, "bin")).length).toBe(WINDOWS ? 4 : 2);

    // A later global install must not remove the link or the app.
    bunGlobal("add", "-g", pack("later", root => writeFileSync(join(root, "package.json"), '{"name":"later","version":"1.0.0"}')));
    expect(rh()).toBe("0.46.0");
    const migrated = snapshot().filter(line => !line.startsWith(saved));
    expect(existsSync(saved)).toBe(true);
    expect(install()).toMatchObject({ status: 0 });
    // The next update keeps the app from before it, and the earlier CLI goes.
    expect(snapshot()).toEqual(migrated);
  }, 60_000);

  test.each(["--version", "install"])("restores the global CLI when %s fails", command => {
    installGlobalCli();
    const before = snapshot();
    writeFileSync(join(home, "fail"), command);
    expect(install().status).not.toBe(0);
    rmSync(join(home, "fail"));
    expect(snapshot()).toEqual(before);
    expect(existsSync(target)).toBe(false);
    expect(rh()).toBe("0.45.0");
  }, 60_000);

  test.skipIf(WINDOWS)("restores the global CLI when Bun or the exchange of files fails", () => {
    installGlobalCli();
    const before = snapshot();
    const bun = join(runtime, "bin/bun");
    const real = realpathSync(bun);
    const hook = join(bin, "repo-harness-hook");
    const fail = (command: string) => {
      rmSync(bun);
      writeFileSync(bun, `#!/bin/sh\nif [ "$1" = remove ]; then ${command}; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
      expect(install().status).not.toBe(0);
      expect(existsSync(target)).toBe(false);
      expect(rh()).toBe("0.45.0");
    };
    fail("exit 9");
    expect(snapshot()).toEqual(before);
    // The hook link goes away after the check, so the exchange stops after it moved the rh link.
    const text = readlinkSync(hook);
    fail(`rm '${hook}'`);
    symlinkSync(text, hook);
    expect(snapshot()).toEqual(before);
  }, 60_000);

  describe.each([
    ["a CLI from bun add -g", "0.45.0", installGlobalCli],
    ["an earlier Desktop", "0.46.0", () => { expect(install().status).toBe(0); stageApp("0.47.0"); }],
    ["no CLI", "", () => {}],
  ] as const)("a stop after any change of a file, on a host with %s", (_, version, prepare) => {
    // More than the changes of any run, so a run that never ends as expected does not loop forever.
    const LIMIT = 200;
    const state = () => [...snapshot(), ...snapshot(join(home, "apps"))];
    const next = () => JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")).version;
    // The new app comes to its place last, so the installation is complete while it is there.
    const complete = () => appVersion(target) === next();
    const other = () => { if (version === "0.45.0") expect(command("other")).toBe("other"); };
    let before: string[];
    beforeEach(() => {
      prepare();
      // The installer keeps these directories when it ends early.
      for (const path of [join(home, "apps"), bin, join(global, "node_modules")]) mkdirSync(path, { recursive: true });
      before = state();
      for (const path of [".bun", "apps"]) cpSync(join(home, path), join(home, `original${path}`), { recursive: true, verbatimSymlinks: true });
    });
    const reset = () => {
      for (const path of [".bun", "apps"]) {
        clear(join(home, path));
        cpSync(join(home, `original${path}`), join(home, path), { recursive: true, verbatimSymlinks: true });
      }
      for (const path of ["fail", "calls"]) rmSync(join(home, path), { force: true });
    };
    /** The next run puts everything back first. This one then ends before it changes the host. */
    const expectRestored = (label: string) => {
      writeFileSync(join(home, "fail"), "--version");
      const { output } = install();
      rmSync(join(home, "fail"));
      expect(output, label).toContain("Desktop CLI failed: --version");
      expect(state(), label).toEqual(before);
      if (version) expect(rh(), label).toBe(version);
      other();
    };

    test("the installation loses nothing", () => {
      const seen = new Set<string | null>();
      let done = false;
      for (let count = 1; count < LIMIT && !done; count++) {
        const stopped = stopAfter(count);
        done = stopped.ended;
        if (done) expect(stopped.status).toBe(0);
        const at = phase();
        seen.add(at);
        const label = `stop ${count} in ${at}`;
        if (complete()) {
          // The new installation is complete. The next run goes on with it and moves nothing back.
          expect(rh(), label).toBe(next());
          other();
          expect(install().status, label).toBe(0);
          expect(rh(), label).toBe(next());
          expect(existsSync(journal()), label).toBe(false);
        } else expectRestored(label);
        reset();
      }
      expect(done).toBe(true);
      expect([...seen]).toEqual(expect.arrayContaining(["prepare", "exchange"]));
    }, 240_000);

    test("the rollback of a failed setup loses nothing", () => {
      let stops = 0;
      let done = false;
      for (let count = 1; count < LIMIT && !done; count++) {
        writeFileSync(join(home, "fail"), "install");
        const stopped = stopAfter(count);
        const inRollback = existsSync(join(home, "calls")) && calls().some(line => line === `${next()} install --clean-reinstall --no-external-skills`);
        done = stopped.ended;
        if (done) {
          expect(stopped.output).toContain("Desktop CLI failed: install");
          expect(inRollback).toBe(true);
          expect(state()).toEqual(before);
        } else if (inRollback && complete()) {
          rmSync(join(home, "fail"));
          expect(rh()).toBe(next());
          expect(install().status).toBe(0);
          expect(existsSync(journal())).toBe(false);
        } else if (inRollback) {
          stops += 1;
          expectRestored(`rollback stop ${count}`);
        }
        reset();
      }
      expect(done).toBe(true);
      expect(stops).toBeGreaterThan(5);
    }, 240_000);

    // A second account can install at the same destination. The copy has the same files and times as the app of the run.
    test.each(["installation", "rollback"])("the next run leaves an app from someone else alone after each stop of the %s", part => {
      const stage = join(home, "stage/Repo Harness");
      const bunBefore = snapshot();
      let stops = 0;
      let done = false;
      for (let count = 1; count < LIMIT && !done; count++) {
        if (part === "rollback") writeFileSync(join(home, "fail"), "install");
        done = stopAfter(count).ended;
        rmSync(join(home, "fail"), { force: true });
        const inRollback = existsSync(join(home, "calls")) && calls().some(line => line === `${next()} install --clean-reinstall --no-external-skills`);
        if (phase() !== null && (part === "installation" || inRollback)) {
          stops += 1;
          const label = `stop ${count} in ${phase()}`;
          clear(target);
          cpSync(stage, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
          const other = [inode(target), snapshot(target)];
          const { status, output } = install();
          expect(status, label).not.toBe(0);
          expect(output, label).toContain(`Another app is at the destination. It stays at ${target}`);
          expect(output, label).toContain("Nothing was installed.");
          expect([inode(target), snapshot(target)], label).toEqual(other);
          expect(snapshot(), label).toEqual(bunBefore);
          // The earlier Desktop is not lost, unless the other account replaced it in its place.
          const saved = /The app from before is preserved at (.*)/.exec(output)?.[1];
          if (saved) expect(appVersion(saved), label).toBe(version);
          expect(existsSync(journal()), label).toBe(false);
          // The run after that is a normal update, which keeps the app that it replaces.
          const update = install();
          expect(update.status, label).toBe(0);
          expect(inode(/Previous Desktop preserved at (.*)/.exec(update.output)![1]!), label).toBe(other[0] as bigint);
        }
        reset();
      }
      expect(done).toBe(true);
      expect(stops).toBeGreaterThan(4);
    }, 240_000);

    test("the next run brings the earlier installation back after a stop in the setup and the loss of the new app", () => {
      const stopInSetup = () => {
        let count = 1;
        for (; count < LIMIT && !complete(); count++) {
          reset();
          stopAfter(count);
        }
        expect(phase()).toBe("exchange");
        clear(target);
      };
      stopInSetup();
      expectRestored("without the app");
      reset();
      stopInSetup();
      const bunBefore = before.filter(line => line.startsWith(join(home, ".bun")));
      mkdirSync(target);
      const { status, output } = install();
      expect(status).not.toBe(0);
      expect(output).toContain(`Another app is at the destination. It stays at ${target}`);
      expect(readdirSync(target)).toEqual([]);
      expect(snapshot()).toEqual(bunBefore);
      // The empty directory is not an app, so the installer does not replace it.
      expect(install().output).toContain(`Preserved existing path: ${target}`);
    }, 120_000);

    test("the recovery of a stopped exchange loses nothing", () => {
      // The last stop of the exchange has the most to put back.
      let last = 0;
      for (let count = 1; count < LIMIT; count++) {
        stopAfter(count);
        const ended = complete();
        if (phase() === "exchange" && !ended) last = count;
        reset();
        if (ended) break;
      }
      expect(last).toBeGreaterThan(0);
      let done = false;
      let stops = 0;
      for (let count = 1; count < LIMIT && !done; count++) {
        stopAfter(last);
        expect(phase()).toBe("exchange");
        writeFileSync(join(home, "fail"), "--version");
        done = stopAfter(count).ended;
        stops += 1;
        expectRestored(`recovery stop ${count}`);
        reset();
      }
      expect(done).toBe(true);
      expect(stops).toBeGreaterThan(5);
    }, 240_000);
  });

  test("an app whose files changed during a failed setup is kept, and the earlier one comes back", () => {
    stageApp("0.46.0");
    expect(install()).toMatchObject({ status: 0 });
    stageApp("0.47.0");
    writeFileSync(join(home, "during-update.ts"), `require("fs").writeFileSync(${JSON.stringify(join(target, "rh/mine.txt"))}, "mine");`);
    writeFileSync(join(home, "during-install.ts"), `require("fs").writeFileSync(${JSON.stringify(join(target, "rh/mine.txt"))}, "mine");`);
    writeFileSync(join(home, "fail"), "install");
    const { status, output } = install();
    expect(status).not.toBe(0);
    expect(appVersion(target)).toBe("0.46.0");
    const kept = /Files of the new app changed during the installation. It is preserved at (.*)/.exec(output)?.[1];
    expect(readFileSync(join(kept!, "rh/mine.txt"), "utf8")).toBe("mine");
  });

  test.each(["", "0.46.0"])("an app that comes to the destination during the installation stays (earlier Desktop: '%s')", earlier => {
    if (earlier) {
      stageApp(earlier);
      expect(install()).toMatchObject({ status: 0 });
      stageApp("0.47.0");
    }
    const other = join(home, "apps/other");
    cpSync(join(home, "stage/Repo Harness"), other, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    const before = [inode(other), snapshot(other).map(line => line.replaceAll(other, target))];
    const bun = earlier ? snapshot() : [];
    // The run has looked at the destination when it checks the CLI.
    writeFileSync(join(home, "during---version.ts"), `const fs = require("fs"); fs.rmSync(${JSON.stringify(target)}, { recursive: true, force: true }); fs.renameSync(${JSON.stringify(other)}, ${JSON.stringify(target)});`);
    const { status, output } = install();
    expect(status).not.toBe(0);
    expect(output).toContain("Another process changed the app at the destination during the installation");
    expect([inode(target), snapshot(target)]).toEqual(before);
    if (earlier) expect(snapshot()).toEqual(bun);
    expect(leftovers()).toEqual([]);
  });

  test("a disk without a time of creation: an app from someone else stays, and a failed setup restores the earlier app", () => {
    expect(install()).toMatchObject({ status: 0 });
    stageApp("0.47.0");
    writeFileSync(join(home, "fail"), "install");
    expect(stopAfter(0, "reuse").output).toContain("Desktop CLI failed: install");
    rmSync(join(home, "fail"));
    expect(appVersion(target)).toBe("0.46.0");
    expect(leftovers()).toEqual([]);
    let count = 1;
    while (appVersion(target) !== "0.47.0") stopAfter(count++, "reuse");
    expect(phase()).toBe("exchange");
    clear(target);
    cpSync(join(home, "stage/Repo Harness"), target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    const before = [inode(target), snapshot(target)];
    const { status, output } = stopAfter(0, "reuse");
    expect(status).not.toBe(0);
    expect(output).toContain(`Another app is at the destination. It stays at ${target}`);
    expect([inode(target), snapshot(target)]).toEqual(before);
  });

  test("a disk that does not keep the identity of a directory is refused before any change", () => {
    installGlobalCli();
    const before = snapshot();
    const { status, output } = stopAfter(0, "moving");
    expect(status).not.toBe(0);
    expect(output).toContain("gives a directory another identity when it moves");
    expect(existsSync(target)).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  test("a journal without its directories and a store without a lock file are refused with a reason", () => {
    mkdirSync(join(home, ".bun/install"), { recursive: true });
    writeFileSync(journal(), '{"phase":"exchange"}');
    expect(install().output).toContain(`Preserved existing path: ${journal()}`);
    rmSync(journal());
    rmSync(join(home, ".bun/install", LOCK), { force: true });
    mkdirSync(join(home, ".bun/install", LOCK));
    expect(install().output).toContain(`Cannot lock ${join(home, ".bun/install", LOCK)}`);
    expect(existsSync(target)).toBe(false);
  });

  test("a second run stops while another one holds the lock, and changes nothing", () => {
    installGlobalCli();
    const before = snapshot();
    const lock = new Database(join(home, ".bun/install", LOCK), { create: true });
    lock.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    try {
      const { status, output } = install();
      expect(status).not.toBe(0);
      expect(output).toBe("Another installation is running. Wait until it ends, then retry.\n");
      expect(snapshot()).toEqual(before);
      expect(existsSync(target)).toBe(false);
    } finally { lock.close(); }
    expect(install()).toMatchObject({ status: 0 });
    expect(readFileSync(join(home, ".bun/install", LOCK)).length).toBe(0);
    expect(leftovers().filter(name => name.startsWith(LOCK))).toEqual([]);
  });

  test.if(WINDOWS)("refuses a program that Bun did not write", () => {
    installGlobalCli();
    copyFileSync(join(process.env.SystemRoot!, "System32/where.exe"), join(bin, "rh.exe"));
    const before = snapshot();
    const { status, output } = install();
    expect(status).not.toBe(0);
    expect(output).toContain(`Preserved existing path: ${join(bin, "rh.exe")}`);
    expect(snapshot()).toEqual(before);
  });

  test("keeps a package that another process adds during a host setup that fails", () => {
    installGlobalCli();
    const before = snapshot(global);
    const late = pack("late", root => writeFileSync(join(root, "package.json"), '{"name":"late","version":"1.0.0"}'));
    writeFileSync(join(home, "add-during-install"), late);
    writeFileSync(join(home, "fail"), "install");
    const result = install();
    expect(result.status).not.toBe(0);
    expect(snapshot(global)).toEqual(before);
    expect(rh()).toBe("0.45.0");
    const saved = /Its version is preserved at (.*)/.exec(result.output)?.[1];
    expect(saved, result.output).toBeDefined();
    expect(existsSync(join(saved!, "node_modules/late/package.json"))).toBe(true);
  }, 60_000);

  test.skipIf(WINDOWS)("stops when another process adds a package while Bun prepares the copy", () => {
    installGlobalCli();
    const late = pack("late", root => writeFileSync(join(root, "package.json"), '{"name":"late","version":"1.0.0"}'));
    const bun = join(runtime, "bin/bun");
    const real = realpathSync(bun);
    rmSync(bun);
    writeFileSync(bun, `#!/bin/sh\nif [ "$1" = remove ]; then env -u BUN_INSTALL_GLOBAL_DIR -u BUN_INSTALL_BIN '${real}' add -g '${late}'; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const result = install();
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("Another process changed the global Bun packages");
    expect(rh()).toBe("0.45.0");
    expect(existsSync(join(global, "node_modules/late/package.json"))).toBe(true);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  test("moves a CLI beside a global package from a local folder", () => {
    installGlobalCli();
    const folder = join(home, "folder");
    mkdirSync(folder);
    writeFileSync(join(folder, "package.json"), '{"name":"folder","version":"1.0.0"}');
    bunGlobal("add", "-g", folder);
    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(rh()).toBe("0.46.0");
    expect(JSON.parse(readFileSync(join(global, "node_modules/folder/package.json"), "utf8")).name).toBe("folder");
    bunGlobal("add", "-g", pack("later", root => writeFileSync(join(root, "package.json"), '{"name":"later","version":"1.0.0"}')));
    expect(rh()).toBe("0.46.0");
  }, 60_000);

  test.skipIf(WINDOWS)("names every directory that a new terminal needs, and another rh that comes first", () => {
    writeFileSync(join(home, "hc-from-install"), "");
    const first = install();
    const line = /Add this line to your shell profile: (.*)/.exec(first.output)?.[1];
    expect(line, first.output).toBeDefined();
    const shell = spawnSync("/bin/sh", ["-c", `${line}\ncommand -v rh; command -v hc`], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
    expect(shell.stdout.trim().split("\n")).toEqual([join(bin, "rh"), join(home, ".local/bin/hc")]);

    const other = join(home, "npm");
    mkdirSync(other);
    writeFileSync(join(other, "rh"), "#!/bin/sh\n", { mode: 0o755 });
    const second = install({ extra: { PATH: [other, bin, join(home, ".local/bin"), process.env.PATH].join(":") } });
    expect(second.output).not.toContain("shell profile");
    expect(second.output).toContain(`Another rh comes first on your PATH: ${join(other, "rh")}`);
  }, 60_000);

  test("restores the previous app when the update fails", () => {
    expect(install()).toMatchObject({ status: 0 });
    const before = snapshot();
    stageApp("0.47.0");
    writeFileSync(join(home, "fail"), "install");
    expect(install().status).not.toBe(0);
    expect(rh()).toBe("0.46.0");
    expect(snapshot()).toEqual(before);
  }, 60_000);

  describe("older backups", () => {
    const apps = () => readdirSync(join(home, "apps")).filter(name => name.startsWith(".rh-install-")).map(name => join(home, "apps", name)).sort();
    const versions = () => apps().map(path => appVersion(join(path, "previous")));
    const update = (version: string) => {
      stageApp(version);
      const result = install();
      expect(result.status, result.output).toBe(0);
      return result.output;
    };

    test("three updates leave only the app from directly before the last one", () => {
      for (const version of ["0.46.0", "0.47.0", "0.48.0", "0.49.0"]) update(version);
      expect(versions()).toEqual(["0.48.0"]);
      expect(rh()).toBe("0.49.0");
    }, 60_000);

    test("the removal of an earlier CLI does not follow the links in it", () => {
      installGlobalCli();
      // `bun link` puts such a link to a checkout of the user in the global directory.
      const checkout = join(home, "checkout");
      mkdirSync(join(checkout, "src"), { recursive: true });
      writeFileSync(join(checkout, "src/mine.txt"), "mine");
      symlinkSync(checkout, join(global, "node_modules/linked"), WINDOWS ? "junction" : "dir");
      const saved = /Previous CLI from bun add -g preserved at (.*)/.exec(update("0.46.0"))![1]!;
      expect(lstatSync(join(saved, "global/node_modules/linked")).isSymbolicLink()).toBe(true);
      expect(update("0.47.0")).toContain(`Removed the older backup ${saved}\n`);
      expect(existsSync(saved)).toBe(false);
      expect(readFileSync(join(checkout, "src/mine.txt"), "utf8")).toBe("mine");
      expect(readFileSync(join(link, "../linked/src/mine.txt"), "utf8")).toBe("mine");
    }, 60_000);

    test("a directory without a record and a backup that changed stay, and the output names them", () => {
      for (const version of ["0.46.0", "0.47.0"]) update(version);
      const [changed] = apps();
      writeFileSync(join(changed!, "previous/mine.txt"), "mine");
      // A copy of a real backup has the same files, but this installer did not make it.
      const copy = join(home, "apps/.rh-install-copy");
      cpSync(changed!, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const cli = join(home, ".bun/install/.rh-previous-old");
      mkdirSync(cli);
      const before = [changed!, copy, cli].map(path => snapshot(path));
      for (const version of ["0.48.0", "0.49.0"]) {
        const output = update(version);
        for (const path of [changed!, copy, cli]) expect(output).toContain(`Delete it when you do not need it: ${path}\n`);
      }
      expect([changed!, copy, cli].map(path => snapshot(path))).toEqual(before);
      expect(versions().sort()).toEqual(["0.46.0", "0.46.0", "0.48.0"]);
    }, 60_000);

    test("a directory that takes the path of a recorded backup stays", () => {
      for (const version of ["0.46.0", "0.47.0"]) update(version);
      const [path] = apps();
      cpSync(path!, join(home, "copy"), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      clear(path!);
      cpSync(join(home, "copy"), path!, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      expect(update("0.48.0")).toContain(`This older backup changed, so the installer does not remove it. Delete it when you do not need it: ${path}\n`);
      expect(versions().sort()).toEqual(["0.46.0", "0.47.0"]);
    }, 60_000);

    test("a restart that gives the disk another device number keeps the proof of a backup and of a stopped installation", () => {
      for (const version of ["0.46.0", "0.47.0"]) update(version);
      stageApp("0.48.0");
      expect(stopAfter(0, "restarted")).toMatchObject({ status: 0 });
      expect(versions()).toEqual(["0.47.0"]);
      stageApp("0.49.0");
      let count = 1;
      while (appVersion(target) !== "0.49.0") stopAfter(count++);
      expect(phase()).toBe("exchange");
      const { status, output } = stopAfter(0, "restarted");
      expect(status, output).toBe(0);
      expect(output).toContain("This run completes the setup.");
      expect(versions()).toEqual(["0.49.0"]);
    }, 60_000);

    test("a failed installation removes no backup", () => {
      for (const version of ["0.46.0", "0.47.0"]) update(version);
      const before = snapshot(join(home, "apps"));
      stageApp("0.48.0");
      writeFileSync(join(home, "fail"), "install");
      expect(install().status).not.toBe(0);
      expect(snapshot(join(home, "apps"))).toEqual(before);
    }, 60_000);

    test("a backup that cannot go gives a message, and the next update removes it", () => {
      for (const version of ["0.46.0", "0.47.0"]) update(version);
      const [path] = apps();
      stageApp("0.48.0");
      const { status, output } = stopAfter(0, "stuck");
      expect(status, output).toBe(0);
      expect(output).toContain(`An older backup could not be removed (the disk is stuck). Delete it, or the next update tries again: ${path}\n`);
      expect(apps()).toContain(path!);
      update("0.49.0");
      expect(versions()).toEqual(["0.48.0"]);
    }, 60_000);

    test("a stop at any change of a file loses no backup before the update is complete, and the next update cleans up", () => {
      let inRemoval = 0;
      let done = false;
      for (let count = 1; count < 200 && !done; count++) {
        // A copy of a backup is not the recorded one, so each round starts with real updates.
        clear(join(home, "apps"));
        clear(join(home, ".bun"));
        for (const version of ["0.46.0", "0.47.0"]) update(version);
        const [backup] = apps();
        stageApp("0.48.0");
        done = stopAfter(count).ended;
        const label = `stop ${count}`;
        if (phase() !== null) expect(appVersion(join(backup!, "previous")), label).toBe("0.46.0");
        else if (!done && appVersion(target) === "0.48.0") inRemoval += 1;
        const inUse = appVersion(target) ?? "0.47.0";
        update("0.49.0");
        expect(versions(), label).toEqual([inUse]);
        expect(leftovers(), label).toEqual([BACKUPS]);
      }
      expect(done).toBe(true);
      expect(inRemoval).toBeGreaterThan(1);
    }, 240_000);
  });

  test("installs again after the user deletes the app", () => {
    expect(install()).toMatchObject({ status: 0 });
    rmSync(target, { recursive: true });
    const result = install();
    expect(result.status, result.output).toBe(0);
    expect(rh()).toBe("0.46.0");
  }, 60_000);

  test("refuses paths that neither Desktop nor Bun created", () => {
    const refused = (path: string) => {
      const before = snapshot();
      const result = install();
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(`Preserved existing path: ${path}`);
      expect(snapshot()).toEqual(before);
      expect(existsSync(target)).toBe(false);
    };
    // A package directory that the global Bun manifest does not list.
    writeCli(link, "0.45.0");
    refused(link);
    rmSync(link, { recursive: true });
    // A link to another checkout.
    const checkout = join(home, "checkout");
    writeCli(checkout, "0.45.0");
    symlinkSync(checkout, link, WINDOWS ? "junction" : "dir");
    refused(link);
    rmSync(link, { recursive: true });
    // A launcher of the user beside a real global CLI.
    installGlobalCli();
    const launcher = join(bin, WINDOWS ? "rh.cmd" : "rh");
    rmSync(launcher, { force: true });
    writeFileSync(launcher, "echo mine\n");
    refused(launcher);
  }, 60_000);
});
