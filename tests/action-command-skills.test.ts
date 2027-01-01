import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join, posix } from "path";
import { decodePlanBlock } from "../src/core/board/plan-block";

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
  "repo-harness-archimap",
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

function readReference(pkg: string, reference: string): string {
  return readFileSync(join(SKILLS_ROOT, pkg, "references", reference), "utf-8");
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

  test("planning and review grant no implementation authority", () => {
    const create = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/create.md"), "utf-8");
    const review = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review.md"), "utf-8");
    expect(create).toContain("A plan does not grant implementation approval");
    expect(create).toContain("Do not edit implementation files in planning mode");
    expect(create).toContain("existing task authorization");
    expect(review).toContain("Keep review read-only");
    expect(review).toContain("Do not implement the plan");
  });

  test("the root package ships the reusable-workflow rubric", () => {
    const path = "references/workflow-packaging-rubric.md";
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.files).toContain(path);
    expect(existsSync(join(ROOT, path))).toBe(true);
  });

  test("setup's migrate and upgrade modes preserve user-owned surfaces", () => {
    const migrate = readReference("repo-harness-setup", "migrate.md");
    const upgrade = readReference("repo-harness-setup", "upgrade.md");

    expect(migrate).toContain("Preserve or archive user-authored content");
    expect(migrate).toContain("ownership=known_generated");
    expect(upgrade).toContain("known_generated");
    expect(upgrade).toContain("Preserve `_ref/`, `_ops/`, secrets, local env, custom hooks");
  });

  test("setup's ci-scope mode keeps the complete matrix release-only and repository settings user-owned", () => {
    const setup = readSkillPackage("repo-harness-setup");
    const ciScope = readReference("repo-harness-setup", "ci-scope.md").replace(/\s+/g, " ");

    expect(setup).toContain("Impact-scoped PR CI with a release-only full matrix -> `references/ci-scope.md`");
    expect(ciScope).toContain("`REVIEWED_JOBS` holds each targeted family job's exact header");
    expect(ciScope).toContain("`REVIEWED_SCRIPTS` holds the exact text of each package script");
    expect(ciScope).toContain("Refuse workflow-level keys outside `name`, `run-name`, `on`, `permissions`, `concurrency` and `jobs`");
    expect(ciScope).toContain("For a dispatch run only, the ref (`github.ref`) must be on an allowlist");
    expect(ciScope).toContain("Both the planner and the aggregate gate check the ref. Routine runs do not check it");
    expect(ciScope).toContain("It never tells the author to use release validation");
    expect(ciScope).toContain("A missing or empty plan, or a plan for another SHA, fails the gate");
    expect(ciScope).toContain("Never change repository settings, environments, rulesets");
    expect(ciScope).toContain("Never dispatch release validation");
    expect(ciScope).toContain("Hard enforcement needs user-owned settings");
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

  test("check's deploy-readiness reference stays read-only and scoped to deploy/operations checks", () => {
    const deploy = readFileSync(
      join(COMMAND_ROOT, "repo-harness-check", "references", "deploy-readiness.md"),
      "utf-8",
    );

    expect(deploy).toContain("Read-only by default");
    expect(deploy).toContain("check-deploy-sql-order.sh");
    expect(deploy).toContain("Does not publish or deploy");
    expect(deploy).toContain("_ops/");
    expect(deploy).toContain("operations.deploy_sql");
    expect(deploy).toContain("deploy/sql/");
  });

  test("the product package has no sprint reference", () => {
    const product = readSkillPackage("repo-harness-product");

    expect(existsSync(join(SKILLS_ROOT, "repo-harness-product", "references", "sprint.md"))).toBe(false);
    expect(product).not.toContain("references/sprint.md");
  });

  test("archimap node links resolve relative to the map directory", () => {
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");
    // measure.ts reports docs/architecture/modules/... from the repository root. The map links
    // them from docs/architecture/archimap.html, so each href must resolve back to that document
    // and must not repeat the prefix.
    const mapDir = "docs/architecture";
    const hrefs = [...template.matchAll(/<a class="node[^>]*href="([^"]+)"/g)].map((match) => match[1]!);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href.startsWith("docs/")).toBe(false);
      expect(posix.join(mapDir, href)).toMatch(/^docs\/architecture\/modules\/[a-z-]+\/[a-z-]+\.md$/);
    }
  });

  test("archimap links every path of every module's docs", () => {
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");

    // The overview node links only the first path; the documents board must link the rest.
    const meta = /<script type="application\/json" id="archimap-meta">([\s\S]*?)<\/script>/.exec(template);
    const modules = (JSON.parse(meta![1]!) as { modules: { docs: string[] }[] }).modules;
    const docs = modules.flatMap((module) => module.docs);
    expect(docs.length).toBeGreaterThan(modules.length);
    const hrefs = new Set([...template.matchAll(/<a\b[^>]*\bhref="([^"#]+)"/g)].map((match) => match[1]!));
    for (const doc of docs) expect(hrefs.has(posix.relative("docs/architecture", doc))).toBe(true);
  });

  test("archimap measure refuses to run without --model", () => {
    const measure = join(SKILLS_ROOT, "repo-harness-archimap", "scripts", "measure.ts");
    let failure: { status?: number | null; stderr?: Buffer | string } | undefined;
    try {
      execFileSync("bun", [measure], { cwd: ROOT, encoding: "utf-8", stdio: "pipe" });
    } catch (error) {
      failure = error as { status?: number | null; stderr?: Buffer | string };
    }

    expect(failure).toBeDefined();
    expect(failure?.status).toBe(2);
    expect(String(failure?.stderr)).toContain("--model is required");
  });

  test("cloud-bridge keeps its trigger metadata and credential guidance", () => {
    const skill = readSkillPackage("repo-harness-cloud-bridge");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

    expect(frontmatter).toContain("name: repo-harness-cloud-bridge");
    expect(frontmatter).toContain("when_to_use:");
    expect(frontmatter).not.toContain("disable-model-invocation: true");
    expect(skill).toContain("GitHub App");
    expect(skill).toContain("personal access token (PAT)");
    expect(skill).toContain("Keychain");
  });

  test("reference configs keep the I1, I2 and publication guardrails", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const triage = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review-comment-triage.md"), "utf-8"));
    expect(triage).toContain("(`I1` credentials or secrets, `I2` irreversible deletion, or migrations)");
    expect(triage).not.toContain("This reference adds privacy, billing");

    const archEv = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/architecture-evidence.md"), "utf-8"));
    const extTooling = flat(readFileSync(join(ROOT, "docs/reference-configs/external-tooling.md"), "utf-8"));
    expect(archEv).not.toContain("waits for the owner's GO");
    expect(archEv).toContain("merges on green CI");
    expect(extTooling).not.toContain("owner's GO to merge the rolling PR");
    expect(extTooling).toContain("The rolling PR (`archctx/projection`) merges on green CI");

    const flow = flat(readFileSync(join(ROOT, "docs/reference-configs/agentic-development-flow.md"), "utf-8"));
    const globalRules = flat(readFileSync(join(ROOT, "docs/reference-configs/global-working-rules.md"), "utf-8"));
    const overview = flat(readFileSync(join(ROOT, "docs/reference-configs/harness-overview.md"), "utf-8"));
    expect(flow).toContain("merge_outcome_unknown");
    expect(globalRules).not.toContain("Security stays with the owner: credentials, tokens and secrets; permissions");
    expect(globalRules).toContain("list narrowed 2026-11-16");
    expect(overview).not.toContain("sandbox grants and confirmation bypass");
    expect(overview).toContain("High alone does not require two reviews.");
  });
});
