import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1440, height: 1200, colorScheme: "light" } as const;

describe("Environment overview (V3, sample data)", () => {
  test("lists what to fix, the runtimes and the reclaimable space", async () => {
    const app = await open("./EnvironmentOverview.fixture.tsx", OPEN);
    const text = app.texts().join("\n");
    expect(text).toContain("3 to fix, 1 handed to the agent");
    expect(text).toContain("Codex 席位继承了约 20 个 MCP server");
    expect(text).toContain("codex queue · 约 10 秒");
    expect(text).toContain("rh worktrees clean");
    expect(app.shows("id:env-drawer")).toBe(false);
  });

  test("ask the agent fills the drawer and sends nothing until Send", async () => {
    const app = await open("./EnvironmentOverview.fixture.tsx", OPEN);
    await app.press("id:env-ask-codex-mcp");
    expect(app.shows("id:env-drawer")).toBe(true);
    expect(app.shows("id:env-prefilled")).toBe(true);
    expect(app.texts().join("\n")).not.toContain("sent:");
    await app.press("id:env-drawer-send");
    expect(app.texts().join("\n")).toContain("sent:Codex 席位改用 rh mail CLI 读信");
  });
});
