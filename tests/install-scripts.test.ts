import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
// No release has an archive for Linux or Windows on arm64.
const SUPPORTED = process.platform === "darwin" || process.arch === "x64";

/**
 * A `curl` that answers from files. The first call resolves the latest release to `latest`. A later call copies the file
 * that the address ends with from `served`, and fails without one.
 */
function fakeCurl(home: string, latest: string): string {
  const served = join(home, "served");
  mkdirSync(served);
  writeFileSync(join(home, "curl"), `#!/bin/sh
echo "$*" >> "$HOME/requests"
case "$*" in *url_effective*) printf %s '${latest}'; exit 0 ;; esac
for url; do case "$url" in https://*) break ;; esac; done
while [ "$1" != "-o" ]; do shift; done
cp "$HOME/served/\${url##*/}" "$2"
`, { mode: 0o755 });
  return served;
}
const RELEASES = "https://github.com/aimpact-inc/repo-harness/releases";

describe("Desktop terminal installer", () => {
  test.skipIf(process.platform === "win32")("selects a pinned native archive without changing the host", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-plan-"));
    try {
      const env = { HOME: home, PATH: "/usr/bin:/bin", REPO_HARNESS_DRY_RUN: "1", REPO_HARNESS_VERSION: "0.46.0" };
      const args = [join(ROOT, "install.sh")];
      const result = spawnSync("sh", args, { encoding: "utf8", env });
      if (!SUPPORTED) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("No Desktop archive for");
        return;
      }
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/releases\/download\/v0\.46\.0\/repo-harness-desktop-(macos|linux)-(x64|arm64)\.tar\.gz/);
      expect(existsSync(join(home, ".bun"))).toBe(false);
      expect(spawnSync("sh", args, { env: { ...env, REPO_HARNESS_VERSION: "../invalid" } }).status).not.toBe(0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32" || !SUPPORTED)("refuses a damaged archive before unpacking or changing an existing installation", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-checksum-"));
    try {
      const served = fakeCurl(home, `${RELEASES}/tag/v0.46.0`);
      for (const os of ["linux-x64", "macos-x64", "macos-arm64"]) {
        writeFileSync(join(served, `repo-harness-desktop-${os}.tar.gz`), "bad");
        writeFileSync(join(served, `repo-harness-desktop-${os}.tar.gz.sha256`), "0".repeat(64));
      }
      const marker = join(home, "unpacked");
      writeFileSync(join(home, "tar"), '#!/bin/sh\ntouch "$HOME/unpacked"\n', { mode: 0o755 });
      const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPO_HARNESS_DESKTOP_DIR: home };
      const result = spawnSync("sh", [join(ROOT, "install.sh")], { encoding: "utf8", env, timeout: 10000 });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("checksum mismatch");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(home, ".bun"))).toBe(false);
      // Both downloads name the release that was the latest one at the start.
      const requests = readFileSync(join(home, "requests"), "utf8").trim().split("\n");
      expect(requests).toHaveLength(3);
      for (const request of requests.slice(1)) expect(request).toContain(`${RELEASES}/download/v0.46.0/repo-harness-desktop-`);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32" || !SUPPORTED)("stops when the latest release has no readable version", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-latest-"));
    try {
      fakeCurl(home, RELEASES);
      const result = spawnSync("sh", [join(ROOT, "install.sh")], { encoding: "utf8", env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPO_HARNESS_DESKTOP_DIR: home } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Cannot read a release version");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("Windows keeps its verified private Node bootstrap for archctx", () => {
    const script = readFileSync(join(ROOT, "install.ps1"), "utf8");
    expect(script).toContain('$MinimumNodeVersion = [Version]"24.0.0"');
    expect(script).toContain('$MaximumNodeVersion = [Version]"27.0.0"');
    expect(script).toContain('$NodeBootstrapVersion = "24.23.0"');
    expect(script).toContain('https://nodejs.org/dist/v$NodeBootstrapVersion/$ArchiveName');
    expect(script).toMatch(/"x64"\s*=\s*"[a-f0-9]{64}"/);
    expect(script).toMatch(/"arm64"\s*=\s*"[a-f0-9]{64}"/);
    expect(script).toContain('runtime\\node');
    expect(script).toContain("node_bootstrap_sha256_mismatch");
    expect(script).toContain("node_bootstrap_version_mismatch");
    expect(script).toContain("node_bootstrap_target_exists");
    expect(script).toContain("Install-CompatibleNode");
    expect(script).not.toMatch(/\bnpm\b/i);
    expect(script).not.toMatch(/\bnpx\b/i);

    if (process.platform === "win32") {
      const escapedPath = join(ROOT, "install.ps1").replaceAll("'", "''");
      const parseScript = `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${escapedPath}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`;
      const parse = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(parseScript, "utf16le").toString("base64")],
        { cwd: ROOT, encoding: "utf-8" },
      );
      expect(parse.status, parse.stderr).toBe(0);

      const dryRun = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "install.ps1")],
        { cwd: ROOT, encoding: "utf-8", env: { ...process.env, REPO_HARNESS_DRY_RUN: "1" } },
      );
      if (SUPPORTED) {
        expect(dryRun.status, dryRun.stderr).toBe(0);
        expect(dryRun.stdout).toContain("DRY RUN:");
        expect(dryRun.stdout).toContain("repo-harness-desktop-windows-x64.zip");
      } else expect(dryRun.stderr).toContain("No Desktop archive");
      const arm = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "install.ps1")],
        { cwd: ROOT, encoding: "utf-8", env: { ...process.env, REPO_HARNESS_DRY_RUN: "1", PROCESSOR_ARCHITEW6432: "ARM64" } },
      );
      expect(arm.status).not.toBe(0);
      expect(arm.stderr.replace(/\s+/g, " ")).toContain("bun add -g repo-harness");
    }
  });

  test.skipIf(process.platform === "win32" || !SUPPORTED)("a failed download asks for a new try, and names the CLI only for a host without Desktop", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-missing-"));
    try {
      fakeCurl(home, `${RELEASES}/tag/v0.45.0`);
      const result = spawnSync("sh", [join(ROOT, "install.sh")], { encoding: "utf8", env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPO_HARNESS_DESKTOP_DIR: home } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("of release 0.45.0. Nothing was installed. Run this installer again.");
      expect(result.stderr).toContain("for a host without Desktop: bun add -g repo-harness && rh install");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  // Windows PowerShell on Windows. Set PWSH to run it with PowerShell 7 on another host.
  const powershell = process.platform === "win32" ? "powershell.exe" : process.env.PWSH;
  test.skipIf(!powershell || process.arch !== "x64")("install.ps1 downloads both files from the release that was the latest one", async () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-ps-"));
    const requests: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request): Response {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      if (pathname === "/releases/latest") return new Response(null, { status: 302, headers: { location: "/releases/tag/v0.46.0" } });
      if (pathname.startsWith("/releases/tag/")) return new Response("page");
      if (pathname.endsWith(".sha256")) return new Response("0".repeat(64));
      return pathname.endsWith(".zip") ? new Response("bad") : new Response("", { status: 404 });
    } });
    try {
      // The real cmdlet answers. Only the address changes.
      const script = `function Invoke-WebRequest { param([switch]$UseBasicParsing, [string]$Method = 'Get', [string]$Uri, [string]$OutFile)
$More = @{}; if ($OutFile) { $More.OutFile = $OutFile }
Microsoft.PowerShell.Utility\\Invoke-WebRequest -UseBasicParsing -Method $Method -Uri $Uri.Replace('https://github.com/aimpact-inc/repo-harness', 'http://127.0.0.1:${server.port}') @More }
& '${join(ROOT, "install.ps1").replaceAll("'", "''")}'`;
      const child = Bun.spawn([powershell!, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
        cwd: home, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, REPO_HARNESS_VERSION: undefined, REPO_HARNESS_DRY_RUN: undefined, LOCALAPPDATA: home, PROCESSOR_ARCHITECTURE: "AMD64" },
      });
      const error = await new Response(child.stderr).text();
      expect(await child.exited, error).not.toBe(0);
      expect(error.replace(/\s+/g, " ")).toContain("checksum mismatch");
      const asset = "/releases/download/v0.46.0/repo-harness-desktop-windows-x64.zip";
      expect(requests.filter(line => line.includes("/download/"))).toEqual([`GET ${asset}.sha256`, `GET ${asset}`]);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test("the READMEs link both installers, and the npm package carries them", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const name of ["README.md", "README.zh-CN.md"]) {
      const readme = readFileSync(join(ROOT, name), "utf8");
      expect(readme).toContain("curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh");
      expect(readme).toContain("irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex");
    }
    expect(pkg.files).toEqual(expect.arrayContaining(["install.sh", "install.ps1"]));
    expect(pkg.engines.bun).toBe(">=1.4.0");
  });
});
