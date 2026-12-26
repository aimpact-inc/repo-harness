import { agentNoticeFixture, handlerNoticeAttempt, NOTICE_CAPABILITY, repeatUndeliveredNotice, streamNoticeAttempt } from './helpers/agent-notice';
import { fixtureWrite, fixtureGit, fixtureCommit } from './helpers/module-repository';
import { describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join } from "path";
import { buildSessionStartSections } from "../src/cli/hook/session-context";
import { budgetSessionContext, SESSION_CONTEXT_TOKEN_BUDGET } from "../src/cli/hook/session-context-budget";
import { ORCHESTRATOR_CARD, ORCHESTRATOR_MERGE_RULE } from "../src/core/board/orchestrator-card";
import { agySeatBrief, buildSeatLaunch } from "../src/core/board/seats-dispatch/seat-launch";
import { SEAT_MAILBOX_KEY_ENV, seatSessionPath } from "../src/core/board/seats-dispatch/seat-reset";
import { launchMailboxAddress } from "../src/cli/commands/seats-labels";
import * as mailbox from "../src/effects/board/mailbox-client";
import * as seatKey from "../src/effects/seat-mailbox-key";
import { MailboxDaemon } from "./helpers/mailbox-service-fixture";
import type { EffectiveState } from "../src/core/state/types";
import type { EffectiveStateResolution } from "../src/effects/loop/state-input-collector";
import { fixtureTaskId } from "./helpers/sprint-fixture";
import { getHandlerForRoute } from '../src/cli/hook/handler-registry';
import { ROUTES, getRoute } from '../src/cli/hook/route-registry';
const { execFileSync, spawnSync } = childProcess;
import { createStateInputCollector } from '../src/effects/loop/state-input-collector';
import { resolveEffectiveState } from '../src/effects/state/resolve-effective-state';
import { hookIdentity } from './helpers/hook-identity';
import { recordPluginSelection } from './helpers/install-ownership';

const HOOK_ENTRY = join(import.meta.dir, "../src/cli/hook-entry.ts");
const HOOK_BUNDLE = join(import.meta.dir, "../dist/hook-entry.js");
const RESUME = ".ai/harness/handoff/resume.md";
const SPRINT = "plans/sprints/fixture.sprint.md";
const EDIT_GUARD_SCOPE = "[EditGuardScope] The safety hook checks Edit, Write and apply_patch, and Claude and Pi Bash commands. It refuses a credential read and a removal or overwrite of an existing file outside the worktree, the temp directories and the agent's own memory and plans. Create task worktrees at `/tmp/<repo>-wt-<slug>` (Windows: the temp directory), so that their files stay editable. Codex Bash and files written by scripts skip it. Use the edit tools to change repository files. Use Bash to run commands.";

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

  test("a cleared or new Claude reset seat session writes the new-session signal; resume and compact write nothing (#1972, #2625, #3797)", () => {
    const f = fixture("session-seat-signal");
    const bin = join(f.home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "hc"), "#!/bin/sh\nexit 1\n");
    if (process.platform !== "win32") chmodSync(join(bin, "hc"), 0o755);
    // The signal path is fixed under /tmp; a repository id per run keeps the runs apart.
    const repository = String(9_200_000_000 + process.pid);
    const signal = join("/tmp/repo-harness-seats", repository, "orchestrator", "session.json");
    const now = new Date("2026-11-08T09:00:00.000Z");
    const start = (source: string) => getHandlerForRoute(getRoute("SessionStart", "default")!).run({
      event: "SessionStart", repoRoot: f.root, payload: { source, transcript_path: "/x/new.jsonl" }, identity: hookIdentity({ sessionId: "s-1" }),
      env: { ...process.env, HOME: f.home, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: repository, REPO_HARNESS_SEAT_MODEL: "fable", REPO_HARNESS_SEAT_EFFORT: "high" }, now,
      collector: createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({ ok: true, state: resolveEffectiveState(f.root) }) }),
    });
    try {
      start("resume");
      expect(existsSync(signal)).toBe(false);
      start("clear");
      // The record holds the launch model of the seat env (#2633).
      expect(JSON.parse(readFileSync(signal, "utf8"))).toEqual({ session_id: "s-1", transcript_path: "/x/new.jsonl", source: "clear", started_at: now.toISOString(), model: "fable", effort: "high", host: "claude" });
      start("compact");
      expect(JSON.parse(readFileSync(signal, "utf8")).source).toBe("clear");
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

  test.skipIf(process.platform === "win32")("no SessionStart route spawns a process across orchestrator or worker seats (#4047)", async () => {
    expect(existsSync(HOOK_BUNDLE), "dist/hook-entry.js must be built before this test").toBe(true);
    const sessionStartRoutes = ROUTES.filter(route => route.event === "SessionStart");
    expect(sessionStartRoutes.length).toBeGreaterThan(0);

    const f = fixture("session-start-no-spawn");
    const repository = String(9_300_000_000 + process.pid);
    try {
      const bin = join(f.home, "bin");
      mkdirSync(bin, { recursive: true });
      const externalInvoked = join(f.home, "external-invoked.log");
      for (const tool of ["hc", "gh", "rh", "repo-harness"]) {
        writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $@" >> '${externalInvoked}'\nexit 1\n`);
        chmodSync(join(bin, tool), 0o755);
      }

      const cleanParentEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== "HERDR_ENV"),
      ) as Record<string, string>;

      for (const [label, entry, host, seat, source] of [
        ["source-claude-orch", HOOK_ENTRY, "claude", "orchestrator", "startup"],
        ["bundle-claude-orch", HOOK_BUNDLE, "claude", "orchestrator", "resume"],
        ["source-codex-orch", HOOK_ENTRY, "codex", "orchestrator", "startup"],
        ["source-pi-orch", HOOK_ENTRY, "pi", "orchestrator", "resume"],
        ["source-agy-orch", HOOK_ENTRY, "antigravity", "orchestrator", "startup"],
        ["bundle-agy-orch", HOOK_BUNDLE, "antigravity", "orchestrator", "resume"],
        ["source-claude-worker", HOOK_ENTRY, "claude", "worker", "startup"],
      ] as const) {
        const isAgy = host === "antigravity";
        const result = spawnSync(process.execPath, [entry, "SessionStart", "--route", "default"], {
          cwd: f.root,
          encoding: "utf8",
          input: JSON.stringify(isAgy ? { cwd: f.root, conversationId: `no-spawn-${label}` } : { session_id: `no-spawn-${label}`, source }),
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
            REPO_HARNESS_SEAT: seat,
            REPO_HARNESS_SEAT_REPOSITORY: repository,
          },
        });
        expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      }
      expect(existsSync(externalInvoked)).toBe(false);

      // Precompute git-backed effective state outside the spy scope so only hook handler spawns are measured.
      const effectiveState = resolveEffectiveState(f.root);
      const spawns = [
        spyOn(childProcess, "spawn"),
        spyOn(childProcess, "spawnSync"),
        spyOn(childProcess, "exec"),
        spyOn(childProcess, "execFile"),
        spyOn(childProcess, "execSync"),
        spyOn(childProcess, "execFileSync"),
        spyOn(Bun, "spawn"),
        spyOn(Bun, "spawnSync"),
      ];
      try {
        for (const route of sessionStartRoutes) {
          for (const host of route.hosts ?? (["claude", "codex", "pi", "antigravity"] as const)) {
            for (const seat of ["orchestrator", "worker"] as const) {
              for (const source of ["startup", "resume"] as const) {
                const res = getHandlerForRoute(route).run({
                  event: "SessionStart",
                  repoRoot: f.root,
                  payload: { source },
                  identity: hookIdentity({ host }),
                  env: {
                    ...cleanParentEnv,
                    HOME: f.home,
                    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
                    HOOK_HOST: host,
                    HC_TERMINAL_ID: "t901",
                    REPO_HARNESS_SEAT: seat,
                    REPO_HARNESS_SEAT_REPOSITORY: repository,
                  },
                  now: new Date(),
                  collector: createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({ ok: true, state: effectiveState }) }),
                });
                expect(res.exitCode).toBe(0);
              }
            }
          }
        }
        for (const spy of spawns) {
          expect(spy).not.toHaveBeenCalled();
        }
      } finally {
        for (const spy of spawns) spy.mockRestore();
      }
    } finally {
      rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
      f.cleanup();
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
      expect(context).not.toContain("Delegation Standing Authorization");
      expect(context).not.toContain("effectiveDelegationMode");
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

describe("orchestrator card", () => {
  const HOSTS = ["claude", "codex", "pi", "antigravity"] as const;
  const AGY_TOOLS = ["gh", "mcp", "net", "read", "shell", "tasks"] as const;
  const agyConfig = { runtime: "agy", model: null, effort: null, advisor_model: null, tools: AGY_TOOLS, fleet: [] } as const;
  const repository = String(9_500_000_000 + process.pid);
  const label = { REPO_HARNESS_SEAT: "orchestrator", REPO_HARNESS_SEAT_REPOSITORY: repository };
  const address = launchMailboxAddress("orchestrator", { repositoryId: repository })!;
  const assignment = { ...address, assignment_id: "a1", session_id: "card" };
  const sessionPath = seatSessionPath({ seat: "orchestrator", repository });
  const bytes = (text: string) => Buffer.byteLength(text, "utf-8");
  const noticeSection = (length: number) => ({ id: "architecture-debt", priority: 2, mandatory: true, content: "n".repeat(length), source: "rh arch debt --json" });

  /** The environment of one seat session, without the seat of the test runner. */
  function seatEnv(home: string, seat: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("REPO_HARNESS_SEAT")));
    return { ...env, HOME: home, REPO_HARNESS_HOME: join(home, "rh-home"), ...seat };
  }

  function sections(f: Fixture, host: typeof HOSTS[number], seat: NodeJS.ProcessEnv, payload: Record<string, unknown> = {}, guidance?: string) {
    const resolved = resolveEffectiveState(f.root);
    const state = guidance === undefined ? resolved : { ...resolved, guidance };
    return getHandlerForRoute(getRoute("SessionStart", "default")!).run({
      event: "SessionStart", repoRoot: f.root, payload: { session_id: "card", ...payload }, identity: hookIdentity({ host, sessionId: "card" }),
      env: seatEnv(f.home, { REPO_HARNESS_SEAT_TOOLS: AGY_TOOLS.join(","), ...seat }), now: new Date(),
      collector: createStateInputCollector({ repoRoot: f.root, resolveEffectiveState: () => ({ ok: true, state }) }),
    }).sessionContexts!;
  }

  /** Use the launcher's registration and env prefix with the hook in place of the model. */
  function codexHook(f: Fixture, daemon: MailboxDaemon) {
    const registered = mailbox.mailboxClientRequest(daemon.env, daemon.supervisorKey(), {
      op: "register_assignment", ...address, hc_address: "t1",
    });
    if (!registered.ok) throw new Error(registered.error);
    const { key } = registered.result as { key: string };
    const { argv } = buildSeatLaunch("orchestrator", { ...agyConfig, runtime: "codex" }, "seats", [], {
      repositoryId: repository, unsetMailboxKey: false,
    });
    const codex = argv.indexOf("codex");
    expect(codex).toBeGreaterThan(0);
    return (session_id: string, source: string, transcript_path: string | null = null) => spawnSync(argv[0]!, [
      ...argv.slice(1, codex), process.execPath, HOOK_ENTRY, "SessionStart", "--route", "default",
    ], {
      cwd: f.root, encoding: "utf8", input: JSON.stringify({ session_id, source, cwd: f.root, transcript_path,
        hook_event_name: "SessionStart", permission_mode: "default", model: "unverified-launch-model" }),
      env: { ...daemon.env, HC_TERMINAL_ID: "t1", HOOK_REPO_ROOT: f.root, HOOK_HOST: "codex", [SEAT_MAILBOX_KEY_ENV]: key },
    });
  }

  function codexSections(f: Fixture, seat: NodeJS.ProcessEnv, response: mailbox.MailboxClientResponse, guidance?: string,
    payload: Record<string, unknown> = { source: "resume" }) {
    const key = spyOn(seatKey, "seatMailboxKey").mockReturnValue("fixture");
    const bind = spyOn(mailbox, "mailboxClientRequest").mockReturnValue(response);
    try {
      const found = sections(f, "codex", seat, payload, guidance);
      expect(key).toHaveBeenCalledTimes(1);
      expect(bind).toHaveBeenCalledTimes(1);
      expect(bind.mock.calls[0]![2]).toMatchObject({ op: "bind_session", session_id: "card", host: "codex" });
      return found;
    } finally {
      bind.mockRestore();
      key.mockRestore();
    }
  }

  const RAW_MERGE = /gh api|gh pr merge|merge_method|does not gate/u;

  test("the card is 3072 to 3500 bytes, and every orchestrator brief states its merge rule with no raw merge", () => {
    expect(bytes(ORCHESTRATOR_CARD)).toBeGreaterThanOrEqual(3_072);
    expect(bytes(ORCHESTRATOR_CARD)).toBeLessThanOrEqual(3_500);
    expect(ORCHESTRATOR_CARD).not.toMatch(/#\d|\d{4}-\d{2}/u);
    const briefs = (["claude", "codex", "pi", "agy"] as const).map(runtime => buildSeatLaunch(
      "orchestrator", { ...agyConfig, runtime, model: "opus" }, "seats", [], { agy: { executable: "/usr/local/bin/agy", cwd: "/tmp/repo" } },
    ).brief);
    for (const text of [ORCHESTRATOR_CARD, ...briefs]) {
      expect(text.split(ORCHESTRATOR_MERGE_RULE)).toHaveLength(2);
      expect(text).not.toMatch(RAW_MERGE);
    }
  });

  test("a labelled orchestrator reads the same card after the state and the edit guard on every host", async () => {
    const f = fixture("session-card");
    const daemon = new MailboxDaemon(f.home);
    try {
      await daemon.start();
      const runCodex = codexHook(f, daemon);
      const id = "019b3804-1a01-7830-b520-7db00cf1fe3d";
      const rollout = join(f.home, ".codex/sessions/2026/01/01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
      const before = Date.now();
      for (const host of HOSTS) {
        const agy = host === "antigravity";
        const result = host === "codex" ? runCodex(id, "startup", rollout) : spawnSync(process.execPath, [HOOK_ENTRY, "SessionStart", "--route", "default"], {
          cwd: f.root, encoding: "utf8",
          input: JSON.stringify(agy ? { cwd: f.root, conversationId: "card" } : { session_id: "card", source: "resume" }),
          env: seatEnv(f.home, { ...label, HOOK_REPO_ROOT: f.root, HOOK_HOST: host, ...(agy ? { REPO_HARNESS_SEAT_TOOLS: AGY_TOOLS.join(",") } : {}) }),
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout + result.stderr).not.toContain(rollout);
        const envelope = JSON.parse(result.stdout);
        const context: string = agy ? envelope.injectSteps[0].systemMessage.systemMessage
          : host === "pi" ? envelope.additional_context : envelope.hookSpecificOutput.additionalContext;
        const state = context.split("\n")[0]!;
        expect(state, host).toStartWith("[HarnessState] ");
        const rest = agy ? `\n${agySeatBrief("orchestrator", agyConfig, undefined, true)}` : "";
        expect(context, host).toBe(`${state}\n${EDIT_GUARD_SCOPE}\n${ORCHESTRATOR_CARD}${rest}`);
      }
      const record = JSON.parse(readFileSync(sessionPath, "utf8"));
      expect(record).toEqual({ host: "codex", source: "startup", session_id: id, transcript_path: rollout,
        started_at: expect.any(String), model: null, effort: null });
      expect(Date.parse(record.started_at)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(record.started_at)).toBeLessThanOrEqual(Date.now());
      if (process.platform !== "win32") expect(lstatSync(sessionPath).mode & 0o777).toBe(0o600);
      const nested = runCodex("child", "startup", join(f.home, "child.jsonl"));
      expect(nested.status, nested.stderr).toBe(0);
      expect(sessionStartContextOf(nested).split("\n").slice(1)).toEqual([EDIT_GUARD_SCOPE]);
      expect(sessionStartContextOf(runCodex(id, "resume"))).toContain(ORCHESTRATOR_CARD);
      expect(JSON.parse(readFileSync(sessionPath, "utf8"))).toEqual(record);
    } finally {
      await daemon.stop();
      rmSync(join("/tmp/repo-harness-seats", repository), { recursive: true, force: true });
      f.cleanup();
    }
  }, 30_000);

  test("Antigravity keeps its host limits beside the card and fits the budget with the largest notice", () => {
    const f = fixture("session-orchestrator-agy");
    try {
      const context = budgetSessionContext([...sections(f, "antigravity", label), noticeSection(800)]);
      expect(Math.ceil(bytes(context) / 4)).toBeLessThanOrEqual(SESSION_CONTEXT_TOKEN_BUDGET);
      for (const kept of [
        "You do not dispatch sub-agents", "Load the `herdr` skill", "resolve an explicit `--pane <id>`",
        "Do not call a blocking question tool", "triage queue in your own scratch files under /tmp", "Do not schedule recurring jobs.",
        "Never read auth or credential files.", "Never edit repository files.",
      ]) expect(context).toContain(kept);
      expect(context).not.toMatch(RAW_MERGE);
      expect(context).not.toContain("You are the orchestrator seat.");
    } finally { f.cleanup(); }
  });

  test("every other session keeps its context and gets no card", () => {
    const f = fixture("session-no-orchestrator-card");
    try {
      const others: NodeJS.ProcessEnv[] = [
        {}, { REPO_HARNESS_SEAT_REPOSITORY: repository },
        ...["worker", "council", "gatekeeper", "reviewer"].map(seat => ({ ...label, REPO_HARNESS_SEAT: seat })),
        ...[undefined, "", "0", "abc"].map(id => ({ ...label, REPO_HARNESS_SEAT_REPOSITORY: id })),
      ];
      for (const host of HOSTS) {
        for (const seat of others) {
          const found = sections(f, host, seat);
          expect(found.map(({ id }) => id), `${host} ${JSON.stringify(seat)}`).not.toContain("orchestrator-card");
          if (host !== "antigravity") expect(found).toHaveLength(2);
        }
      }
      const full = agySeatBrief("orchestrator", agyConfig);
      for (const [seat, payload] of [
        [{ ...label, REPO_HARNESS_SEAT_REPOSITORY: undefined }, {}],
        [label, { parent_conversation_id: "parent" }],
        [label, { root_conversation_id: "root" }],
      ] as const) {
        const found = sections(f, "antigravity", seat, payload);
        expect(found.map(({ id }) => id)).toEqual(["effective-state", "edit-guard-scope", "agy-seat-brief"]);
        expect(found[2]!.content).toBe(full);
      }
    } finally { f.cleanup(); }
  });

  test("Codex labels cannot replace a missing, failed or mismatched session binding", () => {
    const f = fixture("session-card-binding");
    try {
      const expected = ["effective-state", "edit-guard-scope"];
      const payload = { source: "startup", transcript_path: join(f.home, "card.jsonl") };
      expect(sections(f, "codex", label, payload).map(({ id }) => id)).toEqual(expected);
      const ids = (seat: NodeJS.ProcessEnv, response: mailbox.MailboxClientResponse) =>
        codexSections(f, seat, response, undefined, payload).map(({ id }) => id);
      expect(ids(label, { ok: false, error: "mail_caller_unbound" })).toEqual(expected);
      expect(ids(label, { ok: true, result: null })).toEqual(expected);
      for (const fields of [{ role: "worker" }, { thread_id: "issue:45" }, { repository_id: "0" }, { session_id: "parent" }]) {
        expect(ids({}, { ok: true, result: { assignment: { ...assignment, ...fields } } })).toEqual(expected);
        expect(ids(label, { ok: true, result: { assignment: { ...assignment, ...fields } } })).toEqual(expected);
      }
      for (const conflict of [{ REPO_HARNESS_SEAT: "worker-opus-high" }, { REPO_HARNESS_SEAT_REPOSITORY: repository + "1" }]) {
        expect(ids({ ...label, ...conflict }, { ok: true, result: { assignment } })).toEqual(expected);
      }
      for (const transcript_path of [null, "raw message", payload.transcript_path + "\nraw message"]) {
        codexSections(f, {}, { ok: true, result: { assignment } }, undefined, { ...payload, transcript_path });
      }
      expect(existsSync(sessionPath)).toBe(false);
      expect(ids({}, { ok: true, result: { assignment } })).toContain("orchestrator-card");
      const saved = readFileSync(sessionPath, "utf8");
      for (const fields of [{ role: "worker" }, { session_id: "parent" }]) {
        codexSections(f, label, { ok: true, result: { assignment: { ...assignment, ...fields } } }, undefined,
          { ...payload, transcript_path: join(f.home, "foreign.jsonl") });
        expect(readFileSync(sessionPath, "utf8")).toBe(saved);
      }
    } finally {
      rmSync(dirname(dirname(sessionPath)), { recursive: true, force: true });
      f.cleanup();
    }
  });

  test.skipIf(process.platform === "win32")("Codex refuses linked session files and directories without exposing either path", async () => {
    const f = fixture("session-card-links");
    const daemon = new MailboxDaemon(f.home);
    const directory = dirname(sessionPath);
    try {
      await daemon.start();
      const runCodex = codexHook(f, daemon);
      const target = join(f.home, "session.json");
      writeFileSync(target, "untouched");
      for (const kind of ["hardlink", "symlink", "directory"]) {
        if (kind === "directory") symlinkSync(f.home, directory);
        else {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          if (kind === "hardlink") linkSync(target, sessionPath);
          else symlinkSync(target, sessionPath);
        }
        const result = runCodex("card", "startup", join(f.home, "card.jsonl"));
        expect(result.status).toBe(0);
        expect(sessionStartContextOf(result)).toContain(ORCHESTRATOR_CARD);
        expect(result.stdout + result.stderr).not.toContain(f.home);
        expect(result.stdout + result.stderr).not.toContain(directory);
        expect(readFileSync(target, "utf8")).toBe("untouched");
        if (kind === "hardlink") expect(lstatSync(sessionPath).nlink).toBe(2);
        else expect(lstatSync(kind === "directory" ? directory : sessionPath).isSymbolicLink()).toBe(true);
        rmSync(directory, { recursive: true });
      }
    } finally {
      await daemon.stop();
      rmSync(dirname(directory), { recursive: true, force: true });
      f.cleanup();
    }
  }, 30_000);

  test("an oversized state keeps every notice, and only a host with the full launch brief reduces the card to a pointer", () => {
    const f = fixture("session-orchestrator-oversized");
    try {
      for (const host of HOSTS) {
        const guidance = "x".repeat(7_000);
        const session = host === "codex"
          ? codexSections(f, label, { ok: true, result: { assignment } }, guidance)
          : sections(f, host, label, {}, guidance);
        const found = [...session, noticeSection(100)];
        const context = budgetSessionContext(found);
        for (const { mandatory, content } of found) if (mandatory) expect(context, host).toContain(content);
        expect(context.includes(ORCHESTRATOR_CARD), host).toBe(host === "antigravity");
        expect(context.includes("[ContextRef:orchestrator-card] repo-harness-issue-flow references/orchestrator.md"), host).toBe(host !== "antigravity");
      }
    } finally { f.cleanup(); }
  });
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
