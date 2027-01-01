import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import {
  isReleasedGlobalRulesBlock, isReleasedGlobalRulesSection, isReleasedProjectIgnoreBlock,
  isReleasedReferenceConfig, isReleasedPackageScript, withoutReleasedRootRules, readReleasedManagedValues,
} from "../src/effects/upgrade/released-values";
import { RELEASED_PROJECT, releasedRulesBlock } from "./helpers/upgrade-fixtures";
import { legacySections } from "./helpers/released-sections";
import { tmpWorkspace } from "./helpers/repo-fixture";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RELEASED_MANAGED_VALUES_PATH = "assets/released-managed-values.v1.json";

describe("fixed v0.46 cutover ownership proof", () => {
  test("only the final 0.46 release is recorded; its exact rules are known and edits are not", () => {
    const raw = JSON.parse(readFileSync(join(REPO_ROOT, RELEASED_MANAGED_VALUES_PATH), "utf8"));
    expect(raw.releases).toEqual(["v0.46.0"]);
    const template = readFileSync(join(REPO_ROOT, "tests/fixtures/global-rules/released-v0.46.0-template.md"), "utf8");
    for (const [heading, content] of legacySections(template.match(/```md\n([\s\S]*?)\n```/)![1]!)) {
      expect(isReleasedGlobalRulesSection(heading, content), heading).toBe(true);
      expect(isReleasedGlobalRulesSection(heading, content + "\nUser edit."), heading).toBe(false);
    }
    const block = releasedRulesBlock().trimEnd();
    expect(isReleasedGlobalRulesBlock(block, null)).toBe(true);
    expect(isReleasedGlobalRulesBlock(block.replace("Rule 0:", "My rule 0:"), null)).toBe(false);
  });

  test("earlier release bytes do not authorize root, script, documentation or ignore cleanup", () => {
    expect(withoutReleasedRootRules(Buffer.from(RELEASED_PROJECT["CLAUDE.md"]!))).toBeUndefined();
    expect(isReleasedPackageScript("check:context-files", "rh run check-context-files")).toBe(false);
    expect(isReleasedReferenceConfig("design-options", RELEASED_PROJECT["docs/reference-configs/design-options.md"]!)).toBe(false);
    expect(isReleasedProjectIgnoreBlock(RELEASED_PROJECT[".gitignore"]!.trimEnd())).toBe(false);
  });

  test("a missing or malformed released values file fails closed", () => {
    const dir = tmpWorkspace("released-values-file");
    try {
      const valid = JSON.parse(readFileSync(join(REPO_ROOT, RELEASED_MANAGED_VALUES_PATH), "utf8"));
      const { legacySections: _, ...rulesWithoutSections } = valid.globalRulesBlock;
      const file = join(dir, "values.json");
      const rows: Array<readonly [string | null, string]> = [
        [null, "ENOENT"],
        ["{", "invalid JSON"],
        [JSON.stringify({ ...valid, packageScripts: { ...valid.packageScripts, "check:brain": "repo-harness brain check" } }), "$.packageScripts.check:brain must be an array of strings"],
        [JSON.stringify({ ...valid, rootContext: { ...valid.rootContext, legacySections: { "## Testing": ["bad"] } } }), "$.rootContext.legacySections.## Testing must be an array of sha256 fingerprints"],
        [JSON.stringify({ ...valid, globalRulesBlock: rulesWithoutSections }), "$.globalRulesBlock.legacySections must be an object"],
        [JSON.stringify({ ...valid, fleet: { ...valid.fleet, "claude/explorer.md": ["not-a-sha256"] } }), "$.fleet.claude/explorer.md must be an array of sha256 fingerprints"],
      ];
      for (const [text, error] of rows) {
        rmSync(file, { force: true });
        if (text !== null) writeFileSync(file, text);
        expect(() => readReleasedManagedValues(file)).toThrow(error);
      }
      writeFileSync(file, JSON.stringify(valid));
      expect(readReleasedManagedValues(file).packageScripts["check:brain"]).toEqual(valid.packageScripts["check:brain"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
