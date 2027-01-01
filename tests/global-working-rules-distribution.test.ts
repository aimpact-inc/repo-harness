import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  applyGlobalContextRefresh,
  formatGlobalContextWrite,
  globalContextPath,
  inspectGlobalContext,
  languageInstruction,
  mergeManagedBlock,
  planGlobalRulesAdoption,
  preflightGlobalContextRefresh,
  renderGlobalRulesBlock,
  renderHarnessWorkflowBlock,
  SHIPPED_GLOBAL_RULES_H1,
  SHIPPED_GLOBAL_RULES_SECTIONS,
  type ReportingLanguagePreset,
} from "../src/cli/installer/global-context";
import { REPORTING_PRESETS } from "../src/core/host-config/reporting-languages";
import { AntigravityHooksPathError, openHostConfigGate } from "../src/effects/host-config/gate";
import { legacySections } from "./helpers/released-sections";
import { releasedRulesBlock } from "./helpers/upgrade-fixtures";
import { insertMarkedBlock, removeMarkedBlock } from "../src/core/host-config/marked-block";
import { isReleasedGlobalRulesSection } from "../src/effects/upgrade/released-values";
import { withTempRepo } from "./helpers/repo-fixture";

const ROOT = join(import.meta.dir, "..");
const workflow = renderHarnessWorkflowBlock(ROOT);
const TEMPLATE_PATH = "docs/reference-configs/global-working-rules.md";
const ASSETS_TEMPLATE = join(ROOT, TEMPLATE_PATH);
const MOVED_SECTIONS = ["Sub-agent Delegation", "Peer Harness Collaboration", "Review Trigger Discipline"];

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

describe("global working rules distribution", () => {
  /**
   * The managed block is English except for the completion-summary label, which
   * a Chinese-reporting user reads as a literal section title. Rendering is
   * driven by the init reporting preset, so both directions are pinned here.
   */
  function renderedManagedBlock(preset: ReportingLanguagePreset, instruction: string): string {
    return mergeManagedBlock("", renderGlobalRulesBlock(ROOT, { preset, instruction }), ROOT).content;
  }

  test("the default rendering keeps the English completion-summary label", () => {
    const rendered = renderedManagedBlock("en", "Use English to report to user.");
    expect(countOccurrences(rendered, "include a short `Next cut` section")).toBe(1);
    expect(rendered).toContain(
      "Use `Next cut: <direction>. Reason: <open loop>. Entry: <path/command/verification surface>.`",
    );
    expect(rendered).not.toContain("下一刀");
  });

  test("the shipped managed template fits 8 KiB and 90 lines and points to the moved rules", () => {
    const template = readFileSync(ASSETS_TEMPLATE, "utf-8").match(/^```md\n([\s\S]*?)^```$/m)![1]!;
    expect(Buffer.byteLength(template, "utf-8")).toBeLessThanOrEqual(8192);
    expect(ruleLineCount(template)).toBeLessThanOrEqual(90);
    // A user-level rule has no repository, so it names the packaged documents.
    expect(template).toContain("rh docs show herdr-notify");
    expect(template).toContain("rh docs show agentic-development-flow");
    for (const title of MOVED_SECTIONS) expect(template).not.toContain(`## ${title}\n`);
  });

  test("the managed block ships all six Test Budget rules without manual volume commands", () => {
    const rendered = renderedManagedBlock("en", "Use English to report to user.");
    const budget = sectionBody(rendered, "Test Budget");
    expect(SHIPPED_GLOBAL_RULES_SECTIONS).toContain("Test Budget");
    expect(budget).toBe(sectionBody(readFileSync(ASSETS_TEMPLATE, "utf-8"), "Test Budget"));
    expect(budget.match(/^- /gm)).toHaveLength(6);
    expect(rendered).not.toContain("git diff --numstat");
  });

  test("the zh-CN rendering substitutes the completion-summary label once per mention", () => {
    const rendered = renderedManagedBlock("zh-CN", "Use Chinese to report to user.");
    expect(countOccurrences(rendered, "include a short `下一刀` section")).toBe(1);
    expect(rendered).toContain("Use `下一刀: <direction>. Reason: <open loop>. Entry: <path/command/verification surface>.`");
    expect(rendered).not.toContain("Next cut");
  });

  // Sync replaces legacy copies only by exact shipped title. A template
  // section missing from the list would be kept as user content forever.
  test("the shipped section title list covers every heading of the managed template", () => {
    const raw = readFileSync(ASSETS_TEMPLATE, "utf-8");
    const template = raw.match(/```md\n([\s\S]*?)\n```/)?.[1] ?? "";
    const h1 = [...template.matchAll(/^# (.+?)\s*$/gm)].map((match) => match[1]);
    const h2 = [...template.matchAll(/^## (.+?)\s*$/gm)].map((match) => match[1]);
    expect(h1).toEqual([SHIPPED_GLOBAL_RULES_H1]);
    expect(h2.length).toBeGreaterThan(0);
    for (const title of h2) expect(SHIPPED_GLOBAL_RULES_SECTIONS).toContain(title);
  });

  test("a heading inside a fence is not a section, and only the same fence closes it", () => {
    const content = ["## Mine", "```", "~~~", "## Reporting", "```", "end", ""].join("\n");
    expect(inspectGlobalContext(content, ROOT).state).toBe("no-rules");
    const block = renderGlobalRulesBlock(ROOT, { preset: "en", instruction: "Use English to report to user." });
    const merged = mergeManagedBlock(content, block, ROOT);
    expect(merged.replaced).toEqual([]);
    expect(merged.content).toBe(`${content.trimEnd()}\n\n${block}`);
  });

  test.each(["$$", "$&", "$`", "$'"])("custom instructions preserve literal replacement token %s", (token) => {
    const instruction = `Use English. Preserve literal ${token} in code examples.`;
    const rendered = renderedManagedBlock("custom", instruction);
    expect(rendered.split("\n")).toContain(`- ${instruction}`);
    expect(countOccurrences(rendered, "# Global Working Rules")).toBe(1);
    const inspection = inspectGlobalContext(rendered + "\n" + workflow, ROOT);
    expect(inspection.state).toBe("managed-current");
    expect(inspection.language).toEqual({ preset: "custom", instruction });
    expect(mergeManagedBlock(rendered, renderGlobalRulesBlock(ROOT, inspection.language!), ROOT).content).toBe(rendered);
  });

  test("every reporting preset renders a block that decodes to the same preset", () => {
    for (const preset of REPORTING_PRESETS) {
      const block = renderGlobalRulesBlock(ROOT, { preset, instruction: languageInstruction(preset) });
      expect(inspectGlobalContext(block + "\n" + workflow, ROOT)).toMatchObject({ state: "managed-current", language: { preset } });
    }
  });

  test("the rendered block records its reporting-language inputs", () => {
    const rendered = renderedManagedBlock("zh-CN", "Use Chinese to report to user.");
    expect(rendered).toContain(
      '<!-- repo-harness reporting-language: {"preset":"zh-CN","instruction":"Use Chinese to report to user."} -->',
    );
  });

  test("the host blocks carry migration, owner, publication and documentation rules", () => {
    const global = renderedManagedBlock("en", "Use English to report to user.");
    expect(global).toContain("one-shot migration");
    expect(global).toContain("deletion that git cannot restore");
    expect(global).toContain("After the user agrees the plan");
    expect(workflow).toContain("`publication.acceptance_merge` `off`");
    expect(workflow).toContain(".ai/harness/policy.json#documentation.language");
  });

  // Merge semantics moved here from init, which no longer writes host files;
  // `rh update` applies the same merge inside its host transaction.
  const AGENTS_PATH = "/fixture-home/.codex/AGENTS.md";
  const zhBlock = () => renderGlobalRulesBlock(ROOT, { preset: "zh-CN", instruction: "Use Chinese to report to user." });

  test("merges the managed block beside user content and a second merge is unchanged", () => {
    const first = mergeManagedBlock("user content\n", zhBlock(), ROOT);
    const second = mergeManagedBlock(first.content, zhBlock(), ROOT);
    expect(formatGlobalContextWrite(AGENTS_PATH, "user content\n", first)).toBe(`appended:${AGENTS_PATH}`);
    expect(formatGlobalContextWrite(AGENTS_PATH, first.content, second)).toBe(`unchanged:${AGENTS_PATH}`);
    const codex = first.content;
    expect(codex).toContain("user content");
    expect(codex).toContain("<!-- BEGIN: repo-harness global-working-rules -->");
    expect(codex).toContain(
      "<!-- repo-harness manages this block; sync overwrites edits inside the markers. Keep personal rules outside the markers. -->",
    );
    expect(codex).toContain("- Use Chinese to report to user.");
    expect(codex).toContain(
      '<!-- repo-harness reporting-language: {"preset":"zh-CN","instruction":"Use Chinese to report to user."} -->',
    );
    expect(inspectGlobalContext(codex + "\n" + workflow, ROOT).state).toBe("managed-current");
  });

  test("refreshes the block without changing the user suffix or the final newline state", () => {
    const block = zhBlock().trimEnd();
    const refreshed = block.replace("- Use Chinese to report to user.", "- Updated reporting rule.");
    const suffix = "\n\r\nuser notes";
    const current = block.replaceAll("\n", "\r\n") + suffix;
    expect(mergeManagedBlock(current, refreshed, ROOT, block.replaceAll("\n", "\r\n")).content)
      .toBe(refreshed.replaceAll("\n", "\r\n") + suffix);
  });

  test("blocks the merge when repo-harness markers are unbalanced", () => {
    const duplicated = [
      "<!-- BEGIN: repo-harness global-working-rules -->",
      "# Global Working Rules",
      "- one",
      "<!-- END: repo-harness global-working-rules -->",
      "",
      "<!-- BEGIN: repo-harness global-working-rules -->",
      "# Global Working Rules",
      "- two",
      "<!-- END: repo-harness global-working-rules -->",
      "",
    ].join("\n");
    const merged = mergeManagedBlock(duplicated, zhBlock(), ROOT);
    expect(merged.status).toBe("blocked-unbalanced");
    expect(merged.content).toBe(duplicated);
  });

  const releasedTemplate = readFileSync(join(ROOT, "tests/fixtures/global-rules/released-v0.46.0-template.md"), "utf-8").replace(/\r\n/g, "\n");
  const released = new Map(legacySections(releasedTemplate.match(/```md\n([\s\S]*?)\n```/)![1]!));

  test("the tracked v0.46.0 template contains only release-ledger sections", () => {
    expect(released.has(`# ${SHIPPED_GLOBAL_RULES_H1}`)).toBe(true);
    for (const [heading, text] of released) expect(isReleasedGlobalRulesSection(heading, text), heading).toBe(true);
  });

  test.each([false, true])("syncs a v0.46.0 file with its original reporting language and copies only edits (edited=%s)", (edited) => {
    withTempRepo("rh-released-global-rules", (fixture) => {
      const templatePath = join(fixture, TEMPLATE_PATH);
      mkdirSync(join(fixture, "docs/reference-configs"), { recursive: true });
      writeFileSync(templatePath, releasedTemplate.replace("Rule 0: You may spend", "Rule 0: You can spend"));
      writeFileSync(join(fixture, "docs/reference-configs/harness-workflow.md"), readFileSync(join(ROOT, "docs/reference-configs/harness-workflow.md")));
      const language = { preset: "en", instruction: "Use English to report to user." } as const;
      const oldBlock = releasedRulesBlock(language);
      const newBlock = renderGlobalRulesBlock(fixture, language);
      expect(oldBlock).not.toBe(newBlock);

      const home = join(fixture, "home");
      const target = globalContextPath(home, "codex");
      mkdirSync(join(home, ".codex"), { recursive: true });
      const prefix = "# Personal rules\n\n";
      const suffix = "\n## Personal notes\n";
      const sourceBlock = edited ? oldBlock.replace("## Code Ownership", "## My code ownership rules") : oldBlock;
      const original = prefix + sourceBlock + suffix;
      writeFileSync(target, original);

      const plan = preflightGlobalContextRefresh(fixture, home, ["codex"], undefined);
      expect(plan.files[0]?.outcome).toBe("write");
      const applied = applyGlobalContextRefresh(plan, home);
      expect(applied.status).toBe("ok");
      expect(readFileSync(target, "utf-8")).toBe(prefix + newBlock + suffix + "\n" + workflow);
      const ledger = JSON.parse(readFileSync(join(home, ".repo-harness/config/ledger.json"), "utf8"));
      expect(ledger.recovery).toHaveLength(edited ? 1 : 0);
      expect(countOccurrences(applied.detail, "replaced-edited:")).toBe(edited ? 1 : 0);
      if (edited) {
        const copy = join(home, ".repo-harness/config/vault", ledger.recovery[0].sha256.slice(7));
        expect(readFileSync(copy, "utf8")).toBe(original);
        expect(applied.detail).toContain(copy);
      }
      const inode = lstatSync(target).ino;
      expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(fixture, home, ["codex"], undefined), home).detail).toBe(`unchanged:${target}`);
      expect(lstatSync(target).ino).toBe(inode);
    });
  });

  test("replaces a released legacy rules copy and keeps an edited one", () => {
    const ownedSections = ["Sufficiency and Stop Boundaries", "Progressive Due Diligence"];
    const shipped = ["# Global Working Rules", ...ownedSections.map((title) => `## ${title}`)];
    const existing = `${shipped.map((heading) => released.get(heading)).join("\n\n")}\n`;
    const merged = mergeManagedBlock(existing, zhBlock(), ROOT);
    expect(formatGlobalContextWrite(AGENTS_PATH, existing, merged)).toBe(
      `migrated-legacy:${AGENTS_PATH} (replaced: Global Working Rules, ${ownedSections.join(", ")}; kept user sections: none)`,
    );
    expect(merged.content).toBe(zhBlock());
    expect(inspectGlobalContext(merged.content + "\n" + workflow, ROOT).state).toBe("managed-current");

    const edited = ["# Global Working Rules", "", "- Custom user-owned rule.", ""].join("\n");
    const kept = mergeManagedBlock(edited, zhBlock(), ROOT);
    expect(kept.content).toBe(`${edited}\n${zhBlock()}`);
    expect(formatGlobalContextWrite(AGENTS_PATH, edited, kept)).toBe(
      `appended:${AGENTS_PATH} (kept edited sections: Global Working Rules; they differ from every released section, so sync does not change them)`,
    );
  });

  test("replaces an edited block in place and flags it for recovery", () => {
    const edited = zhBlock().replace("- Use Chinese to report to user.", "- Use Chinese to report to user. My edit.");
    const content = `user content\n\n${edited}`;
    expect(mergeManagedBlock(content, zhBlock(), ROOT)).toMatchObject({ status: "written", editedBlock: true, content: `user content\n\n${zhBlock()}` });
    expect(inspectGlobalContext(content, ROOT).state).toBe("managed-stale");
    expect(planGlobalRulesAdoption(content, ROOT)).toBeNull();
    // A released block needs no template: a missing package root still proves it.
    expect(planGlobalRulesAdoption(releasedRulesBlock(), join(ROOT, "missing-package-root"))).toMatchObject({ kind: "created", backup: null });
    const crlf = `user content\r\n\r\n${zhBlock().replace(/\n/g, "\r\n")}`;
    const removal = removeMarkedBlock(crlf, "global-working-rules");
    expect(crlf.slice(0, removal.at) + crlf.slice(removal.at + removal.removed.length)).toBe("user content\r\n");
  });

  test("a marked block insert and its removal give back the original bytes", () => {
    const block = zhBlock().trimEnd();
    for (const original of ["", "abc", "abc\n", "abc\n\n\n", "\n", "# me\r\nline\r\n", "x\n  \n"]) {
      const insert = insertMarkedBlock(original, block);
      const written = original.slice(0, insert.at) + insert.inserted + original.slice(insert.at);
      const removal = removeMarkedBlock(written, "global-working-rules");
      expect(written.slice(0, removal.at) + written.slice(removal.at + removal.removed.length)).toBe(original);
    }
  });

  test("migrates a mixed legacy file and keeps a custom sentence refreshable", () => {
    const userBefore = "## CodeGraph\n\nUse codegraph first.\n\n";
    const userAfter = "## Disk hygiene\n\nKeep the disk clean.\n";
    const existing = [
      userBefore,
      `${released.get("# Global Working Rules")}\n\n`,
      `${released.get("## Reporting")}\n\n`,
      userAfter,
    ].join("");
    const instruction = "Report in French --> keep code terms in English.";
    const block = renderGlobalRulesBlock(ROOT, { preset: "custom", instruction });
    const merged = mergeManagedBlock(existing, block, ROOT);
    expect(formatGlobalContextWrite(AGENTS_PATH, existing, merged)).toBe(
      `migrated-legacy:${AGENTS_PATH} (replaced: Global Working Rules, Reporting; kept user sections: CodeGraph, Disk hygiene)`,
    );
    expect(merged.content).toBe(`${userBefore}${block}\n${userAfter}`);
    expect(merged.content).toContain(`- ${instruction}`);
    expect(merged.content).not.toContain('"instruction":"Report in French -->');
    const inspection = inspectGlobalContext(merged.content + "\n" + workflow, ROOT);
    expect(inspection.state).toBe("managed-current");
    expect(inspection.language).toEqual({ preset: "custom", instruction });
  });

  test("a new workflow template refreshes all selected hosts through independent ledger fragments", () => {
    withTempRepo("rh-workflow-update", (root) => {
      const home = join(root, "home");
      const hosts = ["claude", "codex", "pi", ...(process.platform === "win32" ? [] : ["antigravity"] as const)] as const;
      const dir = join(root, "docs/reference-configs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, TEMPLATE_PATH), readFileSync(ASSETS_TEMPLATE));
      const template = "docs/reference-configs/harness-workflow.md";
      writeFileSync(join(root, template), readFileSync(join(ROOT, template), "utf8").replaceAll("\r\n", "\n").replace("# repo-harness Workflow\n\nThese", "# Previous workflow\n\nThese"));
      const gate = openHostConfigGate({ env: { HOME: home } });
      expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root, home, hosts, "en"), home).status).toBe("ok");
      const before = hosts.map(host => readFileSync(globalContextPath(home, host), "utf8"));
      const plan = preflightGlobalContextRefresh(ROOT, home, hosts, undefined, true);
      expect(plan.files.map(file => file.outcome)).toEqual(hosts.map(() => "write"));
      const result = applyGlobalContextRefresh(plan, home);
      expect(result.status).toBe("ok");
      expect(result.detail).not.toContain("replaced-edited:");
      hosts.forEach((host, i) => {
        const path = globalContextPath(home, host);
        expect(readFileSync(path, "utf8")).toBe(before[i]!.replace("# Previous workflow", "# repo-harness Workflow"));
        expect(gate.recorded(path).map(record => record.selector).sort()).toEqual(["global-working-rules", "harness-workflow"]);
      });
    });
  });

  test("workflow recovery saves the whole file and preserves sibling bytes on refresh and filtered removal", () => {
    withTempRepo("rh-workflow-recovery", (home) => {
      const path = globalContextPath(home, "codex");
      mkdirSync(join(home, ".codex"), { recursive: true });
      const rules = zhBlock().replaceAll("\n", "\r\n");
      const current = rules + "\r\n" + workflow.replaceAll("\n", "\r\n");
      const edited = current.replace("# repo-harness Workflow", "# Mine");
      writeFileSync(path, edited);
      const plan = preflightGlobalContextRefresh(ROOT, home, ["codex"], undefined);
      const result = applyGlobalContextRefresh(plan, home);
      expect(result.status).toBe("ok");
      expect(readFileSync(result.detail.match(/copy: ([^;]+);/)![1]!, "utf8")).toBe(edited);
      expect(readFileSync(path, "utf8")).toBe(current);
      writeFileSync(path, edited);
      const gate = openHostConfigGate({ env: { HOME: home } });
      const [removed] = gate.revert([path], { selectors: ["harness-workflow"] });
      expect(removed!.recovery!.selectors).toEqual(["harness-workflow"]);
      expect(readFileSync(removed!.recovery!.copy, "utf8")).toBe(edited);
      expect(readFileSync(path, "utf8")).toBe(rules);
    });
  });

  test.skipIf(process.platform === "win32")("antigravity host maps to ~/.gemini/config/AGENTS.md, syncs through the gate, and refuses symlinks", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rh-antigravity-global-context-")));
    try {
      const target = globalContextPath(home, "antigravity");
      expect(target).toBe(join(home, ".gemini", "config", "AGENTS.md"));
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      writeFileSync(target, "# User header\n");
      const plan = preflightGlobalContextRefresh(ROOT, home, ["antigravity"], "en");
      expect(plan.files[0]?.outcome).toBe("write");
      const applied = applyGlobalContextRefresh(plan, home);
      expect(applied.status).toBe("ok");
      const written = readFileSync(target, "utf8");
      expect(written).toContain("# User header\n");
      expect(written).toContain("Use English to report to user.");
      expect(inspectGlobalContext(written, ROOT).state).toBe("managed-current");

      // Symlinked AGENTS.md fails closed before reading.
      const linked = join(home, "external-agents.md");
      writeFileSync(linked, "# External\n");
      rmSync(target);
      symlinkSync(linked, target);
      expect(() => preflightGlobalContextRefresh(ROOT, home, ["antigravity"], "en")).toThrow(AntigravityHooksPathError);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

const RULE_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
const SHARED_SECTIONS = ["Workflow", "Code Optimization Principles", "Testing", "Writing", "UI"];

function rootRules(file: (typeof RULE_FILES)[number]): string {
  return readFileSync(join(ROOT, file), "utf-8");
}

function ruleLineCount(content: string): number {
  return content.replace(/\n$/, "").split("\n").length;
}

function sectionBody(content: string, title: string): string {
  const start = content.indexOf("## " + title + "\n");
  if (start === -1) return "";
  const body = content.slice(start + title.length + 4);
  const next = body.search(/^## /m);
  return next === -1 ? body : body.slice(0, next);
}

describe("root rule invariants", () => {
  test("root rule files stay standalone regular files within the 35-line and 4000-byte budget", () => {
    for (const file of RULE_FILES) {
      const stat = lstatSync(join(ROOT, file));
      const content = rootRules(file);
      expect(stat.isFile(), file).toBe(true);
      expect(stat.isSymbolicLink(), file).toBe(false);
      expect(ruleLineCount(content), file).toBeLessThanOrEqual(35);
      expect(Buffer.byteLength(content, "utf-8"), file).toBeLessThanOrEqual(4000);
    }
  });

  test("both root files repeat every shared invariant and keep host guidance separate", () => {
    const [claude, agents] = RULE_FILES.map(rootRules);
    const shared = (content: string) => content.split(/\n## (?:Claude Code|Codex)\n/)[0]!;
    expect(shared(claude)).toBe(shared(agents));
    for (const section of SHARED_SECTIONS) {
      expect(sectionBody(claude, section), section).not.toBe("");
      expect(sectionBody(agents, section), section).not.toBe("");
    }
    expect(claude).toContain("## Claude Code");
    expect(claude).not.toContain("## Codex\n");
    expect(agents).toContain("## Codex");
    expect(agents).not.toContain("## Claude Code\n");
    expect(claude).toContain("~/.claude/settings.json");
    expect(claude).not.toContain("~/.codex/hooks.json");
    expect(agents).toContain("~/.codex/hooks.json");
    expect(agents).not.toContain("~/.claude/settings.json");
  });

  test("both host files point to the live flow reference without retired skill links", () => {
    for (const file of RULE_FILES) {
      const content = rootRules(file);
      expect(content).toContain("docs/reference-configs/agentic-development-flow.md");
      expect(content).not.toContain("repo-harness-issue-flow");
      expect(content).not.toContain("docs/issue-flow.md");
    }
  });

  test("both host files name the architecture targets and skill", () => {
    for (const file of RULE_FILES) {
      const content = rootRules(file);
      expect(content).toContain("`docs/architecture/archimap.html`");
      expect(content).toContain("`docs/architecture/modules/`");
      expect(content).toContain("`repo-harness-architecture`");
    }
  });

  test("both root files keep the hard boundaries and the risk-tier rule", () => {
    for (const file of RULE_FILES) {
      const content = rootRules(file);
      expect(content).toContain("The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets");
      expect(content).toContain("Merge to main with no per-PR ask when the owner asks or rule (2) or (3) applies; a red `Required / CI` blocks it");
      expect(content).toContain("`publication.acceptance_merge` `off` on the PR base stops rule merges.");
      expect(content).toContain("A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it.");
      expect(content).toContain("[Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk)");
      expect(content).toContain("Changing implementation and test assertions together does not raise the tier.");
    }
  });

  test("every relative Markdown link in the root files resolves on disk", () => {
    for (const file of RULE_FILES) {
      for (const match of rootRules(file).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1]!;
        if (/^(?:https?:|mailto:|#)/.test(target)) continue;
        expect(existsSync(join(ROOT, target.split("#")[0]!)), file + ": " + target).toBe(true);
      }
    }
  });

  test("documents that linked the retired flow page no longer link the retired skill", () => {
    const spec = readFileSync(join(ROOT, "docs/spec.md"), "utf-8");
    const rootSkill = readFileSync(join(ROOT, "SKILL.md"), "utf-8");
    const control = readFileSync(join(ROOT, "docs/control-bot-boundary.md"), "utf-8");
    expect(spec).toContain("docs/reference-configs/agentic-development-flow.md");
    expect(spec).not.toContain("docs/issue-flow.md");
    expect(spec).not.toContain("repo-harness-issue-flow");
    expect(rootSkill).not.toContain("(issue-flow.md)");
    expect(rootSkill).not.toContain("repo-harness-issue-flow");
    expect(rootSkill).not.toContain("bot-onboarding.md");
    expect(control).not.toContain("bot-onboarding.md");
    expect(existsSync(join(ROOT, "docs/bot-onboarding.md"))).toBe(false);
  });

  test("shipped text anchors name a symbol that the cited file holds, never a line number", () => {
    const shipped = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) return shipped(path);
        return entry.name.endsWith(".md") ? [path] : [];
      });
    const target = "[A-Za-z0-9_./-]+\\.(?:ts|tsx|sh|yml|md)";
    const symbolAnchor = new RegExp(`(${target})#([A-Za-z_][A-Za-z0-9_]*)(?![\\w-])`, "g");
    const lineAnchor = new RegExp(`${target}:\\d+`, "g");
    const problems: string[] = [];
    for (const file of shipped("assets")) {
      const text = readFileSync(join(ROOT, file), "utf-8");
      for (const line of text.match(lineAnchor) ?? []) problems.push(`${file}: line anchor ${line}`);
      for (const [, path, name] of text.matchAll(symbolAnchor)) {
        const cited = join(ROOT, path!);
        const holdsName = existsSync(cited)
          && new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(readFileSync(cited, "utf-8"));
        if (!holdsName) problems.push(`${file}: ${path}#${name} is not in the cited file`);
      }
    }
    expect(problems).toEqual([]);
  });
});
