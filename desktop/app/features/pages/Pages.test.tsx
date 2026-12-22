import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1200, height: 800, colorScheme: "light" } as const;
const SOURCE_URL = "https://claude.ai/artifact/SourceTwo_01";

describe("Desktop Pages workspace", () => {
  test("lists real page entries and renders versions through ArtifactCard", async () => {
    const app = await open("./Pages.fixture.tsx", OPEN);
    await app.waitFor("id:page-source-2");
    await app.waitFor("id:page-claude-source-2");
    const text = app.texts().join("\n");
    expect(text).toContain("Pages");
    expect(text).toContain("Demo page");
    expect(text).toContain("Other page");
    expect(text).toContain("2 versions");
    expect(text).toContain("Version 2");
    expect(text).toContain("Page source two");
    expect(text).toContain("This is the source of the page. Its scripts do not run here.");
    // The list and the card name the page; no third heading repeats it.
    expect(app.texts().filter((line) => line === "Demo page").length).toBe(2);
    expect(app.texts().filter((line) => line === "demo/v0002.html").length).toBe(1);
    expect(app.shows("id:page-claude-source-2")).toBe(true);
    expect(text).toContain("Claude Artifact source");
    expect(text).toContain(SOURCE_URL);
    expect(text).toContain("Source version 7");
    expect(text).toContain("Audience: team");
    await app.press("id:page-item-other");
    await app.waitFor("id:page-source-1");
    const otherText = app.texts().join("\n");
    expect(otherText).toContain("Other page source");
    // The card names the chosen page, and only the list still names the first one.
    expect(app.texts().filter((line) => line === "Other page").length).toBe(2);
    expect(app.texts().filter((line) => line === "Demo page").length).toBe(1);
    expect(app.shows("id:page-claude-source-1")).toBe(false);
    expect(otherText).not.toContain("Claude Artifact source");
    expect(otherText).not.toContain(SOURCE_URL);
    expect(otherText).not.toContain("Source version 7");
    expect(otherText).not.toContain("Audience: team");
  });

  test("drops previous version and repository metadata while the new selection loads", async () => {
    const app = await open("./Pages.fixture.tsx", OPEN);
    await app.waitFor("id:page-source-2");
    await app.waitFor("id:page-claude-source-2");
    expect(app.shows("id:page-claude-source-2")).toBe(true);
    await app.press("label:Previous version");
    await app.waitFor("id:page-source-1");
    let text = app.texts().join("\n");
    expect(text).toContain("Page source one");
    expect(app.shows("id:page-claude-source-1")).toBe(false);
    expect(text).not.toContain(SOURCE_URL);
    expect(text).not.toContain("Source version 7");
    expect(text).not.toContain("Audience: team");

    await app.press("label:Next version");
    await app.waitFor("id:page-source-2");
    await app.waitFor("id:page-claude-source-2");
    expect(app.shows("id:page-claude-source-2")).toBe(true);
    expect(app.texts().join("\n")).toContain(SOURCE_URL);

    await app.press("id:fixture-switch-repo");
    expect(app.shows("id:page-source-1")).toBe(false);
    expect(app.shows("id:page-source-2")).toBe(false);
    text = app.texts().join("\n");
    expect(text).not.toContain("Demo page");
    expect(text).not.toContain("Claude Artifact source");
    expect(text).not.toContain(SOURCE_URL);

    await app.press("id:fixture-release-repo");
    await app.waitUntil(() => app.texts().join("\n").includes("Repo B demo"));
    text = app.texts().join("\n");
    expect(text).toContain("Repo B page three");
    expect(text).not.toContain("Repo B page one");
    expect(text).not.toContain("Page source one");
    expect(text).not.toContain("Claude Artifact source");
    expect(text).not.toContain(SOURCE_URL);
    expect(text).not.toContain("Source version 7");
    expect(text).not.toContain("Audience: team");
  });
});
