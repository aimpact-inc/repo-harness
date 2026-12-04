import { describe, expect, open, test } from "nsh/test";
import {
  DEFAULT_LOCATION,
  parseWorkspaceLocation,
  WORKSPACES,
  workspaceHash,
} from "./api/location";
import { TOOL_CATALOG } from "./contracts/src/core/tools/catalog";
import { decodeAttention, selectNew } from "./desktop/attention";
import { formatDiagnosticsText } from "./desktop/StartupErrorView";
import { translate } from "./i18n";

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

    const rulesLedger = parseWorkspaceLocation("#rules/ledger");
    expect(rulesLedger).toEqual({ workspace: "rules", module: null, item: "ledger" });

    const firstTool = TOOL_CATALOG.tools[0];
    if (firstTool) {
      const parsedTool = parseWorkspaceLocation(`#tools/${firstTool.id}`);
      expect(parsedTool).toEqual({ workspace: "tools", module: null, item: firstTool.id });
    }
  });

  test("falls back to DEFAULT_LOCATION on empty or malformed fragments", () => {
    expect(parseWorkspaceLocation("")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#unknown-page")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#architecture/bad_id")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#board/office/not-a-repo/abc")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation("#tools/missing-tool-id")).toEqual(DEFAULT_LOCATION);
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
    expect(translate("zh", "nav.board")).toBe("看板");
    expect(translate("en", "age.minutes", { count: 7 })).toBe("7m");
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

  test("renders shell, navigates across workspaces, and switches locale/theme", async () => {
    const app = await open("./test-entries/ReadyShell.tsx");
    expect(app.texts()).toContain("Board");
    expect(app.texts()).toContain("#board/office");

    await app.press("id:nav-item-worktrees");
    expect(app.texts()).toContain("Worktrees");
    expect(app.texts()).toContain("#worktrees");

    await app.press("id:locale-toggle");
    expect(app.texts()).toContain("看板");
    expect(app.texts()).toContain("工作");

    await app.press("id:theme-toggle");

    await app.press("id:nav-item-architecture");
    expect(app.texts()).toContain("架构");
    expect(app.texts()).toContain("#architecture");
  });
});
