import { describe, expect, open, test } from "nsh/test";
import { taskEdges } from "./features/board/TaskMap";
import { DESIGN_TOKENS } from "./theme/tokens";
import {
  DEFAULT_LOCATION,
  parseWorkspaceLocation,
  WORKSPACES,
  workspaceHash,
} from "./api/location";
import { writeFailureFromResult } from "./api/write-result";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { DevActivityItem, DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import { BOARD_PROTOCOL, type BoardV1 } from "@rh/core/board/board-contract";
import type { BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import {
  DEFAULT_SEATS_CONFIG,
  SEAT_IDS,
  isOptionalSeat,
  type SeatsSettingsV1,
} from "@rh/core/board/seats-settings";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { TOOL_CATALOG } from "@rh/core/tools/catalog";
import { decodeAttention, selectNew } from "./desktop/attention";
import { formatDiagnosticsText } from "./desktop/StartupErrorView";
import type { ArchitectureSelect } from "./features/architecture/ArchitectureMap";
import { historyShape } from "./features/architecture/ArchitectureHistory";
import { layoutLayers } from "./features/architecture/architecture-layers-layout";
import { layoutArchitectureMap } from "./features/architecture/architecture-map-layout";
import { layoutModules } from "./features/architecture/architecture-modules-layout";
import { sceneSvg } from "./features/architecture/architecture-scene";
import { itemStage } from "./features/board/board-api";
import { officeCard, officeCardRank, officeLit, officeRoom, type OfficeRepositoryView } from "./features/board/office-model";
import { officeBuildingView, officeRoomAddress, officeRoomView, officeWaitsKnown } from "./features/board/office-live";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import { officeSetupRows } from "./features/board/OfficeSetupChecklist";
import { setOptionalSeat, setSeatRuntime, workerDeepStarter } from "./features/board/seats-api";
import {
  directoryTree,
  docsLink,
  isBaselineStale,
  parseIntentOverview,
  partitionIntentDocs,
  resolveActiveDocsPath,
} from "./features/docs/docs-api";
import { progressLine, stageCounts, todayCounts } from "./features/home/HomePage";
import { HOME_BOARD } from "./test-entries/home-board.fixture";
import { remoteLine } from "./shell/RepositorySwitcher";
import { initProjectCommand, STACK_PLANS, structureOnly } from "./shell/NewProjectDialog";
import planMap from "@rh/assets/plan-map.json";
import { orderChecks, skillCell } from "./features/setup/setup-api";
import { translate } from "./i18n";

const REPO_ID = "repo_0123456789abcdef";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

const MIN_MAP: ArchitectureMapV1 = {
  schema_version: "repo-harness.architecture-map.v7",
  repository_id: REPO_ID,
  commit: COMMIT_A,
  head_ref: "main",
  archctx_version: "0.9.0",
  collected_at: "2026-12-04T10:00:00.000Z",
  nodes: [
    {
      id: "capability.core.a",
      kind: "capability",
      name: "Alpha",
      status: "active",
      layer: "interface",
      parent: null,
      summary: "Alpha cap",
      domain: "core",
      namespace: null,
      mount: null,
    },
    {
      id: "capability.core.b",
      kind: "capability",
      name: "Beta",
      status: "active",
      layer: "domain",
      parent: null,
      summary: "Beta cap",
      domain: "core",
      namespace: null,
      mount: null,
    },
  ],
  relations: [
    {
      id: "rel.a.b",
      kind: "uses",
      source: "capability.core.a",
      target: "capability.core.b",
      intent: "calls beta",
      protocol: null,
    },
  ],
  flows: [],
  flow_evidence: [],
  sizes: { state: "ok", nodes: [{ id: "capability.core.a", files: 2, lines: 300 }] },
  dependencies: {
    state: "ok",
    edges: [{ source: "capability.core.a", target: "capability.core.b", imports: 3 }],
  },
  layer_order: { state: "ok", layers: ["interface", "domain"] },
  layers: {
    changes: { state: "unavailable", reason: "history_starts_today" },
    violations: {
      debt: { state: "ok", items: [] },
      flows: {
        state: "ok",
        selectors: 0,
        proven: 0,
        unproven: 0,
        used_unproven: 0,
        evidence: [],
        unprovable: [],
      },
      anchors: { state: "ok", citations: 0, nodes: [] },
      dependencies: { state: "ok", edges: [] },
      layer_direction: { state: "ok", imports: 3, edges: [] },
    },
    pull_requests: { state: "ok", observed_at: "2026-12-04T10:00:00.000Z", pull_requests: [] },
    tests: { state: "unavailable", reason: "no_daily_run" },
    decisions: { state: "ok", items: [] },
  },
};

describe("workspace location round-trip and validation", () => {
  test("parses and formats every workspace route cleanly", () => {
    for (const entry of WORKSPACES) {
      const parsed = parseWorkspaceLocation(`#${entry.id}`);
      expect(parsed.workspace).toBe(entry.id);
      expect(workspaceHash(parsed)).toBe(`#${entry.id}`);
    }

    const office = parseWorkspaceLocation("#board/office");
    expect(office).toEqual({ workspace: "board", module: null, item: "office" });
    expect(workspaceHash(office)).toBe("#board/office");

    const officeRoom = parseWorkspaceLocation("#board/office/repo_0123456789abcdef");
    expect(officeRoom).toEqual({
      workspace: "board",
      module: null,
      item: "office/repo_0123456789abcdef",
    });

    const boardIssue = parseWorkspaceLocation("#board/repo_0123456789abcdef/12/34");
    expect(boardIssue).toEqual({
      workspace: "board",
      module: null,
      item: "repo_0123456789abcdef/12/34",
    });
    expect(workspaceHash(boardIssue)).toBe("#board/repo_0123456789abcdef/12/34");

    const archModule = parseWorkspaceLocation("#architecture/capability.operator.board");
    expect(archModule).toEqual({
      workspace: "architecture",
      module: "capability.operator.board",
      item: null,
    });
    expect(workspaceHash(archModule)).toBe("#architecture/capability.operator.board");

    const docsFile = parseWorkspaceLocation("#docs/docs%2Farchitecture%2FREADME.md");
    expect(docsFile.workspace).toBe("docs");
    expect(docsFile.item).toBe("docs/architecture/README.md");
  });

  test("falls back to DEFAULT_LOCATION on empty or malformed fragments", () => {
    expect(parseWorkspaceLocation("")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#unknown-page")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#architecture/bad_id")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#board/office/not-a-repo/abc")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#tools/missing-tool-id")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation(`#chat/${REPO_ID}`)).toEqual(DEFAULT_LOCATION);
  });

  test("falls back to DEFAULT_LOCATION for the removed CLI, Tools and Rules workspaces", () => {
    const firstTool = TOOL_CATALOG.tools[0]!;
    for (const fragment of [
      "#cli",
      "#tools",
      `#tools/${firstTool.id}`,
      "#rules",
      "#rules/ledger",
      `#rules/candidate/${"c".repeat(64)}`,
    ]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    for (const removed of ["cli", "tools", "rules"]) expect(ids).not.toContain(removed);
  });

  test("falls back to DEFAULT_LOCATION for the removed System and Tests workspaces", () => {
    for (const fragment of ["#system", "#system/notify", "#tests", `#tests/${REPO_ID}`, "system", "tests"]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    for (const removed of ["system", "tests"]) expect(ids).not.toContain(removed);
  });

  test("falls back to DEFAULT_LOCATION for the removed seats tab of the Progress page", () => {
    for (const fragment of ["#board/seats", "board/seats"]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
  });

  test("falls back to DEFAULT_LOCATION for the Agents, Skills, Hooks and Bots workspaces merged into Environment", () => {
    const removed = ["agents", "skills", "hooks", "bots"];
    for (const id of removed) {
      for (const fragment of [`#${id}`, id, `#${id}/extra`]) {
        expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
      }
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    for (const id of removed) expect(ids).not.toContain(id);
    expect(parseWorkspaceLocation("#environment")).toEqual({ workspace: "environment", module: null, item: null });
    expect(workspaceHash({ workspace: "environment", module: null, item: null })).toBe("#environment");
  });

  test("falls back to DEFAULT_LOCATION for the removed Repositories workspace", () => {
    for (const fragment of ["#repositories", "repositories", "#repositories/extra", `#repositories/${REPO_ID}`]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    expect(ids).not.toContain("repositories");
  });

  test("parses the Pages workspace and its page item", () => {
    expect(parseWorkspaceLocation("#pages")).toEqual({ workspace: "pages", module: null, item: null });
    expect(parseWorkspaceLocation("#pages/demo")).toEqual({ workspace: "pages", module: null, item: "demo" });
    expect(workspaceHash({ workspace: "pages", module: null, item: "demo" })).toBe("#pages/demo");
    expect(parseWorkspaceLocation("#pages/demo/extra")).toEqual(DEFAULT_LOCATION);
  });

  test("lists exactly the six sidebar pages in sidebar order", () => {
    expect(WORKSPACES.map((entry) => entry.id)).toEqual(["home", "chat", "board", "architecture", "docs", "environment"]);
  });

  test("falls back to DEFAULT_LOCATION for the removed Worktrees workspace", () => {
    for (const fragment of ["#worktrees", "worktrees", "#worktrees/extra", `#worktrees/${"wt_" + "a".repeat(64)}`]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    expect(ids).not.toContain("worktrees");
  });
});

describe("desktop attention and diagnostics", () => {
  test("decodes dev-activity v2 attention payloads and deduplicates newly seen keys", () => {
    const firstRead = decodeAttention({
      projection_version: "repo-harness.dev-activity.v2",
      status: "ready",
      attention: [
        { kind: "ready_to_merge", subject_id: "pr-10", summary: "PR #10 ready to merge" },
      ],
    });
    expect(firstRead.kind).toBe("count");
    if (firstRead.kind !== "count") throw new Error("expected count");

    const seeded = selectNew(null, firstRead.items);
    expect(seeded.fresh).toHaveLength(0);
    expect(seeded.seen.size).toBe(1);

    const second = selectNew(seeded.seen, [
      ...firstRead.items,
      { key: JSON.stringify(["checks_failed", "pr-11"]), summary: "Checks failed on #11" },
    ]);
    expect(second.fresh).toHaveLength(1);
    expect(second.fresh[0]?.summary).toBe("Checks failed on #11");

    expect(
      decodeAttention({
        projection_version: "repo-harness.dev-activity.v2",
        status: "unavailable",
        attention: [],
      }),
    ).toEqual({ kind: "unknown" });

    expect(decodeAttention({ unexpected: true })).toEqual({ kind: "invalid" });
  });

  test("formats diagnostics and translates EN / ZH strings", () => {
    const diag = formatDiagnosticsText({
      phase: "error",
      errorCode: "cli_not_found",
      nextAction: "Install rh",
      detail: "missing binary",
    });
    expect(diag).toContain("code: cli_not_found");
    expect(diag).toContain("next_action: Install rh");
    expect(diag).toContain("detail: missing binary");

    expect(translate("en", "nav.docs")).toBe("Docs");
    expect(translate("zh", "nav.docs")).toBe("文档");
    expect(translate("en", "nav.board")).toBe("Progress");
    expect(translate("zh", "nav.board")).toBe("进度");
    expect(translate("en", "age.minutes", { count: 7 })).toBe("7m");
  });

  test("classifies native write_request_failed transport errors as unreachable", () => {
    expect(
      writeFailureFromResult({
        ok: false,
        status: 502,
        code: "write_request_failed",
        message: "Cannot reach operator server",
        nextAction: "Retry.",
      }),
    ).toEqual({ state: "unreachable" });

    expect(
      writeFailureFromResult({
        ok: false,
        status: 409,
        code: "revision_conflict",
        message: "Config changed on disk",
        nextAction: "Reload.",
      }),
    ).toEqual({
      state: "refused",
      status: 409,
      error: {
        code: "revision_conflict",
        message: "Config changed on disk",
        next_action: "Reload.",
      },
    });
  });
});

describe("NSH desktop shell rendering", () => {
  test("renders startup error view with diagnostic fields", async () => {
    const app = await open("./test-entries/ErrorShell.tsx");
    const allTexts = app.texts();
    expect(allTexts).toContain("Repo Harness could not start");
    expect(allTexts).toContain("cli_not_found");
    expect(allTexts).toContain('Install rh so that "rh" runs in Terminal.');
    expect(allTexts).toContain("rh is not on PATH");
  });

  test("shows the CLI update instructions before mounting the console for an older Operator Protocol", async () => {
    const app = await open("./test-entries/OperatorProtocolErrorShell.tsx");
    const allTexts = app.texts();
    expect(allTexts).toContain('Run "rh update", then reopen the app.');
    expect(allTexts).toContain("Desktop requires the Operator Protocol 4 startup handshake.");
    expect(app.shows("id:startup-error-view")).toBe(true);
    expect(app.shows("id:console-shell")).toBe(false);
  });

  test("renders shell, navigates across workspaces, and switches locale/theme", async () => {
    // The window's minimum size (nsh.json `window.minSize`): the narrowest title bar the console has.
    const app = await open("./test-entries/ReadyShell.tsx", { width: 920, height: 620 });
    expect(app.shows("id:console-shell")).toBe(true);
    expect(app.shows("id:header-runtime")).toBe(true);
    expect(app.shows("id:nav-item-system")).toBe(false);
    expect(app.shows("id:nav-item-tests")).toBe(false);
    expect(app.texts()).toContain("Progress");
    expect(app.texts()).not.toContain("Board");
    expect(app.texts()).toContain("Office");

    expect(app.shows("id:nav-item-worktrees")).toBe(false);
    await app.press("id:nav-item-docs");
    expect(app.texts()).toContain("Docs");

    expect(app.shows("id:nav-item-repositories")).toBe(false);
    expect(app.shows("id:header-repo-switcher")).toBe(true);
    expect(app.shows("id:nav-repo-selector")).toBe(false);
    for (const page of ["home", "chat", "board", "architecture", "docs", "environment"]) {
      expect(app.shows(`id:nav-item-${page}`)).toBe(true);
    }
    expect(app.shows("id:nav-item-pages")).toBe(false);
    await app.press("id:nav-item-chat");
    expect(app.shows("id:conversation-no-repository")).toBe(true);

    await app.press("id:locale-toggle");
    expect(app.texts()).toContain("文档");
    for (const group of ["工作", "接入", "观测"]) expect(app.texts()).not.toContain(group);

    await app.press("id:theme-toggle");

    await app.press("id:nav-item-architecture");
    expect(app.texts()).toContain("架构");
    expect(app.texts()).not.toContain("观测");

    for (const removed of ["agents", "skills", "hooks", "bots"]) {
      expect(app.shows(`id:nav-item-${removed}`)).toBe(false);
    }
    await app.press("id:nav-item-environment");
    expect(app.shows("id:environment-page")).toBe(true);
    await app.press("id:environment-chat-open");
    expect(app.shows("id:environment-chat-input")).toBe(true);
    await app.press("id:environment-chat-open");
    expect(app.shows("id:environment-chat-input")).toBe(false);
    // The title bar keeps the breadcrumb in order: the repository switch, then the page name, left of the runtime
    // status. The frames go into the message, so that a failure shows where each part of the title bar went.
    const frames = {
      shell: app.layout("id:console-shell"),
      switcher: app.layout("id:header-repo-switcher"),
      title: app.layout("id:header-workspace-title"),
      runtime: app.layout("id:header-runtime"),
    };
    type Frame = { x: number; width: number } | null;
    const switcher = frames.switcher as Frame;
    const title = frames.title as Frame;
    const runtime = frames.runtime as Frame;
    const breadcrumbInOrder =
      switcher !== null &&
      title !== null &&
      runtime !== null &&
      title.width > 0 &&
      title.x >= switcher.x + switcher.width &&
      title.x + title.width <= runtime.x;
    expect({ breadcrumbInOrder, frames }).toEqual({ breadcrumbInOrder: true, frames });
    expect(app.shows("id:header-workspace-title")).toBe(true);
    expect(app.texts()).toContain("环境");
  });
});

describe("Batch 3A workspaces headless UI", () => {
  test("HomePage reactively transitions from error empty state to ready KPIs", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home");
    expect(app.shows("id:home-page")).toBe(true);
    expect(app.texts()).toContain("The operator service is not running");

    await app.press("id:toggle-home-state");
    expect(app.texts()).toContain("PR #101 is ready to merge");
    expect(app.texts()).toContain("Building worktree UI");
  });

  test("HomePage summarizes the environment, today's architecture changes and progress", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-read-architecture_map");
    expect(app.shows("id:home-summary")).toBe(true);
    for (const row of ["environment", "architecture", "progress"]) {
      expect(app.shows(`id:home-summary-${row}`)).toBe(true);
      expect(app.shows(`id:home-summary-${row}-open`)).toBe(true);
    }
    expect(app.texts()).toContain(translate("en", "setup.agents.attention", { count: 2 }));
    expect(app.texts()).toContain(translate("en", "home.summary.architecture.changed", { commits: 2, modules: 1 }));
    expect(app.texts()).toContain("Fix Operator Protocol 4 write token");
    expect(app.texts()).toContain(translate("en", "nav.environment"));
    expect(app.texts()).toContain(translate("en", "nav.architecture"));
    expect(app.texts()).toContain("PR #101 is ready to merge");
    expect(app.texts()).toContain("Building worktree UI");
    expect(app.texts()).not.toContain("CI repair");
    expect(app.texts()).not.toContain("Open issues: 0");
    expect(app.texts()).not.toContain(translate("en", "environment.reclaimableSpace"));
    expect(app.texts()).not.toContain("Open Pull Requests");
  });

  test("HomePage keeps the stage counts and the Today card with merged and failed rows at the bottom", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-read-architecture_map");
    expect(app.shows("id:home-stages")).toBe(true);
    expect(app.texts()).toContain(translate("en", "board.columns"));
    for (const column of ["planned", "building", "verifying", "ready_to_merge", "shipped"] as const) {
      expect(app.shows(`id:home-stage-${column}`)).toBe(true);
      expect(app.texts()).toContain(translate("en", `column.${column}`));
    }
    expect(app.shows("id:home-today")).toBe(true);
    expect(app.shows("id:home-today-merged")).toBe(true);
    expect(app.shows("id:home-today-failed")).toBe(true);
    expect(app.texts()).toContain(translate("en", "home.today"));
    expect(app.texts()).toContain(translate("en", "home.today.mergedCount", { count: 1 }));
    expect(app.texts()).toContain(translate("en", "home.today.failedCount", { count: 1 }));
    expect(app.texts()).not.toContain(translate("en", "home.today.unavailable"));
    expect(app.texts()).not.toContain("CI repair");
    expect(app.texts()).not.toContain(translate("en", "environment.reclaimableSpace"));
  });

  test("HomePage reads only the architecture map and BBS, never worktree or CI repair data", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-read-architecture_map");
    const reads = app.texts().filter((text) => text.startsWith("read ")).sort();
    expect(reads).toEqual([
      `read architecture_map:${REPO_ID}`,
      "read bbs",
    ]);
    for (const read of reads) {
      expect(read).not.toContain("tests");
      expect(read).not.toContain("worktree");
      expect(read).not.toContain("repair");
    }
  });

  test("HomePage attributes waits and merged PRs in Chinese and opens only the registered Progress route", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx", {
      platform: "macos", width: 664, height: 900, fontScale: 1.15, colorScheme: "dark", reducedMotion: true,
    });
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-bbs");
    await app.press("id:preview-zh");
    const text = app.texts().join("\n");
    const summary = "2 个仓库 · 已知待办 2 项";
    expect(text).toContain(summary);
    expect(app.layout(`text:${summary}`)!.height).toBeLessThan(2 * app.spanStyle(`text:${summary}`).fontSize);
    expect(text).toContain(`PR #125 · ${translate("zh", "board.parent", { number: 120 })} · 部署请求`);
    expect(text).toContain(translate("zh", "home.bbs.pane"));
    expect(text).toContain(translate("zh", "home.bbs.questions"));
    expect(text).toContain("repo-harness-page · PR #217");
    expect(text).toContain("2027-01-01 08:30:00 UTC");
    expect(text).toContain("未读消息 未知 · 待你处理 未知");
    expect(text).toContain(translate("zh", "home.bbs.stale"));
    expect(text).not.toContain("#board/");
    const first = app.layout(`id:bbs-repository-${REPO_ID}`)!;
    const second = app.layout("id:bbs-repository-repo_fedcba9876543210")!;
    expect(second.y).toBeGreaterThan(first.y);
    expect(second.x + second.width).toBeLessThanOrEqual(664);
    expect(app.shows("id:bbs-open-42")).toBe(false);
    expect(app.shows("role:button[查看 repo-harness-page 的进度]")).toBe(true);
    const questions = "role:button[在「进度」中查看 repo-harness-page 的问题]";
    expect(app.shows(`id:bbs-waits >> ${questions}`)).toBe(true);
    expect(app.count("id:bbs-waits >> role:button")).toBe(1);
    expect(app.count("id:bbs-waits >> role:link")).toBe(0);
    expect(app.layout(questions)?.clipped).toBe(false);
    expect(app.layout(questions)!.height).toBeGreaterThanOrEqual(32);
    await app.keyboard.press("tab");
    expect(app.viewStyle(questions)?.boxShadow?.some(layer => !layer.inset && layer.spread > 0)).toBe(true);
    await app.keyboard.press("enter");
    await app.waitFor("text:#board/office/repo_fedcba9876543210");
    const target = `id:bbs-open-${REPO_ID}`;
    const resting = app.viewStyle(target)!;
    await app.hover(target);
    expect(app.viewStyle(target)?.backgroundColor).not.toBe(resting.backgroundColor);
    await app.keyboard.press("tab");
    expect(app.viewStyle(target)?.boxShadow?.some(layer => !layer.inset && layer.spread > 0)).toBe(true);
    await app.keyboard.press("enter");
    await app.waitFor(`text:#board/office/${REPO_ID}`);
    await app.keyboard.press("tab");
    await app.keyboard.press("enter");
    await app.waitFor("text:#board/office/repo_fedcba9876543210");
  });

  test("HomePage posts only the private empty read, drops revoked data and ignores a late earlier success", async () => {
    const calls: string[][] = [];
    const success = { status: 200, body: JSON.stringify(HOME_BOARD) };
    const app = await open("./test-entries/Batch3AEntry.tsx", {
      width: 1120, height: 900, colorScheme: "light",
      modules: { "repo-harness-native": {
        "OperatorHost.postWrite": (path: string, body: string) => {
          calls.push([path, body]);
          if (calls.length <= 2) return success;
          return { status: 403, body: JSON.stringify({ error: { message: "private failure detail" } }) };
        },
      } },
    });
    await app.press("id:switch-home-bridge");
    await app.waitFor("id:home-bbs");
    expect(app.shows("id:home-summary-environment")).toBe(true);
    expect(app.texts()).toContain(translate("en", "board.unavailable.title"));
    const questions = "role:button[View questions for repo-harness-page in Progress]";
    await app.press(questions);
    await app.waitFor("text:#board/office/repo_fedcba9876543210");
    await app.press("id:delay-bbs");
    await app.waitFor(`text:${translate("en", "home.bbs.loading")}`);
    expect(app.shows("id:home-bbs")).toBe(false);
    expect(app.shows(questions)).toBe(false);
    await app.press("id:refresh-bbs");
    await app.waitFor(`text:${translate("en", "home.bbs.denied")}`);
    await app.press("id:release-bbs");
    await app.press("id:toggle-setup-timeout");
    await app.waitFor(`text:${translate("en", "setup.failed.title")}`);
    expect(app.shows("id:home-bbs")).toBe(false);
    expect(app.shows(questions)).toBe(false);
    expect(app.texts()).toContain(translate("en", "home.bbs.denied"));
    expect(app.texts().join("\n")).not.toContain("private failure detail");
    expect(calls).toEqual(Array(3).fill(["/api/v1/home/bbs", "{}"]));
  });

  test("HomePage removes unregistered cards, waits, times and merges and clears the board on registry failure", async () => {
    const question = HOME_BOARD.owner_waits[1]!;
    const home: typeof HOME_BOARD = {
      ...HOME_BOARD,
      status: "2 repositories, 4 known owner waits",
      repositories: [{ ...HOME_BOARD.repositories[0]!, owner_waits: 2 }, HOME_BOARD.repositories[1]!],
      owner_waits: [
        ...HOME_BOARD.owner_waits,
        { ...question, repository_id: "42", target_number: 126, id: "c".repeat(64) },
        { ...question, category: "release", target_number: 214, id: "d".repeat(64) },
      ],
    };
    const app = await open("./test-entries/Batch3AEntry.tsx", {
      width: 1120, height: 900,
      modules: { "repo-harness-native": {
        "OperatorHost.postWrite": () => ({ status: 200, body: JSON.stringify(home) }),
      } },
    });
    await app.press("id:switch-home-bridge");
    await app.waitFor(`id:bbs-open-${REPO_ID}`);
    const removed = "role:button[View questions for repo-harness in Progress]";
    const retained = "role:button[View questions for repo-harness-page in Progress]";
    expect(app.shows(removed)).toBe(true);
    await app.press("id:remove-repo");
    await app.waitFor(`text:${translate("en", "home.bbs.changed")}`);
    expect(app.shows(`id:bbs-open-${REPO_ID}`)).toBe(false);
    expect(app.shows("id:bbs-open-repo_fedcba9876543210")).toBe(true);
    expect(app.shows(removed)).toBe(false);
    for (const hidden of ["PR #125", "Issue #126", "PR #123", "2027-01-01"]) expect(app.texts().join("\n")).not.toContain(hidden);
    expect(app.texts()).toContain("Issue #214 · Release");
    expect(app.texts()).toContain(translate("en", "home.bbs.pane"));
    expect(app.count("id:bbs-waits >> role:button")).toBe(1);
    expect(app.shows(retained)).toBe(true);
    await app.press("id:registry-error");
    await app.waitFor(`text:${translate("en", "board.reason.registry_unavailable")}`);
    expect(app.shows("id:home-bbs")).toBe(false);
    expect(app.shows(retained)).toBe(false);
    expect(app.shows("id:home-summary-environment")).toBe(true);
  });

  test("HomePage pages through many repositories, distinguishes an empty projection and rejects a wrapped reply", async () => {
    const cards = Array.from({ length: 7 }, (_, n) => ({
      ...HOME_BOARD.repositories[0]!,
      repository_id: String(80 + n), operator_repository_id: `repo_000000000000000${n}`,
      owner_waits: 0, next_check_at: null,
    }));
    const empty = { status: "0 repositories, 0 owner waits", repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
    const replies = [{ ...empty, status: "7 repositories, 0 owner waits", repositories: cards }, empty, { data: HOME_BOARD }];
    const app = await open("./test-entries/Batch3AEntry.tsx", {
      width: 1120, height: 1000, colorScheme: "light",
      modules: { "repo-harness-native": {
        "OperatorHost.postWrite": () => ({ status: 200, body: JSON.stringify(replies.shift()) }),
      } },
    });
    await app.press("id:many-repos");
    await app.press("id:switch-home-bridge");
    await app.waitFor("id:bbs-open-repo_0000000000000000");
    expect(app.shows("id:bbs-open-repo_0000000000000006")).toBe(false);
    await app.press("role:button[Next page of Repository status]");
    await app.press("id:bbs-open-repo_0000000000000006");
    await app.waitFor("text:#board/office/repo_0000000000000006");
    await app.press("id:refresh-bbs");
    await app.waitFor(`text:${translate("en", "home.bbs.empty")}`);
    expect(app.shows("id:bbs-open-repo_0000000000000006")).toBe(false);
    await app.press("id:refresh-bbs");
    await app.waitFor(`text:${translate("en", "home.bbs.unavailable")}`);
    expect(app.shows("id:home-bbs")).toBe(false);
  });

  test("HomePage reads a pending architecture map again until the server has collected it", async () => {
    // Wide enough that the third read probe stays inside the window.
    const app = await open("./test-entries/Batch3AEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:toggle-map-pending");
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-read-architecture_map_pending");
    expect(app.texts()).toContain(translate("en", "architecture.map.unavailable.architecture_map_pending"));
    // The second read comes after the pending retry delay, which can be longer than one wait.
    for (let attempt = 0; attempt < 3 && !app.shows("id:home-read-architecture_map"); attempt += 1) {
      await app.waitFor("id:home-read-architecture_map").catch(() => {});
    }
    expect(app.shows("id:home-read-architecture_map")).toBe(true);
    expect(app.texts()).toContain(translate("en", "home.summary.architecture.changed", { commits: 2, modules: 1 }));
    expect(app.texts()).not.toContain(translate("en", "architecture.map.unavailable.architecture_map_pending"));
  });

  test("HomePage marks only the environment line unavailable when the setup snapshot fails", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home-live");
    await app.waitFor("id:home-read-architecture_map");
    await app.press("id:toggle-setup-timeout");
    expect(app.texts()).toContain(translate("en", "setup.failed.title"));
    expect(app.texts()).toContain(
      translate("en", "home.summary.reason", { reason: translate("en", "setup.reason.setup_check_timeout") }),
    );
    expect(app.texts()).not.toContain(translate("en", "setup.agents.clear"));
    expect(app.texts()).not.toContain(translate("en", "setup.agents.attention", { count: 2 }));
    expect(app.texts()).toContain(translate("en", "home.summary.architecture.changed", { commits: 2, modules: 1 }));
    expect(app.texts()).toContain("Fix Operator Protocol 4 write token");
  });

  test("RepositorySwitcher lists each repository with its remote and source health, and switches the repository", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");

    await app.press("id:switch-switcher");
    expect(app.shows("id:header-repo-switcher")).toBe(true);
    expect(app.texts()).toContain("repo-harness");
    expect(app.texts()).toContain(REPO_ID);

    await app.press("id:header-repo-switcher");
    expect(app.shows(`id:repo-option-${REPO_ID}`)).toBe(true);
    expect(app.shows("id:repo-option-repo_fedcba9876543210")).toBe(true);
    expect(app.texts()).toContain("aimpact-inc/repo-harness");
    expect(app.texts()).toContain("repo-harness-page");
    expect(app.texts()).toContain(translate("en", "repositories.noRemote"));
    expect(app.texts()).not.toContain(translate("en", "repositories.remote.notCollected"));
    expect(app.texts()).toContain(translate("en", "repo.accessMode.read_only"));
    expect(app.texts()).toContain(translate("en", "source.kind.github"));
    expect(app.texts()).toContain(translate("en", "source.kind.git"));

    await app.press("id:repo-option-repo_fedcba9876543210");
    expect(app.texts()).toContain("repo_fedcba9876543210");
    // The popover fades out (`popupEndingClass`), so its rows stay in the tree until the transition ends.
    await app.waitFor("id:repo-option-repo_fedcba9876543210", { state: "gone" });
  });

  test("New project lists the plans from plan-map and builds the init-project command", async () => {
    expect(STACK_PLANS.map((plan) => plan.code)).toEqual(Object.keys(planMap.plans));
    expect(initProjectCommand("my-app", "C")).toBe("rh run init-project my-app C");
    expect(initProjectCommand("Bad Name", "C")).toBeNull();
    expect(initProjectCommand("my-app", "L")).toBeNull();
    for (const plan of STACK_PLANS) {
      expect(structureOnly(plan.code)).toBe(planMap.plans[plan.code as keyof typeof planMap.plans].scaffold === "structure");
    }

    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-switcher");
    await app.press("id:header-repo-switcher");
    await app.press("id:header-new-project");
    expect(app.shows("id:new-project-dialog")).toBe(true);
    expect(app.texts()).toContain(planMap.plans.F.name);
    expect(app.texts()).toContain("rh run init-project my-app C");
    expect(app.shows("id:new-project-structure-only")).toBe(false);

    await app.press("id:new-project-plan-G");
    expect(app.shows("id:new-project-structure-only")).toBe(true);
    expect(app.texts()).toContain(translate("en", "newProject.structureOnly"));
    expect(app.texts()).toContain("rh run init-project my-app G");

    await app.press("id:new-project-plan-F");
    expect(app.shows("id:new-project-structure-only")).toBe(false);
    expect(app.texts()).toContain("rh run init-project my-app F");

    await app.type("id:new-project-name", "Bad Name");
    expect(app.texts()).toContain(translate("en", "newProject.nameInvalid"));
    expect(app.texts().some((text) => text.startsWith("rh run init-project"))).toBe(false);
  });

  test("RepositorySwitcher tells a repository without a Dev Activity record from a repository with no GitHub remote", async () => {
    const cases = [
      { state: "loading", rows: ["repositories.remote.loading", "repositories.remote.loading"] },
      { state: "failed", rows: ["repositories.remote.unavailable", "repositories.remote.unavailable"] },
      { state: "partial", rows: [null, "repositories.remote.notCollected"] },
    ] as const;
    for (const { state, rows } of cases) {
      const app = await open("./test-entries/Batch3AEntry.tsx");
      await app.press("id:switch-switcher-cold");
      await app.press(`id:switcher-cold-${state}`);
      await app.press("id:header-repo-switcher");
      expect(app.shows(`id:repo-option-${REPO_ID}`)).toBe(true);
      expect(app.shows("id:repo-option-repo_fedcba9876543210")).toBe(true);
      const texts = app.texts();
      // The registry still lists both repositories and the access mode it records.
      expect(texts).toContain("repo-harness-page");
      expect(texts).toContain(translate("en", "repo.accessMode.read_only"));
      expect(texts).not.toContain(translate("en", "repositories.noRemote"));
      for (const key of rows) {
        if (key !== null) expect(texts).toContain(translate("en", key));
      }
      expect(texts.filter((text) => text === translate("en", rows[1])).length).toBe(rows[0] === null ? 1 : 2);
      if (state === "partial") expect(texts).toContain("aimpact-inc/repo-harness");
      else expect(texts).not.toContain("aimpact-inc/repo-harness");
    }
  });

  test("RuntimeBadges opens the runtime observation with the hc repair commands", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");

    await app.press("id:switch-runtime");
    expect(app.shows("id:header-runtime")).toBe(true);
    expect(app.texts()).toContain(translate("en", "runtimeObservation.label"));

    await app.press("id:header-runtime");
    expect(app.texts()).toContain(translate("en", "runtimeObservation.unavailable"));
    expect(app.texts()).toContain(translate("en", "runtimeObservation.unclaimed", { count: 2 }));
    expect(app.texts()).toContain("hc update --version 0.9.1");
    expect(app.texts()).toContain("hc server restart");
  });
});

describe("Home pure helpers", () => {
  const TODAY_NOW = Date.parse("2026-12-10T15:00:00");
  const homeItem = (
    id: string,
    column: DevActivityItem["column"],
    pr: { state: "open" | "merged" | "closed"; ci: "success" | "failure" | null; merged_at: string | null } | null,
    hidden: DevActivityItem["hidden"] = null,
  ): DevActivityItem => ({
    id,
    repository_id: REPO_ID,
    title: id,
    column,
    column_since: null,
    hidden,
    branch: id,
    worktrees: [],
    pull_request:
      pr === null
        ? null
        : {
            number: 1,
            title: id,
            url: `https://github.com/aimpact-inc/repo-harness/pull/${id}`,
            state: pr.state,
            is_draft: false,
            base_branch: "main",
            merge_state: "UNKNOWN",
            ci: pr.ci,
            review: "none",
            updated_at: "2026-12-10T08:00:00.000Z",
            merged_at: pr.merged_at,
            closed_at: pr.merged_at,
            head_sha: null,
            changed_files: null,
          },
  });
  const homeSnapshot = (githubStatus: "ok" | "unavailable"): DevActivitySnapshotV2 => ({
    projection_version: "repo-harness.dev-activity.v2",
    collected_at: "2026-12-10T14:59:00.000Z",
    status: "ready",
    unreadable_registrations: 0,
    repositories: [
      {
        repository_id: REPO_ID,
        display_name: "repo-harness",
        github: "aimpact-inc/repo-harness",
        default_branch: "main",
        sources: [
          {
            kind: "github",
            status: githubStatus,
            reason: githubStatus === "ok" ? null : "gh_failed",
            observed_at: "2026-12-10T14:58:00.000Z",
          },
        ],
      },
    ],
    items: [
      homeItem("planned-a", "planned", null),
      homeItem("building-a", "building", { state: "open", ci: "failure", merged_at: null }),
      homeItem("closed-hidden", "building", { state: "closed", ci: "failure", merged_at: null }, "closed_unmerged"),
      homeItem("verifying-a", "verifying", { state: "open", ci: "success", merged_at: null }),
      homeItem("ready-a", "ready_to_merge", { state: "open", ci: "failure", merged_at: null }),
      homeItem("shipped-today", "shipped", { state: "merged", ci: null, merged_at: "2026-12-10T09:00:00" }),
      homeItem("shipped-today-2", "shipped", { state: "merged", ci: null, merged_at: "2026-12-10T00:00:00" }),
      homeItem("shipped-yesterday", "shipped", { state: "merged", ci: null, merged_at: "2026-12-09T23:59:00" }),
    ],
    attention: [],
  });

  test("stageCounts counts the visible items of each stage in stage order", () => {
    expect(stageCounts(homeSnapshot("ok"))).toEqual([
      { column: "planned", count: 1 },
      { column: "building", count: 1 },
      { column: "verifying", count: 1 },
      { column: "ready_to_merge", count: 1 },
      { column: "shipped", count: 3 },
    ]);
  });

  test("progressLine names work in progress that has no stage time, such as a branch with no PR", () => {
    const branchOnly = { ...homeSnapshot("ok"), items: [homeItem("branch-a", "building", null), homeItem("shipped-today", "shipped", { state: "merged", ci: null, merged_at: "2026-12-10T09:00:00" })] };
    const line = progressLine(branchOnly, TODAY_NOW);
    expect(line.tone).toBe("info");
    expect(line.value).toBe("branch-a");
    expect(line.detail).toContain(translate("en", "column.building"));
    expect(line.value).not.toBe(translate("en", "home.summary.progress.clear"));

    const timed = { ...homeSnapshot("ok"), items: [homeItem("branch-a", "building", null), { ...homeItem("verifying-a", "verifying", { state: "open", ci: "success", merged_at: null }), column_since: "2026-12-10T10:00:00.000Z" }] };
    expect(progressLine(timed, TODAY_NOW).value).toBe("verifying-a");

    const done = { ...homeSnapshot("ok"), items: [homeItem("shipped-today", "shipped", { state: "merged", ci: null, merged_at: "2026-12-10T09:00:00" }), homeItem("closed-hidden", "building", { state: "closed", ci: "failure", merged_at: null }, "closed_unmerged")] };
    expect(progressLine(done, TODAY_NOW)).toEqual({ tone: "success", value: translate("en", "home.summary.progress.clear"), detail: null });
  });

  test("todayCounts counts PRs merged since local midnight and open PRs with failed checks", () => {
    expect(todayCounts(homeSnapshot("ok"), TODAY_NOW)).toEqual({ merged: 2, failed: 2 });
  });

  test("todayCounts is null when every GitHub source failed", () => {
    expect(todayCounts(homeSnapshot("unavailable"), TODAY_NOW)).toBeNull();
  });

  test("remoteLine states no GitHub remote only for a Dev Activity record with github null", () => {
    const OTHER = "repo_fedcba9876543210";
    const snapshot = homeSnapshot("ok");
    const withoutRemote: DevActivitySnapshotV2 = {
      ...snapshot,
      repositories: [...snapshot.repositories, { ...snapshot.repositories[0]!, repository_id: OTHER, github: null }],
    };
    expect(remoteLine(null, null, REPO_ID)).toEqual({ kind: "message", key: "repositories.remote.loading" });
    expect(remoteLine(null, "network_error: fetch failed", REPO_ID)).toEqual({
      kind: "message",
      key: "repositories.remote.unavailable",
    });
    expect(remoteLine(snapshot, null, OTHER)).toEqual({ kind: "message", key: "repositories.remote.notCollected" });
    expect(remoteLine(withoutRemote, null, OTHER)).toEqual({ kind: "message", key: "repositories.noRemote" });
    expect(remoteLine(snapshot, null, REPO_ID)).toEqual({ kind: "remote", github: "aimpact-inc/repo-harness" });
    // A later failed read keeps the last snapshot, so its records still answer.
    expect(remoteLine(withoutRemote, "network_error: fetch failed", OTHER)).toEqual({
      kind: "message",
      key: "repositories.noRemote",
    });
  });
});

describe("Batch 3B pure helpers", () => {
  test("orderChecks puts fail before needs_agent before warn preserving tie order", () => {
    const ordered = orderChecks([
      { id: "w1", status: "warn", title: "w1", detail: "", command: null },
      { id: "n1", status: "needs_agent", title: "n1", detail: "", command: null },
      { id: "f1", status: "fail", title: "f1", detail: "", command: null },
      { id: "w2", status: "warn", title: "w2", detail: "", command: null },
    ]);
    expect(ordered.map((c) => c.id)).toEqual(["f1", "n1", "w1", "w2"]);
  });

  test("skillCell distinguishes drift, not_supported, not_installed, and not_judged", () => {
    expect(
      skillCell(
        {
          name: "think",
          summary: null,
          catalog_hosts: ["claude", "codex"],
          hosts: {
            claude: { state: "ok copy", ok: false },
            codex: null,
            pi: null,
            antigravity: null,
          },
        },
        "claude",
      ),
    ).toBe("drift");
    expect(
      skillCell(
        {
          name: "think",
          summary: null,
          catalog_hosts: ["claude"],
          hosts: { claude: null, codex: null, pi: null, antigravity: null },
        },
        "codex",
      ),
    ).toBe("not_supported");
    expect(
      skillCell(
        {
          name: "think",
          summary: null,
          catalog_hosts: ["claude", "codex"],
          hosts: { claude: null, codex: null, pi: null, antigravity: null },
        },
        "codex",
      ),
    ).toBe("not_installed");
  });

  test("setSeatRuntime updates runtime and resets unsupported options safely", () => {
    const ranges: SeatsSettingsV1["ranges"] = {
      runtimes: [
        { id: "claude", enabled: true, effort: true, fleet: true },
        { id: "codex", enabled: true, effort: true, fleet: true },
      ],
      efforts: ["low", "high"],
      agy_models: null,
      roles: [{ name: "explorer", writable: false }],
      seats: Object.fromEntries(
        SEAT_IDS.map((id) => [
          id,
          { models: [], fleet: ["explorer"], tools: ["read", "shell"] },
        ]),
      ) as unknown as SeatsSettingsV1["ranges"]["seats"],
      routing: {
        classes: ["important_deep", "important_fast", "simple_deep", "simple_fast", "frontend"],
        worker_seats: [
          "worker",
          "worker-deep",
          "worker-opus",
          "worker-neon",
          "worker-neon-deep",
          "worker-light",
        ],
        frontend_seats: ["worker-opus", "worker-neon"],
      },
    };
    const next = setSeatRuntime(DEFAULT_SEATS_CONFIG, "worker", "codex", ranges);
    expect(next.worker.runtime).toBe("codex");
    expect(next.worker.tools).toContain("shell");
    expect(DEFAULT_SEATS_CONFIG["worker-deep"]).toBeNull();
    expect(isOptionalSeat("worker-deep")).toBe(true);
    const starter = workerDeepStarter({
      ...ranges,
      seats: {
        ...ranges.seats,
        "worker-deep": {
          models: [
            { runtime: "claude", model: "opus" },
            { runtime: "codex", model: "gpt-6.3-astra", effort: "medium" },
          ],
          fleet: ["explorer"],
          tools: ["read", "edit", "shell"],
        },
      },
    });
    expect(starter).toMatchObject({ runtime: "claude", model: "opus", fleet: ["explorer"] });
    expect(starter?.tools).toContain("edit");
    const piStarter = workerDeepStarter({
      ...ranges,
      runtimes: [{ id: "pi", enabled: true, effort: true, fleet: true }],
      seats: {
        ...ranges.seats,
        "worker-deep": {
          models: [
            { runtime: "claude", model: "opus" },
            { runtime: "pi", model: "google-ai-ultra/gemini-4-neon", effort: "xhigh" },
          ],
          fleet: ["explorer"],
          tools: ["read", "edit", "shell"],
        },
      },
    });
    expect(piStarter).toMatchObject({
      runtime: "pi",
      model: "google-ai-ultra/gemini-4-neon",
      effort: "xhigh",
      fleet: ["explorer"],
    });
    const cleared = setOptionalSeat(
      {
        ...DEFAULT_SEATS_CONFIG,
        "worker-deep": starter,
        routing: { ...DEFAULT_SEATS_CONFIG.routing, important_deep: ["worker-opus", "worker-deep"] },
      },
      "worker-deep",
      null,
    );
    expect(cleared["worker-deep"]).toBeNull();
    expect(cleared.routing.important_deep).toEqual(["worker-opus"]);
    expect(translate("en", "seats.worker.duty")).toContain("Fast Tier A");
    expect(translate("en", "seats.worker-deep.duty")).toContain("Optional Tier-S");
    expect(translate("en", "seats.worker-light.duty")).toContain("Fast Tier B");
    expect(translate("zh", "seats.worker-deep.count")).toContain("可不配");
  });

  test("itemStage and officeSetupRows derive stage and setup diagnostics accurately", () => {
    const minBoard = {
      pull_requests: [
        {
          number: 99,
          state: "open",
          is_draft: false,
          closes: [10],
          refs: [],
          merge_readiness: { ready: true },
        },
      ],
    } as unknown as BoardV1;
    const item = {
      number: 10,
      state: "open" as const,
      pull_requests: [99],
    } as unknown as BoardV1["items"][number];
    expect(itemStage(minBoard, item)).toBe("ready");

    const rows = officeSetupRows(
      {
        repositories: [],
        repositoriesError: null,
        devActivity: null,
        devActivityError: null,
        botAccess: null,
        botAccessReason: null,
      },
      null,
    );
    expect(rows.map((r) => r.id)).toEqual(["hc", "gh", "repository", "seats", "plan"]);
  });
});

describe("Batch 3B workspaces headless UI", () => {
  test("EnvironmentPage shows one tab at a time and the setup wait only in the tabs that read the setup", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    const tabs = ["runtime", "seats", "skills-hooks", "mcp-notify", "repository"];
    const wait = "Reading configuration (about 20 s)";
    expect(app.shows("id:environment-page")).toBe(true);
    expect(app.texts()).toContain(translate("en", "nav.environment"));
    expect(app.shows("id:environment-block-runtime")).toBe(true);
    for (const tab of tabs) {
      await app.press(`id:environment-tab-${tab}`);
      expect(tabs.filter((id) => app.shows(`id:environment-block-${id}`))).toEqual([tab]);
      expect(app.texts().includes(wait)).toBe(tab === "runtime" || tab === "skills-hooks");
    }
    expect(app.texts()).toContain(translate("en", "language.report.title"));
    expect(app.texts()).toContain(translate("en", "environment.reclaimableSpace"));
    expect(app.texts()).toContain("rh worktrees list");

    await app.press("id:toggle-setup-state");
    await app.press("id:environment-tab-runtime");
    expect(app.texts()).not.toContain(wait);
    expect(app.texts()).toContain("Skill projection link drift");

    await app.press("id:environment-tab-seats");
    expect(app.shows("id:seats-section")).toBe(true);
    expect(app.shows("id:quota-refresh-btn")).toBe(true);

    await app.press("id:environment-tab-skills-hooks");
    expect(app.texts()).not.toContain(wait);
    expect(app.texts()).toContain("think");
    for (const skill of TOOL_CATALOG.tools.filter((entry) => entry.kind === "skill")) {
      expect(app.shows(`id:tool-row-${skill.id}`)).toBe(true);
      expect(app.texts()).toContain(skill.name);
    }
    expect(app.texts()).toContain("session-start-context");

    await app.press("id:environment-tab-mcp-notify");
    expect(app.shows("id:bot-access-section")).toBe(true);
    expect(app.texts().join(" ")).toContain("Dot");
    expect(app.texts()).toContain("architecture.map");
  });

  test("EnvironmentPage holds the documentation language of the current repository and the stale registrations", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    await app.press("id:environment-tab-repository");
    expect(app.shows("id:documentation-language-card")).toBe(true);
    expect(app.shows("id:documentation-language")).toBe(true);
    expect(app.texts()).toContain(translate("en", "language.docs.title"));
    expect(app.texts()).toContain("repo-harness");
    for (const option of ["language.option.en", "language.option.zh-CN", "language.option.follow-user"] as const) {
      expect(app.texts()).toContain(translate("en", option));
    }
    expect(app.texts()).not.toContain(translate("en", "language.option.unset"));

    expect(app.texts()).toContain(translate("en", "repositories.stale", { count: 1 }));
    await app.press("id:stale-registrations");
    expect(app.texts()).toContain("rh fleet prune");
    expect(app.texts()).toContain("rh fleet prune --apply --expected-revision <digest>");
  });

  test("EnvironmentPage keeps every write control: agents, seats, seat overrides and report language", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    await app.press("id:toggle-setup-state");
    expect(app.shows("id:environment-page")).toBe(true);

    expect(app.shows("id:save-agents-settings")).toBe(true);
    await app.press("id:environment-tab-seats");
    expect(app.shows("id:save-seats-settings")).toBe(true);
    expect(app.texts()).toContain(translate("en", "seats.override.change"));
    expect(app.texts()).toContain(translate("en", "seats.override.revoke"));
    await app.press("id:environment-tab-repository");
    expect(app.shows("id:reporting-language-claude")).toBe(true);
  });

  test("BoardPage navigates parent list -> items -> TaskDrawer open/close", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx");
    await app.press("id:switch-board");
    expect(app.shows("id:board-page")).toBe(true);
    expect(app.texts()).toContain(translate("en", "nav.board"));
    expect(app.texts()).toContain(translate("en", "board.office.layout.office"));
    expect(app.texts()).toContain(translate("en", "board.office.layout.list"));
    expect(app.texts()).not.toContain(translate("en", "seats.title"));
    expect(app.shows("id:seats-section")).toBe(false);
    expect(app.shows("id:board-parent-row-500")).toBe(true);

    await app.press("id:board-parent-row-500");
    expect(app.shows("id:board-item-row-501")).toBe(true);

    await app.press("id:board-item-row-501");
    expect(app.shows("id:task-drawer-body")).toBe(true);
    expect(app.shows("id:drawer-close")).toBe(true);

    await app.press("id:drawer-close");
    expect(app.shows("id:drawer-close")).toBe(false);
  });

  test("BoardPage maps only visible blockers from the same repository", () => {
    const first = { number: 1, blocked_by: [] };
    const second = { number: 2, blocked_by: [{ number: 1, state: "open" as const }] };
    const third = { number: 3, blocked_by: [
      { number: 1, state: "open" as const, repository: "other/repo" },
      { number: 2, state: "open" as const, repository: "org/repo" },
      { number: 3, state: "open" as const },
    ] };
    expect(taskEdges([first, second, third], "org/repo")).toEqual([{ from: "1", to: "2" }, { from: "2", to: "3" }]);
    expect(taskEdges([second], "org/repo")).toEqual([]);
  });

  test("BoardPage task maps use the active filter and open the existing drawer", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 1380, height: 1100 });
    await app.press("id:switch-board");
    await app.press("id:board-parent-row-500");
    expect(app.shows("id:task-flow")).toBe(false);
    await app.press("id:map-workflow");
    const first = app.layout("id:task-flow-node-501")!;
    const next = app.layout("id:task-flow-node-502")!;
    expect(next.x > first.x + first.width).toBe(true);
    expect(app.shows("id:task-flow-node-502 >> text:Validate 中英文排版")).toBe(true);
    const title = " >> text:Port Batch 3B native pages";
    const family = DESIGN_TOKENS.type.families.sans;
    expect(family).toContain("PingFang");
    expect(app.spanStyle("id:task-flow-node-501" + title)?.fontFamily).toBe(family);
    expect(app.spanStyle("id:task-flow-node-502 >> text:Validate 中英文排版").fontFamily).toBe(family);
    await app.press("id:task-flow-node-501");
    expect(app.shows("id:task-drawer-body")).toBe(true);
    await app.press("id:drawer-close");
    await app.press("id:map-whiteboard");
    const note = "id:task-notes-node-501";
    expect(app.spanStyle(note + title)?.fontFamily).toBe(family);
    expect(app.spanStyle("id:task-notes-node-502 >> text:Validate 中英文排版").fontFamily).toBe(family);
    const before = app.layout(note)!.x;
    await app.drag(note, { x: 40, y: 15 });
    expect(Math.round(app.layout(note)!.x - before)).toBe(40);
    await app.press(note);
    expect(app.shows("id:task-drawer-body")).toBe(true);
    await app.press("id:drawer-close");
    await app.type("id:board-search-input", "Validate");
    expect(app.shows(note)).toBe(false);
    expect(app.shows("id:task-notes-node-502")).toBe(true);
    await app.type("id:board-search-input", "does not match");
    expect(app.shows(note)).toBe(false);
    expect(app.shows("id:task-notes")).toBe(false);
    await app.press("id:map-list");
    expect(app.shows("id:task-notes")).toBe(false);
  });

  test("BoardPage shows parents read-only with one banner when seats are unavailable", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx");
    await app.press("id:switch-board");
    const banner = translate("en", "board.seats.unavailable.title");
    const seatsText = translate("en", "board.parents.seatsNone");
    expect(app.texts()).toContain(seatsText);
    expect(app.texts()).not.toContain(banner);

    await app.press("id:toggle-seats-unavailable");
    expect(app.shows("id:board-parent-row-500")).toBe(true);
    expect(app.texts()).not.toContain(seatsText);
    expect(app.texts().filter((text) => text === banner)).toHaveLength(1);
    expect(app.texts()).toContain(translate("en", "board.reason.parents_hc_failed"));
    expect(app.texts()).toContain("rh update");

    await app.press("id:switch-board-office-room");
    expect(app.shows("id:board-office-room")).toBe(false);
    expect(app.texts().filter((text) => text === banner)).toHaveLength(1);

    await app.press("id:toggle-seats-unavailable");
    expect(app.shows("id:board-office-room")).toBe(true);
    expect(app.texts()).not.toContain(banner);
  });
});

describe("Environment chat headless UI", () => {
  const prefill = [
    "Issue: Claude hooks drift",
    "2 managed hooks differ",
    `Expected: ${translate("en", "environment.chat.prefill.expectedText")}`,
    "Suggested command: rh install --target claude --location global",
  ].join(" | ");

  test("Ask agent to fix fills the input and sends nothing until Send; Send posts repair_prefill with the action_id", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    expect(app.shows("id:environment-chat-open")).toBe(true);
    expect(app.shows("id:check-repair-status.adapter.claude")).toBe(true);
    expect(app.shows("id:check-repair-doctor.skill-projection")).toBe(false);
    expect(app.shows("id:environment-chat-input")).toBe(false);
    expect(app.texts()).toContain("posts:0");

    await app.press("id:check-repair-status.adapter.claude");
    expect(app.shows("id:environment-chat-input")).toBe(true);
    expect(app.texts()).toContain(`draft:${prefill}`);
    expect(app.shows("id:environment-chat-repair")).toBe(true);
    expect(app.texts()).toContain("posts:0");
    expect(app.shows("id:environment-chat-runtime-codex")).toBe(false);
    await app.press("id:environment-chat-runtime");
    await app.waitFor("id:environment-chat-runtime-codex");
    expect(app.accessibility("id:environment-chat-runtime-claude")?.disabled ?? false).toBe(false);
    expect(app.accessibility("id:environment-chat-runtime-codex")?.disabled).toBe(true);
    expect(app.texts()).toContain(translate("en", "environment.chat.blocked.not_restrictable"));
    expect(app.texts()).toContain(translate("en", "seats.runtime.agy"));
    await app.press("id:environment-chat-runtime-claude");
    expect(app.shows("id:environment-chat-abort")).toBe(false);

    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-turn-22222222-2222-4222-8222-222222222222");
    expect(app.texts()).toContain("posts:1");
    expect(app.texts()).toContain("last:repair_prefill:status.adapter.claude:claude");
    expect(app.texts()).toContain("draft:");
    await app.waitFor("id:environment-chat-abort");
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.write"));
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.refused", { code: "outside_whitelist" }));
  });

  test("Abort ends the turn, the check shows Still not fixed, and a refused Send keeps the message without sending it again", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:check-repair-status.adapter.claude");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-abort");

    await app.press("id:environment-chat-abort");
    await app.waitFor("id:check-recheck-status.adapter.claude");
    expect(app.texts()).toContain("aborts:1");
    expect(app.shows("id:environment-chat-abort")).toBe(false);
    expect(app.texts()).toContain(translate("en", "environment.chat.turn.aborted"));
    expect(app.texts()).toContain(translate("en", "environment.chat.recheck.still_failing"));
    expect(app.texts()).not.toContain(translate("en", "environment.chat.recheck.passed"));

    await app.press("id:environment-chat-close");
    await app.press("id:check-repair-status.adapter.claude");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-failure");
    expect(app.texts()).toContain(translate("en", "environment.chat.notice.turn_active"));
    expect(app.texts()).toContain("posts:2");
    expect(app.texts()).toContain("last:repair_prefill:status.adapter.claude:11111111-1111-4111-8111-111111111111");
    expect(app.texts()).toContain(`draft:${prefill}`);
  });
});

describe("Environment chat polling", () => {
  test("a read that cannot reach the server keeps the running transcript and its Abort button, and polling resumes", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:check-repair-status.adapter.claude");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-abort");

    // The drawer covers the page, so it closes for the probe press; polling goes on without it.
    await app.press("id:environment-chat-close");
    await app.press("id:probe-drop-read");
    await app.waitFor("id:probe-dropped");
    await app.press("id:environment-chat-open");
    await app.waitFor("id:environment-chat-abort");
    expect(app.shows("id:environment-chat-turn-22222222-2222-4222-8222-222222222222")).toBe(true);
    // The next read comes after the retry delay, which can be longer than one wait.
    for (let attempt = 0; attempt < 3 && !app.shows("id:probe-recovered"); attempt += 1) {
      await app.waitFor("id:probe-recovered").catch(() => {});
    }
    expect(app.shows("id:probe-recovered")).toBe(true);
    expect(app.shows("id:environment-chat-abort")).toBe(true);

    await app.press("id:environment-chat-abort");
    await app.waitFor("id:check-recheck-status.adapter.claude");
    expect(app.texts()).toContain("aborts:1");
  });
});

describe("Batch 3C pure helpers", () => {
  test("docsLink resolves relative markdown paths inside repo and directoryTree builds sorted tree", () => {
    const resolved = docsLink("../README.md#top", "docs/architecture/overview.md");
    expect(resolved.kind).toBe("doc");
    if (resolved.kind === "doc") {
      expect(resolved.path).toBe("docs/README.md");
    }

    const external = docsLink("https://example.com", "docs/README.md");
    expect(external.kind).toBe("external");

    const tree = directoryTree({
      protocol: 1,
      kind: "operator_docs_tree",
      repository_id: REPO_ID,
      ref: "refs/heads/main",
      commit: COMMIT_A,
      collected_at: "2026-12-04T10:00:00.000Z",
      files: [
        { path: "docs/b.md", size: 10, sha256: "a".repeat(64) },
        { path: "docs/sub/a.md", size: 30, sha256: "c".repeat(64) },
      ],
    });
    expect([...tree.directories.keys()]).toEqual(["sub"]);
    expect(tree.files).toEqual(["docs/b.md"]);
    expect(tree.directories.get("sub")!.files).toEqual(["docs/sub/a.md"]);
  });

  test("office-model and office-live map the live reads into the building and the room", () => {
    const seatsDoc: BoardSeatsV1 = {
      protocol: 1,
      kind: "repo-harness.board-seats",
      observed_at: "2026-12-04T10:00:00.000Z",
      repository_id: REPO_ID,
      seats: [
        {
          address: "w1",
          name: "worker-1",
          agent: "claude-code",
          state: "live",
          status: "working",
          status_kind: "working",
          status_msg: null,
          status_ms: 1733300000000,
          turn: 1,
          where: "space / tab 1",
          branch: "feat/test",
          seat_status: "observed",
          seat: "worker",
          issue: null,
          pr: null,
          parent: "500",
        },
      ],
    };
    const board = {
      protocol: BOARD_PROTOCOL,
      kind: "repo-harness.board",
      observed_at: "2026-12-04T10:00:00.000Z",
      repository: "aimpact-inc/repo-harness",
      default_branch: "main",
      acceptance_merge: "on",
      parent: {
        number: 500,
        title: "Test",
        url: "https://github.com/aimpact-inc/repo-harness/issues/500",
        state: "open",
        labels: [],
        milestone: null,
      },
      plan: { status: "absent", truncated: false },
      merge_hold: { status: "none" },
      items: [],
      pull_requests: [],
      path_owners: { status: "observed", owners: [] },
      execution: { status: "observed", terminals: [] },
      seat_liveness: { status: "observed", probes: [] },
      daily_run: { status: "missing" },
      tooling: {
        hc: { status: "unavailable", reason: "hc_missing" },
        herdr_app: { status: "not_pinned" },
      },
    } as unknown as BoardV1;
    const attention: BoardAttentionV1 = {
      protocol: 2,
      kind: "repo-harness.board-attention",
      parent: 500,
      observed_at: "2026-12-04T10:00:00.000Z",
      findings: [],
      unevaluated: [],
    };

    const room = officeRoom(seatsDoc, { board, attention });
    expect(officeLit(room)).toBe(true);
    const view: OfficeRepositoryView = {
      kind: "ready",
      parents: {
        kind: "ready",
        list: {
          protocol: 5,
          kind: "repo-harness.board-parents",
          observed_at: "2026-12-04T10:00:00.000Z",
          repository: "aimpact-inc/repo-harness",
          parents: [
            {
              number: 500,
              title: "Test",
              url: "https://github.com/aimpact-inc/repo-harness/issues/500",
              updated_at: "2026-12-04T10:00:00.000Z",
              sub_issues: { total: 1, completed: 0 },
            },
          ],
        },
      },
      seats: seatsDoc,
      board: { state: "ok", board },
    };
    const card = officeCard(view);
    expect(officeCardRank(card)).toBe(2);

    // The building lights the parent's room and seats its busy worker; nothing is drawn without a read.
    const building = officeBuildingView({
      repositories: [
        { id: REPO_ID, name: "repo-harness", view },
        { id: "repo_fedcba9876543210", name: "byok-sdk", view: { kind: "loading" } },
      ],
      waits: [{ id: "w", repositoryId: REPO_ID, parent: 500, kind: "question", target: "repo-harness #501" }],
      waitsKnown: true,
      age: () => "now",
    });
    expect(building.rooms).toEqual([{
      id: `${REPO_ID}:500`, floor: 0, room: 0, repository: "repo-harness", title: "#500 Test", waiting: true, workers: ["claude"],
    }]);
    expect(building.empty).toEqual([{ floor: 1, repository: "byok-sdk" }]);
    expect(building.busy).toBe(1);
    expect(building.waiting).toBe(1);
    expect(building.queue).toEqual([{ id: "w", kind: "question", target: "repo-harness #501" }]);
    expect(officeRoomAddress(building.rooms[0]!.id)).toEqual({ repositoryId: REPO_ID, parent: 500 });

    // A failed, stale or unmeasured BBS read is unknown, never zero; a fresh read with no waits is zero.
    const home = (freshness: "fresh" | "stale", waits: number | null): BbsHomeV1 => ({
      status: "",
      repositories: [{ repository_id: "123", operator_repository_id: REPO_ID, freshness, owner_waits: waits } as BbsHomeV1["repositories"][number]],
      owner_waits: [],
      recent_merges: [],
      next_check_at: null,
    });
    expect(officeWaitsKnown(null, [REPO_ID])).toBe(false);
    expect(officeWaitsKnown(home("stale", 1), [REPO_ID])).toBe(false);
    expect(officeWaitsKnown(home("fresh", null), [REPO_ID])).toBe(false);
    expect(officeWaitsKnown(home("fresh", 0), [REPO_ID, "repo_fedcba9876543210"])).toBe(false);
    expect(officeWaitsKnown(home("fresh", 0), [REPO_ID])).toBe(true);
    const unread = officeBuildingView({ repositories: [{ id: REPO_ID, name: "repo-harness", view }], waits: [], waitsKnown: false, age: () => "now" });
    expect(unread.waiting).toBeNull();
    const none = officeBuildingView({ repositories: [{ id: REPO_ID, name: "repo-harness", view }], waits: [], waitsKnown: true, age: () => "now" });
    expect(none.waiting).toBe(0);

    // The room keeps only what the reads say: no orchestrator seat, so no orchestrator; no plan steps.
    const room2 = officeRoomView({
      repository: "repo-harness", parent: 500, parentTitle: "Test", seats: seatsDoc, active: { board, attention },
      questions: [], waits: [], waitsKnown: false, nextCheck: null, age: () => "now", clock: (iso) => iso,
    });
    expect(room2.waiting).toBeNull();
    expect(room2.title).toBe("#500 Test");
    expect(room2.desks.map((desk) => [desk.family, desk.tag, desk.state, desk.plan.length])).toEqual([["claude", "Claude", "working", 0]]);
    expect(room2.things).toEqual([]);
    expect(room2.gatekeeperPresent).toBe(false);
  });

  test("architecture layout, sceneSvg and historyShape work end-to-end", () => {
    const modLayout = layoutModules(MIN_MAP);
    expect(modLayout.capabilities.length).toBe(2);
    expect(modLayout.scene.boxes.length).toBeGreaterThanOrEqual(2);

    const layerLayout = layoutLayers(MIN_MAP, ["interface", "domain"]);
    expect(layerLayout.bands.length).toBe(2);

    const mapLayout = layoutArchitectureMap({
      nodes: [{ id: "capability.core.a", kind: "capability", name: "Alpha", parent: null }],
      relations: [],
    });
    const svg = sceneSvg(mapLayout.scene, (box) => [box.id]);
    expect(svg).toContain("<svg");
    expect(svg).toContain("capability.core.a");

    const shape = historyShape([], {
      rev: COMMIT_B,
      date: "2026-12-04T10:00:00Z",
      subject: "init",
      nodes: [{ id: "capability.core.a", name: "Alpha", domain: "core" }],
      edges: [],
      delta: {
        baseRev: COMMIT_A,
        added: [{ id: "capability.core.a", kind: "capability", capability: null }],
        removed: [],
        renamed: [],
        edgesChanged: { added: [], removed: [] },
      },
    });
    expect(shape.nodes.get("capability.core.a")).toBe("added");

    const action: ArchitectureSelect = { view: "modules", scope: "", id: "capability.core.a" };
    expect(action.id).toBe("capability.core.a");
  });
});

describe("Batch 3C headless native views", () => {
  test("DocsPage renders tree, markdown preview, source viewer, and refusal state", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    expect(app.shows("id:docs-page")).toBe(true);
    expect(app.shows("id:docs-markdown-body")).toBe(true);
    expect(app.texts().join(" ")).toContain("Architecture Guide");

    await app.press("id:switch-docs-source");
    expect(app.shows("id:docs-source")).toBe(true);
    expect(app.texts().join(" ")).toContain("version");

    await app.press("id:switch-docs-refusal");
    expect(app.shows("id:docs-refusal")).toBe(true);

    await app.press("id:switch-docs-intent");
    expect(app.shows("id:docs-intent-list")).toBe(true);
    expect(app.shows("id:docs-adr-applies")).toBe(true);
    expect(app.shows("id:docs-retired-options")).toBe(true);
    expect(app.texts().join(" ")).toContain("Antigravity ACP provider");

    await app.press("id:switch-docs-stale");
    expect(app.shows("id:docs-baseline-stale")).toBe(true);
    expect(app.texts().join(" ")).toContain("a819074c");

    const treePart = partitionIntentDocs({
      protocol: 1,
      kind: "operator_docs_tree",
      repository_id: REPO_ID,
      ref: "refs/heads/main",
      commit: COMMIT_B,
      collected_at: "2026-12-13T00:00:00.000Z",
      files: [
        { path: "docs/CHANGELOG.md", size: 10, sha256: "1".repeat(64) },
        { path: "docs/spec.md", size: 20, sha256: "2".repeat(64) },
        { path: "docs/adr/ADR-0006-seats.md", size: 30, sha256: "3".repeat(64) },
      ],
    });
    expect(treePart.specPath).toBe("docs/spec.md");
    expect(treePart.adrPaths).toEqual(["docs/adr/ADR-0006-seats.md"]);
    expect(
      resolveActiveDocsPath(
        {
          protocol: 1,
          kind: "operator_docs_tree",
          repository_id: REPO_ID,
          ref: "refs/heads/main",
          commit: COMMIT_B,
          collected_at: "2026-12-13T00:00:00.000Z",
          files: [{ path: "docs/spec.md", size: 20, sha256: "2".repeat(64) }],
        },
        null,
      ),
    ).toBe("docs/spec.md");
    const parsedOverview = parseIntentOverview(
      "docs/architecture/archimap.html",
      '<script id="archimap-meta">{"base":"a819074cb418","generated":"2026-11-28"}</script>',
      null,
    );
    expect(
      isBaselineStale(
        parsedOverview.baselineCommit,
        COMMIT_B,
        parsedOverview.baselineDate,
        "2026-12-13T00:00:00.000Z",
      ),
    ).toBe(true);
    expect(
      isBaselineStale(
        "9f5272501",
        COMMIT_B,
        "2026-12-13",
        "2026-12-13T02:00:00.000Z",
      ),
    ).toBe(false);
    expect(isBaselineStale(COMMIT_B.slice(0, 8), COMMIT_B)).toBe(false);
  });

  test("the live office draws the building and a room from the reads, and sends a boss command", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-office-overview");
    expect(app.shows("id:board-office-overview")).toBe(true);
    expect(app.shows("id:office-building-art")).toBe(true);
    expect(app.shows(`id:office-room-${REPO_ID}:500`)).toBe(true);
    expect(app.texts().join("\n")).toContain("repo-harness · #500 Native NSH Console");

    await app.press("id:switch-office-room");
    expect(app.shows("id:board-office-room")).toBe(true);
    expect(app.shows("id:office-room-art")).toBe(true);
    expect(app.shows("id:office-desk-t-w1")).toBe(true);
    // No orchestrator seat in the read, so the room draws none.
    expect(app.shows("id:office-thing-orchestrator")).toBe(false);
    await app.press("id:office-desk-t-w1");
    expect(app.texts().join("\n")).toContain("Porting native UI");

    // A sent command cools down, so its button stops taking presses.
    await app.press("id:office-boss-stick");
    for (let i = 0; i < 40 && !app.accessibility("id:office-boss-stick")?.disabled; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(app.accessibility("id:office-boss-stick")?.disabled).toBe(true);
  });

  test("ArchitectureWorkspace navigates the map, its decision layer, history and the module drawer", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-view-modules")).toBe(true);
    expect(app.shows("id:arch-tab-map")).toBe(true);
    expect(app.shows("id:arch-tab-history")).toBe(true);

    await app.press("id:arch-canvas-node-capability.core.operator");
    expect(app.shows("id:arch-module-details")).toBe(true);
    await app.press("id:arch-canvas-surface", { position: { x: 5, y: 5 } });
    expect(app.shows("id:arch-module-details")).toBe(false);
    expect(app.shows("id:arch-canvas-legend")).toBe(false);
    await app.press("id:arch-legend-toggle");
    expect(app.shows("id:arch-canvas-legend")).toBe(true);

    await app.press("id:arch-base-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);
    expect(app.shows("id:arch-steward-panel")).toBe(true);
    await app.press("id:arch-base-modules");
    expect(app.shows("id:arch-view-modules")).toBe(true);

    await app.press("id:arch-layer-decisions");
    expect(app.shows("id:arch-refactor-view")).toBe(true);

    await app.press("id:arch-tab-history");
    expect(app.shows("id:arch-history")).toBe(true);

    await app.press("id:arch-tab-map");
    expect(app.shows("id:arch-view-modules")).toBe(true);
    await app.press("id:arch-layer-decisions");
    await app.press("id:arch-refactor-node-capability.core.operator");
    expect(app.shows("id:arch-module-page")).toBe(true);
    expect(app.shows("id:module-graph")).toBe(true);
    expect(app.shows("id:arch-view-sequence")).toBe(true);
    expect(app.shows("id:arch-module-list")).toBe(true);
    await app.press("id:arch-open-module-capability.core.operator");
    expect(app.shows("id:arch-module-page")).toBe(true);

    await app.press("id:arch-back-modules");
    expect(app.shows("id:arch-view-tabs")).toBe(true);
  });

  test("ArchitectureWorkspace opens the module list from the map empty state while the map is pending", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch-pending");
    await app.waitFor("id:arch-map-unavailable-architecture_map_pending");
    expect(app.shows("id:arch-view-modules")).toBe(false);

    await app.press("id:arch-map-browse-modules");
    expect(app.shows("id:arch-module-drawer")).toBe(true);
    expect(app.shows("id:arch-view-tabs")).toBe(false);
    await app.waitFor("id:arch-module-list");
    expect(app.shows("id:arch-module-page")).toBe(false);

    await app.press("id:arch-open-module-capability.core.operator");
    await app.waitFor("id:arch-module-page");
    expect(app.shows("id:arch-module-list")).toBe(true);
    // The drawer's own map is pending too, and it offers no second way into the list.
    expect(app.shows("id:arch-map-unavailable-architecture_map_pending")).toBe(true);
    expect(app.shows("id:arch-map-browse-modules")).toBe(false);

    await app.press("id:arch-back-modules");
    await app.waitFor("id:arch-module-drawer", { state: "gone" });
    expect(app.shows("id:arch-view-tabs")).toBe(true);
    expect(app.shows("id:arch-map-browse-modules")).toBe(true);
  });

  test("ArchitectureWorkspace drops its loading banner once a read answers", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch-read");
    await app.waitFor("id:arch-refactor-view");
    expect(app.texts()).not.toContain("Reading refactor decisions…");
  });

  test("Docs, the office room, and ArchitectureWorkspace render in dark colorScheme", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", {
      width: 1440,
      height: 900,
      colorScheme: "dark",
    });
    expect(app.shows("id:docs-page")).toBe(true);
    expect(app.shows("id:docs-markdown-body")).toBe(true);

    await app.press("id:switch-office-room");
    expect(app.shows("id:board-office-room")).toBe(true);

    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-view-modules")).toBe(true);

    await app.press("id:arch-base-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);
  });
});

describe("Reporting language card", () => {
  test("each supported host has its own choice, and a choice writes only that host", async () => {
    const path = "/api/v1/settings/report-language";
    const hosts = [
      { host: "claude", state: "managed-current", preset: "zh-TW" },
      { host: "codex", state: "managed-stale", preset: "custom" },
      { host: "pi", state: "missing-file", preset: null },
      { host: "antigravity", state: "not-set-up", preset: null },
    ];
    const writes: unknown[] = [];
    const app = await open("./test-entries/ReportingLanguageEntry.tsx", {
      width: 760,
      network: { [`http://127.0.0.1:1${path}`]: { body: JSON.stringify({ hosts }) } },
      modules: {
        "repo-harness-native": {
          "OperatorHost.randomUuid": "request",
          "OperatorHost.postWrite": (to: string, body: string) => {
            writes.push([to, JSON.parse(body)]);
            return { status: 200, body: JSON.stringify({ changed_hosts: ["codex"] }) };
          },
        },
      },
    });
    await app.waitFor("id:reporting-language-antigravity");
    expect(app.texts()).toContain("繁體中文");
    expect(app.texts()).toContain(translate("en", "language.option.custom"));
    expect(app.texts()).toContain(translate("en", "language.hostState.not-set-up"));
    expect(app.accessibility("id:reporting-language-antigravity")?.disabled).toBe(true);
    await app.press("id:reporting-language-codex");
    await app.waitFor("text:日本語");
    await app.press("text:日本語");
    await app.waitFor(`text:${translate("en", "language.saved")}`);
    expect(writes).toEqual([[path, { request_id: "request", host: "codex", preset: "ja" }]]);
  });
});

describe("Project profile card", () => {
  const path = "/api/v1/repositories/repo_a/project-profile";
  const users = (value: "none" | "seed" | "production") =>
    `role:button[${translate("en", `projectProfile.users.${value}`)}]`;
  const openCard = (stored: unknown, write: (path: string, body: string) => unknown) =>
    open("./test-entries/ProjectProfileEntry.tsx", {
      width: 760,
      network: { [`http://127.0.0.1:1${path}`]: { body: JSON.stringify(stored) } },
      modules: { "repo-harness-native": { "OperatorHost.randomUuid": "request", "OperatorHost.postWrite": write } },
    });

  test("no answer chooses no button; a press saves the answer and shows its rule", async () => {
    const writes: unknown[] = [];
    const app = await openCard({ status: "unset" }, (to, body) => {
      writes.push([to, JSON.parse(body)]);
      return { status: 200, body: JSON.stringify({ status: "set", profile: { users: "seed", confirmed_on: "2026-12-14" }, due: false }) };
    });
    await app.waitFor(`text:${translate("en", "language.option.unset")}`);
    for (const value of ["none", "seed", "production"] as const) expect(app.accessibility(users(value))?.selected).toBe(false);
    await app.press(users("seed"));
    await app.waitUntil(() => app.accessibility(users("seed"))?.selected === true);
    expect(writes).toEqual([[path, { request_id: "request", users: "seed" }]]);
    expect(app.texts().join(" ")).toContain("Confirmed on 2026-12-14.");
  });

  test("an old answer asks again, and a refused save keeps it", async () => {
    const app = await openCard({ status: "set", profile: { users: "none", confirmed_on: "2026-01-01" }, due: true }, () => ({
      status: 409,
      body: JSON.stringify({ error: { code: "policy_write_refused", message: "locked", next_action: "Retry." } }),
    }));
    await app.waitFor(`text:${translate("en", "projectProfile.due")}`);
    await app.press(users("none"));
    await app.waitFor(`text:${translate("en", "settings.refused.title")}`);
    expect(app.accessibility(users("none"))?.selected).toBe(true);
    expect(app.texts().join(" ")).toContain("policy_write_refused: locked — Retry.");
  });
});
