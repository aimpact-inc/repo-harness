import { describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { listHelpers, resolveHelper, runHelper, runInternalHelper } from "../src/effects/runtime/helper-runner";
import { runMaintenanceTriageCli, type MaintenanceTriageGitRunner } from "../src/effects/runtime/maintenance-triage";
import { runRulesStatus } from "../src/cli/commands/rules";

const ROOT = join(import.meta.dir, "..");
const DELETED_SCRIPT = join(ROOT, "scripts", "maintenance-triage.sh");

function git(repo: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout;
}

type EntryOptions = { seen?: string; enforcedBy?: string; promoted?: string; name?: string };

function entry(
  theme: string,
  trigger: string,
  { seen = "1×", enforcedBy = "judgment", promoted, name }: EntryOptions = {},
): string {
  return [
    "- Date: 2026-10-01",
    ...(name ? [`- Name: ${name}`] : []),
    `- Mistake pattern: ${theme}`,
    "- Prevention rule: Keep the failure evidence.",
    `- Enforced by: ${enforcedBy}`,
    `- Triggered by correction: ${trigger}`,
    `- Seen: ${seen}`,
    ...(promoted ? [`- Promoted: ${promoted}`] : []),
    "",
  ].join("\n");
}

function ledgerRepo(seed: string): string {
  const repo = mkdtempSync(join(tmpdir(), "maintenance-triage-"));
  mkdirSync(join(repo, "tasks"), { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "triage@example.com"]);
  git(repo, ["config", "user.name", "triage"]);
  writeFileSync(join(repo, "tasks", "lessons.md"), `# Lessons\n\n${seed}`);
  git(repo, ["add", "tasks/lessons.md"]);
  git(repo, ["commit", "-qm", "docs(lessons): record three failures (#10)"]);
  return repo;
}

function ledgerLines(repo: string): number[] {
  return readFileSync(join(repo, "tasks", "lessons.md"), "utf-8")
    .split("\n")
    .flatMap((line, index) => (line.startsWith("- Date:") ? [index + 1] : []));
}

function consolidate(repo: string, body: string): void {
  writeFileSync(join(repo, "tasks", "lessons.md"), `# Lessons\n\n${body}`);
  git(repo, ["add", "tasks/lessons.md"]);
  git(repo, ["commit", "-qm", "refactor(lessons): consolidate the ledger (#20)"]);
}

function triage(repo: string, args: string[] = [], env?: NodeJS.ProcessEnv) {
  const res = runHelper({ helper: "maintenance-triage", args, cwd: repo, env, stdio: "pipe" });
  expect(res.reason, res.stderr).toBe("ok");
  return { status: res.exitCode, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("maintenance triage lesson evidence", () => {
  test("fails an entry whose only Triggered by correction is the consolidation PR", () => {
    const repo = ledgerRepo([
      entry("theme-a", "#10"),
      entry("theme-b", "#11"),
      entry("theme-c", "#12"),
    ].join("\n"));
    try {
      consolidate(repo, [entry("theme-a", "#20"), entry("theme-b", "#20")].join("\n"));
      const res = triage(repo, ["--json"]);
      expect(res.status).toBe(1);
      const report = JSON.parse(res.stdout) as { evidence_errors: { theme: string }[] };
      expect(report.evidence_errors.map((item) => item.theme).sort()).toEqual(["theme-a", "theme-b"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("passes when the consolidating entry keeps the earlier references", () => {
    const repo = ledgerRepo([
      entry("theme-a", "#10"),
      entry("theme-b", "#11"),
      entry("theme-c", "#12"),
    ].join("\n"));
    try {
      consolidate(repo, [entry("theme-a", "#10, #20"), entry("theme-b", "#11, #20")].join("\n"));
      const res = triage(repo, ["--json"]);
      expect(res.status).toBe(0);
      expect((JSON.parse(res.stdout) as { evidence_errors: unknown[] }).evidence_errors).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("text mode names the failing entry and exits non-zero", () => {
    const repo = ledgerRepo([
      entry("theme-a", "#10"),
      entry("theme-b", "#11"),
    ].join("\n"));
    try {
      consolidate(repo, entry("theme-a", "#20"));
      const res = triage(repo);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("consolidation commit");
      expect(res.stdout).toContain("theme-a: #20");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("maintenance triage judgment themes", () => {
  test("lists the themes whose latest cumulative Seen is 3 or more and that judgment enforces", () => {
    const repo = ledgerRepo([
      entry("counted-by-seen", "#10", { seen: "4×", promoted: "#30" }),
      entry("below-three", "#11", { seen: "1×", name: "Below three" }),
      entry("below-three", "#12", { seen: "2×", name: "Below three" }),
      entry("migrated-to-check", "#13", { seen: "3×" }),
      entry("migrated-to-check", "#13, #14", { seen: "3×", enforcedBy: "tests/maintenance-triage.test.ts" }),
      entry("repeat-after-promotion", "#15", { seen: "3×", promoted: "#31" }),
      entry("repeat-after-promotion", "#16", { seen: "4×" }),
    ].join("\n"));
    try {
      const res = triage(repo, ["--json"]);
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout) as { judgment: { theme: string; seen: number; promoted: string | null }[] };
      const lines = ledgerLines(repo);
      const themes = [
        ["below-three", "Below three", 2, "judgment", null, [lines[1], lines[2]], ["#11", "#12"]],
        ["counted-by-seen", null, 4, "judgment", "#30", [lines[0]], ["#10"]],
        ["migrated-to-check", null, 3, "tests/maintenance-triage.test.ts", null, [lines[3], lines[4]], ["#13", "#14"]],
        ["repeat-after-promotion", null, 4, "judgment", "#31", [lines[5], lines[6]], ["#15", "#16"]],
      ].map(([key, name, seen, enforced_by, promoted, owned, correction_sources]) => ({
        key, theme: key, name, seen, enforced_by, promoted, lines: owned,
        prevention_rule: "Keep the failure evidence.", why: "", correction_sources,
      }));
      expect((report as unknown as { themes: unknown }).themes).toEqual(themes);
      expect(report.judgment.map(({ theme, seen, promoted }) => ({ theme, seen, promoted }))).toEqual([
        { theme: "counted-by-seen", seen: 4, promoted: "#30" },
        { theme: "repeat-after-promotion", seen: 4, promoted: "#31" },
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("fails closed on a malformed Seen and does not compute the judgment themes", () => {
    const repo = ledgerRepo(entry("theme-a", "#10", { seen: "three" }));
    try {
      const res = triage(repo, ["--json"]);
      expect(res.status).toBe(1);
      const report = JSON.parse(res.stdout) as { judgment: unknown; field_errors: { field: string; value: string }[] };
      expect(report.judgment).toBeNull();
      expect((report as unknown as { themes: unknown }).themes).toBeNull();
      expect(report.field_errors.map(({ field, value }) => ({ field, value }))).toEqual([{ field: "Seen", value: "three" }]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("reports no themes without a ledger or without Enforced by", () => {
    const empty = mkdtempSync(join(tmpdir(), "maintenance-triage-"));
    const badEntry = ledgerRepo(["- Date: 2026-10-01", "- Mistake pattern: theme-a", "- Seen: 1×", ""].join("\n"));
    try {
      const res = triage(badEntry, ["--json"]);
      const report = JSON.parse(res.stdout) as { judgment: unknown; themes: unknown; field_errors: { field: string }[] };
      expect(JSON.parse(triage(empty, ["--json"]).stdout).themes).toEqual([]);
      expect([res.status, report.judgment, report.themes]).toEqual([1, null, null]);
      expect(report.field_errors.map(({ field }) => field)).toEqual(["Enforced by"]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(badEntry, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("maintenance triage in-process contract", () => {
  test("deletes the shell script and registry entry and runs without spawning bash", () => {
    expect(existsSync(DELETED_SCRIPT)).toBe(false);
    expect(resolveHelper("maintenance-triage")).toBeNull();
    expect(listHelpers().map((item) => item.id)).not.toContain("maintenance-triage");
    expect(runHelper({ helper: "maintenance-triage.sh", args: ["--json"], cwd: ROOT, stdio: "pipe" }))
      .toMatchObject({ exitCode: 2, reason: "missing-helper" });
    expect(runInternalHelper({ helper: "maintenance-triage", args: ["--json"], cwd: ROOT, stdio: "pipe" }))
      .toMatchObject({ exitCode: 2, reason: "missing-helper" });

    const repo = ledgerRepo([
      entry("counted-by-seen", "#10", { seen: "4×", promoted: "#30", name: "Counted" }),
      entry("unpromoted-three", "#11", { seen: "3×", name: "Unpromoted" }),
      entry("migrated-to-check", "#12", { seen: "3×", enforcedBy: "tests/maintenance-triage.test.ts" }),
    ].join("\n"));
    const gitOnlyDir = mkdtempSync(join(tmpdir(), "maintenance-triage-git-only-"));
    try {
      const gitPath = Bun.which("git");
      expect(gitPath).toBeTruthy();
      if (process.platform !== "win32") {
        symlinkSync(gitPath!, join(gitOnlyDir, "git"));
      }

      const spawned: string[] = [];
      const spawnSpy = spyOn(childProcess, "spawn");
      const spawnSyncSpy = spyOn(childProcess, "spawnSync");
      const execFileSpy = spyOn(childProcess, "execFile");
      const execFileSyncSpy = spyOn(childProcess, "execFileSync");
      try {
        const helperResult = triage(
          repo,
          ["--json"],
          process.platform === "win32" ? undefined : { PATH: gitOnlyDir },
        );
        expect(helperResult.status).toBe(0);
        const status = runRulesStatus({ target: repo });
        expect(status.ledger.valid).toBe(true);
        expect(status.ledger.entries).toBe(3);
        expect(status.themes.map((row) => [row.key, row.governance, row.actions.map((a) => a.kind)])).toEqual([
          ["counted-by-seen", "judgment_promoted", ["enforce"]],
          ["migrated-to-check", "structural", []],
          ["unpromoted-three", "judgment_unpromoted", ["enforce", "promote_root"]],
        ]);

        for (const spy of [spawnSpy, spawnSyncSpy, execFileSpy, execFileSyncSpy]) {
          for (const call of spy.mock.calls) {
            spawned.push(String(call[0]));
          }
        }
      } finally {
        spawnSpy.mockRestore();
        spawnSyncSpy.mockRestore();
        execFileSpy.mockRestore();
        execFileSyncSpy.mockRestore();
      }

      expect(spawned.some((cmd) => /(?:^|[\\/])bash(?:\.exe)?$/i.test(cmd) || cmd.endsWith(".sh"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(gitOnlyDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("handles --entries, CRLF ledgers, CLI errors, and injected win32 git output", () => {
    const dir = mkdtempSync(join(tmpdir(), "maintenance-triage-win32-"));
    try {
      mkdirSync(join(dir, "tasks"), { recursive: true });
      const crlfLedger = [
        "# Lessons",
        "",
        "- Date: 2026-10-01",
        "- Name: CRLF Entry",
        "- Mistake pattern: crlf-theme",
        "- Prevention rule: Line one",
        "  continued prose",
        "  - unowned bullet",
        "- Why: Original cause",
        "- Why: Duplicate ignored",
        "- Enforced by: judgment",
        "- Triggered by correction: #20",
        "- Seen: 3×",
        "",
      ].join("\r\n");
      const ledgerPath = join(dir, "tasks", "lessons.md");
      writeFileSync(ledgerPath, crlfLedger);

      const entriesRes = runMaintenanceTriageCli(["--entries", "tasks/lessons.md"], { cwd: dir });
      expect(entriesRes.exitCode).toBe(0);
      expect(JSON.parse(entriesRes.stdout)).toEqual([
        {
          line: 3,
          fields: {
            Date: "2026-10-01",
            Name: "CRLF Entry",
            "Mistake pattern": "crlf-theme",
            "Prevention rule": "Line one continued prose",
            Why: "Original cause",
            "Enforced by": "judgment",
            "Triggered by correction": "#20",
            Seen: "3×",
          },
          owned: [3, 4, 5, 6, 7, 9, 11, 12, 13],
        },
      ]);

      const fakeGit: MaintenanceTriageGitRunner = (args) => {
        if (args[0] === "rev-parse") return { status: 0, stdout: ".git\r\n" };
        if (args[1] === "log") return { status: 0, stdout: "abcdef1234567890\trefactor(lessons): consolidate (#20)\r\n" };
        if (args[0] === "show" && args[1]?.includes("^:")) {
          return { status: 0, stdout: "- Date: 2026-10-01\r\n- Date: 2026-10-02\r\n" };
        }
        if (args[0] === "show") return { status: 0, stdout: "- Date: 2026-10-01\r\n" };
        return { status: 1, stdout: "" };
      };
      const jsonRes = runMaintenanceTriageCli(["--json"], { cwd: dir, runGit: fakeGit });
      expect(jsonRes.exitCode).toBe(1);
      expect(JSON.parse(jsonRes.stdout).evidence_errors).toEqual([{ theme: "crlf-theme", trigger: "#20" }]);

      writeFileSync(join(dir, "tasks", "credential.md"), [
        "- Date: 2026-10-01",
        "- Why: Request used Bearer synthetic-bearer-0000 and token=synthetic-token-0000",
        "",
      ].join("\n"));
      const captured = runHelper({ helper: "maintenance-triage", args: ["--entries", "tasks/credential.md"], cwd: dir, stdio: "pipe" });
      expect(JSON.parse(captured.stdout ?? "")[0].fields.Why).toBe("Request used Bearer [redacted] and token=[redacted]");

      expect(runMaintenanceTriageCli(["--entries", "missing.md"], { cwd: dir }).exitCode).toBe(1);
      expect(runMaintenanceTriageCli(["--entries"], { cwd: dir }).exitCode).toBe(1);
      expect(runMaintenanceTriageCli(["--help"], { cwd: dir }).exitCode).toBe(0);
      expect(runMaintenanceTriageCli(["--bad-flag"], { cwd: dir })).toMatchObject({
        exitCode: 1,
        stderr: "Unknown argument: --bad-flag\n",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A Bun-spawned child gets a socket, not an OS pipe; `| cat` gives `rh run` the pipe that drops queued writes on process.exit.
  test.skipIf(process.platform === "win32")("rh run writes all piped output before it exits", () => {
    const dir = mkdtempSync(join(tmpdir(), "maintenance-triage-pipe-"));
    try {
      const rule = "x".repeat(200_000);
      writeFileSync(join(dir, "lessons.md"), `- Date: 2026-10-01\n- Prevention rule: ${rule}\n`);
      const script = '"$0" "$1" run maintenance-triage --entries lessons.md | cat';
      const res = spawnSync("sh", ["-c", script, process.execPath, join(ROOT, "src", "cli", "index.ts")], {
        cwd: dir,
        encoding: "utf-8",
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout)[0].fields["Prevention rule"]).toBe(rule);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
