import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).version as string;
const LOCALIZED_READMES = ["README.zh-CN.md", "README.ja.md", "README.es.md", "README.fr.md", "README.tr.md"];
function read(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf-8");
}

describe("README DX contract", () => {
  test("localized READMEs are short landing pages that defer to README.md", () => {
    const languageSwitcher =
      "[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md)";

    for (const file of LOCALIZED_READMES) {
      const localized = read(file);

      expect(localized.trimEnd().split("\n").length, file).toBeLessThanOrEqual(60);
      expect(localized).toContain(languageSwitcher);
      expect(localized).toContain(
        "curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh",
      );
      expect(localized).toContain("irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex");
      expect(localized).toContain("rh init --dry-run");
      expect(localized).toContain("](README.md)");
      // The landing page carries no release version, so a release edits README.md only.
      expect(localized).not.toContain(PACKAGE_VERSION);
    }
  });

  test("dry-run keeps the canonical adoption-plan onboarding signal", () => {
    const repo = mkdtempSync(join(tmpdir(), "repo-harness-readme-dx-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "readme-dx-fixture", private: true }));
      const res = spawnSync("bun", ["src/cli/index.ts", "init", "--repo", repo, "--dry-run"], {
        cwd: ROOT,
        encoding: "utf-8",
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`[init-plan] repo: ${repo}`);
      expect(res.stdout).toContain("[init-plan] operations:");
      expect(res.stdout).toContain("writeFile:");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15000);
});
