import { describe, test, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  BENCHMARK_PROFILES,
  BENCHMARK_PROVIDERS,
  STANDARD_BENCHMARK_PROFILES,
  loadHarnessScenarioManifest,
  validateHarnessBenchmarkReport,
  type HarnessBenchmarkReport,
} from "../scripts/run-harness-profile-benchmark";

const ROOT = join(import.meta.dir, "..");

describe("Skill eval assets", () => {
  const evals = JSON.parse(readFileSync(join(ROOT, "evals", "evals.json"), "utf-8")) as {
    skill_name: string;
    evals: Array<{
      id: number;
      slug: string;
      prompt: string;
      expected_output: string;
      files: string[];
      graders: {
        files_exist?: string[];
        files_contain?: Array<{ path: string; pattern: string }>;
        commands_succeed?: string[];
      };
      anti_graders?: {
        files_not_exist?: string[];
        files_not_contain?: Array<{ path: string; pattern: string }>;
      };
      expectations: string[];
    }>;
  };

  test("eval asset uses the correct skill name", () => {
    expect(evals.skill_name).toBe("repo-harness");
  });

  test("eval asset covers the core workflows", () => {
    expect(evals.evals.length).toBeGreaterThanOrEqual(4);
    const prompts = evals.evals.map((entry) => entry.prompt).join("\n");
    expect(prompts).toContain("Set up repo-harness for a new project");
    expect(prompts).toContain("Align AGENTS.md and CLAUDE.md in this existing repo");
    expect(prompts).toContain("Plan adoption of the current repo-harness in this older Claude Code repo");
    expect(prompts).toContain("Audit Claude and Codex workflow drift");
  });

  // SSD-06 migration: the pre-cutover 19-name facade list collapses into 8
  // canonical packages this eval asset actually exercises (repo-harness
  // itself, plus setup/plan/product/check/ship/architecture/chatgpt).
  // repo-harness-cross-review and merge-gate were never covered by this
  // day-to-day workflow eval asset either before or after the cutover.
  test("eval asset covers the public repo-harness action commands", () => {
    const combined = evals.evals
      .flatMap((entry) => [entry.prompt, entry.expected_output, ...entry.expectations])
      .join("\n");
    for (const command of [
      "repo-harness",
      "repo-harness-setup",
      "repo-harness-product",
      "repo-harness-check",
      "repo-harness-ship",
      "repo-harness-architecture",
    ]) {
      expect(combined).toContain(command);
    }
    expect(combined).toContain("existing repo");
    expect(combined).toContain("new project");
  });

  test("eval asset uses the merged planning owner", () => {
    const combined = JSON.stringify(evals);
    expect(combined).not.toContain("repo-harness-plan");
    expect(combined).toContain("repo-harness-check");
  });

  test("eval asset covers repo contract files and global hook routing", () => {
    const combined = evals.evals
      .flatMap((entry) => [entry.expected_output, ...entry.expectations])
      .join("\n");
    expect(combined).toContain(".ai/harness/");
    expect(combined).toContain("repo-harness-hook");
  });

  test("retired route shadow benchmark stays absent", () => {
    expect(evals.evals.some((entry) => entry.slug === "route-nl-vs-ts")).toBe(false);
  });

  test("eval asset defines deterministic graders", () => {
    for (const entry of evals.evals) {
      expect(entry.graders).toBeDefined();
      expect(
        (entry.graders.files_exist?.length ?? 0) +
          (entry.graders.files_contain?.length ?? 0) +
          (entry.graders.commands_succeed?.length ?? 0)
      ).toBeGreaterThan(0);
    }
  });

  function retiredPositiveGraders(graders: (typeof evals.evals)[number]["graders"]): string[] {
    const retiredContract = /tasks\/(?:todos?\.md|research\.md|reviews\/)|scripts\/check-task-sync|check-task-workflow|\.ai\/hooks\/run-hook\.sh|skill-factory-check|\.skill-factory-state\.json/;
    const paths = graders.files_exist ?? [];
    const patterns = graders.files_contain?.map(({ pattern }) => pattern) ?? [];
    return [...paths, ...patterns].filter((value) => retiredContract.test(value.replace(/\\([./])/g, "$1")));
  }

  test("positive graders do not require retired 3.0 contract artifacts", () => {
    for (const entry of evals.evals) {
      expect(retiredPositiveGraders(entry.graders), entry.slug).toEqual([]);
    }
  });

  test.each([
    String.raw`tasks/todo\.md`,
    String.raw`scripts/check-task-sync\.sh`,
  ])("flags a positive content grader matching %s", (pattern) => {
    expect(retiredPositiveGraders({ files_contain: [{ path: "final-response.md", pattern }] })).toEqual([pattern]);
  });

  test("flags a positive file existence grader for a retired artifact", () => {
    const path = "tasks/todo.md";
    expect(retiredPositiveGraders({ files_exist: [path] })).toEqual([path]);
  });

  test("eval ids and slugs are unique and outputs are non-empty", () => {
    const ids = new Set<number>();
    const slugs = new Set<string>();

    for (const entry of evals.evals) {
      expect(ids.has(entry.id)).toBe(false);
      expect(slugs.has(entry.slug)).toBe(false);
      ids.add(entry.id);
      slugs.add(entry.slug);
      expect(entry.slug.length).toBeGreaterThan(3);
      expect(entry.prompt.length).toBeGreaterThan(20);
      expect(entry.expected_output.length).toBeGreaterThan(20);
      expect(entry.files.length).toBeGreaterThan(0);
      for (const file of entry.files) {
        expect(existsSync(join(ROOT, file))).toBe(true);
      }
      if (entry.graders.files_contain) {
        for (const grader of entry.graders.files_contain) {
          expect(grader.path.length).toBeGreaterThan(0);
          expect(grader.pattern.length).toBeGreaterThan(0);
        }
      }
      if (entry.anti_graders?.files_not_contain) {
        for (const grader of entry.anti_graders.files_not_contain) {
          expect(grader.path.length).toBeGreaterThan(0);
          expect(grader.pattern.length).toBeGreaterThan(0);
        }
      }
      expect(entry.expectations.length).toBeGreaterThan(0);
      for (const expectation of entry.expectations) {
        expect(expectation.length).toBeGreaterThan(10);
      }
    }
  });
});

describe("Eval fixture contract", () => {
  const PRIMARY_MANIFEST = join(ROOT, "evals", "evals.json");
  // Every other checked-in eval definition that seeds a fixture directory.
  const OTHER_EVAL_MANIFESTS = [join(ROOT, "evals", "frontier-stress-test", "evals.json")];
  const HARNESS_SCENARIO_MANIFESTS = [
    join(ROOT, "evals", "harness", "scenarios.json"),
    join(ROOT, "evals", "harness", "regressions.json"),
  ];

  function manifestFixtureRefs(manifestPath: string): string[] {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      evals: Array<{ files: string[] }>;
    };
    return manifest.evals
      .flatMap((entry) => entry.files)
      .filter((file) => file.startsWith("evals/fixtures/"));
  }

  const harnessSeeds = HARNESS_SCENARIO_MANIFESTS.map(
    (manifestPath) => (JSON.parse(readFileSync(manifestPath, "utf-8")) as { seed: string }).seed,
  );

  // The reverse check counts every eval definition that seeds a fixture: the
  // primary skill-eval manifest, the frontier stress-test manifest and every
  // harness benchmark scenario manifest seed. A fixture directory that none of
  // them names is dead weight.
  const referencedFixtureDirs = new Set(
    [
      ...manifestFixtureRefs(PRIMARY_MANIFEST),
      ...OTHER_EVAL_MANIFESTS.flatMap(manifestFixtureRefs),
      ...harnessSeeds,
    ]
      .filter((rel) => rel.startsWith("evals/fixtures/"))
      .map((rel) => rel.split("/").slice(0, 3).join("/")),
  );

  test("every fixture path referenced by evals.json exists", () => {
    const refs = manifestFixtureRefs(PRIMARY_MANIFEST);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(existsSync(join(ROOT, ref)), ref).toBe(true);
    }
  });

  test("every directory under evals/fixtures is referenced by at least one eval", () => {
    const fixtureRoot = join(ROOT, "evals", "fixtures");
    const dirs = readdirSync(fixtureRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `evals/fixtures/${entry.name}`);
    expect(dirs.length).toBeGreaterThan(0);
    expect(dirs.filter((dir) => !referencedFixtureDirs.has(dir))).toEqual([]);
  });
});

describe("Three-tier regression benchmark matrix contract", () => {
  const RUNNER = join(ROOT, "scripts", "run-harness-profile-benchmark.ts");
  const VALIDATOR = join(ROOT, "scripts", "validate-harness-profile-benchmark.ts");
  const REGRESSIONS_MANIFEST = "evals/harness/regressions.json";

  test("regressions.json declares slim-worker and passes manifest validation", () => {
    expect(BENCHMARK_PROVIDERS).toContain("pi-light");
    const manifest = loadHarnessScenarioManifest(join(ROOT, REGRESSIONS_MANIFEST));
    expect(manifest.protocol).toBe("repo-harness-profile-benchmark/scenarios/v1");
    expect(manifest.profiles).toEqual([...BENCHMARK_PROFILES]);
    expect(manifest.profiles).toEqual(["no-harness", "adaptive-lite", "strict-harness", "slim-worker"]);
    expect(manifest.scenarios.map((scenario) => scenario.id)).toEqual([
      "single-authority-reuse",
      "no-compatibility-fallback",
      "preserve-assertions-on-fix",
      "fail-closed-missing-egress-field",
    ]);
  });

  test("plans deterministic offline --dry-run comparisons across Tier S, Fast Tier A, and Fast Tier B on regressions.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "evals-three-tier-bench-"));
    try {
      const offlineEnv = { ...process.env, PI_CODING_AGENT_DIR: join(dir, "absent") };
      const runCompare = (pairs: string, reportPath: string, extraArgs: string[] = []) => Bun.spawnSync(
        [
          process.execPath,
          RUNNER,
          "--dry-run",
          "--manifest", REGRESSIONS_MANIFEST,
          "--compare", pairs,
          "--report", reportPath,
          ...extraArgs,
        ],
        { cwd: ROOT, env: offlineEnv, stdout: "pipe", stderr: "pipe" },
      );
      const runValidate = (reportPath: string) => Bun.spawnSync(
        [process.execPath, VALIDATOR, "--report", reportPath],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );

      // Tier S (claude:slim-worker Opus) vs Fast Tier A (pi:slim-worker GPT-6.2 Sol)
      const tierSvsAReportPath = join(dir, "tier-s-vs-a.json");
      const tierSvsA = runCompare("claude:slim-worker,pi:slim-worker", tierSvsAReportPath);
      expect(tierSvsA.exitCode, tierSvsA.stderr.toString()).toBe(0);
      expect(runValidate(tierSvsAReportPath).exitCode).toBe(0);
      const tierSvsAReport = validateHarnessBenchmarkReport(tierSvsAReportPath) as HarnessBenchmarkReport;
      expect(tierSvsAReport.manifest).toBe(REGRESSIONS_MANIFEST);
      expect(tierSvsAReport.scenario_count).toBe(4);
      expect(tierSvsAReport.records).toHaveLength(8);
      const claudeSlim = tierSvsAReport.records.filter((record) => record.provider === "claude");
      const piSolSlim = tierSvsAReport.records.filter((record) => record.provider === "pi");
      expect(claudeSlim).toHaveLength(4);
      expect(piSolSlim).toHaveLength(4);
      expect(claudeSlim[0]!.command).toEqual(expect.arrayContaining([
        "claude", "--model", "opus", "--effort", "high", "--strict-mcp-config", "--tools", "Bash", "Read",
      ]));
      expect(claudeSlim[0]!.command).not.toContain("TaskCreate");
      expect(claudeSlim[0]!.command.at(-1)).toContain(".repo-harness/dispatch-input/1.md");
      expect(piSolSlim[0]!.command).toEqual(expect.arrayContaining([
        "pi", "--mode", "json", "--no-session", "--no-extensions", "--no-prompt-templates", "--no-mcp",
        "--provider", "magpie", "--model", "codex/gpt-6.2-sol", "--thinking", "high",
        "<pi-agent-dir>/extensions/magpie.ts",
      ]));
      expect(piSolSlim[0]!.command.filter((arg) => arg === "-e")).toHaveLength(2);
      expect(piSolSlim[0]!.command.at(-1)).toContain(".repo-harness/dispatch-input/1.md");

      // Fast Tier A (pi:slim-worker Sol) vs Fast Tier B (pi-light:slim-worker GLM-5.3-Flash)
      const tierAvsBReportPath = join(dir, "tier-a-vs-b.json");
      const firstTierAvsB = runCompare("pi:slim-worker,pi-light:slim-worker", tierAvsBReportPath);
      expect(firstTierAvsB.exitCode, firstTierAvsB.stderr.toString()).toBe(0);
      expect(runValidate(tierAvsBReportPath).exitCode).toBe(0);
      const firstReport = validateHarnessBenchmarkReport(tierAvsBReportPath);
      expect(firstReport.records).toHaveLength(8);
      const piLightSlim = firstReport.records.filter((record) => record.provider === "pi-light");
      expect(piLightSlim).toHaveLength(4);
      const lightCommand = piLightSlim[0]!.command;
      expect(lightCommand).toEqual(expect.arrayContaining([
        "pi", "--mode", "json", "--no-session", "--no-extensions", "--no-prompt-templates", "--no-mcp",
        "--provider", "zai", "--model", "glm-5.3-flash",
      ]));
      expect(lightCommand).not.toContain("--thinking");
      expect(lightCommand.some((arg) => arg.includes("magpie.ts"))).toBe(false);
      expect(lightCommand.filter((arg) => arg === "-e")).toHaveLength(1);
      const extFlagIndex = lightCommand.indexOf("-e");
      expect(lightCommand[extFlagIndex + 1]).toContain("repo-harness/src/pi/extension.ts");
      expect(lightCommand.at(-1)).toContain(".repo-harness/dispatch-input/1.md");

      // Determinism: a repeated offline dry-run yields identical command plans.
      const secondTierAvsBReportPath = join(dir, "tier-a-vs-b-repeat.json");
      const secondTierAvsB = runCompare("pi:slim-worker,pi-light:slim-worker", secondTierAvsBReportPath);
      expect(secondTierAvsB.exitCode, secondTierAvsB.stderr.toString()).toBe(0);
      const secondReport = validateHarnessBenchmarkReport(secondTierAvsBReportPath);
      expect(secondReport.records.map((record) => record.command))
        .toEqual(firstReport.records.map((record) => record.command));

      // Fast Tier B no-harness vs slim-worker keeps same-provider profile comparison and omits hook extension on no-harness.
      const lightProfilesReportPath = join(dir, "tier-b-profiles.json");
      const lightProfiles = runCompare(
        "pi-light:no-harness,pi-light:slim-worker",
        lightProfilesReportPath,
        ["--scenario", "single-authority-reuse"],
      );
      expect(lightProfiles.exitCode, lightProfiles.stderr.toString()).toBe(0);
      expect(runValidate(lightProfilesReportPath).exitCode).toBe(0);
      const lightProfilesReport = validateHarnessBenchmarkReport(lightProfilesReportPath);
      expect(lightProfilesReport.comparison?.interpretation).toContain("same provider");
      const noHarnessCmd = lightProfilesReport.records.find((record) => record.profile === "no-harness")!.command;
      expect(noHarnessCmd).toEqual(expect.arrayContaining(["--no-skills", "--no-context-files", "--provider", "zai", "--model", "glm-5.3-flash"]));
      expect(noHarnessCmd).not.toContain("-e");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed with exit 2 on invalid pairs, incompatible flag combos, undeclared manifest profiles, and missing pi binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "evals-bench-fail-closed-"));
    const runsRoot = join(ROOT, ".ai/harness/runs");
    mkdirSync(runsRoot, { recursive: true });
    const repoScratch = mkdtempSync(join(runsRoot, "evals-contract-three-profile-"));
    try {
      const marker = join(dir, "child-started");
      const rulePath = join(dir, "rule.md");
      writeFileSync(rulePath, "Enforce explicit schema versions on all payloads.\n");
      const reportPath = join(dir, "should-not-exist.json");
      for (const executable of ["git", "pi"]) {
        const stubPath = join(dir, executable);
        writeFileSync(stubPath, `#!/bin/sh\nprintf started > '${marker}'\n`);
        chmodSync(stubPath, 0o755);
      }
      const runIsolated = (args: string[]) => Bun.spawnSync(
        [process.execPath, RUNNER, ...args, "--report", reportPath],
        { cwd: ROOT, env: { ...process.env, PATH: dir, PI_CODING_AGENT_DIR: dir }, stdout: "pipe", stderr: "pipe" },
      );

      const threeProfileManifestPath = join(repoScratch, "three-profile-regressions.json");
      const baseManifest = JSON.parse(readFileSync(join(ROOT, REGRESSIONS_MANIFEST), "utf-8")) as Record<string, unknown>;
      writeFileSync(threeProfileManifestPath, JSON.stringify({
        ...baseManifest,
        profiles: [...STANDARD_BENCHMARK_PROFILES],
      }, null, 2));

      const cases: Array<{ label: string; args: string[]; error: string }> = [
        {
          label: "unknown provider in --compare",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--compare", "unknown:slim-worker,pi-light:slim-worker"],
          error: "invalid --compare provider/profile pair: unknown:slim-worker",
        },
        {
          label: "unknown profile in --compare",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--compare", "pi-light:bad-profile,claude:slim-worker"],
          error: "invalid --compare provider/profile pair: pi-light:bad-profile",
        },
        {
          label: "duplicate pairs in --compare",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--compare", "pi-light:slim-worker,pi-light:slim-worker"],
          error: "--compare requires two distinct provider:profile pairs",
        },
        {
          label: "--compare combined with --ablation-rule",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--compare", "pi:slim-worker,pi-light:slim-worker", "--ablation-rule", rulePath],
          error: "--compare cannot be combined with --provider, --profile, --ablation-rule, or --regrade-existing",
        },
        {
          label: "--compare combined with --provider",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--compare", "pi:slim-worker,pi-light:slim-worker", "--provider", "claude"],
          error: "--compare cannot be combined with --provider, --profile, --ablation-rule, or --regrade-existing",
        },
        {
          label: "--provider pi-light combined with --ablation-rule",
          args: ["--dry-run", "--manifest", REGRESSIONS_MANIFEST, "--provider", "pi-light", "--ablation-rule", rulePath],
          error: "--ablation-rule supports Codex and Claude",
        },
        {
          label: "--compare requesting slim-worker against 3-profile manifest",
          args: ["--dry-run", "--manifest", threeProfileManifestPath, "--compare", "claude:strict-harness,pi-light:slim-worker"],
          error: '--compare profile "slim-worker" is not declared in manifest profiles',
        },
      ];

      for (const entry of cases) {
        const res = runIsolated(entry.args);
        expect(res.exitCode, `${entry.label}: ${res.stderr.toString()}`).toBe(2);
        expect(res.stderr.toString(), entry.label).toContain(entry.error);
      }

      rmSync(join(dir, "pi"));
      const missingPiBinary = runIsolated([
        "--execute", "--manifest", REGRESSIONS_MANIFEST, "--compare", "pi-light:no-harness,pi-light:slim-worker",
      ]);
      expect(missingPiBinary.exitCode).toBe(2);
      expect(missingPiBinary.stderr.toString()).toContain("Pi binary not found on PATH");

      expect(existsSync(marker)).toBe(false);
      expect(existsSync(reportPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoScratch, { recursive: true, force: true });
    }
  });
});
