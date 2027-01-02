import { describe, test, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { renderHazardRegion, renderHighListRegion, renderHookRoutesRegion } from "../scripts/sync-reference-configs";
import { checkSpan } from "../scripts/check-cli-manifest";
import { buildProgram } from "../src/cli/index";
import { listRuntimeDocs } from "../src/cli/commands/docs";
import { PM_GUIDE_INDEX } from "../src/core/operator/pm-chat";
import { REVIEW_HAZARDS, REVIEW_HIGH_LIST } from "../src/core/board/acceptance-gate/hazards";
import { ROUTES, routesForHost } from "../src/cli/hook/route-registry";

const ROOT = join(import.meta.dir, "..");
const SOURCE_DIR = join(ROOT, "docs/reference-configs");

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

describe("canonical reference configs", () => {
  test("the package lists only runtime reference docs, with no duplicate source", () => {
    expect(existsSync(join(ROOT, "assets/reference-configs"))).toBe(false);
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
    const docsOnly = ["dot-review-protocol.md", "long-run-continuation.md", "rh-command-allowlist.md"];
    const canonical = markdownFiles(SOURCE_DIR).filter(name => !docsOnly.includes(name));
    const packed = pkg.files.filter(path => path.startsWith("docs/reference-configs/")).map(path => path.slice("docs/reference-configs/".length)).sort();
    expect(packed).toEqual(canonical);
    for (const name of docsOnly) expect(existsSync(join(SOURCE_DIR, name))).toBe(true);
  });

  test("every progressive PM guide is an existing packaged runtime reference", () => {
    const docs = listRuntimeDocs();
    for (const id of Object.keys(PM_GUIDE_INDEX)) {
      const doc = docs.find(item => item.id === id);
      expect(doc?.path).toBe(join(SOURCE_DIR, `${id}.md`));
      expect(readFileSync(doc!.path, "utf8").trim().length).toBeGreaterThan(0);
    }
  });

  // #1227 retired these six duplicated flow documents.
  test("retired flow docs stay absent", () => {
    const retired = [
      "handoff-protocol.md", "workflow-orchestration.md", "development-protocol.md",
      "sprint-contracts.md", "contract-brief-example.md", "contract-brief-example-bugfix.md",
    ];
    for (const name of retired) expect(existsSync(join(SOURCE_DIR, name))).toBe(false);
  });
});

const FLOW_DOC = "agentic-development-flow.md";
const HAZARD_ANCHOR = "#change-hazards";
const CHECK_REF = join(ROOT, "assets/skill-commands/repo-harness-check/references/pr-verification.md");

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + heading.length);
  const end = rest.search(/\n#{2,3} /);
  return rest.slice(0, end < 0 ? undefined : end);
}

describe("change hazard list", () => {
  test("the canonical flow holds one list with each hazard class", () => {
    const doc = readFileSync(join(SOURCE_DIR, FLOW_DOC), "utf-8");
    expect(doc.split("### Change hazards").length - 1).toBe(1);
    const hazards = section(doc, "### Change hazards");
    for (const marker of [
      "`.github/`",
      "release, publish, update or install script",
      "credentials",
    ]) expect(hazards, marker).toContain(marker);
  });

  test("assets/review-hazards.v1.json owns the hazard table: a hand edit or a list change is drift", () => {
    const doc = readFileSync(join(SOURCE_DIR, FLOW_DOC), "utf-8");
    expect(renderHazardRegion(doc, REVIEW_HAZARDS)).toBe(doc);
    const edited = doc.replace("| `.github/**` |", "| None (`path_visible: false`) |");
    expect(edited).not.toBe(doc);
    expect(renderHazardRegion(edited, REVIEW_HAZARDS)).not.toBe(edited);
    const changed = { ...REVIEW_HAZARDS, hazards: REVIEW_HAZARDS.hazards.map((hazard) => ({ id: hazard.id, text: hazard.text, path_visible: false as const })) };
    expect(renderHazardRegion(doc, changed)).not.toBe(doc);
    expect(() => renderHazardRegion(doc.replace("<!-- review-hazards:list:end -->", ""), REVIEW_HAZARDS)).toThrow("exactly one");
    // assets/review-high-list.v1.json owns the High list table the same way.
    expect(renderHighListRegion(doc, REVIEW_HIGH_LIST)).toBe(doc);
    const handEdited = doc.replace("`src/effects/board/closeout.ts`", "`src/effects/board/x.ts`");
    expect(handEdited).not.toBe(doc);
    expect(renderHighListRegion(handEdited, REVIEW_HIGH_LIST)).not.toBe(handEdited);
  });

  test("Review by risk and the external protocol link the shared list", () => {
    const flow = readFileSync(join(SOURCE_DIR, FLOW_DOC), "utf-8");
    const highRow = flow.split("\n").find((line) => line.startsWith("| High |"));
    expect(highRow).toContain(`(${HAZARD_ANCHOR})`);
    expect(section(flow, "### External PR flow")).toContain(`(${HAZARD_ANCHOR})`);

    const check = readFileSync(CHECK_REF, "utf-8");
    // A repository holds no copy of the flow document, so the shipped reference names the command and the section.
    expect(check).toContain(`(\`rh docs show ${FLOW_DOC.replace(/\.md$/, "")}\`, Change hazards)`);
    expect(flow).toMatch(/^#+ Change hazards$/m);
  });

  test("the external protocol keeps its stop behavior and holds no second list", () => {
    const check = readFileSync(CHECK_REF, "utf-8");
    expect(check).toContain("On a stop, report each triggering `file:line`");
    expect(check).toContain("Escalate to the repository owner");
    for (const marker of ["- changes `.github/`", "adds a network endpoint", "adds an encoded or opaque blob"]) {
      expect(check).not.toContain(marker);
    }
  });
});

const HOOK_DOC = "hook-operations.md";

describe("hook route table projection", () => {
  test("src/cli/hook/route-registry.ts owns the route summary and table: a hand edit, registry change, or missing marker is drift", () => {
    const doc = readFileSync(join(SOURCE_DIR, HOOK_DOC), "utf-8");
    expect(renderHookRoutesRegion(doc, ROUTES)).toBe(doc);

    const authority = section(doc, "## Hook Authority Map");
    expect(authority).toContain(`lists the ${ROUTES.length} entries of \`ROUTES\``);
    expect(authority).toContain(
      `Claude installs ${routesForHost("claude").length} routes, Pi uses ${routesForHost("pi").length}, Codex installs ${routesForHost("codex").length} and Antigravity installs ${routesForHost("antigravity").length}.`,
    );
    for (const route of ROUTES) {
      expect(authority).toContain(`\`${route.event}.${route.routeId}\``);
    }

    const editedCount = doc
      .replace(`lists the ${ROUTES.length} entries`, `lists the ${ROUTES.length + 1} entries`)
      .replace(`Antigravity installs ${routesForHost("antigravity").length}`, `Antigravity installs ${routesForHost("antigravity").length + 1}`);
    expect(editedCount).not.toBe(doc);
    expect(renderHookRoutesRegion(editedCount, ROUTES)).not.toBe(editedCount);
    expect(renderHookRoutesRegion(editedCount, ROUTES)).toBe(doc);

    const editedHostCell = doc.replace("| Claude | `return-channel` |", "| Claude, Pi | `return-channel` |");
    expect(editedHostCell).not.toBe(doc);
    expect(renderHookRoutesRegion(editedHostCell, ROUTES)).not.toBe(editedHostCell);
    expect(renderHookRoutesRegion(editedHostCell, ROUTES)).toBe(doc);

    const docWithoutRow = doc.replace(/^\| `PreToolUse\.subagent` \|.*\n/m, "");
    expect(docWithoutRow).not.toBe(doc);
    expect(renderHookRoutesRegion(docWithoutRow, ROUTES)).not.toBe(docWithoutRow);
    expect(renderHookRoutesRegion(docWithoutRow, ROUTES)).toBe(doc);

    const editedRow = doc.replace("| `PreToolUse.subagent` |", "| `PreToolUse.subagent` | edited |");
    expect(editedRow).not.toBe(doc);
    expect(renderHookRoutesRegion(editedRow, ROUTES)).not.toBe(editedRow);

    const routesWithHostDrift = ROUTES.map((route) =>
      route.event === "PreToolUse" && route.routeId === "subagent"
        ? { ...route, hosts: ["claude", "pi"] as const }
        : route,
    );
    expect(renderHookRoutesRegion(doc, routesWithHostDrift)).not.toBe(doc);

    const changedRoutes = ROUTES.slice(0, -1);
    expect(renderHookRoutesRegion(doc, changedRoutes)).not.toBe(doc);

    expect(() => renderHookRoutesRegion(doc.replace("<!-- hook-routes:table:end -->", ""), ROUTES)).toThrow("exactly one");
    expect(() => renderHookRoutesRegion(`${doc}\n<!-- hook-routes:table:begin -->`, ROUTES)).toThrow("exactly one");
  });
});

type CodexDecision = "allow" | "prompt" | "forbidden";
interface CodexPrefixRule {
  readonly pattern: readonly (string | readonly string[])[];
  readonly decision: CodexDecision;
}

const ALLOWLIST_DOC = join(SOURCE_DIR, "rh-command-allowlist.md");
const CODEX_PRECEDENCE: Record<CodexDecision, number> = { allow: 1, prompt: 2, forbidden: 3 };

function applyUnifiedDiff(block: string): { readonly before: string; readonly after: string } {
  const lines = block.split("\n");
  const hunkIndex = lines.findIndex((line) => line.startsWith("@@"));
  expect(hunkIndex).toBeGreaterThanOrEqual(0);
  const hunk = /^@@ -\d+,(\d+) \+\d+,(\d+) @@$/.exec(lines[hunkIndex]!);
  expect(hunk).not.toBeNull();
  const body = lines.slice(hunkIndex + 1);
  const beforeLines = body.filter((line) => line.startsWith(" ") || line.startsWith("-")).map((line) => line.slice(1));
  const afterLines = body.filter((line) => line.startsWith(" ") || line.startsWith("+")).map((line) => line.slice(1));
  expect(beforeLines.length).toBe(Number(hunk![1]));
  expect(afterLines.length).toBe(Number(hunk![2]));
  return { before: beforeLines.join("\n"), after: afterLines.join("\n") };
}

function matchesClaudeBashRule(rule: string, command: string): boolean {
  const inner = /^Bash\((.+)\)$/.exec(rule)?.[1];
  if (!inner) return false;
  if (inner.endsWith(" *") && !inner.slice(0, -2).includes("*")) {
    const prefix = inner.slice(0, -2);
    return command === prefix || command.startsWith(`${prefix} `);
  }
  const regex = new RegExp(`^${inner.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return regex.test(command);
}

function parseCodexPrefixRules(text: string): CodexPrefixRule[] {
  const rules: CodexPrefixRule[] = [];
  for (const match of text.matchAll(/prefix_rule\(([\s\S]*?)\n\)/g)) {
    const body = match[1]!;
    const patternRaw = /pattern\s*=\s*(\[[\s\S]*?\]),\s*\n\s*decision\s*=\s*"(allow|prompt|forbidden)"/.exec(body);
    expect(patternRaw).not.toBeNull();
    const patternJson = patternRaw![1]!.replace(/,(\s*[\]}])/g, "$1");
    rules.push({ pattern: JSON.parse(patternJson), decision: patternRaw![2] as CodexDecision });
  }
  return rules;
}

function evaluateCodexRules(rules: readonly CodexPrefixRule[], argv: readonly string[]): CodexDecision | null {
  let decision: CodexDecision | null = null;
  for (const rule of rules) {
    if (argv.length < rule.pattern.length) continue;
    const matched = rule.pattern.every((slot, index) =>
      Array.isArray(slot) ? slot.includes(argv[index]!) : slot === argv[index],
    );
    if (!matched) continue;
    if (decision === null || CODEX_PRECEDENCE[rule.decision] > CODEX_PRECEDENCE[decision]) {
      decision = rule.decision;
    }
  }
  return decision;
}

describe("rh command allowlist draft (#3978)", () => {
  const doc = readFileSync(ALLOWLIST_DOC, "utf-8");
  const diffs = [...doc.matchAll(/```diff\n([\s\S]*?)\n```/g)].map((match) => match[1]!);

  test("both proposed diffs parse cleanly and allow the same 20 registered rule-2 rh subcommands", () => {
    expect(diffs.length).toBe(2);
    const claudeDiff = applyUnifiedDiff(diffs[0]!);
    expect(() => JSON.parse(claudeDiff.before)).not.toThrow();
    const claudeSettings = JSON.parse(claudeDiff.after) as { permissions: { allow: string[]; deny: string[] } };
    const bashAllows = claudeSettings.permissions.allow.filter((entry) => entry.startsWith("Bash("));
    expect(bashAllows.length).toBe(20);
    expect(new Set(bashAllows).size).toBe(20);

    const root = buildProgram();
    const codexRules = parseCodexPrefixRules(applyUnifiedDiff(diffs[1]!).after);
    expect(codexRules.length).toBe(7);

    for (const rule of bashAllows) {
      const prefix = /^Bash\((rh .+) \*\)$/.exec(rule)?.[1];
      expect(prefix, rule).toBeDefined();
      expect(checkSpan(root, prefix!), rule).toEqual([]);
      const tokens = prefix!.split(" ");
      expect(evaluateCodexRules(codexRules, tokens), prefix).toBe("allow");
      expect(evaluateCodexRules(codexRules, [...tokens, "--help"]), prefix).toBe("allow");
    }
  });

  test("negative checks: excludes direct publication merge, admit/revoke, ship, and the retired notification, and denies gh api writes to pending_deployments and environments/*", () => {
    const claudeSettings = JSON.parse(applyUnifiedDiff(diffs[0]!).after) as { permissions: { allow: string[]; deny: string[] } };
    const codexRules = parseCodexPrefixRules(applyUnifiedDiff(diffs[1]!).after);

    const retiredNotification = "rh worktrees notify-merged";
    // A retired command must neither remain registered nor inherit a broader host grant.
    expect(checkSpan(buildProgram(), retiredNotification)).toEqual([
      'unknown command "rh worktrees notify-merged"',
    ]);

    const excludedRh = [
      "rh publication merge --repository aimpact-inc/repo-harness --repository-id 1 --pr 3978 --head aaaa --base bbbb --json",
      "rh review admit --request /tmp/admit.json",
      "rh review revoke --request /tmp/revoke.json",
      "rh worktrees ship --ready",
      retiredNotification,
      `${retiredNotification} --worktree /tmp/repo-wt-x --branch feat/x --owner t1 --pr 3978 --merge deadbeef`,
    ];
    for (const cmd of excludedRh) {
      expect(claudeSettings.permissions.allow.some((rule) => matchesClaudeBashRule(rule, cmd)), cmd).toBe(false);
      expect(evaluateCodexRules(codexRules, cmd.split(" ")), cmd).toBeNull();
    }

    const deniedPendingDeployments = [
      "gh api -X POST repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=approved",
      "gh api --method PUT repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments --input body.json",
      "gh api --method=PATCH repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f comment=ok",
      "gh api -X DELETE /repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments",
      "gh api -f state=approved repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments",
      "gh api repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -X POST -f state=approved",
      "gh api https://api.github.com/repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -F environment_ids[]=1",
    ];
    const deniedEnvironments = [
      "gh api -X POST repos/aimpact-inc/repo-harness/environments/production/deployment-branch-policies -f name=main",
      "gh api -X PUT repos/aimpact-inc/repo-harness/environments/production --input env.json",
      "gh api --method PATCH repos/aimpact-inc/repo-harness/environments/production -f wait_timer=0",
      "gh api -X DELETE repos/aimpact-inc/repo-harness/environments/production",
      "gh api --input env.json repos/aimpact-inc/repo-harness/environments/production",
      "gh api repos/aimpact-inc/repo-harness/environments/production -X PUT --input env.json",
      "gh api /repos/aimpact-inc/repo-harness/environments/production/deployment_protection_rules -X POST -f integration_id=1",
    ];
    for (const cmd of [...deniedPendingDeployments, ...deniedEnvironments]) {
      expect(claudeSettings.permissions.allow.some((rule) => matchesClaudeBashRule(rule, cmd)), `claude allow: ${cmd}`).toBe(false);
      expect(claudeSettings.permissions.deny.some((rule) => matchesClaudeBashRule(rule, cmd)), `claude deny: ${cmd}`).toBe(true);
      const codexDecision = evaluateCodexRules(codexRules, cmd.split(" "));
      expect(codexDecision, `codex non-allow: ${cmd}`).not.toBe("allow");
      const tokens = cmd.split(" ");
      const prefixWrite = tokens[2]?.startsWith("-") === true;
      expect(codexDecision, `codex decision: ${cmd}`).toBe(prefixWrite ? "forbidden" : "prompt");
    }

    const ordinaryRead = "gh api repos/aimpact-inc/repo-harness/issues/3978";
    expect(claudeSettings.permissions.deny.some((rule) => matchesClaudeBashRule(rule, ordinaryRead))).toBe(false);
    expect(evaluateCodexRules(codexRules, ordinaryRead.split(" "))).toBe("prompt");
  });
});
