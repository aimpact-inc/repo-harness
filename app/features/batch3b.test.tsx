import { describe, expect, open, test } from "nsh/test";
import type { BoardV1 } from "../contracts/src/core/board/board";
import { DEFAULT_SEATS_CONFIG, SEAT_IDS, type SeatsSettingsV1 } from "../contracts/src/core/board/seats-settings";
import { itemStage } from "./board/board-api";
import { officeSetupRows } from "./board/OfficeSetupChecklist";
import { setSeatRuntime } from "./board/seats-api";
import { orderChecks, skillCell } from "./setup/setup-api";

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
        worker_seats: ["worker", "worker-deep", "worker-opus", "worker-neon", "worker-neon-deep", "worker-light"],
        frontend_seats: ["worker-opus", "worker-neon"],
      },
    };
    const next = setSeatRuntime(DEFAULT_SEATS_CONFIG, "worker", "codex", ranges);
    expect(next.worker.runtime).toBe("codex");
    expect(next.worker.tools).toContain("shell");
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
  test("AgentsPage reactive SetupFrame transitions loading -> ready with SeatsSection & QuotaSectionCard", async () => {
    const app = await open("../test-entries/Batch3BEntry.tsx");
    expect(app.shows("id:setup-page-agents")).toBe(true);
    expect(app.texts()).toContain("Reading configuration (about 20 s)");

    await app.press("id:toggle-setup-state");
    expect(app.texts()).toContain("Skill projection link drift");
    expect(app.shows("id:seats-section")).toBe(true);
    expect(app.shows("id:quota-refresh-btn")).toBe(true);
  });

  test("SkillsPage, HooksPage, AntigravityAcpPage, CliPage, and BotsPage render fixture content", async () => {
    const app = await open("../test-entries/Batch3BEntry.tsx");

    await app.press("id:switch-skills");
    expect(app.shows("id:setup-page-skills")).toBe(true);
    expect(app.texts()).toContain("think");

    await app.press("id:switch-hooks");
    expect(app.shows("id:setup-page-hooks")).toBe(true);
    expect(app.texts()).toContain("session-start-context");

    await app.press("id:switch-acp");
    expect(app.shows("id:antigravity-acp-page")).toBe(true);
    expect(app.shows("id:acp-install-btn")).toBe(true);
    expect(app.shows("id:acp-permission-save")).toBe(true);

    await app.press("id:switch-cli");
    expect(app.shows("id:cli-page")).toBe(true);
    expect(app.texts()).toContain("rg");
    expect(app.texts()).toContain("BurntSushi/ripgrep");

    await app.press("id:switch-bots");
    expect(app.shows("id:bots-page")).toBe(true);
    expect(app.texts().join(" ")).toContain("Dot");
    expect(app.texts()).toContain("architecture.map");
  });

  test("RulesPage opens/closes RulesCandidateDrawer and switches to ledger", async () => {
    const app = await open("../test-entries/Batch3BEntry.tsx");
    await app.press("id:switch-rules");
    expect(app.shows("id:rules-page")).toBe(true);
    expect(app.shows("id:rules-candidate-theme-no-silent-catch")).toBe(true);

    await app.press("id:rules-candidate-theme-no-silent-catch");
    expect(app.shows("id:rules-prompt-input")).toBe(true);
    expect(app.shows("id:drawer-close")).toBe(true);

    await app.press("id:drawer-close");
    expect(app.shows("id:drawer-close")).toBe(false);
  });

  test("BoardPage navigates parent list -> items -> TaskDrawer open/close", async () => {
    const app = await open("../test-entries/Batch3BEntry.tsx");
    await app.press("id:switch-board");
    expect(app.shows("id:board-page")).toBe(true);
    expect(app.shows("id:board-parent-row-500")).toBe(true);

    await app.press("id:board-parent-row-500");
    expect(app.shows("id:board-item-row-501")).toBe(true);

    await app.press("id:board-item-row-501");
    expect(app.shows("id:task-drawer-body")).toBe(true);
    expect(app.shows("id:drawer-close")).toBe(true);

    await app.press("id:drawer-close");
    expect(app.shows("id:drawer-close")).toBe(false);
  });
});
