import { describe, test, expect } from "bun:test";
import { readFileSync, readdirSync, existsSync, lstatSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync, realpathSync, openSync, closeSync, chmodSync, symlinkSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { buildProgram } from "../src/cli/index";
import { namesRetiredCli, RETIRED_CLI_PROTOCOL_HEADERS } from "../src/core/skill-surface/cli-name";
import { REVIEW_START_HEADER, REVIEW_START_STATUS_HEADER } from "../src/core/board/review";
import { RETIRED_CLI_LINES } from "./helpers/install-ownership";

const ROOT = join(import.meta.dir, "..");
const ROOT_ARCHCTX_PIN = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { dependencies: { archctx: string } }
).dependencies.archctx;

function read(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf-8");
}

describe("Bootstrap Script Contracts", () => {
  test("root SKILL stays a compact five-action router", () => {
    const skill = read("SKILL.md");
    const body = skill.replace(/^---\n[\s\S]*?\n---\n/u, "");
    // The root SKILL.md is the router: every host loads it into context on every
    // session, before any action is chosen. The 2048-byte ceiling is a standing
    // budget on that always-resident cost, not an arbitrary style limit — content
    // that grows past it belongs in a reference file the router points at.
    expect(Buffer.byteLength(body, "utf-8")).toBeLessThanOrEqual(2048);
    expect(skill.split("\n").length).toBeLessThanOrEqual(80);
  });

  test("router exposes only the five default semantic actions", () => {
    const skill = read("SKILL.md");
    for (const [index, action] of ["setup", "plan", "execute", "verify", "handoff"].entries()) {
      expect(skill).toContain(`${index + 1}. **${action}**`);
    }
    expect(skill).not.toContain("Core Plans (A-F)");
    expect(skill).not.toContain("Custom Presets (G-K)");
    expect(skill).not.toContain("## Hook");
  });

  test("Codex agent metadata should exist for user-level installation", () => {
    const metadata = read("agents/openai.yaml");
    expect(metadata).toContain("interface:");
    expect(metadata).toContain('display_name: "repo-harness"');
    expect(metadata).toContain("short_description:");
    expect(metadata).toContain("default_prompt:");
  });

  test("Codex fleet subagent TOML definitions should exist with required keys", () => {
    const packageManifest = JSON.parse(read("package.json"));
    expect(packageManifest.files).toContain("agents/");
    const specs: Array<{ name: string; model: string; effort: string; sandboxMode?: string }> = [
      { name: "explorer", model: "gpt-6-luna", effort: "high", sandboxMode: "read-only" },
      { name: "deep-reasoner", model: "gpt-6.2-sol", effort: "high", sandboxMode: "read-only" },
      { name: "harness-evaluator", model: "gpt-6.2-sol", effort: "medium", sandboxMode: "workspace-write" },
    ];

    for (const spec of specs) {
      const path = `.codex/agents/${spec.name}.toml`;
      expect(existsSync(join(ROOT, path))).toBe(true);

      const toml = read(path);
      expect(toml).toContain(`name = "${spec.name}"`);
      expect(toml).toContain("description = ");
      expect(toml).toContain(`model = "${spec.model}"`);
      expect(toml).toContain(`model_reasoning_effort = "${spec.effort}"`);
      expect(toml).not.toContain("Opus 4.8 at max effort");
      expect(toml).not.toContain("Sonnet 5 at max effort");
      expect(toml).toContain("developer_instructions = '''");
      // Persona owns role identity only. The execution boundary is injected once
      // by the runtime task packet (SubagentStart context), contract- and
      // writability-aware, so a read-only persona is never told to implement.
      expect(toml).not.toContain(
        "Execution boundary: implement exactly the Goal, In scope items, Allowed Paths, and Exit Criteria in this brief."
      );
      expect(read(`agents/fleet/${spec.name}.md`)).toContain(`name: ${spec.name}`);
      if (spec.sandboxMode) {
        expect(toml).toContain(`sandbox_mode = "${spec.sandboxMode}"`);
      }
    }

    expect(existsSync(join(ROOT, "agents/fleet/explore.md"))).toBe(false);

    const evaluator = read("agents/fleet/harness-evaluator.md");
    expect(evaluator).toContain("EVAL: PASS");
    expect(evaluator).toContain("fail closed");
    expect(evaluator).toContain("disposable clone/worktree");
    expect(evaluator).toContain("--run-adoption-profile");
    expect(evaluator).toContain("Workspace-write is disposable-only");
    expect(evaluator).toContain("debug-ground-truth profile is also retired");
    expect(evaluator).not.toContain("bun run benchmark:debug");

    const routing = read("docs/reference-configs/agentic-development-flow.md");
    expect(routing).toContain("Use independent gatekeeper/cross-model review for large changes, I1/I2 paths or model uncertainty");
    expect(routing).toContain("Ordinary work has no plan/contract/review/notes");
  });

  test("repo root should include routing docs and one typed hook implementation", () => {
    expect(existsSync(join(ROOT, "CLAUDE.md"))).toBe(true);
    expect(existsSync(join(ROOT, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(ROOT, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(ROOT, ".codex/hooks.json"))).toBe(false);
    expect(existsSync(join(ROOT, "src/cli/hook-entry.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "src/cli/hook/runtime.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "src/cli/hook/hook-input.ts"))).toBe(true);

    const claude = read("CLAUDE.md");
    const agents = read("AGENTS.md");

    for (const file of ["CLAUDE.md", "AGENTS.md"]) {
      expect(lstatSync(join(ROOT, file)).isFile()).toBe(true);
      expect(read(file)).not.toMatch(/^@(?:AGENTS|CLAUDE)\.md\s*$/m);
      for (const section of ["Workflow", "Code Optimization Principles", "Testing", "Writing", "UI"]) {
        expect(read(file)).toContain(`## ${section}\n`);
      }
    }
    // Both standalone hosts must share all rules before host-specific guidance.
    const sharedRules = (content: string) => content.split(/\n## (?:Claude Code|Codex)\n/)[0]!;
    expect(sharedRules(claude)).toBe(sharedRules(agents));
    expect(agents).toContain('current task explicitly authorizes main publication');
    expect(claude).toContain("## Claude Code");
    expect(claude).toContain("~/.claude/settings.json");
    expect(agents).toContain("## Codex");
    expect(agents).toContain("~/.codex/hooks.json");
    expect(agents).toContain("~/.codex/skills");
  });

  test("the retired-command detector matches each call and prose, and skips the closed exclusion list", async () => {
    expect(buildProgram().name()).toBe("rh");
    const { PROTOCOL_HEADERS } = await import(join(ROOT, "assets/herdr/github-events/filter.mjs"));
    expect(RETIRED_CLI_PROTOCOL_HEADERS).toEqual(expect.arrayContaining([...PROTOCOL_HEADERS, REVIEW_START_HEADER, REVIEW_START_STATUS_HEADER]));
    for (const line of [...RETIRED_CLI_LINES.calls, RETIRED_CLI_LINES.prose]) expect([line, namesRetiredCli(line)]).toEqual([line, true]);
    for (const line of RETIRED_CLI_LINES.excluded) expect([line, namesRetiredCli(line)]).toEqual([line, false]);
    // The shipped rules name this repository by its slug outside the markers, so a user who pastes that
    // profile must not get a notice on every update (#2799).
    const shipped = read("assets/reference-configs/global-working-rules.md").split("\n");
    expect(shipped).toContain("- Details: aimpact-inc/repo-harness issue #2008.");
    expect(shipped.filter((line) => /[A-Za-z0-9-]+\/repo-harness/u.test(line)).filter(namesRetiredCli)).toEqual([]);
  });

  test("repo package should expose workflow verification scripts", () => {
    const pkg = JSON.parse(read("package.json"));
    const cliEntry = read("src/cli/index.ts");
    expect(pkg.name).toBe("repo-harness");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin.rh).toBe("src/cli/index.ts");
    expect(pkg.bin["repo-harness-hook"]).toBe("dist/hook-entry.js");
    expect(pkg.files).toContain("assets/");
    expect(pkg.files).not.toContain("docs/reference-configs/");
    expect(cliEntry).toContain("CLI_VERSION");
    expect(cliEntry).toContain("buildDocsCommand");
    expect(cliEntry).not.toMatch(/\\.version\\(['\"][0-9]+\\.[0-9]+\\.[0-9]+['\"]\\)/);
    expect(pkg.scripts["check:ci"]).toBe("bash scripts/check-ci.sh");
    expect(pkg.scripts["check:brain"]).toBeUndefined();
    expect(pkg.scripts["check:task-sync"]).toBeUndefined();
    expect(pkg.scripts["check:deploy-sql"]).toBe("rh run check-deploy-sql-order");
    expect(pkg.scripts["check:architecture-sync"]).toBeUndefined();
    expect(pkg.scripts["check:task-workflow"]).toBeUndefined();
    expect(pkg.scripts["check:context-files"]).toBe("rh run check-context-files");
    expect(pkg.scripts["sync:brain"]).toBeUndefined();
  });

  test("ci gate verifies the candidate without creating routine handoff artifacts", () => {
    const ciGate = read("scripts/check-ci.sh");
    const bunfig = read("bunfig.toml");
    const prepare = 'REPO_HARNESS_SKIP_RESUME_REFRESH=1 bash scripts/prepare-handoff.sh "ci gate"';
    const resume = 'bash scripts/codex-handoff-resume.sh --cwd . --reason "ci gate"';

    expect(bunfig).toContain("maxConcurrency = 4");
    expect(ciGate).not.toContain(prepare);
    expect(ciGate).not.toContain(resume);
    expect(ciGate).toContain("bun run check:type");
    expect(ciGate).toContain("run_bun_tests");
  });

  test("ci workflow should run MCP path matrix across hosted operating systems", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(workflow).toContain("mcp-path-matrix:");
    expect(workflow).toContain("MCP path matrix (${{ matrix.os }})");
    expect(workflow).toContain("ubuntu-latest");
    expect(workflow).toContain("macos-latest");
    expect(workflow).toContain("windows-latest");
    expect(workflow).toContain("tests/cli/mcp-workspaces.test.ts");
    expect(workflow).toContain("tests/cli/mcp-reader-tools.test.ts");
    expect(workflow).toContain("tests/cli/mcp-policy.test.ts");
    expect(workflow).toContain("tests/cli/mcp-stdio.test.ts");
    for (const deleted of ["tests/cli/mcp-http.test.ts", "tests/cli/mcp-oauth.test.ts", "tests/effects/operator-task-activity.test.ts"]) {
      expect(workflow).not.toContain(deleted);
    }
  });

  test("release gate should delegate owned checks to the ci gate", () => {
    const releaseGate = read("scripts/check-npm-release.sh");
    const ciGate = read("scripts/check-ci.sh");
    const pkg = JSON.parse(read("package.json"));
    expect(releaseGate).toContain('npm view "${name}@${PACKAGE_VERSION}"');
    expect(releaseGate).toContain("bash scripts/check-ci.sh");
    expect(releaseGate.indexOf("bash scripts/check-ci.sh")).toBeGreaterThan(
      releaseGate.indexOf('npm view "${name}@${PACKAGE_VERSION}"')
    );
    for (const name of ["PACKAGE_NAME", "CONSOLE_NAME"]) {
      expect(releaseGate.indexOf(`check_unpublished "$${name}"`)).toBeGreaterThan(-1);
      expect(releaseGate.indexOf("bash scripts/check-ci.sh release")).toBeGreaterThan(
        releaseGate.indexOf(`check_unpublished "$${name}"`)
      );
    }
    expect(ciGate).toContain("bash scripts/check-tarball-install-smoke.sh");
    expect(pkg.scripts["check:release-published"]).toBe("bash scripts/check-release-published.sh");
    expect(pkg.scripts["smoke:tarball-install"]).toBe("bash scripts/check-tarball-install-smoke.sh");
  });

  test("two-package release gates enforce publication order and registry evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-gate-"));
    try {
      for (const file of ["scripts/check-npm-release.sh", "scripts/check-release-published.sh", "package.json", "packages/operator-web/package.json", "src/core/skill-surface/plugin-manifest.ts"]) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        copyFileSync(join(ROOT, file), join(dir, file));
      }
      const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
      mkdirSync(join(dir, "bin"));
      const bun = Bun.which("bun")!;
      writeFileSync(join(dir, "bin/bun"), `#!/bin/bash\nif [[ "\${1:-}" == run && "\${2:-}" == check:helpers ]] || [[ "\${1:-}" == scripts/runtime-evidence-receipt.ts || "\${1:-}" == scripts/check-skill-version.ts ]]; then exit 0; fi\nexec "${bun}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "bin/npm"), `#!/bin/bash\necho "$*" >> "$CALLS"\nif [[ "$1" == view && "$2" == *@* ]]; then\n  if [[ "$PUBLISHED" == "$2" || "$PUBLISHED" == both ]]; then printf '{"version":"%s","dist.integrity":"sha512-x","dist.shasum":"abc","dist.tarball":"url"}\\n' "\${VIEW_VERSION:-${version}}"; exit 0; fi\n  echo 'E404 not in this registry' >&2; exit 1\nfi\nif [[ "$1" == view ]]; then printf '{"latest":"%s"}\\n' "\${LATEST:-${version}}"; exit 0; fi\nif [[ "$1" == pack ]]; then name="\${2%@*}"; echo "[{\\\"filename\\\":\\\"$name-${version}.tgz\\\",\\\"integrity\\\":\\\"\${INTEGRITY:-sha512-x}\\\",\\\"shasum\\\":\\\"abc\\\"}]"; exit 0; fi\nexit 0\n`, { mode: 0o755 });
      writeFileSync(join(dir, "bin/git"), "#!/bin/bash\n[[ \"$1\" == rev-parse && -n \"$NO_TAG\" ]] && exit 1\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(dir, "scripts/check-ci.sh"), "#!/bin/bash\nexit 0\n");
      const calls = join(dir, "calls");
      const runGate = (script: string, args: string[], env: Record<string, string>) => spawnSync("bash", [join(dir, "scripts", script), ...args], {
        cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, CALLS: calls, ...env },
      });
      const core = { npm_package_name: "repo-harness" };
      writeFileSync(calls, "");
      expect(runGate("check-npm-release.sh", ["--prepublish"], { npm_package_name: "unknown" }).status).not.toBe(0);
      expect(readFileSync(calls, "utf8")).toBe("");
      const missing = runGate("check-npm-release.sh", ["--prepublish"], core);
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain(`repo-harness-operator-web@${version}`);
      expect(missing.stderr).toContain("E404 not in this registry");
      const consoleGate = runGate("check-npm-release.sh", ["--prepublish"], { npm_package_name: "repo-harness-operator-web", PUBLISHED: `repo-harness@${version}` });
      expect(consoleGate.status).toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, PUBLISHED: `repo-harness-operator-web@${version}` }).status).toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, RELEASE_CONSOLE_PUBLISHED: version }).status).toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, RELEASE_CONSOLE_PUBLISHED: version, PUBLISHED: `repo-harness@${version}` }).status).not.toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, RELEASE_CONSOLE_PUBLISHED: "0.0.0" }).status).not.toBe(0);
      expect(runGate("check-npm-release.sh", [], {}).status).toBe(0);
      expect(runGate("check-npm-release.sh", [], { PUBLISHED: `repo-harness-operator-web@${version}` }).status).not.toBe(0);
      const verified = runGate("check-release-published.sh", [version], { PUBLISHED: "both" });
      expect(verified.status).toBe(0);
      expect(verified.stdout).toContain(`checking repo-harness-operator-web@${version}`);
      expect(verified.stdout).toContain(`checking repo-harness@${version}`);
      const beforeTag = runGate("check-release-published.sh", [version, "--before-tag"], { PUBLISHED: "both" });
      expect(beforeTag.status).toBe(0);
      expect(beforeTag.stdout).toContain("the tag is not checked");
      expect(runGate("check-release-published.sh", [version, "--before-tag"], { PUBLISHED: "both", NO_TAG: "1" }).status).toBe(0);
      expect(runGate("check-release-published.sh", [version], { PUBLISHED: "both", NO_TAG: "1" }).status).not.toBe(0);
      for (const [env, message] of [[{ VIEW_VERSION: "0.0.0" }, "npm view returned version 0.0.0"], [{ LATEST: "0.0.0" }, "latest dist-tag is 0.0.0"], [{ INTEGRITY: "wrong" }, "packed tarball integrity does not match"]] as const) {
        const mismatch = runGate("check-release-published.sh", [version, "--before-tag"], { PUBLISHED: "both", ...env });
        expect(mismatch.status).not.toBe(0);
        expect(mismatch.stderr).toContain(message);
      }
      const badIntegrity = runGate("check-release-published.sh", [version], { PUBLISHED: "both", INTEGRITY: "wrong" });
      expect(badIntegrity.status).not.toBe(0);
      expect(badIntegrity.stderr).toContain(`repo-harness-operator-web@${version}`);
      const manifest = join(dir, "packages/operator-web/package.json");
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      pkg.version = "0.0.0";
      writeFileSync(manifest, JSON.stringify(pkg));
      writeFileSync(calls, "");
      expect(runGate("check-npm-release.sh", ["--prepublish"], core).status).not.toBe(0);
      expect(readFileSync(calls, "utf8")).toBe("");
      const published = runGate("check-release-published.sh", ["0.26.5"], {});
      expect(published.status).not.toBe(0);
      expect(published.stdout).toContain("repo-harness-operator-web@0.26.5");
      expect(published.stderr).toContain("repo-harness-operator-web@0.26.5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("release owner steps bind the command list and the tag readback to the release commit (#2006)", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-owner-"));
    // guard accepts only the worktree path that plan prints; the pid keeps parallel runs apart.
    const planVersion = `1.2.${process.pid}`;
    const worktree = `/tmp/repo-harness-wt-release-${planVersion}`;
    const otherVersion = `1.4.${process.pid}`;
    const otherWorktree = `/tmp/repo-harness-wt-release-${otherVersion}`;
    const guardVersion = `1.9.${process.pid}`;
    const guardWorktree = `/tmp/repo-harness-wt-release-${guardVersion}`;
    const ownedWorktrees: string[] = [];
    try {
      const repo = join(dir, "repo");
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" } });
        expect(result.status).toBe(0);
        return result.stdout.trim();
      };
      const addWorktree = (wtPath: string, sha: string) => {
        expect(existsSync(wtPath)).toBe(false);
        git("worktree", "add", "-q", "--detach", wtPath, sha);
        ownedWorktrees.push(wtPath);
      };
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, "packages/operator-web"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      copyFileSync(join(ROOT, "scripts/release-owner-steps.sh"), join(repo, "scripts/release-owner-steps.sh"));
      const release = (version: string, section = true) => {
        writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "${version}"\n}\n`);
        writeFileSync(join(repo, "packages/operator-web/package.json"), `{\n  "name": "repo-harness-operator-web",\n  "version": "${version}"\n}\n`);
        writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${section ? version : "0.0.2"}] - 2026-11-09\n\nRelease ${version}.\n\n### Upgrade\n\nRun step ${version}.\n\n### Changed\n\n- Change.\n\n## [0.0.1]\n\nOld.\n`);
        git("add", "-A");
        git("commit", "-qm", `release ${version}`);
        return git("rev-parse", "HEAD");
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      const first = release("1.0.0");
      const second = release("1.1.0");
      git("init", "-q", "--bare", join(dir, "remote.git"));
      git("remote", "add", "origin", join(dir, "remote.git"));
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      git("tag", "-a", "v1.0.0", first, "-m", "v1.0.0");
      git("push", "-q", "origin", "v1.0.0");
      git("tag", "-a", "v1.1.0", first, "-m", "v1.1.0");
      git("push", "-q", "origin", "v1.1.0");
      mkdirSync(join(dir, "bin"));
      // The real npm config loader runs with the script's env; it needs no network.
      const realNpm = Bun.which("npm")!;
      writeFileSync(join(dir, "bin/npm"), `#!/bin/bash\n[[ -f \"$npm_config_userconfig\" && ! -s \"$npm_config_userconfig\" && -f \"$npm_config_globalconfig\" && ! -s \"$npm_config_globalconfig\" && \"$npm_config_globalconfig\" != \"$npm_config_userconfig\" ]] && echo \"$npm_config_userconfig\" >> \"$HOME/npm-config\"\n${realNpm} config get registry >/dev/null && echo loaded >> \"$HOME/npm-loader\"\n[[ \"$NPM_VIEW\" == published ]] && exit 0\n[[ \"$NPM_VIEW\" == console && \"$2\" == repo-harness-operator-web@* ]] && { echo \"\${2#*@}\"; exit 0; }\n[[ \"$NPM_VIEW\" == third ]] && { n=$(( $(cat \"$HOME/npm-polls\" 2>/dev/null || echo 0) + 1 )); echo $n > \"$HOME/npm-polls\"; (( n >= 3 )) && { echo \"$2\" | sed 's/.*@//'; exit 0; }; }\n[[ \"$NPM_VIEW\" == error ]] && { echo 'npm error code ETIMEDOUT' >&2; exit 1; }\necho 'npm error code E404 not in this registry' >&2\nexit 1\n`, { mode: 0o755 });
      const realGit = Bun.which("git")!;
      writeFileSync(join(dir, "bin/git"), `#!/bin/bash\n[[ -n "$FAIL_TAGS" && "$1 $2" == "ls-remote --tags" ]] && exit 128\n[[ -n "$FAIL_TAG_PARSE" && "$1 $4" == "rev-parse refs/tags/"* ]] && exit 128\nexec ${realGit} "$@"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\ncase "$1 $2" in\n  "repo view") echo owner/repo ;;\n  "api repos/owner/repo") echo 42 ;;\n  "release view") case "$RELEASE_STATE" in missing) exit 1 ;; draft) d=true p=false ;; prerelease) d=false p=true ;; *) d=false p=false ;; esac; echo "{\\"tagName\\":\\"$3\\",\\"isDraft\\":$d,\\"isPrerelease\\":$p}" ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
      const runIn = (cwd: string, args: string[], env: Record<string, string> = {}) => spawnSync("bash", ["scripts/release-owner-steps.sh", ...args], {
        cwd, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", PATH: `${join(dir, "bin")}:${process.env.PATH}`, ...env },
      });
      const run = (...args: string[]) => runIn(repo, args);

      const third = release(planVersion);
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      const plan = run("plan", planVersion);
      expect(plan.stderr).toBe("");
      expect(plan.stdout).toContain(`Release GO: repo-harness ${planVersion} at ${third}`);
      expect(plan.stdout).toContain(`git worktree add --detach ${worktree} ${third}`);
      expect(plan.stdout).toContain(`2. bash scripts/release-owner-steps.sh guard ${planVersion} ${third} && (cd packages/operator-web && npm publish --auth-type=web) && RELEASE_CONSOLE_PUBLISHED=${planVersion} bash scripts/release-owner-steps.sh guard ${planVersion} ${third} && RELEASE_CONSOLE_PUBLISHED=${planVersion} npm publish --auth-type=web`);
      expect(plan.stdout).toContain(`Resume if only repo-harness-operator-web@${planVersion} is on npm after settle: bash scripts/release-owner-steps.sh guard ${planVersion} ${third} && npm publish --auth-type=web`);
      expect(plan.stdout).toContain(`cd ${worktree} && bun install --frozen-lockfile && bun run check:release`);
      expect(plan.stdout).toContain("mark a step when its command exits 0. A marked step is done and never runs again. An unmarked step is unknown in a continued run.");
      expect(plan.stdout).toContain("Settle npm first: a continued run first runs bash scripts/release-owner-steps.sh wait <package> <version> for each package whose publish step has no mark, and only then reads the states of steps 1 and 2.");
      expect(plan.stdout).toContain(`Done state: a package of ${planVersion} is on npm. Step 1 passed on ${third} before the first publish, so a continued run skips it and runs only: cd ${worktree}`);
      expect(plan.stdout).toContain(`3. bash scripts/release-owner-steps.sh wait repo-harness-operator-web ${planVersion} && bash scripts/release-owner-steps.sh wait repo-harness ${planVersion} && bash scripts/release-owner-steps.sh check published ${planVersion}`);
      expect(plan.stdout).toContain(`4. git tag -a v${planVersion} ${third}`);
      expect(plan.stdout).toContain(`5. bash scripts/release-owner-steps.sh notes ${planVersion} ${third} > ${worktree}.notes.md && gh release create v${planVersion}`);
      expect(plan.stdout).toContain(`6. bash scripts/release-owner-steps.sh check tagged ${planVersion} ${third}`);
      // #3830: release prep records managed values from the prepared commit, so plan omits any post-tag record PR step.
      expect(plan.stdout).not.toContain("check-released-managed-values.ts --write");
      expect(plan.stdout).toContain("Post-release steps, a joint decision of the orchestrator and the advisor after step 6 passes:");
      expect(plan.stdout).toContain(`7. bun add -g repo-harness@${planVersion} --no-cache && rh update --version ${planVersion}`);
      expect(plan.stdout).toContain(`Run step ${planVersion}.`);
      expect(plan.stdout).toContain("--repository-id 42");
      // Each npm call saw an empty scratch npmrc outside HOME, never the owner's.
      const npmConfigs = readFileSync(join(dir, "npm-config"), "utf8").trim().split("\n");
      expect(npmConfigs).toHaveLength(2);
      expect(readFileSync(join(dir, "npm-loader"), "utf8")).toBe("loaded\nloaded\n");
      for (const config of npmConfigs) expect(config.startsWith(dir)).toBe(false);
      const planRefusals: Array<[Record<string, string>, string]> = [
        [{ FAIL_TAGS: "1" }, "git ls-remote --tags origin failed"],
        [{ FAIL_TAG_PARSE: "1" }, `git rev-parse of tag v${planVersion} failed`],
        [{ NPM_VIEW: "published" }, `repo-harness-operator-web@${planVersion} is already on npm`],
        [{ NPM_VIEW: "error" }, `unable to prove repo-harness-operator-web@${planVersion} is unpublished`],
      ];
      for (const [env, message] of planRefusals) expect(runIn(repo, ["plan", planVersion], env).stderr).toContain(message);
      git("tag", `v${planVersion}`, third);
      expect(run("plan", planVersion).stderr).toContain(`tag v${planVersion} already exists in this repository`);
      git("tag", "-d", `v${planVersion}`);
      expect(runIn(repo, ["plan", planVersion], { RELEASE_REMOTE: "missing" }).stderr).toContain("git ls-remote missing refs/heads/main failed");

      addWorktree(worktree, third);
      addWorktree(otherWorktree, third);
      expect(runIn(worktree, ["guard", planVersion, third]).status).toBe(0);
      const guardRefusals: Array<[string, string[], string]> = [
        [repo, [planVersion, third], "the checkout is"],
        [repo, [`9.${process.pid}.0`, third], `/tmp/repo-harness-wt-release-9.${process.pid}.0 does not exist`],
        [worktree, [planVersion, second], `HEAD is ${third}, not the release commit ${second}`],
        [otherWorktree, [otherVersion, third], `package.json has version ${planVersion}, not ${otherVersion}`],
      ];
      for (const [cwd, args, message] of guardRefusals) expect(runIn(cwd, ["guard", ...args]).stderr).toContain(message);
      writeFileSync(join(worktree, "dirty"), "");
      expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain("the checkout has changes");
      writeFileSync(spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: worktree, encoding: "utf8" }).stdout.trim(), "broken");
      expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain("git status failed");
      expect(run("notes", "1.0.0").stdout).toBe("\nRelease 1.0.0.\n\n### Upgrade\n\nRun step 1.0.0.\n\n### Changed\n\n- Change.\n");
      expect(run("plan", "1.0.0").stderr).toContain("tag v1.0.0 already exists on origin");

      expect(run("check", "tagged", "1.0.0", first).stdout).toContain(`[release-owner] OK: step 6. Tag v1.0.0 and its GitHub Release are at ${first}`);
      const missingShaTag = run("check", "tagged", "1.0.0");
      expect(missingShaTag.status).toBe(2);
      expect(missingShaTag.stderr).toContain("check tagged <version> <sha>");
      const wrongTag = run("check", "tagged", "1.1.0", second);
      expect(wrongTag.status).toBe(1);
      expect(wrongTag.stderr).toContain(`tag v1.1.0 is at ${first}, not at the release commit ${second}`);
      expect(run("check", "tagged", planVersion, third).stderr).toContain(`tag v${planVersion} is not on origin`);
      for (const [state, message] of [["missing", "is missing"], ["draft", "is a draft"], ["prerelease", "is a prerelease"]]) {
        expect(runIn(repo, ["check", "tagged", "1.0.0", first], { RELEASE_STATE: state }).stderr).toContain(`GitHub Release v1.0.0 ${message}`);
      }

      release("1.3.0", false);
      git("push", "-q", "origin", "main");
      git("update-ref", "refs/remotes/origin/main", third);
      const stale = run("plan", "1.3.0");
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain("Run git fetch origin first");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.3.0").stderr).toContain("has no [1.3.0] section");
      writeFileSync(join(repo, "packages/operator-web/package.json"), `{\n  "name": "repo-harness-operator-web",\n  "version": "1.6.0"\n}\n`);
      git("commit", "-qam", "web version only");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.6.0").stderr).toContain("no first-parent commit on origin/main sets package.json and packages/operator-web/package.json to version 1.6.0");
      const coreBump = release("1.6.0");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.6.0").stdout).toContain(`Release GO: repo-harness 1.6.0 at ${coreBump}`);
      release("1.5.0");
      git("rm", "-q", "--cached", "scripts/release-owner-steps.sh");
      git("commit", "-q", "--amend", "-m", "release 1.5.0 without the owner steps");
      git("push", "-q", "-f", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.5.0").stderr).toContain("has no scripts/release-owner-steps.sh");
      // A release section ends at the next heading: an [Unreleased] section before it and a longer version after it stay out.
      writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "1.7.0"\n}\n`);
      writeFileSync(join(repo, "packages/operator-web/package.json"), `{\n  "name": "repo-harness-operator-web",\n  "version": "1.7.0"\n}\n`);
      writeFileSync(join(repo, "docs/CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- Not yet.\n\n## [1.7.0] - 2026-11-12\n\n- Seven.\n\n## [1.7.00]\n\n- Later patch.\n");
      git("commit", "-qam", "release 1.7.0");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("notes", "1.7.0").stdout).toBe("\n- Seven.\n");
      // #3830: unrelated checklist or prior-section edits do not hijack 1.8.0; amending -repo-harness-1.8.0.md or ## [1.8.0]
      // updates plan/notes without stamp reset, stale tags fail closed, and step 6 check tagged <version> <sha> survives post-tag filing.
      const prep180 = release("1.8.0");
      mkdirSync(join(repo, "src"), { recursive: true });
      writeFileSync(join(repo, "src/feature.ts"), "export const feature = 1;\n");
      git("add", "src/feature.ts");
      git("commit", "-qm", "feature after initial prep");
      mkdirSync(join(repo, "deploy/release-checklists"), { recursive: true });
      writeFileSync(join(repo, "deploy/release-checklists/261112-repo-harness-1.7.0.md"), "# 1.7.0\n\nUnrelated checklist update.\n");
      git("add", "deploy/release-checklists/261112-repo-harness-1.7.0.md");
      git("commit", "-qm", "unrelated checklist update");
      writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [1.8.0] - 2026-11-09\n\nRelease 1.8.0.\n\n### Upgrade\n\nRun step 1.8.0.\n\n### Changed\n\n- Change.\n\n## [0.0.1]\n\nOld unrelated edit.\n`);
      git("commit", "-qam", "unrelated changelog section edit");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.8.0").stdout).toContain(`Release GO: repo-harness 1.8.0 at ${prep180}`);

      writeFileSync(join(repo, "deploy/release-checklists/261113-repo-harness-1.8.0.md"), "# 1.8.0\n\nUnpublished checklist amendment.\n");
      git("add", "deploy/release-checklists/261113-repo-harness-1.8.0.md");
      git("commit", "-qm", "amend 1.8.0 checklist without stamp reset");
      const checklistAmendSha = git("rev-parse", "HEAD");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("plan", "1.8.0").stdout).toContain(`Release GO: repo-harness 1.8.0 at ${checklistAmendSha}`);

      writeFileSync(join(repo, "docs/CHANGELOG.md"), "# Changelog\n\n## [1.8.0](https://example.invalid/releases/v1.8.0) - 2026-11-13\n\nAmended 1.8.0.\n\n### Upgrade\n\nRun step 1.8.0 amended.\n\n### Changed\n\n- Amended.\n\n## [1.7.0]\n\nOld.\n");
      git("commit", "-qam", "amend 1.8.0 notes with linked heading without stamp reset");
      const amendedSha = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "docs/CHANGELOG.md"), "# Changelog\r\n\r\n## [1.8.0](https://example.invalid/releases/v1.8.0) - 2026-11-13\r\n\r\nAmended 1.8.0.\r\n\r\n### Upgrade\r\n\r\nRun step 1.8.0 amended.\r\n\r\n### Changed\r\n\r\n- Amended.\r\n\r\n\r\n## [1.7.0]\r\n\r\nOld.\r\n");
      git("commit", "-qam", "crlf and trailing blank line normalization only");
      const crlfSha = git("rev-parse", "HEAD");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      const amendedPlan = run("plan", "1.8.0");
      expect(amendedPlan.status).toBe(0);
      expect(amendedPlan.stdout).toContain(`Release GO: repo-harness 1.8.0 at ${amendedSha}`);
      expect(amendedPlan.stdout).toContain(`5. bash scripts/release-owner-steps.sh notes 1.8.0 ${amendedSha} > /tmp/repo-harness-wt-release-1.8.0.notes.md`);
      expect(amendedPlan.stdout).toContain(`6. bash scripts/release-owner-steps.sh check tagged 1.8.0 ${amendedSha}`);
      expect(run("notes", "1.8.0").stdout).toContain("- Amended.");
      expect(run("notes", "1.8.0", amendedSha).stdout).toContain("- Amended.");
      expect(run("notes", "1.8.0", crlfSha).stdout).not.toContain("\r");
      expect(run("notes", "1.8.0", crlfSha).stdout).toBe(run("notes", "1.8.0", amendedSha).stdout);
      expect(run("notes", "1.8.0", prep180).stdout).toContain("- Change.");
      expect(run("notes", "1.8.0", first).stderr).toContain(`package.json and packages/operator-web/package.json at ${first} are not both version 1.8.0`);
      git("tag", "-a", "v1.8.0", prep180, "-m", "v1.8.0 accidental stale tag");
      git("push", "-q", "origin", "v1.8.0");
      const wrongExplicitTag = run("check", "tagged", "1.8.0", amendedSha);
      expect(wrongExplicitTag.status).toBe(1);
      expect(wrongExplicitTag.stderr).toContain(`tag v1.8.0 is at ${prep180}, not at the release commit ${amendedSha}`);
      git("tag", "-fa", "v1.8.0", amendedSha, "-m", "v1.8.0");
      git("push", "-qf", "origin", "v1.8.0");
      writeFileSync(join(repo, "src/after.ts"), "export const after = 1;\n");
      git("add", "src/after.ts");
      git("commit", "-qm", "feature after tag");
      writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "1.8.0",\n  "description": "dep bump"\n}\n`);
      git("commit", "-qam", "non-version package.json edit after tag");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("check", "tagged", "1.8.0", amendedSha).stdout).toContain(`Tag v1.8.0 and its GitHub Release are at ${amendedSha}`);
      writeFileSync(join(repo, "deploy/release-checklists/261113-repo-harness-1.8.0.md"), "# 1.8.0\n\nPost-tag checklist update.\n");
      git("add", "deploy/release-checklists/261113-repo-harness-1.8.0.md");
      git("commit", "-qm", "post-tag checklist update");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(run("check", "tagged", "1.8.0", amendedSha).stdout).toContain(`Tag v1.8.0 and its GitHub Release are at ${amendedSha}`);
      expect(run("notes", "1.8.0").stdout).toContain("- Amended.");
      expect(run("check", "tagged", "1.8.0", first).stderr).toContain(`package.json and packages/operator-web/package.json at ${first} are not both version 1.8.0`);
      git("update-ref", "refs/remotes/origin/main", amendedSha);
      expect(run("check", "tagged", "1.8.0", amendedSha).stderr).toContain("Run git fetch origin first");
      git("fetch", "-q", "origin");

      // #3830 P1 superseded-release-plan: guard refuses a superseded saved SHA before either package is on npm,
      // while allowing resume when the operator web package is already on npm.
      const prepGuard = release(guardVersion);
      addWorktree(guardWorktree, prepGuard);
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      expect(runIn(guardWorktree, ["guard", guardVersion, prepGuard]).status).toBe(0);
      writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${guardVersion}] - 2026-11-14\n\nAmended guard.\n\n### Upgrade\n\nRun step ${guardVersion}.\n\n### Changed\n\n- Amended.\n`);
      git("commit", "-qam", "amend guard release notes");
      const amendedGuard = git("rev-parse", "HEAD");
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      const supersededGuard = runIn(guardWorktree, ["guard", guardVersion, prepGuard]);
      expect(supersededGuard.status).toBe(1);
      expect(supersededGuard.stderr).toContain(`saved release commit ${prepGuard} is superseded by ${amendedGuard} on origin/main`);
      expect(runIn(guardWorktree, ["guard", guardVersion, prepGuard], { NPM_VIEW: "console" }).status).toBe(0);
      expect(runIn(guardWorktree, ["guard", guardVersion, prepGuard], { RELEASE_CONSOLE_PUBLISHED: guardVersion }).status).toBe(0);
      expect(runIn(guardWorktree, ["guard", guardVersion, prepGuard], { RELEASE_CONSOLE_PUBLISHED: "0.0.0" }).status).toBe(1);
      // The wait polls npm until it shows the version; one that never shows fails with the package name.
      const waitEnv = { RELEASE_WAIT_INTERVAL: "0", RELEASE_WAIT_POLLS: "5" };
      const shown = runIn(repo, ["wait", "repo-harness-operator-web", "9.9.9"], { ...waitEnv, NPM_VIEW: "third" });
      expect(shown.status).toBe(0);
      expect(readFileSync(join(dir, "npm-polls"), "utf8").trim()).toBe("3");
      const never = runIn(repo, ["wait", "repo-harness", "9.9.9"], waitEnv);
      expect(never.status).toBe(1);
      expect(never.stderr).toContain("npm does not show repo-harness@9.9.9 after 0 s. Run this step again later; do not publish again.");
    } finally {
      for (const wt of ownedWorktrees) rmSync(wt, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  type ReleaseRunResult = { status: number | null; stdout: string; stderr: string; tty?: string };

  const PTY_DRIVER = `
import json, os, pty, select, sys, termios, time
mode, reply = sys.argv[1], sys.argv[2]
cmd = sys.argv[3:]
out_r, out_w = os.pipe()
err_r, err_w = os.pipe()
pid, master = pty.fork()
if pid == 0:
    os.close(out_r); os.close(err_r)
    os.dup2(out_w, 1); os.dup2(err_w, 2)
    os.close(out_w); os.close(err_w)
    os.execvp(cmd[0], cmd)
os.close(out_w); os.close(err_w)
try:
    v = termios.tcgetattr(master)[6][termios.VEOF]
    eof_b = v if isinstance(v, bytes) else bytes([v])
except Exception:
    eof_b = b"\\x04"
tty_buf, out_buf, err_buf = bytearray(), bytearray(), bytearray()
bufs = {master: tty_buf, out_r: out_buf, err_r: err_buf}
sent = False
deadline = time.monotonic() + 30.0
while bufs:
    rem = max(0.05, deadline - time.monotonic())
    rlist, _, _ = select.select(list(bufs), [], [], min(1.0, rem))
    if not rlist and time.monotonic() >= deadline:
        os.kill(pid, 9)
        break
    for fd in rlist:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            os.close(fd)
            del bufs[fd]
            continue
        bufs[fd].extend(chunk)
        if fd == master and not sent and b"Type 'yes' to continue:" in tty_buf:
            os.write(master, eof_b if mode == "eof" else (reply + "\\n").encode("utf-8"))
            sent = True
for fd in list(bufs):
    os.close(fd)
_, st = os.waitpid(pid, 0)
code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128 + os.WTERMSIG(st)
print(json.dumps({
    "status": code,
    "stdout": out_buf.decode("utf-8", "replace"),
    "stderr": err_buf.decode("utf-8", "replace"),
    "tty": tty_buf.decode("utf-8", "replace"),
}))
`;

  function withReleaseRunFixture(
    slot: number,
    fn: (ctx: {
      dir: string;
      repo: string;
      version: string;
      sha: string;
      priorSha: string;
      worktree: string;
      calls: string;
      git: (...args: string[]) => string;
      runReleasePiped: (input: string, env?: Record<string, string>) => ReleaseRunResult;
      runReleaseFromFile: (filePath: string, env?: Record<string, string>) => ReleaseRunResult;
      runReleaseTty: (reply: string | null, env?: Record<string, string>) => ReleaseRunResult;
      readCalls: () => string[];
    }) => void,
    opts: { readonly withArchcontext?: boolean } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "release-owner-run-"));
    const nonce = basename(dir).replace(/[^A-Za-z0-9]/g, "");
    const version = `2.${slot}.${process.pid}-${nonce}`;
    const worktree = `/tmp/repo-harness-wt-release-${version}`;
    const repo = join(dir, "repo");
    expect(existsSync(worktree)).toBe(false);
    try {
      const calls = join(dir, "calls");
      writeFileSync(calls, "");
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" } });
        expect(result.status).toBe(0);
        return result.stdout.trim();
      };
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, "packages/operator-web"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      copyFileSync(join(ROOT, "scripts/release-owner-steps.sh"), join(repo, "scripts/release-owner-steps.sh"));
      writeFileSync(
        join(repo, "scripts/check-release-published.sh"),
        "#!/bin/bash\necho \"check-release-published $*\" >> \"$CALLS\"\nif [[ \"${FAIL_STEP:-}\" == check-published ]]; then echo 'FAIL_CHECK_PUBLISHED_OUTPUT' >&2; exit 1; fi\nexit 0\n",
        { mode: 0o755 },
      );
      const commitVersion = (ver: string) => {
        writeFileSync(
          join(repo, "package.json"),
          JSON.stringify(
            opts.withArchcontext
              ? { name: "repo-harness", version: ver, dependencies: { archctx: ROOT_ARCHCTX_PIN } }
              : { name: "repo-harness", version: ver },
            null,
            2,
          ) + "\n",
        );
        writeFileSync(join(repo, "packages/operator-web/package.json"), `{\n  "name": "repo-harness-operator-web",\n  "version": "${ver}"\n}\n`);
        writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${ver}] - 2026-12-03\n\nRelease ${ver}.\n\n### Upgrade\n\nRun step ${ver}.\n\n## [0.0.1]\n\nOld.\n`);
        if (opts.withArchcontext) {
          writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
          writeFileSync(join(repo, "bun.lock"), "{}\n");
          mkdirSync(join(repo, ".archcontext"), { recursive: true });
          writeFileSync(join(repo, ".archcontext/manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
          mkdirSync(join(repo, "src/cli"), { recursive: true });
          writeFileSync(join(repo, "src/cli/index.ts"), "// stub cli entrypoint\n");
        }
        git("add", "-A");
        git("commit", "-qm", `release ${ver}`);
        return git("rev-parse", "HEAD");
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      const priorSha = commitVersion("1.0.0");
      const sha = commitVersion(version);
      git("init", "-q", "--bare", join(dir, "remote.git"));
      git("remote", "add", "origin", join(dir, "remote.git"));
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      if (opts.withArchcontext) {
        mkdirSync(join(repo, "src"), { recursive: true });
        symlinkSync(join(ROOT, "src", "core"), join(repo, "src", "core"));
        symlinkSync(join(ROOT, "src", "effects"), join(repo, "src", "effects"));
        symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
      }

      mkdirSync(join(dir, "bin"));
      const realBun = Bun.which("bun")!;
      writeFileSync(
        join(dir, "bin/bun"),
        `#!/bin/bash\nif [[ "\${1:-}" == install && "\${2:-}" == --frozen-lockfile ]]; then\n  echo "bun $*" >> "$CALLS"\n  ${opts.withArchcontext ? 'mkdir -p node_modules/archctx\n' : ''}  exit 0\nfi\nif [[ "\${1:-}" == */src/cli/index.ts ]] && grep -q OLD_RELEASE_CLI "\$1" 2>/dev/null; then\n  echo "OLD_RELEASE_CLI_REJECTED_BASE_SHA \$*" >&2\n  exit 2\nfi\nif [[ "\${1:-}" == */src/cli/index.ts && "\${2:-}" == arch && "\${3:-}" == projection && "\${4:-}" == publish && "\${5:-}" == status ]]; then\n  printf '{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"lastSuccessfulSha":null,"lastRun":null}}\\n'\n  exit 0\nfi\nif [[ "\${1:-}" == */src/cli/index.ts && "\${2:-}" == arch && "\${3:-}" == projection && "\${4:-}" == publish && "\${5:-}" == once ]]; then\n  echo "bun-publish ARCHCONTEXT_STATE_DIR=\${ARCHCONTEXT_STATE_DIR:-} \${6:-} \${7:-}" >> "$CALLS"\n  if [[ -n "\${FAIL_BUN_PUBLISH:-}" ]]; then\n    printf '{"schemaVersion":"archcontext.envelope/v1","ok":false,"data":{"result":"failed","projectionStatus":null,"error":{"code":"AC_FAILED","message":"boom"},"baseSha":"%s"}}\\n' "\${7:-${sha}}"\n    exit 1\n  fi\n  printf '{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"result":"up-to-date","projectionStatus":null,"error":null,"baseSha":"%s"}}\\n' "\${7:-${sha}}"\n  exit 0\nfi\nif [[ "\${1:-}" == run && "\${2:-}" == check:release ]]; then\n  echo "bun $*" >> "$CALLS"\n  if [[ -n "\${DIRTY_ON_CHECK_RELEASE:-}" ]]; then touch dirty-from-check; fi\n  if [[ "\${FAIL_STEP:-}" == check-release ]]; then echo 'SIMULATED_CHECK_RELEASE_FAIL' >&2; exit 1; fi\n  exit 0\nfi\nexec "${realBun}" "$@"\n`,
        { mode: 0o755 },
      );
      if (opts.withArchcontext) {
        writeFileSync(
          join(dir, "bin/rh"),
          `#!/bin/bash\necho "rh $* ARCHCONTEXT_STATE_DIR=\${ARCHCONTEXT_STATE_DIR:-}" >> "$CALLS"\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      writeFileSync(
        join(dir, "bin/npm"),
        `#!/bin/bash\nif [[ "\${1:-}" == view ]]; then\n  if [[ ! -f "\${npm_config_userconfig:-}" || -s "\${npm_config_userconfig:-}" ]]; then echo 'VIEW_NOT_ISOLATED' >&2; exit 1; fi\n  if [[ -f "$HOME/published" ]] && grep -Fxq "$2" "$HOME/published"; then echo "\${2##*@}"; exit 0; fi\n  echo 'npm error code E404 not in this registry' >&2; exit 1\nfi\nif [[ "\${1:-}" == publish ]]; then\n  pkg="$(grep -o '"name": "[^"]*"' package.json | cut -d'"' -f4)"\n  if [[ -n "\${EXPECTED_CALLER_NPMRC:-}" && "\${npm_config_userconfig:-}" != "$EXPECTED_CALLER_NPMRC" ]]; then echo 'CALLER_NPMRC_NOT_RESTORED' >&2; exit 1; fi\n  if [[ -z "\${EXPECTED_CALLER_NPMRC:-}" && -n "\${npm_config_userconfig:-}" ]]; then echo 'SCRATCH_NPMRC_LEAKED_TO_PUBLISH' >&2; exit 1; fi\n  echo "npm publish \${pkg} $* RELEASE_CONSOLE_PUBLISHED=\${RELEASE_CONSOLE_PUBLISHED:-}" >> "$CALLS"\n  if [[ "\${FAIL_STEP:-}" == "publish-\${pkg}" ]]; then echo "SIMULATED_PUBLISH_FAIL_\${pkg}" >&2; exit 1; fi\n  echo "\${pkg}@${version}" >> "$HOME/published"\n  exit 0\nfi\nexit 1\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "bin/gh"),
        `#!/bin/bash\ncase "$1 $2" in\n  "repo view") echo owner/repo ;;\n  "api repos/owner/repo") echo 42 ;;\n  "release create")\n    echo "gh $*" >> "$CALLS"\n    prev=""\n    for arg in "$@"; do\n      if [[ "$prev" == --notes-file ]]; then cp "$arg" "$HOME/release-notes.txt"; fi\n      prev="$arg"\n    done\n    if [[ "\${FAIL_STEP:-}" == gh-release ]]; then echo 'SIMULATED_GH_RELEASE_FAIL' >&2; exit 1; fi\n    : >"$HOME/release-created"\n    exit 0\n    ;;\n  "release view")\n    [[ -f "$HOME/release-created" ]] || exit 1\n    echo "{\\"tagName\\":\\"$3\\",\\"isDraft\\":false,\\"isPrerelease\\":false}"\n    ;;\n  *) exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );

      const baseEnv = (env: Record<string, string> = {}) => {
        const childEnv: Record<string, string | undefined> = {
          ...process.env,
          HOME: dir,
          GIT_CONFIG_GLOBAL: "/dev/null",
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          CALLS: calls,
          RELEASE_WAIT_INTERVAL: "0",
          RELEASE_WAIT_POLLS: "2",
        };
        delete childEnv.npm_config_userconfig;
        delete childEnv.npm_config_globalconfig;
        delete childEnv.npm_config_cache;
        delete childEnv.npm_config_logs_dir;
        delete childEnv.RELEASE_CONSOLE_PUBLISHED;
        return { ...childEnv, ...env };
      };
      const runReleasePiped = (input: string, env: Record<string, string> = {}): ReleaseRunResult =>
        spawnSync("bash", ["scripts/release-owner-steps.sh", "run", version], {
          cwd: repo,
          encoding: "utf8",
          input,
          env: baseEnv(env),
        });
      const runReleaseFromFile = (filePath: string, env: Record<string, string> = {}): ReleaseRunResult => {
        const fd = openSync(filePath, "r");
        try {
          return spawnSync("bash", ["scripts/release-owner-steps.sh", "run", version], {
            cwd: repo,
            encoding: "utf8",
            stdio: [fd, "pipe", "pipe"],
            env: baseEnv(env),
          });
        } finally {
          closeSync(fd);
        }
      };
      const runReleaseTty = (reply: string | null, env: Record<string, string> = {}): ReleaseRunResult => {
        const driver = spawnSync(
          "python3",
          [
            "-c",
            PTY_DRIVER,
            reply === null ? "eof" : "line",
            reply ?? "",
            "bash",
            "scripts/release-owner-steps.sh",
            "run",
            version,
          ],
          { cwd: repo, encoding: "utf8", env: baseEnv(env) },
        );
        expect(driver.status).toBe(0);
        return JSON.parse(driver.stdout) as ReleaseRunResult;
      };
      const readCalls = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);

      fn({ dir, repo, version, sha, priorSha, worktree, calls, git, runReleasePiped, runReleaseFromFile, runReleaseTty, readCalls });
    } finally {
      if (existsSync(worktree) && existsSync(repo)) {
        const gitEnv = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" };
        const repoCommon = spawnSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", env: gitEnv });
        const wtCommon = spawnSync("git", ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", env: gitEnv });
        if (
          repoCommon.status === 0 &&
          wtCommon.status === 0 &&
          realpathSync(wtCommon.stdout.trim()) === realpathSync(repoCommon.stdout.trim())
        ) {
          rmSync(worktree, { recursive: true, force: true });
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("release owner run refuses non-TTY stdin and fails closed on declined, non-yes, empty, or EOF TTY confirmation (#3821)", () => {
    withReleaseRunFixture(1, ({ dir, version, sha, worktree, git, runReleasePiped, runReleaseFromFile, runReleaseTty, readCalls }) => {
      // Piped or file-redirected "yes" must never trigger publication.
      const answerFile = join(dir, "previous-answer.txt");
      writeFileSync(answerFile, "yes\n");
      for (const res of [runReleasePiped("yes\n"), runReleasePiped(""), runReleaseFromFile(answerFile)]) {
        expect(res.status).toBe(1);
        expect(res.stdout).toContain(`Release preview (pending owner confirmation and gates): repo-harness ${version} at ${sha}`);
        expect(res.stdout).not.toContain("Release GO:");
        expect(res.stderr).toContain(`release ${version} at ${sha} requires an interactive terminal for owner confirmation; nothing was published.`);
        expect(readCalls()).toEqual([]);
        expect(existsSync(worktree)).toBe(false);
        expect(git("tag", "-l", `v${version}`)).toBe("");
        expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
      }

      // On an interactive PTY, anything other than exact "yes" fails closed.
      for (const reply of ["no", "y", "YES", "", null]) {
        const res = runReleaseTty(reply);
        expect(res.status).toBe(1);
        expect(res.stdout).toContain(`Release preview (pending owner confirmation and gates): repo-harness ${version} at ${sha}`);
        expect(res.stdout).not.toContain("Release GO:");
        expect(res.tty).toContain(`Confirm release of repo-harness-operator-web@${version} and repo-harness@${version} at ${sha}? Type 'yes' to continue: `);
        expect(res.stderr).toContain(`release ${version} at ${sha} not confirmed; nothing was published.`);
        expect(readCalls()).toEqual([]);
        expect(existsSync(worktree)).toBe(false);
        expect(git("tag", "-l", `v${version}`)).toBe("");
        expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
      }
    });
  });

  test("release owner run stops on guard or wrong-sha worktree failure without publishing or tagging (#3821)", () => {
    withReleaseRunFixture(2, ({ version, sha, priorSha, worktree, git, runReleaseTty, readCalls }) => {
      // Pre-existing worktree at the wrong commit fails closed before install or publish.
      git("worktree", "add", "-q", "--detach", worktree, priorSha);
      const wrongWt = runReleaseTty("yes");
      expect(wrongWt.status).toBe(1);
      expect(wrongWt.stderr).toContain(`${worktree} already exists at ${priorSha}, not ${sha}`);
      expect(readCalls()).toEqual([]);
      git("worktree", "remove", "--force", worktree);

      // Dirty worktree introduced before publish is caught by guard before any npm publish, tag, or release.
      const dirtyGuard = runReleaseTty("yes", { DIRTY_ON_CHECK_RELEASE: "1" });
      expect(dirtyGuard.status).toBe(1);
      expect(dirtyGuard.stderr).toContain("the checkout has changes; publish only the release commit.");
      expect(dirtyGuard.stderr).toContain("step failed (guard before repo-harness-operator-web publish)");
      expect(readCalls()).toEqual(["bun install --frozen-lockfile", "bun run check:release"]);
      expect(git("tag", "-l", `v${version}`)).toBe("");
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });
  });

  test("release owner run executes all steps in order when confirmed and reuses a clean worktree (#3821)", () => {
    withReleaseRunFixture(3, ({ dir, version, sha, git, runReleaseTty, readCalls }) => {
      const callerNpmrc = join(dir, "caller-npmrc");
      writeFileSync(callerNpmrc, "//registry.npmjs.org/:_authToken=stub\n");
      const res = runReleaseTty("yes", { npm_config_userconfig: callerNpmrc, EXPECTED_CALLER_NPMRC: callerNpmrc });
      expect(res.tty).toContain(`Confirm release of repo-harness-operator-web@${version} and repo-harness@${version} at ${sha}?`);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`Release GO: repo-harness ${version} at ${sha}`);
      expect(res.stdout).toContain(`[release-owner] OK: guard.`);
      expect(res.stdout).toContain(`[release-owner] OK: npm shows repo-harness-operator-web@${version}.`);
      expect(res.stdout).toContain(`[release-owner] OK: npm shows repo-harness@${version}.`);
      expect(res.stdout).toContain(`[release-owner] OK: step 3.`);
      expect(res.stdout).toContain(`[release-owner] OK: step 6. Tag v${version} and its GitHub Release are at ${sha}.`);
      const callList = readCalls();
      expect(callList.slice(0, 5)).toEqual([
        "bun install --frozen-lockfile",
        "bun run check:release",
        "npm publish repo-harness-operator-web publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=",
        `npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=${version}`,
        `check-release-published ${version} --before-tag`,
      ]);
      expect(callList).toHaveLength(6);
      expect(callList[5]).toContain(`gh release create v${version} --repo owner/repo --verify-tag --title repo-harness ${version} --notes-file `);
      expect(readFileSync(join(dir, "release-notes.txt"), "utf8")).toContain(`Run step ${version}.`);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
    });

    withReleaseRunFixture(4, ({ version, sha, worktree, git, runReleaseTty, readCalls }) => {
      git("worktree", "add", "-q", "--detach", worktree, sha);
      const res = runReleaseTty("yes");
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`[release-owner] step: reuse worktree ${worktree} at ${sha}`);
      expect(readCalls()).toHaveLength(6);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
    });
  });

  test("release owner run stops immediately on mid-pipeline failure and prints failing step output (#3821)", () => {
    withReleaseRunFixture(5, ({ version, git, runReleaseTty, readCalls }) => {
      const failPublish = runReleaseTty("yes", { FAIL_STEP: "publish-repo-harness-operator-web" });
      expect(failPublish.status).toBe(1);
      expect(failPublish.stderr).toContain("SIMULATED_PUBLISH_FAIL_repo-harness-operator-web");
      expect(failPublish.stderr).toContain(`step failed (publish repo-harness-operator-web@${version})`);
      expect(readCalls()).toEqual([
        "bun install --frozen-lockfile",
        "bun run check:release",
        "npm publish repo-harness-operator-web publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=",
      ]);
      expect(git("tag", "-l", `v${version}`)).toBe("");
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });

    withReleaseRunFixture(6, ({ version, git, runReleaseTty, readCalls }) => {
      const failCheck = runReleaseTty("yes", { FAIL_STEP: "check-published" });
      expect(failCheck.status).toBe(1);
      expect(failCheck.stderr).toContain("FAIL_CHECK_PUBLISHED_OUTPUT");
      expect(failCheck.stderr).toContain(`step failed (check published ${version})`);
      expect(readCalls()).toEqual([
        "bun install --frozen-lockfile",
        "bun run check:release",
        "npm publish repo-harness-operator-web publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=",
        `npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=${version}`,
        `check-release-published ${version} --before-tag`,
      ]);
      expect(git("tag", "-l", `v${version}`)).toBe("");
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });
  });

  test("create-project-dirs should create tasks primary files", () => {
    const content = read("scripts/create-project-dirs.sh");
    const sharedLib = read("scripts/lib/project-init-lib.sh");
    const contract = JSON.parse(read("assets/workflow-contract.v1.json"));

    expect(content).toContain("create_contract_directories");
    expect(content).not.toContain("cat > tasks/todos.md");
    expect(content).toContain('"adoptionTemplates.files.lessonsLog.lines" > tasks/lessons.md');
    expect(content).not.toContain("docs/researches/README.md");
    expect(content).not.toContain("docs/TODO.md");
    expect(sharedLib).toContain("pi_install_helpers requires contract helper inventory");
    expect(contract.helpers.scripts).not.toContain("prepare-handoff.sh");
    expect(contract.helpers.scripts).toContain("verify-sprint.sh");
    expect(contract.helpers.scripts).toContain("acceptance-receipt.ts");
    expect(contract.helpers.scripts).toContain("contract-worktree.sh");
    expect(contract.helpers.scripts).toContain("summarize-failures.sh");
    // rh init is the only writer of package scripts, the .gitignore block and the reference stubs.
    for (const writer of ["pi_ensure_task_sync", "pi_default_runtime_block", "pi_write_reference_config_stub"]) expect(sharedLib).not.toContain(writer);
    expect(sharedLib).toContain("pi_print_external_tooling_report");
    expect(contract.helpers.scripts).toContain("check-deploy-sql-order.sh");
    expect(content).toContain("mkdir -p .ai/context");
    expect(content).not.toContain(".ai/harness/policy.json");
    expect(content).not.toContain(".ai/context/context-map.json");
    expect(contract.helpers.scripts).toContain("maintenance-triage.sh");
    expect(contract.helpers.scripts).toContain("heartbeat-triage.sh");
    expect(contract.helpers.scripts).toContain("verification-plan.ts");
    expect(contract.helpers.scripts).toContain("acceptance-receipt.ts");
    expect(contract.helpers.scripts).not.toContain("context-budget.ts");
    expect(contract.helpers.scripts).not.toContain("architecture-queue.sh");
    expect(contract.helpers.scripts).not.toContain("archive-architecture-request.sh");
    expect(contract.helpers.scripts).not.toContain("context-contract-sync.sh");
    expect(contract.helpers.scripts).toContain("contract-worktree.sh");
    expect(contract.helpers.scripts).toContain("ship-worktrees.sh");
    expect(contract.helpers.scripts).toContain("harness-trace-grade.sh");
    expect(contract.externalTooling.codexAutomationProfile.requiredSkills).toEqual(["health", "check", "mermaid"]);
    expect(contract.externalTooling.codexAutomationProfile.vendoringPolicy).toBe("do-not-vendor-skill-body");
    expect(contract.externalTooling.diagramDesign.vendoringPolicy).toBe("do-not-vendor");
    expect(contract.documentation.referenceConfigs.source).toBe("user-level-runtime-docs");
    expect(contract.documentation.referenceConfigs.repoStubDirectory).toBe("docs/reference-configs");
    expect(contract.documentation.referenceConfigs.packageDirectory).toBe("assets/reference-configs");
    expect(contract.documentation.referenceConfigs.resolverCommand).toBe("rh docs path <doc-id>");
    expect(contract.documentation.referenceConfigs.stubMarker).toBe("<!-- repo-harness: reference-config-stub v1 -->");
    expect(contract.helpers.scripts).not.toContain("prepare-codex-handoff.sh");
    expect(contract.helpers.scripts).not.toContain("codex-handoff-resume.sh");
    expect(contract.helpers.scripts).toContain("check-agent-tooling.sh");
    expect(contract.helpers.scripts).not.toContain("check-architecture-sync.sh");
    expect(contract.helpers.scripts).not.toContain("check-brain-manifest.sh");
    expect(contract.helpers.scripts).not.toContain("sync-brain-docs.sh");
    expect(contract.helpers.scripts).toContain("check-deploy-sql-order.sh");
    expect(contract.helpers.scripts).toContain("check-context-files.sh");
    expect(contract.helpers.scripts).toContain("select-agent-context-blocks.sh");
    expect(contract.helpers.scripts).not.toContain("architecture-event.ts");
    expect(contract.helpers.scripts).toContain("capability-config.ts");
    expect(contract.helpers.scripts).toContain("check-context-files.sh");
    expect(contract.helpers.scripts).toContain("select-agent-context-blocks.sh");
    expect(sharedLib).not.toContain("skill-factory-create.sh");
    expect(sharedLib).not.toContain("skill-factory-check.sh");
    expect(sharedLib).not.toContain("pi_install_workflow_contract");
    expect(sharedLib).not.toContain("check:task-sync");
    expect(sharedLib).not.toContain('pkg.scripts["check:architecture-sync"] = ');
    expect(sharedLib).not.toContain("contract.template.md");
    expect(sharedLib).not.toContain("implementation-notes.template.md");
    expect(sharedLib).not.toContain("PI_TEMPLATE_PLAN");
    expect(sharedLib).toContain("docs/prds/prd.template.md");
    expect(content).not.toContain("pi_install_reference_configs");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/document-generation.md");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/global-working-rules.md");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/heartbeat-triage.md");
    expect(contract.artifacts.requiredFiles).not.toContain(".claude/templates/implementation-notes.template.md");
    expect(contract.artifacts.requiredFiles).not.toContain(".claude/templates/plan.template.md");
    expect(content).not.toContain("install_workflow_contract");
    expect(content).toContain("pi_install_hook_assets");
    expect(content).not.toContain("pi_install_hook_adapters");
    expect(content).toContain("pi_print_codex_hook_trust_notice");
    expect(sharedLib).toContain('local hooks_dir="$target_dir/.ai/hooks"');
    expect(content).not.toContain("mkdir -p .codex");
    expect(sharedLib).not.toContain("pi_retire_project_hook_adapter");
    expect(sharedLib).not.toContain("pi_prune_repo_local_hook_runtime");
    expect(contract.helpers.scripts).toContain("capability-resolver.ts");
    expect(contract.helpers.scripts).not.toContain("architecture-event.ts");
    expect(contract.helpers.scripts).toContain("capability-config.ts");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/contract-worktree.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/contract-run.ts");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/ship-worktrees.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/heartbeat-triage.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/capture-plan.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/refresh-current-status.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/sync-brain-docs.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("tasks/current.md");
    expect(contract.artifacts.runtimeFiles).not.toContain("tasks/current.md");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/handoff/current.md");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/capability-config.ts");
    expect(contract.artifacts.requiredFiles).toContain(".ai/harness/workflow-contract.json");
    expect(contract.artifacts.requiredFiles).not.toContain(".codex/hooks.json");
    expect(contract.artifacts.requiredFiles).not.toContain(".ai/harness/brain-manifest.json");
    expect(contract.artifacts.requiredFiles).toContain(".ai/context/capabilities.json");
    expect(contract.artifacts.requiredFiles).toContain(".ai/context/capability-source-map.json");
    expect(contract.artifacts.requiredFiles).not.toContain(".ai/harness/handoff/resume.md");
    expect(contract.artifacts.requiredFiles).not.toContain(".ai/harness/context-budget/latest.json");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/handoff/resume.md");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/context-budget/latest.json");
    expect(contract.artifacts.runtimeFiles).toContain(".ai/harness/capability-context/");
    expect(contract.artifacts.runtimeFiles).toContain(".ai/harness/planning/");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/active-plan");
    expect(contract.artifacts.runtimeFiles).toContain(".ai/harness/active-worktree");
    expect(contract.artifacts.runtimeFiles).toContain(".ai/harness/triage/inbox.md");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/agentic-development-flow.md");
    expect(contract.artifacts.requiredFiles).not.toContain("docs/architecture/index.md");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/architecture/events.jsonl");
    expect(contract.artifacts.runtimeFiles).not.toContain(".ai/harness/workstreams/events.jsonl");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/external-tooling.md");
    expect(contract.artifacts.requiredFiles).not.toContain("docs/reference-configs/sprint-contracts.md");
    expect(contract.artifacts.requiredFiles).not.toContain("docs/reference-configs/handoff-protocol.md");
    expect(contract.artifacts.requiredDirectories).not.toContain("docs/architecture/domains");
    expect(contract.artifacts.requiredDirectories).not.toContain("docs/architecture/snapshots");
    expect(contract.migrations.upgrade.strategyVersion).toBe(1);
    expect(contract.migrations.upgrade.safety.removeOnlyOwnership).toBe("known_generated");
    const retiredDrift = contract.migrations.upgrade.actions.find(
      (action: { id?: string; paths?: string[] }) => action.id === "legacy-architecture-drift-helper"
    );
    expect(retiredDrift?.paths).toContain("assets/templates/helpers/architecture-drift.sh");
    const legacyRootHelpers = contract.migrations.upgrade.actions.find(
      (action: { id?: string; cleanupMode?: string; paths?: string[] }) => action.id === "legacy-root-helper-runtime"
    );
    expect(legacyRootHelpers?.cleanupMode).toBe("generated_helper");
    expect(legacyRootHelpers?.paths).toContain("scripts/architecture-drift.sh");
    expect(legacyRootHelpers?.paths).toContain("scripts/check-task-workflow.sh");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/notes");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/workstreams");
    expect(contract.artifacts.requiredDirectories).toContain("docs/prds");
    expect(contract.artifacts.requiredDirectories).toContain(".ai/harness/triage");
    expect(contract.agenticDevelopment.routing.productDiscovery).toBe("parent-agent:geju");
    expect(sharedLib).not.toContain(".skill-factory-state.json");
    expect(sharedLib).not.toContain(".memory-context.json");
    expect(sharedLib).not.toContain(".memory-snapshot.json");
    expect(content).not.toContain("install_skill_factory_files");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/contracts");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/reviews");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/notes");
    expect(content).not.toContain("# Deferred Goal Ledger");
    expect(content).not.toContain("PROJECT_SETTINGS_EOF");
    expect(content).not.toContain("\"$TOOL_INPUT\"");
    expect(content).not.toContain("\"$PROMPT\"");
  });

  test("init-project should scaffold tasks primary workflow", () => {
    const content = read("scripts/init-project.sh");
    const sharedLib = read("scripts/lib/project-init-lib.sh");
    const contract = JSON.parse(read("assets/workflow-contract.v1.json"));

    expect(content).toContain("create_contract_directories");
    expect(content).not.toContain("cat > tasks/todos.md");
    expect(content).toContain('"adoptionTemplates.files.lessonsLog.lines" > tasks/lessons.md');
    expect(content).not.toContain("docs/researches/README.md");
    expect(content).not.toContain("docs/TODO.md");
    expect(content).toContain("pi_install_helpers");
    expect(content).toContain("pi_install_templates");
    expect(content).not.toContain("install_workflow_contract");
    expect(sharedLib).not.toContain("contract.template.md");
    expect(sharedLib).not.toContain("implementation-notes.template.md");
    expect(sharedLib).not.toContain("PI_TEMPLATE_PLAN");
    expect(sharedLib).toContain("docs/prds/prd.template.md");
    expect(sharedLib).toContain("pi_install_helpers requires contract helper inventory");
    expect(contract.helpers.scripts).toContain("verify-sprint.sh");
    expect(contract.helpers.scripts).toContain("summarize-failures.sh");
    for (const writer of ["pi_ensure_task_sync", "pi_default_runtime_block", "pi_write_reference_config_stub"]) expect(sharedLib).not.toContain(writer);
    expect(sharedLib).toContain("pi_print_external_tooling_report");
    expect(contract.helpers.scripts).toContain("check-deploy-sql-order.sh");
    expect(contract.helpers.scripts).toContain("check-context-files.sh");
    expect(contract.helpers.scripts).toContain("select-agent-context-blocks.sh");
    expect(content).toContain(".ai/context");
    expect(content).not.toContain(".ai/harness/policy.json");
    expect(content).not.toContain(".ai/context/context-map.json");
    expect(contract.helpers.scripts).toContain("maintenance-triage.sh");
    expect(contract.helpers.scripts).toContain("heartbeat-triage.sh");
    expect(contract.helpers.scripts).toContain("verification-plan.ts");
    expect(contract.helpers.scripts).toContain("acceptance-receipt.ts");
    expect(contract.helpers.scripts).not.toContain("context-budget.ts");
    expect(contract.helpers.scripts).not.toContain("prepare-codex-handoff.sh");
    expect(contract.helpers.scripts).not.toContain("codex-handoff-resume.sh");
    expect(contract.helpers.scripts).toContain("check-agent-tooling.sh");
    expect(contract.helpers.scripts).not.toContain("check-architecture-sync.sh");
    expect(contract.helpers.scripts).toContain("check-deploy-sql-order.sh");
    expect(contract.helpers.scripts).toContain("check-context-files.sh");
    expect(contract.helpers.scripts).toContain("select-agent-context-blocks.sh");
    expect(contract.helpers.scripts).not.toContain("architecture-event.ts");
    expect(contract.helpers.scripts).toContain("capability-config.ts");
    expect(contract.helpers.scripts).toContain("contract-worktree.sh");
    expect(contract.helpers.scripts).toContain("heartbeat-triage.sh");
    expect(contract.helpers.scripts).toContain("harness-trace-grade.sh");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/agentic-development-flow.md");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/capture-plan.sh");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/contract-run.ts");
    expect(contract.artifacts.requiredFiles).not.toContain("scripts/heartbeat-triage.sh");
    expect(contract.artifacts.requiredFiles).not.toContain(".claude/templates/implementation-notes.template.md");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/notes");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/workstreams");
    expect(contract.artifacts.requiredDirectories).toContain(".ai/harness/worktrees");
    expect(contract.artifacts.requiredDirectories).toContain(".ai/harness/triage");
    expect(contract.artifacts.requiredDirectories).toContain(".ai/harness/planning");
    expect(contract.agenticDevelopment.routing.postImplementationReview).toBe("waza:check");
    expect(contract.externalTooling.codexAutomationProfile.routes.architectureDiagram).toBe("mermaid");
    expect(content).not.toContain("pi_install_skill_factory");
    expect(sharedLib).not.toContain("skill-factory-create.sh");
    expect(sharedLib).not.toContain("skill-factory-check.sh");
    expect(sharedLib).toContain("pi_workflow_contract_query_lines");
    expect(sharedLib).not.toContain("check:task-sync");
    expect(sharedLib).not.toContain('pkg.scripts["check:architecture-sync"] = ');
    expect(content).not.toContain("pi_install_reference_configs");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/document-generation.md");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/global-working-rules.md");
    expect(contract.artifacts.requiredFiles).toContain("docs/reference-configs/heartbeat-triage.md");
    expect(content).not.toContain("pi_install_hook_adapters");
    expect(content).toContain("pi_print_codex_hook_trust_notice");
    expect(content).toContain("pi_install_hook_assets");
    expect(sharedLib).not.toContain("pi_retire_project_hook_adapter");
    expect(sharedLib).not.toContain("pi_prune_repo_local_hook_runtime");
    expect(sharedLib).not.toContain("pi_repo_pins_hook_source");
    expect(sharedLib).toContain("pi_write_hook_runtime_readme");
    expect(sharedLib).toContain("pi_install_hook_assets");
    expect(sharedLib).toContain('local hooks_dir="$target_dir/.ai/hooks"');
    expect(content).not.toContain("mkdir -p .codex");
    expect(sharedLib).not.toContain(".skill-factory-state.json");
    expect(sharedLib).not.toContain(".memory-context.json");
    expect(sharedLib).not.toContain(".memory-snapshot.json");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/contracts");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/reviews");
    expect(contract.artifacts.requiredDirectories).not.toContain("tasks/notes");
    expect(content).not.toContain("# Deferred Goal Ledger");
    expect(content).not.toContain(".*/");
    expect(content).not.toContain("ensure_runtime_gitignore_block");
    expect(content).toContain("install_hook_settings_template");
    expect(content).not.toContain("\"$TOOL_INPUT\"");
    expect(content).not.toContain("\"$PROMPT\"");
    expect(content).not.toContain("cp \"$ASSETS_REF_DIR\"/*.md docs/reference-configs/");
    expect(content).toContain("pi_print_external_tooling_report");
  });

  test("typed hook runtime owns host events", () => {
    const runtime = read("src/cli/hook/runtime.ts");
    const hookInput = read("src/cli/hook/hook-input.ts");

    expect(runtime).toContain("getHandlerForRoute");
    expect(runtime).toContain("runHook");
    expect(runtime).not.toContain("route.scripts");
    expect(hookInput).toContain("export function parseHookPayload");
  });

  // SSD-06 migration: the two live shell-embedded provider skills
  // (assets/skills/{claude-review,codex-review}) are deleted; their
  // deterministic scope-capture mechanics (branch/staged/unstaged/untracked
  // diff, exact-base binding) moved to code
  // Shared subject capture and current generic review remain the runtime owners;
  // retired advisory code is not reimplemented as Skill Markdown.
  test("repo-harness-cross-review routes to merged Herdr review", () => {
    const skill = read("assets/skills/repo-harness-cross-review/SKILL.md");
    const generic = read("assets/skills/repo-harness-cross-review/references/generic-review.md");
    expect(skill).toContain("references/generic-review.md");
    expect(skill).toContain("deep-reasoner");
    expect(generic).toContain("rh review round");
    expect(generic).toContain("generic-review");
  });

  test("hook docs and scripts should use ToolUse event names", () => {
    const skill = read("SKILL.md");
    const plugins = read("references/plugins-core.md");
    const legacyPre = `PreTool${"Call"}`;
    const legacyPost = `PostTool${"Call"}`;

    expect(skill).not.toContain(legacyPre);
    expect(skill).not.toContain(legacyPost);
    expect(plugins).not.toContain(legacyPre);
    expect(plugins).not.toContain(legacyPost);
  });

  test("release-owner-steps.sh plan runs arch projection publish once with --base-sha, verifies already-processed coverage, retries via guarded indexPackageLocalCodeGraph, and prints no Release GO on failure", () => {
    if (process.platform === "win32") return;
    const tempRoot = mkdtempSync(join(tmpdir(), "rh-release-plan-proj-"));
    try {
      const remote = join(tempRoot, "remote.git");
      const repo = join(tempRoot, "repo");
      const bin = join(tempRoot, "bin");
      const homeDir = join(tempRoot, "home");
      const defaultStateDir = join(homeDir, ".local", "state", "repo-harness", "archcontext-writer");
      const writerWorktree = join(defaultStateDir, "wt-1");
      const callsLog = join(tempRoot, "calls.log");
      const counterFile = join(tempRoot, "publish-count");
      mkdirSync(remote, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      mkdirSync(writerWorktree, { recursive: true });
      writeFileSync(join(writerWorktree, "index.ts"), "export const v = 1;\n");

      const gitAt = (cwd: string, ...args: string[]) => {
        const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout.trim();
      };

      gitAt(tempRoot, "init", "--bare", remote);
      gitAt(repo, "init", "-b", "main");
      gitAt(repo, "config", "user.email", "release-test@example.com");
      gitAt(repo, "config", "user.name", "Release Test");
      gitAt(repo, "remote", "add", "origin", remote);

      mkdirSync(join(repo, "packages", "operator-web"), { recursive: true });
      mkdirSync(join(repo, "docs"), { recursive: true });
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, ".archcontext"), { recursive: true });

      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo-harness", version: "1.4.0" }, null, 2));
      writeFileSync(join(repo, "packages", "operator-web", "package.json"), JSON.stringify({ name: "repo-harness-operator-web", version: "1.4.0" }, null, 2));
      writeFileSync(join(repo, "docs", "CHANGELOG.md"), "# Changelog\n");
      gitAt(repo, "add", ".");
      gitAt(repo, "commit", "-m", "base 1.4.0");

      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ name: "repo-harness", version: "1.5.0", dependencies: { archctx: ROOT_ARCHCTX_PIN } }, null, 2),
      );
      writeFileSync(join(repo, "packages", "operator-web", "package.json"), JSON.stringify({ name: "repo-harness-operator-web", version: "1.5.0" }, null, 2));
      writeFileSync(join(repo, "docs", "CHANGELOG.md"), "# Changelog\n\n## [1.5.0]\n\n### Upgrade\n- None.\n");
      copyFileSync(join(ROOT, "scripts", "release-owner-steps.sh"), join(repo, "scripts", "release-owner-steps.sh"));
      writeFileSync(join(repo, ".archcontext", "manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
      gitAt(repo, "add", ".");
      gitAt(repo, "commit", "-m", "release 1.5.0");
      const releaseSha = gitAt(repo, "rev-parse", "HEAD");

      writeFileSync(join(repo, "README.md"), "post-release commit\n");
      gitAt(repo, "add", "README.md");
      gitAt(repo, "commit", "-m", "normal main commit after release");
      const newerMainSha = gitAt(repo, "rev-parse", "HEAD");
      gitAt(repo, "push", "-u", "origin", "main");
      gitAt(repo, "fetch", "origin");

      const writeStub = (name: string, body: string) => {
        const target = join(bin, name);
        writeFileSync(target, `#!/bin/sh\n${body}\n`);
        chmodSync(target, 0o755);
      };
      writeStub("npm", 'echo "npm error code E404" >&2; exit 1');
      writeStub(
        "gh",
        [
          'case "$1" in',
          '  repo) echo "test/repo";;',
          '  api)',
          '    if [ -n "$GH_REPOINT_ORIGIN_MAIN" ]; then',
          '      git update-ref refs/remotes/origin/main "$GH_REPOINT_ORIGIN_MAIN"',
          '    fi',
          '    echo "42"',
          '    ;;',
          '  *) exit 1;;',
          'esac',
        ].join("\n"),
      );
      writeStub(
        "codegraph",
        `printf 'codegraph %s\\n' "$*" >> ${JSON.stringify(callsLog)}\nexit 1`,
      );
      writeStub(
        "rh",
        [
          `printf 'rh %s STATE=%s\\n' "$*" "$ARCHCONTEXT_STATE_DIR" >> ${JSON.stringify(callsLog)}`,
          'if [ "$4" = "status" ]; then',
          '  if [ -n "$RH_STATUS_JSON" ]; then printf \'%s\\n\' "$RH_STATUS_JSON"; exit 0; fi',
          `  printf '{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"worktreePath":%s,"lastSuccessfulSha":null,"lastRun":null}}\\n' ${JSON.stringify(JSON.stringify(writerWorktree))}`,
          '  exit 0',
          'fi',
          `if [ -n "$RH_REQUIRE_PRE_RECOVERY" ]; then`,
          `  if [ -f ${JSON.stringify(join(writerWorktree, ".codegraph", "codegraph.db"))} ] && grep -q '"lastSuccessfulSha": null' ${JSON.stringify(join(defaultStateDir, "state.json"))}; then`,
          '    printf \'%s\\n\' "$RH_PUBLISH_JSON_1"; exit 0',
          '  fi',
          '  printf \'{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"result":"already-processed","projectionStatus":null,"error":null,"baseSha":"%s"}}\\n\' "$RH_REQUIRE_PRE_RECOVERY"',
          '  exit 0',
          'fi',
          `if [ -n "$RH_RETRY_SCRIPTED" ]; then`,
          `  n=0; [ -f ${JSON.stringify(counterFile)} ] && n=$(cat ${JSON.stringify(counterFile)})`,
          `  n=$((n + 1)); printf '%s' "$n" > ${JSON.stringify(counterFile)}`,
          '  if [ "$n" = "1" ]; then printf \'%s\\n\' "$RH_PUBLISH_JSON_1"; exit "${RH_PUBLISH_EXIT_1:-0}"; fi',
          '  printf \'%s\\n\' "$RH_PUBLISH_JSON_2"; exit 0',
          'fi',
          'printf \'%s\\n\' "$RH_PUBLISH_JSON"',
          'exit "${RH_PUBLISH_EXIT:-0}"',
        ].join("\n"),
      );

      const runPlan = (extraEnv: Record<string, string>) => {
        const env: Record<string, string> = {
          ...process.env as Record<string, string>,
          HOME: homeDir,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          ...extraEnv,
        };
        delete env.ARCHCONTEXT_STATE_DIR;
        delete env.XDG_STATE_HOME;
        if (extraEnv.ARCHCONTEXT_STATE_DIR) env.ARCHCONTEXT_STATE_DIR = extraEnv.ARCHCONTEXT_STATE_DIR;
        return spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
          cwd: repo,
          encoding: "utf-8",
          env,
        });
      };

      // Refuses when guarded projection/CodeGraph source modules are missing without invoking global codegraph on PATH.
      writeFileSync(callsLog, "");
      const publishedBaseEnvelope = JSON.stringify({
        schemaVersion: "archcontext.envelope/v1",
        ok: true,
        data: { result: "published", projectionStatus: "applied", error: null, baseSha: newerMainSha },
      });
      const missingModules = runPlan({
        RH_PUBLISH_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
        }),
        RH_PUBLISH_EXIT: "0",
      });
      expect(missingModules.status).not.toBe(0);
      expect(missingModules.stdout).not.toContain("Release GO:");
      expect(missingModules.stderr).toContain("guarded CodeGraph initializer modules are missing");
      expect(readFileSync(callsLog, "utf-8")).not.toContain("codegraph ");

      // Wire guarded projection/CodeGraph sources and pinned node_modules into repo.
      mkdirSync(join(repo, "src"), { recursive: true });
      symlinkSync(join(ROOT, "src", "core"), join(repo, "src", "core"));
      symlinkSync(join(ROOT, "src", "effects"), join(repo, "src", "effects"));
      symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
      writeFileSync(callsLog, "");

      // Main tip newerMainSha (containing releaseSha) binds --base-sha and prints Release GO with main tip attribution.
      const ok = runPlan({ RH_PUBLISH_JSON: publishedBaseEnvelope, RH_PUBLISH_EXIT: "0" });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);
      expect(ok.stdout).not.toContain('"result":"published"');
      expect(ok.stderr).toContain(`[release-owner] OK: projection publish once (published) for main tip ${newerMainSha} (containing release ${releaseSha}).`);
      expect(existsSync(defaultStateDir)).toBe(true);
      expect(readFileSync(callsLog, "utf-8")).toContain(`rh arch projection publish once --base-sha ${newerMainSha} STATE=${defaultStateDir}`);

      // Omitted error field (error === undefined) on up-to-date is accepted as clean completion.
      const omittedErrorOk = runPlan({
        RH_PUBLISH_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "up-to-date", projectionStatus: null, baseSha: newerMainSha },
        }),
        RH_PUBLISH_EXIT: "0",
      });
      expect(omittedErrorOk.status).toBe(0);

      // Pending-publisher recovery: published (projectionStatus: null, publishedCommit) proves applied coverage via prior failed status.
      const pendingCommit = "9".repeat(40);
      const pendingState = join(tempRoot, "state-pending");
      const pendingOk = runPlan({
        ARCHCONTEXT_STATE_DIR: pendingState,
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            lastSuccessfulSha: null,
            lastRun: { result: "failed", projectionStatus: "applied", baseSha: newerMainSha, publishedCommit: pendingCommit },
          },
        }),
        RH_PUBLISH_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "published", projectionStatus: null, publishedCommit: pendingCommit, error: null, baseSha: newerMainSha },
        }),
      });
      expect(pendingOk.status).toBe(0);
      expect(pendingOk.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);

      // already-processed verification: rejected when pre-status is applied-partial or unverified;
      // accepted when pre-status proves applied coverage, and accepted on subsequent runs via verified-publish.
      const alreadyEnvelope = JSON.stringify({
        schemaVersion: "archcontext.envelope/v1",
        ok: true,
        data: { result: "already-processed", projectionStatus: null, error: null, baseSha: newerMainSha },
      });
      const unverifiedState = join(tempRoot, "state-unverified");
      const unverifiedRes = runPlan({
        ARCHCONTEXT_STATE_DIR: unverifiedState,
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            lastSuccessfulSha: newerMainSha,
            lastRun: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
          },
        }),
        RH_PUBLISH_JSON: alreadyEnvelope,
      });
      expect(unverifiedRes.status).not.toBe(0);
      expect(unverifiedRes.stdout).not.toContain("Release GO:");

      // Codex P2: already-processed with lastSuccessfulSha=null and non-failed up-to-date lastRun must fail closed.
      const nullSuccessReplay = runPlan({
        ARCHCONTEXT_STATE_DIR: join(tempRoot, "state-null-success"),
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            lastSuccessfulSha: null,
            lastRun: { result: "up-to-date", projectionStatus: "applied", error: null, baseSha: newerMainSha },
          },
        }),
        RH_PUBLISH_JSON: alreadyEnvelope,
      });
      expect(nullSuccessReplay.status).not.toBe(0);
      expect(nullSuccessReplay.stdout).not.toContain("Release GO:");
      expect(nullSuccessReplay.stderr).toContain("already-processed without verified complete coverage");

      const verifiedState = join(tempRoot, "state-verified");
      const verifiedFirst = runPlan({
        ARCHCONTEXT_STATE_DIR: verifiedState,
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            lastSuccessfulSha: newerMainSha,
            lastRun: { result: "published", projectionStatus: "applied", error: null, baseSha: newerMainSha },
          },
        }),
        RH_PUBLISH_JSON: alreadyEnvelope,
      });
      expect(verifiedFirst.status).toBe(0);
      expect(verifiedFirst.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);

      const verifiedRepeat = runPlan({
        ARCHCONTEXT_STATE_DIR: verifiedState,
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            lastSuccessfulSha: newerMainSha,
            lastRun: { result: "already-processed", projectionStatus: null, error: null, baseSha: newerMainSha },
          },
        }),
        RH_PUBLISH_JSON: alreadyEnvelope,
      });
      expect(verifiedRepeat.status).toBe(0);

      // Base SHA mismatch (returning releaseSha when main tip is newerMainSha) fails closed and prints NO Release GO.
      const baseMismatch = runPlan({
        RH_PUBLISH_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "published", projectionStatus: "applied", error: null, baseSha: releaseSha },
        }),
        RH_PUBLISH_EXIT: "0",
      });
      expect(baseMismatch.status).not.toBe(0);
      expect(baseMismatch.stdout).not.toContain("Release GO:");
      expect(baseMismatch.stderr).toContain("baseSha mismatch");

      for (const badPayload of [
        JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: true, data: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha } }),
        JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: true, data: { result: "up-to-date", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha } }),
        JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: true, data: { result: "busy", projectionStatus: null, error: null, baseSha: null } }),
        JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: true, data: { result: "human-action-required", projectionStatus: null, error: null, baseSha: newerMainSha } }),
        JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: false, data: { result: "failed", projectionStatus: null, error: { code: "AC_FAILED", message: "boom" }, baseSha: newerMainSha } }),
      ]) {
        const res = runPlan({ RH_PUBLISH_JSON: badPayload, RH_PUBLISH_EXIT: "0" });
        expect(res.status).not.toBe(0);
        expect(res.stdout).not.toContain("Release GO:");
      }
      // Refuses raw codegraph PATH retry when guarded archctx-provider.ts is absent.
      expect(readFileSync(callsLog, "utf-8")).not.toContain("codegraph ");

      // Exit-1 applied-partial triggers guarded retry, clears partial cache in state.json, and finishes cleanly without global codegraph.
      writeFileSync(callsLog, "");
      rmSync(counterFile, { force: true });
      rmSync(join(writerWorktree, ".codegraph"), { recursive: true, force: true });
      const writerStateFile = join(defaultStateDir, "state.json");
      writeFileSync(writerStateFile, `${JSON.stringify({
        schemaVersion: "archcontext.projection-writer-state/v1",
        remote: "origin",
        base: "main",
        branch: "archctx/projection",
        runSequence: 7,
        lastProcessedSha: newerMainSha,
        lastSuccessfulSha: newerMainSha,
        lastSuccessfulBranch: "archctx/projection",
        lastSuccessfulCommit: "8".repeat(40),
        lastSuccessfulPublisher: "gh",
        lastSuccessfulFiles: ["docs/architecture/index.md"],
        lastRun: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
      }, null, 2)}\n`);
      const retried = runPlan({
        RH_RETRY_SCRIPTED: "1",
        RH_PUBLISH_EXIT_1: "1",
        RH_PUBLISH_JSON_1: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
        }),
        RH_PUBLISH_JSON_2: publishedBaseEnvelope,
      });
      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);
      expect(retried.stderr).toContain(`[release-owner] step: initialize CodeGraph in writer worktree ${realpathSync(writerWorktree)}`);
      expect(retried.stderr).toContain(`[release-owner] OK: projection publish once (published) for main tip ${newerMainSha} (containing release ${releaseSha}).`);
      expect(existsSync(join(writerWorktree, ".codegraph", "codegraph.db"))).toBe(true);
      const updatedState = JSON.parse(readFileSync(writerStateFile, "utf8")) as Record<string, unknown>;
      expect(updatedState).toMatchObject({ lastSuccessfulSha: null, runSequence: 7 });
      const retryCalls = readFileSync(callsLog, "utf-8");
      expect(retryCalls).not.toContain("codegraph ");
      expect(retryCalls.split("\n").filter((l) => l.includes(`rh arch projection publish once --base-sha ${newerMainSha}`))).toHaveLength(2);

      // P2-partial-replay-skips-recovery: when prior pre-status already shows applied-partial for flushBaseSha,
      // CodeGraph initialization and partial-cache clearing run BEFORE the first `publish once` invocation.
      writeFileSync(callsLog, "");
      rmSync(counterFile, { force: true });
      rmSync(join(writerWorktree, ".codegraph"), { recursive: true, force: true });
      writeFileSync(writerStateFile, `${JSON.stringify({
        schemaVersion: "archcontext.projection-writer-state/v1",
        remote: "origin",
        base: "main",
        branch: "archctx/projection",
        runSequence: 8,
        lastProcessedSha: newerMainSha,
        lastSuccessfulSha: newerMainSha,
        lastSuccessfulBranch: "archctx/projection",
        lastSuccessfulCommit: "8".repeat(40),
        lastSuccessfulPublisher: "gh",
        lastSuccessfulFiles: ["docs/architecture/index.md"],
        lastRun: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
      }, null, 2)}\n`);
      const preRecovered = runPlan({
        RH_REQUIRE_PRE_RECOVERY: newerMainSha,
        RH_STATUS_JSON: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: {
            worktreePath: writerWorktree,
            lastSuccessfulSha: newerMainSha,
            lastRun: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
          },
        }),
        RH_PUBLISH_JSON_1: publishedBaseEnvelope,
      });
      expect(preRecovered.status).toBe(0);
      expect(preRecovered.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);
      expect(preRecovered.stderr).toContain(`[release-owner] step: initialize CodeGraph in writer worktree ${realpathSync(writerWorktree)}`);
      expect(existsSync(join(writerWorktree, ".codegraph", "codegraph.db"))).toBe(true);
      expect(JSON.parse(readFileSync(writerStateFile, "utf8"))).toMatchObject({ lastSuccessfulSha: null, runSequence: 8 });
      const preRecoveryCalls = readFileSync(callsLog, "utf-8");
      expect(preRecoveryCalls.split("\n").filter((l) => l.includes(`rh arch projection publish once --base-sha ${newerMainSha}`))).toHaveLength(1);

      // Guarded CodeGraph retry refuses symlinked .codegraph/.gitignore pointing externally without modifying external bytes.
      rmSync(counterFile, { force: true });
      rmSync(join(writerWorktree, ".codegraph"), { recursive: true, force: true });
      mkdirSync(join(writerWorktree, ".codegraph"), { recursive: true });
      const externalGitignore = join(tempRoot, "external-legacy-gitignore");
      const legacyBytes = "# legacy header\n*\n";
      writeFileSync(externalGitignore, legacyBytes);
      symlinkSync(externalGitignore, join(writerWorktree, ".codegraph", ".gitignore"));
      writeFileSync(callsLog, "");
      const symlinkBlocked = runPlan({
        RH_RETRY_SCRIPTED: "1",
        RH_PUBLISH_JSON_1: JSON.stringify({
          schemaVersion: "archcontext.envelope/v1",
          ok: true,
          data: { result: "published", projectionStatus: "applied-partial", error: null, baseSha: newerMainSha },
        }),
        RH_PUBLISH_JSON_2: publishedBaseEnvelope,
      });
      expect(symlinkBlocked.status).not.toBe(0);
      expect(symlinkBlocked.stdout).not.toContain("Release GO:");
      expect(readFileSync(externalGitignore, "utf8")).toBe(legacyBytes);
      expect(readFileSync(callsLog, "utf-8")).not.toContain("codegraph ");

      // Non-ancestor origin/main tip fails closed before running publish once.
      const baseAncestorSha = gitAt(repo, "rev-list", "--max-parents=0", "HEAD");
      writeFileSync(callsLog, "");
      const nonAncestor = runPlan({
        GH_REPOINT_ORIGIN_MAIN: baseAncestorSha,
        RH_PUBLISH_JSON: publishedBaseEnvelope,
      });
      expect(nonAncestor.status).not.toBe(0);
      expect(nonAncestor.stdout).not.toContain("Release GO:");
      expect(nonAncestor.stderr).toContain("is not an ancestor of origin/main");
      expect(readFileSync(callsLog, "utf-8")).toBe("");
      gitAt(repo, "update-ref", "refs/remotes/origin/main", newerMainSha);

      const failed = runPlan({ RH_PUBLISH_JSON: "", RH_PUBLISH_EXIT: "1" });
      expect(failed.status).not.toBe(0);
      expect(failed.stdout).not.toContain("Release GO:");
      expect(failed.stderr).toContain("exit 1");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("release-owner-steps.sh plan installs frozen deps in clean source checkout and never falls back to global rh", () => {
    if (process.platform === "win32") return;
    const tempRoot = mkdtempSync(join(tmpdir(), "rh-release-plan-src-"));
    try {
      const remote = join(tempRoot, "remote.git");
      const repo = join(tempRoot, "repo");
      const bin = join(tempRoot, "bin");
      const homeDir = join(tempRoot, "home");
      const callsLog = join(tempRoot, "calls.log");
      mkdirSync(remote, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });

      const gitAt = (cwd: string, ...args: string[]) => {
        const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout.trim();
      };
      gitAt(tempRoot, "init", "--bare", remote);
      gitAt(repo, "init", "-b", "main");
      gitAt(repo, "config", "user.email", "release-test@example.com");
      gitAt(repo, "config", "user.name", "Release Test");
      gitAt(repo, "remote", "add", "origin", remote);

      mkdirSync(join(repo, "packages", "operator-web"), { recursive: true });
      mkdirSync(join(repo, "docs"), { recursive: true });
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, "src", "cli"), { recursive: true });
      mkdirSync(join(repo, ".archcontext"), { recursive: true });
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ name: "repo-harness", version: "1.5.0", dependencies: { archctx: ROOT_ARCHCTX_PIN } }, null, 2),
      );
      writeFileSync(join(repo, "packages", "operator-web", "package.json"), JSON.stringify({ name: "repo-harness-operator-web", version: "1.5.0" }, null, 2));
      writeFileSync(join(repo, "docs", "CHANGELOG.md"), "# Changelog\n\n## [1.5.0]\n\n### Upgrade\n- None.\n");
      writeFileSync(join(repo, "bun.lock"), "{}\n");
      writeFileSync(join(repo, "src", "cli", "index.ts"), "// source checkout marker\n");
      copyFileSync(join(ROOT, "scripts", "release-owner-steps.sh"), join(repo, "scripts", "release-owner-steps.sh"));
      writeFileSync(join(repo, ".archcontext", "manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
      gitAt(repo, "add", ".");
      gitAt(repo, "commit", "-m", "release 1.5.0");
      const releaseSha = gitAt(repo, "rev-parse", "HEAD");
      gitAt(repo, "push", "-u", "origin", "main");
      gitAt(repo, "fetch", "origin");

      const writeStub = (name: string, body: string) => {
        const target = join(bin, name);
        writeFileSync(target, `#!/bin/sh\n${body}\n`);
        chmodSync(target, 0o755);
      };
      writeStub("npm", 'echo "npm error code E404" >&2; exit 1');
      writeStub("gh", 'case "$1" in repo) echo "test/repo";; api) echo "42";; *) exit 1;; esac');
      writeStub("rh", `printf 'GLOBAL_RH %s\\n' "$*" >> ${JSON.stringify(callsLog)}\nexit 99`);
      writeStub(
        "bun",
        [
          'if [ "$1" = "install" ] && [ "$2" = "--frozen-lockfile" ]; then',
          `  printf 'bun install --frozen-lockfile\\n' >> ${JSON.stringify(callsLog)}`,
          `  ln -sfn ${JSON.stringify(join(ROOT, "node_modules"))} node_modules`,
          '  exit 0',
          'fi',
          'case "$1" in */src/cli/index.ts)',
          '  if [ "$5" = "status" ]; then',
          '    printf \'{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"lastSuccessfulSha":null,"lastRun":null}}\\n\'',
          '    exit 0',
          '  fi',
          '  if [ "$5" = "once" ]; then',
          `    printf 'bun-cli %s\\n' "$*" >> ${JSON.stringify(callsLog)}`,
          `    printf '{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"result":"up-to-date","projectionStatus":null,"baseSha":%s}}\\n' ${JSON.stringify(JSON.stringify(releaseSha))}`,
          '    exit 0',
          '  fi',
          '  ;;',
          'esac',
          `exec ${JSON.stringify(process.execPath)} "$@"`,
        ].join("\n"),
      );

      mkdirSync(join(repo, "src"), { recursive: true });
      symlinkSync(join(ROOT, "src", "core"), join(repo, "src", "core"));
      symlinkSync(join(ROOT, "src", "effects"), join(repo, "src", "effects"));

      const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        HOME: homeDir,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      };
      delete env.ARCHCONTEXT_STATE_DIR;
      delete env.XDG_STATE_HOME;

      // Fresh source checkout without node_modules installs pinned deps then flushes via src/cli/index.ts.
      const installed = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(installed.status).toBe(0);
      expect(installed.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);
      const calls = readFileSync(callsLog, "utf8").trim().split("\n");
      expect(calls[0]).toBe("bun install --frozen-lockfile");
      expect(calls[1]).toContain(`--base-sha ${releaseSha}`);
      expect(calls.some((line) => line.startsWith("GLOBAL_RH"))).toBe(false);

      // Missing node_modules/archctx without bun.lock refuses global rh fallback even when rh is on PATH.
      rmSync(join(repo, "node_modules"), { recursive: true, force: true });
      rmSync(join(repo, "bun.lock"), { force: true });
      writeFileSync(callsLog, "");
      const refused = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(refused.status).not.toBe(0);
      expect(refused.stdout).not.toContain("Release GO:");
      expect(refused.stderr).toContain("refusing global rh fallback");
      expect(readFileSync(callsLog, "utf8")).toBe("");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("release-owner-steps.sh plan rejects mismatched projection pushurl and repairs stale node_modules/archctx only via pinned install", () => {
    if (process.platform === "win32") return;
    const tempRoot = mkdtempSync(join(tmpdir(), "rh-release-r2-"));
    try {
      const remote = join(tempRoot, "remote.git");
      const aliasRemote = join(tempRoot, "alias-remote.git");
      const repo = join(tempRoot, "repo");
      const bin = join(tempRoot, "bin");
      const homeDir = join(tempRoot, "home");
      const callsLog = join(tempRoot, "calls.log");
      mkdirSync(remote, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      symlinkSync(remote, aliasRemote);

      const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        dependencies?: { archctx?: string };
      };
      const pinnedArchctx = rootPkg.dependencies?.archctx ?? "0.18.5";

      const gitAt = (cwd: string, ...args: string[]) => {
        const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout.trim();
      };
      gitAt(tempRoot, "init", "--bare", remote);
      gitAt(repo, "init", "-b", "main");
      gitAt(repo, "config", "user.email", "release-test@example.com");
      gitAt(repo, "config", "user.name", "Release Test");
      gitAt(repo, "remote", "add", "origin", remote);

      mkdirSync(join(repo, "packages", "operator-web"), { recursive: true });
      mkdirSync(join(repo, "docs"), { recursive: true });
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, "src", "cli"), { recursive: true });
      mkdirSync(join(repo, ".archcontext"), { recursive: true });
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ name: "repo-harness", version: "1.5.0", dependencies: { archctx: pinnedArchctx } }, null, 2),
      );
      writeFileSync(join(repo, "packages", "operator-web", "package.json"), JSON.stringify({ name: "repo-harness-operator-web", version: "1.5.0" }, null, 2));
      writeFileSync(join(repo, "docs", "CHANGELOG.md"), "# Changelog\n\n## [1.5.0]\n\n### Upgrade\n- None.\n");
      writeFileSync(join(repo, "bun.lock"), "{}\n");
      writeFileSync(join(repo, "src", "cli", "index.ts"), "// source checkout marker\n");
      copyFileSync(join(ROOT, "scripts", "release-owner-steps.sh"), join(repo, "scripts", "release-owner-steps.sh"));
      writeFileSync(join(repo, ".archcontext", "manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
      gitAt(repo, "add", ".");
      gitAt(repo, "commit", "-m", "release 1.5.0");
      const releaseSha = gitAt(repo, "rev-parse", "HEAD");
      gitAt(repo, "push", "-u", "origin", "main");
      gitAt(repo, "fetch", "origin");

      mkdirSync(join(repo, "src"), { recursive: true });
      symlinkSync(join(ROOT, "src", "core"), join(repo, "src", "core"));
      symlinkSync(join(ROOT, "src", "effects"), join(repo, "src", "effects"));

      const nmDir = join(repo, "node_modules");
      mkdirSync(nmDir, { recursive: true });
      for (const entry of readdirSync(join(ROOT, "node_modules"))) {
        if (entry === "archctx") continue;
        symlinkSync(join(ROOT, "node_modules", entry), join(nmDir, entry));
      }
      const installStaleArchctx = () => {
        rmSync(join(nmDir, "archctx"), { recursive: true, force: true });
        mkdirSync(join(nmDir, "archctx"), { recursive: true });
        writeFileSync(join(nmDir, "archctx", "package.json"), JSON.stringify({ name: "archctx", version: "0.0.1-stale" }));
      };
      installStaleArchctx();

      const writeStub = (name: string, body: string) => {
        const target = join(bin, name);
        writeFileSync(target, `#!/bin/sh\n${body}\n`);
        chmodSync(target, 0o755);
      };
      writeStub("npm", 'echo "npm error code E404" >&2; exit 1');
      writeStub("gh", 'case "$1" in repo) echo "test/repo";; api) echo "42";; *) exit 1;; esac');
      writeStub(
        "bun",
        [
          'if [ "$1" = "install" ] && [ "$2" = "--frozen-lockfile" ]; then',
          `  printf 'bun install --frozen-lockfile\\n' >> ${JSON.stringify(callsLog)}`,
          '  if [ -z "${KEEP_STALE_ARCHCTX:-}" ]; then',
          '    rm -rf node_modules/archctx',
          `    ln -s ${JSON.stringify(join(ROOT, "node_modules", "archctx"))} node_modules/archctx`,
          '  fi',
          '  exit 0',
          'fi',
          'case "$1" in */src/cli/index.ts)',
          '  if [ "$5" = "status" ]; then',
          '    printf \'{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"lastSuccessfulSha":null,"lastRun":null}}\\n\'',
          '    exit 0',
          '  fi',
          '  if [ "$5" = "once" ]; then',
          `    printf 'bun-cli %s\\n' "$*" >> ${JSON.stringify(callsLog)}`,
          `    printf '{"schemaVersion":"archcontext.envelope/v1","ok":true,"data":{"result":"up-to-date","projectionStatus":null,"baseSha":%s}}\\n' ${JSON.stringify(JSON.stringify(releaseSha))}`,
          '    exit 0',
          '  fi',
          '  ;;',
          'esac',
          `exec ${JSON.stringify(process.execPath)} "$@"`,
        ].join("\n"),
      );

      const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        HOME: homeDir,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      };
      delete env.ARCHCONTEXT_STATE_DIR;
      delete env.XDG_STATE_HOME;

      // P2-release-stale-provider-install: without bun.lock install path, stale archctx fails closed.
      rmSync(join(repo, "bun.lock"), { force: true });
      writeFileSync(callsLog, "");
      const staleRefused = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(staleRefused.status).not.toBe(0);
      expect(staleRefused.stdout).not.toContain("Release GO:");
      expect(staleRefused.stderr).toContain(`installed archctx (0.0.1-stale) at `);
      expect(staleRefused.stderr).toContain(`does not match pinned archctx (${pinnedArchctx})`);
      expect(readFileSync(callsLog, "utf8")).toBe("");

      // Even with bun.lock, if install leaves stale version on disk, pin verification still fails closed.
      writeFileSync(join(repo, "bun.lock"), "{}\n");
      writeFileSync(callsLog, "");
      const stillStale = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env: { ...env, KEEP_STALE_ARCHCTX: "1" },
      });
      expect(stillStale.status).not.toBe(0);
      expect(stillStale.stdout).not.toContain("Release GO:");
      expect(stillStale.stderr).toContain(`does not match pinned archctx (${pinnedArchctx})`);
      expect(readFileSync(callsLog, "utf8")).toBe("bun install --frozen-lockfile\n");

      // Repairing node_modules/archctx via bun install passes pin check, then P1-release-projection-target catches fork pushurl without leaking credentials.
      installStaleArchctx();
      writeFileSync(callsLog, "");
      gitAt(repo, "remote", "set-url", "--push", "origin", "https://x-access-token:secret_tok_987@github.com/fork-user/repo-harness.git");
      const forkBlocked = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(forkBlocked.status).not.toBe(0);
      expect(forkBlocked.stdout).not.toContain("Release GO:");
      expect(forkBlocked.stderr).toContain("github.com/fork-user/repo-harness");
      expect(forkBlocked.stderr).not.toContain("secret_tok_987");
      expect(forkBlocked.stderr).not.toContain("x-access-token");
      expect(readFileSync(callsLog, "utf8")).toBe("bun install --frozen-lockfile\n");

      // Matching pushurl (symlink alias resolving to same canonical bare remote) passes target guard and emits Release GO.
      writeFileSync(callsLog, "");
      gitAt(repo, "remote", "set-url", "--push", "origin", aliasRemote);
      const passed = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(passed.status, passed.stderr).toBe(0);
      expect(passed.stdout).toContain(`Release GO: repo-harness 1.5.0 at ${releaseSha}`);
      const calls = readFileSync(callsLog, "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(`--base-sha ${releaseSha}`);

      // P2-release-renderer-pin: newer archctx pin on origin/main than current checkout fails closed before bun install or publish once.
      gitAt(repo, "remote", "set-url", "--push", "origin", aliasRemote);
      writeFileSync(callsLog, "");
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ name: "repo-harness", version: "1.5.0", dependencies: { archctx: "99.0.0" } }, null, 2),
      );
      gitAt(repo, "add", "package.json");
      gitAt(repo, "commit", "-m", "bump main archctx pin");
      gitAt(repo, "push", "origin", "main");
      gitAt(repo, "fetch", "origin");
      gitAt(repo, "reset", "--hard", releaseSha);
      const pinMismatch = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(pinMismatch.status).not.toBe(0);
      expect(pinMismatch.stdout).not.toContain("Release GO:");
      expect(pinMismatch.stderr).toContain(`checkout archctx pin (${pinnedArchctx}) in`);
      expect(pinMismatch.stderr).toContain("pin (99.0.0)");
      expect(readFileSync(callsLog, "utf8")).toBe("");

      // Restore origin/main to releaseSha before testing missing dependencies.archctx in package.json.
      gitAt(repo, "push", "-f", "origin", "main");
      gitAt(repo, "fetch", "origin");

      // Missing dependencies.archctx in package.json fails closed even when node_modules/archctx and bun.lock exist.
      writeFileSync(callsLog, "");
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo-harness", version: "1.5.0" }, null, 2));
      gitAt(repo, "add", "package.json");
      gitAt(repo, "commit", "--amend", "--no-edit");
      gitAt(repo, "push", "-f", "origin", "main");
      gitAt(repo, "fetch", "origin");
      const unpinned = spawnSync("bash", ["scripts/release-owner-steps.sh", "plan", "1.5.0"], {
        cwd: repo,
        encoding: "utf-8",
        env,
      });
      expect(unpinned.status).not.toBe(0);
      expect(unpinned.stdout).not.toContain("Release GO:");
      expect(unpinned.stderr).toContain("pinned dependencies.archctx is missing or invalid");
      expect(readFileSync(callsLog, "utf8")).toBe("");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("release-owner-steps.sh run flushes projection only after owner PTY yes confirmation using current checkout CLI and emits Release GO only after flush", () => {
    if (process.platform === "win32") return;
    withReleaseRunFixture(
      4,
      ({ dir, repo, version, sha, worktree, git, runReleaseTty, readCalls }) => {
        const defaultStateDir = join(dir, ".local", "state", "repo-harness", "archcontext-writer");
        const declined = runReleaseTty("no");
        expect(declined.status).toBe(1);
        expect(declined.stdout).toContain(`Release preview (pending owner confirmation and gates): repo-harness ${version} at ${sha}`);
        expect(declined.stdout).not.toContain("Release GO:");
        expect(declined.stderr).toContain("not confirmed; nothing was published.");
        expect(readCalls()).toEqual([]);
        expect(existsSync(worktree)).toBe(false);

        // Advance origin/main with a post-release commit containing `sha`: `run` still packages `sha`
        // while binding projection flush `--base-sha` to the `origin/main` tip `newerMainSha`.
        writeFileSync(join(repo, "README.md"), "post-release commit\n");
        git("add", "README.md");
        git("commit", "-qm", "post-release main commit");
        const newerMainSha = git("rev-parse", "HEAD");
        git("push", "-q", "origin", "main");
        git("fetch", "-q", "origin");

        const confirmed = runReleaseTty("yes");
        expect(confirmed.status, confirmed.stderr).toBe(0);
        expect(confirmed.stdout).toContain(`Release GO: repo-harness ${version} at ${sha}`);
        const calls = readCalls();
        const installIdx = calls.findIndex((line) => line === "bun install --frozen-lockfile");
        const flushIdx = calls.findIndex((line) => line.startsWith("bun-publish ARCHCONTEXT_STATE_DIR="));
        const checkIdx = calls.findIndex((line) => line === "bun run check:release");
        expect(installIdx).toBeGreaterThanOrEqual(0);
        expect(flushIdx).toBeGreaterThan(installIdx);
        expect(checkIdx).toBeGreaterThan(flushIdx);
        expect(calls[flushIdx]).toBe(`bun-publish ARCHCONTEXT_STATE_DIR=${defaultStateDir} --base-sha ${newerMainSha}`);
        expect(calls.some((line) => line.startsWith("rh "))).toBe(false);
      },
      { withArchcontext: true },
    );

    // Failed projection flush fails closed without printing Release GO or running check:release/publish.
    withReleaseRunFixture(
      6,
      ({ version, sha, runReleaseTty, readCalls }) => {
        const failedFlush = runReleaseTty("yes", { FAIL_BUN_PUBLISH: "1" });
        expect(failedFlush.status).toBe(1);
        expect(failedFlush.stdout).toContain(`Release preview (pending owner confirmation and gates): repo-harness ${version} at ${sha}`);
        expect(failedFlush.stdout).not.toContain("Release GO:");
        expect(failedFlush.stderr).toContain("arch projection publish once did not complete cleanly");
        expect(readCalls().some((line) => line === "bun run check:release" || line.startsWith("npm publish"))).toBe(false);
      },
      { withArchcontext: true },
    );

    // P1-release-run-uses-old-cli: release commit `sha` carries an older CLI that rejects `--base-sha`,
    // while `$ROOT` carries the current CLI that flushes cleanly while still checking/packaging `$worktree` at `sha`.
    withReleaseRunFixture(
      5,
      ({ repo, version, sha, worktree, git, runReleaseTty, readCalls }) => {
        writeFileSync(join(repo, "src/cli/index.ts"), "// OLD_RELEASE_CLI\n");
        git("add", "src/cli/index.ts");
        git("commit", "--amend", "--no-edit", "-q");
        const oldCliReleaseSha = git("rev-parse", "HEAD");
        expect(oldCliReleaseSha).not.toBe(sha);
        writeFileSync(join(repo, "src/cli/index.ts"), "// current cli entrypoint supporting --base-sha\n");
        git("add", "src/cli/index.ts");
        git("commit", "-qm", "upgrade cli on main after release prep");
        const newerMainSha = git("rev-parse", "HEAD");
        git("push", "-q", "-f", "origin", "main");
        git("fetch", "-q", "origin");

        const res = runReleaseTty("yes");
        expect(res.status, res.stderr).toBe(0);
        expect(res.stdout).toContain(`Release GO: repo-harness ${version} at ${oldCliReleaseSha}`);
        expect(readFileSync(join(worktree, "src/cli/index.ts"), "utf8")).toContain("OLD_RELEASE_CLI");
        const calls = readCalls();
        expect(calls.some((line) => line.includes(`--base-sha ${newerMainSha}`))).toBe(true);
        expect(calls).toContain("bun run check:release");
      },
      { withArchcontext: true },
    );

    // P2-release-run-worktree-target: release run checks the detached release worktree's effective origin.pushurl.
    withReleaseRunFixture(
      7,
      ({ dir, repo, sha, worktree, git, runReleaseTty, readCalls }) => {
        const forkBare = join(dir, "fork.git");
        mkdirSync(forkBare, { recursive: true });
        spawnSync("git", ["init", "-q", "--bare", forkBare], { encoding: "utf8" });
        git("config", "--local", "extensions.worktreeConfig", "true");
        git("worktree", "add", "-q", "--detach", worktree, sha);
        const wtCfg = spawnSync("git", ["-C", worktree, "config", "--worktree", "remote.origin.pushurl", forkBare], {
          encoding: "utf8",
          env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" },
        });
        expect(wtCfg.status, wtCfg.stderr).toBe(0);

        const blocked = runReleaseTty("yes");
        expect(blocked.status).not.toBe(0);
        expect(blocked.stdout).not.toContain("Release GO:");
        expect(blocked.stderr).toContain("does not match release remote origin");
        const calls = readCalls();
        expect(calls.some((line) => line.startsWith("bun-publish"))).toBe(false);
        expect(calls.some((line) => line === "bun run check:release" || line.startsWith("npm publish"))).toBe(false);
      },
      { withArchcontext: true },
    );
  });
});
