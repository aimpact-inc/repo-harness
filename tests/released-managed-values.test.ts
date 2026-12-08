import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import {
  buildReleasedManagedValues,
  diffReleasedManagedValues,
  RELEASED_MANAGED_VALUES_PATH,
  renderReleasedManagedValues,
} from "../scripts/check-released-managed-values";
import { readReleasedManagedValues } from "../src/effects/upgrade/released-values";
import { MANAGED_PACKAGE_SCRIPTS } from "../src/core/adoption/package-scripts";
import { commitAll, initGitRepo, run, tmpWorkspace } from "./helpers/repo-fixture";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("released managed values", () => {
  test("the committed list equals the list rebuilt from the release tags", async () => {
    const built = await buildReleasedManagedValues(REPO_ROOT);
    expect(built.releases[0]).toBe("v0.1.2");
    expect(built.packageScripts["check:context-files"]).toContain("bash .ai/harness/scripts/check-context-files.sh");
    expect(built.packageScripts["check:brain-manifest"]).toContain("repo-harness run check-brain-manifest");
    // The early installer interpolated the hook shim path; the templates wrote the repository hooks.
    expect(built.hookRenderings.entries).toContainEqual({ event: "Stop", block: {}, hook: { command: "bash {{shim}} finalize-handoff.sh", type: "command" } });
    expect(built.fleet["claude/explorer.md"]?.length).toBeGreaterThan(0);
    expect(built.fleet["codex/explorer.toml"]?.length).toBeGreaterThan(0);
    for (const title of ["Sub-agent Delegation", "Peer Harness Collaboration", "Review Trigger Discipline"]) {
      expect(built.globalRulesBlock.legacySections[`## ${title}`]?.length).toBeGreaterThan(0);
    }
    expect(renderReleasedManagedValues(built)).toBe(readFileSync(join(REPO_ROOT, RELEASED_MANAGED_VALUES_PATH), "utf8"));
  }, 180_000);

  test("the extractor reads the writers of the current tree as a release", async () => {
    // v0.32.0 and HEAD render the retired section under different headers.
    const head = await buildReleasedManagedValues(REPO_ROOT, ["v0.32.0", "HEAD"]);
    for (const [key, value] of Object.entries(MANAGED_PACKAGE_SCRIPTS)) expect(head.packageScripts[key]).toContain(value);
    expect(head.projectGitignoreBlock.retiredSections.map((section) => section.header)).toEqual([
      "# Retired runtime state that still exists; repo-harness upgrade lists these files",
      "# Retired runtime state that still exists; rh upgrade lists these files",
    ]);
  }, 60_000);

  test("a release that adds a retired rule under the same header keeps one section per rule list", async () => {
    // v0.39.2 and the #4059 merge commit on main use the same header; #4059 adds the CodeGraph rules.
    // A shared clone tags that fixed commit as a release, so a later change to the retired rules does not change this case.
    const fixture = tmpWorkspace("released-values-retired-rules");
    let sections: Awaited<ReturnType<typeof buildReleasedManagedValues>>["projectGitignoreBlock"]["retiredSections"];
    try {
      rmSync(fixture, { recursive: true, force: true });
      expect(run("git", ["clone", "--quiet", "--shared", "--no-checkout", REPO_ROOT, fixture], REPO_ROOT).status).toBe(0);
      expect(run("git", ["tag", "v9.9.9", "2f244b2e06c59d24a361c46bb9d4540d85d537fd"], fixture).status).toBe(0);
      sections = (await buildReleasedManagedValues(fixture, ["v0.39.2", "v9.9.9"])).projectGitignoreBlock.retiredSections;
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
        [JSON.stringify({ ...valid, globalRulesBlock: rulesWithoutSections }), "$.globalRulesBlock.legacySections must be an object"],
        [JSON.stringify({ ...valid, hookRenderings: { ...valid.hookRenderings, entries: [{ event: "Stop", block: {}, hook: {} }] } }), "$.hookRenderings.entries[0].hook.command must be a string"],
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

  /** One commit that holds the given files, read as `ref`: a release tag of that name, or HEAD. */
  async function buildRelease(files: Record<string, string>, ref = "v0.1.2") {
    const repoRoot = tmpWorkspace("released-managed-values");
    try {
      initGitRepo(repoRoot);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(repoRoot, path, ".."), { recursive: true });
        writeFileSync(join(repoRoot, path), text);
      }
      commitAll(repoRoot, "release");
      expect(run("git", ["tag", "v0.1.2"], repoRoot).status).toBe(0);
      if (ref !== "v0.1.2" && ref !== "HEAD") expect(run("git", ["tag", ref], repoRoot).status).toBe(0);
      return await buildReleasedManagedValues(repoRoot, ref === "v0.1.2" ? undefined : [ref]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }

  test("the bash writers are read up to the last release that has them and must be absent after it", async () => {
    const writers = [
      "pi_factor_factory_gitignore_entries() { printf '%s\\n' .claude/.factor-cache/; }",
      "pi_default_runtime_block() { printf '%s\\n' '# BEGIN: x' \"$1\" '# END: x'; }",
      "pi_ensure_task_sync() {",
      '  pkg.scripts["check:brain"] = "repo-harness brain check";',
      "}",
      "",
    ].join("\n");
    const freeLib = { "scripts/lib/project-init-lib.sh": "pi_install_factor_factory() {\n  return 0\n}\n" };
    // A release with the writers: a renamed or a forwarding library is not where the readers look.
    await expect(buildRelease({ "scripts/lib/scaffold-managed.sh": writers })).rejects.toThrow("v0.1.2: bash renderer driver failed with exit 90");
    await expect(buildRelease({
      "scripts/lib/project-init-lib.sh": '. "$(dirname "${BASH_SOURCE[0]}")/scaffold-managed.sh"\n',
      "scripts/lib/scaffold-managed.sh": writers,
    })).rejects.toThrow("v0.1.2: package script writer in scripts/lib/project-init-lib.sh not found");
    // After the pin and at HEAD the bash renderers do not run.
    for (const ref of ["v0.32.1", "HEAD"]) {
      const free = await buildRelease(freeLib, ref);
      expect(free.packageScripts).toEqual({});
      expect(free.projectGitignoreBlock.blocks).toEqual([]);
    }
    await expect(buildRelease({ ...freeLib, "scripts/lib/scaffold-managed.sh": writers }, "v0.32.1"))
      .rejects.toThrow("v0.32.1: defines a bash writer after v0.32.0 (v0.32.1:scripts/lib/scaffold-managed.sh)");
  });

  test("a renderer with an unknown source shape fails closed", async () => {
    await expect(buildRelease({
      "scripts/lib/project-init-lib.sh": [
        "pi_factor_factory_gitignore_entries() { printf '%s\\n' .claude/.factor-cache/; }",
        "pi_default_runtime_block() { printf '%s\\n%s\\n%s\\n' '# BEGIN: x' \"$1\" '# END: x'; }",
        "pi_ensure_task_sync() {",
        'pkg.scripts["check:brain"] = "repo-harness brain check";',
        "}",
        "",
      ].join("\n"),
      "src/cli/commands/init.ts": [
        'const GLOBAL_RULES_BEGIN = "<!-- BEGIN: repo-harness global-working-rules -->";',
        "function renderGlobalRules(sourceRoot: string): string {",
        "  return sourceRoot;",
        "}",
        "",
      ].join("\n"),
    })).rejects.toThrow("v0.1.2: unknown global rules renderer");
  });

  test("ignores release tags not merged into HEAD and records an untagged prepared HEAD as v<version> (#3830)", async () => {
    const repoRoot = tmpWorkspace("released-managed-values-tags");
    const writeFile = (path: string, text: string) => {
      mkdirSync(join(repoRoot, path, ".."), { recursive: true });
      writeFileSync(join(repoRoot, path), text);
    };
    const baseBashLib = [
      "pi_factor_factory_gitignore_entries() { printf '%s\\n' .claude/.factor-cache/; }",
      "pi_default_runtime_block() { printf '%s\\n%s\\n%s\\n' '# BEGIN: x' \"$1\" '# END: x'; }",
      "pi_ensure_task_sync() {",
      '  pkg.scripts["check:brain"] = "repo-harness brain check";',
      "}",
      "",
    ].join("\n");
    const freeBashLib = "pi_install_factor_factory() {\n  return 0\n}\n";
    const stopHook = { hooks: { Stop: [{ hooks: [{ type: "command", command: "repo-harness-hook Stop --route default" }] }] } };
    const bashHook = {
      hooks: {
        ...stopHook.hooks,
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "repo-harness-hook PreToolUse --route bash" }] }],
      },
    };
    try {
      initGitRepo(repoRoot);
      writeFile("scripts/lib/project-init-lib.sh", baseBashLib);
      commitAll(repoRoot, "v0.1.2");
      expect(run("git", ["tag", "v0.1.2"], repoRoot).status).toBe(0);

      // A newer release tag on another branch must not fail PRs based before that release.
      expect(run("git", ["checkout", "-b", "release-train"], repoRoot).status).toBe(0);
      writeFile("scripts/lib/project-init-lib.sh", freeBashLib);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.33.0" }));
      writeFile("assets/hooks/settings.template.json", JSON.stringify(stopHook));
      commitAll(repoRoot, "v0.33.0");
      expect(run("git", ["tag", "v0.33.0"], repoRoot).status).toBe(0);

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("README.md", "# open PR before v0.33.0\n");
      commitAll(repoRoot, "open PR");
      const openPr = await buildReleasedManagedValues(repoRoot);
      expect(openPr.releases).toEqual(["v0.1.2"]);
      expect(openPr.hookRenderings.entries).toEqual([]);

      // Preparing an untagged release at HEAD records v<version> with values identical to post-tag output.
      expect(run("git", ["checkout", "release-train"], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.33.1" }));
      writeFile("assets/hooks/settings.template.json", JSON.stringify(bashHook));
      commitAll(repoRoot, "prepare 0.33.1");
      const prepared = await buildReleasedManagedValues(repoRoot);
      expect(prepared.releases).toEqual(["v0.1.2", "v0.33.0", "v0.33.1"]);
      expect(prepared.hookRenderings.entries).toContainEqual({
        event: "PreToolUse",
        block: { matcher: "Bash" },
        hook: { command: "repo-harness-hook PreToolUse --route bash", type: "command" },
      });

      expect(run("git", ["tag", "v0.33.1"], repoRoot).status).toBe(0);
      const tagged = await buildReleasedManagedValues(repoRoot);
      expect(renderReleasedManagedValues(tagged)).toBe(renderReleasedManagedValues(prepared));

      // #3830 P1-1: a feature branch off an untagged prep commit (even modifying hooks and unrelated changelog sections)
      // must keep the pending release bound to the prep commit and stay byte-identical once that prep commit is tagged.
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep 0.38.5.\n\n## [0.33.1]\n\n- Prior.\n");
      commitAll(repoRoot, "prepare 0.38.5");
      const prep0385 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      const prepRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "-b", "feat/post-prep-hook"], repoRoot).status).toBe(0);
      const postToolHook = {
        hooks: {
          ...bashHook.hooks,
          PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "repo-harness-hook PostToolUse --route edit" }] }],
        },
      };
      writeFile("assets/hooks/settings.template.json", JSON.stringify(postToolHook));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep 0.38.5.\n\n## [0.33.1]\n\n- Unrelated note edit.\n");
      commitAll(repoRoot, "feature branch modifying hook off untagged prep 0.38.5");
      const featureOffPrep = await buildReleasedManagedValues(repoRoot);
      expect(featureOffPrep.releases).toEqual(["v0.1.2", "v0.33.0", "v0.33.1", "v0.38.5"]);
      expect(featureOffPrep.hookRenderings.entries).not.toContainEqual({
        event: "PostToolUse",
        block: { matcher: "Edit" },
        hook: { command: "repo-harness-hook PostToolUse --route edit", type: "command" },
      });
      expect(renderReleasedManagedValues(featureOffPrep)).toBe(prepRendered);

      expect(run("git", ["tag", "v0.38.5", prep0385], repoRoot).status).toBe(0);
      const afterTag = await buildReleasedManagedValues(repoRoot);
      expect(renderReleasedManagedValues(afterTag)).toBe(prepRendered);

      // #3830 R2 P1-2 & R2 P2: a GitHub PR merge commit M_prep (first parent main at 0.38.5 with a new hook,
      // second parent prep-0.38.6 with stale hooks and linked heading ## [0.38.6](...)) resolves M_prep's merged tree
      // and detects hooks inherited from main, and a linked-heading amendment also updates the resolved commit.
      expect(run("git", ["checkout", "-b", "prep-0.38.6", prep0385], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.6" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.6](https://example.invalid/releases/v0.38.6) - 2026-12-03\n\n- Prep 0.38.6.\n\n## [0.38.5]\n\n- Prior.\n");
      commitAll(repoRoot, "prepare 0.38.6");

      expect(run("git", ["checkout", "-b", "main-after-0.38.5", prep0385], repoRoot).status).toBe(0);
      const userPromptHook = {
        hooks: {
          ...bashHook.hooks,
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "repo-harness-hook UserPromptSubmit --route prompt" }] }],
        },
      };
      writeFile("assets/hooks/settings.template.json", JSON.stringify(userPromptHook));
      commitAll(repoRoot, "main adds UserPromptSubmit hook before merging prep 0.38.6");

      expect(run("git", ["merge", "--no-ff", "-m", "merge prep 0.38.6 into main", "prep-0.38.6"], repoRoot).status).toBe(0);
      const mergedPrep = await buildReleasedManagedValues(repoRoot);
      expect(mergedPrep.releases).toEqual(["v0.1.2", "v0.33.0", "v0.33.1", "v0.38.5", "v0.38.6"]);
      expect(mergedPrep.hookRenderings.entries).toContainEqual({
        event: "UserPromptSubmit",
        block: {},
        hook: { command: "repo-harness-hook UserPromptSubmit --route prompt", type: "command" },
      });

      const sessionStartHook = {
        hooks: {
          ...userPromptHook.hooks,
          SessionStart: [{ hooks: [{ type: "command", command: "repo-harness-hook SessionStart --route session" }] }],
        },
      };
      writeFile("assets/hooks/settings.template.json", JSON.stringify(sessionStartHook));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.6](https://example.invalid/releases/v0.38.6) - 2026-12-03\n\n- Amended 0.38.6.\n\n## [0.38.5]\n\n- Prior.\n");
      commitAll(repoRoot, "amend 0.38.6 linked heading");
      const amendedLinked = await buildReleasedManagedValues(repoRoot);
      expect(amendedLinked.hookRenderings.entries).toContainEqual({
        event: "SessionStart",
        block: {},
        hook: { command: "repo-harness-hook SessionStart --route session", type: "command" },
      });
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("rejects untagged repo-harness.sh installer execution and handles merge direction plus CRLF normalization (#3830)", async () => {
    const outer = tmpWorkspace("released-managed-values-merge");
    const repoRoot = join(outer, "repo");
    const sentinel = join(outer, "executed-installer-sentinel");
    const writeFile = (path: string, text: string) => {
      mkdirSync(join(repoRoot, path, ".."), { recursive: true });
      writeFileSync(join(repoRoot, path), text);
    };
    const baseBashLib = [
      "pi_factor_factory_gitignore_entries() { printf '%s\\n' .claude/.factor-cache/; }",
      "pi_default_runtime_block() { printf '%s\\n%s\\n%s\\n' '# BEGIN: x' \"$1\" '# END: x'; }",
      "pi_ensure_task_sync() {",
      '  pkg.scripts["check:brain"] = "repo-harness brain check";',
      "}",
      "",
    ].join("\n");
    const freeBashLib = "pi_install_factor_factory() {\n  return 0\n}\n";
    const stopHook = { hooks: { Stop: [{ hooks: [{ type: "command", command: "repo-harness-hook Stop --route default" }] }] } };
    const featHook = {
      hooks: {
        ...stopHook.hooks,
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "repo-harness-hook PostToolUse --route feat" }] }],
      },
    };
    const standardPlanSource = readFileSync(join(REPO_ROOT, "src/effects/adoption/standard-plan.ts"), "utf8");
    const packageScriptsText = (extra?: Record<string, string>) => {
      const entries = Object.entries({ "check:brain": "repo-harness brain check", ...extra })
        .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
        .join("\n");
      return `export const MANAGED_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {\n${entries}\n};\n`;
    };
    try {
      mkdirSync(repoRoot, { recursive: true });
      initGitRepo(repoRoot);
      writeFile("scripts/lib/project-init-lib.sh", baseBashLib);
      commitAll(repoRoot, "v0.1.2");
      expect(run("git", ["tag", "v0.1.2"], repoRoot).status).toBe(0);

      writeFile("scripts/lib/project-init-lib.sh", freeBashLib);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.4" }));
      writeFile("src/effects/adoption/standard-plan.ts", standardPlanSource);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText());
      writeFile("assets/hooks/settings.template.json", JSON.stringify(stopHook));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "v0.38.4");
      expect(run("git", ["tag", "v0.38.4"], repoRoot).status).toBe(0);
      const base0384 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      // (1) P1 untagged-legacy-installer-execution: untagged candidate scripts/repo-harness.sh fails closed without executing.
      expect(run("git", ["checkout", "-b", "untrusted-installer", base0384], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Prep.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("scripts/repo-harness.sh", `#!/usr/bin/env bash\ntouch "${sentinel}"\n\nbuild_hooks_json() {\n  touch "${sentinel}"\n  echo "{}"\n}\n`);
      commitAll(repoRoot, "untrusted installer");
      await expect(buildReleasedManagedValues(repoRoot)).rejects.toThrow("untrusted scripts/repo-harness.sh build_hooks_json blob");
      expect(existsSync(sentinel)).toBe(false);

      // (2) P1 pending-ledger-merge-direction (a): prep branch runs git merge main after main updated package-scripts.ts.
      expect(run("git", ["checkout", "-b", "prep-0.38.5", base0384], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Prep.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "prepare 0.38.5");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:prep-merge": "rh run prep-merge" }));
      commitAll(repoRoot, "main updates MANAGED_PACKAGE_SCRIPTS");
      const main0384Scripts = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      expect(run("git", ["checkout", "prep-0.38.5"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into prep", "main"], repoRoot).status).toBe(0);
      const mergedIntoPrep = await buildReleasedManagedValues(repoRoot);
      expect(mergedIntoPrep.packageScripts["check:prep-merge"]).toContain("rh run prep-merge");

      // (3) P2 release-section-normalization: CRLF + trailing blank lines in ## [0.38.5] do not treat a later commit as amending 0.38.5.
      const prepSyncRendered = renderReleasedManagedValues(mergedIntoPrep);
      writeFile("assets/hooks/settings.template.json", JSON.stringify(featHook));
      writeFile("docs/CHANGELOG.md", "# Changelog\r\n\r\n## [0.38.5] - 2026-12-03\r\n\r\n- Prep.\r\n\r\n\r\n## [0.38.4]\r\n\r\n- Base.\r\n");
      commitAll(repoRoot, "crlf only changelog plus feat hook");
      expect(renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot))).toBe(prepSyncRendered);

      // (4) P1 pending-ledger-merge-direction (b): feature branch created BEFORE prep modifies hooks and merges main AFTER prep landed on main.
      expect(run("git", ["checkout", "-b", "feat-before-prep", base0384], repoRoot).status).toBe(0);
      writeFile("assets/hooks/settings.template.json", JSON.stringify(featHook));
      commitAll(repoRoot, "feature changes hook before prep merges to main");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5] - 2026-12-03\n\n- Main prep.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "prep 0.38.5 lands on main");
      const mainPrepRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-before-prep"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main with prep into feat", "main"], repoRoot).status).toBe(0);
      const featMergedMain = await buildReleasedManagedValues(repoRoot);
      expect(featMergedMain.hookRenderings.entries).not.toContainEqual({
        event: "PostToolUse",
        block: { matcher: "Edit" },
        hook: { command: "repo-harness-hook PostToolUse --route feat", type: "command" },
      });
      expect(renderReleasedManagedValues(featMergedMain)).toBe(mainPrepRendered);

      // (5) R2 P1 pending-ledger-absorbs-older-feature-pr: CI prospective merge (p1 = main@0.38.5, p2 = un-rebased feature@0.38.4 adding managed script)
      // must keep 0.38.5 bound to main@0.38.5 and must not absorb the feature branch's managed script.
      expect(run("git", ["checkout", "-b", "older-feature-script", main0384Scripts], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({
        "check:prep-merge": "rh run prep-merge",
        "check:feature-only": "rh run feature-only",
      }));
      commitAll(repoRoot, "older feature adds MANAGED_PACKAGE_SCRIPTS entry");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main@0.38.5 + older feature", "older-feature-script"], repoRoot).status).toBe(0);
      const prospectiveFeatureMerge = await buildReleasedManagedValues(repoRoot);
      expect(prospectiveFeatureMerge.packageScripts["check:feature-only"]).toBeUndefined();
      expect(renderReleasedManagedValues(prospectiveFeatureMerge)).toBe(mainPrepRendered);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  function setupSameVersionRepo(prefix: string) {
    const repoRoot = tmpWorkspace(prefix);
    const writeFile = (path: string, text: string) => {
      mkdirSync(join(repoRoot, path, ".."), { recursive: true });
      writeFileSync(join(repoRoot, path), text);
    };
    const baseBashLib = [
      "pi_factor_factory_gitignore_entries() { printf '%s\\n' .claude/.factor-cache/; }",
      "pi_default_runtime_block() { printf '%s\\n%s\\n%s\\n' '# BEGIN: x' \"$1\" '# END: x'; }",
      "pi_ensure_task_sync() {",
      '  pkg.scripts["check:brain"] = "repo-harness brain check";',
      "}",
      "",
    ].join("\n");
    const freeBashLib = "pi_install_factor_factory() {\n  return 0\n}\n";
    const stopHook = { hooks: { Stop: [{ hooks: [{ type: "command", command: "repo-harness-hook Stop --route default" }] }] } };
    const withEvent = (event: string, route: string, matcher?: string) => ({
      hooks: {
        ...stopHook.hooks,
        [event]: [{ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: `repo-harness-hook ${event} --route ${route}` }] }],
      },
    });
    const standardPlanSource = readFileSync(join(REPO_ROOT, "src/effects/adoption/standard-plan.ts"), "utf8");
    const packageScriptsText = (extra?: Record<string, string>) => {
      const entries = Object.entries({ "check:brain": "repo-harness brain check", ...extra })
        .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
        .join("\n");
      return `export const MANAGED_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {\n${entries}\n};\n`;
    };
    try {
      initGitRepo(repoRoot);
      writeFile("scripts/lib/project-init-lib.sh", baseBashLib);
      commitAll(repoRoot, "v0.1.2");
      expect(run("git", ["tag", "v0.1.2"], repoRoot).status).toBe(0);

      writeFile("scripts/lib/project-init-lib.sh", freeBashLib);
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.4" }));
      writeFile("src/effects/adoption/standard-plan.ts", standardPlanSource);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText());
      writeFile("assets/hooks/settings.template.json", JSON.stringify(stopHook));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "v0.38.4");
      expect(run("git", ["tag", "v0.38.4"], repoRoot).status).toBe(0);

      // Untagged 0.38.5 prep lands on main.
      writeFile("package.json", JSON.stringify({ name: "repo-harness", version: "0.38.5" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Base checklist.\n");
      commitAll(repoRoot, "prep 0.38.5 on main");
      const prepMain0385 = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      return { repoRoot, writeFile, withEvent, packageScriptsText, prepMain0385 };
    } catch (error) {
      rmSync(repoRoot, { recursive: true, force: true });
      throw error;
    }
  }

  test("handles same-version merge directions for notes and checklist amendments (#3830)", async () => {
    const { repoRoot, writeFile, withEvent, packageScriptsText, prepMain0385 } = setupSameVersionRepo("released-managed-values-same-ver-merge");
    try {

      // (A1) Notes-amendment branch merges main (which added a same-version MANAGED_PACKAGE_SCRIPTS entry): integrated tree wins.
      expect(run("git", ["checkout", "-b", "amend-notes-merge", prepMain0385], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("assets/hooks/settings.template.json", JSON.stringify(withEvent("SessionStart", "session")));
      commitAll(repoRoot, "amend 0.38.5 notes on branch");

      expect(run("git", ["checkout", "-b", "amend-checklist-merge", prepMain0385], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Amended checklist.\n");
      writeFile("assets/hooks/settings.template.json", JSON.stringify(withEvent("SubagentStop", "subagent")));
      commitAll(repoRoot, "amend 0.38.5 checklist on branch");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:main-same-ver": "rh run main-same-ver" }));
      commitAll(repoRoot, "main adds same-version managed script");
      const mainScriptSha = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();

      expect(run("git", ["checkout", "amend-notes-merge"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into notes amendment", "main"], repoRoot).status).toBe(0);
      const notesMergeValues = await buildReleasedManagedValues(repoRoot);
      expect(notesMergeValues.packageScripts["check:main-same-ver"]).toContain("rh run main-same-ver");
      expect(notesMergeValues.hookRenderings.entries).toContainEqual({
        event: "SessionStart",
        block: {},
        hook: { command: "repo-harness-hook SessionStart --route session", type: "command" },
      });

      // (A2) Checklist-amendment branch merges main: integrated tree wins.
      expect(run("git", ["checkout", "amend-checklist-merge"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main into checklist amendment", "main"], repoRoot).status).toBe(0);
      const checklistMergeValues = await buildReleasedManagedValues(repoRoot);
      expect(checklistMergeValues.packageScripts["check:main-same-ver"]).toContain("rh run main-same-ver");
      expect(checklistMergeValues.hookRenderings.entries).toContainEqual({
        event: "SubagentStop",
        block: {},
        hook: { command: "repo-harness-hook SubagentStop --route subagent", type: "command" },
      });

      // (B1) Feature branch off prepMain0385 (adds feature-only codex hook, no notes/checklist amend) merges main after main amended notes: follows main.
      expect(run("git", ["checkout", "-b", "feat-merges-main-notes", prepMain0385], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("PermissionRequest", "feat-notes", "Bash")));
      commitAll(repoRoot, "feature branch adds PermissionRequest hook");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      expect(mainScriptSha.length).toBeGreaterThan(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("assets/hooks/settings.template.json", JSON.stringify(withEvent("UserPromptSubmit", "main-notes")));
      commitAll(repoRoot, "main amends 0.38.5 notes");
      const mainNotesSha = run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
      const mainNotesRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-merges-main-notes"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "feature merges main notes amendment", "main"], repoRoot).status).toBe(0);
      const featNotesValues = await buildReleasedManagedValues(repoRoot);
      expect(featNotesValues.hookRenderings.entries).not.toContainEqual({
        event: "PermissionRequest",
        block: { matcher: "Bash" },
        hook: { command: "repo-harness-hook PermissionRequest --route feat-notes", type: "command" },
      });
      expect(featNotesValues.hookRenderings.entries).toContainEqual({
        event: "UserPromptSubmit",
        block: {},
        hook: { command: "repo-harness-hook UserPromptSubmit --route main-notes", type: "command" },
      });
      expect(renderReleasedManagedValues(featNotesValues)).toBe(mainNotesRendered);

      // (B2) Feature branch off mainNotesSha adding a non-conflicting feature hook in codex.hooks.template.json merges main after main amended checklist: follows main.
      expect(run("git", ["checkout", "-b", "feat-merges-main-checklist", mainNotesSha], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("PreCompact", "feat-checklist")));
      commitAll(repoRoot, "feature branch adds codex PreCompact hook");

      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Main amended checklist.\n");
      writeFile("assets/hooks/settings.template.json", JSON.stringify(withEvent("Notification", "main-checklist")));
      commitAll(repoRoot, "main amends 0.38.5 checklist");
      const mainChecklistRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      expect(run("git", ["checkout", "feat-merges-main-checklist"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "feature merges main checklist amendment", "main"], repoRoot).status).toBe(0);
      const featChecklistValues = await buildReleasedManagedValues(repoRoot);
      expect(featChecklistValues.hookRenderings.entries).not.toContainEqual({
        event: "PreCompact",
        block: {},
        hook: { command: "repo-harness-hook PreCompact --route feat-checklist", type: "command" },
      });
      expect(featChecklistValues.hookRenderings.entries).toContainEqual({
        event: "Notification",
        block: {},
        hook: { command: "repo-harness-hook Notification --route main-checklist", type: "command" },
      });
      expect(renderReleasedManagedValues(featChecklistValues)).toBe(mainChecklistRendered);

      // Symmetric CI prospective merges (p1 = main, p2 = pr_amendment vs p2 = pr_feature_without_amend).
      expect(run("git", ["checkout", "-b", "ci-notes-amend-pr", mainNotesSha], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main amended notes.\n- PR amended notes.\n\n## [0.38.4]\n\n- Base.\n");
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("Stop", "pr-amend")));
      commitAll(repoRoot, "PR amends 0.38.5 notes and codex hook");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main + notes amend PR", "ci-notes-amend-pr"], repoRoot).status).toBe(0);
      const ciAmendPrValues = await buildReleasedManagedValues(repoRoot);
      expect(ciAmendPrValues.hookRenderings.entries).toContainEqual({
        event: "Stop",
        block: {},
        hook: { command: "repo-harness-hook Stop --route pr-amend", type: "command" },
      });
      expect(ciAmendPrValues.hookRenderings.entries).toContainEqual({
        event: "Notification",
        block: {},
        hook: { command: "repo-harness-hook Notification --route main-checklist", type: "command" },
      });

      expect(run("git", ["checkout", "-b", "ci-feature-no-amend", mainNotesSha], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("PreToolUse", "ci-feat", "Bash")));
      commitAll(repoRoot, "feature PR adds codex hook without notes/checklist amendment");

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge main + unamended feature PR", "ci-feature-no-amend"], repoRoot).status).toBe(0);
      const ciFeaturePrValues = await buildReleasedManagedValues(repoRoot);
      expect(ciFeaturePrValues.hookRenderings.entries).not.toContainEqual({
        event: "PreToolUse",
        block: { matcher: "Bash" },
        hook: { command: "repo-harness-hook PreToolUse --route ci-feat", type: "command" },
      });
      expect(renderReleasedManagedValues(ciFeaturePrValues)).toBe(mainChecklistRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("handles merge-conflict release amendment resolution and unchanged or reverted resolutions (#3830)", async () => {
    const { repoRoot, writeFile, withEvent, packageScriptsText, prepMain0385 } = setupSameVersionRepo("released-managed-values-merge-conflict");
    try {
      // Branch removes the trailing blank line after the pending section and edits a managed script; normalized notes match prepMain0385.
      expect(run("git", ["checkout", "-b", "conflict-amend-res", prepMain0385], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:merge-resolved": "rh run merge-resolved" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch trims blank line and adds managed script");

      // Sibling branch also trims blank line and adds a feature-only managed script, but resolves conflict to match main.
      expect(run("git", ["checkout", "-b", "conflict-match-main", prepMain0385], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:feature-unchanged": "rh run feat-unchanged" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch trims blank line and adds feature-only script");

      // Reverted-amendment branch edits notes initially alongside a feature-only script, then reverts notes to main during merge.
      expect(run("git", ["checkout", "-b", "reverted-amend-branch", prepMain0385], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:feature-reverted": "rh run feat-reverted" }));
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Temporary branch edit.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "branch temporarily amends notes alongside feature script");

      // Main adds a bullet to ## [0.38.5] and updates hooks.
      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      const mainChangelog = "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main bullet.\n\n## [0.38.4]\n\n- Base.\n";
      writeFile("docs/CHANGELOG.md", mainChangelog);
      writeFile("assets/hooks/settings.template.json", JSON.stringify(withEvent("UserPromptSubmit", "main-conflict")));
      commitAll(repoRoot, "main adds 0.38.5 bullet");
      const mainRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      // 1. Merge conflict resolved with revised wording -> integrated tree selected in both local merge and CI prospective merge.
      expect(run("git", ["checkout", "conflict-amend-res"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main resolving with revised bullet", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Merged revised bullet.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge main resolving with revised bullet");
      const localResolvedValues = await buildReleasedManagedValues(repoRoot);
      expect(localResolvedValues.packageScripts["check:merge-resolved"]).toContain("rh run merge-resolved");
      expect(localResolvedValues.hookRenderings.entries).toContainEqual({
        event: "UserPromptSubmit",
        block: {},
        hook: { command: "repo-harness-hook UserPromptSubmit --route main-conflict", type: "command" },
      });

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge revised conflict resolution", "conflict-amend-res"], repoRoot).status).toBe(0);
      const ciResolvedValues = await buildReleasedManagedValues(repoRoot);
      expect(ciResolvedValues.packageScripts["check:merge-resolved"]).toContain("rh run merge-resolved");
      expect(ciResolvedValues.hookRenderings.entries).toContainEqual({
        event: "UserPromptSubmit",
        block: {},
        hook: { command: "repo-harness-hook UserPromptSubmit --route main-conflict", type: "command" },
      });

      // 2. Unchanged resolution (even with trailing blank difference) -> follows mainParent in local merge and CI merge.
      expect(run("git", ["checkout", "conflict-match-main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main keeping main bullet", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Main bullet.\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge main keeping main bullet");
      const localUnchangedValues = await buildReleasedManagedValues(repoRoot);
      expect(localUnchangedValues.packageScripts["check:feature-unchanged"]).toBeUndefined();
      expect(renderReleasedManagedValues(localUnchangedValues)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge unchanged resolution", "conflict-match-main"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot))).toBe(mainRendered);

      // 3. Reverted prior branch amendment matching mainParent -> follows mainParent in local merge and CI merge.
      expect(run("git", ["checkout", "reverted-amend-branch"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "merge main reverting branch notes edit", "main"], repoRoot).status).not.toBe(0);
      writeFile("docs/CHANGELOG.md", mainChangelog);
      commitAll(repoRoot, "merge main reverting branch notes edit");
      const localRevertedValues = await buildReleasedManagedValues(repoRoot);
      expect(localRevertedValues.packageScripts["check:feature-reverted"]).toBeUndefined();
      expect(renderReleasedManagedValues(localRevertedValues)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci merge reverted branch", "reverted-amend-branch"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot))).toBe(mainRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("handles version-crossing merges with or without merge-commit release amendments (#3830)", async () => {
    const { repoRoot, writeFile, withEvent, packageScriptsText } = setupSameVersionRepo("released-managed-values-version-crossing-merge");
    try {
      const baseV0384 = run("git", ["rev-parse", "v0.38.4^{commit}"], repoRoot).stdout.trim();
      expect(run("git", ["checkout", "main"], repoRoot).status).toBe(0);
      writeFile("src/core/adoption/package-scripts.ts", packageScriptsText({ "check:main-vc": "rh run main-vc" }));
      commitAll(repoRoot, "main adds 0.38.5 managed script");
      expect(run("git", ["update-ref", "refs/remotes/origin/main", run("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim()], repoRoot).status).toBe(0);
      const mainRendered = renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot));

      // 1. 0.38.4 branch with managed hook change merges untagged 0.38.5 origin/main and amends pending 0.38.5 notes in the merge commit.
      expect(run("git", ["checkout", "-b", "vc-merge-notes-amend", baseV0384], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("Notification", "vc-notes")));
      commitAll(repoRoot, "0.38.4 branch adds codex Notification hook");
      expect(run("git", ["merge", "--no-commit", "origin/main"], repoRoot).status).toBe(0);
      writeFile("docs/CHANGELOG.md", "# Changelog\n\n## [0.38.5]\n\n- Base prep.\n- Merge-commit notes amendment.\n\n## [0.38.4]\n\n- Base.\n");
      commitAll(repoRoot, "merge origin/main and amend 0.38.5 notes");
      for (const prep of [false, true]) {
        if (prep) {
          expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
          expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc notes amend", "vc-merge-notes-amend"], repoRoot).status).toBe(0);
        }
        const values = await buildReleasedManagedValues(repoRoot);
        expect(values.packageScripts["check:main-vc"]).toContain("rh run main-vc");
        expect(values.hookRenderings.entries).toContainEqual({
          event: "Notification",
          block: {},
          hook: { command: "repo-harness-hook Notification --route vc-notes", type: "command" },
        });
      }

      // 2. 0.38.4 branch with managed hook change merges untagged 0.38.5 origin/main and amends 0.38.5 checklist in the merge commit.
      expect(run("git", ["checkout", "-b", "vc-merge-checklist-amend", baseV0384], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("SubagentStop", "vc-checklist")));
      commitAll(repoRoot, "0.38.4 branch adds codex SubagentStop hook");
      expect(run("git", ["merge", "--no-commit", "origin/main"], repoRoot).status).toBe(0);
      writeFile("deploy/release-checklists/261203-repo-harness-0.38.5.md", "# 0.38.5\n\n- Merge-commit checklist amendment.\n");
      commitAll(repoRoot, "merge origin/main and amend 0.38.5 checklist");
      for (const prep of [false, true]) {
        if (prep) {
          expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
          expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc checklist amend", "vc-merge-checklist-amend"], repoRoot).status).toBe(0);
        }
        const values = await buildReleasedManagedValues(repoRoot);
        expect(values.packageScripts["check:main-vc"]).toContain("rh run main-vc");
        expect(values.hookRenderings.entries).toContainEqual({
          event: "SubagentStop",
          block: {},
          hook: { command: "repo-harness-hook SubagentStop --route vc-checklist", type: "command" },
        });
      }

      // 3. Unchanged 0.38.4 -> 0.38.5 version-crossing merge follows mainParent and excludes feature-only managed hook edit.
      expect(run("git", ["checkout", "-b", "vc-merge-unchanged", baseV0384], repoRoot).status).toBe(0);
      writeFile("assets/hooks/codex.hooks.template.json", JSON.stringify(withEvent("PermissionRequest", "vc-unchanged")));
      commitAll(repoRoot, "0.38.4 branch adds feature-only PermissionRequest hook");
      expect(run("git", ["merge", "--no-ff", "-m", "merge origin/main unchanged", "origin/main"], repoRoot).status).toBe(0);
      const localUnchanged = await buildReleasedManagedValues(repoRoot);
      expect(localUnchanged.hookRenderings.entries).not.toContainEqual({
        event: "PermissionRequest",
        block: {},
        hook: { command: "repo-harness-hook PermissionRequest --route vc-unchanged", type: "command" },
      });
      expect(renderReleasedManagedValues(localUnchanged)).toBe(mainRendered);

      expect(run("git", ["checkout", "--detach", "origin/main"], repoRoot).status).toBe(0);
      expect(run("git", ["merge", "--no-ff", "-m", "ci prospective merge vc unchanged", "vc-merge-unchanged"], repoRoot).status).toBe(0);
      expect(renderReleasedManagedValues(await buildReleasedManagedValues(repoRoot))).toBe(mainRendered);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
