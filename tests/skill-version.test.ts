import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkConsistency } from "../scripts/check-skill-version";

const REPO_ROOT = join(import.meta.dir, "..");

/** A repo-harness checkout holding package.json and assets/skill-version.json. */
function scratchRepo(): string {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8"));
  const sv = JSON.parse(readFileSync(join(REPO_ROOT, "assets", "skill-version.json"), "utf-8"));
  const root = mkdtempSync(join(tmpdir(), "skill-version-check-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(root, "assets", "skill-version.json"), JSON.stringify(sv));
  return root;
}

describe("Skill Version Consistency", () => {
  test("package, skill, and template versions share the release line", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8"));
    const sv = JSON.parse(readFileSync(join(REPO_ROOT, "assets", "skill-version.json"), "utf-8"));
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.version).toBe(sv.version);
    expect(pkg.version).toBe(sv.templateVersion);
  });

  test("SKILL.md frontmatter follows the new skill-creator contract", () => {
    const skill = readFileSync(join(REPO_ROOT, "SKILL.md"), "utf-8");
    const frontmatterMatch = skill.match(/^---\n([\s\S]*?)\n---/);
    expect(frontmatterMatch).not.toBeNull();
    expect(frontmatterMatch?.[1]).toContain("name:");
    expect(frontmatterMatch?.[1]).toContain("description:");
    expect(frontmatterMatch?.[1]).toContain("when_to_use:");
    expect(frontmatterMatch?.[1]).not.toContain("version:");
  });

  test("checkConsistency returns consistent=true for current repo", () => {
    const result = checkConsistency();
    expect(result.consistent).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("checkConsistency reports package and skill-version sources", () => {
    const result = checkConsistency();
    expect(result.packageJsonVersion).toBeDefined();
    expect(result.skillVersionJsonVersion).toBeDefined();
    expect(result.templateVersionJsonVersion).toBeDefined();
    expect("readmeVersionPin" in result).toBe(false);
    expect("skillMdVersion" in result).toBe(false);
  });

  test("checkConsistency reports a Desktop version that differs from the CLI version", () => {
    const version = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8")).version;
    const root = scratchRepo();
    try {
      // The CLI inside Desktop has desktop/cli.ts, but no manifests and no tsconfig.json.
      mkdirSync(join(root, "desktop"));
      writeFileSync(join(root, "desktop/cli.ts"), "");
      expect(checkConsistency(root).errors).toEqual([]);
      writeFileSync(join(root, "tsconfig.json"), "{}");
      writeFileSync(join(root, "desktop/nsh.json"), JSON.stringify({ version }));
      writeFileSync(join(root, "desktop/package.json"), JSON.stringify({ version: "0.1.2" }));
      expect(checkConsistency(root).errors).toEqual([
        `desktop/package.json version (0.1.2) must match package.json.version (${version})`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Skill Version Manifest Structure", () => {
  const sv = JSON.parse(readFileSync(join(REPO_ROOT, "assets", "skill-version.json"), "utf-8"));

  test("has required version field", () => {
    expect(sv.version).toBeDefined();
    expect(typeof sv.version).toBe("string");
    expect(sv.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("has required templateVersion field", () => {
    expect(sv.templateVersion).toBeDefined();
    expect(typeof sv.templateVersion).toBe("string");
    expect(sv.templateVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("has compatibility section", () => {
    expect(sv.compatibility).toBeDefined();
    expect(sv.compatibility.minClaudeCodeVersion).toBeDefined();
    expect(sv.compatibility.minBunVersion).toBeDefined();
  });

  test("omits the retired unread breakingChanges array", () => {
    expect(sv.breakingChanges).toBeUndefined();
  });

  test("has generatedProjectStamp config", () => {
    expect(sv.generatedProjectStamp).toBeDefined();
    expect(sv.generatedProjectStamp.format).toBeDefined();
    expect(sv.generatedProjectStamp.location).toBe(".claude/.skill-version");
  });
});
