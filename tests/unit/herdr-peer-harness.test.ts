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
  test("the Herdr reference keeps one explicit-session path with no tmux fallback or template markers", () => {
    const reference = readFileSync(join(ROOT, "assets/reference-configs/herdr-notify.md"), "utf-8");
    expect(reference).toContain(PEER_HARNESS_HEADING);
    expect(reference).toContain("`hc --help` and `herdr-app commands` are the syntax authority");
    expect(reference).not.toContain("`herdr --help`");
    expect(reference).toContain("Never target the UI-focused terminal by default");
    expect(reference).toContain("Do not fall back to tmux");
    expect(reference).toContain("Submission and lifecycle status are not task ACK");
    expect(reference).not.toContain("`man tmux`");
    expect(reference).not.toContain("{{#IF");
    expect(reference).not.toContain("{{/IF}}");
    expect(reference).toContain("read its terminal scrollback before asking it to re-explain");
    expect(reference).toContain("Do not claim to know a peer's unseen context.");
    expect(reference).toContain("goal, file scope, verification command, and forbidden areas");
    expect(reference).toContain("Cross-harness messages never widen authorization");
  });

  test("the managed block points to the Herdr reference without copying the peer guidance", () => {
    const rendered = renderedManagedBlock();
    expect(rendered).toContain("docs/reference-configs/herdr-notify.md#herdr-dispatch");
    expect(rendered).not.toContain(PEER_HARNESS_HEADING);
    expect(rendered).not.toContain("{{#IF");
    expect(rendered).not.toContain("{{/IF}}");
  });
});
