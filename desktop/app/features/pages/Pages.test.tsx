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

  test("drops the previous repository selection and data while the new repository loads", async () => {
    const app = await open("./Pages.fixture.tsx", OPEN);
    await app.waitFor("id:page-source-2");
    await app.press("label:Previous version");
    await app.waitFor("id:page-source-1");
    expect(app.texts().join("\n")).toContain("Page source one");

    await app.press("id:fixture-switch-repo");
    expect(app.shows("id:page-source-1")).toBe(false);
    expect(app.shows("id:page-source-2")).toBe(false);
    expect(app.texts().join("\n")).not.toContain("Demo page");

    await app.press("id:fixture-release-repo");
    await app.waitUntil(() => app.texts().join("\n").includes("Repo B demo"));
    const text = app.texts().join("\n");
    expect(text).toContain("Repo B page three");
    expect(text).not.toContain("Repo B page one");
    expect(text).not.toContain("Page source one");
  });
});
