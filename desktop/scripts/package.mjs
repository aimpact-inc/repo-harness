import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkLicenses, writeLicenses } from "./licenses.mjs";
import { checkMacosMinimum } from "./macos-minimum.mjs";
import { smoke } from "./smoke-cli.mjs";
import { compileWindowsSetup } from "./windows-setup.mjs";

const desktop = resolve(import.meta.dir, "..");
const repo = resolve(desktop, "..");
const { values: { out, target, "setup-compiler": setupCompiler } } = parseArgs({ options: {
  target: { type: "string" }, out: { type: "string", short: "o", default: ".nsh/out" },
  "setup-compiler": { type: "string" },
} });
if (!target || target !== ({ darwin: "macos", win32: "windows", linux: "linux" })[process.platform]) {
  throw new Error("Build on the target OS with its native Bun runtime.");
}
if (setupCompiler !== undefined && (target !== "windows" || !setupCompiler)) {
  throw new Error("--setup-compiler requires Windows and an explicit compiler path.");
}
const output = resolve(out);
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(output, ".package-"));
const stage = join(scratch, "host");

async function writeDigest(file, sidecar) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
  writeFileSync(sidecar, hash.digest("hex") + "\n", { flag: "wx" });
}

function run(cwd, ...cmd) {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`${cmd[0]} failed (${result.exitCode})`);
}

// Use the npm file list and the checkout's lock. Never install a registry release of rh.
function installRuntime(root) {
  const archive = join(scratch, "cli.tgz");
  run(repo, process.execPath, "pm", "pack", "--quiet", "--filename", archive);
  mkdirSync(root);
  run(scratch, "tar", "-xzf", archive, "--strip-components=1", "-C", root);
  copyFileSync(join(repo, "bun.lock"), join(root, "bun.lock"));
  run(root, process.execPath, "install", "--production", "--frozen-lockfile", "--ignore-scripts", "--backend", "copyfile");
  mkdirSync(join(root, "desktop"));
  copyFileSync(join(desktop, "cli.ts"), join(root, "desktop/cli.ts"));
  copyFileSync(join(desktop, "scripts/install-host.mjs"), join(root, "desktop/install-host.mjs"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const windows = target === "windows";
  copyFileSync(process.execPath, join(bin, windows ? "bun.exe" : "bun"));
  if (windows) {
    writeFileSync(join(bin, "rh.cmd"), '@echo off\r\nsetlocal\r\nset "PATH=%~dp0;%PATH%"\r\n"%~dp0bun.exe" --no-install "%~dp0..\\src\\cli\\index.ts" %*\r\n');
  } else {
    writeFileSync(join(bin, "rh"), '#!/bin/sh\nbin=${0%/*}\nexport PATH="$bin:$PATH"\nexec "$bin/bun" --no-install "$bin/../src/cli/index.ts" "$@"\n', { mode: 0o755 });
  }
}

try {
  run(desktop, "nsh", "package", "--target", target, "--out", stage);
  const dirs = readdirSync(stage, { withFileTypes: true }).filter(item => item.isDirectory());
  if (dirs.length !== 1) throw new Error("Expected one NSH application directory");
  const name = dirs[0].name;
  const app = join(stage, name);
  const mac = target === "macos";
  const runtime = mac ? "Contents/Resources/rh" : "rh";
  const extension = target === "windows" ? ".zip" : ".tar.gz";
  const archive = `repo-harness-desktop-${target}-${process.arch}${extension}`;
  const setup = setupCompiler === undefined ? null : `repo-harness-desktop-windows-${process.arch}-setup.exe`;
  const files = [name, archive, archive + ".sha256", ...(setup ? [setup, setup + ".sha256"] : [])];
  for (const file of files) {
    if (existsSync(join(output, file))) throw new Error(`Use --out with a new directory. ${file} already exists.`);
  }
  const licenses = mac ? "Contents/Resources/licenses" : "licenses";
  installRuntime(join(app, runtime));
  writeLicenses(join(app, licenses), join(app, runtime));
  if (mac) {
    run(stage, "codesign", "--force", "--sign", "-", app);
  }
  // NSH writes its archive before the CLI is present. Rebuild it from the complete directory.
  run(stage, "tar", mac || target === "linux" ? "-czf" : "-acf", join(scratch, archive), name);
  const unpacked = mkdtempSync(join(tmpdir(), "rh-desktop-"));
  try {
    run(unpacked, "tar", "-xf", join(scratch, archive));
    if (mac) {
      run(unpacked, "codesign", "--verify", "--deep", "--strict", name);
      const { macos } = await Bun.file(join(desktop, "nsh.json")).json();
      checkMacosMinimum(join(unpacked, name), macos.infoPlist.LSMinimumSystemVersion);
    }
    checkLicenses(join(unpacked, name, licenses), join(unpacked, name, runtime));
    await smoke(join(unpacked, name, runtime), unpacked);
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
  // NSH may have compiled an incomplete installer; rebuild its generated script only after
  // the final runtime and licenses are staged and the exact archive has passed smoke.
  if (setup !== null) {
    const compiled = compileWindowsSetup({ stage, scratch, name, compiler: resolve(setupCompiler), run });
    await writeDigest(compiled, join(output, setup + ".sha256"));
    renameSync(compiled, join(output, setup));
  }
  await writeDigest(join(scratch, archive), join(output, archive + ".sha256"));
  renameSync(app, join(output, name));
  renameSync(join(scratch, archive), join(output, archive));
  console.log(`Packaged ${join(output, archive)}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
