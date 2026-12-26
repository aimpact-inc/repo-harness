import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import {
  fingerprint,
  buildReleasedManagedValues,
  diffReleasedManagedValues,
  RELEASED_MANAGED_VALUES_PATH,
  renderReleasedManagedValues,
} from "../scripts/check-released-managed-values";
import { readReleasedManagedValues } from "../src/effects/upgrade/released-values";
import { RELEASED_PROJECT } from "./helpers/upgrade-fixtures";
import { commitAll, initGitRepo, run, tmpWorkspace } from "./helpers/repo-fixture";

const REPO_ROOT = resolve(import.meta.dir, "..");

const STANDARD_PLAN = "src/effects/adoption/standard-plan.ts";
const PACKAGE_SCRIPTS = "src/core/adoption/package-scripts.ts";
const RULES_TEMPLATE = "assets/reference-configs/global-working-rules.md";

/** Pin a genuine writer from the supported range after its retirement from init. */
function releasedPlan(): string {
  const result = run("git", ["cat-file", "blob", `v0.38.0:${STANDARD_PLAN}`], REPO_ROOT);
  expect(result.status).toBe(0);
  return result.stdout;
}

function fileWriter(root: string) {
  return (path: string, text: string): void => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
}

function packageScriptsText(extra?: Record<string, string>): string {
  const entries = Object.entries({ "check:brain": "repo-harness brain check", ...extra })
    .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`)
    .join("\n");
  return `export const MANAGED_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {\n${entries}\n};\n`;
}

/** Two rules sections, far enough apart that git merges a change of each one with no conflict. */
const RULES_BASE = ["first", "second"].map((slot) => `## ${slot} base\n\n- One.\n- Two.\n- Three.\n- Four.\n`).join("\n");

/** Changes one section of the rules template; the release that holds it records the new heading. */
function changeRules(root: string, slot: "first" | "second", value: string): void {
  const file = join(root, RULES_TEMPLATE);
  writeFileSync(file, readFileSync(file, "utf8").replace(new RegExp(`^## ${slot} .*$`, "m"), `## ${slot} ${value}`));
}

function recordedRules(values: ReturnType<typeof buildReleasedManagedValues>): string[] {
  return Object.keys(values.globalRulesBlock.legacySections);
}

describe("released managed values", () => {
  test("the committed list equals the list rebuilt from the release tags", () => {
    const built = buildReleasedManagedValues(REPO_ROOT);
    expect(built.releases[0]).toBe("v0.38.0");
    expect(built.packageScripts["check:context-files"]).toContain("rh run check-context-files");
    expect(built.packageScripts["check:deploy-sql"]).toContain("rh run check-deploy-sql-order");
    const root = RELEASED_PROJECT["CLAUDE.md"]!;
    expect(built.rootContext.files).toContain(fingerprint(root));
    expect(built.rootContext.preambleLines).toContain(fingerprint(root.split("\n")[2]!));
    expect(built.rootContext.legacySections["## Workflow"]).toContain(fingerprint(root.split("\n\n")[2]!));
    expect(built.fleet["claude/explorer.md"]?.length).toBeGreaterThan(0);
    expect(built.fleet["codex/explorer.toml"]?.length).toBeGreaterThan(0);
    for (const title of ["Sub-agent Delegation", "Peer Harness Collaboration", "Review Trigger Discipline"]) {
      expect(built.globalRulesBlock.legacySections[`## ${title}`]?.length).toBeGreaterThan(0);
    }
    expect(renderReleasedManagedValues(built)).toBe(readFileSync(join(REPO_ROOT, RELEASED_MANAGED_VALUES_PATH), "utf8"));
  }, 180_000);

  test("the extractor reads the writers of the current tree as a release", () => {
    const head = buildReleasedManagedValues(REPO_ROOT, ["HEAD"]);
    const retired = buildRelease({ [STANDARD_PLAN]: readFileSync(join(REPO_ROOT, STANDARD_PLAN), "utf8") });
    expect(retired.packageScripts).toEqual({});
    expect(retired.rootContext.files).toEqual([]);
    expect(head.projectGitignoreBlock.retiredSections.map((section) => section.header)).toEqual([
      "# Retired runtime state that still exists; rh upgrade lists these files",
    ]);
  }, 60_000);

  test("a release that adds a retired rule under the same header keeps one section per rule list", () => {
    // v0.39.2 and the #4059 merge commit on main use the same header; #4059 adds the CodeGraph rules.
    // A shared clone tags that fixed commit as a release, so a later change to the retired rules does not change this case.
    const fixture = tmpWorkspace("released-values-retired-rules");
    let sections: ReturnType<typeof buildReleasedManagedValues>["projectGitignoreBlock"]["retiredSections"];
    try {
      rmSync(fixture, { recursive: true, force: true });
      expect(run("git", ["clone", "--quiet", "--shared", "--no-checkout", REPO_ROOT, fixture], REPO_ROOT).status).toBe(0);
      expect(run("git", ["tag", "v9.9.9", "2f244b2e06c59d24a361c46bb9d4540d85d537fd"], fixture).status).toBe(0);
      sections = (buildReleasedManagedValues(fixture, ["v0.39.2", "v9.9.9"])).projectGitignoreBlock.retiredSections;
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    expect(sections.map((section) => section.header)).toEqual([
      "# Retired runtime state that still exists; rh upgrade lists these files",
      "# Retired runtime state that still exists; rh upgrade lists these files",
    ]);
    const [withCodegraph, without] = sections[0]!.rules.includes(".codegraph/") ? [sections[0]!, sections[1]!] : [sections[1]!, sections[0]!];
    expect(without.rules).not.toContain(".codegraph/");
    expect(withCodegraph.rules).toEqual([...without.rules, ".codegraph/", ".claude/.codegraph-state/"]);
    for (const section of sections) expect(section.bases.length).toBeGreaterThan(0);
  }, 60_000);

  test("a missing or malformed released values file fails closed", () => {
    const dir = tmpWorkspace("released-values-file");
    try {
      const valid = JSON.parse(readFileSync(join(REPO_ROOT, RELEASED_MANAGED_VALUES_PATH), "utf8"));
      const { legacySections: _, ...rulesWithoutSections } = valid.globalRulesBlock;
      const file = join(dir, "values.json");
      const rows: Array<readonly [string | null, string]> = [
        [null, "ENOENT"],
        ["{", "invalid JSON"],
        [JSON.stringify({ ...valid, packageScripts: { ...valid.packageScripts, "check:brain": "repo-harness brain check" } }), "$.packageScripts.check:brain must be an array of strings"],
        [JSON.stringify({ ...valid, rootContext: { ...valid.rootContext, legacySections: { "## Testing": ["bad"] } } }), "$.rootContext.legacySections.## Testing must be an array of sha256 fingerprints"],
        [JSON.stringify({ ...valid, globalRulesBlock: rulesWithoutSections }), "$.globalRulesBlock.legacySections must be an object"],
        [JSON.stringify({ ...valid, fleet: { ...valid.fleet, "claude/explorer.md": ["not-a-sha256"] } }), "$.fleet.claude/explorer.md must be an array of sha256 fingerprints"],
      ];
      for (const [text, error] of rows) {
        rmSync(file, { force: true });
        if (text !== null) writeFileSync(file, text);
        expect(() => readReleasedManagedValues(file)).toThrow(error);
      }
      writeFileSync(file, JSON.stringify(valid));
      expect(readReleasedManagedValues(file).packageScripts["check:brain"]).toEqual(valid.packageScripts["check:brain"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("drift names each missing and unexpected entry", () => {
    const expected = { packageScripts: { "sync:brain": ["repo-harness brain sync"] }, userExcludesBlock: { blocks: ["sha256:a"] } };
    const actual = { packageScripts: { "sync:brain": ["repo-harness brain sync", "custom"] }, userExcludesBlock: { blocks: [] } };
    expect(diffReleasedManagedValues(expected, actual)).toEqual([
      '$.packageScripts.sync:brain: unexpected "custom"',
      '$.userExcludesBlock.blocks: missing "sha256:a"',
    ]);
  });

  /** One commit that holds the given files, read as release v0.38.0. */
  function buildRelease(files: Record<string, string>) {
    const repoRoot = tmpWorkspace("released-managed-values");
    try {
      initGitRepo(repoRoot);
      const writeFile = fileWriter(repoRoot);
      for (const [path, text] of Object.entries(files)) writeFile(path, text);
      commitAll(repoRoot, "release");
      expect(run("git", ["tag", "v0.38.0"], repoRoot).status).toBe(0);
      return buildReleasedManagedValues(repoRoot);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }

  test("a renderer with an unknown source shape fails closed", () => {
    const plan = { [STANDARD_PLAN]: releasedPlan() };
    expect(buildRelease({ ...plan, [PACKAGE_SCRIPTS]: packageScriptsText() }).packageScripts).toEqual({ "check:brain": ["repo-harness brain check"] });
    expect(() => buildRelease(plan)).toThrow("v0.38.0: MANAGED_PACKAGE_SCRIPTS in src/core/adoption/package-scripts.ts not found");
    expect(() => buildRelease({ ...plan, [PACKAGE_SCRIPTS]: packageScriptsText().replace('"repo-harness brain check"', "BRAIN_CHECK") }))
      .toThrow("v0.38.0: MANAGED_PACKAGE_SCRIPTS entry shape");
    expect(() => buildRelease({ [STANDARD_PLAN]: "function addPackageOperation() {\n  return 0;\n}\n" }))
      .toThrow("v0.38.0: unknown addPackageOperation source");
  });

  test("an untagged preparation contributes managed values but cannot authorize root deletion", () => {
    const repo = tmpWorkspace("released-root-proof");
    try {
      initGitRepo(repo);
      const write = fileWriter(repo);
      write(RULES_TEMPLATE, RULES_BASE);
      commitAll(repo, "released");
      expect(run("git", ["tag", "v0.38.0"], repo).status).toBe(0);
      write("package.json", JSON.stringify({ version: "0.45.0" }));
      write("assets/templates/root-context.md", "# Repo Agent Context\n\nDraft only\n\n## Workflow\n- Draft.\n");
      write(RULES_TEMPLATE, "## Candidate\n- Current.\n");
      commitAll(repo, "prepare candidate");
      const built = buildReleasedManagedValues(repo);
      expect(built.releases).toEqual(["v0.38.0", "v0.45.0"]);
      expect(recordedRules(built)).toContain("## Candidate");
      expect(built.rootContext).toEqual({ files: [], preambleLines: [], legacySections: {} });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test("ignores release tags not merged into HEAD and records an untagged prepared HEAD as v<version> (#3830)", () => {
    const repoRoot = tmpWorkspace("released-managed-values-tags");
    const writeFile = fileWriter(repoRoot);
    try {
      initGitRepo(repoRoot);
      writeFile(RULES_TEMPLATE, RULES_BASE);
      commitAll(repoRoot, "v0.38.0");
      expect(run("git", ["tag", "v0.38.0"], repoRoot).status).toBe(0);

      // A newer release tag on another branch must not fail PRs based before that release.
      expect(run("git", ["checkout", "-b", "release-train"], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.1" }));
      commitAll(repoRoot, "v0.38.1");
      expect(run("git", ["tag", "v0.38.1"], repoRoot).status).toBe(0);

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("README.md", "# open PR before v0.38.1\n");
      commitAll(repoRoot, "open PR");
      const openPr = buildReleasedManagedValues(repoRoot);
      expect(openPr.releases).toEqual(["v0.38.0"]);
      expect(recordedRules(openPr)).toEqual(["## first base", "## second base"]);

      // Preparing an untagged release at HEAD records v<version> with values identical to post-tag output.
      expect(run("git", ["checkout", "release-train"], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.2" }));
      changeRules(repoRoot, "first", "bash");
      commitAll(repoRoot, "prepare 0.38.2");
      const prepared = buildReleasedManagedValues(repoRoot);
      expect(prepared.releases).toEqual(["v0.38.0", "v0.38.1", "v0.38.2"]);
      expect(recordedRules(prepared)).toContain("## first bash");

      expect(run("git", ["tag", "v0.38.2"], repoRoot).status).toBe(0);
      const tagged = buildReleasedManagedValues(repoRoot);
      expect(renderReleasedManagedValues(tagged)).toBe(renderReleasedManagedValues(prepared));

      // #3830 P1-1: a feature branch off an untagged prep commit (even one that changes rules and unrelated changelog sections)
      // must keep the pending release bound to the prep commit and stay byte-identical once that prep commit is tagged.
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep 0.38.5.\n\n## [0.38.2]\n\n- Prior.\n");
      commitAll(repoRoot, "prepare 0.38.5");
      const prep0385 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      const prepRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "-b", "feat/post-prep-rule"], repoRoot).status).toBe(0);
      changeRules(repoRoot, "first", "edit");
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep 0.38.5.\n\n## [0.38.2]\n\n- Unrelated note edit.\n");
      commitAll(repoRoot, "feature branch changing a rule off untagged prep 0.38.5");
      const featureOffPrep = buildReleasedManagedValues(repoRoot);
      expect(featureOffPrep.releases).toEqual(["v0.38.0", "v0.38.1", "v0.38.2", "v0.38.5"]);
      expect(recordedRules(featureOffPrep)).not.toContain("## first edit");
      expect(renderReleasedManagedValues(featureOffPrep)).toBe(prepRendered);

      expect(run("git", ["tag", "v0.38.5", prep0385], repoRoot).status).toBe(0);
      const afterTag = buildReleasedManagedValues(repoRoot);
      expect(renderReleasedManagedValues(afterTag)).toBe(prepRendered);

      // #3830 R2 P1-2 & R2 P2: a GitHub PR merge commit M_prep (first parent main at 0.38.5 with a new rule,
      // second parent prep-0.38.6 with stale rules and linked heading ## [0.38.6](...)) resolves M_prep's merged tree
      // and detects rules inherited from main, and a linked-heading amendment also updates the resolved commit.
      expect(run("git", ["checkout", "-b", "prep-0.38.6", prep0385], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.6" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.6](https://example.invalid/releases/v0.38.6) - 2026-12-03\n\n- Prep 0.38.6.\n\n## [0.38.5]\n\n- Prior.\n");
      commitAll(repoRoot, "prepare 0.38.6");

      expect(run("git", ["checkout", "-b", "main-after-0.38.5", prep0385], repoRoot).status).toBe(0);
      changeRules(repoRoot, "first", "prompt");
      commitAll(repoRoot, "main changes a rule before merging prep 0.38.6");

      expect(run("git", ["merge", "--no-ff", "-m", "merge prep 0.38.6 into main", "prep-0.38.6"], repoRoot).status).toBe(0);
      const mergedPrep = buildReleasedManagedValues(repoRoot);
      expect(mergedPrep.releases).toEqual(["v0.38.0", "v0.38.1", "v0.38.2", "v0.38.5", "v0.38.6"]);
      expect(recordedRules(mergedPrep)).toContain("## first prompt");

      changeRules(repoRoot, "first", "session");
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.6](https://example.invalid/releases/v0.38.6) - 2026-12-03\n\n- Amended 0.38.6.\n\n## [0.38.5]\n\n- Prior.\n");
      commitAll(repoRoot, "amend 0.38.6 linked heading");
      const amendedLinked = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(amendedLinked)).toContain("## first session");
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("handles merge direction plus CRLF normalization (#3830)", () => {
    const outer = tmpWorkspace("released-managed-values-merge");
    const repoRoot = join(outer, "repo");
    const writeFile = fileWriter(repoRoot);
    const standardPlanSource = releasedPlan();
    try {
      mkdirSync(repoRoot, { recursive: true });
      initGitRepo(repoRoot);
      writeFile(RULES_TEMPLATE, RULES_BASE);
      commitAll(repoRoot, "v0.38.0");
      expect(run("git", ["tag", "v0.38.0"], repoRoot).status).toBe(0);

      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.4" }));
      writeFile(STANDARD_PLAN, standardPlanSource);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText());
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "v0.38.4");
      expect(run("git", ["tag", "v0.38.4"], repoRoot).status).toBe(0);
      const base0384 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      // (1) P1 pending-ledger-merge-direction (a): prep branch runs git merge main after main updated package-scripts.ts.
      expect(run("git", ["checkout", "-b", "prep-0.38.5", base0384], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "prepare 0.38.5");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:prep-merge": "rh run prep-merge" }));
      commitAll(repoRoot, "main updates MANAGED_PACKAGE_SCRIPTS");
      const main0384Scripts = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      expect(run("git", ["checkout", "prep-0.38.5"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into prep", "main"], repoRoot).status).toBe(0);
      const mergedIntoPrep = buildReleasedManagedValues(repoRoot);
      expect(mergedIntoPrep.packageScripts["check:prep-merge"]).toContain("rh run prep-merge");

      // (2) P2 release-section-normalization: CRLF + trailing blank lines in ## [0.38.5] do not treat a later commit as amending 0.38.5.
      const prepSyncRendered = renderReleasedManagedValues(mergedIntoPrep);
      changeRules(repoRoot, "first", "feat");
      writeFile("docs/CHANGELOG.md", "# Changelog\r\n\r\n## [0.38.5] - 2026-12-03\r\n\r\n- Prep.\r\n\r\n\r\n## [0.38.4]\r\n\r\n- Base.\r\n");
      commitAll(repoRoot, "crlf only changelog plus feature rule");
      expect(renderReleasedManagedValues(buildReleasedManagedValues(repoRoot))).toBe(prepSyncRendered);

      // (3) P1 pending-ledger-merge-direction (b): feature branch created BEFORE prep changes rules and merges main AFTER prep landed on main.
      expect(run("git", ["checkout", "-b", "feat-before-prep", base0384], repoRoot).status).toBe(0);
      changeRules(repoRoot, "first", "feat");
      commitAll(repoRoot, "feature changes a rule before prep merges to main");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Main prep.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "prep 0.38.5 lands on main");
      const mainPrepRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-before-prep"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main with prep into feat", "main"], repoRoot).status).toBe(0);
      const featMergedMain = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(featMergedMain)).not.toContain("## first feat");
      expect(renderReleasedManagedValues(featMergedMain)).toBe(mainPrepRendered);

      // (4) R2 P1 pending-ledger-absorbs-older-feature-pr: CI prospective merge (p1 = main@0.38.5, p2 = un-rebased feature@0.38.4 adding managed script)
      // must keep 0.38.5 bound to main@0.38.5 and must not absorb the feature branch's managed script.
      expect(run("git", ["checkout", "-b", "older-feature-script", main0384Scripts], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({
        "check:prep-merge": "rh run prep-merge",
        "check:feature-only": "rh run feature-only",
      }));
      commitAll(repoRoot, "older feature adds MANAGED_PACKAGE_SCRIPTS entry");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main@0.38.5 + older feature", "older-feature-script"], repoRoot).status).toBe(0);
      const prospectiveFeatureMerge = buildReleasedManagedValues(repoRoot);
      expect(prospectiveFeatureMerge.packageScripts["check:feature-only"]).toBeUndefined();
      expect(renderReleasedManagedValues(prospectiveFeatureMerge)).toBe(mainPrepRendered);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  function setupSameVersionRepo(prefix: string) {
    const repoRoot = tmpWorkspace(prefix);
    const writeFile = fileWriter(repoRoot);
    const standardPlanSource = releasedPlan();
    try {
      initGitRepo(repoRoot);
      writeFile(RULES_TEMPLATE, RULES_BASE);
      commitAll(repoRoot, "v0.38.0");
      expect(run("git", ["tag", "v0.38.0"], repoRoot).status).toBe(0);

      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.4" }));
      writeFile(STANDARD_PLAN, standardPlanSource);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText());
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "v0.38.4");
      expect(run("git", ["tag", "v0.38.4"], repoRoot).status).toBe(0);

      // Untagged 0.38.5 prep lands on main.
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Base checklist.\n");
      commitAll(repoRoot, "prep 0.38.5 on main");
      const prepMain0385 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      return { repoRoot, writeFile, prepMain0385 };
    } catch (error) {
      rmSync(repoRoot, { recursive: true, force: true });
      throw error;
    }
  }

  test("handles same-version merge directions for notes and checklist amendments (#3830)", () => {
    const { repoRoot, writeFile, prepMain0385 } = setupSameVersionRepo("released-managed-values-same-ver-merge");
    try {

      // (A1) Notes-amendment branch merges main (which added a same-version MANAGED_PACKAGE_SCRIPTS entry): integrated tree wins.
      expect(run("git", ["checkout", "-b", "amend-notes-merge", prepMain0385], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      changeRules(repoRoot, "first", "session");
      commitAll(repoRoot, "amend 0.38.5 notes on branch");

      expect(run("git", ["checkout", "-b", "amend-checklist-merge", prepMain0385], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Amended checklist.\n");
      changeRules(repoRoot, "first", "subagent");
      commitAll(repoRoot, "amend 0.38.5 checklist on branch");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:main-same-ver": "rh run main-same-ver" }));
      commitAll(repoRoot, "main adds same-version managed script");
      const mainScriptSha = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      expect(run("git", ["checkout", "amend-notes-merge"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into notes amendment", "main"], repoRoot).status).toBe(0);
      const notesMergeValues = buildReleasedManagedValues(repoRoot);
      expect(notesMergeValues.packageScripts["check:main-same-ver"]).toContain("rh run main-same-ver");
      expect(recordedRules(notesMergeValues)).toContain("## first session");

      // (A2) Checklist-amendment branch merges main: integrated tree wins.
      expect(run("git", ["checkout", "amend-checklist-merge"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into checklist amendment", "main"], repoRoot).status).toBe(0);
      const checklistMergeValues = buildReleasedManagedValues(repoRoot);
      expect(checklistMergeValues.packageScripts["check:main-same-ver"]).toContain("rh run main-same-ver");
      expect(recordedRules(checklistMergeValues)).toContain("## first subagent");

      // (B1) Feature branch off prepMain0385 (adds a feature-only rule, no notes/checklist amend) merges main after main amended notes: follows main.
      expect(run("git", ["checkout", "-b", "feat-merges-main-notes", prepMain0385], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "feat-notes");
      commitAll(repoRoot, "feature branch changes a rule");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      expect(mainScriptSha.length).toBeGreaterThan(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      changeRules(repoRoot, "first", "main-notes");
      commitAll(repoRoot, "main amends 0.38.5 notes");
      const mainNotesSha = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      const mainNotesRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-merges-main-notes"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "feature merges main notes amendment", "main"], repoRoot).status).toBe(0);
      const featNotesValues = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(featNotesValues)).not.toContain("## second feat-notes");
      expect(recordedRules(featNotesValues)).toContain("## first main-notes");
      expect(renderReleasedManagedValues(featNotesValues)).toBe(mainNotesRendered);

      // (B2) Feature branch off mainNotesSha adding a non-conflicting rule change merges main after main amended checklist: follows main.
      expect(run("git", ["checkout", "-b", "feat-merges-main-checklist", mainNotesSha], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "feat-checklist");
      commitAll(repoRoot, "feature branch changes a second rule");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Main amended checklist.\n");
      changeRules(repoRoot, "first", "main-checklist");
      commitAll(repoRoot, "main amends 0.38.5 checklist");
      const mainChecklistRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-merges-main-checklist"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "feature merges main checklist amendment", "main"], repoRoot).status).toBe(0);
      const featChecklistValues = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(featChecklistValues)).not.toContain("## second feat-checklist");
      expect(recordedRules(featChecklistValues)).toContain("## first main-checklist");
      expect(renderReleasedManagedValues(featChecklistValues)).toBe(mainChecklistRendered);

      // Symmetric CI prospective merges (p1 = main, p2 = pr_amendment vs p2 = pr_feature_without_amend).
      expect(run("git", ["checkout", "-b", "ci-notes-amend-pr", mainNotesSha], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main amended notes.\n- PR amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      changeRules(repoRoot, "second", "pr-amend");
      commitAll(repoRoot, "PR amends 0.38.5 notes and a rule");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main + notes amend PR", "ci-notes-amend-pr"], repoRoot).status).toBe(0);
      const ciAmendPrValues = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(ciAmendPrValues)).toContain("## second pr-amend");
      expect(recordedRules(ciAmendPrValues)).toContain("## first main-checklist");

      expect(run("git", ["checkout", "-b", "ci-feature-no-amend", mainNotesSha], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "ci-feat");
      commitAll(repoRoot, "feature PR changes a rule without notes/checklist amendment");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main + unamended feature PR", "ci-feature-no-amend"], repoRoot).status).toBe(0);
      const ciFeaturePrValues = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(ciFeaturePrValues)).not.toContain("## second ci-feat");
      expect(renderReleasedManagedValues(ciFeaturePrValues)).toBe(mainChecklistRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("handles merge-conflict release amendment resolution and unchanged or reverted resolutions (#3830)", () => {
    const { repoRoot, writeFile, prepMain0385 } = setupSameVersionRepo("released-managed-values-merge-conflict");
    try {
      // Branch removes the trailing blank line after the pending section and edits a managed script; normalized notes match prepMain0385.
      expect(run("git", ["checkout", "-b", "conflict-amend-res", prepMain0385], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:merge-resolved": "rh run merge-resolved" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch trims blank line and adds managed script");

      // Sibling branch also trims blank line and adds a feature-only managed script, but resolves conflict to match main.
      expect(run("git", ["checkout", "-b", "conflict-match-main", prepMain0385], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:feature-unchanged": "rh run feat-unchanged" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch trims blank line and adds feature-only script");

      // Reverted-amendment branch edits notes initially alongside a feature-only script, then reverts notes to main during merge.
      expect(run("git", ["checkout", "-b", "reverted-amend-branch", prepMain0385], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:feature-reverted": "rh run feat-reverted" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Temporary branch edit.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch temporarily amends notes alongside feature script");

      // Main adds a bullet to ## [0.38.5] and changes a rule.
      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      const mainChangelog = "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main bullet.\n\n## [0.38.4]\n\n- Base.\n";
      writeFile("docs/CHANGELOG.md", mainChangelog);
      changeRules(repoRoot, "first", "main-conflict");
      commitAll(repoRoot, "main adds 0.38.5 bullet");
      const mainRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      // 1. Merge conflict resolved with revised wording -> integrated tree selected in both local merge and CI prospective merge.
      expect(run("git", ["checkout", "conflict-amend-res"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main resolving with revised bullet", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Merged revised bullet.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge main resolving with revised bullet");
      const localResolvedValues = buildReleasedManagedValues(repoRoot);
      expect(localResolvedValues.packageScripts["check:merge-resolved"]).toContain("rh run merge-resolved");
      expect(recordedRules(localResolvedValues)).toContain("## first main-conflict");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge revised conflict resolution", "conflict-amend-res"], repoRoot).status).toBe(0);
      const ciResolvedValues = buildReleasedManagedValues(repoRoot);
      expect(ciResolvedValues.packageScripts["check:merge-resolved"]).toContain("rh run merge-resolved");
      expect(recordedRules(ciResolvedValues)).toContain("## first main-conflict");

      // 2. Unchanged resolution (even with trailing blank difference) -> follows mainParent in local merge and CI merge.
      expect(run("git", ["checkout", "conflict-match-main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main keeping main bullet", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main bullet.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge main keeping main bullet");
      const localUnchangedValues = buildReleasedManagedValues(repoRoot);
      expect(localUnchangedValues.packageScripts["check:feature-unchanged"]).toBeUndefined();
      expect(renderReleasedManagedValues(localUnchangedValues)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge unchanged resolution", "conflict-match-main"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(buildReleasedManagedValues(repoRoot))).toBe(mainRendered);

      // 3. Reverted prior branch amendment matching mainParent -> follows mainParent in local merge and CI merge.
      expect(run("git", ["checkout", "reverted-amend-branch"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main reverting branch notes edit", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", mainChangelog);
      commitAll(repoRoot, "merge main reverting branch notes edit");
      const localRevertedValues = buildReleasedManagedValues(repoRoot);
      expect(localRevertedValues.packageScripts["check:feature-reverted"]).toBeUndefined();
      expect(renderReleasedManagedValues(localRevertedValues)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge reverted branch", "reverted-amend-branch"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(buildReleasedManagedValues(repoRoot))).toBe(mainRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("handles version-crossing merges with or without merge-commit release amendments (#3830)", () => {
    const { repoRoot, writeFile } = setupSameVersionRepo("released-managed-values-version-crossing-merge");
    try {
      const baseV0384 = run("git", ["rev-parse", "v0.38.4^{commit}"], repoRoot).stdout.trim();
      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile(PACKAGE_SCRIPTS, packageScriptsText({ "check:main-vc": "rh run main-vc" }));
      commitAll(repoRoot, "main adds 0.38.5 managed script");
      expect(run("git", ["update-ref", "refs/remotes/origin/main", run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim()], repoRoot).status).toBe(0);
      const mainRendered = renderReleasedManagedValues(buildReleasedManagedValues(repoRoot));

      // 1. 0.38.4 branch with managed rule change merges untagged 0.38.5 origin/main and amends pending 0.38.5 notes in the merge commit.
      expect(run("git", ["checkout", "-b", "vc-merge-notes-amend", baseV0384], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "vc-notes");
      commitAll(repoRoot, "0.38.4 branch changes a rule");
      expect(run("git", ["merge", "--no-commit", "origin/main"], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Merge-commit notes amendment.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge origin/main and amend 0.38.5 notes");
      for (const prep of [false, true]) {
        if (prep) {
          expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
          expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc notes amend", "vc-merge-notes-amend"], repoRoot).status).toBe(0);
        }
        const values = buildReleasedManagedValues(repoRoot);
        expect(values.packageScripts["check:main-vc"]).toContain("rh run main-vc");
        expect(recordedRules(values)).toContain("## second vc-notes");
      }

      // 2. 0.38.4 branch with managed rule change merges untagged 0.38.5 origin/main and amends 0.38.5 checklist in the merge commit.
      expect(run("git", ["checkout", "-b", "vc-merge-checklist-amend", baseV0384], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "vc-checklist");
      commitAll(repoRoot, "0.38.4 branch changes a rule");
      expect(run("git", ["merge", "--no-commit", "origin/main"], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Merge-commit checklist amendment.\n");
      commitAll(repoRoot, "merge origin/main and amend 0.38.5 checklist");
      for (const prep of [false, true]) {
        if (prep) {
          expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
          expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc checklist amend", "vc-merge-checklist-amend"], repoRoot).status).toBe(0);
        }
        const values = buildReleasedManagedValues(repoRoot);
        expect(values.packageScripts["check:main-vc"]).toContain("rh run main-vc");
        expect(recordedRules(values)).toContain("## second vc-checklist");
      }

      // 3. Unchanged 0.38.4 -> 0.38.5 version-crossing merge follows mainParent and excludes feature-only managed rule edit.
      expect(run("git", ["checkout", "-b", "vc-merge-unchanged", baseV0384], repoRoot).status).toBe(0);
      changeRules(repoRoot, "second", "vc-unchanged");
      commitAll(repoRoot, "0.38.4 branch changes a feature-only rule");
      expect(run("git", ["merge", "--no-ff", "-m", "merge origin/main unchanged", "origin/main"], repoRoot).status).toBe(0);
      const localUnchanged = buildReleasedManagedValues(repoRoot);
      expect(recordedRules(localUnchanged)).not.toContain("## second vc-unchanged");
      expect(renderReleasedManagedValues(localUnchanged)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc unchanged", "vc-merge-unchanged"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(buildReleasedManagedValues(repoRoot))).toBe(mainRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
