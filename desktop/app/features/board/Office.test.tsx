import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1440, height: 1000, colorScheme: "light" } as const;

describe("Pixel office (V3, sample data)", () => {
  test("the building lists every repository floor and the owner's queue", async () => {
    const app = await open("./Office.fixture.tsx", OPEN);
    expect(app.shows("id:office-building-art")).toBe(true);
    const text = app.texts().join("\n");
    for (const name of ["repo-harness", "byok-sdk", "fin-ui", "aiphabee", "AstroZi", "archctx"]) expect(text).toContain(name);
    expect(text).toContain("发布 · PR #4349");
    expect(text).toContain("repo-harness · #4348 席位信箱");
    expect(text).toContain("零散 issue");
    expect(text).toContain("Check 16:00");
    // A red lamp per waiting room, and none elsewhere.
    expect(app.shows("id:office-lamp-repo-harness-4348")).toBe(true);
    expect(app.shows("id:office-lamp-aiphabee-40")).toBe(true);
    expect(app.shows("id:office-lamp-fin-ui-70")).toBe(false);
    // Only rooms with a view open; the others show their names only.
    expect(app.shows("id:office-room-repo-harness-4348")).toBe(true);
    expect(app.shows("id:office-room-byok-sdk-180")).toBe(false);
  });

  test("a room's desk says in words what the picture shows, and a question is answered in place", async () => {
    const app = await open("./Office.fixture.tsx", OPEN);
    await app.press("id:office-room-repo-harness-4348");
    expect(app.shows("id:office-room-art")).toBe(true);
    let text = app.texts().join("\n");
    expect(text).toContain("#4350 各家 agent 能力实测");
    expect(text).toContain("测 agy");
    expect(text).toContain("Codex #4350");
    // The name stands in the middle of its desk.
    const [name, desk] = [app.layout("Pi #4353")!, app.layout("id:office-desk-d3")!];
    expect(Math.abs(name.x + name.width / 2 - desk.x - desk.width / 2)).toBeLessThan(2);
    await app.press("id:office-choice-d0-shared");
    await app.waitFor("id:office-answer-d0");
    expect(app.texts().join("\n")).toContain("answer:d0:shared");
    // The picture and the words agree on each desk: a sign, a lit lamp or the bug.
    for (const sign of ["sign-d0", "lamp-d0", "lamp-d1", "lamp-d2", "bug-d3"]) expect(app.shows(`id:office-desk-${sign}`)).toBe(true);
    for (const sign of ["sign-d1", "bug-d1", "lamp-d3"]) expect(app.shows(`id:office-desk-${sign}`)).toBe(false);
    for (const id of ["door-lamp", "boss", "phone-ring"]) expect(app.shows(`id:office-${id}`)).toBe(true);
    await app.press("id:office-thing-phone");
    text = app.texts().join("\n");
    expect(text).toContain("在总控窗口里说「合并 #4349」");
    // A window that did not open says why, in place.
    await app.press("id:office-pane-phone");
    await app.waitFor("id:office-pane-problem");
    expect(app.texts()).toContain("The window did not open.");
    await app.press("id:office-boss-pace");
    expect(app.shows("id:office-boss-problem")).toBe(true);
    // The accepted answer outlives the inspector.
    await app.press("id:office-desk-d0");
    expect(app.texts().join("\n")).toContain("Answered “共享 server”");
    expect(app.shows("id:office-choice-d0-shared")).toBe(false);
  });
});
