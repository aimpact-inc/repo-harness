import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1440, height: 1100, colorScheme: "light" } as const;

describe("Home overview (V3, sample data)", () => {
  test("shows waits oldest first with one action each and no approve button", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    const text = app.texts().join("\n");
    expect(text).toContain("agy 先测共享 server，还是每个席位起私有 server？");
    expect(text).toContain("在总控窗口里说「合并 #4349」");
    expect(text).toContain("Open the orchestrator window");
    expect(text).toContain("parent #4348 · 3/8");
    expect(text).toContain("会派 #4351，收 #4350 的结果");
    expect(text).not.toContain("Approve");
    expect(app.shows("id:home-wait-pane-pr-4349")).toBe(true);
  });

  test("an ordinary question is answered in place", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    await app.press("id:home-wait-choice-q-21-shared");
    expect(app.texts().join("\n")).toContain("Answered “共享 server”");
    expect(app.texts().join("\n")).toContain("answer:q-21:shared");
  });
});
