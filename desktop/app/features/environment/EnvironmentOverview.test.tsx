import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1440, height: 1200, colorScheme: "light" } as const;

describe("Environment overview (V3, sample data)", () => {
  test("lists what to fix, the runtimes and the reclaimable space", async () => {
    const app = await open("./EnvironmentOverview.fixture.tsx", OPEN);
    const text = app.texts().join("\n");
    expect(text).toContain("3 to fix, 1 handed to the agent");
    expect(text).toContain("Codex 席位继承了约 20 个 MCP server");
    expect(text).toContain("codex queue · 约 10 秒");
    expect(app.texts()).toContain("rh worktrees list");
    expect(text).not.toContain("rh worktrees clean");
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

  test("asking about another repair keeps a draft the owner edited", async () => {
    const app = await open("./EnvironmentOverview.fixture.tsx", OPEN);
    await app.press("id:env-ask-codex-mcp");
    await app.type("id:env-drawer-input", "我自己写的话");
    await app.press("id:env-ask-inbox-hook");
    expect(app.texts().join("\n")).not.toContain("给 Claude 和 Pi 装上收信 hook");
    await app.press("id:env-drawer-send");
    const sent = app.texts().find(line => line.startsWith("sent:")) ?? "";
    expect(sent).toContain("我自己写的话");
    expect(sent).not.toContain("给 Claude 和 Pi 装上收信 hook");
  });

  test("a runtime card keeps sign-in and version apart", async () => {
    const app = await open("./EnvironmentOverview.fixture.tsx", OPEN);
    const texts = app.texts();
    expect(texts).toContain("Sign-in");
    expect(texts[texts.indexOf("Version") + 1]).not.toBe("已登录");
  });
});
