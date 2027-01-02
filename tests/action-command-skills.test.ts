import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const COMMAND_ROOT = join(ROOT, "assets", "skill-commands");
const SKILLS_ROOT = join(ROOT, "assets", "skills");

const TARGET_CANONICAL_PACKAGES = [
  "repo-harness",
  "repo-harness-setup",
  "repo-harness-product",
  "repo-harness-check",
  "repo-harness-architecture",
  "merge-gate",
];

const TARGET_FACADE_KIND_PACKAGES = [
  "repo-harness-setup",
  "repo-harness-check",
  "repo-harness-product",
  "repo-harness-feature-tree",
  "repo-harness-cloud-bridge",
  "repo-harness-architecture",
  "windows-python-first",
  // Post-cutover addition: the testing router, sourced from
  // assets/skills/repo-harness-test, projected to both hosts by core.
  "repo-harness-test",
];

function readCommand(name: string): string {
  return readFileSync(join(COMMAND_ROOT, name, "SKILL.md"), "utf-8");
}

function readSkillPackage(name: string): string {
  return readFileSync(join(SKILLS_ROOT, name, "SKILL.md"), "utf-8");
}

describe("repo-harness action command skills", () => {
  test("manifest exposes exactly the target facade-kind surface", () => {
    const manifest = JSON.parse(readFileSync(join(COMMAND_ROOT, "manifest.json"), "utf-8"));
    expect(manifest.surface).toBe("repo-harness-cli-hooks-command-facades");
    expect(manifest.router).toBe("repo-harness");
    const facadeNames = manifest.packages
      .filter((entry: { kind: string }) => entry.kind === "facade")
      .map((entry: { name: string }) => entry.name)
      .sort();
    expect(facadeNames).toEqual([...TARGET_FACADE_KIND_PACKAGES].sort());
    expect(manifest.nonPublicInternalSteps).toEqual([
      "hooks-init",
      "docs-init",
    ]);
  });

  test("manifest declares all kept target canonical packages from the plan's target package table", () => {
    const manifest = JSON.parse(readFileSync(join(COMMAND_ROOT, "manifest.json"), "utf-8"));
    const names = manifest.packages.map((entry: { name: string }) => entry.name);
    for (const pkg of TARGET_CANONICAL_PACKAGES) {
      expect(names).toContain(pkg);
    }
    const mergeGate = manifest.packages.find((entry: { name: string }) => entry.name === "merge-gate");
    expect(mergeGate.kind).toBe("judge");
    expect(mergeGate.hosts).toEqual([]);
    expect(mergeGate.explicitOnly).toBe(true);
  });

  test("each surviving skill-commands facade declares its name and routing keys", () => {
    for (const command of ["repo-harness-check", "repo-harness-architecture"]) {
      const path = join(COMMAND_ROOT, command, "SKILL.md");
      expect(existsSync(path)).toBe(true);
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      expect(frontmatter).toContain(`name: ${command}`);
      expect(frontmatter).toContain("description:");
      expect(frontmatter).toContain("when_to_use:");
    }
  });

  test("facade descriptions and triggers meet the host metadata requirements", () => {
    for (const command of ["repo-harness-check", "repo-harness-architecture"]) {
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? "";

      const whenToUse = frontmatter.match(/^when_to_use:\s*(.+)$/m)?.[1] ?? "";
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(whenToUse).toContain(command);
    }
  });

  test("the root package ships the reusable-workflow rubric", () => {
    const path = "references/workflow-packaging-rubric.md";
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.files).toContain(path);
    expect(existsSync(join(ROOT, path))).toBe(true);
  });

  test("shipped guidance runs archctx only through the managed command", () => {
    // A bare archctx resolves through PATH and can run an unrelated version.
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { files: string[] };
    const shipped = execFileSync("git", ["ls-files", "-z", "--", ...pkg.files], { cwd: ROOT, encoding: "utf-8" })
      .split("\0")
      .filter((path) => path.endsWith(".md"));
    const bareInvocation = /(?:^|`)\s*archctx [a-z]/;
    const offenders = shipped.flatMap((path) => readFileSync(join(ROOT, path), "utf-8")
      .split("\n")
      .flatMap((line, index) => (bareInvocation.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : [])));
    expect(shipped).toContain("assets/skill-commands/repo-harness-architecture/references/worker.md");
    expect(offenders).toEqual([]);
  });

  test("the product package has no sprint reference", () => {
    const product = readSkillPackage("repo-harness-product");

    expect(existsSync(join(SKILLS_ROOT, "repo-harness-product", "references", "sprint.md"))).toBe(false);
    expect(product).not.toContain("references/sprint.md");
  });

  test("cloud-bridge keeps its trigger metadata", () => {
    const skill = readSkillPackage("repo-harness-cloud-bridge");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

    expect(frontmatter).toContain("name: repo-harness-cloud-bridge");
    expect(frontmatter).toContain("when_to_use:");
    expect(frontmatter).not.toContain("disable-model-invocation: true");
  });
});
