import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { execFileSync, spawnSync } from "child_process";

const ROOT = join(import.meta.dir, "..");

function write(repo: string, relPath: string, content: string): void {
  const target = join(repo, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

describe("check-cli-manifest", () => {
  const manifestScript = join(ROOT, "scripts/check-cli-manifest.ts");

  function run(content: string, file = "README.md") {
    const repo = mkdtempSync(join(tmpdir(), "cli-manifest-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      write(repo, file, content);
      execFileSync("git", ["-C", repo, "add", "."]);
      return spawnSync("bun", [manifestScript, "--repo", repo], { encoding: "utf8" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  test("an unregistered command fails with its file and line", () => {
    const result = run("text\n`rh nosuch`\n");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('README.md:2: unknown command "rh nosuch"');
  });

  test("an undeclared option fails, but a passthrough command accepts any option", () => {
    expect(run("`rh board --nosuch`\n").stdout).toContain('unknown option "--nosuch" for "rh board"');
    expect(run("`rh verify --anything`\n").status).toBe(0);
  });

  test("a parent option before a nested command is valid; a bad nested command after it fails", () => {
    expect(run("`rh board --parent 2862 attention --watch`\n").status).toBe(0);
    expect(run("`rh board --parent 2862 attentionz`\n").stdout).toContain('unknown command "rh board attentionz"');
  });

  test("tokens after the -- terminator are not option names", () => {
    expect(run("`rh status -- --nosuch`\n").status).toBe(0);
    expect(run("`rh -- nosuch`\n").stdout).toContain('unknown command "rh nosuch"');
  });

  test("a short flag and --version on a subcommand are unknown", () => {
    expect(run("`rh status -x`\n").stdout).toContain('unknown option "-x" for "rh status"');
    expect(run("`rh status --version`\n").stdout).toContain('unknown option "--version" for "rh status"');
  });

  test("files outside the scanned locations are not read", () => {
    expect(run("`rh nosuch`\n", "docs/note.md").status).toBe(0);
  });

  test("fenced shell commands, shell comments, and human architecture sections are checked while generated blocks are skipped", () => {
    expect(run("```bash\nrh status # trailing comment\n```\n").status).toBe(0);
    expect(run("```bash\nrh nosuch # trailing comment\n```\n").stdout).toContain('README.md:2: unknown command "rh nosuch"');
    const archDoc = [
      "<!-- BEGIN ARCHCONTEXT GENERATED -->",
      "`rh nosuch`",
      "<!-- END ARCHCONTEXT GENERATED -->",
      "Human section: `rh nosuch-human`",
      "",
    ].join("\n");
    const archResult = run(archDoc, "docs/architecture/overview.md");
    expect(archResult.status).toBe(1);
    expect(archResult.stdout).toContain('overview.md:4: unknown command "rh nosuch-human"');
    expect(archResult.stdout).not.toContain('rh nosuch"');
  });

  test("leading shell env assignments and no-value inline option arguments are validated with recurring shell edge cases", () => {
    const valid = [
      "`AGY_ACCOUNT=work rh status --json`",
      "`A=pre'mid words'\" and \\\"esc\\\"\" B=2 rh board --parent=2862 attention --watch`",
      "`A=x\\ rh nosuch`",
      "`A=x;echo rh nosuch`",
      "`FOO=\"unclosed rh nosuch`",
      "`FOO='rh nosuch' echo ok`",
      "`rh verify --custom=1`",
      "`rh operator serve --port=0 -- --json=true`",
      "```bash",
      "$ REPO_HARNESS_SEAT=worker rh doctor --json # check",
      "A=1 # comment only",
      "```",
      "",
    ].join("\n");
    expect(run(valid).status).toBe(0);

    const invalid = [
      "`FOO='a b' BAR=\"c \\\"d\\\" e\" rh board attentionz`",
      "`rh status --json=true`",
      "`rh init --no-verify=false`",
      "`rh --version=1`",
      "`rh status --help=1`",
      "`rh --version=1 help`",
      "`rh status [--json] --bogus=1`",
      "```bash",
      "$ REPO_HARNESS_SEAT=worker rh doctor --bad-flag # check",
      "```",
      "",
    ].join("\n");
    const result = run(invalid);
    expect(result.status).toBe(1);
    expect(result.stdout.trim().split("\n")).toEqual([
      'README.md:1: unknown command "rh board attentionz"',
      'README.md:2: option "--json" takes no value for "rh status"',
      'README.md:3: option "--no-verify" takes no value for "rh init"',
      'README.md:4: option "--version" takes no value for "rh"',
      'README.md:5: option "--help" takes no value for "rh status"',
      'README.md:6: option "--version" takes no value for "rh"',
      'README.md:7: unknown option "--bogus" for "rh status"',
      'README.md:9: unknown option "--bad-flag" for "rh doctor"',
    ]);
  });

  test("live checkout passes check-cli-manifest and check-context-files", () => {
    const manifest = spawnSync("bun", [manifestScript, "--repo", ROOT], { encoding: "utf8" });
    expect(manifest.stdout).toBe("");
    expect(manifest.status).toBe(0);
    const contextScan = spawnSync("bash", [join(ROOT, "scripts/check-context-files.sh")], { cwd: ROOT, encoding: "utf8" });
    expect(contextScan.status).toBe(0);
  });
});
