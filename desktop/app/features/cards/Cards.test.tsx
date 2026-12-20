import { describe, expect, open, test } from "nsh/test";

const OPEN = { platform: "macos", width: 1100, height: 900, colorScheme: "light" } as const;

describe("Desktop card rendering", () => {
  test("renders all five card types from the rh schema with nsh-dev-ui", async () => {
    const app = await open("./Cards.fixture.tsx", OPEN);
    const text = app.texts().join("\n");
    expect(text).toContain("Proceed with the page?");
    expect(text).toContain("Apply change?");
    expect(text).toContain("repository worktree");
    expect(text).toContain("Page plan");
    expect(text).toContain("Store the page");
    expect(text).toContain("src/core/operator/pages.ts (+1 -1)");
    expect(text).toContain("+Added line");
    expect(text).toContain("Demo page");
    expect(text).toContain("<h1>Hello</h1>");
    expect(app.shows("id:card-permission-req-1-approve")).toBe(false);
    expect(app.shows("id:card-permission-req-1-reject")).toBe(false);
  });
});
