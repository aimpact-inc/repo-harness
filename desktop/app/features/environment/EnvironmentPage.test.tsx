import { describe, expect, open, test, type App } from "nsh/test";
import { decodeSetupSnapshot } from "@rh/core/setup/decode";
import { translate } from "../../i18n";

const CLAUDE = "status.adapter.claude";
const CODEX = "status.adapter.codex";
const openPage = () => open("../../test-entries/EnvironmentChatEntry.tsx", { platform: "macos", width: 1440, height: 1400 });
const said = (app: App) => app.texts().join("\n");
const draft = (app: App) => app.texts().find((line) => line.startsWith("draft:")) ?? "";

describe("Environment page", () => {
  test("saved draft is reviewed explicitly and removal is durable before the original Send", async()=>{
    const app=await openPage();
    await app.press("id:probe-seed-draft");
    await app.waitUntil(()=>app.texts().includes("saved:1"));
    await app.press("id:environment-chat-open");
    expect(draft(app)).toBe("draft:");
    expect(app.texts()).toContain("posts:0");
    await app.press("id:environment-draft-review");
    await app.waitFor("id:environment-draft-text");
    expect(draft(app)).toBe("draft:");
    await app.press("id:environment-draft-restore");
    await app.waitUntil(()=>draft(app).includes("Restorable owner draft"));
    expect(app.texts()).toContain("posts:0");
    await app.press("id:probe-toggle-draft-removal");
    await app.press("id:environment-chat-send");
    await app.waitUntil(()=>app.texts().includes(translate("en", "environment.chat.draft.unavailable")));
    expect(app.texts()).toContain("posts:0");
    expect(app.texts()).toContain("saved:1");
    expect(draft(app)).toContain("Restorable owner draft");
    await app.press("id:probe-toggle-draft-removal");
    await app.press("id:environment-chat-send");
    await app.waitUntil(()=>app.texts().includes("posts:1"));
    expect(app.texts()).toContain("saved:0");
  });

  test("unverified scope on a fresh controller with an existing draft cannot submit a duplicate",async()=>{
    const app=await openPage();
    await app.press("id:probe-seed-draft");
    await app.waitUntil(()=>app.texts().includes("saved:1"));
    await app.press("id:probe-toggle-draft-scope");
    await app.press("id:environment-chat-open");
    // Do not inspect or restore: the controller has never verified the stored scope.
    await app.type("id:environment-chat-input","Explicit owner message");
    await app.press("id:environment-chat-send");
    await app.waitUntil(()=>app.texts().includes(translate("en","environment.chat.draft.unavailable")));
    expect(app.texts()).toContain("posts:0");
    expect(app.texts()).toContain("saved:1");
    expect(draft(app)).toContain("Explicit owner message");
    await app.press("id:probe-toggle-draft-scope");
    await app.press("id:environment-chat-send");
    await app.waitUntil(()=>app.texts().includes("posts:1"));
    expect(app.texts()).toContain("saved:0");
  });

  test("the headline counts what to fix and what the agent has, and an ended turn hands the check back", async () => {
    const app = await openPage();
    expect(app.texts()).toContain(translate("en", "console.env.toFix", { fix: 2 }));
    expect(app.texts()).toContain(translate("en", "setup.checkTitle.status.adapter.claude"));
    // The warning is not in the count, so it has its own card.
    const lines = app.texts();
    const reminders = lines.indexOf(translate("en", "console.env.reminders"));
    expect(lines.indexOf(translate("en", "setup.checkTitle.status.adapter.codex"))).toBeLessThan(reminders);
    expect(lines.indexOf(translate("en", "setup.checkTitle.doctor.skill-projection"))).toBeGreaterThan(reminders);
    await app.press(`id:check-repair-${CLAUDE}`);
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-abort");
    expect(app.texts()).toContain(translate("en", "console.env.summary", { fix: 2, handed: 1 }));
    await app.press("id:environment-chat-abort");
    await app.waitFor(`id:check-recheck-${CLAUDE}`);
    expect(app.texts()).toContain(translate("en", "console.env.toFix", { fix: 2 }));
  });

  test("a check that no agent can take shows its command at once, and one that an agent takes shows it in the details", async () => {
    const app = await openPage();
    expect(app.texts()).toContain("rh update");
    expect(said(app)).not.toContain("rh install --target claude");
    expect(app.texts()).not.toContain("Claude hooks drift");
    await app.press(`id:check-details-${CLAUDE}`);
    expect(app.texts()).toContain("rh install --target claude --location global");
    expect(app.texts()).toContain("Claude hooks drift");
    expect(app.texts()).toContain("2 managed hooks differ");
  });

  test("a row names its problem in the owner's words and keeps the service title for the details", async () => {
    const title = "Host architecture projection configuration";
    const unknown = "Runtime capability: from_a_newer_service";
    const setup = decodeSetupSnapshot({
      projection_version: "repo-harness.setup.v3", status: "ready", reason: null, collected_at: "2026-12-21T00:00:00.000Z",
      setup_status: "attention", summary: { ok: 0, warn: 2, fail: 0, na: 0, needs_agent: 0 },
      checks: [
        { id: "doctor.architecture-projection", status: "warn", title, detail: "unreadable", command: null },
        { id: "runtime.from_a_newer_service", status: "warn", title: unknown, detail: "missing", command: null },
      ],
      hosts: ["claude", "codex", "pi", "antigravity"].map((host) => ({
        host, reported: false, adapter_check: null, detected: null, adapter: null, cli_version: null,
        ...(host === "pi" ? { package_check: null } : {}),
      })),
      skills: [], skill_roots: [], huacnlee_cargo: null, native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null }, install_selection: null, hooks: [], hook_usage: null, fleet: [],
    });
    const app = await open("../conversation/Conversation.fixture.tsx", {
      platform: "macos", width: 1440, height: 900, clock: { time: Date.UTC(2026, 11, 21) },
      network: { "*/api/v1/setup": { body: setup } },
    });
    await app.press("id:nav-item-environment");
    await app.waitFor("id:check-details-doctor.architecture-projection");
    expect(app.texts()).toContain(translate("en", "setup.checkTitle.doctor.architecture-projection"));
    expect(app.texts()).toContain(translate("en", "setup.check.unnamed"));
    expect(app.texts()).not.toContain(title);
    expect(app.texts()).not.toContain(unknown);
    await app.press("id:check-details-runtime.from_a_newer_service");
    expect(app.texts()).toContain(unknown);
    expect(app.texts()).not.toContain(title);
  });

  test("another repair replaces the filled text but keeps text that the owner wrote", async () => {
    const app = await openPage();
    await app.press(`id:check-repair-${CLAUDE}`);
    expect(app.texts()).toContain(translate("en", "console.env.prefilled"));
    await app.press(`id:check-repair-${CODEX}`);
    // The row and the badge of the chat name the check with the same words.
    const named = translate("en", "setup.checkTitle.status.adapter.codex");
    expect(app.texts().filter((line) => line === named).length).toBe(2);
    expect(draft(app)).toContain("Codex hooks drift");
    expect(draft(app)).not.toContain("Claude hooks drift");

    await app.type("id:environment-chat-input", "my own words");
    await app.press(`id:check-repair-${CLAUDE}`);
    expect(draft(app)).toContain("my own words");
    expect(draft(app)).not.toContain("Claude hooks drift");
    expect(app.texts()).toContain(translate("en", "console.env.draftKept"));
    expect(app.texts()).toContain("posts:0");
  });

  test("Machines shows the load of this machine and the Herdr machines, with a command only for the one that needs a sign-in", async () => {
    const app = await open("../../test-entries/Batch3BEntry.tsx", { platform: "macos", width: 1100, height: 900 });
    await app.press("id:environment-open-machines");
    expect(app.texts()).toContain(translate("en", "machines.online", { count: 2 }));
    const local = app.texts("id:machine-local").join(" ");
    expect(local).toContain("studio");
    expect(local).toContain(translate("en", "machines.seats", { count: 2 }));
    expect(local).toContain("45%");
    expect(local).toContain(translate("en", "machines.left", { left: "3 GB" }));
    expect(local).toContain(translate("en", "machines.left", { left: "502 GB" }));
    const mini = app.texts("id:machine-mini").join(" ");
    expect(mini).toContain(translate("en", "machines.left", { left: "60 GB" }));
    // The page has the last reading only, so it says from when.
    expect(mini).toContain(translate("en", "machines.readAt", { time: "" }).trim());
    expect(app.texts("id:machine-box").join(" ")).toContain(translate("en", "machines.state.needsLogin"));
    expect(app.texts().filter((line) => line.startsWith("hc machine"))).toEqual(["hc machine login box", "hc machine add user@host"]);
    expect(app.texts()).toContain(translate("en", "machines.dispatchLocal"));
  });

  test("Machines reads only while its area is open, and names a missing Herdr and an rh without the route", async () => {
    const report = {
      protocol: "repo-harness.machines.v1", read_at: "2026-12-21T00:00:00.000Z",
      local: { host: "studio", cpu: null, cores: 8, cpu_percent: null, memory: null, disk: null, seats: null },
      herdr: { state: "missing" },
    };
    const page = (network: Record<string, { status?: number; body: unknown }>) =>
      open("../conversation/Conversation.fixture.tsx", { platform: "macos", width: 1440, height: 900, network });
    const app = await page({ "*/api/v1/machines": { body: report } });
    await app.press("id:nav-item-environment");
    await app.waitFor("id:environment-open-machines");
    const reads = () => app.requests().filter((request) => request.url.endsWith("/api/v1/machines")).length;
    expect(reads()).toBe(0);
    await app.press("id:environment-open-machines");
    await app.waitFor("id:machine-local");
    expect(reads()).toBe(1);
    expect(app.texts()).toContain(translate("en", "machines.herdrMissing"));
    expect(app.texts().filter((line) => line === translate("en", "machines.unread")).length).toBe(3);
    expect(app.texts()).not.toContain("hc machine add user@host");

    const old = await page({ "*/api/v1/machines": { status: 404, body: { error: { code: "not_found", message: "" } } } });
    await old.press("id:nav-item-environment");
    await old.press("id:environment-open-machines");
    await old.waitFor("id:machines-unavailable");
  });

  test("Machines reads each connected machine on its own: the last load stays with its time until the new one is there", async () => {
    const load = (cpu_percent: number, read_at: string) => ({ cores: 8, cpu_percent, memory: null, disk: null, read_at });
    const remote = (name: string, state: string, last: unknown) => ({ name, host: name, state, version: "0.1.23", since: null, seats: 0, load: last });
    const answer = (name: string, reading: unknown) => ({ body: { protocol: "repo-harness.machine-load.v1", name, reading } });
    const app = await open("../conversation/Conversation.fixture.tsx", {
      platform: "macos", width: 1440, height: 900,
      network: {
        "*/api/v1/machines": { body: {
          protocol: "repo-harness.machines.v1", read_at: "2026-12-21T00:00:00.000Z",
          local: { host: "studio", cpu: null, cores: 8, cpu_percent: 1, memory: null, disk: null, seats: 0 },
          herdr: { state: "ready", machines: [
            remote("fast", "connected", null), remote("slow", "connected", load(33, "2026-12-20T00:00:00.000Z")),
            remote("mute", "connected", null), remote("away", "unreachable", null),
          ] },
        } },
        "*/api/v1/machines/fast/load": answer("fast", load(71, "2026-12-21T00:00:01.000Z")),
        "*/api/v1/machines/slow/load": { ...answer("slow", load(44, "2026-12-21T00:00:09.000Z")), delay: 1_500 },
        "*/api/v1/machines/mute/load": answer("mute", null),
      },
    });
    const row = (name: string) => app.texts(`id:machine-${name}`).join(" ");
    const old = translate("en", "machines.readAt", { time: "" }).trim();
    await app.press("id:nav-item-environment");
    await app.waitFor("id:environment-open-machines");
    await app.press("id:environment-open-machines");
    await app.waitFor("id:machine-fast");
    await app.waitUntil(() => row("fast").includes("71%"));
    expect(row("fast")).not.toContain(old);
    expect(row("slow")).toContain("33%");
    expect(row("slow")).toContain(old);
    expect(row("mute")).toContain(translate("en", "machines.unread"));
    expect(row("away")).toContain(translate("en", "machines.state.unreachable"));
    expect(app.requests().filter((request) => request.url.endsWith("/load")).length).toBe(3);
    await app.waitUntil(() => row("slow").includes("44%"));
    expect(row("slow")).not.toContain(old);
  });

  test("one list tells an installed runtime without hooks from a missing one, and an edit shows the save bar", async () => {
    const app = await openPage();
    await app.press("id:environment-open-agents");
    const row = (id: string) => app.texts(`id:env-runtime-${id}`).join(" ");
    expect(row("claude")).toContain("2.1.0");
    expect(row("claude")).toContain(translate("en", "console.env.host.attention"));
    // The probe found the Antigravity command, but nobody set it up for repo-harness.
    expect(row("antigravity")).toContain(translate("en", "console.env.host.unused"));
    expect(row("antigravity")).toContain(translate("en", "console.env.hooks.none"));
    expect(app.texts()).not.toContain(translate("en", "setup.host.notDetected"));
    expect(app.texts()).toContain(translate("en", "console.env.runtimesUnread"));

    const enable = `role:switch[${translate("en", "settings.enable", { runtime: "antigravity" })}]`;
    expect(app.shows("id:save-agents-settings")).toBe(false);
    await app.press(enable);
    expect(app.accessibility("id:save-agents-settings")?.disabled).toBe(false);
    await app.press("id:environment-open-overview");
    expect(app.shows("id:environment-mark-agents")).toBe(true);
    await app.press("id:environment-open-agents");
    await app.press(enable);
    expect(app.shows("id:save-agents-settings")).toBe(false);
    expect(app.shows("id:environment-mark-agents")).toBe(false);

    await app.press("id:environment-open-hooks");
    expect(app.texts()).toContain(translate("en", "console.env.hooks.none"));
    expect(app.texts()).not.toContain(translate("en", "setup.host.notDetected"));
  });

  test("values that no read gave say so, and the page offers no delete command", async () => {
    const app = await openPage();
    expect(app.texts()).toContain("rh worktrees list");
    expect(said(app)).not.toContain("rh worktrees clean");
    await app.press("id:environment-open-notify");
    expect(app.texts()).toContain(translate("en", "console.env.notRead"));
    expect(app.shows("id:environment-mark-notify")).toBe(false);
  });

  test("the tool calls of an ended turn fold", async () => {
    const app = await openPage();
    await app.press(`id:check-repair-${CLAUDE}`);
    await app.press("id:environment-chat-send");
    await app.waitFor("id:environment-chat-abort");
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.write"));
    await app.press("id:environment-chat-abort");
    await app.waitFor(`id:check-recheck-${CLAUDE}`);
    expect(app.texts()).not.toContain(translate("en", "environment.chat.tool.write"));
    await app.press("id:environment-chat-tools-22222222-2222-4222-8222-222222222222");
    expect(app.texts()).toContain(translate("en", "environment.chat.tool.write"));
  });

  test("one refresh of the open page reads the setup one time", async () => {
    const reads: string[] = [];
    const setup = decodeSetupSnapshot({
      projection_version: "repo-harness.setup.v3", status: "unavailable", reason: "setup_check_failed", collected_at: null,
      setup_status: null, summary: null, checks: [], hosts: [], skills: [], skill_roots: [], huacnlee_cargo: null, native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null }, install_selection: null,
      hooks: [], hook_usage: null, fleet: [],
    });
    const app = await open("../conversation/Conversation.fixture.tsx", {
      platform: "macos", width: 1440, height: 900, clock: { time: Date.UTC(2026, 11, 21) },
      network: { "*/api/v1/setup": (request) => { reads.push(request.url); return { body: setup }; } },
    });
    await app.press("id:nav-item-environment");
    await app.waitUntil(() => said(app).includes(translate("en", "setup.reason.setup_check_failed")));
    expect(reads.length).toBe(1);
    await app.press("id:header-refresh");
    await app.waitUntil(() => reads.length > 1);
    await app.clock!.runFor(2_000);
    expect(reads.length).toBe(2);
  });
});
