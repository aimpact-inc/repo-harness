import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { mergeManagedBlock, renderGlobalRulesBlock } from "../../src/cli/installer/global-context";

const ROOT = join(import.meta.dir, "..", "..");
const PEER_HARNESS_HEADING = "## Peer Harness Collaboration";

function renderedManagedBlock(): string {
  const block = renderGlobalRulesBlock(ROOT, { preset: "en", instruction: "Use English to report to user." });
  return mergeManagedBlock("", block, ROOT).content;
}

describe("required herdr peer-harness guidance", () => {
  test("the Herdr reference keeps terminal targeting and authorization limits", () => {
    const reference = readFileSync(join(ROOT, "assets/reference-configs/herdr-notify.md"), "utf-8");
    expect(reference).toContain(PEER_HARNESS_HEADING);
    expect(reference).toContain("Never target the UI-focused terminal by default");
    expect(reference).not.toContain("{{#IF");
    expect(reference).not.toContain("{{/IF}}");
    expect(reference).toContain("Cross-harness messages never widen authorization");
  });

  test("the managed block points to the Herdr reference without copying the peer guidance", () => {
    const rendered = renderedManagedBlock();
    expect(rendered).toContain("rh docs show herdr-notify");
    expect(rendered).not.toContain(PEER_HARNESS_HEADING);
    expect(rendered).not.toContain("{{#IF");
    expect(rendered).not.toContain("{{/IF}}");
  });
});
