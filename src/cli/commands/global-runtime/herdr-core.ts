import { openHostConfigGate } from "../../../effects/host-config/gate";
import { recordedToolIsCurrent, windowsPowershellPath, windowsUserPathPort } from "../../../effects/host-config/tools";
import { hostConfigPaths, readLedger } from "../../../effects/host-config/store";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { sha256Hex } from "../../../core/evidence/sha256";
import { tmpdir } from "os";
import { basename, delimiter, dirname, join, resolve } from "path";
import { runProcess as runBoundedProcess } from "../../../effects/process-runner";
import { compareHcVersions, type HcReleaseAsset } from "../../../core/terminal/herdr-pin";
import { findOnPath, homeDir, pathEntryExists } from './shared';
import type { GlobalRuntimeStep } from './types';

export const HERDR_CORE_STEP = "ensure herdr-core (hc)";
/** Node `<platform>-<arch>` to the pin's release asset name. */
const HC_ASSET_NAMES: Readonly<Record<string, string>> = {
  "darwin-arm64": "macos-aarch64",
  "darwin-x64": "macos-x86_64",
  "linux-arm64": "linux-aarch64",
  "linux-x64": "linux-x86_64",
  "win32-x64": "windows-x86_64",
};

export interface HerdrCoreInstallInput {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** The command to rerun after a manual install. */
  readonly command: "install" | "update";
  /** Node `<platform>-<arch>`. */
  readonly platform: string;
  readonly minVersion: string;
  readonly assets: Readonly<Record<string, HcReleaseAsset>>;
}

function processFailure(result: { readonly stderr: string; readonly error?: string; readonly status: number | null }): string {
  return (result.stderr || result.error || "").trim() || `exit ${result.status}`;
}

function hcVersionOf(hc: string, cwd: string, env: NodeJS.ProcessEnv): { version: string } | { failure: string } {
  const result = runBoundedProcess(hc, ["--version"], { cwd, env, timeoutMs: 5_000 });
  const version = /^hc ([0-9]+\.[0-9]+\.[0-9]+)$/u.exec(result.stdout.trim())?.[1];
  if (result.ok && version !== undefined) return { version };
  return { failure: `${hc} --version failed: ${processFailure(result)}` };
}

/**
 * The official install layout of one platform (releases.herdr.dev/core
 * install.sh and install.ps1): the install directory, the archive members it
 * copies, and the hc link. Windows extracts the zip with its own tar.exe;
 * the Git Bash tar cannot open a zip.
 */
interface HcInstallLayout {
  readonly dir: string;
  readonly binary: string;
  readonly members: readonly string[];
  readonly link: string;
  readonly linkKind: "symlink" | "hardlink";
  readonly tar: string;
  /** Windows only: the PowerShell that adds `dir` to the user PATH (owner M62). Unix edits no shell profile. */
  readonly powershell: string | null;
}

function hcInstallLayout(assetName: string, env: NodeJS.ProcessEnv): HcInstallLayout | { failure: string } {
  if (assetName !== "windows-x86_64") {
    const dir = join(homeDir(env), ".local", "bin");
    return { dir, binary: "herdr-core", members: ["herdr-core"], link: "hc", linkKind: "symlink", tar: "tar", powershell: null };
  }
  if (!env.LOCALAPPDATA) return { failure: "LOCALAPPDATA is not set; it names the herdr-core install directory" };
  if (!env.SystemRoot) return { failure: "SystemRoot is not set; it names the Windows tar.exe that opens the herdr-core zip" };
  const tar = join(env.SystemRoot, "System32", "tar.exe");
  if (!existsSync(tar)) return { failure: `${tar} is missing; it opens the herdr-core zip (Windows 10 1803 or newer)` };
  const powershell = windowsPowershellPath(env)!;
  if (!existsSync(powershell)) return { failure: `${powershell} is missing; it adds the herdr-core directory to the user PATH` };
  return { dir: join(env.LOCALAPPDATA, "Programs", "herdr-core"), binary: "herdr-core.exe", members: ["herdr-core.exe", "conpty"], link: "hc.exe", linkKind: "hardlink", tar, powershell };
}

export interface HerdrCoreInstallResult {
  readonly step: GlobalRuntimeStep;
  /** The install directory when it is not on PATH: the later steps of this run put it first on their PATH. */
  readonly pathEntry: string | null;
}

/**
 * Bring hc on PATH to the package floor. Missing: download the pinned asset,
 * check its sha256 and the downloaded hc, then install it in the official
 * layout; the ledger records each entry that the install created as a tool
 * record (#2853), and an existing hc install file is never overwritten. Below
 * the floor: `hc update --version <floor>`; the record follows the update only
 * for the hc that rh recorded and that still holds its recorded bytes. At or
 * above: no change.
 */
export function ensureHerdrCore(input: HerdrCoreInstallInput): HerdrCoreInstallResult {
  const { cwd, env, minVersion } = input;
  const done = (step: Omit<GlobalRuntimeStep, "step">, pathEntry: string | null = null): HerdrCoreInstallResult => ({ step: { step: HERDR_CORE_STEP, ...step }, pathEntry });
  const fail = (detail: string): HerdrCoreInstallResult => done({ status: "failed", detail });
  // A recorded entry that is gone loses its record now, so an hc that comes back there later is not rh's.
  try { openHostConfigGate({ env }).releaseAbsentTools(null); }
  catch (error) { return fail(`the herdr-core tool record could not be read: ${(error as Error).message}`); }
  const hc = findOnPath("hc", env);
  if (hc !== null) {
    const current = hcVersionOf(hc, cwd, env);
    if ("failure" in current) return fail(current.failure);
    if (compareHcVersions(current.version, minVersion) >= 0) {
      return done({ status: "ok", detail: `hc ${current.version} at ${hc} is at or above ${minVersion}; no change` });
    }
    const ran: { update?: ReturnType<typeof runBoundedProcess> } = {};
    const runUpdate = () => { ran.update = runBoundedProcess(hc, ["update", "--version", minVersion], { cwd, env, timeoutMs: 300_000 }); };
    try {
      if (!recordedToolIsCurrent(env, "herdr-core", hc)) runUpdate();
      else {
        const keys = Object.keys(readLedger(hostConfigPaths(env)).tools["herdr-core"]!.paths);
        openHostConfigGate({ env }).delegate([{ tool: "herdr-core", version: minVersion, directory: dirname(keys[0]!), entries: keys.map(key => basename(key)) }], runUpdate);
      }
    } catch (error) { return fail(`hc update --version ${minVersion} could not be recorded: ${(error as Error).message}`); }
    const update = ran.update!;
    if (!update.ok) return fail(`hc client ${current.version} is below the repo-harness floor ${minVersion}; hc update --version ${minVersion} failed: ${processFailure(update)}`);
    const updated = hcVersionOf(hc, cwd, env);
    if ("failure" in updated) return fail(updated.failure);
    if (compareHcVersions(updated.version, minVersion) < 0) return fail(`hc update --version ${minVersion} left hc client ${updated.version} below the repo-harness floor ${minVersion}`);
    return done({ status: "ok", detail: `hc client ${current.version} was below the repo-harness floor ${minVersion}; hc update --version ${minVersion} updated it to ${updated.version} at ${hc}` });
  }

  const assetName = HC_ASSET_NAMES[input.platform];
  const asset = assetName === undefined ? undefined : input.assets[assetName];
  if (assetName === undefined || asset === undefined) {
    return fail(`no herdr-core release asset for ${input.platform}; install hc >=${minVersion} manually (Herdr.app or a herdr-core release), then run rh ${input.command}`);
  }
  const layout = hcInstallLayout(assetName, env);
  if ("failure" in layout) return fail(layout.failure);
  for (const name of [...layout.members, layout.link]) {
    const path = join(layout.dir, name);
    // An earlier run may have installed it into a dir that is still off PATH.
    if (pathEntryExists(path)) return fail(`hc is not on PATH, and ${path} exists; refusing to overwrite it; add ${layout.dir} to PATH, then rerun rh ${input.command}`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "repo-harness-hc-"));
  try {
    const archive = join(scratch, assetName === "windows-x86_64" ? "herdr-core.zip" : "herdr-core.tar.gz");
    const download = runBoundedProcess("curl", ["--fail", "--location", "--silent", "--show-error", "--output", archive, asset.url], { cwd, env, timeoutMs: 300_000 });
    if (!download.ok) return fail(`download of ${asset.url} failed: ${processFailure(download)}`);
    const actual = sha256Hex(readFileSync(archive));
    if (actual !== asset.sha256) return fail(`sha256 mismatch for ${asset.url}: expected ${asset.sha256}, got ${actual}; nothing installed`);
    const extract = join(scratch, "extract");
    mkdirSync(extract);
    const unpack = runBoundedProcess(layout.tar, ["-xf", archive, "-C", extract], { cwd, env });
    if (!unpack.ok) return fail(`extract of ${asset.url} failed: ${processFailure(unpack)}`);
    const missing = layout.members.filter(name => !existsSync(join(extract, name)));
    if (assetName === "windows-x86_64" && !existsSync(join(extract, "conpty", "conpty.dll"))) missing.push(join("conpty", "conpty.dll"));
    if (missing.length > 0) return fail(`${asset.url} holds no complete hc (missing ${missing.join(", ")}); nothing installed`);
    const downloaded = hcVersionOf(join(extract, layout.binary), cwd, env);
    if ("failure" in downloaded) return fail(`the downloaded hc does not run on this machine: ${downloaded.failure}`);
    if (downloaded.version !== minVersion) return fail(`the downloaded hc reports ${downloaded.version}, expected ${minVersion}; nothing installed`);

    const gate = openHostConfigGate({ env });
    try {
      gate.delegate([{ tool: "herdr-core", version: downloaded.version, directory: layout.dir, entries: [...layout.members, layout.link] }], ([dir]) => {
        mkdirSync(dir!, { recursive: true });
        const binary = join(dir!, layout.binary);
        for (const name of layout.members) cpSync(join(extract, name), join(dir!, name), { recursive: true, force: false, errorOnExist: true });
        chmodSync(binary, 0o755);
        if (layout.linkKind === "symlink") symlinkSync(layout.binary, join(dir!, layout.link));
        else linkSync(binary, join(dir!, layout.link));
      });
    } catch (error) { return fail(`installing hc into ${layout.dir} failed: ${(error as Error).message}`); }
    const installed = `installed hc ${downloaded.version} (sha256 verified) into ${layout.dir}: ${[...layout.members, layout.link].join(", ")}`;
    let pathNote: string | null = null;
    if (layout.powershell !== null) {
      let outcome: "listed" | "added";
      try { outcome = gate.addUserPathEntry("herdr-core", layout.dir, windowsUserPathPort(layout.powershell, cwd, env)); }
      catch (error) { return fail(`${installed}; adding ${layout.dir} to the user PATH failed: ${(error as Error).message}`); }
      pathNote = outcome === "added" ? `added ${layout.dir} to the user PATH: new terminals have hc` : `${layout.dir} is already on the user PATH`;
    }
    // Windows paths compare without case, as install.ps1 does.
    const samePath = (left: string) => process.platform === "win32" ? resolve(left).toLowerCase() === resolve(layout.dir).toLowerCase() : resolve(left) === resolve(layout.dir);
    const onPath = (env.PATH ?? "").split(delimiter).some(entry => entry !== "" && samePath(entry));
    const runNote = onPath ? null : `${pathNote === null ? `add ${layout.dir} to PATH to use hc; ` : ""}this run uses it for its later steps`;
    return done({ status: "ok", detail: [installed, pathNote, runNote].filter(note => note !== null).join("; ") }, onPath ? null : layout.dir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
