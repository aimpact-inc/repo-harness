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

  test("the sample queue renders oldest first", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    const texts = app.texts();
    const at = (title: string) => texts.indexOf(title);
    expect(at("aiphabee 首页改版计划 r3")).toBeGreaterThan(-1);
    expect(at("aiphabee 首页改版计划 r3")).toBeLessThan(at("合并 PR #4349 · 席位信箱 PRD"));
    expect(at("合并 PR #4349 · 席位信箱 PRD")).toBeLessThan(at("agy 先测共享 server，还是每个席位起私有 server？"));
  });

  test("an ordinary question says answered only after the answer is accepted", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    await app.press("id:home-wait-choice-q-21-shared");
    await app.waitFor("id:home-wait-answer-q-21");
    expect(app.texts().join("\n")).toContain("Answered “共享 server”");
    expect(app.texts().join("\n")).toContain("answer:q-21:shared");
  });

  test("a refused answer leaves the question open", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    await app.press("id:home-fixture-refuse");
    await app.press("id:home-wait-choice-q-21-shared");
    await app.waitFor("text:refused:q-21:shared");
    expect(app.shows("id:home-wait-answer-q-21")).toBe(false);
    expect(app.shows("id:home-wait-choice-q-21-shared")).toBe(true);
  });

  test("an empty queue says nothing waits only when the count is known zero", async () => {
    const app = await open("./HomeOverview.fixture.tsx", OPEN);
    await app.press("id:home-fixture-unknown");
    expect(app.texts()).toContain("Not every repository has reported what waits for you.");
    expect(app.texts()).not.toContain("Nothing waits for you.");
    await app.press("id:home-fixture-zero");
    expect(app.texts()).toContain("Nothing waits for you.");
    expect(app.texts()).not.toContain("Not every repository has reported what waits for you.");
    expect(app.texts()).toContain("0 waiting for you");
    expect(app.texts().join("\n")).not.toContain("workers running");
  });
});
