import { describe, expect, open, test } from "nsh/test";
import { TOOL_CATALOG } from "../contracts/src/core/tools/catalog";
import type { WorktreeView } from "../contracts/src/core/public-projections/worktrees";
import { cleanupCommand, formatBytes, selectionDigest } from "./worktrees/worktrees-api";

describe("worktrees API helpers", () => {
  test("computes SHA-256 selection digest and CLI clean command cleanly", () => {
    const sampleRow: WorktreeView = {
      id: "wt_" + "a".repeat(64),
      repository_id: "repo_0123456789abcdef",
      directory: "wt-green-merged",
      branch: "feat/merged-ok",
      source: "contract",
      judgment: "green",
      reasons: [],
      size_bytes: 2 * 1024 * 1024,
      size_observed_at: "2026-12-04T10:00:00.000Z",
      process_count: 0,
      dirty_files: 0,
      ignored_entries: 0,
      unpushed_commits: 0,
      merge: "ancestor",
      record: null,
    };

    const digest = selectionDigest([sampleRow]);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(cleanupCommand(sampleRow.id, digest)).toBe(
      `rh worktrees clean --ids ${sampleRow.id} --expected-digest ${digest}`,
    );
    expect(formatBytes(3.3 * 1024 * 1024 * 1024)).toBe("3.3 GB");
  });
});

describe("Batch 3A workspaces headless UI", () => {
  test("ToolsPage filters catalog and opens/closes detail drawer", async () => {
    const app = await open("../test-entries/Batch3AEntry.tsx");
    const firstTool = TOOL_CATALOG.tools[0]!;
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows(`id:tool-row-${firstTool.id}`)).toBe(true);

    await app.type("id:tools-search", firstTool.name);
    expect(app.shows(`id:tool-row-${firstTool.id}`)).toBe(true);

    await app.press(`id:tool-row-${firstTool.id}`);
    expect(app.shows("id:drawer-close")).toBe(true);
    expect(app.texts()).toContain(firstTool.author);
    expect(app.texts()).toContain("Open the upstream README");

    await app.press("id:drawer-close");
    expect(app.shows("id:drawer-close")).toBe(false);
  });

  test("HomePage reactively transitions from error empty state to ready KPIs", async () => {
    const app = await open("../test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home");
    expect(app.shows("id:home-page")).toBe(true);
    expect(app.texts()).toContain("The operator service is not running");

    await app.press("id:toggle-home-state");
    expect(app.texts()).toContain("PR #101 is ready to merge");
    expect(app.texts()).toContain("Building worktree UI");
  });

  test("WorktreesPage renders green/yellow/red badges, Open controls, and AlertDialog cancel flow", async () => {
    const app = await open("../test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-worktrees");
    expect(app.shows("id:worktrees-page")).toBe(true);
    expect(app.texts()).toContain("wt-green-merged");
    expect(app.texts()).toContain("wt-yellow-dirty");
    expect(app.texts()).toContain("main-checkout");

    const greenId = "wt_" + "a".repeat(64);
    expect(app.shows(`id:open-worktree-terminal-${greenId}`)).toBe(true);
    expect(app.shows(`id:open-worktree-editor-${greenId}`)).toBe(true);
    expect(app.shows("id:clean-worktrees-button")).toBe(true);

    // Cancel AlertDialog confirms destructive prompt is wired without leaving idle error.
    app.onDialog(() => "Cancel");
    await app.press("id:clean-worktrees-button");
    expect(app.dialogs().length).toBe(1);
    expect(app.dialogs()[0]?.buttons).toContain("Clean 1 selected");
  });

  test("RepositoriesPage, TestsPage reactive switching, and SystemPage render cleanly", async () => {
    const app = await open("../test-entries/Batch3AEntry.tsx");

    await app.press("id:switch-repositories");
    expect(app.shows("id:repositories-page")).toBe(true);
    expect(app.texts()).toContain("repo-harness");
    expect(app.texts()).toContain("aimpact-inc/repo-harness");

    await app.press("id:switch-tests");
    expect(app.shows("id:tests-page")).toBe(true);
    expect(app.texts()).toContain("tests/unit/operator.test.ts");

    await app.press("id:toggle-tests-state");
    expect(app.texts()).toContain("No completed daily CI run");

    await app.press("id:switch-system");
    expect(app.shows("id:system-page")).toBe(true);
    expect(app.texts()).toContain("0.38.4");
    expect(app.texts()).toContain("Notify relay");
  });
});
