import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, withTempRepo } from "../helpers/repo-fixture";

test("provider verification delegates only to the merge gate for the requested base", () => {
  withTempRepo("verify-provider-", (repo) => {
    const bun = join(repo, "record-argv");
    writeFileSync(bun, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const scripts = join(import.meta.dir, "../../scripts");
    const result = run("bash", [join(scripts, "verify-sprint.sh"), "--base", "origin/main"], repo, {
      REPO_HARNESS_BUN_BIN: bun,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([join(scripts, "merge-gate.ts"), "run", "--base", "origin/main"]);
  });
});
