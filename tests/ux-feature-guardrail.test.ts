import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";

const ROOT = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf-8");
}

describe("UX feature pre-implementation guard", () => {
  test("rh docs show serves the guard on request", () => {
    const shown = spawnSync(
      "bun",
      [join(ROOT, "src/cli/index.ts"), "docs", "show", "ux-feature-guard"],
      { cwd: ROOT, encoding: "utf-8" },
    );
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain("# UX Feature Guard");
  }, 30_000);

  test("the design brief provides a parameterized UX scenario ID", () => {
    const brief = read('assets/templates/design-brief.template.md');
    expect(brief).toContain('UX-{{SLUG}}-P1');
  });

  test("the retired automatic prompt handler stays absent", () => {
    expect(existsSync(join(ROOT, "src/cli/hook/prompt-handler.ts"))).toBe(false);
  });
});
