import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  GITIGNORE_MANAGED_BLOCK_CONTENT,
  gitignoreManagedBlockOperation,
  ignoreBlockProof,
  RUNTIME_STATE_IGNORE_CONTENT,
  RUNTIME_STATE_IGNORE_MARKER,
  removeRuntimeStateIgnoreBlock,
  runtimeStateIgnoreOperation,
  userExcludesFilePath,
} from "../../src/effects/adoption/gitignore-plan";
import { upsertManagedBlock } from "../../src/core/adoption/managed-block";
import { RETIRED_RUNTIME_IGNORE_RULES } from "../../src/effects/upgrade/legacy-inventory";
import { RELEASED_PROJECT } from "../helpers/upgrade-fixtures";

describe("gitignore managed block .repo-harness rule", () => {
  test("a relocated package reads the asset and a missing asset cannot write a fallback", () => {
    const root = join(import.meta.dir, "../..");
    const cwd = mkdtempSync(join(tmpdir(), "gitignore-package-"));
    try {
      // The TypeScript reader imports the upgrade inventory, so the relocated package carries src/ and assets/ whole, and package.json.
      for (const path of ["src", "assets", "package.json"]) cpSync(join(root, path), join(cwd, path), { recursive: true });
      const emitted = spawnSync(process.execPath, ["-e", 'import { GITIGNORE_MANAGED_BLOCK_CONTENT } from "./src/effects/adoption/gitignore-plan.ts"; process.stdout.write(GITIGNORE_MANAGED_BLOCK_CONTENT)'], { cwd, encoding: "utf8" });
      expect(emitted.status).toBe(0);
      expect(emitted.stdout).toBe(GITIGNORE_MANAGED_BLOCK_CONTENT);
      rmSync(join(cwd, "assets/templates/runtime.gitignore"));
      const missing = spawnSync(process.execPath, ["-e", 'import "./src/effects/adoption/gitignore-plan.ts"'], { cwd, encoding: "utf8" });
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain("runtime.gitignore");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  test("init appends the block after user entries and a reapply changes nothing", () => {
    const operation = gitignoreManagedBlockOperation("planned", "custom-local/");
    const first = upsertManagedBlock("# user rules\nprivate-notes/\n", operation, ignoreBlockProof(operation));
    expect(first.ok).toBe(true);
    const output = first.content!;
    expect(output.startsWith("# user rules\nprivate-notes/\n")).toBe(true);
    const body = output.split("# BEGIN: repo-harness generated-runtime\n")[1]!.split("# END: repo-harness generated-runtime")[0]!.trimEnd();
    expect(body).toBe(`${GITIGNORE_MANAGED_BLOCK_CONTENT}\n\ncustom-local/`);
    expect(upsertManagedBlock(output, operation, ignoreBlockProof(operation))).toMatchObject({ ok: true, changed: false, content: output });
    const crlfOperation = { ...operation, content: operation.content.replaceAll("\n", "\r\n") };
    const fromCrlf = upsertManagedBlock("", crlfOperation, ignoreBlockProof(operation));
    expect(fromCrlf.ok).toBe(true);
    expect(fromCrlf.content).not.toContain("\r\n");
    expect(upsertManagedBlock(fromCrlf.content!, crlfOperation, ignoreBlockProof(operation))).toMatchObject({ ok: true, changed: false });
  });
  test("init replaces a released block and identifies an edited legacy-marker block for recovery", () => {
    const operation = gitignoreManagedBlockOperation("planned");
    const ensure = (text: string) => upsertManagedBlock(text, operation, ignoreBlockProof(operation));
    const current = `# BEGIN: repo-harness generated-runtime\n${GITIGNORE_MANAGED_BLOCK_CONTENT}\n# END: repo-harness generated-runtime`;
    const edited = "before/\n# BEGIN: claude-runtime-temp (managed by repo-harness)\nstale-entry/\n# END: claude-runtime-temp\nafter/\n";
    expect(ensure(edited)).toMatchObject({ ok: true, changed: true, editedBlock: expect.stringContaining("stale-entry/"), content: `before/\n${current}\nafter/\n` });

    // A released v0.38.0 block with a retired-rule section, in a CRLF file, is replaced and keeps CRLF.
    const retiredSection = ["", "# Retired runtime state that still exists; rh upgrade lists these files", ".claude/.session-id", "tasks/current.md"];
    const end = "\n# END: repo-harness generated-runtime";
    const releasedRetired = RELEASED_PROJECT[".gitignore"]!.trimEnd().replace(end, `\n${retiredSection.join("\n")}${end}`);
    expect(ensure(`before/\n${releasedRetired}\nafter/\n`.replaceAll("\n", "\r\n")))
      .toMatchObject({ ok: true, changed: true, content: `before/\n${current}\nafter/\n`.replaceAll("\n", "\r\n") });
  });

  test("init refuses an unterminated block without dropping user lines", () => {
    const operation = gitignoreManagedBlockOperation("planned");
    const original = "before/\n# BEGIN: repo-harness generated-runtime\nstale-entry/\nuser-after/\n";
    expect(upsertManagedBlock(original, operation, ignoreBlockProof(operation)))
      .toMatchObject({ ok: false, changed: false, error: "managed block is missing end marker: # END: repo-harness generated-runtime" });
  });

  test("missing, repeated, reversed and mixed ignore markers cannot select a range", () => {
    const operation = gitignoreManagedBlockOperation("planned");
    const begin = `# BEGIN: ${operation.marker}`, end = `# END: ${operation.marker}`;
    const legacy = operation.legacyMarkers![0]!;
    for (const lines of [[end], [end, begin], [begin, begin, end], [begin, end, end], [begin, end, legacy.begin, legacy.end], [begin, end + " notes"]]) {
      expect(upsertManagedBlock(lines.join("\n"), operation, ignoreBlockProof(operation))).toMatchObject({ ok: false, changed: false });
    }
  });

  test("tracked and runtime-state blocks together ignore every repo-local runtime path the CLI writes", () => {
    const cwd = mkdtempSync(join(tmpdir(), "gitignore-runtime-paths-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd }).status).toBe(0);
      writeFileSync(join(cwd, ".gitignore"), `${GITIGNORE_MANAGED_BLOCK_CONTENT}\n${RUNTIME_STATE_IGNORE_CONTENT}\n`);
      const runtimePaths = [
        ".ai/harness/chatgpt/oracle-home/Default/Cookies", // oracle-provider.ts resolveOracleHomeDir
        ".ai/harness/chatgpt/delegations/stamp-slug/bundle/brief.md", // repo-harness-chatgpt delegate skill
        ".ai/harness/chatgpt/sessions/session-id/meta.json", // chatgpt-browser session-store.ts
        ".ai/harness/handoff/gptpro/gptpro-stamp-slug.md", // repo-harness-chatgpt delegate skill
        ".ai/harness/mcp/metrics.jsonl", // mcp metrics log
        ".ai/harness/backups/fs-transaction/entry", // fs-transaction.ts BACKUP_ROOT
        ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json.tmp-123-456", // archctx atomic decision write temp
        ".archcontext/refactor-decisions/private.env", // unrelated local secret must stay ignored (I1)
        ".archcontext/refactor-decisions/local-plan.md", // unrelated local note must stay ignored
        ".archcontext/refactor-decisions/notes.json", // non-canonical JSON must stay ignored
        ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json~", // editor backup must stay ignored
        ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json.bak", // backup must stay ignored
        ".archcontext/refactor-decisions/recommendation.0123456789abcdeg.json", // non-hex is non-canonical
        ".archcontext/refactor-decisions/recommendation.0123456789abcde.json", // wrong length is non-canonical
        ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json/private.env", // canonical-named dir cannot expose children (I1)
        ".claude/worktrees/task/README.md", // Claude Code task worktrees
      ];
      // Verify BOTH distributed runtime.gitignore and root .gitignore enforce the same canonical allowlist.
      for (const ignoreContent of [
        `${GITIGNORE_MANAGED_BLOCK_CONTENT}\n${RUNTIME_STATE_IGNORE_CONTENT}\n`,
        readFileSync(join(import.meta.dir, "../../.gitignore"), "utf8"),
      ]) {
        writeFileSync(join(cwd, ".gitignore"), ignoreContent);
        const result = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], { cwd, encoding: "utf8", input: `${runtimePaths.join("\n")}\n` });
        expect(result.stdout.trimEnd().split("\n")).toEqual(runtimePaths);
        for (const ignoreCase of ["false", "true"]) {
          const canonicalDir = spawnSync("git", ["-c", `core.ignorecase=${ignoreCase}`, "check-ignore", "-q", "--no-index", ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json/"], { cwd });
          expect(canonicalDir.status).toBe(0);
          const trackedDecision = spawnSync("git", ["-c", `core.ignorecase=${ignoreCase}`, "check-ignore", "-q", "--no-index", ".archcontext/refactor-decisions/recommendation.0123456789abcdef.json"], { cwd });
          expect(trackedDecision.status).toBe(1);
          const expectedVariantIgnore = ignoreCase === "true" ? 1 : 0;
          for (const variant of [
            ".archcontext/refactor-decisions/recommendation.0123456789ABCDEF.json",
            ".archcontext/refactor-decisions/recommendation.0123456789abcdef.JSON",
          ]) {
            const variantStatus = spawnSync("git", ["-c", `core.ignorecase=${ignoreCase}`, "check-ignore", "-q", "--no-index", variant], { cwd });
            expect(variantStatus.status).toBe(expectedVariantIgnore);
            const nestedSecretStatus = spawnSync("git", ["-c", `core.ignorecase=${ignoreCase}`, "check-ignore", "-q", "--no-index", `${variant}/private.env`], { cwd });
            expect(nestedSecretStatus.status).toBe(0);
          }
        }
      }
      // Also confirm `git status --porcelain` and `git add -A --dry-run` expose only canonical decision files and hide directory-bypass secrets.
      mkdirSync(join(cwd, ".archcontext", "refactor-decisions", "recommendation.fedcba9876543210.json"), { recursive: true });
      writeFileSync(join(cwd, ".archcontext", "refactor-decisions", "recommendation.fedcba9876543210.json", "private.env"), "SECRET=1\n");
      for (const name of ["private.env", "local-plan.md", "notes.json", "recommendation.0123456789abcdef.json~", "recommendation.0123456789abcdef.json.bak", "recommendation.0123456789abcdef.json.tmp-1-2", "recommendation.0123456789abcdef.json"]) {
        writeFileSync(join(cwd, ".archcontext", "refactor-decisions", name), "x\n");
      }
      const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", ".archcontext/refactor-decisions"], { cwd, encoding: "utf8" });
      expect(status.stdout.trim()).toBe("?? .archcontext/refactor-decisions/recommendation.0123456789abcdef.json");
      const addDryRun = spawnSync("git", ["add", "-A", "--dry-run"], { cwd, encoding: "utf8" });
      expect(addDryRun.status).toBe(0);
      expect(addDryRun.stdout).not.toContain("private.env");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("managed block content ignores the whole .repo-harness directory", () => {
    const lines = GITIGNORE_MANAGED_BLOCK_CONTENT.split("\n");
    expect(lines).toContain(".repo-harness/");
  });

  test("managed block no longer ignores retired plan, task, and CodeGraph runtime paths", () => {
    const lines = GITIGNORE_MANAGED_BLOCK_CONTENT.split("\n");
    for (const retired of [
      "tasks/current.md",
      "tasks/.current.md.tmp.*",
      ".ai/harness/active-plan",
      ".ai/harness/sprint/",
      ".claude/.active-plan",
      ".claude/.plan-state/",
      ".codegraph/",
      ".claude/.codegraph-state/",
    ]) expect(lines).not.toContain(retired);
  });

  test("managed block content no longer carries per-file .repo-harness entries", () => {
    const lines = GITIGNORE_MANAGED_BLOCK_CONTENT.split("\n");
    const perFile = lines.filter((line) => line.startsWith(".repo-harness/") && line !== ".repo-harness/");
    expect(perFile).toEqual([]);
    expect(GITIGNORE_MANAGED_BLOCK_CONTENT).not.toContain(".repo-harness/chatgpt-browser.local.json");
    expect(GITIGNORE_MANAGED_BLOCK_CONTENT).not.toContain(".repo-harness/chatgpt-browser.tokens.json");
  });

  test("the planned tracked block holds no rule of the runtime-state set", () => {
    const tracked = new Set(gitignoreManagedBlockOperation("planned").content.split("\n"));
    const moved = RUNTIME_STATE_IGNORE_CONTENT.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(moved).toContain(".ai/harness/events.jsonl");
    expect(moved.filter((rule) => tracked.has(rule))).toEqual([]);
    // The inventory reads this list; the template must ignore the same files.
    expect(RETIRED_RUNTIME_IGNORE_RULES.filter((rule) => !moved.includes(rule))).toEqual([]);
  });

  test("removing a block between user lines leaves one blank line, and flags edited content for recovery", () => {
    const block = `# BEGIN: ${RUNTIME_STATE_IGNORE_MARKER}\n${RUNTIME_STATE_IGNORE_CONTENT}\n# END: ${RUNTIME_STATE_IGNORE_MARKER}\n`;
    expect(removeRuntimeStateIgnoreBlock(`# user\n*.orig\n\n${block}\nuser-tail/\n`)).toEqual({ status: "removed", content: "# user\n*.orig\n\nuser-tail/\n" });
    expect(removeRuntimeStateIgnoreBlock(`# user\n${block.replace("\n# END:", "\nscratch-*/\n# END:")}`)).toEqual({
      status: "removed", content: "# user\n", editedBlock: expect.stringContaining("scratch-*/"),
    });
  });

  test("the emitted operation carries the directory-level rule", () => {
    const operation = gitignoreManagedBlockOperation("planned");
    expect(operation.path).toBe(".gitignore");
    expect(operation.content.split("\n")).toContain(".repo-harness/");
    expect(operation.content).not.toContain(".repo-harness/chatgpt-browser.tokens.json");
  });

  test("only the supported exact 0.46 project block proves ownership; retired subsets and edits do not", () => {
    const header = "# Retired runtime state that still exists; rh upgrade lists these files";
    const project = (...lines: string[]) => ["# BEGIN: repo-harness generated-runtime", GITIGNORE_MANAGED_BLOCK_CONTENT, ...lines, "# END: repo-harness generated-runtime"].join("\n");
    const proof = ignoreBlockProof(gitignoreManagedBlockOperation("planned"));
    expect(proof(project())).toBe(true);
    // A historical subset is not a released 0.46 block, even at its old valid position.
    expect(proof(project("", header, ".claude/.session-id", "tasks/current.md"))).toBe(false);
    expect(proof(RELEASED_PROJECT[".gitignore"]!.trimEnd())).toBe(false);
    expect(proof(project("", "custom-local/", "", header, "tasks/current.md"))).toBe(false);
    expect(proof(project("", header))).toBe(false);
    expect(proof(project("", header, "tasks/current.md", "my-rule/"))).toBe(false);
    expect(proof(project("my-rule/"))).toBe(false);

    // The user excludes renderer has no retired section, so an injected one is an edit.
    const excludes = runtimeStateIgnoreOperation("/home/user/.config/git/ignore");
    const injected = [`# BEGIN: ${RUNTIME_STATE_IGNORE_MARKER}`, RUNTIME_STATE_IGNORE_CONTENT, "", header, "tasks/current.md", `# END: ${RUNTIME_STATE_IGNORE_MARKER}`].join("\n");
    expect(ignoreBlockProof(excludes)(injected)).toBe(false);
    expect(upsertManagedBlock(`${injected}\n`, excludes, ignoreBlockProof(excludes))).toMatchObject({ changed: true, editedBlock: injected });
  });

  test("extra content is appended without disturbing the directory rule", () => {
    const operation = gitignoreManagedBlockOperation("planned", "custom-local/\n");
    expect(operation.content.split("\n")).toContain(".repo-harness/");
    expect(operation.content).toContain("custom-local/");
  });

  test("the user-level excludes lookup follows an include section of the global Git config", () => {
    const home = mkdtempSync(join(tmpdir(), "gitignore-include-"));
    const shared = join(home, "shared-ignore");
    try {
      writeFileSync(join(home, ".gitconfig"), "[include]\n\tpath = extra.cfg\n");
      writeFileSync(join(home, "extra.cfg"), `[core]\n\texcludesFile = ${shared}\n`);
      expect(userExcludesFilePath({ HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), GIT_CONFIG_NOSYSTEM: "1" })).toEqual({ ok: true, path: shared });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
