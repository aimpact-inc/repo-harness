import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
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
  // The file "fail" in HOME makes one command fail.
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

/** Every path, link target and file below the Bun directory, except its download cache. */
function snapshot(root = join(home, ".bun")): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap(name => {
    const path = join(root, name);
    if (name === "cache") return [];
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

/**
 * Ends the installer without cleanup after its n-th change of a file. A recursive copy or deletion has one more stop, in
 * the middle of it.
 */
function stopAfter(count: number): ReturnType<typeof install> & { ended: boolean } {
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
    count();
  }
  const result = real[name](...args);
  count();
  return result;
}]));
mock.module("node:fs", () => ({ ...real, ...changed }));
`);
  const result = install({ preload: ["--preload", preload], extra: { STOP_AFTER: String(count), STOP_MARKER: marker } });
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
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("installs on a host without a CLI, then replaces the app and keeps the previous one", () => {
    expect(install()).toMatchObject({ status: 0 });
    expect(rh()).toBe("0.46.0");
    expect(realpathSync(link)).toBe(realpathSync(join(target, "rh")));
    expect(calls()).toContain("0.46.0 install --no-external-skills");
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
    const migrated = snapshot();
    expect(install()).toMatchObject({ status: 0 });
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
    const journal = () => join(home, ".bun/install/.rh-exchange.json");
    const phase = () => existsSync(journal()) ? JSON.parse(readFileSync(journal(), "utf8")).phase : null;
    const state = () => [...snapshot(), ...snapshot(join(home, "apps"))];
    const next = () => JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")).version;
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
        rmSync(join(home, path), { recursive: true, force: true });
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
        if (done || at === "setup" || (at === null && seen.has("setup"))) {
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
      expect([...seen]).toEqual(expect.arrayContaining(["prepare", "exchange", "setup"]));
    }, 240_000);

    test("the rollback of a failed setup loses nothing", () => {
      let stops = 0;
      let done = false;
      for (let count = 1; count < LIMIT && !done; count++) {
        writeFileSync(join(home, "fail"), "install");
        const stopped = stopAfter(count);
        const inRollback = existsSync(join(home, "calls")) && calls().some(line => line === `${next()} install --no-external-skills`);
        done = stopped.ended;
        if (done) {
          expect(stopped.output).toContain("Desktop CLI failed: install");
          expect(inRollback).toBe(true);
          expect(state()).toEqual(before);
        } else if (inRollback && phase() !== "setup") {
          stops += 1;
          expectRestored(`rollback stop ${count}`);
        }
        reset();
      }
      expect(done).toBe(true);
      expect(stops).toBeGreaterThan(5);
    }, 240_000);

    test("the recovery of a stopped exchange loses nothing", () => {
      // The last stop of the exchange has the most to put back.
      let last = 0;
      for (let count = 1; count < LIMIT; count++) {
        stopAfter(count);
        const at = phase();
        reset();
        if (at === "exchange") last = count;
        if (at === "setup") break;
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

  describe("the recovery of a stopped exchange deletes only what the stopped run made", () => {
    const journal = () => join(home, ".bun/install/.rh-exchange.json");
    const phase = () => existsSync(journal()) ? JSON.parse(readFileSync(journal(), "utf8")).phase : null;
    /** Stops a run just after the new app has come to its place. */
    const stopWithNewApp = () => {
      for (let count = 1; count < 200; count++) {
        stopAfter(count);
        if (phase() === "exchange" && existsSync(target) && JSON.parse(readFileSync(join(target, "rh/package.json"), "utf8")).version === "0.47.0") return;
        writeFileSync(join(home, "fail"), "--version");
        install();
        rmSync(join(home, "fail"));
      }
      throw new Error("No stop left the new app at its place");
    };
    /** The next run recovers and then ends before it installs. */
    const recover = () => {
      writeFileSync(join(home, "fail"), "--version");
      const { output } = install();
      rmSync(join(home, "fail"));
      expect(existsSync(journal())).toBe(false);
      return output;
    };
    const version = (app: string) => JSON.parse(readFileSync(join(app, "rh/package.json"), "utf8")).version;
    beforeEach(() => stageApp("0.47.0"));

    // The copy has the same files and times as the app of the run, as a second account can install it.
    test.each(["", "0.46.0"])("another app at the destination stays (earlier Desktop: '%s')", earlier => {
      if (earlier) {
        stageApp(earlier);
        expect(install()).toMatchObject({ status: 0 });
        stageApp("0.47.0");
      }
      stopWithNewApp();
      renameSync(target, join(home, "ours"));
      cpSync(join(home, "ours"), target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const before = snapshot(target);
      const output = recover();
      expect(snapshot(target)).toEqual(before);
      expect(output).toContain(`Another app took the place of the new one. It stays at ${target}`);
      const saved = /The app from before is preserved at (.*)/.exec(output)?.[1];
      if (earlier) expect(version(saved!)).toBe(earlier);
      else expect(saved).toBeUndefined();
    }, 60_000);

    test("a new app whose files changed is kept, and the earlier one comes back", () => {
      stageApp("0.46.0");
      expect(install()).toMatchObject({ status: 0 });
      stageApp("0.47.0");
      stopWithNewApp();
      writeFileSync(join(target, "rh/mine.txt"), "mine");
      const output = recover();
      expect(version(target)).toBe("0.46.0");
      const kept = /Files of the new app changed during the installation. It is preserved at (.*)/.exec(output)?.[1];
      expect(readFileSync(join(kept!, "rh/mine.txt"), "utf8")).toBe("mine");
    }, 60_000);

    test("only one of two runs recovers, and a stopped recovery passes to the next run", () => {
      stopWithNewApp();
      const before = snapshot(join(home, "apps"));
      // The name that a recovery gives the journal while it works. This process runs.
      const claim = join(home, ".bun/install", `.rh-exchange.${process.pid}.json`);
      renameSync(journal(), claim);
      const second = install();
      expect(second.status).not.toBe(0);
      expect(second.output).toContain(`Another installation is running (process ${process.pid})`);
      expect(snapshot(join(home, "apps"))).toEqual(before);
      const ended = spawnSync(process.execPath, ["-e", ""]).pid;
      renameSync(claim, join(home, ".bun/install", `.rh-exchange.${ended}.json`));
      expect(recover()).toContain("The files from before it are back");
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(join(home, ".bun/install")).filter(name => name.startsWith(".rh-"))).toEqual([]);
    }, 60_000);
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
    expect(readdirSync(join(home, ".bun/install")).filter(name => name.startsWith(".rh-"))).toEqual([]);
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
