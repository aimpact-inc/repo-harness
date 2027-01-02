import { describe, test, expect } from "bun:test";
import { readFileSync, readdirSync, existsSync, lstatSync, mkdtempSync, mkdirSync, copyFileSync, cpSync, writeFileSync, rmSync, realpathSync, symlinkSync, openSync, closeSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { isBuiltin } from "module";
import { buildProgram } from "../src/cli/index";
import { namesRetiredCli, RETIRED_CLI_PROTOCOL_HEADERS } from "../src/core/skill-surface/cli-name";
import { REVIEW_START_HEADER, REVIEW_START_STATUS_HEADER } from "../src/core/board/acceptance-gate/review";
import { assertReadmeImages } from "../scripts/lib/npm-json";
import { RETIRED_CLI_LINES } from "./helpers/install-ownership";

const ROOT = join(import.meta.dir, "..");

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

  test("root PM references use the current execution and recovery boundary", () => {
    const skill = read("SKILL.md");
    const boundary = read("references/pm-boundary.md");
    const control = read("references/bot-control.md");
    expect(skill).toContain("references/pm-boundary.md");
    expect(skill).toContain("references/bot-control.md");
    expect(boundary).toContain("The configured project PM executor");
    expect(boundary).toContain("A missing launch result is unknown");
    expect(control).toContain("hc read <terminal>");
    expect(control).toContain("Do not allocate a fresh request for unknown delivery");
    expect(control).not.toContain("herdr agent read");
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
      { name: "explorer", model: "gpt-6.3-astra", effort: "medium", sandboxMode: "read-only" },
      { name: "deep-reasoner", model: "gpt-6.3-astra", effort: "high", sandboxMode: "read-only" },
      { name: "harness-evaluator", model: "gpt-6.3-astra", effort: "medium", sandboxMode: "workspace-write" },
    ];

    for (const spec of specs) {
      const path = `.codex/agents/${spec.name}.toml`;
      expect(existsSync(join(ROOT, path))).toBe(true);

      const toml = read(path);
      expect(toml).toContain(`name = "${spec.name}"`);
      expect(toml).toContain("description = ");
      expect(toml).toContain(`model = "${spec.model}"`);
      expect(toml).toContain(`model_reasoning_effort = "${spec.effort}"`);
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
    expect(evaluator).toContain("fail closed");
    expect(evaluator).toContain("disposable clone/worktree");
    expect(evaluator).toContain("Workspace-write is disposable-only");
    const routing = read("docs/reference-configs/agentic-development-flow.md");
    expect(routing).toContain("For a configured logical PM in normal mode, evidence and risk determine whether to request independent review and what to propose to the owner.");
    expect(routing).toContain("The owner explicitly decides whether to merge the exact head through native publication; neither a typed turn nor an observed continuation grants a PM merge tool.");
    expect(routing).toContain("Native acceptance evidence, required checks, holds, permissions and outstanding review findings still apply. Never fabricate an independent PASS or infer worker reclamation from a merge.");
    expect(routing).toContain("Night Shift is off by default and not yet implemented:");
    expect(routing).toContain("The security bar is I1 (no user key, token or credential leaks) and I2 (no deletion or overwrite of a user file without authorization).");
    expect(routing).toContain("Use independent review for large changes, I1/I2 paths or model uncertainty");
    expect(routing).toContain("A model family is not a per-PR merge condition");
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
    }
    // Both standalone hosts must share all rules before host-specific guidance.
    const sharedRules = (content: string) => content.split(/\n## (?:Claude Code|Codex)\n/)[0]!;
    expect(sharedRules(claude)).toBe(sharedRules(agents));
    expect(agents).toContain("Merge to main with no per-PR ask when the owner asks");
    expect(claude).toContain("## Claude Code");
    expect(claude).toContain("~/.claude/settings.json");
    expect(agents).toContain("## Codex");
    expect(agents).toContain("~/.codex/hooks.json");
    expect(agents).toContain("~/.codex/skills");
  });

  test("CI workflow bun-version pins stay aligned with bun-types and retired docs/plans stays absent", () => {
    const workflow = read(".github/workflows/ci.yml");
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    const expectedBun = pkg.devDependencies["bun-types"];
    const pins = [...workflow.matchAll(/^\s*bun-version:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin).toBe(expectedBun);
    expect(existsSync(join(ROOT, "docs/plans"))).toBe(false);
  });

  test("each package that src imports is a runtime dependency, so an installed CLI finds it", () => {
    const { dependencies } = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const missing = [...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].flatMap((file) =>
      transpiler.scanImports(read(file).replace(/^#!.*/u, "")).map(({ path }) => path)
        .filter((path) => !/^(?:[./]|bun(?::|$))/u.test(path) && !isBuiltin(path))
        .filter((path) => !(path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/") in dependencies))
        .map((path) => `${file}: ${path}`));
    // Pi loads its extension and gives it its own package.
    expect(missing).toEqual(["src/pi/extension.ts: @earendil-works/pi-coding-agent"]);
  });

  test("the retired-command detector matches each call and prose, and skips the closed exclusion list", async () => {
    expect(buildProgram().name()).toBe("rh");
    const { PROTOCOL_HEADERS } = await import(join(ROOT, "assets/herdr/github-events/filter.mjs"));
    expect(RETIRED_CLI_PROTOCOL_HEADERS).toEqual(expect.arrayContaining([...PROTOCOL_HEADERS, REVIEW_START_HEADER, REVIEW_START_STATUS_HEADER]));
    for (const line of [...RETIRED_CLI_LINES.calls, RETIRED_CLI_LINES.prose]) expect([line, namesRetiredCli(line)]).toEqual([line, true]);
    for (const line of RETIRED_CLI_LINES.excluded) expect([line, namesRetiredCli(line)]).toEqual([line, false]);
    // The shipped rules name this repository by its slug outside the markers, so a user who pastes that
    // profile must not get a notice on every update (#2799).
    const shipped = read("docs/reference-configs/global-working-rules.md").split("\n");
    expect(shipped.some((line) => line.includes("aimpact-inc/repo-harness"))).toBe(true);
    expect(shipped.filter((line) => /[A-Za-z0-9-]+\/repo-harness/u.test(line)).filter(namesRetiredCli)).toEqual([]);
  });

  test("repo package should expose workflow verification scripts", () => {
    const pkg = JSON.parse(read("package.json"));
    const cli = buildProgram();
    expect(pkg.name).toBe("repo-harness");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin.rh).toBe("src/cli/index.ts");
    expect(pkg.bin["repo-harness-hook"]).toBe("dist/hook-entry.js");
    expect(pkg.files).toContain("assets/");
    expect(pkg.files.filter((file: string) => file.startsWith("docs/reference-configs/"))).toHaveLength(19);
    expect(pkg.files).toContain("docs/reference-configs/legacy-pm-recovery.md");
    const version = spawnSync(process.execPath, [pkg.bin.rh, "--version"], { cwd: ROOT, encoding: "utf8" });
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout.trim()).toBe(pkg.version);
    expect(cli.commands.some((command) => command.name() === "docs")).toBe(true);
    expect(pkg.scripts["check:ci"]).toBe("bash scripts/check-ci.sh");
    expect(pkg.scripts["check:brain"]).toBeUndefined();
    expect(pkg.scripts["check:task-sync"]).toBeUndefined();
    expect(pkg.scripts["check:deploy-sql"]).toBe("rh run check-deploy-sql-order");
    expect(pkg.scripts["check:architecture-sync"]).toBeUndefined();
    expect(pkg.scripts["check:task-workflow"]).toBeUndefined();
    expect(pkg.scripts["check:context-files"]).toBe("rh run check-context-files");
    expect(pkg.scripts["sync:brain"]).toBeUndefined();
  });

  test("Bun caps test concurrency", () => {
    const bunfig = read("bunfig.toml");
    expect(bunfig).toContain("maxConcurrency = 4");
  });

  test("ci workflow should run native path matrix across hosted operating systems", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(workflow).toContain("native-path-matrix:");
    expect(workflow).toContain("Daily native path matrix (${{ matrix.os }})");
    expect(workflow).toContain("ubuntu-latest");
    expect(workflow).toContain("macos-15-intel");
    expect(workflow).toContain("windows-latest");
    for (const deleted of ["tests/cli/mcp-http.test.ts", "tests/cli/mcp-oauth.test.ts", "tests/cli/mcp-workspaces.test.ts", "tests/cli/mcp-reader-tools.test.ts", "tests/cli/mcp-policy.test.ts", "tests/cli/mcp-stdio.test.ts", "tests/effects/operator-task-activity.test.ts"]) {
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
    expect(releaseGate.indexOf('check_unpublished "$PACKAGE_NAME"')).toBeGreaterThan(-1);
    expect(releaseGate.indexOf("bash scripts/check-ci.sh release")).toBeGreaterThan(
      releaseGate.indexOf('check_unpublished "$PACKAGE_NAME"')
    );
    expect(ciGate).toContain("bash scripts/check-tarball-install-smoke.sh");
    expect(pkg.scripts["check:release-published"]).toBe("bash scripts/check-release-published.sh");
    expect(pkg.scripts["smoke:tarball-install"]).toBe("bash scripts/check-tarball-install-smoke.sh");
    expect(pkg.files).toContain("scripts/architecture-measure.ts");
    expect(read("scripts/check-tarball-install-smoke.sh")).toContain('"scripts/architecture-measure.ts"');
  });

  test("README-only repository illustrations remain remote, while local image references must be packaged", () => {
    const pkg = JSON.parse(read("package.json"));
    const root = "https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/";
    const carrot = "docs/images/repo-harness-hook-carrot.png";
    const screenshot = "docs/images/operator-console/console-home.png";
    const local = "docs/images/local.png";
    const remote = `<img src="${root}${carrot}"> ![Console](${root}${screenshot})`;
    const localReadme = `![Local](./${local})`;
    const source = (path: string) => [carrot, screenshot].includes(path);
    expect(() => assertReadmeImages(remote + localReadme, pkg.repository.url, new Set([local]), source)).not.toThrow();
    expect(() => assertReadmeImages(remote + localReadme, pkg.repository.url, new Set(), source)).toThrow(`missing README image: ${local}`);
    expect(() => assertReadmeImages(remote, pkg.repository.url, new Set([carrot]), source)).toThrow(`unexpected packaged remote README image: ${carrot}`);
    expect(() => assertReadmeImages(remote, pkg.repository.url, new Set(), path => path === carrot)).toThrow(`missing repository README image: ${screenshot}`);
    expect(() => assertReadmeImages(remote.replace("/main/", "/wrong-ref/"), pkg.repository.url, new Set(), source)).toThrow("missing README image:");
    expect(() => assertReadmeImages(remote.replace("/aimpact-inc/", "/other/"), pkg.repository.url, new Set(), source)).toThrow("missing README image:");
    // The actual readme's current repository paths exist, without adding either to the npm allowlist.
    expect(() => assertReadmeImages(read("README.md"), pkg.repository.url, new Set(pkg.files), path => existsSync(join(ROOT, path)))).not.toThrow();
  });

  test("release gates enforce unpublished gate and registry evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-gate-"));
    try {
      for (const file of ["scripts/check-npm-release.sh", "scripts/check-release-published.sh", "scripts/lib/npm-json.ts", "package.json", "src/core/skill-surface/plugin-manifest.ts"]) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        copyFileSync(join(ROOT, file), join(dir, file));
      }
      const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
      mkdirSync(join(dir, "bin"));
      const bun = Bun.which("bun")!;
      writeFileSync(join(dir, "bin/bun"), `#!/bin/bash\nif [[ "\${1:-}" == run && "\${2:-}" == check:helpers ]] || [[ "\${1:-}" == scripts/runtime-evidence-receipt.ts || "\${1:-}" == scripts/check-skill-version.ts ]]; then [[ "$1" != "\${FAIL_GATE:-}" ]]; exit; fi\nexec "${bun}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "bin/npm"), `#!/bin/bash\necho "$*" >> "$CALLS"\nif [[ "$1" == view && "$2" == *@* ]]; then\n  if [[ "$PUBLISHED" == "$2" || "$PUBLISHED" == both ]]; then printf '%s{"version":"%s","dist.integrity":"sha512-x","dist.shasum":"abc","dist.tarball":"url"}%s\\n' "\${NPM12:+[}" "\${VIEW_VERSION:-${version}}" "\${NPM12:+]}"; exit 0; fi\n  echo 'E404 not in this registry' >&2; exit 1\nfi\nif [[ "$1" == view ]]; then printf '%s{"latest":"%s"}%s\\n' "\${NPM12:+[}" "\${LATEST:-${version}}" "\${NPM12:+]}"; exit 0; fi\nif [[ "$1" == pack ]]; then name="\${2%@*}"; entry="{\\\"filename\\\":\\\"$name-${version}.tgz\\\",\\\"integrity\\\":\\\"\${INTEGRITY:-sha512-x}\\\",\\\"shasum\\\":\\\"abc\\\"}"; if [[ -n "$NPM12" ]]; then echo "{\\\"$name\\\":$entry}"; else echo "[$entry]"; fi; exit 0; fi\nexit 0\n`, { mode: 0o755 });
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
      expect(runGate("check-npm-release.sh", ["--prepublish"], core).status).toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, FAIL_GATE: "scripts/check-skill-version.ts" }).status).not.toBe(0);
      expect(runGate("check-npm-release.sh", ["--prepublish"], { ...core, PUBLISHED: `repo-harness@${version}` }).status).not.toBe(0);
      expect(runGate("check-npm-release.sh", [], {}).status).toBe(0);
      expect(runGate("check-npm-release.sh", [], { PUBLISHED: `repo-harness@${version}` }).status).not.toBe(0);
      const verified = runGate("check-release-published.sh", [version], { PUBLISHED: "both" });
      expect(verified.status).toBe(0);
      expect(verified.stdout).toContain(`checking repo-harness@${version}`);
      expect(runGate("check-release-published.sh", [version], { PUBLISHED: "both", NPM12: "1" }).status).toBe(0);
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
      expect(badIntegrity.stderr).toContain(`repo-harness@${version}`);
      const published = runGate("check-release-published.sh", ["0.26.5"], {});
      expect(published.status).not.toBe(0);
      expect(published.stdout).toContain("repo-harness@0.26.5");
      expect(published.stderr).toContain("repo-harness@0.26.5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // existsSync follows a link and does not see a dangling one, which the cleanup would remove.
  const expectAbsent = (path: string) => expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  const releaseFetchUrl = "https://github.com/owner/repo.git";
  const releaseSshUrl = "git@github.com:owner/repo";
  const releaseForkUrl = "git@github.com:fork/repo.git";

  function writeReleaseFixtureGit(dir: string, checks = "") {
    const wrapper = join(dir, "bin/git");
    mkdirSync(join(dir, "bin"), { recursive: true });
    // Use local repositories for transport while Git resolves the configured URLs normally for the guard.
    writeFileSync(wrapper, `#!/bin/bash
export GIT_ALLOW_PROTOCOL=file
${checks}
case "$1" in
  fetch|ls-remote|push)
    set -- -c "url.$HOME/remote.git.insteadOf=${releaseFetchUrl}" \\
      -c "url.$HOME/remote.git.insteadOf=${releaseSshUrl}" \\
      -c "url.$HOME/fork.git.insteadOf=${releaseForkUrl}" "$@"
    ;;
esac
exec "${Bun.which("git")!}" "$@"
`, { mode: 0o755 });
    return wrapper;
  }

  const desktopArchives = ["macos-arm64.tar.gz", "macos-x64.tar.gz", "linux-x64.tar.gz", "windows-x64.zip"].map((name) => `repo-harness-desktop-${name}`);

  /** The archives and .sha256 files of a Desktop build, one directory per workflow artifact when `nested`. */
  function writeDesktopArchives(dir: string, nested = false) {
    for (const name of desktopArchives) {
      const parent = nested ? join(dir, `artifact-${name}`) : dir;
      mkdirSync(parent, { recursive: true });
      writeFileSync(join(parent, name), `archive ${name}`);
      writeFileSync(join(parent, `${name}.sha256`), `${new Bun.CryptoHasher("sha256").update(`archive ${name}`).digest("hex")}\n`);
    }
  }

  // gh answers for the Desktop files. Run 1 is a pull_request run of the release tree and run 2 built another tree, so
  // only run 3 may be downloaded. $HOME/release-assets holds the complete files of the GitHub Release and
  // $HOME/release-open the unfinished uploads. Every call must name the repository of the release remote.
  const releaseGhDesktop = `
if [[ -n "$GH_REPO" || "$GH_HOST" != github.com ]]; then echo 'AMBIENT_GH_REPOSITORY' >&2; exit 1; fi
if [[ "$1 $2 $5 $7" == "release view owner/repo assets" ]]; then
  { for file in "$HOME/release-assets/"*; do
      [[ ! -f "$file" ]] || echo "{\\"name\\":\\"$(basename "$file")\\",\\"state\\":\\"uploaded\\",\\"digest\\":\\"sha256:$(shasum -a 256 "$file" | cut -d' ' -f1)\\"}"
    done
    for file in "$HOME/release-open/"*; do
      [[ ! -f "$file" ]] || echo "{\\"name\\":\\"$(basename "$file")\\",\\"state\\":\\"starter\\",\\"digest\\":null}"
    done; } | jq -rs "{assets: .} | $9"
  exit
fi`;
  const releaseGhDesktopCases = `
  "api repos/owner/repo/actions/workflows/desktop.yml/runs?"*)
    runs='{"workflow_runs":[{"id":1,"event":"pull_request","head_commit":{"tree_id":"'$DESKTOP_TREE'"}},{"id":2,"event":"push","head_commit":{"tree_id":"other"}}'
    [[ -n "$NO_DESKTOP_RUN" ]] || runs+=',{"id":3,"event":"workflow_dispatch","head_commit":{"tree_id":"'$DESKTOP_TREE'"}}'
    jq -r "$4" <<<"$runs]}" ;;
  "run download") [[ "$3 $5" == "3 owner/repo" ]] || exit 1; mkdir -p "$7"; cp -R "$HOME/desktop-build/." "$7" ;;
`;

  function createOwnerContractFixture(dir: string, ownedPaths: string[], slot: number) {
    // Every independent scenario owns a distinct version/worktree namespace.
    const patch = process.pid * 10 + slot;
    const planVersion = `1.2.${patch}`;
    const worktree = `/tmp/repo-harness-wt-release-${planVersion}`;
    const otherVersion = `1.4.${patch}`;
    const otherWorktree = `/tmp/repo-harness-wt-release-${otherVersion}`;
    const guardVersion = `1.9.${patch}`;
    const guardWorktree = `/tmp/repo-harness-wt-release-${guardVersion}`;
    // check tagged reads the Desktop manifest next to that path.
    const firstVersion = `1.0.${patch}`;
    const amendedVersion = `1.8.${patch}`;
    const repo = join(dir, "repo");
    const gitBin = writeReleaseFixtureGit(dir, `
[[ -n "$FAIL_TAGS" && "$1 $2" == "ls-remote --tags" ]] && exit 128
[[ -n "$FAIL_TAG_PARSE" && "$1 $4" == "rev-parse refs/tags/"* ]] && exit 128
`);
    const git = (...args: string[]) => {
      const result = spawnSync(gitBin, args, { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" } });
      expect(result.status, `fixture git ${args.join(" ")}: ${result.error?.message ?? result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const addWorktree = (wtPath: string, sha: string) => {
      for (const path of [wtPath, `${wtPath}.desktop`]) expectAbsent(path);
      git("worktree", "add", "-q", "--detach", wtPath, sha);
      ownedPaths.push(wtPath, `${wtPath}.desktop`);
    };
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "docs"));
    mkdirSync(join(repo, ".archcontext"));
    writeFileSync(join(repo, ".archcontext/manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
    copyFileSync(join(ROOT, "scripts/release-owner-steps.sh"), join(repo, "scripts/release-owner-steps.sh"));
    const release = (version: string, section = true) => {
      writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "${version}",\n  "repository": { "url": "git+https://github.com/owner/repo.git" }\n}\n`);
      writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${section ? version : "0.0.2"}] - 2026-11-09\n\nRelease ${version}.\n\n### Upgrade\n\nRun step ${version}.\n\n### Changed\n\n- Change.\n\n## [0.0.1]\n\nOld.\n`);
      git("add", "-A");
      git("commit", "-qm", `release ${version}`);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    const first = release(firstVersion);
    const second = release("1.1.0");
    git("init", "-q", "--bare", join(dir, "remote.git"));
    git("remote", "add", "origin", releaseFetchUrl);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    git("tag", "-a", `v${firstVersion}`, first, "-m", `v${firstVersion}`);
    git("push", "-q", "origin", `v${firstVersion}`);
    git("tag", "-a", "v1.1.0", first, "-m", "v1.1.0");
    git("push", "-q", "origin", "v1.1.0");
    // The real npm config loader runs with the script's env; it needs no network.
    const realNpm = Bun.which("npm")!;
    writeFileSync(join(dir, "bin/npm"), `#!/bin/bash\n[[ -f \"$npm_config_userconfig\" && ! -s \"$npm_config_userconfig\" && -f \"$npm_config_globalconfig\" && ! -s \"$npm_config_globalconfig\" && \"$npm_config_globalconfig\" != \"$npm_config_userconfig\" ]] && echo \"$npm_config_userconfig\" >> \"$HOME/npm-config\"\n${realNpm} config get registry >/dev/null && echo loaded >> \"$HOME/npm-loader\"\n[[ \"$NPM_VIEW\" == published ]] && exit 0\n[[ \"$NPM_VIEW\" == third ]] && { n=$(( $(cat \"$HOME/npm-polls\" 2>/dev/null || echo 0) + 1 )); echo $n > \"$HOME/npm-polls\"; (( n >= 3 )) && { echo \"$2\" | sed 's/.*@//'; exit 0; }; }\n[[ \"$NPM_VIEW\" == error ]] && { echo 'npm error code ETIMEDOUT' >&2; exit 1; }\necho 'npm error code E404 not in this registry' >&2\nexit 1\n`, { mode: 0o755 });
    writeFileSync(join(dir, "bin/gh"), `#!/bin/bash${releaseGhDesktop}\ncase "$1 $2" in\n  "api repos/owner/repo") echo 42 ;;${releaseGhDesktopCases}\n  "release view") case "$RELEASE_STATE" in missing) exit 1 ;; draft) d=true p=false ;; prerelease) d=false p=true ;; *) d=false p=false ;; esac; echo "{\\"tagName\\":\\"$3\\",\\"isDraft\\":$d,\\"isPrerelease\\":$p}" ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
    const runIn = (cwd: string, args: string[], env: Record<string, string> = {}) => {
      const started = performance.now();
      const result = spawnSync("bash", ["scripts/release-owner-steps.sh", ...args], {
        cwd, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", PATH: `${join(dir, "bin")}:${process.env.PATH}`, ...env },
      });
      if (result.error || result.status === null) {
        throw new Error(`fixture release-owner ${args.join(" ")} did not exit (${Math.round(performance.now() - started)}ms): ${result.error?.message ?? result.signal ?? "unknown"}\n${result.stderr}`);
      }
      return result;
    };
    const run = (...args: string[]) => runIn(repo, args);

    const third = release(planVersion);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    const prepareDesktop = (version: string, sha: string, env: Record<string, string> = {}) =>
      runIn(repo, ["desktop", version, sha], { DESKTOP_TREE: git("rev-parse", `${sha}^{tree}`), ...env });
    const prepareTagged = (version: string, sha: string) => {
      const path = `/tmp/repo-harness-wt-release-${version}.desktop`;
      expectAbsent(path);
      ownedPaths.push(path);
      expect(prepareDesktop(version, sha).status).toBe(0);
      return path;
    };
    writeDesktopArchives(join(dir, "desktop-build"), true);
    return { dir, repo, patch, planVersion, worktree, otherVersion, otherWorktree, guardVersion, guardWorktree,
      firstVersion, amendedVersion, first, second, third, git, addWorktree, release, runIn, run, prepareDesktop, prepareTagged };
  }

  function withOwnerContractFixture(slot: number, check: (fixture: ReturnType<typeof createOwnerContractFixture>) => void) {
    const dir = mkdtempSync(join(tmpdir(), "release-owner-"));
    // Cleanup removes only owned paths that were absent before this scenario.
    const ownedPaths: string[] = [];
    try { check(createOwnerContractFixture(dir, ownedPaths, slot)); }
    finally {
      for (const path of ownedPaths) rmSync(path, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("release owner plan binds the command list and reads only scratch npm configuration (#2006)", () => withOwnerContractFixture(1, ({ dir, repo, planVersion, worktree, third, git, run, runIn }) => {
    const writerState = join(dir, "writer-state");
    const plan = runIn(repo, ["plan", planVersion], { ARCHCONTEXT_STATE_DIR: writerState });
    expect(plan.status).toBe(0);
    expect(existsSync(writerState)).toBe(false);
    expect(existsSync(worktree)).toBe(false);
    expect(plan.stderr).toBe("");
    expect(plan.stdout).toContain(`Release GO: repo-harness ${planVersion} at ${third}`);
    expect(plan.stdout).toContain(`1. git fetch origin && RELEASE_REMOTE=origin bash ${realpathSync(repo)}/scripts/release-owner-steps.sh desktop ${planVersion} ${third} && git worktree add --detach ${worktree} ${third}`);
    expect(plan.stdout).toContain(`2. RELEASE_REMOTE=origin bash ${realpathSync(repo)}/scripts/release-owner-steps.sh guard ${planVersion} ${third} && npm publish --auth-type=web`);
    expect(plan.stdout).toContain(`Skip if repo-harness@${planVersion} is already on npm.`);
    expect(plan.stdout).toContain(`cd ${worktree} && bun install --frozen-lockfile\n`);
    expect(plan.stdout).toContain("mark a step when its command exits 0. A marked step is done and never runs again. An unmarked step is unknown in a continued run.");
    expect(plan.stdout).toContain("Settle npm first: a continued run first runs bash scripts/release-owner-steps.sh wait <package> <version> for each package whose publish step has no mark, and only then reads the states of steps 1 and 2.");
    expect(plan.stdout).toContain(`Done state: a package of ${planVersion} is on npm. Step 1 passed on ${third} before the first publish, so a continued run skips it and runs only: cd ${worktree}`);
    expect(plan.stdout).toContain(`3. bash scripts/release-owner-steps.sh wait repo-harness ${planVersion} && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh check published ${planVersion}`);
    expect(plan.stdout).toContain(`4. RELEASE_REMOTE=origin bash ${realpathSync(repo)}/scripts/release-owner-steps.sh tag ${planVersion} ${third}`);
    expect(plan.stdout).toContain(`5. RELEASE_REMOTE=origin bash ${realpathSync(repo)}/scripts/release-owner-steps.sh release ${planVersion} ${third}\n`);
    expect(plan.stdout).toContain(`6. RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh check tagged ${planVersion} ${third}`);
    // #3830: release prep records managed values from the prepared commit, so plan omits any post-tag record PR step.
    expect(plan.stdout).not.toContain("check-released-managed-values.ts --write");
    expect(plan.stdout).toContain("Post-release steps after step 6 passes:");
    expect(plan.stdout).toContain(`7. cd ${worktree} && REPO_HARNESS_VERSION=${planVersion} sh install.sh && rh update --version ${planVersion}`);
    expect(plan.stdout).toContain(`Run step ${planVersion}.`);
    expect(plan.stdout).not.toContain("rh seats argv orchestrator");
    // Each npm call saw an empty scratch npmrc outside HOME, never the owner's.
    const npmConfigs = readFileSync(join(dir, "npm-config"), "utf8").trim().split("\n");
    expect(npmConfigs).toHaveLength(1);
    expect(readFileSync(join(dir, "npm-loader"), "utf8")).toBe("loaded\n");
    for (const config of npmConfigs) expect(config.startsWith(dir)).toBe(false);
    const planRefusals: Array<[Record<string, string>, string]> = [
      [{ FAIL_TAGS: "1" }, "git ls-remote --tags origin failed"],
      [{ FAIL_TAG_PARSE: "1" }, `git rev-parse of tag v${planVersion} failed`],
      [{ NPM_VIEW: "published" }, `repo-harness@${planVersion} is already on npm`],
      [{ NPM_VIEW: "error" }, `unable to prove repo-harness@${planVersion} is unpublished`],
    ];
    for (const [env, message] of planRefusals) expect(runIn(repo, ["plan", planVersion], env).stderr).toContain(message);
    git("tag", `v${planVersion}`, third);
    expect(run("plan", planVersion).stderr).toContain(`tag v${planVersion} already exists in this repository`);
    git("tag", "-d", `v${planVersion}`);
    expect(runIn(repo, ["plan", planVersion], { RELEASE_REMOTE: "missing" }).stderr).toContain("git ls-remote missing refs/heads/main failed");

  }));

  test("release owner guard binds artifacts, worktree and repository identity (#2006)", () => withOwnerContractFixture(2, ({ dir, repo, patch, planVersion, worktree, otherVersion, otherWorktree, firstVersion, first, second, third, git, addWorktree, run, runIn, prepareDesktop }) => {
    addWorktree(worktree, third);
    addWorktree(otherWorktree, third);
    expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain(`the Desktop archives are missing: ${worktree}.desktop does not exist`);
    const desktopDir = `${worktree}.desktop`;
    // Archives without the manifest of a download are not evidence.
    writeDesktopArchives(join(desktopDir, "files"));
    expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain(`${desktopDir} has no manifest`);
    rmSync(desktopDir, { recursive: true });
    // The release remote selects the repository, not the environment of gh.
    expect(prepareDesktop(planVersion, third, { GH_REPO: "fork/repo", GH_HOST: "example.invalid" }).stderr).toBe("");
    expect(readFileSync(join(desktopDir, "manifest"), "utf8")).toStartWith(`repository owner/repo\ntree ${git("rev-parse", `${third}^{tree}`)}\nrun 3\nsha256:`);
    expect(runIn(worktree, ["guard", planVersion, third]).status).toBe(0);
    expect(prepareDesktop(planVersion, third, { NO_DESKTOP_RUN: "1" }).status).toBe(0);
    const windowsArchive = join(desktopDir, "files", desktopArchives[3]!);
    const windowsBytes = readFileSync(windowsArchive);
    const windowsSidecar = readFileSync(`${windowsArchive}.sha256`, "utf8");
    const guardFiles = (message: string) => expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain(message);
    writeFileSync(`${windowsArchive}.sha256`, `${windowsSidecar}\n`);
    guardFiles(`${desktopArchives[3]}.sha256 holds no lowercase SHA-256 digest`);
    writeFileSync(`${windowsArchive}.sha256`, windowsSidecar);
    writeFileSync(windowsArchive, "changed");
    guardFiles(`${desktopArchives[3]} has the digest`);
    // An archive of another build with its own matching .sha256 file.
    writeFileSync(`${windowsArchive}.sha256`, `${new Bun.CryptoHasher("sha256").update("changed").digest("hex")}\n`);
    guardFiles("differ from the downloaded build");
    writeFileSync(`${windowsArchive}.sha256`, windowsSidecar);
    rmSync(windowsArchive);
    guardFiles(`has no regular file ${desktopArchives[3]}`);
    symlinkSync(join(dir, "desktop-build", `artifact-${desktopArchives[3]}`, desktopArchives[3]!), windowsArchive);
    guardFiles(`has no regular file ${desktopArchives[3]}`);
    rmSync(windowsArchive);
    writeFileSync(windowsArchive, windowsBytes);
    writeFileSync(join(desktopDir, "files/extra"), "");
    guardFiles("holds other files than the 4 archives");
    rmSync(join(desktopDir, "files/extra"));
    expect(runIn(worktree, ["guard", planVersion, third]).status).toBe(0);
    // The files and the publish must come from the repository that package.json names, never from a fork.
    cpSync(join(dir, "remote.git"), join(dir, "fork.git"), { recursive: true });
    git("remote", "add", "fork", releaseForkUrl);
    git("fetch", "-q", "fork");
    for (const [cwd, args] of [
      [repo, ["plan", planVersion]],
      [repo, ["desktop", planVersion, third]],
      [worktree, ["guard", planVersion, third]],
      [repo, ["release", firstVersion, first]],
      [repo, ["check", "tagged", firstVersion, first]],
    ] as [string, string[]][]) {
      const forked = runIn(cwd, args, { RELEASE_REMOTE: "fork" });
      expect(forked.status).toBe(1);
      expect(forked.stderr).toContain("fork is not github.com/owner/repo, the repository in package.json");
    }
    git("remote", "remove", "fork");
    const guardRefusals: Array<[string, string[], string]> = [
      [repo, [planVersion, third], "the checkout is"],
      [repo, [`9.${patch}.0`, third], `/tmp/repo-harness-wt-release-9.${patch}.0 does not exist`],
      [worktree, [planVersion, second], `HEAD is ${third}, not the release commit ${second}`],
      [otherWorktree, [otherVersion, third], `package.json has version ${planVersion}, not ${otherVersion}`],
    ];
    for (const [cwd, args, message] of guardRefusals) expect(runIn(cwd, ["guard", ...args]).stderr).toContain(message);
    writeFileSync(join(worktree, "dirty"), "");
    expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain("the checkout has changes");
    writeFileSync(spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: worktree, encoding: "utf8" }).stdout.trim(), "broken");
    expect(runIn(worktree, ["guard", planVersion, third]).stderr).toContain("git status failed");
    expect(run("notes", firstVersion).stdout).toBe(`\nRelease ${firstVersion}.\n\n### Upgrade\n\nRun step ${firstVersion}.\n\n### Changed\n\n- Change.\n`);
    expect(run("plan", firstVersion).stderr).toContain(`tag v${firstVersion} already exists on origin`);

  }));

  test("release owner tag readback binds GitHub Release assets and exact commit (#2006)", () => withOwnerContractFixture(3, ({ dir, firstVersion, first, second, planVersion, third, run, runIn, repo, prepareTagged }) => {
    const checkFirst = () => run("check", "tagged", firstVersion, first);
    expect(checkFirst().stderr).toContain("the Desktop archives are missing");
    const firstManifest = join(prepareTagged(firstVersion, first), "manifest");
    const releaseDiffers = `the files of the GitHub Release v${firstVersion} differ from the Desktop build`;
    expect(checkFirst().stderr).toContain(releaseDiffers);
    const released = join(dir, "release-assets");
    writeDesktopArchives(released);
    expect(checkFirst().stdout).toContain(`[release-owner] OK: step 6. Tag v${firstVersion} and its GitHub Release are at ${first}`);
    // An unknown file, and an archive of another build with its own matching .sha256 file.
    writeFileSync(join(released, "extra"), "");
    expect(checkFirst().stderr).toContain(releaseDiffers);
    rmSync(join(released, "extra"));
    writeFileSync(join(released, desktopArchives[0]!), "changed");
    writeFileSync(join(released, `${desktopArchives[0]}.sha256`), `${new Bun.CryptoHasher("sha256").update("changed").digest("hex")}\n`);
    expect(checkFirst().stderr).toContain(releaseDiffers);
    writeDesktopArchives(released);
    const manifest = readFileSync(firstManifest, "utf8");
    writeFileSync(firstManifest, manifest.replace("run 3\n", "wrong\n"));
    expect(checkFirst().stderr).toContain("names no Desktop run");
    writeFileSync(firstManifest, manifest);
    const missingShaTag = run("check", "tagged", firstVersion);
    expect(missingShaTag.status).toBe(2);
    expect(missingShaTag.stderr).toContain("check tagged <version> <sha>");
    const wrongTag = run("check", "tagged", "1.1.0", second);
    expect(wrongTag.status).toBe(1);
    expect(wrongTag.stderr).toContain(`tag v1.1.0 is at ${first}, not at the release commit ${second}`);
    expect(run("check", "tagged", planVersion, third).stderr).toContain(`tag v${planVersion} is not on origin`);
    for (const [state, message] of [["missing", "is missing"], ["draft", "is a draft"], ["prerelease", "is a prerelease"]]) {
      expect(runIn(repo, ["check", "tagged", firstVersion, first], { RELEASE_STATE: state }).stderr).toContain(`GitHub Release v${firstVersion} ${message}`);
    }

  }));

  test("release owner amendments retain the exact release identity and allow post-tag history (#3830)", () => withOwnerContractFixture(4, ({ dir, repo, third, first, amendedVersion, git, release, run, prepareTagged }) => {
    release("1.3.0", false);
    git("push", "-q", "origin", "main");
    git("update-ref", "refs/remotes/origin/main", third);
    const stale = run("plan", "1.3.0");
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("Run git fetch origin first");
    git("fetch", "-q", "origin");
    expect(run("plan", "1.3.0").stderr).toContain("has no [1.3.0] section");
    release("1.5.0");
    git("rm", "-q", "--cached", "scripts/release-owner-steps.sh");
    git("commit", "-q", "--amend", "-m", "release 1.5.0 without the owner steps");
    git("push", "-q", "-f", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("plan", "1.5.0").stderr).toContain("has no scripts/release-owner-steps.sh");
    // A release section ends at the next heading: an [Unreleased] section before it and a longer version after it stay out.
    writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "1.7.0",\n  "repository": { "url": "git+https://github.com/owner/repo.git" }\n}\n`);
    writeFileSync(join(repo, "docs/CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- Not yet.\n\n## [1.7.0] - 2026-11-12\n\n- Seven.\n\n## [1.7.00]\n\n- Later patch.\n");
    git("commit", "-qam", "release 1.7.0");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("notes", "1.7.0").stdout).toBe("\n- Seven.\n");
    // #3830: unrelated checklist or prior-section edits do not hijack 1.8.0; amending -repo-harness-1.8.0.md or ## [1.8.0]
    // updates plan/notes without stamp reset, stale tags fail closed, and step 6 check tagged <version> <sha> survives post-tag filing.
    const prep180 = release(amendedVersion);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/feature.ts"), "export const feature = 1;\n");
    git("add", "src/feature.ts");
    git("commit", "-qm", "feature after initial prep");
    mkdirSync(join(repo, "deploy/release-checklists"), { recursive: true });
    writeFileSync(join(repo, "deploy/release-checklists/261112-repo-harness-1.7.0.md"), "# 1.7.0\n\nUnrelated checklist update.\n");
    git("add", "deploy/release-checklists/261112-repo-harness-1.7.0.md");
    git("commit", "-qm", "unrelated checklist update");
    writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${amendedVersion}] - 2026-11-09\n\nRelease ${amendedVersion}.\n\n### Upgrade\n\nRun step ${amendedVersion}.\n\n### Changed\n\n- Change.\n\n## [0.0.1]\n\nOld unrelated edit.\n`);
    git("commit", "-qam", "unrelated changelog section edit");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("plan", amendedVersion).stdout).toContain(`Release GO: repo-harness ${amendedVersion} at ${prep180}`);

    writeFileSync(join(repo, `deploy/release-checklists/261113-repo-harness-${amendedVersion}.md`), `# ${amendedVersion}\n\nUnpublished checklist amendment.\n`);
    git("add", `deploy/release-checklists/261113-repo-harness-${amendedVersion}.md`);
    git("commit", "-qm", `amend ${amendedVersion} checklist without stamp reset`);
    const checklistAmendSha = git("rev-parse", "HEAD");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("plan", amendedVersion).stdout).toContain(`Release GO: repo-harness ${amendedVersion} at ${checklistAmendSha}`);

    writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${amendedVersion}](https://example.invalid/releases/v${amendedVersion}) - 2026-11-13\n\nAmended ${amendedVersion}.\n\n### Upgrade\n\nRun step ${amendedVersion} amended.\n\n### Changed\n\n- Amended.\n\n## [1.7.0]\n\nOld.\n`);
    git("commit", "-qam", `amend ${amendedVersion} notes with linked heading without stamp reset`);
    const amendedSha = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\r\n\r\n## [${amendedVersion}](https://example.invalid/releases/v${amendedVersion}) - 2026-11-13\r\n\r\nAmended ${amendedVersion}.\r\n\r\n### Upgrade\r\n\r\nRun step ${amendedVersion} amended.\r\n\r\n### Changed\r\n\r\n- Amended.\r\n\r\n\r\n## [1.7.0]\r\n\r\nOld.\r\n`);
    git("commit", "-qam", "crlf and trailing blank line normalization only");
    const crlfSha = git("rev-parse", "HEAD");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    const amendedPlan = run("plan", amendedVersion);
    expect(amendedPlan.status).toBe(0);
    expect(amendedPlan.stdout).toContain(`Release GO: repo-harness ${amendedVersion} at ${amendedSha}`);
    expect(amendedPlan.stdout).toContain(`/scripts/release-owner-steps.sh release ${amendedVersion} ${amendedSha}\n`);
    expect(amendedPlan.stdout).toContain(`6. RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh check tagged ${amendedVersion} ${amendedSha}`);
    expect(run("notes", amendedVersion).stdout).toContain("- Amended.");
    expect(run("notes", amendedVersion, amendedSha).stdout).toContain("- Amended.");
    expect(run("notes", amendedVersion, crlfSha).stdout).not.toContain("\r");
    expect(run("notes", amendedVersion, crlfSha).stdout).toBe(run("notes", amendedVersion, amendedSha).stdout);
    expect(run("notes", amendedVersion, prep180).stdout).toContain("- Change.");
    expect(run("notes", amendedVersion, first).stderr).toContain(`package.json at ${first} is not version ${amendedVersion}`);
    git("tag", "-a", `v${amendedVersion}`, prep180, "-m", `v${amendedVersion} accidental stale tag`);
    git("push", "-q", "origin", `v${amendedVersion}`);
    const wrongExplicitTag = run("check", "tagged", amendedVersion, amendedSha);
    expect(wrongExplicitTag.status).toBe(1);
    expect(wrongExplicitTag.stderr).toContain(`tag v${amendedVersion} is at ${prep180}, not at the release commit ${amendedSha}`);
    git("tag", "-fa", `v${amendedVersion}`, amendedSha, "-m", `v${amendedVersion}`);
    git("push", "-qf", "origin", `v${amendedVersion}`);
    prepareTagged(amendedVersion, amendedSha);
    writeDesktopArchives(join(dir, "release-assets"));
    writeFileSync(join(repo, "src/after.ts"), "export const after = 1;\n");
    git("add", "src/after.ts");
    git("commit", "-qm", "feature after tag");
    writeFileSync(join(repo, "package.json"), `{\n  "name": "repo-harness",\n  "version": "${amendedVersion}",\n  "description": "dep bump",\n  "repository": { "url": "git+https://github.com/owner/repo.git" }\n}\n`);
    git("commit", "-qam", "non-version package.json edit after tag");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("check", "tagged", amendedVersion, amendedSha).stdout).toContain(`Tag v${amendedVersion} and its GitHub Release are at ${amendedSha}`);
    writeFileSync(join(repo, `deploy/release-checklists/261113-repo-harness-${amendedVersion}.md`), `# ${amendedVersion}\n\nPost-tag checklist update.\n`);
    git("add", `deploy/release-checklists/261113-repo-harness-${amendedVersion}.md`);
    git("commit", "-qm", "post-tag checklist update");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(run("check", "tagged", amendedVersion, amendedSha).stdout).toContain(`Tag v${amendedVersion} and its GitHub Release are at ${amendedSha}`);
    expect(run("notes", amendedVersion).stdout).toContain("- Amended.");
    expect(run("check", "tagged", amendedVersion, first).stderr).toContain(`package.json at ${first} is not version ${amendedVersion}`);
    git("update-ref", "refs/remotes/origin/main", amendedSha);
    expect(run("check", "tagged", amendedVersion, amendedSha).stderr).toContain("Run git fetch origin first");
    git("fetch", "-q", "origin");

  }));

  test("release owner guard refuses superseded saved SHA and wait checks registry readback (#3830)", () => withOwnerContractFixture(5, ({ dir, repo, guardVersion, guardWorktree, git, release, addWorktree, prepareDesktop, runIn }) => {
    // #3830 P1 superseded-release-plan: guard refuses a superseded saved SHA before package is on npm.
    const prepGuard = release(guardVersion);
    addWorktree(guardWorktree, prepGuard);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    expect(prepareDesktop(guardVersion, prepGuard).status).toBe(0);
    expect(runIn(guardWorktree, ["guard", guardVersion, prepGuard]).status).toBe(0);
    writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${guardVersion}] - 2026-11-14\n\nAmended guard.\n\n### Upgrade\n\nRun step ${guardVersion}.\n\n### Changed\n\n- Amended.\n`);
    git("commit", "-qam", "amend guard release notes");
    const amendedGuard = git("rev-parse", "HEAD");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    const supersededGuard = runIn(guardWorktree, ["guard", guardVersion, prepGuard]);
    expect(supersededGuard.status).toBe(1);
    // The archives of the superseded commit do not serve the amended release.
    expect(prepareDesktop(guardVersion, amendedGuard).stderr).toContain("holds the archives of another commit or repository");
    expect(supersededGuard.stderr).toContain(`saved release commit ${prepGuard} is superseded by ${amendedGuard} on origin/main`);
    // The wait polls npm until it shows the version; one that never shows fails with the package name.
    const waitEnv = { RELEASE_WAIT_INTERVAL: "0", RELEASE_WAIT_POLLS: "5" };
    const shown = runIn(repo, ["wait", "repo-harness", "9.9.9"], { ...waitEnv, NPM_VIEW: "third" });
    expect(shown.status).toBe(0);
    expect(readFileSync(join(dir, "npm-polls"), "utf8").trim()).toBe("3");
    const never = runIn(repo, ["wait", "repo-harness", "9.9.9"], waitEnv);
    expect(never.status).toBe(1);
    expect(never.stderr).toContain("npm does not show repo-harness@9.9.9 after 0 s. Run this step again later; do not publish again.");
  }));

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
      runPrintedPublishStep: () => ReleaseRunResult;
      readPrintedStep: (step: number) => string;
      runShellCommand: (command: string, env?: Record<string, string>, cwd?: string) => ReleaseRunResult;
      readCalls: () => string[];
    }) => void,
    pinnedScript?: string,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "release-owner-run-"));
    const nonce = basename(dir).replace(/[^A-Za-z0-9]/g, "");
    const version = `2.${slot}.${process.pid}-${nonce}`;
    const worktree = `/tmp/repo-harness-wt-release-${version}`;
    const repo = join(dir, "repo");
    for (const path of [worktree, `${worktree}.desktop`]) expectAbsent(path);
    try {
      const calls = join(dir, "calls");
      writeFileSync(calls, "");
      const gitBin = writeReleaseFixtureGit(
        dir,
        '[[ -n "$FAIL_PUSH" && "$1" == "push" ]] && { echo "SIMULATED_PUSH_FAIL" >&2; exit 1; }',
      );
      const git = (...args: string[]) => {
        const result = spawnSync(gitBin, args, { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" } });
        expect(result.status).toBe(0);
        return result.stdout.trim();
      };
      mkdirSync(join(repo, "scripts"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      mkdirSync(join(repo, ".archcontext"));
      writeFileSync(join(repo, ".archcontext/manifest.yaml"), "schemaVersion: archcontext.manifest/v1\n");
      const releaseScript = "scripts/release-owner-steps.sh";
      writeFileSync(join(repo, releaseScript), pinnedScript ?? read(releaseScript));
      writeFileSync(
        join(repo, "scripts/check-release-published.sh"),
        "#!/bin/bash\necho \"check-release-published $*\" >> \"$CALLS\"\nif [[ \"${FAIL_STEP:-}\" == check-published ]]; then echo 'FAIL_CHECK_PUBLISHED_OUTPUT' >&2; exit 1; fi\nexit 0\n",
        { mode: 0o755 },
      );
      const commitVersion = (ver: string) => {
        writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo-harness", version: ver, repository: { url: "git+https://github.com/owner/repo.git" } }, null, 2) + "\n");
        writeFileSync(join(repo, "docs/CHANGELOG.md"), `# Changelog\n\n## [${ver}] - 2026-12-03\n\nRelease ${ver}.\n\n### Upgrade\n\nRun step ${ver}.\n\n## [0.0.1]\n\nOld.\n`);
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
      git("remote", "add", "origin", releaseFetchUrl);
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      if (pinnedScript !== undefined) {
        copyFileSync(join(ROOT, releaseScript), join(repo, releaseScript));
        git("add", releaseScript);
        git("commit", "-qm", "update release launcher after release prep");
      }

      writeDesktopArchives(join(dir, "desktop-build"), true);
      const realBun = Bun.which("bun")!;
      writeFileSync(
        join(dir, "bin/bun"),
        `#!/bin/bash\ncase "$1" in\n  install)\n    echo "bun $*" >> "$CALLS"\n    if [[ -n "\${DIRTY_ON_INSTALL:-}" ]]; then touch dirty-from-install; fi\n    [[ "$2" == --frozen-lockfile ]]\n    ;;\n  -e) exec "${realBun}" "$@" ;;\n  *) echo "unexpected bun $*" >> "$CALLS"; exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "bin/npm"),
        `#!/bin/bash\nif [[ "\${1:-}" == view ]]; then\n  if [[ ! -f "\${npm_config_userconfig:-}" || -s "\${npm_config_userconfig:-}" ]]; then echo 'VIEW_NOT_ISOLATED' >&2; exit 1; fi\n  if [[ -f "$HOME/published" ]] && grep -Fxq "$2" "$HOME/published"; then echo "\${2##*@}"; exit 0; fi\n  echo 'npm error code E404 not in this registry' >&2; exit 1\nfi\nif [[ "\${1:-}" == publish ]]; then\n  pkg="$(grep -o '"name": "[^"]*"' package.json | cut -d'"' -f4)"\n  if [[ -n "\${EXPECTED_CALLER_NPMRC:-}" && "\${npm_config_userconfig:-}" != "$EXPECTED_CALLER_NPMRC" ]]; then echo 'CALLER_NPMRC_NOT_RESTORED' >&2; exit 1; fi\n  if [[ -z "\${EXPECTED_CALLER_NPMRC:-}" && -n "\${npm_config_userconfig:-}" ]]; then echo 'SCRATCH_NPMRC_LEAKED_TO_PUBLISH' >&2; exit 1; fi\n  echo "npm publish \${pkg} $* RELEASE_CONSOLE_PUBLISHED=\${RELEASE_CONSOLE_PUBLISHED:-}" >> "$CALLS"\n  if [[ "\${FAIL_STEP:-}" == "publish-\${pkg}" ]]; then echo "SIMULATED_PUBLISH_FAIL_\${pkg}" >&2; exit 1; fi\n  echo "\${pkg}@${version}" >> "$HOME/published"\n  exit 0\nfi\nexit 1\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "bin/gh"),
        `#!/bin/bash${releaseGhDesktop}\ncase "$1 $2" in\n  "api repos/owner/repo") echo 42 ;;${releaseGhDesktopCases}\n  "release create")\n    echo "gh $*" >> "$CALLS"\n    prev=""\n    for arg in "$@"; do\n      if [[ "$prev" == --notes-file ]]; then cp "$arg" "$HOME/release-notes.txt"; fi\n      prev="$arg"\n    done\n    if [[ "\${FAIL_STEP:-}" == gh-release ]]; then echo 'SIMULATED_GH_RELEASE_FAIL' >&2; exit 1; fi\n    echo true >"$HOME/release-draft"\n    ;;\n  "release upload")\n    name="$(basename "$4")"; echo "gh release upload $name" >> "$CALLS"\n    mkdir -p "$HOME/release-assets" "$HOME/release-open"\n    # An earlier upload of the name ends between the list and this upload.\n    [[ "\${RACE_UPLOAD:-}" != "$name" ]] || cp "$4" "$HOME/release-assets/"\n    # gh deletes the old file before it uploads with --clobber.\n    if [[ "$*" == *--clobber* ]]; then echo "gh deleted $name" >> "$CALLS"; rm -f "$HOME/release-assets/$name" "$HOME/release-open/$name"; fi\n    if [[ -f "$HOME/release-open/$name" || -f "$HOME/release-assets/$name" ]]; then echo 'asset under the same name already exists' >&2; exit 1; fi\n    if [[ "\${FAIL_UPLOAD:-}" == "$name" ]]; then echo 'SIMULATED_UPLOAD_FAIL' >&2; exit 1; fi\n    cp "$4" "$HOME/release-assets/"\n    ;;\n  "release edit") echo "gh $*" >> "$CALLS"; echo false >"$HOME/release-draft" ;;\n  "release view")\n    [[ -f "$HOME/release-draft" ]] || { echo 'release not found' >&2; exit 1; }\n    jq -n --arg tag "$3" --arg name "\${RELEASE_NAME:-repo-harness \${3#v}}" --rawfile body "$HOME/release-notes.txt" --argjson draft "$(<"$HOME/release-draft")" '{tagName: $tag, name: $name, body: $body, isDraft: $draft, isPrerelease: (env.PRERELEASE == "1")}'\n    ;;\n  *) exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );

      const baseEnv = (env: Record<string, string> = {}) => {
        const childEnv: Record<string, string | undefined> = {
          ...process.env,
          HOME: dir,
          GIT_CONFIG_GLOBAL: "/dev/null",
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          CALLS: calls,
          DESKTOP_TREE: git("rev-parse", `${sha}^{tree}`),
          ARCHCONTEXT_STATE_DIR: join(dir, "writer-state"),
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
      const readPrintedStep = (step: number): string => {
        const env = baseEnv();
        const plan = spawnSync("bash", [releaseScript, "plan", version], { cwd: repo, encoding: "utf8", env });
        expect(plan.status).toBe(0);
        const command = new RegExp(`^${step}\\. (.+)$`, "m").exec(plan.stdout)?.[1];
        if (!command) throw new Error(`Release plan has no step ${step}`);
        return command;
      };
      const runShellCommand = (command: string, env: Record<string, string> = {}, cwd = repo): ReleaseRunResult =>
        spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env: baseEnv(env) });
      const runPrintedPublishStep = (): ReleaseRunResult => {
        const env = baseEnv();
        const plan = spawnSync("bash", [releaseScript, "plan", version], { cwd: repo, encoding: "utf8", env });
        expect(plan.status).toBe(0);
        const command = /^2\. (.+)$/m.exec(plan.stdout)?.[1];
        if (!command) throw new Error("Release plan has no publish step");
        return spawnSync("bash", ["-c", command], { cwd: worktree, encoding: "utf8", env });
      };
      const readCalls = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);

      fn({ dir, repo, version, sha, priorSha, worktree, calls, git, runReleasePiped, runReleaseFromFile, runReleaseTty, runPrintedPublishStep, readPrintedStep, runShellCommand, readCalls });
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
      rmSync(`${worktree}.desktop`, { recursive: true, force: true });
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
        expect(res.tty).toContain(`Confirm release of repo-harness@${version} at ${sha}? Type 'yes' to continue: `);
        expect(res.stderr).toContain(`release ${version} at ${sha} not confirmed; nothing was published.`);
        expect(readCalls()).toEqual([]);
        expect(existsSync(worktree)).toBe(false);
        expect(git("tag", "-l", `v${version}`)).toBe("");
        expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
      }
    });
  });

  test("release owner run publishes nothing when no Desktop run built the release tree or an archive is damaged", () => {
    withReleaseRunFixture(12, ({ dir, version, worktree, git, runReleaseTty, readCalls }) => {
      const missing = runReleaseTty("yes", { NO_DESKTOP_RUN: "1" });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("gh workflow run desktop.yml --repo owner/repo --ref main");
      writeFileSync(join(dir, "desktop-build", `artifact-${desktopArchives[0]}`, desktopArchives[0]!), "damaged");
      const damaged = runReleaseTty("yes");
      expect(damaged.status).toBe(1);
      expect(damaged.stderr).toContain(`${desktopArchives[0]} has the digest`);
      // Both stop before the local release setup.
      expect(readCalls()).toEqual([]);
      expect(existsSync(worktree)).toBe(false);
      expect(existsSync(`${worktree}.desktop`)).toBe(false);
      expect(git("tag", "-l", `v${version}`)).toBe("");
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
      const dirtyGuard = runReleaseTty("yes", { DIRTY_ON_INSTALL: "1" });
      expect(dirtyGuard.status).toBe(1);
      expect(dirtyGuard.stderr).toContain("the checkout has changes; publish only the release commit.");
      expect(dirtyGuard.stderr).toContain("step failed (guard before repo-harness publish)");
      expect(readCalls()).toEqual(["bun install --frozen-lockfile"]);
      expect(git("tag", "-l", `v${version}`)).toBe("");
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });
  });

  test("release owner run executes all steps in order when confirmed and reuses a clean worktree (#3821)", () => {
    withReleaseRunFixture(3, ({ dir, version, sha, git, runReleaseTty, readCalls }) => {
      const callerNpmrc = join(dir, "caller-npmrc");
      writeFileSync(callerNpmrc, "//registry.npmjs.org/:_authToken=stub\n");
      const res = runReleaseTty("yes", { npm_config_userconfig: callerNpmrc, EXPECTED_CALLER_NPMRC: callerNpmrc });
      expect(res.tty).toContain(`Confirm release of repo-harness@${version} at ${sha}?`);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`Release GO: repo-harness ${version} at ${sha}`);
      expect(res.stdout).toContain(`[release-owner] OK: guard.`);
      expect(res.stdout).toContain(`[release-owner] OK: npm shows repo-harness@${version}.`);
      expect(res.stdout).toContain(`[release-owner] OK: step 3.`);
      expect(res.stdout).toContain(`[release-owner] OK: step 6. Tag v${version} and its GitHub Release are at ${sha}.`);
      const callList = readCalls();
      expect(existsSync(join(dir, "writer-state"))).toBe(false);
      expect(callList.slice(0, 3)).toEqual([
        "bun install --frozen-lockfile",
        `npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=`,
        `check-release-published ${version} --before-tag`,
      ]);
      expect(callList[3]).toContain(`gh release create v${version} --repo owner/repo --draft --verify-tag --title repo-harness ${version} --notes-file `);
      expect(callList.slice(4)).toEqual([
        ...desktopArchives.flatMap((name) => [`gh release upload ${name}`, `gh release upload ${name}.sha256`]),
        `gh release edit v${version} --repo owner/repo --verify-tag --draft=false --latest`,
      ]);
      expect(readFileSync(join(dir, "release-notes.txt"), "utf8")).toContain(`Run step ${version}.`);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
    });

    withReleaseRunFixture(4, ({ version, sha, worktree, git, runReleaseTty, readCalls }) => {
      git("worktree", "add", "-q", "--detach", worktree, sha);
      const res = runReleaseTty("yes");
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`[release-owner] step: reuse worktree ${worktree} at ${sha}`);
      expect(readCalls()).toHaveLength(13);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
    });
  });

  test("the release launcher blocks a fork push URL even when the pinned guard would pass (#4020)", () => {
    withReleaseRunFixture(7, ({ dir, version, sha, worktree, git, runReleaseTty, runPrintedPublishStep, readCalls }) => {
      git("init", "-q", "--bare", join(dir, "fork.git"));
      git("config", "extensions.worktreeConfig", "true");
      git("worktree", "add", "-q", "--detach", worktree, sha);
      git("-C", worktree, "config", "--worktree", "--add", "remote.origin.pushurl", releaseFetchUrl);
      git("-C", worktree, "config", "--worktree", "--add", "remote.origin.pushurl", releaseForkUrl);

      const planned = runPrintedPublishStep();
      expect(planned.stderr).toContain("origin push destination does not match its fetch target.");
      expect(planned.status).toBe(1);
      expect(readCalls()).toEqual([]);

      const result = runReleaseTty("yes");
      expect(result.stderr).toContain("origin push destination does not match its fetch target.");
      expect(result.status).toBe(1);
      expect(readCalls()).toEqual(["bun install --frozen-lockfile"]);
      expect(result.stderr).not.toContain(releaseFetchUrl);
      expect(result.stderr).not.toContain(releaseForkUrl);
      expect(git("tag", "-l", `v${version}`)).toBe("");
    }, "#!/bin/bash\n[[ \"$1\" == guard ]]\n");
  });

  test("the release guard accepts HTTPS fetch and SSH push for the same GitHub repository (#4020)", () => {
    withReleaseRunFixture(8, ({ version, sha, worktree, git, runPrintedPublishStep, runShellCommand, readCalls }) => {
      git("worktree", "add", "-q", "--detach", worktree, sha);
      git("remote", "set-url", "--push", "origin", releaseSshUrl);
      expect(runShellCommand(`bash scripts/release-owner-steps.sh desktop ${version} ${sha}`).status).toBe(0);

      expect(runPrintedPublishStep().status).toBe(0);
      expect(readCalls()).toEqual(["npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED="]);
    });
  });

  test("release owner run stops immediately on mid-pipeline failure and prints failing step output (#3821)", () => {
    withReleaseRunFixture(5, ({ version, git, runReleaseTty, readCalls }) => {
      const failPublish = runReleaseTty("yes", { FAIL_STEP: "publish-repo-harness" });
      expect(failPublish.status).toBe(1);
      expect(failPublish.stderr).toContain("SIMULATED_PUBLISH_FAIL_repo-harness");
      expect(failPublish.stderr).toContain(`step failed (publish repo-harness@${version})`);
      expect(readCalls()).toEqual([
        "bun install --frozen-lockfile",
        "npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=",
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
        "npm publish repo-harness publish --auth-type=web RELEASE_CONSOLE_PUBLISHED=",
        `check-release-published ${version} --before-tag`,
      ]);
      expect(git("tag", "-l", `v${version}`)).toBe("");
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });
  });

  test("release owner step 5 resumes an interrupted draft and publishes only the files of the Desktop build", () => {
    withReleaseRunFixture(13, ({ dir, version, sha, readPrintedStep, runShellCommand, readCalls }) => {
      // plan refuses once the tag exists, so the saved list supplies the later steps.
      const [step4, step5, step6] = [4, 5, 6].map(readPrintedStep) as [string, string, string];
      expect(runShellCommand(`bash scripts/release-owner-steps.sh desktop ${version} ${sha}`).status).toBe(0);
      expect(runShellCommand(step5).stderr).toContain(`tag v${version} on origin is not at the release commit`);
      expect(runShellCommand(step4).status).toBe(0);

      const interrupted = runShellCommand(step5, { FAIL_UPLOAD: desktopArchives[1]! });
      expect(interrupted.status).toBe(1);
      expect(interrupted.stderr).toContain(`the upload of ${desktopArchives[1]} failed. Run this step again`);
      expect(readFileSync(join(dir, "release-draft"), "utf8")).toBe("true\n");

      // A release that this step did not make gets no write at all.
      const before = readCalls();
      const refuse = (message: string, env: Record<string, string> = {}) => {
        const refused = runShellCommand(step5, env);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(message);
        expect(refused.stderr).not.toContain("Other");
        expect(readCalls()).toEqual(before);
        expect(readFileSync(join(dir, "release-draft"), "utf8")).toBe("true\n");
      };
      const notes = join(dir, "release-notes.txt");
      const notesText = readFileSync(notes, "utf8");
      writeFileSync(notes, "Unfinished notes.\n");
      refuse(`the GitHub Release v${version} has other notes`);
      writeFileSync(notes, notesText.replaceAll("\n", "\r\n"));
      refuse(`has another name than 'repo-harness ${version}'`, { RELEASE_NAME: "Other" });
      refuse("has another isPrerelease than 'false'", { PRERELEASE: "1" });
      const uploaded = join(dir, "release-assets", desktopArchives[0]!);
      const bytes = readFileSync(uploaded);
      writeFileSync(uploaded, "other");
      refuse(`has a file ${desktopArchives[0]} that is not of the Desktop build`);
      writeFileSync(uploaded, bytes);
      writeFileSync(join(dir, "release-assets/extra"), "");
      refuse("has a file extra that is not of the Desktop build");
      rmSync(join(dir, "release-assets/extra"));
      const open = join(dir, "release-open", desktopArchives[1]!);
      writeFileSync(open, "");
      refuse(`gh release delete-asset v${version} ${desktopArchives[1]} --repo owner/repo --yes`);
      rmSync(open);

      // An earlier upload can end after the list was read. The finished file counts and is not replaced.
      const resumed = runShellCommand(step5, { RACE_UPLOAD: desktopArchives[1]! });
      expect(resumed.status).toBe(0);
      expect(readFileSync(join(dir, "release-draft"), "utf8")).toBe("false\n");
      const calls = readCalls();
      expect(calls.filter((call) => call.startsWith("gh deleted"))).toEqual([]);
      expect(calls.filter((call) => call.startsWith("gh release create"))).toHaveLength(1);
      expect(calls.filter((call) => call === `gh release upload ${desktopArchives[0]}`)).toHaveLength(1);
      expect(runShellCommand(step5).status).toBe(0);
      expect(readCalls()).toEqual(calls);
      expect(runShellCommand(step6).status).toBe(0);
    });
  });

  test("release owner tag step skips creation and retries only the push when local tag resolves to the bound SHA (#4127)", () => {
    withReleaseRunFixture(9, ({ version, sha, git, readPrintedStep, runShellCommand }) => {
      const step4 = readPrintedStep(4);

      const firstAttempt = runShellCommand(step4, { FAIL_PUSH: "1" });
      expect(firstAttempt.status).toBe(1);
      expect(firstAttempt.stderr).toContain("SIMULATED_PUSH_FAIL");
      expect(git("rev-parse", `refs/tags/v${version}^{commit}`)).toBe(sha);
      const tagObjectSha = git("rev-parse", `refs/tags/v${version}`);
      expect(tagObjectSha).not.toBe(sha);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");

      const replay = runShellCommand(step4);
      expect(replay.status).toBe(0);
      expect(git("rev-parse", `refs/tags/v${version}`)).toBe(tagObjectSha);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe(`${tagObjectSha}\trefs/tags/v${version}`);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
    });
  });

  test("release owner tag step fails closed without pushing when local tag resolves to another SHA (#4127)", () => {
    withReleaseRunFixture(10, ({ version, sha, priorSha, git, readPrintedStep, runShellCommand }) => {
      const step4 = readPrintedStep(4);
      git("tag", "-a", `v${version}`, priorSha, "-m", "wrong release commit");

      const replay = runShellCommand(step4);
      expect(replay.status).toBe(1);
      expect(replay.stderr).toContain(priorSha);
      expect(replay.stderr).toContain(sha);
      expect(replay.stderr).toContain(`git tag -d v${version}`);
      expect(git("rev-parse", `refs/tags/v${version}^{commit}`)).toBe(priorSha);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");

      git("tag", "-d", `v${version}`);
      const treeSha = git("rev-parse", `${priorSha}^{tree}`);
      git("tag", "-a", `v${version}`, treeSha, "-m", "annotated non-commit tag");
      const tagObjectSha = git("rev-parse", `refs/tags/v${version}`);
      expect(tagObjectSha).not.toBe(treeSha);

      const nonCommitReplay = runShellCommand(step4);
      expect(nonCommitReplay.status).toBe(1);
      expect(nonCommitReplay.stderr).toContain(`non-commit object ${treeSha}`);
      expect(nonCommitReplay.stderr).not.toContain(tagObjectSha);
      expect(git("ls-remote", "--tags", "origin", `refs/tags/v${version}`)).toBe("");
    });
  });

  test("release owner tag step pushes using the release worktree git config, not the launcher checkout's (#4127)", () => {
    withReleaseRunFixture(11, ({ dir, version, sha, worktree, git, readPrintedStep, runShellCommand }) => {
      git("init", "-q", "--bare", join(dir, "fork.git"));
      git("config", "extensions.worktreeConfig", "true");
      git("worktree", "add", "-q", "--detach", worktree, sha);
      git("config", "--worktree", "remote.origin.pushurl", releaseForkUrl);

      const step4 = readPrintedStep(4);
      const tagged = runShellCommand(step4, {}, worktree);
      expect(tagged.status).toBe(0);
      expect(git("ls-remote", "--tags", join(dir, "remote.git"), `refs/tags/v${version}^{}`)).toBe(`${sha}\trefs/tags/v${version}^{}`);
      expect(git("ls-remote", "--tags", join(dir, "fork.git"), `refs/tags/v${version}`)).toBe("");
    });
  });
});
