import { describe, expect, open, test } from "nsh/test";
import {
  DEFAULT_LOCATION,
  parseWorkspaceLocation,
  WORKSPACES,
  workspaceHash,
} from "./api/location";
import { writeFailureFromResult } from "./api/write-result";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { BoardV1 } from "@rh/core/board/board";
import type { BoardSeatsV1 } from "@rh/core/board/parents";
import {
  DEFAULT_SEATS_CONFIG,
  SEAT_IDS,
  isOptionalSeat,
  type SeatsSettingsV1,
} from "@rh/core/board/seats-settings";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type { WorktreeView } from "@rh/core/public-projections/worktrees";
import { TOOL_CATALOG } from "@rh/core/tools/catalog";
import { decodeAttention, selectNew } from "./desktop/attention";
import { formatDiagnosticsText } from "./desktop/StartupErrorView";
import type { ArchitectureSelect } from "./features/architecture/ArchitectureMap";
import { historyShape } from "./features/architecture/ArchitectureHistory";
import {
  hitTestScene,
  type SceneBoxVisual,
} from "./features/architecture/ArchitectureSceneCanvas";
import { reviewPromptCommand } from "./features/architecture/architecture-api";
import { layoutLayers } from "./features/architecture/architecture-layers-layout";
import { layoutArchitectureMap } from "./features/architecture/architecture-map-layout";
import { layoutModules } from "./features/architecture/architecture-modules-layout";
import { routePath, sceneSvg } from "./features/architecture/architecture-scene";
import { itemStage } from "./features/board/board-api";
import { officeCard, officeCardRank, officeLit, officeRoom } from "./features/board/office-model";
import {
  composeMiniRoom,
  composeRoom,
  type SceneMiniRoom,
  type SceneRoom,
} from "./features/board/office-scene";
import { sceneAgent } from "./features/board/office-sprites";
import { officeSetupRows } from "./features/board/OfficeSetupChecklist";
import { setOptionalSeat, setSeatRuntime, workerDeepStarter } from "./features/board/seats-api";
import { directoryTree, docsLink } from "./features/docs/docs-api";
import { orderChecks, skillCell } from "./features/setup/setup-api";
import { cleanupCommand, formatBytes, selectionDigest } from "./features/worktrees/worktrees-api";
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

  test("falls back to DEFAULT_LOCATION for the Agents, Skills, Hooks, Bots and Antigravity ACP workspaces merged into Environment", () => {
    const removed = ["agents", "skills", "hooks", "bots", "antigravity-acp"];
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

    expect(translate("en", "nav.worktrees")).toBe("Worktrees");
    expect(translate("zh", "nav.worktrees")).toBe("Worktree");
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
    const app = await open("./test-entries/ReadyShell.tsx");
    expect(app.shows("id:console-shell")).toBe(true);
    expect(app.shows("id:header-runtime")).toBe(true);
    expect(app.shows("id:nav-item-system")).toBe(false);
    expect(app.shows("id:nav-item-tests")).toBe(false);
    expect(app.texts()).toContain("Progress");
    expect(app.texts()).not.toContain("Board");
    expect(app.texts()).toContain("Office");

    await app.press("id:nav-item-worktrees");
    expect(app.texts()).toContain("Worktrees");

    await app.press("id:locale-toggle");
    expect(app.texts()).toContain("Worktree");
    expect(app.texts()).toContain("工作");

    await app.press("id:theme-toggle");

    await app.press("id:nav-item-architecture");
    expect(app.texts()).toContain("架构");
    expect(app.texts()).toContain("观测");

    for (const removed of ["agents", "skills", "hooks", "bots", "antigravity-acp"]) {
      expect(app.shows(`id:nav-item-${removed}`)).toBe(false);
    }
    await app.press("id:nav-item-environment");
    expect(app.shows("id:environment-page")).toBe(true);
    expect(app.shows("id:header-workspace-title")).toBe(true);
    expect(app.texts()).toContain("环境");
  });
});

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
  test("HomePage reactively transitions from error empty state to ready KPIs", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-home");
    expect(app.shows("id:home-page")).toBe(true);
    expect(app.texts()).toContain("The operator service is not running");

    await app.press("id:toggle-home-state");
    expect(app.texts()).toContain("PR #101 is ready to merge");
    expect(app.texts()).toContain("Building worktree UI");
  });

  test("WorktreesPage renders green/yellow/red badges, Open controls, and AlertDialog cancel flow", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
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

  test("CleanupPlanReview reschedules investigation polling across repeated running responses", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");
    await app.press("id:switch-cleanup-review");
    await app.waitFor("id:plan-investigate");

    await app.press("id:plan-investigate");
    await app.waitUntil(
      () =>
        app.texts().includes("polls:3") &&
        app.texts().some((text) => text.includes("Investigation complete safe delete")),
      { timeout: 2000 },
    );
    expect(app.texts()).toContain("polls:3");
    expect(app.texts().join(" ")).toContain("Investigation complete safe delete");
  });

  test("RepositoriesPage renders cleanly", async () => {
    const app = await open("./test-entries/Batch3AEntry.tsx");

    await app.press("id:switch-repositories");
    expect(app.shows("id:repositories-page")).toBe(true);
    expect(app.texts()).toContain("repo-harness");
    expect(app.texts()).toContain("aimpact-inc/repo-harness");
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
            { runtime: "codex", model: "gpt-6.2-astra", effort: "medium" },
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
            { runtime: "pi", model: "antigravity-acp/gemini-4-neon", effort: "xhigh" },
          ],
          fleet: ["explorer"],
          tools: ["read", "edit", "shell"],
        },
      },
    });
    expect(piStarter).toMatchObject({
      runtime: "pi",
      model: "antigravity-acp/gemini-4-neon",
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
  test("EnvironmentPage shows the setup wait only in its setup blocks, then every block's content", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx");
    expect(app.shows("id:environment-page")).toBe(true);
    expect(app.texts()).toContain(translate("en", "nav.environment"));
    for (const block of ["runtime", "seats", "skills-hooks", "mcp-notify", "repository"]) {
      expect(app.shows(`id:environment-block-${block}`)).toBe(true);
    }
    expect(app.texts()).toContain("Reading configuration (about 20 s)");
    expect(app.shows("id:seats-section")).toBe(true);
    expect(app.shows("id:antigravity-acp-section")).toBe(true);
    expect(app.shows("id:bot-access-section")).toBe(true);
    expect(app.texts()).toContain(translate("en", "language.report.title"));

    await app.press("id:toggle-setup-state");
    expect(app.texts()).not.toContain("Reading configuration (about 20 s)");
    expect(app.texts()).toContain("Skill projection link drift");
    expect(app.texts()).toContain(translate("en", "language.report.title"));
    expect(app.shows("id:seats-section")).toBe(true);
    expect(app.shows("id:quota-refresh-btn")).toBe(true);

    expect(app.texts()).toContain("think");
    for (const skill of TOOL_CATALOG.tools.filter((entry) => entry.kind === "skill")) {
      expect(app.shows(`id:tool-row-${skill.id}`)).toBe(true);
      expect(app.texts()).toContain(skill.name);
    }
    expect(app.texts()).toContain("session-start-context");

    expect(app.texts().join(" ")).toContain("Dot");
    expect(app.texts()).toContain("architecture.map");
  });

  test("EnvironmentPage keeps every write control: agents, seats, seat overrides, report language and Antigravity ACP", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx");
    await app.press("id:toggle-setup-state");
    expect(app.shows("id:environment-page")).toBe(true);

    expect(app.shows("id:save-agents-settings")).toBe(true);
    expect(app.shows("id:save-seats-settings")).toBe(true);
    expect(app.texts()).toContain(translate("en", "seats.override.change"));
    expect(app.texts()).toContain(translate("en", "seats.override.revoke"));
    for (const preset of ["language.option.follow", "language.option.zh-CN", "language.option.en"] as const) {
      expect(app.texts()).toContain(translate("en", preset));
    }
    for (const control of [
      "acp-recheck",
      "acp-install-btn",
      "acp-login-btn",
      "acp-permission-select",
      "acp-permission-save",
      "acp-tool-activity-select",
      "acp-tool-activity-save",
    ]) {
      expect(app.shows(`id:${control}`)).toBe(true);
    }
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

  test("office-model and office-scene compose deterministic pixel room scenes", () => {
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
      protocol: 16,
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
    const card = officeCard({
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
    });
    expect(officeCardRank(card)).toBe(2);

    const claude = sceneAgent("claude-code");
    const sceneRoom: SceneRoom = {
      name: "repo-harness",
      parent: 500,
      lit: true,
      orchestrator: claude,
      advisor: claude,
      plan: null,
      desks: [
        {
          key: "w1",
          agent: claude,
          state: "coding",
          number: "501",
          label: "coding",
        },
      ],
      limit: 5,
      queue: [],
      tray: 0,
      mergeWait: null,
      mines: new Map(),
      text: {
        noParent: "—",
        orchestrator: "Orch",
        advisor: "Adv",
        tray: "Tray",
        queue: "Queue",
        seat: (i) => `S${i}`,
        free: "Free",
        roped: "Roped",
        mine: (r) => r,
        say: (c) => c,
      },
    };
    const composed = composeRoom(sceneRoom, {
      frame: 0,
      night: false,
      advisorBusy: false,
      effect: null,
    });
    expect(composed.width).toBeGreaterThan(0);
    expect(composed.paths.length).toBeGreaterThan(0);
    expect(composed.hits.length).toBeGreaterThan(0);

    const miniRoom: SceneMiniRoom = {
      orchestrator: claude,
      advisor: claude,
      plan: true,
      needsYou: false,
      desks: [{ agent: claude, state: "coding" }],
      limit: 5,
      queue: 0,
      idle: false,
    };
    const mini = composeMiniRoom(miniRoom, { frame: 0, night: false });
    expect(mini.length).toBeGreaterThan(0);
  });

  test("architecture layout, sceneSvg, hitTestScene, historyShape, and reviewPromptCommand work end-to-end", () => {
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

    const d = routePath([
      [0, 0],
      [20, 0],
      [20, 20],
    ]);
    expect(d).toContain("M0 0");

    const visuals = new Map<string, SceneBoxVisual>(
      modLayout.scene.boxes.map((b) => [
        b.id,
        {
          role: "module",
          selection: b.id.startsWith("capability.") ? b.id : null,
          title: b.id,
        },
      ]),
    );
    const firstBox = modLayout.scene.boxes.find((b) => b.id === "capability.core.a")!;
    const hit = hitTestScene(
      modLayout.scene,
      visuals,
      () => null,
      firstBox.x + 10,
      firstBox.y + 10,
    );
    expect(hit).toBe("capability.core.a");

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

    expect(
      reviewPromptCommand({
        capability_id: "capability.core.a",
        shard: { index: 2, count: 3, bytes: 500 },
        mode: "diff",
        base: COMMIT_A,
        head: COMMIT_B,
      }),
    ).toContain("--shard 2 --base");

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
  });

  test("BoardOfficeOverview and BoardOfficeRoom render scenes, boss confirmation, and advisor dialog", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-office-overview");
    expect(app.shows("id:board-office-overview")).toBe(true);
    expect(app.shows(`id:office-card-${REPO_ID}`)).toBe(true);

    await app.press("id:switch-office-room");
    expect(app.shows("id:board-office-room")).toBe(true);
    expect(app.shows("id:office-boss-rage")).toBe(true);

    await app.press("id:office-boss-rage");
    expect(app.shows("id:boss-confirm-rage")).toBe(true);
    await app.press("id:boss-confirm-send");
    expect(app.shows("id:boss-confirm-rage")).toBe(false);

    // Picking the advisor opens the chat; the dialog is modal, so the panel's chat button is reached after closing it.
    await app.press("id:office-hit-advisor");
    expect(app.shows("id:advisor-dialog")).toBe(true);
    await app.press("id:advisor-dialog-close");
    expect(app.shows("id:advisor-dialog")).toBe(false);
    await app.press("id:office-advisor-chat");
    expect(app.shows("id:advisor-dialog")).toBe(true);
    expect(app.texts().join(" ")).toContain("Ready for review.");
  });

  test("ArchitectureWorkspace navigates all 7 tabs and ModulePage details", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-view-modules")).toBe(true);

    await app.press("id:arch-tab-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);

    await app.press("id:arch-tab-sequence");
    expect(app.shows("id:arch-view-sequence")).toBe(true);

    await app.press("id:arch-tab-topology");
    expect(app.shows("id:arch-view-topology")).toBe(true);

    await app.press("id:arch-tab-history");
    expect(app.shows("id:arch-history")).toBe(true);

    await app.press("id:arch-tab-refactor");
    expect(app.shows("id:arch-refactor-view")).toBe(true);

    await app.press("id:arch-tab-modules");
    expect(app.shows("id:arch-module-list")).toBe(true);
    await app.press("id:arch-open-module-capability.core.operator");
    expect(app.shows("id:arch-module-page")).toBe(true);
    expect(app.shows("id:module-graph")).toBe(true);
    expect(app.shows("id:arch-review-prompt")).toBe(true);

    await app.press("id:arch-back-modules");
    expect(app.shows("id:arch-view-tabs")).toBe(true);
  });

  test("ArchitectureWorkspace drops its loading banner once a read answers", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch-read");
    await app.waitFor("id:arch-refactor-view");
    expect(app.texts()).not.toContain("Reading refactor decisions…");
  });

  test("Docs, BoardOfficeRoom, and ArchitectureWorkspace render in dark colorScheme", async () => {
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

    await app.press("id:arch-tab-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);
  });
});
