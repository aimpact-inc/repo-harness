import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1200, height: 800, colorScheme: "light" } as const;

describe("Desktop Pages workspace", () => {
  test("lists real page entries and renders versions through ArtifactCard", async () => {
    const app = await open("./Pages.fixture.tsx", OPEN);
    await app.waitFor("id:page-source-2");
    const text = app.texts().join("\n");
    expect(text).toContain("Pages");
    expect(text).toContain("Demo page");
    expect(text).toContain("Other page");
    expect(text).toContain("2 versions");
    expect(text).toContain("Page source two");
    expect(text).toContain("HTML source; the CSP shell disables scripts.");
    await app.press("id:page-item-other");
    await app.waitFor("id:page-source-1");
    expect(app.texts().join("\n")).toContain("Other page source");
  });
});
