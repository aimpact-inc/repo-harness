import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join, posix } from "path";
import { decodePlanBlock } from "../src/core/board/plan-block";
import { REVIEW_SEVERITY_BAR } from "../src/core/review/finding-severity";

// SSD-06 migration: the pre-cutover 19-facade public action command surface
// (all living flat under assets/skill-commands/) collapses into the plan's
// 10 target canonical packages spread across assets/skill-commands/ (the 3
// survivors evolving in place) and assets/skills/ (the 5 newly-activated
// canonical packages plus the pre-existing cross-review provider-skill),
// root SKILL.md (the router itself), and the classification-only
// merge-gate manifest entry (no SKILL.md file at all). This file's oracle
// migrates: every semantic content assertion that still applies is relocated
// to the new file/reference that now owns that rule paragraph; assertions
// that pinned a fully-retired facade's own specific automation (autoplan's
// self-review passes) are deleted outright since no successor implements
// that behavior.

const ROOT = join(import.meta.dir, "..");
const COMMAND_ROOT = join(ROOT, "assets", "skill-commands");
const SKILLS_ROOT = join(ROOT, "assets", "skills");

const TARGET_CANONICAL_PACKAGES = [
  "repo-harness",
  "repo-harness-setup",
  "repo-harness-product",
  "repo-harness-check",
  "repo-harness-ship",
  "repo-harness-architecture",
  "repo-harness-cross-review",
  "merge-gate",
];

const TARGET_FACADE_KIND_PACKAGES = [
  "repo-harness-setup",
  "repo-harness-check",
  "repo-harness-product",
  "repo-harness-issue-flow",
  "repo-harness-ship",
  "repo-harness-sharpen",
  "repo-harness-reframe",
  "repo-harness-autopilot",
  "repo-harness-cloud-bridge",
  "repo-harness-architecture",
  "repo-harness-archimap",
  // Post-cutover addition: a repo-owned facade sourced from
  // assets/skills/obsidian-memory, projected to both hosts by the strategy-memory plugin.
  "obsidian-memory",
  "windows-python-first",
  "colab-gpu-runner",
  "colab-video-gen",
  // Post-cutover addition: the testing router, sourced from
  // assets/skills/repo-harness-test, projected to both hosts by full only.
  "repo-harness-test",
  // The explicit-invoke seat skills, projected to Claude only by the peer-runtime plugin.
  "repo-harness-orchestrator",
  "repo-harness-advisor",
  "repo-harness-seat-handoff",
];

function readCommand(name: string): string {
  return readFileSync(join(COMMAND_ROOT, name, "SKILL.md"), "utf-8");
}

function readSkillPackage(name: string): string {
  return readFileSync(join(SKILLS_ROOT, name, "SKILL.md"), "utf-8");
}

function readReference(pkg: string, reference: string): string {
  return readFileSync(join(SKILLS_ROOT, pkg, "references", reference), "utf-8");
}

const RUNTIME_RED_FLAGS = [
  /在 Claude Code/,
  /Claude Code skill/,
  /Claude Code 用户/,
  /Cursor only/,
  /Codex 中/,
  /^\[!\[Claude Code/,
  /~\/\.claude\/skills\/[a-z]/,
  /\/plugin install\b/,
];

describe("repo-harness action command skills", () => {
  test("manifest exposes exactly the target facade-kind surface", () => {
    const manifest = JSON.parse(readFileSync(join(COMMAND_ROOT, "manifest.json"), "utf-8"));
    expect(manifest.surface).toBe("repo-harness-cli-hooks-command-facades");
    expect(manifest.router).toBe("repo-harness");
    const facadeNames = manifest.packages
      .filter((entry: { kind: string }) => entry.kind === "facade")
      .map((entry: { name: string }) => entry.name)
      .sort();
    expect(facadeNames).toEqual([...TARGET_FACADE_KIND_PACKAGES].sort());
    expect(manifest.nonPublicInternalSteps).toEqual([
      "hooks-init",
      "docs-init",
      "create-project-dirs",
    ]);
  });

  test("manifest declares all kept target canonical packages from the plan's target package table", () => {
    const manifest = JSON.parse(readFileSync(join(COMMAND_ROOT, "manifest.json"), "utf-8"));
    const names = manifest.packages.map((entry: { name: string }) => entry.name);
    for (const pkg of TARGET_CANONICAL_PACKAGES) {
      expect(names).toContain(pkg);
    }
    const mergeGate = manifest.packages.find((entry: { name: string }) => entry.name === "merge-gate");
    expect(mergeGate.kind).toBe("judge");
    expect(mergeGate.hosts).toEqual([]);
    expect(mergeGate.explicitOnly).toBe(true);
  });

  test("each surviving skill-commands facade is a thin standalone skill facade", () => {
    for (const command of ["repo-harness-check", "repo-harness-ship", "repo-harness-architecture"]) {
      const path = join(COMMAND_ROOT, command, "SKILL.md");
      expect(existsSync(path)).toBe(true);
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      expect(frontmatter).toContain(`name: ${command}`);
      expect(frontmatter).toContain("description:");
      expect(frontmatter).toContain("when_to_use:");
      expect(body).toContain("entrypoint");
      expect(body).toMatch(/(Boundaries|boundaries|scope)/);
    }
  });

  test("each surviving skill-commands facade satisfies Darwin static quality gates", () => {
    for (const command of ["repo-harness-check", "repo-harness-ship", "repo-harness-architecture"]) {
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? "";
      const whenToUse = frontmatter.match(/^when_to_use:\s*(.+)$/m)?.[1] ?? "";
      const flagged = body
        .split("\n")
        .filter((line) => RUNTIME_RED_FLAGS.some((pattern) => pattern.test(line)));

      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(whenToUse).toContain(command);
      expect(body).toMatch(/(Report|Return|Preserve|Do not)/);
      expect(flagged).toEqual([]);
    }
    expect(readCommand("repo-harness-ship")).toContain("An explicit no-merge instruction wins");
  });

  test("merged planning modes keep source evidence and read-only review", () => {
    const plan = readCommand("repo-harness-check");
    const create = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/create.md"), "utf-8");
    const review = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review.md"), "utf-8");
    expect(plan).toContain("Ordinary tasks do not require an Approved plan");
    expect(create).toContain("Trace one real path");
    expect(create).toContain("repo-harness-issue-flow");
    expect(create).not.toContain("capture-plan");
    expect(create).toContain("A plan does not grant implementation approval");
    expect(create).toContain("Do not edit implementation files in planning mode");
    expect(create).toContain("existing task authorization");
    expect(review).toContain("Keep review read-only");
    expect(review).toContain("If no plan exists, report the missing input");
    expect(review).toContain("If scope, checks or rollback are");
    expect(review).toContain("Do not implement the plan");
    for (const dimension of ["product", "design", "DevEx", "data flow", "verification", "rollback"]) {
      expect(review).toContain(dimension);
    }
  });

  test("the reusable-workflow packaging rubric survives as one root reference (autoplan's only surviving content)", () => {
    // autoplan itself retires with no successor facade; only its "Reusable
    // Workflow Packaging Rubric" section moves to one root reference (plan
    // P3 decision 4). No automated self-review-pass engine exists post-cutover.
    const rubric = readFileSync(join(ROOT, "references", "workflow-packaging-rubric.md"), "utf-8");
    expect(rubric).toContain("Reusable Workflow Packaging Rubric");
    expect(rubric).toContain("Memories and rollout summaries");
    expect(rubric).toContain("Chronicle for discovery");
    expect(rubric).toContain("frequency/confidence");
    expect(rubric).toContain("Prefer extending an existing skill");
  });

  test("ship keeps publication boundaries and worker Git steps", () => {
    const ship = readCommand("repo-harness-ship");
    const worker = readFileSync(join(COMMAND_ROOT, "repo-harness-ship/references/worker.md"), "utf-8");
    expect(ship).toContain("Main publication, deletion, credentials/permissions and release/production");
    expect(ship).toContain("An explicit no-merge instruction wins");
    expect(ship).toContain("GitHub has no change request or unresolved review thread");
    expect(worker).toContain("gh pr create");
    expect(worker).toContain("rh worktrees sweep");
    expect(worker).toContain("Never use reset, clean or stash");
    expect(worker).toContain("Do not commit to or fast-forward main");
    expect(worker).toContain("reuse it");
    expect(worker).toContain("Do not publish when required checks or required review evidence are missing");
  });

  test("setup's init and scaffold modes keep existing-repo adoption separate from app scaffolding", () => {
    const setup = readSkillPackage("repo-harness-setup");
    const initMode = readReference("repo-harness-setup", "init.md");
    const scaffold = readReference("repo-harness-setup", "scaffold.md");

    expect(initMode).toContain("existing repository");
    expect(setup).toContain("Does not create an application stack from any mode except `scaffold`");
    expect(setup).toContain("Use the Bot-assigned mode and target repo");
    expect(initMode).toContain("rh init");
    expect(initMode).toContain("rh init --repo <repo>");
    expect(scaffold).toContain("new project");
    expect(scaffold).toContain("plan catalog A-K");
    expect(setup).toContain("New project/app/module skeleton, no existing repo workflow -> `references/scaffold.md`");
  });

  test("setup's migrate and upgrade modes preserve user-owned surfaces", () => {
    const migrate = readReference("repo-harness-setup", "migrate.md");
    const upgrade = readReference("repo-harness-setup", "upgrade.md");

    expect(migrate).toContain("Preserve or archive user-authored content");
    expect(migrate).toContain("ownership=known_generated");
    expect(upgrade).toContain("known_generated");
    expect(upgrade).toContain("Preserve `_ref/`, `_ops/`, secrets, local env, custom hooks");
  });

  test("setup's capability mode is a targeted registry update instead of full init", () => {
    const capability = readReference("repo-harness-setup", "capability.md");

    expect(capability).toContain("capability-config.ts add");
    expect(capability).toContain("Does not run `rh init`");
    expect(capability).toContain("Does not install or refresh the full harness");
    expect(capability.toLowerCase()).toContain("explicit");
    expect(capability.toLowerCase()).toContain("prefix");
  });

  test("setup's ci-scope mode keeps the complete matrix release-only and repository settings user-owned", () => {
    const setup = readSkillPackage("repo-harness-setup");
    const ciScope = readReference("repo-harness-setup", "ci-scope.md").replace(/\s+/g, " ");

    expect(setup).toContain("Impact-scoped PR CI with a release-only full matrix -> `references/ci-scope.md`");
    expect(ciScope).toContain("Package or workspace membership alone never selects a platform family");
    expect(ciScope).toContain("`REVIEWED_JOBS` holds each targeted family job's exact header");
    expect(ciScope).toContain("`REVIEWED_SCRIPTS` holds the exact text of each package script");
    expect(ciScope).toContain("Refuse workflow-level keys outside `name`, `run-name`, `on`, `permissions`, `concurrency` and `jobs`");
    expect(ciScope).toContain("Remove one owner.");
    expect(ciScope).toContain("Remove one allow-list entry.");
    expect(ciScope).toContain("Append the round-4 command `node x > /dev/null&./bin/tool`.");
    expect(ciScope).toContain("Make a one-character near-miss of an allowed string.");
    expect(ciScope).toContain("Add `[run] bun = true` to `bunfig.toml`.");
    expect(ciScope).toContain("For a dispatch run only, the ref (`github.ref`) must be on an allowlist");
    expect(ciScope).toContain("Both the planner and the aggregate gate check the ref. Routine runs do not check it");
    expect(ciScope).toContain("It never tells the author to use release validation");
    expect(ciScope).toContain("Each unselected job must have `skipped`");
    expect(ciScope).toContain("A missing or empty plan, or a plan for another SHA, fails the gate");
    expect(ciScope).toContain("Never change repository settings, environments, rulesets");
    expect(ciScope).toContain("Never dispatch release validation");
    expect(ciScope).toContain("Hard enforcement needs user-owned settings");
    expect(ciScope).toContain("Justify each changed test assertion item by item");
    // Reusable guidance carries placeholders, not one project's names, issue numbers or SHAs.
    expect(ciScope).not.toMatch(/#\d{2,}|\b[0-9a-f]{7,40}\b|byok|familyOwners|select-impact/i);
  });

  test("architecture stays focused and root handoff reference uses the issue claim board", () => {
    const architecture = readFileSync(join(COMMAND_ROOT, "repo-harness-architecture/references/worker.md"), "utf-8");
    const handoff = readFileSync(join(ROOT, "references", "handoff.md"), "utf-8");

    expect(architecture).toContain("rh arch projection check --json");
    expect(architecture).not.toContain("archive-architecture-request");
    expect(architecture).toContain("mermaid");
    expect(architecture).toContain("archctx-generated Markdown Mermaid");
    expect(architecture).toContain("does not hand-write diagrams or standalone HTML");
    expect(architecture).toContain("repo-harness-archimap");
    expect(architecture).toContain("docs/architecture/archimap.html");
    expect(architecture).not.toContain("optional human-readable HTML");
    expect(architecture).toContain("Does not run `rh init`");
    expect(architecture).toContain("architecture updates are explicit");

    expect(handoff).toContain("issue claim status");
    expect(handoff).toContain("Does not write a local handoff, resume or Codex-global packet file.");
    expect(handoff).not.toContain("prepare-codex-handoff");
    expect(handoff).not.toContain("codex-handoff-resume");
  });

  test("architecture worker runs archctx through rh arch and has an adoption flow", () => {
    const architecture = readFileSync(join(COMMAND_ROOT, "repo-harness-architecture/references/worker.md"), "utf-8");

    expect(architecture).toContain("`rh arch flows check --json`");
    expect(architecture).not.toContain("ARCHCTX");
    expect(architecture).toContain("`rh arch projection anchors --json`");
    expect(architecture).toContain("rh arch projection publish once");
    // projection-apply derives the accepted request id; a per-apply id rule is obsolete.
    expect(architecture).toContain("Do not pass `--request-id`");
    expect(architecture.match(/--request-id/g)).toHaveLength(1);
    expect(architecture).toContain("## Adopt ArchContext in a repository");
    for (const step of [
      "rh capability resolve export --format archcontext-nodes-v2",
      "rh arch init --model-only --name <product name>",
      "rh arch docs adopt --profile repo-harness/v1",
      "rh arch projection adopt --json --adoption-plan-id <adoptionPlanId>",
    ]) expect(architecture).toContain(step);
  });

  test("shipped guidance runs archctx only through the managed command", () => {
    // A bare archctx resolves through PATH and can run an unrelated version.
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { files: string[] };
    const shipped = execFileSync("git", ["ls-files", "-z", "--", ...pkg.files], { cwd: ROOT, encoding: "utf-8" })
      .split("\0")
      .filter((path) => path.endsWith(".md"));
    const bareInvocation = /(?:^|`)\s*archctx [a-z]/;
    const offenders = shipped.flatMap((path) => readFileSync(join(ROOT, path), "utf-8")
      .split("\n")
      .flatMap((line, index) => (bareInvocation.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : [])));
    expect(shipped).toContain("assets/skill-commands/repo-harness-architecture/references/worker.md");
    expect(offenders).toEqual([]);
  });

  test("check's deploy-readiness reference stays read-only and scoped to deploy/operations checks", () => {
    const deploy = readFileSync(
      join(COMMAND_ROOT, "repo-harness-check", "references", "deploy-readiness.md"),
      "utf-8",
    );

    expect(deploy).toContain("Read-only by default");
    expect(deploy).toContain("check-deploy-sql-order.sh");
    expect(deploy).toContain("Does not publish or deploy");
    expect(deploy).toContain("_ops/");
    expect(deploy).toContain("operations.deploy_sql");
    expect(deploy).toContain("deploy/sql/");
  });

  test("check command reports skill eval authority instead of accepting dry-run evidence", () => {
    const check = readCommand("repo-harness-check");

    expect(check).toContain("full_test_count > 0");
    expect(check).toContain("dry_run_ratio <= 30%");
    expect(check).toContain("graders reported");
    expect(check).toContain("non-authoritative: dry-run-heavy or all-dry-run evidence");
    expect(check).toContain("unavailable: no current eval evidence");
    expect(check).toContain("Does not claim skill-effectiveness authority from dry-run benchmark output");
  });

  test("public docs name the target canonical packages and keep internal steps private", () => {
    const skill = readFileSync(join(ROOT, "SKILL.md"), "utf-8");
    const readme = readFileSync(join(ROOT, "README.md"), "utf-8");
    const flow = readFileSync(join(ROOT, "docs", "reference-configs", "agentic-development-flow.md"), "utf-8");
    const docs = [skill, readme, flow].join("\n");

    for (const pkg of TARGET_CANONICAL_PACKAGES) {
      expect(docs).toContain(pkg);
    }
    expect(docs).toContain("hooks-init");
    expect(docs).toContain("docs-init");
    expect(docs).toContain("create-project-dirs");
    expect(docs).toContain("not public");
  });

  test("product's PRD mode creates only upper-layer PRDs", () => {
    const prd = readReference("repo-harness-product", "prd.md");

    expect(prd).toContain("docs/prds/");
    expect(prd).toContain("Run a direction pass in the current agent before PRD drafting");
    expect(prd).toContain("compact direction framing");
    expect(prd).not.toMatch(/geju|hai-stack/);
    expect(prd).toContain("claude -p --model opus --effort xhigh");
    expect(prd).toContain("Prefer Claude");
    expect(prd).toContain("Use Codex fallback only");
    expect(prd).toContain("one batched round of at most 3 questions");
    expect(prd).toContain("accept-all-defaults path");
    expect(prd).toContain("In non-interactive runs ask nothing");
    expect(prd).toContain("[ASSUMED]");
    expect(prd).toContain("[UNKNOWN]");
    expect(prd).toContain("[UNVERIFIED]");
    expect(prd).toContain("Does not skip the direction pass");
    expect(prd).toContain("Does not make Codex the primary PRD author");
    expect(prd).not.toContain("rh run check-task-workflow");
  });

  test("product routes backlog ordering, issue splitting and dispatch to repo-harness-issue-flow", () => {
    const product = readSkillPackage("repo-harness-product");
    const goal = readReference("repo-harness-product", "goal.md");

    expect(existsSync(join(SKILLS_ROOT, "repo-harness-product", "references", "sprint.md"))).toBe(false);
    expect(product).not.toContain("references/sprint.md");
    expect(product).toContain("`repo-harness-issue-flow` skill");
    expect(goal).toContain("`repo-harness-issue-flow` skill");
    expect(goal).not.toContain("backlog mode");
  });

  test("issue-flow routes integrator merges through publication merge and handles each exit code", () => {
    const skill = readSkillPackage("repo-harness-issue-flow");
    const coordinatorGh = readReference("repo-harness-issue-flow", "coordinator-gh.md");
    const orchestrator = readReference("repo-harness-issue-flow", "orchestrator.md");
    const board = readReference("repo-harness-issue-flow", "board.md");
    const templates = readReference("repo-harness-issue-flow", "templates.md");

    for (const text of [skill, coordinatorGh, orchestrator, board]) expect(text).toContain("rh publication merge");
    expect(skill).toContain("rh seats argv orchestrator");
    expect(skill).toContain("publication.acceptance_merge");
    for (const code of ["acceptance_merge_off", "publication_policy_invalid", "merge_outcome_unknown", "provider_rejected"]) {
      expect(coordinatorGh).toContain(code);
    }
    expect(coordinatorGh).toMatch(/\| 0 \|[\s\S]*\| 3 \|[\s\S]*\| 4 \|[\s\S]*\| 5 \|[\s\S]*\| 6 \|/);
    expect(templates).toContain("Merge SHA:");
    for (const text of [skill, coordinatorGh, orchestrator, board, templates]) expect(text).not.toContain("gh pr merge");
  });

  test("issue-flow requires reading a repair issue and taking its patch before acting", () => {
    const skill = readSkillPackage("repo-harness-issue-flow");

    expect(skill).toContain("Before you claim or comment on a repair issue");
    expect(skill).toContain("search its test name");
    expect(skill).toContain("read every comment");
    expect(skill).toContain("take a posted patch first");
    expect(skill).toContain("report-ci");
  });

  test("product Goal mode binds native continuation to the current issue and claim", () => {
    const goal = readReference("repo-harness-product", "goal.md");

    expect(goal).toContain("/goal");
    expect(goal).toContain("Codex or Claude");
    expect(goal).toContain("docs/prds/*.prd.md");
    expect(goal).toContain("GitHub issues and PRs");
    expect(goal).not.toContain("plans/sprints/*.sprint.md");
    expect(goal).toContain("Read the current GitHub issue");
    expect(goal).toContain("assignees, all comments");
    expect(goal).toContain("linked PRs");
    expect(goal).toContain("Issue: <GitHub issue URL>");
    expect(goal).toContain("Claim: <current owner or explicit handoff");
    expect(goal).toContain("Re-read the issue and claim state before execution and on resume");
    expect(goal).toContain("If the issue is missing or cannot be read, stop before execution");
    expect(goal).toContain("If another owner has an active claim, coordinate with that owner");
    expect(goal).toContain("planning references");
    expect(goal).toContain("Do not mint task IDs, contracts, offers or leases");
    expect(goal).not.toMatch(/capture-plan|contract worktree|from-prd|row id/);
    expect(goal).toContain("Preserve host-native `/goal` ownership");
    expect(goal).toContain("use the user's language unless repo-local instructions require otherwise");
    expect(goal).not.toContain("concise Chinese status");
  });

  test("product routes preserve one task authority across planning and Goal preparation", () => {
    const router = readSkillPackage("repo-harness-product");
    expect(router).toContain("The GitHub issue and PR own task identity, claim, status and dependencies");
    expect(router).toContain("Deferred work stays in GitHub issues");
    expect(router).not.toContain("tasks/todos.md");

    for (const mode of ["prd", "goal"]) {
      const reference = readReference("repo-harness-product", `${mode}.md`);
      expect(reference).toContain("GitHub issue");
      expect(reference).not.toMatch(/capture-plan|contract worktree|through a task contract|the contract governs/);
    }
    expect(readReference("repo-harness-product", "prd.md"))
      .toContain("copy the approved direction into the GitHub issue brief");
  });

  test("issue-flow child template carries an architecture slice of the capability document", () => {
    const templates = readReference("repo-harness-issue-flow", "templates.md");

    expect(templates).toContain("## Architecture slice");
    expect(templates).toContain("flowchart LR");
    expect(templates).toMatch(/classDef target [^\n]*/);
    expect(templates).toMatch(/class p1_component_[a-z0-9_]+ target/);
    expect(templates).toContain("entrypoint.action-commands.selection-projection");
    expect(templates).toMatch(/`[a-z0-9/.-]+\.ts#[A-Za-z][A-Za-z0-9]*`/);
    expect(templates).toMatch(/\/blob\/<sha>\/docs\/architecture\/modules\/<domain>\/<capability>\.md/);
    // The PR body rule: attach the changed slice, keep one line otherwise, and never commit a
    // generated region.
    expect(templates).toContain(".archcontext/model/**");
    expect(templates).toContain("Architecture slice unchanged, see #<issue>");
    expect(templates).toMatch(/[Nn]ever commit a generated region/);
  });

  test("issue-flow coordinator gates splitting on rh arch projection status --json", () => {
    const coordinatorGh = readReference("repo-harness-issue-flow", "coordinator-gh.md");
    const orchestrator = readReference("repo-harness-issue-flow", "orchestrator.md");

    expect(coordinatorGh).toContain("rh arch projection status --json");
    expect(coordinatorGh).toContain("modelAuthority.source");
    expect(coordinatorGh).toContain("modelAuthority.ready");
    expect(coordinatorGh).toContain("archcontext");
    expect(coordinatorGh).toContain("stop splitting");
    expect(coordinatorGh).toContain("follow `next`");
    // The gate needs modelAuthority and next, which check --json does not return.
    expect(coordinatorGh.replace(/\s+/g, " ")).toContain("does not carry `modelAuthority` or `next`");
    expect(orchestrator).toContain("`coordinator-gh.md` §1");
    expect(orchestrator).not.toContain("modelAuthority.source");
  });

  test("issue-flow worker uses the native PR slice and links the committed base document", () => {
    const worker = readReference("repo-harness-issue-flow", "worker.md");
    const slice = worker.split("### 6.1 Architecture slice in the PR")[1]?.split("\n## 7.")[0] ?? "";

    expect(slice).toContain("rh arch projection slice --base <ref>");
    expect(slice).toContain("its path and SHA at the PR base");
    expect(slice).toContain("capability document absent at base");
    expect(slice).toContain("report the error in the issue claim status");
    expect(slice).not.toContain("rh arch projection plan");
  });

  test("archimap takes the model and the node links from ArchContext only", () => {
    const skill = readSkillPackage("repo-harness-archimap");
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");
    const visual = readReference("repo-harness-archimap", "visual-language.md");

    expect(skill).not.toContain("package and directory layout");
    expect(skill).not.toContain(".ai/context/capabilities.json");
    expect(skill).toContain("--model");
    expect(skill).toContain("docs/architecture/.projection-manifest.json");
    expect(skill).toContain("modules[].nodes");
    expect(skill).toContain("undocumentedNodes");
    expect(skill).toContain("relative to the map file's directory");
    expect(skill.replace(/\s+/g, " ")).toContain("Remove the `docs/architecture/` prefix");
    expect(template).toContain('<a class="node');
    expect(template).toContain("modules[].docs");
    expect(visual).toContain("modules[].docs");
    expect(visual).toContain("capability document");
    expect(visual).toContain("relative to `docs/architecture/archimap.html`");
    expect(visual).toContain("remove the\n`docs/architecture/` prefix");

    // measure.ts reports docs/architecture/modules/... from the repository root. The map links
    // them from docs/architecture/archimap.html, so each href must resolve back to that document
    // and must not repeat the prefix.
    const mapDir = "docs/architecture";
    const hrefs = [...template.matchAll(/<a class="node[^>]*href="([^"]+)"/g)].map((match) => match[1]!);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href.startsWith("docs/")).toBe(false);
      expect(posix.join(mapDir, href)).toMatch(/^docs\/architecture\/modules\/[a-z-]+\/[a-z-]+\.md$/);
    }
  });

  test("archimap links every path of every module's docs", () => {
    const skill = readSkillPackage("repo-harness-archimap").replace(/\s+/g, " ");
    const boards = readReference("repo-harness-archimap", "boards.md");
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");

    expect(skill).toContain("Every path of every module's `docs` is an `<a>` on the module documents board");
    expect(boards).toContain("| 8 | Module documents | Which capability documents does each module cover? | Always |");

    // The overview node links only the first path; the documents board must link the rest.
    const meta = /<script type="application\/json" id="archimap-meta">([\s\S]*?)<\/script>/.exec(template);
    const modules = (JSON.parse(meta![1]!) as { modules: { docs: string[] }[] }).modules;
    const docs = modules.flatMap((module) => module.docs);
    expect(docs.length).toBeGreaterThan(modules.length);
    const hrefs = new Set([...template.matchAll(/<a\b[^>]*\bhref="([^"#]+)"/g)].map((match) => match[1]!));
    for (const doc of docs) expect(hrefs.has(posix.relative("docs/architecture", doc))).toBe(true);
  });

  test("archimap measure refuses to run without --model", () => {
    const measure = join(SKILLS_ROOT, "repo-harness-archimap", "scripts", "measure.ts");
    let failure: { status?: number | null; stderr?: Buffer | string } | undefined;
    try {
      execFileSync("bun", [measure], { cwd: ROOT, encoding: "utf-8", stdio: "pipe" });
    } catch (error) {
      failure = error as { status?: number | null; stderr?: Buffer | string };
    }

    expect(failure).toBeDefined();
    expect(failure?.status).toBe(2);
    expect(String(failure?.stderr)).toContain("--model is required");
  });

  test("issue-flow board keeps a closed comment set with the plan kind", () => {
    const board = readReference("repo-harness-issue-flow", "board.md");

    expect(board).toContain("| `plan` | Parent issue | Coordinator |");
    expect(board).toContain("Seat-only comment kinds");
    for (const kind of ["plan", "decision", "scope change", "unblocked"]) {
      expect(board).toContain("`" + kind + "`");
    }
    expect(board).toContain("only when the coordinator confirms it");
    // `issue claim` is seat-only and the coordinator posts it for each
    // dispatched worker. The no-coordinator self-claim rule is deleted, so
    // the board must no longer offer `Coordinator: none`.
    expect(board).toContain("A claim from anyone else is a request");
    expect(board).toContain("`author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`");
    expect(board).not.toContain("Coordinator: none");
    expect(board).not.toContain("No coordinator on the parent");
    expect(board).toContain("Status: released");
    expect(board).toContain("Prior claim");
    expect(board).toContain("read back");
    for (const status of ["unclaimed", "unclaimed · waits for #n", "writer <agent> · active", "writer <agent> · PR #p", "merged"]) {
      expect(board).toContain(status);
    }
  });

  test("issue-flow templates carry the plan, the claim fields and the parent status values", () => {
    const templates = readReference("repo-harness-issue-flow", "templates.md");

    for (const field of ["repo-harness plan", "Coordinator:", "Baseline: main@<sha>", "Supersedes:", "src/core/board/plan-block.ts"]) {
      expect(templates).toContain(field);
    }
    // The plan template is the authoring source of the plan block, so its example must decode with the current protocol.
    const planSection = templates.slice(templates.indexOf("\n### plan\n"), templates.indexOf("\n### handoff\n"));
    expect(() => decodePlanBlock(planSection)).not.toThrow();
    for (const field of ["Status:", "Role:", "Agent:", "Branch:", "Scope:", "Not in scope:", "Prior claim:"]) {
      expect(templates).toContain(field);
    }
    // The claim note now names the coordinator as the only poster and
    // repeats the write-access rule. `Coordinator:` is a required link to
    // the coordinator's own claim, so the template no longer offers "none".
    expect(templates).toContain("The coordinator posts it, including the");
    expect(templates).not.toContain("Coordinator: none");
    for (const status of ["unclaimed", "unclaimed · waits for #n", "writer <agent> · active", "writer <agent> · PR #p", "merged", "待认领", "待认领 · 等待 #n 合并"]) {
      expect(templates).toContain(status);
    }
  });

  test("issue-flow orchestrator runs on any host, plans large parents and caps review rounds", () => {
    const coordinatorGh = readReference("repo-harness-issue-flow", "coordinator-gh.md");
    const orchestrator = readReference("repo-harness-issue-flow", "orchestrator.md");
    const worker = readReference("repo-harness-issue-flow", "worker.md");
    const acceptor = readReference("repo-harness-issue-flow", "acceptor.md");

    expect(orchestrator).toContain("any host");
    expect(orchestrator).toContain("rh seats argv orchestrator");
    expect(orchestrator).toContain("[route labeling test](coordinator-gh.md#21-route-labeling-test)");
    expect(orchestrator).not.toContain("a Claude session");
    expect(coordinatorGh).toContain("any host");
    expect(coordinatorGh).toContain("more than two children");
    expect(coordinatorGh).toContain("Supersedes:");
    // M33: the round rules live once in acceptor.md; the coordinator links them.
    expect(coordinatorGh).toContain("Review rounds converge by the round rules in `acceptor.md` §2.2");
    expect(coordinatorGh).not.toContain("two review rounds");
    expect(orchestrator).not.toContain("two review rounds");
    expect(coordinatorGh).toContain("responsibility, not by file list");
    expect(coordinatorGh).not.toContain("a Claude session");

    expect(worker).toContain("If the file is absent or marks an item `unavailable`");
    expect(worker).toContain("`gh issue view <n> --json parent,blockedBy`");
    // The worker reads the coordinator-posted claim and never posts its own.
    expect(worker).toContain("The coordinator claims the writer role for you");
    expect(worker).toContain("Do not post a claim of your own");
    expect(worker).toContain("Without a claim that names you, do not start");
    expect(worker).not.toContain("Coordinator: none");
    expect(worker).toContain("Status: released");
    expect(worker).toContain("Read the claim back");

    expect(acceptor).toContain("rh review publish --pr <n> --receipt <path> --seat <gatekeeper|reviewer>");
    expect(acceptor).toContain("repo-harness-review-publish-receipt");
    expect(acceptor).toContain("review_publish_unknown");
    expect(acceptor).toContain("model_relation");
    // M32: reviewers read CI and the recorded evidence. #2936: a FAIL needs a P0 or P1; a merge needs a PASS. #3190: two rounds; a P2 stays in the review record.
    // #3886: acceptor.md §1/§2.2/§3 owns review depth, rounds, carry and REVIEW_SEVERITY_BAR; orchestrator.md §9.4 owns the auto-pilot merge bar.
    const flat = (text: string) => text.replace(/\s+/g, " ");
    expect(flat(acceptor)).toContain(REVIEW_SEVERITY_BAR);
    expect(flat(acceptor)).toContain("fix_delta_files");
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const rootDoc = flat(readFileSync(join(ROOT, file), "utf8"));
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode)");
      expect(rootDoc).not.toContain("fix_delta_files");
      expect(rootDoc).not.toContain(REVIEW_SEVERITY_BAR);
    }
    const issueFlowSkill = flat(readSkillPackage("repo-harness-issue-flow"));
    expect(issueFlowSkill).toContain("(references/acceptor.md#1-who-accepts)");
    expect(issueFlowSkill).toContain("(references/acceptor.md#22-rounds)");
    expect(issueFlowSkill).toContain("(references/acceptor.md#3-findings)");
    expect(issueFlowSkill).toContain("(references/orchestrator.md#94-auto-pilot-mode)");
    expect(issueFlowSkill).not.toContain("fix_delta_files");
    const flowDoc = flat(readFileSync(join(ROOT, "docs/reference-configs/agentic-development-flow.md"), "utf8"));
    expect(flowDoc).toContain("(../../assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts)");
    expect(flowDoc).toContain("(../../assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds)");
    expect(flowDoc).toContain("(../../assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings)");
    expect(flowDoc).toContain("(../../assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode)");
    expect(flowDoc).not.toContain("fix_delta_files");
    expect(flowDoc).not.toContain(REVIEW_SEVERITY_BAR);
    expect(flat(orchestrator)).not.toContain("fix_delta_files");
    expect(flat(orchestrator)).toContain("(acceptor.md#1-who-accepts)");
    expect(flat(orchestrator)).toContain("(acceptor.md#22-rounds)");
    expect(flat(acceptor)).toContain("Never rerun a passing typecheck or test.");
    expect(flat(acceptor)).toContain("After a round-2 blocking finding, order one focused fix check on the same PR (`Round: 3`, `Reading: fix check`)");
    expect(flat(acceptor)).toContain("Zero-carry dual-seat round 3:");
    expect(flat(acceptor)).toContain("A `FAIL` has at least one P0 or P1 finding. A P2 and a P3 do not block a merge: a `PASS` record carries them in the review record. Rule 3 decides what follows a `FAIL` in round 2. A merge always needs a `PASS` record.");
    expect(flat(acceptor)).not.toContain("defers a P2 family");
    expect(worker).toContain("**Fix the class.**");

    // #2936, #3190: every rule that resolves threads or needs zero open threads names the P2 `noted` reply.
    const p2ThreadSites: Array<[string, string]> = [
      ["references/acceptor.md", "coordinator resolves each P2 thread with a `noted` reply (§6)"],
      ["references/acceptor.md", "A P2 thread passes this check only after the coordinator resolves it with the `noted` reply (§6)."],
      ["references/acceptor.md", "with the `noted` reply of a P2 (§2.2). Both are a"],
      ["references/board.md", "with the `noted` reply of a P2 (`acceptor.md` §2.2)"],
      ["references/templates.md", "| rejected | noted"],
      ["references/coordinator-gh.md", "You resolve a P2 thread with the `noted` reply first (`acceptor.md` §6)"],
      ["references/coordinator-gh.md", "with a P2 needs no fix round: the P2 stays in the review record"],
    ];
    for (const [path, text] of p2ThreadSites) {
      expect(flat(readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", path), "utf-8"))).toContain(text);
    }
  });

  test("issue-flow guidance requires no host or model", () => {
    const paths = ["SKILL.md", "references/board.md", "references/coordinator-gh.md", "references/orchestrator.md", "references/worker.md", "references/templates.md", "references/acceptor.md"];
    const sources = paths.map((path) => readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", path), "utf-8"));
    const pattern = /claude (session|only)|must (use|run) (claude|codex)/i;
    const offenders = sources.flatMap((text) => text.split("\n").filter((line) => pattern.test(line)));

    expect(offenders).toEqual([]);
    expect(sources[0]).toContain("Suggested model");
    expect(sources[0]).toContain("Any host's long-lived top-level session");
  });

  test("issue-flow splits the gh-only coordinator path from Herdr seats without duplicating rules", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const skill = flat(readSkillPackage("repo-harness-issue-flow"));
    const coordinatorGh = flat(readReference("repo-harness-issue-flow", "coordinator-gh.md"));
    const orchestrator = flat(readReference("repo-harness-issue-flow", "orchestrator.md"));

    expect(skill).toContain("references/coordinator-gh.md");
    expect(skill).toContain("references/orchestrator.md");
    for (const token of [
      "remote_only",
      "Local-host hand-off",
      "rh seats council",
      "rh quota",
      "rh board dispatch",
      "rh board review",
      "rh autopilot",
      "rh board closeout",
      "hc send",
      "hc read",
      "HTTP 403",
      "#3880",
      "merge-ready",
      "rh board merge",
      "rh publication merge",
    ]) {
      expect(coordinatorGh).toContain(token);
    }
    // Single source of truth: orchestrator.md extends coordinator-gh.md rather than duplicating moved rules.
    expect(orchestrator).toContain("extends `coordinator-gh.md`");
    expect(orchestrator).not.toContain("responsibility, not by file list");
    expect(orchestrator).not.toContain("acceptance_merge_off");
  });

  test("repo-harness-autopilot enforces owner-local authority and delegates to rh autopilot", () => {
    const skill = readSkillPackage("repo-harness-autopilot");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

    expect(frontmatter).toContain("name: repo-harness-autopilot");
    expect(frontmatter).toContain("disable-model-invocation: true");
    expect(skill).toContain("Bot entrypoint. Explicit invoke only.");
    expect(skill).toContain("Only the owner's explicit local instruction");
    expect(skill).toContain("orchestrator's pane or in the advisor's pane");
    expect(skill).toContain("hc read <seat>");
    expect(skill).toContain("Default (no subcommand)");
    expect(skill).toContain("rh autopilot start");
    expect(skill).toContain("rh autopilot stop");
    expect(skill).toContain("rh autopilot status");
    expect(skill).toContain("rh board advisor-timer start");
    expect(skill).toContain("Never call `rh publication merge`");
  });

  test("repo-harness-cloud-bridge points to rh commands --json and rh doctor --json without duplicating command lists", () => {
    const skill = readSkillPackage("repo-harness-cloud-bridge");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const flagged = skill.split("\n").filter((line) => RUNTIME_RED_FLAGS.some((pattern) => pattern.test(line)));

    expect(frontmatter).toContain("name: repo-harness-cloud-bridge");
    expect(frontmatter).toContain("when_to_use:");
    expect(frontmatter).not.toContain("disable-model-invocation: true");
    expect(flagged).toEqual([]);
    expect(skill).toContain("Bot entrypoint.");
    expect(skill).toContain("rh doctor --json");
    expect(skill).toContain("rh commands --json");
    expect(skill).not.toContain("REMOTE_ONLY_COMMANDS");
    expect(skill).toContain("Remote Control");
    expect(skill).toContain("GitHub App");
    expect(skill).toContain("personal access token (PAT)");
    expect(skill).toContain("Keychain");
    expect(skill).toContain("No Claude-only council");
    expect(skill).toContain("#3880");
    expect(skill).toContain("GraphQL");
    expect(skill).toContain("repo-harness-issue-flow");
  });

  test("advisor, orchestrator, and events references enforce #3833 tick intake, advisor-plan priority, and plan completeness", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const advisor = flat(readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", "references", "advisor.md"), "utf-8"));
    const orchestrator = flat(readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", "references", "orchestrator.md"), "utf-8"));
    const events = flat(readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", "references", "events.md"), "utf-8"));

    expect(events).toContain("issue.edited");
    expect(events).toContain("issue.labeled");
    expect(events).toContain("rh board advisor-timer event --repo");

    expect(advisor).toContain("issue.opened");
    expect(advisor).toContain("issue.edited");
    expect(advisor).toContain("issue.labeled");
    expect(advisor).toContain("rh board advisor-timer event");
    expect(advisor).toContain("15-minute fallback open-issue");
    expect(advisor).toContain("Status-only plans are forbidden");
    expect(advisor).toContain("for EVERY open issue why it cannot start");
    expect(advisor).toContain("`#3819` owner inbox");
    expect(advisor).toContain("#3823");
    expect(advisor).toContain("never pause them for the owner");

    expect(orchestrator).toContain("`[rh-notice] advisor-plan`: **P1** when `Ready to dispatch` is non-empty and busy workers < target");
    expect(orchestrator).toContain("`rh board dispatch` for the listed units in that same turn");
    expect(orchestrator).toContain("**P3** otherwise");
    expect(orchestrator).toContain("Never hold non-I1/I2/deployment standalone issues for the owner");
    expect(orchestrator).toContain("rh board advisor-timer event");
    expect(orchestrator).toContain("--issues <n>");
    expect(orchestrator).toContain("exact open-member list of a partially closed bundle");
    expect(orchestrator).toContain("honors an `advisor-plan`'s `ready_to_dispatch` order only when the active coordinator `plan` carries `Adopts: <advisor-plan URL>`");
    expect(orchestrator).toContain('\"adopts\": \"<advisor-plan URL>\"');
    expect(advisor).toContain("optional `adopts`: `<advisor-plan URL>`");
    const templates = flat(readFileSync(join(SKILLS_ROOT, "repo-harness-issue-flow", "references", "templates.md"), "utf-8"));
    expect(templates).toContain("Adopts: <advisor-plan URL>");
  });

  test("loosened issue-flow SOP and reference configs keep I1/I2/CI guardrails while retiring over-defensive gates", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const triage = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review-comment-triage.md"), "utf-8"));
    expect(triage).toContain("(`I1` credentials or secrets, `I2` irreversible deletion, or migrations)");
    expect(triage).not.toContain("This reference adds privacy, billing");
    expect(triage).not.toContain("A dismissal needs a learned pattern");
    expect(triage).not.toContain("GitHub Issue Claims rule in root `AGENTS.md`");

    const ship = flat(readCommand("repo-harness-ship"));
    const shipWorker = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-ship/references/worker.md"), "utf-8"));
    expect(ship).toContain("skipped-range `tasks/lessons.md` watermark reset");
    expect(ship).not.toContain("An internal `tasks/lessons.md` change also needs that GO");
    expect(shipWorker).toContain("skipped-range `tasks/lessons.md` watermark reset");
    expect(shipWorker).not.toContain("An external PR or a `tasks/lessons.md` change needs the owner's GO");

    const archEv = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/architecture-evidence.md"), "utf-8"));
    const extTooling = flat(readFileSync(join(ROOT, "assets/reference-configs/external-tooling.md"), "utf-8"));
    expect(archEv).not.toContain("waits for the owner's GO");
    expect(archEv).toContain("merges on green CI");
    expect(extTooling).not.toContain("owner's GO to merge the rolling PR");
    expect(extTooling).toContain("The rolling PR (`archctx/projection`) merges on green CI");

    const replan = flat(readReference("repo-harness-issue-flow", "replan.md"));
    expect(replan).toContain("rh board post advisor-plan");
    expect(replan).not.toContain("may write to GitHub only with `gh issue comment`");
    expect(replan).toContain("round-3 fix check");

    const boardRef = flat(readReference("repo-harness-issue-flow", "board.md"));
    expect(boardRef).toContain("Only a dual head (I1/I2/I3) needs two reviews");
    expect(boardRef).not.toContain("A High head needs two reviews");
    expect(boardRef).not.toContain("plan_unavailable");

    const worker = flat(readReference("repo-harness-issue-flow", "worker.md"));
    const coordinatorGh = flat(readReference("repo-harness-issue-flow", "coordinator-gh.md"));
    const orchestrator = flat(readReference("repo-harness-issue-flow", "orchestrator.md"));
    const acceptor = flat(readReference("repo-harness-issue-flow", "acceptor.md"));
    const templates = flat(readReference("repo-harness-issue-flow", "templates.md"));
    expect(worker).toContain("Run targeted local verification (typecheck, build, and the acceptance or affected tests)");
    expect(worker).toContain("repository-declared host-sensitive hazards");
    expect(worker).toContain("On `verification_missing`");
    expect(worker).toContain("Open ready by default (`gh pr create`)");
    expect(coordinatorGh).toContain("never a blanket ban on local checks");
    expect(coordinatorGh).not.toContain("plan_unavailable");
    expect(orchestrator).toContain("autopilot_park_required");
    expect(acceptor).toContain("of **any line count**");
    expect(acceptor).toContain("Dual High (2 parallel reviews)");
    expect(templates).not.toContain("at most 2 review rounds");
    expect(templates).toContain("host-sensitive hazards to CI");

    const flow = flat(readFileSync(join(ROOT, "assets/reference-configs/agentic-development-flow.md"), "utf-8"));
    const globalRules = flat(readFileSync(join(ROOT, "assets/reference-configs/global-working-rules.md"), "utf-8"));
    const overview = flat(readFileSync(join(ROOT, "assets/reference-configs/harness-overview.md"), "utf-8"));
    const uxGuard = flat(readFileSync(join(ROOT, "assets/reference-configs/ux-feature-guard.md"), "utf-8"));
    const issuePipe = flat(readFileSync(join(ROOT, "assets/reference-configs/issue-pipeline.md"), "utf-8"));
    const rootContext = flat(readFileSync(join(ROOT, "assets/templates/root-context.md"), "utf-8"));
    expect(flow).toContain("### When work stalls");
    expect(flow).toContain("merge_outcome_unknown");
    expect(flow).not.toContain("at most 50 changed lines");
    expect(globalRules).not.toContain("Security stays with the owner: credentials, tokens and secrets; permissions");
    expect(globalRules).toContain("list narrowed 2026-11-16");
    expect(globalRules).toContain("After three failed fixes, stop that loop and report the evidence.");
    expect(overview).not.toContain("sandbox grants and confirmation bypass");
    expect(overview).toContain("High alone does not require two reviews.");
    expect(uxGuard).not.toContain("before a frontend Sprint or contract executes");
    expect(uxGuard).toContain("only when the task explicitly requests design approval");
    expect(issuePipe).not.toContain("GitHub Issue Claims rule in root `AGENTS.md`");
    expect(rootContext).not.toContain("bun run test:files");
    expect(rootContext).toContain("Use this project's test runner.");
  });
});
