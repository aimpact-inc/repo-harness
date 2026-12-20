import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1440, height: 1000, colorScheme: "light" } as const;

describe("Pixel office (V3, sample data)", () => {
  test("the building lists every repository floor and the owner's queue", async () => {
    const app = await open("./Office.fixture.tsx", OPEN);
    expect(app.shows("id:office-building-art")).toBe(true);
    const text = app.texts().join("\n");
    for (const name of ["repo-harness", "byok-sdk", "fin-ui", "aiphabee", "AstroZi", "archctx"]) expect(text).toContain(name);
    expect(text).toContain("repo-harness #4349");
  });

  test("a room's desk says in words what the picture shows, and a question is answered in place", async () => {
    const app = await open("./Office.fixture.tsx", OPEN);
    await app.press("id:office-room-repo-harness-4348");
    expect(app.shows("id:office-room-art")).toBe(true);
    let text = app.texts().join("\n");
    expect(text).toContain("#4350 各家 agent 能力实测");
    expect(text).toContain("测 agy");
    await app.press("id:office-choice-d0-shared");
    expect(app.texts().join("\n")).toContain("answer:d0:shared");
    await app.press("id:office-thing-phone");
    text = app.texts().join("\n");
    expect(text).toContain("在总控窗口里说「合并 #4349」");
    expect(app.shows("id:office-pane-phone")).toBe(true);
  });
});
