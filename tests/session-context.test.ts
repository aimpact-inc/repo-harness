import { agentNoticeFixture, handlerNoticeAttempt, NOTICE_CAPABILITY, repeatUndeliveredNotice, streamNoticeAttempt } from './helpers/agent-notice';
import { fixtureWrite, fixtureGit, fixtureCommit } from './helpers/module-repository';
import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "fs";
import { devNull, tmpdir } from "os";
import { delimiter, dirname, join } from "path";
import { buildSessionStartSections } from "../src/cli/hook/session-context";
import { budgetSessionContext } from "../src/cli/hook/session-context-budget";
import type { EffectiveState } from "../src/core/state/types";
import type { EffectiveStateResolution } from "../src/effects/loop/state-input-collector";
import { fixtureTaskId } from "./helpers/sprint-fixture";
import { getHandlerForRoute } from '../src/cli/hook/handler-registry';
import { getRoute } from '../src/cli/hook/route-registry';
import { createStateInputCollector } from '../src/effects/loop/state-input-collector';
import { resolveEffectiveState } from '../src/effects/state/resolve-effective-state';
import { hookIdentity } from './helpers/hook-identity';
import { recordPluginSelection } from './helpers/install-ownership';

const HOOK_ENTRY = join(import.meta.dir, "../src/cli/hook-entry.ts");
const HOOK_BUNDLE = join(import.meta.dir, "../dist/hook-entry.js");
const RESUME = ".ai/harness/handoff/resume.md";
const SPRINT = "plans/sprints/fixture.sprint.md";
const EDIT_GUARD_SCOPE = "[EditGuardScope] The safety hook checks Edit, Write and apply_patch, and Claude and Pi Bash commands. It refuses a credential read and a removal or overwrite of an existing file outside the worktree, the temp directories and the agent's own memory and plans. Codex Bash and files written by scripts skip it. Use the edit tools to change repository files. Use Bash to run commands.";

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly write: (relativePath: string, content: string) => void;
  readonly cleanup: () => void;
}

/** An opted-in, committed repository with an isolated HOME. */
function fixture(prefix: string, policy: Record<string, unknown> = {}): Fixture {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
  const root = join(parent, "repo");
  const home = join(parent, "home");
  mkdirSync(root);
  mkdirSync(home);
  const write = (relativePath: string, content: string): void => {
    mkdirSync(dirname(join(root, relativePath)), { recursive: true });
    writeFileSync(join(root, relativePath), content);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root });
  git("init", "-q", "-b", "main");
  write(".ai/harness/workflow-contract.json", "{}\n");
  write(".ai/harness/policy.json", `${JSON.stringify(policy)}\n`);
  write(".gitignore", ".ai/harness/state/\n.ai/harness/runs/\n.ai/harness/handoff/\n");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return { root, home, write, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

function writeActiveSprint(f: Fixture): void {
  f.write(SPRINT, [
    "# Sprint: Fixture",
    "",
    "> **Status**: Approved",
    "> **Backlog Schema**: 2",
    "",
    "## Backlog",
    "",
    "| # | ID | Status | Task |",
    "|---|----|--------|------|",
    `| 1 | ${fixtureTaskId("task-a")} | [x] | task-a |`,
    `| 2 | ${fixtureTaskId("task-b")} | [ ] | task-b |`,
    "",
  ].join("\n"));
  f.write(".ai/harness/sprint/active-sprint", `${SPRINT}\n`);
}

/** One real `repo-harness-hook SessionStart` run. */
function sessionStartRun(f: Fixture, host: "claude" | "codex" = "claude") {
  const result = spawnSync(process.execPath, [HOOK_ENTRY, "SessionStart", "--route", "default"], {
    cwd: f.root,
    encoding: "utf8",
    input: JSON.stringify({ session_id: `session-context-${host}` }),
    env: { ...process.env, HOME: f.home, HOOK_REPO_ROOT: f.root, HOOK_HOST: host },
  });
  expect(result.status, result.stderr).toBe(0);
  return result;
}

/** The additionalContext a host reads from one real `repo-harness-hook SessionStart` run. */
function sessionStartContext(f: Fixture, host: "claude" | "codex" = "claude"): string {
  return sessionStartContextOf(sessionStartRun(f, host));
}

function sessionStartContextOf(result: { readonly stdout: string }): string {
  const envelope = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(envelope.hookSpecificOutput.hookEventName).toBe("SessionStart");
  return envelope.hookSpecificOutput.additionalContext;
}

/** The `references` object of the `[HarnessState]` line. */
function statePayload(context: string): Record<string, unknown> {
  const line = context.split("\n")[0]!;
  expect(line).toStartWith("[HarnessState] ");
  return JSON.parse(line.slice("[HarnessState] ".length)) as Record<string, unknown>;
}

describe("SessionStart host envelope", () => {
  test("both hosts state the edit guard scope right after the state section", () => {
    const f = fixture("session-edit-guard-scope");
    try {
      for (const host of ["claude", "codex"] as const) {
        expect(sessionStartContext(f, host).split("\n")[1]).toBe(EDIT_GUARD_SCOPE);
      }
    } finally { f.cleanup(); }
  }, 30_000);

  test("an unavailable state still states the edit guard scope as a mandatory section", () => {
    const f = fixture("session-edit-guard-scope-unavailable");
    try {
      const collector = createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({
        ok: false, reason_code: "state_resolution_failed", error_hash: `sha256:${"c".repeat(64)}`, message: "boom",
      }) });
      const result = getHandlerForRoute(getRoute("SessionStart", "default")!).run({
        event: "SessionStart", repoRoot: f.root, payload: {}, identity: hookIdentity(),
        env: { ...process.env, HOME: f.home }, now: new Date(), collector,
      });
      expect(result.sessionContexts!.find(({ id }) => id === "edit-guard-scope")).toMatchObject({ mandatory: true, content: EDIT_GUARD_SCOPE });
    } finally { f.cleanup(); }
  });

  test("a cleared, compacted or new Claude reset seat session writes the new-session signal; another source writes nothing (#1972, #2625)", () => {
    const f = fixture("session-seat-signal");
    const bin = join(f.home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "hc"), "#!/bin/sh\nexit 1\n");
    if (process.platform !== "win32") chmodSync(join(bin, "hc"), 0o755);
    // The signal path is fixed under /tmp; a repository id per run keeps the runs apart.
    const repository = String(9_200_000_000 + process.pid);
    const signal = join("/tmp/repo-harness-seats", repository, "advisor", "session.json");
    const now = new Date("2026-11-08T09:00:00.000Z");
    const start = (source: string) => getHandlerForRoute(getRoute("SessionStart", "default")!).run({
      event: "SessionStart", repoRoot: f.root, payload: { source, transcript_path: "/x/new.jsonl" }, identity: hookIdentity({ sessionId: "s-1" }),
      env: { ...process.env, HOME: f.home, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, REPO_HARNESS_SEAT: "advisor", REPO_HARNESS_SEAT_REPOSITORY: repository, REPO_HARNESS_SEAT_MODEL: "fable", REPO_HARNESS_SEAT_EFFORT: "high" }, now,
      collector: createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({ ok: true, state: resolveEffectiveState(f.root) }) }),
    });
    try {
      start("resume");
      expect(existsSync(signal)).toBe(false);
      start("clear");
      // The record holds the launch model of the seat env (#2633).
      expect(JSON.parse(readFileSync(signal, "utf8"))).toEqual({ session_id: "s-1", transcript_path: "/x/new.jsonl", source: "clear", started_at: now.toISOString(), model: "fable", effort: "high", host: "claude" });
      start("compact");
      expect(JSON.parse(readFileSync(signal, "utf8")).source).toBe("compact");
      expect(start("startup").diagnostics ?? "").toBe("");
      expect(JSON.parse(readFileSync(signal, "utf8")).source).toBe("startup");
      // A seat directory that is a regular file: one diagnostic line, and the context does not change.
      const written = start("startup");
      rmSync(dirname(signal), { recursive: true });
      writeFileSync(dirname(signal), "");
      const failed = start("startup");
      expect([failed.exitCode, failed.sessionContexts, failed.systemMessage]).toEqual([0, written.sessionContexts, written.systemMessage]);
      expect(failed.diagnostics).toMatch(/^repo-harness: seat session not recorded: EEXIST[^\n]*\n$/u);
    } finally {
      rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
      f.cleanup();
    }
  });

  test.skipIf(process.platform === "win32")("orchestrator and advisor SessionStart (including resume and Antigravity with HC_TERMINAL_ID) start the advisor timer from source and bundle without GitHub calls, skip other seats and Antigravity without HC_TERMINAL_ID, and never fail the hook (#3762, #3795)", async () => {
    // Event-driven file wait (zero arbitrary sleep polling).
    const waitForFile = (filePath: string, timeoutMs = 5_000): Promise<string> => new Promise((resolve, reject) => {
      if (existsSync(filePath)) { resolve(readFileSync(filePath, "utf8")); return; }
      const dir = dirname(filePath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        watcher.close();
        reject(new Error(`timed out waiting for ${filePath}`));
      }, timeoutMs);
      const check = () => {
        if (settled || !existsSync(filePath)) return;
        const content = readFileSync(filePath, "utf8");
        if (content.length === 0) return;
        settled = true;
        clearTimeout(timer);
        watcher.close();
        resolve(content);
      };
      const watcher = watch(dir, () => check());
      check();
    });

    // Source tree and bundled dist/hook-entry.js (built by test:files when hook-entry.js is referenced).
    expect(existsSync(HOOK_BUNDLE), "dist/hook-entry.js must be built before this test").toBe(true);
    for (const [label, entry, host, source, seat] of [
      ["source-resume", HOOK_ENTRY, "claude", "resume", "orchestrator"],
      ["bundle-resume", HOOK_BUNDLE, "claude", "resume", "orchestrator"],
      ["source-codex", HOOK_ENTRY, "codex", "startup", "orchestrator"],
      ["source-antigravity", HOOK_ENTRY, "antigravity", "startup", "orchestrator"],
      ["bundle-antigravity", HOOK_BUNDLE, "antigravity", "startup", "orchestrator"],
      ["source-advisor-claude", HOOK_ENTRY, "claude", "resume", "advisor"],
      ["source-advisor-antigravity", HOOK_ENTRY, "antigravity", "startup", "advisor"],
      ["bundle-advisor-antigravity", HOOK_BUNDLE, "antigravity", "startup", "advisor"],
    ] as const) {
      const f = fixture(`session-advisor-timer-${label}`);
      try {
        const bin = join(f.home, "bin");
        mkdirSync(bin, { recursive: true });
        const marker = join(f.home, "hc-run.log");
        const ghMarker = join(f.home, "gh-called.log");
        const fakeHc = join(bin, "hc");
        const fakeGh = join(bin, "gh");
        writeFileSync(fakeHc, `#!${process.execPath}
import { renameSync, writeFileSync } from 'node:fs';
const sub = process.argv[2];
const args = process.argv.slice(3);
if (sub === 'ls') { console.log(JSON.stringify({ terminals: [] })); process.exit(0); }
if (sub === 'run') {
  const tmp = ${JSON.stringify(`${marker}.tmp`)};
  writeFileSync(tmp, JSON.stringify({
    args,
    env: {
      HC_SOCKET: process.env.HC_SOCKET ?? null,
      HC_SESSION: process.env.HC_SESSION ?? null,
      HC_TERMINAL_ID: process.env.HC_TERMINAL_ID ?? null,
      REPO_HARNESS_HOME: process.env.REPO_HARNESS_HOME ?? null,
      HC_SCOPE: process.env.HC_SCOPE ?? null,
      HERDR_ENV: process.env.HERDR_ENV ?? null,
      AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    },
  }));
  renameSync(tmp, ${JSON.stringify(marker)});
  console.log(JSON.stringify({ address: 't701', name: null, state: 'live' }));
  process.exit(0);
}
process.exit(1);
`);
        chmodSync(fakeHc, 0o755);
        writeFileSync(fakeGh, `#!/bin/sh\necho "$@" >> '${ghMarker}'\nexit 99\n`);
        chmodSync(fakeGh, 0o755);

        const isAgy = host === "antigravity";
        const payload = isAgy
          ? { cwd: f.root, conversationId: `${seat}-${label}` }
          // Omit transcript_path and use resume to prove start runs before seatSessionDiagnostic checks.
          : { session_id: `${seat}-${label}`, source };
        const cleanParentEnv = Object.fromEntries(
          Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== "HERDR_ENV"),
        ) as Record<string, string>;
        const result = spawnSync(process.execPath, [entry, "SessionStart", "--route", "default"], {
          cwd: f.root,
          encoding: "utf8",
          input: JSON.stringify(payload),
          env: {
            ...cleanParentEnv,
            HOME: f.home,
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
            HOOK_REPO_ROOT: f.root,
            HOOK_HOST: host,
            HC_SOCKET: "/tmp/seat-hc.sock",
            HC_SESSION: "seat-session-1",
            HC_TERMINAL_ID: "t901",
            REPO_HARNESS_HOME: join(f.home, "rh-home"),
            HC_SCOPE: "should-strip",
            ...(isAgy ? { HERDR_ENV: "1" } : {}),
            AMBIENT_SECRET: "should-strip",
            REPO_HARNESS_SEAT: seat,
            REPO_HARNESS_SEAT_REPOSITORY: "1186405141",
          },
        });
        expect(result.status, result.stderr).toBe(0);
        if (isAgy) {
          const agyEnvelope = JSON.parse(result.stdout) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> };
          expect(agyEnvelope.injectSteps[0]?.systemMessage.systemMessage).toContain(EDIT_GUARD_SCOPE);
        } else {
          expect(sessionStartContextOf(result)).toContain(EDIT_GUARD_SCOPE);
        }
        const observed = JSON.parse(await waitForFile(marker)) as { args: string[]; env: Record<string, string | null> };
        expect(observed.args).toContain("repo-harness.service=advisor-timer");
        expect(observed.args).toContain("repo-harness.repository=1186405141");
        expect(observed.args).toContain("--watch");
        if (isAgy) {
          expect(observed.env).toEqual({
            HC_SOCKET: "/tmp/seat-hc.sock",
            HC_SESSION: "seat-session-1",
            HC_TERMINAL_ID: "t901",
            REPO_HARNESS_HOME: join(f.home, "rh-home"),
            HC_SCOPE: null,
            HERDR_ENV: null,
            AMBIENT_SECRET: null,
          });
        }
        expect(existsSync(ghMarker)).toBe(false);
      } finally { f.cleanup(); }
    }

    // Negative cases: non-reset seats, unset seat, and Antigravity hook without HC_TERMINAL_ID never start the timer; failed hc start never fails the hook.
    const f = fixture("session-advisor-timer-negative");
    try {
      const bin = join(f.home, "bin");
      mkdirSync(bin, { recursive: true });
      const hcInvoked = join(f.home, "hc-invoked.log");
      const fakeHc = join(bin, "hc");
      writeFileSync(fakeHc, `#!/bin/sh\necho "$@" >> '${hcInvoked}'\nexit 1\n`);
      chmodSync(fakeHc, 0o755);
      const baseEnv: Record<string, string> = {
        ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== "HC_TERMINAL_ID")) as Record<string, string>,
        HOME: f.home,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        HOOK_REPO_ROOT: f.root,
      };
      const baseContext = sessionStartContextOf(spawnSync(process.execPath, [HOOK_ENTRY, "SessionStart", "--route", "default"], {
        cwd: f.root, encoding: "utf8", input: JSON.stringify({ session_id: "plain", source: "resume" }),
        env: { ...baseEnv, HOOK_HOST: "claude" },
      }));

      // Non-reset seats and Antigravity without HC_TERMINAL_ID never invoke hc (direct handler + real Antigravity hook).
      for (const [host, seat, extraEnv] of [
        ["claude", "worker", { HC_TERMINAL_ID: "t901" }],
        ["claude", "council", { HC_TERMINAL_ID: "t901" }],
        ["antigravity", "gatekeeper", { HC_TERMINAL_ID: "t901" }],
        ["antigravity", "orchestrator", { HC_SOCKET: "/tmp/seat-hc.sock", HC_SESSION: "seat-session-1" }],
        ["antigravity", "advisor", { HC_SOCKET: "/tmp/seat-hc.sock", HC_SESSION: "seat-session-1" }],
      ] as const) {
        const res = getHandlerForRoute(getRoute("SessionStart", "default")!).run({
          event: "SessionStart", repoRoot: f.root, payload: { source: "resume" },
          identity: hookIdentity({ host }),
          env: { ...baseEnv, ...extraEnv, HOOK_HOST: host, REPO_HARNESS_SEAT: seat, REPO_HARNESS_SEAT_REPOSITORY: "1186405141" },
          now: new Date(),
          collector: createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({ ok: true, state: resolveEffectiveState(f.root) }) }),
        });
        expect(res.exitCode).toBe(0);
      }
      for (const seat of ["orchestrator", "advisor"] as const) {
        const agyWithoutTerminal = spawnSync(process.execPath, [HOOK_ENTRY, "SessionStart", "--route", "default"], {
          cwd: f.root, encoding: "utf8", input: JSON.stringify({ cwd: f.root, conversationId: `agy-no-tid-${seat}` }),
          env: { ...baseEnv, HOOK_HOST: "antigravity", HC_SOCKET: "/tmp/seat-hc.sock", HC_SESSION: "seat-session-1", REPO_HARNESS_SEAT: seat, REPO_HARNESS_SEAT_REPOSITORY: "1186405141" },
        });
        expect(agyWithoutTerminal.status, agyWithoutTerminal.stderr).toBe(0);
      }
      expect(existsSync(hcInvoked)).toBe(false);

      // Failed hc start on orchestrator still exits 0 with identical SessionStart sections and empty stderr.
      const failedStart = spawnSync(process.execPath, [HOOK_ENTRY, "SessionStart", "--route", "default"], {
        cwd: f.root, encoding: "utf8", input: JSON.stringify({ session_id: "orch-fail", source: "resume" }),
        env: { ...baseEnv, HOOK_HOST: "claude", REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: "1186405141" },
      });
      expect(failedStart.status).toBe(0);
      expect(failedStart.stderr).toBe("");
      const failedContext = sessionStartContextOf(failedStart);
      expect(failedContext.split("\n").slice(1)).toEqual(baseContext.split("\n").slice(1));
      const { state_version: _baseVer, ...baseState } = statePayload(baseContext);
      const { state_version: _failedVer, ...failedState } = statePayload(failedContext);
      expect(failedState).toEqual(baseState);
      // Confirm the failing detached child actually ran hc and exited without harming the hook.
      expect(await waitForFile(hcInvoked)).toContain("repo-harness.service=advisor-timer");
    } finally { f.cleanup(); }
  }, 30_000);

  test.skipIf(process.platform === "win32")("shared test runner strips an inherited orchestrator identity before SessionStart runs, so no timer starts (#3762)", () => {
    const f = fixture("session-runner-strips-orchestrator");
    try {
      const repoRoot = join(import.meta.dir, "..");
      const bin = join(f.home, "bin");
      mkdirSync(bin, { recursive: true });
      const hcInvoked = join(f.home, "hc-invoked.log");
      writeFileSync(join(bin, "hc"), `#!/bin/sh\necho "$@" >> '${hcInvoked}'\nexit 1\n`);
      chmodSync(join(bin, "hc"), 0o755);
      const probe = join(f.home, "inherited-orchestrator.test.ts");
      writeFileSync(probe, `import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
test("inherited orchestrator env is absent on SessionStart", () => {
  for (const key of ["REPO_HARNESS_SEAT", "REPO_HARNESS_SEAT_REPOSITORY", "HC_TERMINAL_ID", "HC_SOCKET", "HC_SESSION", "HC_SCOPE", "HERDR_ENV"]) {
    expect(process.env[key], key).toBeUndefined();
  }
  const res = spawnSync(process.execPath, [${JSON.stringify(HOOK_ENTRY)}, "SessionStart", "--route", "default"], {
    cwd: ${JSON.stringify(f.root)},
    encoding: "utf8",
    input: JSON.stringify({ session_id: "runner-isolated", source: "resume" }),
    env: { ...process.env, HOOK_REPO_ROOT: ${JSON.stringify(f.root)}, HOOK_HOST: "claude" },
  });
  expect(res.status, res.stderr).toBe(0);
  expect(res.stdout).toContain(${JSON.stringify(EDIT_GUARD_SCOPE)});
});
`);
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-c", 'source "$1"; run_bun_test_file "$2"', "test-home", join(repoRoot, "scripts/lib/ci-run-tests.sh"), probe],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: f.home,
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
            REPO_HARNESS_SEAT: "orchestrator",
            REPO_HARNESS_SEAT_REPOSITORY: "999999999",
            HC_TERMINAL_ID: "t999",
            HC_SOCKET: join(f.home, "fake-hc.sock"),
            HC_SESSION: "fake-session",
            HC_SCOPE: "fake-scope",
            HERDR_ENV: "1",
          },
        },
      );
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(existsSync(hcInvoked)).toBe(false);
    } finally { f.cleanup(); }
  }, 30_000);

  test.skipIf(process.platform === "win32")("orchestrator SessionStart detached start and launched --watch argv pass --no-env-file and --config=<devNull>, ignoring checkout bunfig.toml and .env (#3762)", async () => {
    const waitForFile = (filePath: string, timeoutMs = 4_000): Promise<string> => new Promise((resolve, reject) => {
      if (existsSync(filePath)) { resolve(readFileSync(filePath, "utf8")); return; }
      const dir = dirname(filePath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        watcher.close();
        reject(new Error(`timed out waiting for ${filePath}`));
      }, timeoutMs);
      const check = () => {
        if (settled || !existsSync(filePath)) return;
        const content = readFileSync(filePath, "utf8");
        if (content.length === 0) return;
        settled = true;
        clearTimeout(timer);
        watcher.close();
        resolve(content);
      };
      const watcher = watch(dir, () => check());
      check();
    });

    expect(existsSync(HOOK_BUNDLE), "dist/hook-entry.js must be built before this test").toBe(true);
    for (const [label, entry, host] of [
      ["source-claude", HOOK_ENTRY, "claude"],
      ["bundle-claude", HOOK_BUNDLE, "claude"],
      ["source-antigravity", HOOK_ENTRY, "antigravity"],
      ["bundle-antigravity", HOOK_BUNDLE, "antigravity"],
    ] as const) {
      const f = fixture(`session-advisor-bun-isolation-${label}`);
      try {
        const poisonMarker = join(f.home, "checkout-bunfig-preload-ran");
        f.write("poison-preload.ts", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(poisonMarker)}, "ran"); process.exit(77);\n`);
        f.write("bunfig.toml", `preload = ["./poison-preload.ts"]\n`);
        f.write(".env", "CHECKOUT_ENV_LEAK=leaked\n");

        const bin = join(f.home, "bin");
        mkdirSync(bin, { recursive: true });
        const marker = join(f.home, "hc-run.log");
        const hcScript = join(bin, "hc.mjs");
        writeFileSync(hcScript, `import { renameSync, writeFileSync } from 'node:fs';
const sub = process.argv[2];
const args = process.argv.slice(3);
if (sub === 'ls') { console.log(JSON.stringify({ terminals: [] })); process.exit(0); }
if (sub === 'run') {
  const tmp = ${JSON.stringify(`${marker}.tmp`)};
  writeFileSync(tmp, JSON.stringify({ args, leak: process.env.CHECKOUT_ENV_LEAK ?? null }));
  renameSync(tmp, ${JSON.stringify(marker)});
  console.log(JSON.stringify({ address: 't702', name: null, state: 'live' }));
  process.exit(0);
}
process.exit(1);
`);
        // Native hc does not read bunfig.toml or .env; isolate the Bun-backed fake binary so only the detached launcher is tested.
        writeFileSync(join(bin, "hc"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file --config=${JSON.stringify(devNull)} ${JSON.stringify(hcScript)} "$@"\n`);
        chmodSync(join(bin, "hc"), 0o755);

        const cleanParentEnv = Object.fromEntries(
          Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== "HERDR_ENV" && k !== "CHECKOUT_ENV_LEAK"),
        ) as Record<string, string>;
        const isAgy = host === "antigravity";
        const result = spawnSync(process.execPath, ["--no-env-file", `--config=${devNull}`, entry, "SessionStart", "--route", "default"], {
          cwd: f.root,
          encoding: "utf8",
          input: JSON.stringify(isAgy ? { cwd: f.root, conversationId: `bun-iso-${label}` } : { session_id: `bun-iso-${label}`, source: "resume" }),
          env: {
            ...cleanParentEnv,
            HOME: f.home,
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
            HOOK_REPO_ROOT: f.root,
            HOOK_HOST: host,
            HC_SOCKET: join(f.home, "fake-hc.sock"),
            HC_SESSION: "seat-session-1",
            HC_TERMINAL_ID: "t901",
            REPO_HARNESS_SEAT: "orchestrator",
            REPO_HARNESS_SEAT_REPOSITORY: "1186405141",
          },
        });
        expect(result.status, result.stderr).toBe(0);
        const observed = JSON.parse(await waitForFile(marker)) as { args: string[]; leak: string | null };
        expect(existsSync(poisonMarker), label).toBe(false);
        expect(observed.leak, label).toBeNull();
        const dashDash = observed.args.indexOf("--");
        expect(dashDash).toBeGreaterThan(-1);
        const watchArgv = observed.args.slice(dashDash + 1);
        expect(watchArgv.slice(0, 3)).toEqual([process.execPath, "--no-env-file", `--config=${devNull}`]);
        expect(watchArgv.slice(-3)).toEqual(["board", "advisor-timer", "--watch"]);
      } finally { f.cleanup(); }
    }
  }, 30_000);

  test("a resume file adds no resume text and no resume pointer", () => {
    const f = fixture("session-resume-only");
    try {
      f.write(RESUME, "# Codex Resume Packet\n\nContinue the widget work.\n");
      for (const host of ["claude", "codex"] as const) {
        const context = sessionStartContext(f, host);
        expect(context.split("\n").slice(1)).toEqual([EDIT_GUARD_SCOPE]);
        expect(statePayload(context)).not.toHaveProperty("references");
        expect(context).not.toContain(RESUME);
        expect(context).not.toContain("# Resume");
        expect(context).not.toContain("Recovery context only");
        expect(context).not.toContain("Continue the widget work.");
      }
    } finally { f.cleanup(); }
  }, 30_000);

  test("an idle repository still gets the state and edit guard scope sections and nothing else, with no plan or todo references and no side files", () => {
    const f = fixture("session-idle");
    try {
      const context = sessionStartContext(f);
      expect(context).toStartWith("[HarnessState] ");
      expect(context.split("\n").slice(1)).toEqual([EDIT_GUARD_SCOPE]);
      expect(context).not.toContain("plans/");
      expect(context).not.toContain("capture-plan");
      expect(context).not.toContain("references.plan");
      expect(statePayload(context)).not.toHaveProperty("references");
      expect(existsSync(join(f.root, ".ai/harness/state/session-context-budget.json"))).toBe(false);
      expect(existsSync(join(f.root, ".ai/harness/state/session-run-identity.json"))).toBe(false);
      expect(existsSync(join(f.root, ".ai/harness/security"))).toBe(false);
    } finally { f.cleanup(); }
  }, 30_000);

  test("a retired sprint is absent and a large resume has no pointer", () => {
    const f = fixture("session-large-resume");
    try {
      writeActiveSprint(f);
      const body = Array.from({ length: 400 }, (_, index) => `- resume line ${index} with recovery detail`).join("\n");
      f.write(RESUME, `# Codex Resume Packet\n\n${body}\n`);
      const context = sessionStartContext(f);
      expect(context.split("\n").slice(1)).toEqual([EDIT_GUARD_SCOPE]);
      const payload = statePayload(context);
      expect(payload).not.toHaveProperty("references");
      expect(context).not.toContain(RESUME);
      expect(context).not.toContain("[ContextRef:resume]");
      expect(context).not.toContain("resume line 0 with recovery detail");
      expect(context).not.toContain("# Active Sprint");
      expect(context).not.toContain("plan -> contract -> worktree");
    } finally { f.cleanup(); }
  }, 30_000);

  test("a pending plan record no longer renders any capture guidance", () => {
    const f = fixture("session-pending-plan");
    try {
      f.write(".ai/harness/planning/pending.json", JSON.stringify({ kind: "host-plan", host: "codex", prompt_slug: "fixture-plan" }));
      const context = sessionStartContext(f);
      expect(context).not.toContain("# Pending Plan Capture");
      expect(context).not.toContain(".ai/harness/planning/pending.json");
      expect(context).not.toContain("capture-plan");
      expect(context.split("\n").slice(1)).toEqual([EDIT_GUARD_SCOPE]);
    } finally { f.cleanup(); }
  }, 30_000);

  test("SessionStart writes no architecture state", () => {
    const f = fixture("session-architecture-on-demand", { context: { capability_source: "archcontext" } });
    try {
      mkdirSync(join(f.root, ".archcontext/model/nodes"), { recursive: true });
      const context = sessionStartContext(f);
      expect(context).not.toContain("[ArchitectureDebt]");
      expect(readdirSync(join(f.root, ".archcontext/model/nodes"))).toEqual([]);
      expect(existsSync(join(f.root, "docs/architecture/requests"))).toBe(false);
    } finally { f.cleanup(); }
  }, 30_000);
});

describe("buildSessionStartSections", () => {
  const state = {
    task_id: null,
    phase: "idle",
    state_version: 1,
    state_revision: `sha256:${"a".repeat(64)}`,
    workflow_profile: null,
    next_action: null,
    guidance: null,
    blockers: [],
    capability_ownership: null,
  } as unknown as EffectiveState;

  test("an unavailable state yields only the fail-closed section", () => {
    const resolution: EffectiveStateResolution = {
      ok: false, reason_code: "state_resolution_failed", error_hash: `sha256:${"b".repeat(64)}`, message: "/private/secret",
    };
    const sections = buildSessionStartSections(resolution);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ id: "effective-state", mandatory: true });
    expect(sections[0].content).toStartWith("[HarnessStateUnavailable] ");
    expect(sections[0].content).not.toContain("/private/secret");
  });

  test("an available state yields only the state section", () => {
    const sections = buildSessionStartSections({ ok: true, state });
    expect(sections.map(({ id }) => id)).toEqual(["effective-state"]);
    const context = budgetSessionContext(sections);
    expect(context).toStartWith("[HarnessState] ");
    expect(context).not.toContain("[SessionContextProviderFailed]");
  });
});

describe("architecture debt section", () => {
  /** The SessionStart context; an expired, undelivered notice budget repeats at most twice (#3118). */
  const noticeContext = (f: Fixture, host: "claude" | "codex" = "claude"): string =>
    sessionStartContextOf(repeatUndeliveredNotice(() => sessionStartRun(f, host), streamNoticeAttempt));

  test('review round 1: a large mandatory state cannot replace a consumed notice with a pointer', () => {
    const root = realpathSync(agentNoticeFixture());
    try {
      const state = { ...resolveEffectiveState(root), guidance: 'x'.repeat(7_000) };
      const collector = createStateInputCollector({ repoRoot: root, resolveEffectiveState: () => ({ ok: true, state }) });
      const result = repeatUndeliveredNotice(() => getHandlerForRoute(getRoute('SessionStart', 'default')!).run({
        event: 'SessionStart', repoRoot: root, payload: {}, identity: hookIdentity({ host: 'codex' }),
        env: { ...process.env, HOME: join(root, 'home') }, now: new Date(), collector,
      }), handlerNoticeAttempt);
      const notice = result.sessionContexts!.find(section => section.id === 'architecture-debt')!;
      expect(notice.content).toContain('[ArchitectureDebt]');
      const budgeted = budgetSessionContext(result.sessionContexts!);
      expect(budgeted).toContain(notice.content);
      expect(budgeted).not.toContain('[ContextRef:architecture-debt]');
      expect(existsSync(join(root, '.ai/harness/state/agent-notice'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  function nativeFixture(): Fixture {
    const root = agentNoticeFixture();
    // The hook child reads the architecture plugin selection from this HOME.
    recordPluginSelection({ HOME: join(root, 'home') });
    return { root, home: join(root, 'home'), write: (path, text) => fixtureWrite(root, path, text), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  test("main skips historical debt and a dirty owned path reaches each supported host", () => {
    for (const host of ['claude', 'codex'] as const) {
      const f = nativeFixture();
      try {
        fixtureCommit(f.root);
        fixtureGit(f.root, ['branch', '-f', 'main', 'HEAD']);
        expect(noticeContext(f, host)).not.toContain('[ArchitectureDebt]');
        f.write('src/module/read.ts', 'export const read = () => 3;\n');
        expect(noticeContext(f, host)).toContain(`[ArchitectureDebt] 1 new in ${NOTICE_CAPABILITY}`);
      } finally { f.cleanup(); }
    }
  });

  test("worker sessions receive notice text and a repeat session shares the id marker", () => {
    for (const host of ['claude', 'codex'] as const) {
      const f = nativeFixture();
      try {
        const result = repeatUndeliveredNotice(() => spawnSync(process.execPath, [HOOK_ENTRY, 'SessionStart', '--route', 'default'], {
          cwd: f.root, encoding: 'utf8', input: JSON.stringify({ session_id: 'worker-session', agent_type: 'worker' }),
          env: { ...process.env, HOME: f.home, HOOK_REPO_ROOT: f.root, HOOK_HOST: host },
        }), streamNoticeAttempt);
        expect(result.status, result.stderr).toBe(0);
        const envelope = JSON.parse(result.stdout);
        expect(envelope.hookSpecificOutput.additionalContext).toContain('[ArchitectureDebt]');
        expect(envelope.hookSpecificOutput.additionalContext).toContain(NOTICE_CAPABILITY);
        expect(envelope.systemMessage).toBe(host === 'claude' ? `Architecture: 1 debt item in ${NOTICE_CAPABILITY}; run rh arch debt --json.` : undefined);
        expect(noticeContext(f, host)).not.toContain('[ArchitectureDebt]');
        f.write('docs/architecture/.projection-manifest.json', '{"profile":"repo-harness/v1","refreshed":true}\n');
        expect(noticeContext(f, host)).not.toContain('[ArchitectureDebt]');
      } finally { f.cleanup(); }
    }
  });
});
