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
import type { BoardV1 } from "@rh/core/board/board-contract";
import {
  DEFAULT_SEATS_CONFIG,
  CURRENT_ROLE_SEAT_IDS,
  currentSeatsConfig,
  newWorkerSeat,
  type SeatsConfigV1,
  type SeatsSettingsV1,
} from "@rh/core/board/seats-settings";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { TOOL_CATALOG } from "@rh/core/tools/catalog";
import { formatDiagnosticsText } from "./desktop/StartupErrorView";
import type { ArchitectureSelect } from "./features/architecture/ArchitectureMap";
import { historyShape } from "./features/architecture/ArchitectureHistory";
import { layoutLayers } from "./features/architecture/architecture-layers-layout";
import { layoutArchitectureMap } from "./features/architecture/architecture-map-layout";
import { layoutModules } from "./features/architecture/architecture-modules-layout";
import { sceneSvg } from "./features/architecture/architecture-scene";
import { itemStage } from "./features/board/board-api";
import {
  sameSeats,
  seatChanges,
  setOptionalSeat,
  setPriority,
  setSeatHarness,
  setSeatRuntime,
  setSeatTool,
} from "./features/board/seats-api";
import {
  directoryTree,
  docsLink,
  isBaselineStale,
  parseIntentOverview,
  partitionIntentDocs,
  resolveActiveDocsPath,
} from "./features/docs/docs-api";
import { initProjectCommand, STACK_PLANS, structureOnly } from "./shell/NewProjectDialog";
import planMap from "@rh/assets/plan-map.json";
import { orderChecks, skillCell } from "./features/setup/setup-api";
import { translate } from "./i18n";

const REPO_ID = "repo_0123456789abcdef";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

const MIN_MAP: ArchitectureMapV1 = {
  schema_version: "repo-harness.architecture-map.v8",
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
    worktree_constraints: {
      measurement: { state: "unavailable", reason: "constraints_pending" },
      baseline: null,
      findings: [],
      other_violations: 0,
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

    expect(parseWorkspaceLocation("#pm")).toEqual({workspace:"pm",module:null,item:null});
    expect(workspaceHash(parseWorkspaceLocation("#pm"))).toBe("#pm");
    expect(parseWorkspaceLocation(`#pm/${REPO_ID}`)).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#tools")).toEqual({workspace:"tools",module:null,item:null});
    expect(workspaceHash(parseWorkspaceLocation("#tools"))).toBe("#tools");
    expect(parseWorkspaceLocation("#tools/unknown")).toEqual(DEFAULT_LOCATION);
    for (const tab of ["mcp", "connectors"]) {
      expect(workspaceHash(parseWorkspaceLocation(`#tools/${tab}`))).toBe(`#tools/${tab}`);
    }
    expect(workspaceHash(parseWorkspaceLocation("#tools/skills"))).toBe("#tools");
    const boardRepo = parseWorkspaceLocation("#board/repo_0123456789abcdef");
    expect(boardRepo).toEqual({ workspace: "board", module: null, item: "repo_0123456789abcdef" });
    expect(workspaceHash(boardRepo)).toBe("#board/repo_0123456789abcdef");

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
    for (const retired of ["#board/office", "#board/office/repo_0123456789abcdef", "#board/office/123", "#board/office/repo_0123456789abcdef/12/34"]) {
      expect(parseWorkspaceLocation(retired)).toEqual(DEFAULT_LOCATION);
    }
    expect(parseWorkspaceLocation("#tools/missing-tool-id")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#chat")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation(`#chat/${REPO_ID}`)).toEqual(DEFAULT_LOCATION);
  });

  test("rejects removed CLI and Rules workspaces and unsupported legacy Tools detail addresses", () => {
    const firstTool = TOOL_CATALOG.tools[0]!;
    for (const fragment of [
      "#cli",
      `#tools/${firstTool.id}`,
      "#rules",
      "#rules/ledger",
      `#rules/candidate/${"c".repeat(64)}`,
    ]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    expect(ids).toContain("tools");
    for (const removed of ["cli", "rules"]) expect(ids).not.toContain(removed);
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

  test("an address of a project page without a sidebar entry still opens it", () => {
    for (const workspace of ["pm"] as const) {
      expect(parseWorkspaceLocation(`#${workspace}`)).toEqual({ workspace, module: null, item: null });
      expect(parseWorkspaceLocation(`#${workspace}/extra`)).toEqual(DEFAULT_LOCATION);
    }
  });

  test("lists exactly the sidebar pages in sidebar order", () => {
    expect(WORKSPACES.map((entry) => entry.id)).toEqual(["home", "whiteboard", "board", "architecture", "docs", "environment", "tools"]);
  });

  test("falls back to DEFAULT_LOCATION for the removed Worktrees workspace", () => {
    for (const fragment of ["#worktrees", "worktrees", "#worktrees/extra", `#worktrees/${"wt_" + "a".repeat(64)}`]) {
      expect(parseWorkspaceLocation(fragment)).toEqual(DEFAULT_LOCATION);
    }
    const ids: readonly string[] = WORKSPACES.map((entry) => entry.id);
    expect(ids).not.toContain("worktrees");
  });
});

describe("desktop diagnostics", () => {
  test("formats diagnostics and translates EN / ZH strings", () => {
    const diag = formatDiagnosticsText({
      phase: "error",
      errorCode: "cli_not_found",
      nextAction: "Reinstall Repo Harness Desktop",
      detail: "missing binary",
    });
    expect(diag).toContain("code: cli_not_found");
    expect(diag).toContain("next_action: Reinstall Repo Harness Desktop");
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
    expect(allTexts).toContain('Reinstall Repo Harness Desktop, then reopen the app.');
    expect(allTexts).toContain("The bundled CLI or its runtime is missing.");
  });

  test("shows the Desktop update instructions before mounting the console for an older Operator Protocol", async () => {
    const app = await open("./test-entries/OperatorProtocolErrorShell.tsx");
    const allTexts = app.texts();
    expect(allTexts).toContain('Update Repo Harness Desktop, then reopen the app.');
    expect(allTexts).toContain("Desktop requires the Operator Protocol 4 startup handshake.");
    expect(app.shows("id:startup-error-view")).toBe(true);
    expect(app.shows("id:console-shell")).toBe(false);
  });

  test("renders shell, navigates across workspaces, and switches locale/theme", async () => {
    // The window's minimum size (nsh.json `window.minSize`): the narrowest title bar the console has.
    const app = await open("./test-entries/ReadyShell.tsx", {
      width: 920, height: 620,
      network: { "http://127.0.0.1:43210/api/v1/repositories": { status: 503, body: {} } },
    });
    expect(app.shows("id:console-shell")).toBe(true);
    expect(app.shows("id:nav-item-system")).toBe(false);
    expect(app.shows("id:nav-item-tests")).toBe(false);
    expect(app.texts()).toContain("Progress");
    expect(app.texts()).not.toContain("Board");

    expect(app.shows("id:nav-item-worktrees")).toBe(false);
    await app.press("id:nav-item-docs");
    expect(app.texts()).toContain("Docs");

    expect(app.shows("id:nav-item-repositories")).toBe(false);
    expect(app.shows("id:header-repository")).toBe(true);
    expect(app.shows("id:rail-chats")).toBe(true);
    for (const page of ["home", "whiteboard", "board", "architecture", "docs", "environment", "tools"]) {
      expect(app.shows(`id:nav-item-${page}`)).toBe(true);
    }
    for (const page of ["chat", "pages"]) expect(app.shows(`id:nav-item-${page}`)).toBe(false);
    await app.press("id:rail-no-project");
    // The registry is unavailable in this shell smoke test, not known empty.
    // Selected-repository PM and explicit Worker Threads are covered with real
    // registry fixtures in Conversation.test.tsx and NavRail.test.tsx.
    await app.waitFor("id:project-pm-unavailable");
    expect(app.texts()).toContain(translate("en","pm.unread"));
    expect(app.shows("id:project-pm-page")).toBe(false);
    expect(app.shows("id:whiteboard-no-repository")).toBe(false);
    expect(app.shows("id:conversation-page")).toBe(false);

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
    // The title bar keeps the page name left of the refresh button. The frames go into the message, so that a failure
    // shows where each part of the title bar went.
    const frames = {
      shell: app.layout("id:console-shell"),
      title: app.layout("id:header-workspace-title"),
      refresh: app.layout("id:header-refresh"),
    };
    type Frame = { x: number; width: number } | null;
    const title = frames.title as Frame;
    const refresh = frames.refresh as Frame;
    const breadcrumbInOrder =
      title !== null && refresh !== null && title.width > 0 && title.x + title.width <= refresh.x;
    expect({ breadcrumbInOrder, frames }).toEqual({ breadcrumbInOrder: true, frames });
    expect(app.shows("id:header-workspace-title")).toBe(true);
    expect(app.texts()).toContain("环境");
  });
});

describe("New project dialog", () => {
  test("New project lists the plans from plan-map and builds the init-project command", async () => {
    expect(STACK_PLANS.map((plan) => plan.code)).toEqual(Object.keys(planMap.plans));
    expect(initProjectCommand("my-app", "C")).toBe("rh run init-project my-app C");
    expect(initProjectCommand("Bad Name", "C")).toBeNull();
    expect(initProjectCommand("my-app", "L")).toBe("rh run init-project my-app L");
    expect(initProjectCommand("my-app", "M")).toBe("rh run init-project my-app M");
    expect(initProjectCommand("my-app", "N")).toBeNull();
    for (const plan of STACK_PLANS) {
      expect(structureOnly(plan.code)).toBe(planMap.plans[plan.code as keyof typeof planMap.plans].scaffold === "structure");
    }

    const app = await open("./test-entries/NewProjectEntry.tsx");
    await app.press("id:open-new-project");
    expect(app.shows("id:new-project-dialog")).toBe(true);
    expect(app.shows("id:new-project-create-local")).toBe(true);
    expect(app.shows("id:new-project-plans")).toBe(false);
    await app.press("id:new-project-stack");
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

    await app.press("id:new-project-plan-L");
    expect(app.shows("id:new-project-structure-only")).toBe(false);
    expect(app.texts()).toContain("rh run init-project my-app L");

    await app.press("id:new-project-plan-M");
    expect(app.shows("id:new-project-structure-only")).toBe(false);
    expect(app.texts()).toContain("rh run init-project my-app M");

    await app.type("id:new-project-name", "Bad Name");
    expect(app.texts()).toContain(translate("en", "newProject.nameInvalid"));
    expect(app.texts().some((text) => text.startsWith("rh run init-project"))).toBe(false);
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

  test("skillCell distinguishes observed drift, unsupported catalog host and unknown projection", () => {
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
    ).toBe("not_judged");
  });

  test("setSeatRuntime updates runtime and resets unsupported options safely", () => {
    const ranges: SeatsSettingsV1["ranges"] = {
      runtimes: [
        { id: "claude", enabled: true, effort: true },
        { id: "codex", enabled: true, effort: true },
      ],
      efforts: ["low", "high"],
      agy_models: null,
      seats: Object.fromEntries(
        CURRENT_ROLE_SEAT_IDS.map((id) => [
          id,
          { models: [], tools: ["read", "shell"] },
        ]),
      ) as unknown as SeatsSettingsV1["ranges"]["seats"],
      worker: { models: [], tools: ["read", "shell"] },
    };
    const next = setSeatRuntime(currentSeatsConfig(DEFAULT_SEATS_CONFIG), "reviewer", "codex", ranges);
    expect(next.reviewer.runtime).toBe("codex");
    expect(next.reviewer.tools).toContain("shell");
    expect(Object.hasOwn(next, "orchestrator")).toBe(false);
    expect(Object.hasOwn(next, "council")).toBe(false);
  });

  test("a worker seat changes its tools, its priority in each tier and its place in the section", () => {
    const base: SeatsConfigV1 = {
      ...DEFAULT_SEATS_CONFIG,
      workers: {
        "worker-opus-high": newWorkerSeat({ runtime: "claude", model: "opus", effort: "high" }),
        "worker-astra-medium": newWorkerSeat({ runtime: "codex", model: "gpt-6.3-astra", effort: "medium" }),
      },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, deep: [{ seat: "worker-opus-high", priority: 1 }] },
    };
    const closed = setSeatTool(base, "worker-opus-high", "net", false);
    expect(closed.workers["worker-opus-high"]!.tools).not.toContain("net");
    expect(seatChanges(base, closed)).toBe(1);
    const guided = setSeatHarness(base, "worker-opus-high", "guided");
    expect(sameSeats(base, guided)).toBe(false);
    expect(seatChanges(base, guided)).toBe(1);
    expect(setSeatHarness(guided, "worker-opus-high", null)).toEqual(base);

    const added = setPriority(base, "deep", "worker-astra-medium", 2);
    expect(added.routing.deep).toEqual([{ seat: "worker-opus-high", priority: 1 }, { seat: "worker-astra-medium", priority: 2 }]);
    const lowered = setPriority(added, "deep", "worker-opus-high", 3);
    expect(lowered.routing.deep.map((entry) => entry.seat)).toEqual(["worker-astra-medium", "worker-opus-high"]);
    expect(setPriority(base, "deep", "worker-opus-high", null).routing.deep).toEqual([]);

    const without = setOptionalSeat(added, "worker-opus-high", null);
    expect(Object.keys(without.workers)).toEqual(["worker-astra-medium"]);
    expect(without.routing.deep).toEqual([{ seat: "worker-astra-medium", priority: 2 }]);
    expect(sameSeats(base, without)).toBe(false);
  });

  test("itemStage derives the stage accurately", () => {
    const minBoard = {
      repository: "example/repo",
      parent: { number: 1 },
      plan: { status: "absent", truncated: false },
      merge_hold: { status: "none" },
      items: [],
      pull_requests: [
        {
          number: 99,
          state: "open",
          is_draft: false,
          closes: [10],
          refs: [],
          merge_readiness: { ready: true },
          merge_hold: { status: "none" },
        },
      ],
    } as unknown as BoardV1;
    const item = {
      number: 10,
      state: "open" as const,
      pull_requests: [99],
      merge_hold: { status: "none" },
    } as unknown as BoardV1["items"][number];
    expect(itemStage(minBoard, item)).toBe("ready");


  });
});

describe("Batch 3B workspaces headless UI", () => {
  test("EnvironmentPage shows one area at a time from a list that stays, and the setup wait only where the setup is read", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    const blocks = ["overview", "machines", "agents", "seats", "quota", "hooks", "notify", "repository"];
    const wait = "Reading configuration (about 20 s)";
    const shownBlocks = () => blocks.filter((id) => app.shows(`id:environment-block-${id}`));
    expect(app.shows("id:environment-page")).toBe(true);
    expect(shownBlocks()).toEqual(["overview"]);
    expect(app.texts()).toContain(wait);
    expect(app.texts()).toContain(translate("en", "console.env.reading"));
    expect(app.texts()).toContain(translate("en", "environment.reclaimableSpace"));
    expect(app.texts()).toContain("rh worktrees list");
    for (const id of blocks) {
      await app.press(`id:environment-open-${id}`);
      expect(shownBlocks()).toEqual([id]);
      for (const other of blocks) {
        expect(app.accessibility(`id:environment-open-${other}`)?.selected).toBe(other === id);
      }
      expect(app.texts().includes(wait)).toBe(["overview", "agents", "hooks"].includes(id));
      if (id === "agents") expect(app.texts()).toContain(translate("en", "language.report.title"));
    }
    await app.press("id:environment-open-overview");

    await app.press("id:switch-tools");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows("id:environment-page")).toBe(false);
    expect(app.texts()).toContain(wait);
    await app.press("id:switch-environment");
    await app.press("id:toggle-setup-state");
    expect(app.texts()).not.toContain(wait);
    expect(app.texts()).toContain(translate("en", "setup.checkTitle.doctor.skill-projection"));

    await app.press("id:environment-open-seats");
    expect(app.shows("id:seats-section")).toBe(true);
    expect(app.texts()).not.toContain("orchestrator");
    expect(app.texts()).not.toContain("council");
    expect(app.texts()).not.toContain("rh seats argv orchestrator");
    await app.press("id:environment-open-quota");
    expect(app.shows("id:quota-refresh-btn")).toBe(true);
    expect(app.texts().some((text) => text.startsWith("Today's share: 12% of 17% left"))).toBe(true);
    await app.press("id:environment-open-overview");

    expect(app.count("id:check-details-doctor.skill-projection")).toBe(1);
    await app.press("id:check-tools-doctor.skill-projection");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows("id:environment-page")).toBe(false);
    expect(app.shows("id:check-details-doctor.skill-projection")).toBe(false);
    expect(app.texts()).not.toContain(wait);
    expect(app.shows("id:skill-row-think")).toBe(true);
    // The current machine has only judged Skill hosts, not a project inventory.
    expect(app.shows("id:project-tool-declarations")).toBe(false);
    expect(app.texts()).not.toContain("project-only-skill");
    // Unreadable global roots are separate from the judged RH skill matrix.
    expect(app.texts()).toContain(translate("en", "setup.skills.rootMissing"));
    for (const skill of TOOL_CATALOG.tools.filter((entry) => entry.kind === "skill")) {
      expect(app.shows(`id:tool-row-${skill.id}`)).toBe(true);
      expect(app.texts()).toContain(skill.name);
    }
    await app.press("id:tools-tab-cli");
    expect(app.shows("id:tool-row-huacnlee-cargo")).toBe(true);
    expect(app.texts()).toContain("Active fork 0.103.0-5");
    expect(app.texts()).toContain("rh run install-huacnlee-cargo");
    expect(app.texts()).toContain("rh run check-agent-tooling --check-updates");
    await app.press("id:tools-tab-skills");
    await app.press("id:tools-scope-project");
    expect(app.shows("id:project-tool-declarations")).toBe(true);
    expect(app.shows("id:skill-row-think")).toBe(false);
    for (const name of ["project-only-skill","codex-project-skill","pi-project-skill"]) expect(app.texts()).toContain(name);
    await app.press("id:tools-tab-mcp");
    for (const name of ["project-mcp","project.example.com","codex-project-mcp","codex.example.com","pi-project-mcp","pi-project-override","agy-project-mcp"]) expect(app.texts()).toContain(name);
    expect(app.texts()).toContain(translate("en","tools.project.piOverride"));
    expect(app.texts()).not.toContain("claude-user-docs");
    expect(app.texts()).not.toContain("project-only-skill");
    await app.press("id:tools-scope-machine");
    expect(app.shows("id:native-mcp-metadata")).toBe(true);
    for (const name of ["claude-user-docs","claude.example.com","docs.example.com","pi-docs","agy-docs","agy.example.com","pi.example.com"]) expect(app.texts()).toContain(name);
    expect(app.texts()).not.toContain("project-mcp");
    await app.press("id:tools-tab-connectors");
    expect(app.texts()).toContain(translate("en","tools.connectors.unavailable"));
    expect(app.shows("id:native-tools-metadata")).toBe(true);
    expect(app.texts()).toContain("fixture@market");
    expect(app.texts()).toContain("codex-user@market");
    expect(app.texts()).toContain("agy-user");
    expect(app.texts()).not.toContain("codex-project@market");
    expect(app.texts()).toContain(translate("en","setup.nativeTools.piPluginsUnsupported"));
    for (const key of ["setup.nativeTools.pluginUserOn","setup.nativeTools.pluginUserOff","setup.nativeTools.pluginUserUnknown"] as const) expect(app.texts()).toContain(translate("en",key));
    expect(app.texts()).toContain("1.2.3");
    expect(app.texts()).not.toContain("pi-docs");
    await app.press("id:tools-scope-project");
    expect(app.shows("id:project-plugin-declarations")).toBe(true);
    expect(app.shows("id:project-codex-plugin-declarations")).toBe(true);
    expect(app.texts()).toContain("codex-project@market");
    expect(app.texts()).not.toContain("codex-user@market");
    expect(app.texts()).toContain("project-on@fixture-market");
    expect(app.texts()).toContain("project-off@fixture-market");
    expect(app.texts()).toContain(translate("en","tools.project.pluginOn"));
    expect(app.texts()).toContain(translate("en","tools.project.pluginOff"));
    expect(app.shows("id:native-tools-metadata")).toBe(false);
    await app.press("id:switch-environment");
    expect(app.count("id:check-details-doctor.skill-projection")).toBe(1);

    await app.press("id:environment-open-hooks");
    expect(app.texts()).toContain("session-start-context");

    await app.press("id:environment-open-notify");
    expect(app.shows("id:notify-section")).toBe(true);
    expect(app.shows("id:hc-section")).toBe(true);
  });

  test("Tools removes only the selected native MCP declaration after confirmation", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:toggle-setup-state");
    await app.press("id:switch-tools");
    await app.press("id:tools-tab-cli");
    expect(app.shows("id:cargo-recommendation")).toBe(true);
    expect(app.shows("id:mcp-remove-global-claude-claude-user-docs")).toBe(false);
    expect(app.texts("id:tools-removal-receipt").join("")).toBe("");
    await app.press("id:tools-tab-mcp");
    expect(app.shows("id:cargo-recommendation")).toBe(false);
    expect(app.shows("id:mcp-remove-global-claude-claude-user-docs")).toBe(true);
    expect(app.shows("id:mcp-remove-global-codex-docs")).toBe(true);
    expect(app.shows("id:mcp-remove-global-pi-pi-docs")).toBe(false);
    await app.press("id:mcp-remove-global-claude-claude-user-docs");
    await app.press("id:mcp-remove-global-claude-claude-user-docs-cancel");
    expect(app.texts("id:tools-removal-receipt").join("")).toBe("");
    await app.press("id:mcp-remove-global-claude-claude-user-docs");
    await app.press("id:mcp-remove-global-claude-claude-user-docs-confirm");
    expect(app.texts("id:tools-removal-receipt")).toContain("claude:global:claude-user-docs");
    expect(app.shows("id:mcp-remove-global-claude-claude-user-docs-removed")).toBe(true);
    expect(app.shows("id:mcp-remove-global-codex-docs")).toBe(true);
    await app.press("id:tools-scope-project");
    await app.press("id:mcp-remove-project-codex-codex-project-mcp");
    await app.press("id:mcp-remove-project-codex-codex-project-mcp-confirm");
    const receipt = app.texts("id:tools-removal-receipt").join("");
    expect(receipt).toMatch(/^codex:.*:codex-project-mcp$/);
    await app.press("id:tools-tab-cli");
    expect(app.shows("id:cargo-recommendation")).toBe(true);
    expect(app.shows("id:project-tool-declarations")).toBe(false);
    expect(app.texts("id:tools-removal-receipt").join("")).toBe(receipt);
  });

  test("Tools groups only proven staged links; an independent same-name entry and unknown source stay separate", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:toggle-setup-state");
    await app.press("id:switch-tools");
    expect(app.count("id:skill-staged-shared-fixture")).toBe(1);
    expect(app.texts("id:skill-staged-shared-fixture").join(" ")).toContain("Claude Code, Codex");
    await app.press("id:other-skills-pi");
    expect(app.texts("id:other-skill-pi-shared-fixture").join(" ")).toContain(translate("en", "setup.skills.hostDirectory"));
    await app.press("id:other-skills-claude");
    expect(app.texts("id:other-skill-claude-unknown-fixture").join(" ")).toContain(translate("en", "setup.skills.sourceUnknown"));
    expect(app.texts()).toContain(translate("en", "setup.skills.rootMissing"));
  });

  test("Tools project declaration card never displays a preceding same-label project response", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:switch-tools");
    await app.press("id:tools-scope-project");
    expect(app.texts()).toContain("project-only-skill");
    await app.press("id:tools-tab-mcp");
    expect(app.texts()).toContain("project-mcp");
    await app.press("id:tools-tab-connectors");
    expect(app.texts()).toContain("project-on@fixture-market");
    await app.press("id:toggle-setup-state");
    await app.press("id:tools-scope-machine");
    await app.waitFor("id:native-tools-metadata");
    expect(app.texts()).toContain("fixture@market");
    expect(app.texts()).toContain(translate("en","setup.nativeTools.pluginUserOn"));
    await app.press("id:tools-select-b"); // A response is retained in the fixture.
    expect(app.texts()).toContain("fixture@market"); // independent global plugin observation
    expect(app.texts()).toContain(translate("en","setup.nativeTools.pluginUserOn"));
    await app.press("id:tools-scope-project");
    expect(app.texts()).not.toContain("project-on@fixture-market");
    expect(app.texts()).not.toContain("project-off@fixture-market");
    expect(app.texts()).not.toContain("codex-project@market");
    expect(app.texts()).toContain(translate("en", "setup.nativeTools.unknown"));
    await app.press("id:tools-tab-mcp");
    for (const name of ["project-mcp","codex-project-mcp","pi-project-override","agy-project-mcp"]) expect(app.texts()).not.toContain(name);
    expect(app.texts()).toContain(translate("en", "setup.nativeTools.unknown"));
    await app.press("id:tools-tab-skills");
    for (const name of ["project-only-skill","codex-project-skill","pi-project-skill"]) expect(app.texts()).not.toContain(name);
    expect(app.texts()).toContain(translate("en", "setup.nativeTools.unknown"));
    await app.press("id:tools-read-b");
    expect(app.texts()).toContain(translate("en", "setup.nativeTools.empty"));
    expect(app.texts()).not.toContain("project-only-skill");
    await app.press("id:tools-tab-connectors");
    await app.press("id:tools-scope-machine");
    expect(app.texts()).toContain("fixture@market");
    expect(app.texts()).toContain(translate("en","setup.nativeTools.pluginUserOn"));
  });

  test("Tools navigation keeps the live Environment controller and its unsent draft", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:environment-chat-open");
    await app.type("id:environment-chat-input", "Keep the unsent repair draft");
    const draft = () => app.value("id:environment-chat-input");
    expect(draft()).toBe("Keep the unsent repair draft");
    await app.press("id:switch-tools");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows("id:environment-chat-input")).toBe(false);
    await app.press("id:switch-environment");
    expect(app.shows("id:environment-chat-input")).toBe(true);
    expect(draft()).toBe("Keep the unsent repair draft");
  });

  test("EnvironmentPage holds the documentation language of the current repository and the stale registrations", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    await app.press("id:environment-open-repository");
    expect(app.shows("id:documentation-language-card")).toBe(true);
    expect(app.shows("id:documentation-language")).toBe(true);
    expect(app.texts()).toContain(translate("en", "language.docs.title"));
    expect(app.texts()).toContain("repo-harness");
    for (const option of ["language.option.en", "language.option.zh-CN", "language.option.follow-user"] as const) {
      expect(app.texts()).toContain(translate("en", option));
    }
    expect(app.texts()).not.toContain(translate("en", "language.option.unset"));

    await app.press("id:environment-open-overview");
    expect(app.texts()).toContain(translate("en", "repositories.stale", { count: 1 }));
    await app.press("id:stale-registrations");
    expect(app.texts()).toContain("rh fleet prune");
    expect(app.texts()).toContain("rh fleet prune --apply --expected-revision <digest>");
  });

  test("EnvironmentPage keeps every write control: agents, seats, seat overrides and report language", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx", { width: 920, height: 620 });
    await app.press("id:toggle-setup-state");
    expect(app.shows("id:environment-page")).toBe(true);

    // Nothing to save, so no save button. The reason that blocks each save of the seats shows before an edit.
    await app.press("id:environment-open-agents");
    expect(app.shows("id:save-agents-settings")).toBe(false);
    expect(app.shows("id:reporting-language-claude")).toBe(true);
    await app.press("id:environment-open-seats");
    expect(app.shows("id:save-seats-settings")).toBe(false);
    expect(app.shows("id:seats-save-blocked")).toBe(true);
    // Each row says what is set in words. The retired control seats have no row, and no control shows before a press.
    expect(app.shows("id:seat-gatekeeper")).toBe(true);
    expect(app.shows("id:seat-orchestrator")).toBe(false);
    expect(app.shows("id:seat-council")).toBe(false);
    expect(app.texts()).toContain(translate("en", "seats.review.off"));
    expect(app.texts()).not.toContain(translate("en", "seats.field.model"));
    await app.press("id:seat-gatekeeper");
    for (const field of ["seats.field.runtime", "seats.field.model", "seats.field.effort", "seats.override.change"] as const) {
      expect(app.texts()).toContain(translate("en", field));
    }
    expect(app.texts()).not.toContain(translate("en", "seats.tools.title"));
    await app.press("id:seat-gatekeeper-more");
    expect(app.texts()).toContain(translate("en", "seats.tools.title"));
    // A temporary route says so on its row, and one press goes back to the saved setting.
    expect(app.shows("id:seat-gatekeeper-temporary")).toBe(false);
    expect(app.texts()).toContain(translate("en", "seats.override.badge"));
    await app.press("id:seat-reviewer");
    expect(app.texts()).toContain(translate("en", "seats.override.active", { route: "Opus high · Claude Code" }));
    expect(app.texts()).toContain(translate("en", "seats.override.revoke"));
    // The model of a worker is its name, so its row has no runtime, model or effort choice.
    await app.press("id:seat-workers");
    await app.press("id:seat-worker-opus-high");
    expect(app.texts()).not.toContain(translate("en", "seats.field.effort"));
    expect(app.texts()).toContain(translate("en", "seats.field.harness"));
    const lean = `role:button[${translate("en", "seats.harness.lean")}]`;
    await app.press(lean);
    expect(app.accessibility(lean)?.selected).toBe(true);
    expect(app.texts()).toContain(`${translate("en", "seats.savebar.target")} · ${translate("en", "seats.savebar.dirty", { count: 1 })}`);
    // The disabled Antigravity runtime still blocks a save after a guidance-only edit.
    expect(app.accessibility("id:save-seats-settings")?.disabled).toBe(true);
    // A removed worker stays in the list until the save, and comes back with its tiers.
    await app.press("id:seat-worker-opus-high-remove");
    expect(app.texts()).toContain(translate("en", "seats.workers.removed"));
    await app.press(`role:button[${translate("en", "seats.workers.restore")}]`);
    expect(app.texts()).not.toContain(translate("en", "seats.workers.removed"));
    expect(app.texts()).toContain("Deep, Normal");
    // A tier takes a worker that exists, or a new one.
    expect(app.texts()).toContain(translate("en", "seats.routing.empty"));
    await app.press("id:route-fast");
    await app.press("id:route-fast-add");
    await app.press("id:route-fast-add-worker-opus-high");
    expect(app.texts()).not.toContain(translate("en", "seats.routing.empty"));
    await app.press("id:route-fast-add");
    await app.press("id:route-fast-new");
    // No model is preset, so nothing can be added before the owner picks one.
    expect(app.accessibility("id:new-worker-add")?.disabled).toBe(true);
    await app.press("id:new-worker-model");
    await app.press("id:new-worker-model-opus");
    await app.press("role:button[high]");
    expect(app.texts()).toContain(translate("en", "seats.new.listed"));
    expect(app.accessibility("id:new-worker-add")?.disabled).toBe(true);
    await app.press("role:button[low]");
    await app.press("id:new-worker-add");
    expect(app.shows("id:new-worker-add")).toBe(false);
    expect(app.shows("id:seat-worker-opus-low")).toBe(true);
    expect(app.texts()).toContain(
      translate("en", "seats.savebar.notEnabled", {
        seats: "Gemini Neon high · Antigravity (agy)",
        runtime: translate("en", "seats.runtime.agy"),
      }),
    );
    // The list marks the area that holds the edit, and the edit stays there.
    await app.press("id:environment-open-overview");
    expect(app.shows("id:save-seats-settings")).toBe(false);
    expect(app.shows("id:environment-mark-seats")).toBe(true);
    await app.press("id:environment-open-seats");
    expect(app.shows("id:save-seats-settings")).toBe(true);
    await app.press("id:save-seats-settings-bar >> role:button[" + translate("en", "settings.discard") + "]");
    expect(app.shows("id:save-seats-settings")).toBe(false);
    expect(app.shows("id:environment-mark-seats")).toBe(false);
  });

  test("BoardPage navigates parent list -> items -> TaskDrawer open/close", async () => {
    const app = await open("./test-entries/Batch3BEntry.tsx");
    await app.press("id:switch-board");
    expect(app.shows("id:board-page")).toBe(true);
    expect(app.texts()).toContain(translate("en", "nav.board"));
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

    await app.press("id:toggle-seats-unavailable");
    expect(app.shows("id:board-parent-row-500")).toBe(true);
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
    await app.press("id:environment-chat-model");
    await app.waitFor("id:environment-chat-model-haiku");
    await app.press("id:environment-chat-model-haiku");
    expect(app.shows("id:environment-chat-abort")).toBe(false);

    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-turn-22222222-2222-4222-8222-222222222222");
    expect(app.texts()).toContain("posts:1");
    expect(app.texts()).toContain("last:repair_prefill:status.adapter.claude:claude:haiku");
    expect(app.accessibility("id:environment-chat-model")?.disabled).toBe(true);
    expect(app.texts()).toContain("draft:");
    await app.waitFor("id:environment-chat-abort");
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.write"));
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.refused", { code: "outside_whitelist" }));
  });

  test("Environment recorded history opens read-only without Send, Abort, or draft carryover", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:environment-chat-open");
    await app.press("id:environment-chat-history");
    await app.waitFor("id:environment-chat-history-list");
    await app.waitFor("id:environment-chat-history-11111111-1111-4111-8111-111111111111");
    expect(app.shows("id:environment-chat-input")).toBe(true);
    await app.press("id:environment-chat-history-11111111-1111-4111-8111-111111111111");
    await app.waitFor("id:environment-chat-history-readonly");
    expect(app.shows("id:environment-chat-turn-22222222-2222-4222-8222-222222222222")).toBe(true);
    expect(app.accessibility("id:environment-chat-send")?.disabled).toBe(true);
    expect(app.shows("id:environment-chat-abort")).toBe(false);
    expect(app.shows("id:environment-chat-model")).toBe(false);
    expect(app.texts()).toContain(translate("en","console.env.toFix",{fix:2}));
    expect(app.texts()).not.toContain(translate("en","console.env.summary",{fix:2,handed:1}));
    expect(app.texts()).toContain("posts:0");
    expect(app.texts()).toContain("aborts:0");
    // A repair click explicitly exits the recorded view into a fresh draft.
    await app.press("id:check-repair-status.adapter.claude");
    expect(app.shows("id:environment-chat-history-readonly")).toBe(false);
    expect(app.shows("id:environment-chat-repair")).toBe(true);
    expect(app.shows("id:environment-chat-restart")).toBe(false);
    expect(app.accessibility("id:environment-chat-history")?.disabled).toBe(true);
    expect(app.texts()).toContain("posts:0");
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

  test("a real pending proposal is not a failed repair and prepares a typed confirmation without sending", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 920, height: 860 });
    await app.press("id:probe-pending-confirmation");
    await app.press("id:environment-chat-open");
    await app.type("id:environment-chat-input", "Fix worker tiers");
    await app.press("id:environment-chat-send");
    const confirm = "id:environment-chat-confirm-22222222-2222-4222-8222-222222222222";
    await app.waitFor(confirm);
    expect(app.shows("id:environment-chat-reply-22222222-2222-4222-8222-222222222222")).toBe(true);
    expect(app.texts()).toContain(translate("en", "environment.chat.confirmation.waiting"));
    expect(app.texts()).not.toContain(translate("en", "environment.chat.turn.completed"));
    expect(app.texts()).not.toContain(translate("en", "environment.chat.recheck.still_failing"));
    await app.press(confirm);
    expect(app.texts()).toContain(`draft:${translate("en", "environment.chat.confirmation.message")}`);
    expect(app.texts()).toContain("posts:1");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-failure");
    expect(app.texts()).toContain("last:typed:none:11111111-1111-4111-8111-111111111111");
    expect(app.texts()).toContain("posts:2");
  });

  test("unreadable RH agent settings show the fault but do not block explicitly requested repair", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:probe-unreadable-settings");
    await app.press("id:check-repair-status.adapter.claude");
    expect(app.shows("id:environment-chat-settings-failure")).toBe(true);
    expect(app.texts()).toContain(translate("en", "settings.reason.settings_invalid"));
    expect(app.texts()).not.toContain(translate("en", "environment.chat.noRuntime"));
    expect(app.accessibility("id:environment-chat-runtime")?.disabled ?? false).toBe(false);
    expect(app.accessibility("id:environment-chat-send")?.disabled ?? false).toBe(false);
    expect(app.texts()).toContain("posts:0");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-turn-22222222-2222-4222-8222-222222222222");
    expect(app.texts()).toContain("posts:1");
  });
});

describe("Environment chat polling", () => {
  test("leaving Environment unmounts the page but does not send or abort its running repair", async () => {
    const app = await open("./test-entries/EnvironmentChatEntry.tsx", { width: 1280, height: 860 });
    await app.press("id:check-repair-status.adapter.claude");
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-abort");
    // Close the drawer to reach the navigation, without ending the native turn.
    await app.press("id:environment-chat-close");
    await app.press("id:probe-switch-tools");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows("id:environment-page")).toBe(false);
    expect(app.texts()).toContain("posts:1");
    expect(app.texts()).toContain("aborts:0");
    await app.press("id:probe-switch-tools");
    await app.press("id:environment-chat-open");
    await app.waitFor("id:environment-chat-abort");
    expect(app.shows("id:environment-chat-turn-22222222-2222-4222-8222-222222222222")).toBe(true);
    expect(app.texts()).toContain("posts:1");
    expect(app.texts()).toContain("aborts:0");
  });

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

  test("architecture layout, sceneSvg and historyShape work end-to-end", () => {
    const modLayout = layoutModules(MIN_MAP);
    expect(modLayout.scene.boxes.map((box) => box.id)).toEqual(["domain:core", "capability.core.a", "capability.core.b"]);

    const layerLayout = layoutLayers(MIN_MAP, ["interface", "domain"]);
    expect(layerLayout.bands.length).toBe(2);

    const mapLayout = layoutArchitectureMap({
      nodes: [{ id: "capability.core.a", kind: "capability", name: "Alpha", parent: null }],
      relations: [],
    });
    const svg = sceneSvg(mapLayout, (box) => [box.id]);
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
    expect(app.texts()).not.toContain("docs_pending");

    await app.press("id:switch-docs-intent");
    expect(app.shows("id:docs-intent-list")).toBe(true);
    expect(app.shows("id:docs-adr-applies")).toBe(true);
    expect(app.shows("id:docs-retired-options")).toBe(true);
    expect(app.texts().join(" ")).toContain("Antigravity ACP provider");

    expect(app.shows("id:docs-intent-docs/artifacts/review-summary.html")).toBe(false);
    await app.press("id:docs-archive-toggle");
    await app.press("id:docs-dir-docs/artifacts");
    await app.press("id:docs-file-docs/artifacts/review-summary.html");
    expect(app.shows("id:docs-source")).toBe(true);
    expect(app.shows("id:docs-baseline-stale")).toBe(false);
    expect(app.texts().join(" ")).toContain("Review summary");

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
        { path: "docs/artifacts/review-summary.html", size: 40, sha256: "4".repeat(64) },
      ],
    });
    expect(treePart.specPath).toBe("docs/spec.md");
    expect(treePart.adrPaths).toEqual(["docs/adr/ADR-0006-seats.md"]);
    expect(treePart.otherCount).toBe(2);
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
      "docs/artifacts/review-summary.md",
      "Baseline: a819074cb418",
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

  test("the text beside the docs run button stays on the page at the minimum window size", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 920, height: 620 });
    await app.press("id:switch-arch");
    const page = app.layout("id:architecture-workspace")!;
    for (const id of ["arch-docs-action-bar", "arch-docs-action-hint"]) {
      const box = app.layout(`id:${id}`)!;
      expect(box.x + box.width).toBeLessThanOrEqual(page.x + page.width);
    }
  });

  test("ArchitectureWorkspace navigates the map, its decision layer, history and the module drawer", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-docs-action-bar")).toBe(true);
    expect(app.shows("id:arch-docs-action-button")).toBe(true);
    // The current model steward action states the agent work and GitHub delivery.
    expect(app.texts("id:arch-docs-action-button").join(" ")).toBe(translate("en", "architecture.docsAction.button.refresh_docs"));
    expect(app.texts("id:arch-docs-action-hint").join(" ")).toBe(translate("en", "architecture.docsAction.hint.agent.pull_request"));
    expect(app.texts().join(" ")).not.toContain("Sync projections (CLI)");
    expect(app.texts().join(" ")).not.toContain("Refresh docs & archimap (Agent)");
    expect(app.shows("id:arch-view-modules")).toBe(true);
    expect(app.shows("id:arch-tab-map")).toBe(true);
    expect(app.shows("id:arch-tab-history")).toBe(true);
    await app.press("id:arch-docs-action-button");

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

    // The whiteboard has its own page.
    expect(app.shows("id:arch-tab-direction")).toBe(false);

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
    await app.press("id:arch-linked-doc-docs/README.md");
    expect(app.shows("id:arch-opened-doc")).toBe(true);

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

  test("ArchitectureWorkspace lists each module as one row that fits the list and marks only what needs work", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 920, height: 620 });
    await app.press("id:switch-arch-pending");
    await app.waitFor("id:arch-map-unavailable-architecture_map_pending");
    await app.press("id:arch-map-browse-modules");
    await app.waitFor("id:arch-module-list");
    expect(app.shows("Select a module.")).toBe(true);

    const row = (id: string) => `id:arch-open-module-${id}`;
    const runtime = "capability.runtime-harness.global-runtime-reconciliation";
    const herdr = "capability.runtime-harness.herdr-notify-relay";
    // Unknown model status has no badge.
    expect(app.texts(row(runtime))).toEqual(["Global Runtime Reconciliation13"]);
    expect(app.accessibility(row(runtime))?.name).toBe("Global Runtime Reconciliation, Components: 13");
    expect(app.accessibility(row(herdr))?.name).toBe(
      "Herdr Notify Relay and Events, deprecated, Components: 4, Model: invalid",
    );
    for (const text of ["deprecated", "Model: invalid"]) {
      expect(app.shows(text)).toBe(true);
    }
    for (const text of ["Generated summary: stale", "§3: pending"]) {
      expect(app.shows(text)).toBe(false);
    }

    type Node = ReturnType<typeof app.layoutTree>[number];
    const find = (nodes: readonly Node[]): Node | undefined => {
      for (const node of nodes) {
        const found = node.testID === "arch-module-list" ? node : find(node.children);
        if (found) return found;
      }
      return undefined;
    };
    const list = find(app.layoutTree())!;
    const outside: string[] = [];
    const visit = (node: Node) => {
      if (node.frame.x < list.frame.x || node.frame.x + node.frame.width > list.frame.x + list.frame.width) {
        outside.push(node.testID ?? node.type);
      }
      node.children.forEach(visit);
    };
    visit(list);
    expect(outside).toEqual([]);

    const operator = row("capability.core.operator");
    expect(app.accessibility(operator)?.selected).toBe(false);
    await app.press(operator);
    await app.waitFor("id:arch-module-page");
    expect(app.shows("Select a module.")).toBe(false);
    expect(app.accessibility(operator)?.selected).toBe(true);
  });

  test("ArchitectureWorkspace drops its loading banner once a read answers", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch-read");
    await app.waitFor("id:arch-refactor-view");
    expect(app.texts()).not.toContain("Reading refactor decisions…");
    // A status with no decision has no coloured badge.
    expect(app.texts().filter((line) => line.endsWith(": 0"))).toEqual([]);
  });

  test("Docs and ArchitectureWorkspace render in dark colorScheme", async () => {
    const app = await open("./test-entries/Batch3CEntry.tsx", {
      width: 1440,
      height: 900,
      colorScheme: "dark",
    });
    expect(app.shows("id:docs-page")).toBe(true);
    expect(app.shows("id:docs-markdown-body")).toBe(true);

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
    const shown = app.texts().join(" ");
    expect(shown).toContain(translate("en", "language.error.policy_write_refused.message"));
    expect(shown).not.toContain("locked");
  });
});
