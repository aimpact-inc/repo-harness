import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join, posix } from "path";
import { decodePlanBlock } from "../src/core/board/plan-block";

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

  test("each surviving skill-commands facade declares its name and routing keys", () => {
    for (const command of ["repo-harness-check", "repo-harness-ship", "repo-harness-architecture"]) {
      const path = join(COMMAND_ROOT, command, "SKILL.md");
      expect(existsSync(path)).toBe(true);
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      expect(frontmatter).toContain(`name: ${command}`);
      expect(frontmatter).toContain("description:");
      expect(frontmatter).toContain("when_to_use:");
    }
  });

  test("facade descriptions and triggers meet the host metadata requirements", () => {
    for (const command of ["repo-harness-check", "repo-harness-ship", "repo-harness-architecture"]) {
      const body = readCommand(command);
      const frontmatter = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? "";

      const whenToUse = frontmatter.match(/^when_to_use:\s*(.+)$/m)?.[1] ?? "";
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(whenToUse).toContain(command);
    }
  });

  test("planning and review grant no implementation authority", () => {
    const create = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/create.md"), "utf-8");
    const review = readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review.md"), "utf-8");
    expect(create).toContain("A plan does not grant implementation approval");
    expect(create).toContain("Do not edit implementation files in planning mode");
    expect(create).toContain("existing task authorization");
    expect(review).toContain("Keep review read-only");
    expect(review).toContain("Do not implement the plan");
  });

  test("the root package ships the reusable-workflow rubric", () => {
    const path = "references/workflow-packaging-rubric.md";
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.files).toContain(path);
    expect(existsSync(join(ROOT, path))).toBe(true);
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

  test("setup's migrate and upgrade modes preserve user-owned surfaces", () => {
    const migrate = readReference("repo-harness-setup", "migrate.md");
    const upgrade = readReference("repo-harness-setup", "upgrade.md");

    expect(migrate).toContain("Preserve or archive user-authored content");
    expect(migrate).toContain("ownership=known_generated");
    expect(upgrade).toContain("known_generated");
    expect(upgrade).toContain("Preserve `_ref/`, `_ops/`, secrets, local env, custom hooks");
  });

  test("setup's ci-scope mode keeps the complete matrix release-only and repository settings user-owned", () => {
    const setup = readSkillPackage("repo-harness-setup");
    const ciScope = readReference("repo-harness-setup", "ci-scope.md").replace(/\s+/g, " ");

    expect(setup).toContain("Impact-scoped PR CI with a release-only full matrix -> `references/ci-scope.md`");
    expect(ciScope).toContain("`REVIEWED_JOBS` holds each targeted family job's exact header");
    expect(ciScope).toContain("`REVIEWED_SCRIPTS` holds the exact text of each package script");
    expect(ciScope).toContain("Refuse workflow-level keys outside `name`, `run-name`, `on`, `permissions`, `concurrency` and `jobs`");
    expect(ciScope).toContain("For a dispatch run only, the ref (`github.ref`) must be on an allowlist");
    expect(ciScope).toContain("Both the planner and the aggregate gate check the ref. Routine runs do not check it");
    expect(ciScope).toContain("It never tells the author to use release validation");
    expect(ciScope).toContain("A missing or empty plan, or a plan for another SHA, fails the gate");
    expect(ciScope).toContain("Never change repository settings, environments, rulesets");
    expect(ciScope).toContain("Never dispatch release validation");
    expect(ciScope).toContain("Hard enforcement needs user-owned settings");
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

  test("the product package has no sprint reference", () => {
    const product = readSkillPackage("repo-harness-product");

    expect(existsSync(join(SKILLS_ROOT, "repo-harness-product", "references", "sprint.md"))).toBe(false);
    expect(product).not.toContain("references/sprint.md");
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

  test("issue-flow child template carries an architecture slice of the capability document", () => {
    const templates = readReference("repo-harness-issue-flow", "templates.md");

    expect(templates).toContain("## Architecture slice");
    expect(templates).toContain("flowchart LR");
    expect(templates).toMatch(/classDef target [^\n]*/);
    expect(templates).toMatch(/class p1_component_[a-z0-9_]+ target/);
    expect(templates).toContain("entrypoint.action-commands.selection-projection");
    expect(templates).toMatch(/`[a-z0-9/.-]+\.ts#[A-Za-z][A-Za-z0-9]*`/);
    expect(templates).toMatch(/\/blob\/<sha>\/docs\/architecture\/modules\/<domain>\/<capability>\.md/);
  });

  test("archimap node links resolve relative to the map directory", () => {
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");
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
    const template = readFileSync(join(SKILLS_ROOT, "repo-harness-archimap", "assets", "template.html"), "utf-8");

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

  test("issue-flow links the review rules and preserves claim and publication authority", () => {
    const orchestrator = readReference("repo-harness-issue-flow", "orchestrator.md");
    const worker = readReference("repo-harness-issue-flow", "worker.md");
    const acceptor = readReference("repo-harness-issue-flow", "acceptor.md");

    expect(orchestrator).toContain("[route labeling test](coordinator-gh.md#21-route-labeling-test)");
    // The worker reads the coordinator-posted claim and never posts its own.
    expect(worker).toContain("The coordinator claims the writer role for you");
    expect(worker).toContain("Do not post a claim of your own");
    expect(worker).toContain("Without a claim that names you, do not start");
    expect(worker).not.toContain("Coordinator: none");
    expect(worker).toContain("Status: released");

    expect(acceptor).toContain("rh review publish --pr <n> --receipt <path> --seat <gatekeeper|reviewer>");
    expect(acceptor).toContain("repo-harness-review-publish-receipt");
    expect(acceptor).toContain("review_publish_unknown");
    expect(acceptor).toContain("model_relation");
    const flat = (text: string) => text.replace(/\s+/g, " ");
    expect(flat(acceptor)).toContain("fix_delta_files");
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const rootDoc = flat(readFileSync(join(ROOT, file), "utf8"));
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings)");
      expect(rootDoc).toContain("(assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode)");
      expect(rootDoc).not.toContain("fix_delta_files");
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
    expect(flat(orchestrator)).not.toContain("fix_delta_files");
    expect(flat(orchestrator)).toContain("(acceptor.md#1-who-accepts)");
    expect(flat(orchestrator)).toContain("(acceptor.md#22-rounds)");
    expect(flat(acceptor)).toContain("A `FAIL` has at least one P0 or P1 finding. A P2 and a P3 do not block a merge: a `PASS` record carries them in the review record. Rule 3 decides what follows a `FAIL` in round 2. A merge always needs a `PASS` record.");
  });

  test("issue-flow links the coordinator and local orchestrator references", () => {
    const skill = readSkillPackage("repo-harness-issue-flow");
    const orchestrator = readReference("repo-harness-issue-flow", "orchestrator.md");

    expect(skill).toContain("references/coordinator-gh.md");
    expect(skill).toContain("references/orchestrator.md");
    expect(orchestrator).not.toContain("acceptance_merge_off");
  });

  test("repo-harness-autopilot requires owner-local authority", () => {
    const skill = readSkillPackage("repo-harness-autopilot");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

    expect(frontmatter).toContain("name: repo-harness-autopilot");
    expect(frontmatter).toContain("disable-model-invocation: true");
    expect(skill).toContain("Bot entrypoint. Explicit invoke only.");
    expect(skill).toContain("Only the owner's explicit local instruction");
    expect(skill).toContain("owner's own words typed in this session");
    expect(skill).toContain("Never call `rh publication merge`");
  });

  test("cloud-bridge keeps its trigger metadata and credential guidance", () => {
    const skill = readSkillPackage("repo-harness-cloud-bridge");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

    expect(frontmatter).toContain("name: repo-harness-cloud-bridge");
    expect(frontmatter).toContain("when_to_use:");
    expect(frontmatter).not.toContain("disable-model-invocation: true");
    expect(skill).toContain("GitHub App");
    expect(skill).toContain("personal access token (PAT)");
    expect(skill).toContain("Keychain");
  });

  test("issue-flow keeps the event IDs and owner authorization limits", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const orchestrator = flat(readReference("repo-harness-issue-flow", "orchestrator.md"));
    const events = flat(readReference("repo-harness-issue-flow", "events.md"));

    expect(events).toContain("issue.edited");
    expect(events).toContain("issue.labeled");
    expect(events).toContain("no `rh` command takes one");

    expect(orchestrator).toContain("Never hold non-I1/I2/deployment standalone issues for the owner");
    expect(orchestrator).toContain("a dual sign-off of the orchestrator and a council member from a different model family");
  });

  test("issue-flow and the reference configs keep the I1, I2 and publication guardrails", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const triage = flat(readFileSync(join(COMMAND_ROOT, "repo-harness-check/references/review-comment-triage.md"), "utf-8"));
    expect(triage).toContain("(`I1` credentials or secrets, `I2` irreversible deletion, or migrations)");
    expect(triage).not.toContain("This reference adds privacy, billing");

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

    const boardRef = flat(readReference("repo-harness-issue-flow", "board.md"));
    expect(boardRef).toContain("Only a dual head (I1/I2/I3) needs two reviews");
    expect(boardRef).not.toContain("A High head needs two reviews");
    expect(boardRef).not.toContain("plan_unavailable");

    const orchestrator = flat(readReference("repo-harness-issue-flow", "orchestrator.md"));
    const acceptor = flat(readReference("repo-harness-issue-flow", "acceptor.md"));
    expect(orchestrator).toContain("autopilot_park_required");
    expect(acceptor).toContain("Dual High (2 parallel reviews)");
    const flow = flat(readFileSync(join(ROOT, "assets/reference-configs/agentic-development-flow.md"), "utf-8"));
    const globalRules = flat(readFileSync(join(ROOT, "assets/reference-configs/global-working-rules.md"), "utf-8"));
    const overview = flat(readFileSync(join(ROOT, "assets/reference-configs/harness-overview.md"), "utf-8"));
    expect(flow).toContain("merge_outcome_unknown");
    expect(globalRules).not.toContain("Security stays with the owner: credentials, tokens and secrets; permissions");
    expect(globalRules).toContain("list narrowed 2026-11-16");
    expect(overview).not.toContain("sandbox grants and confirmation bypass");
    expect(overview).toContain("High alone does not require two reviews.");
  });
});
