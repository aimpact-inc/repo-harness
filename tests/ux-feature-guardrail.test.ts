import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";

const ROOT = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf-8");
}

describe("UX feature pre-implementation guard", () => {
  test("keeps the convention available on explicit request without a workflow stage gate", () => {
    const assetFlow = read("assets/reference-configs/agentic-development-flow.md");

    expect(assetFlow).toContain("Ordinary tasks live in the PR description");
    expect(assetFlow).toContain("Ordinary work has no plan/contract/review/notes");

    const shown = spawnSync(
      "bun",
      [join(ROOT, "src/cli/index.ts"), "docs", "show", "ux-feature-guard"],
      { cwd: ROOT, encoding: "utf-8" },
    );
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain("# UX Feature Guard");
  }, 30_000);

  test('retains the guard schema in the optional package design brief without automatic projection', () => {
    const brief = read('assets/templates/design-brief.template.md');
    for (const field of ['## UX Feature Guard', 'Exact payload acted on', '### Authority & Reuse Map',
      '### Observable & Copy Contract', 'Positive, negative, and authority-failure Given/When/Then scenarios',
      'UX-{{SLUG}}-P1', 'Carry these IDs unchanged into the task contract']) expect(brief).toContain(field);
    expect(brief).toContain('Optional document');
  });

  test("keeps explicit PRD guidance while retiring automatic prompt guard advice", () => {
    const prd = read("assets/skills/repo-harness-product/references/prd.md");


    expect(prd).toContain("first read `rh docs show ux-feature-guard`");
    expect(prd).toContain("do not restate or replace that field schema in the PRD");
    expect(existsSync(join(ROOT, "src/cli/hook/prompt-handler.ts"))).toBe(false);
  });
});
