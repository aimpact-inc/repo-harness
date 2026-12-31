import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");

describe("Desktop terminal installer", () => {
  test.skipIf(process.platform === "win32")("selects a pinned native archive without changing the host", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-plan-"));
    try {
      const env = { HOME: home, PATH: "/usr/bin:/bin", REPO_HARNESS_DRY_RUN: "1", REPO_HARNESS_VERSION: "0.46.0" };
      const args = [join(ROOT, "install.sh")];
      const result = spawnSync("sh", args, { encoding: "utf8", env });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/releases\/download\/v0\.46\.0\/repo-harness-desktop-(macos|linux)-(x64|arm64)\.tar\.gz/);
      expect(existsSync(join(home, ".bun"))).toBe(false);
      expect(spawnSync("sh", args, { env: { ...env, REPO_HARNESS_VERSION: "../invalid" } }).status).not.toBe(0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32")("refuses a damaged archive before unpacking or changing an existing installation", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-checksum-"));
    try {
      writeFileSync(join(home, "curl"), `#!/bin/sh
while [ "$1" != "-o" ]; do shift; done
echo bad > "$2"
`, { mode: 0o755 });
      const marker = join(home, "unpacked");
      writeFileSync(join(home, "tar"), '#!/bin/sh\ntouch "$HOME/unpacked"\n', { mode: 0o755 });
      const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPO_HARNESS_DESKTOP_DIR: home };
      const result = spawnSync("sh", [join(ROOT, "install.sh")], { encoding: "utf8", env, timeout: 10000 });
      expect(result.status).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(home, ".bun"))).toBe(false);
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
      expect(dryRun.status, dryRun.stderr).toBe(0);
      expect(dryRun.stdout).toContain("DRY RUN:");
      expect(dryRun.stdout).toContain("repo-harness-desktop-windows-x64.zip");
      // No release has an archive for Windows on arm64.
      const arm = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "install.ps1")],
        { cwd: ROOT, encoding: "utf-8", env: { ...process.env, REPO_HARNESS_DRY_RUN: "1", PROCESSOR_ARCHITEW6432: "ARM64" } },
      );
      expect(arm.status).not.toBe(0);
      expect(arm.stderr.replace(/\s+/g, " ")).toContain("bun add -g repo-harness");
    }
  });

  test.skipIf(process.platform === "win32")("a release without a Desktop archive names the CLI installation", () => {
    const home = mkdtempSync(join(tmpdir(), "rh-desktop-missing-"));
    try {
      writeFileSync(join(home, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
      const result = spawnSync("sh", [join(ROOT, "install.sh")], { encoding: "utf8", env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPO_HARNESS_DESKTOP_DIR: home } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Nothing was installed.");
      expect(result.stderr).toContain("bun add -g repo-harness && rh install");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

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
