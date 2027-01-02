import { projectPmConfigRevision } from "@rh/core/board/pm-configuration";
import { unavailableSetupSnapshot } from "@rh/core/setup/decode";
import { SETUP_REPAIR_PATH } from "@rh/core/setup/repair";
import { describe, expect, open, test, type App, type OpenOptions } from "nsh/test";
import { classifyQuotaReading, decodeClaudeQuotaCapture } from "@rh/core/board/seats-dispatch/quota";
import { createAskQuestion, questionCard } from "@rh/core/board/attention-inbox/ask-question";
import type { BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type { ArchitectureContractDriftViewV1, PublicArchitectureDriftFindingV1 } from "@rh/core/operator/architecture-steward";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import { unavailableDevActivitySnapshot } from "@rh/core/dev-activity/decode";
import { sha256Hex } from "@rh/core/evidence/sha256";
import { unknownProjectToolDeclarations } from "@rh/core/setup/project-tools";
import { RUNTIME_OVERLAY_VERSION } from "@rh/core/operator/runtime-status";
import { translate } from "../i18n";
import { HOME_BOARD, homeActivity } from "../test-entries/home-board.fixture";

const ORIGIN = "http://127.0.0.1:43210";
const FIRST = "repo_0123456789abcdef";
const SECOND = "repo_fedcba9876543210";
const REPOSITORIES = [
  { repository_id: SECOND, display_name: "repo-harness-page" },
  { repository_id: FIRST, display_name: "repo-harness" },
];
const MANY = Array.from({ length: 20 }, (_, n) => ({
  repository_id: `repo_00000000000000${String(n).padStart(2, "0")}`, display_name: `project-${n}`,
}));
const TERMINALS = {
  projection_version: RUNTIME_OVERLAY_VERSION, status: "ready", reason: null, observed_at: "2026-12-20T03:15:00.000Z",
  source_epoch: 1, unclaimed: 0, badges: [], native_sources: [],
};
/**
 * A test clock without motion: each animated frame of a minute of test time costs real time on a slow runner. The tests
 * that move this clock open Docs first, because Home and Progress read again at every poll.
 */
const STILL_CLOCK: OpenOptions = { clock: {}, reducedMotion: true };
const zh = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("zh", key, values);

type HomeReply = BbsHomeV1 | string;
interface Shown { readonly id: string; readonly title: string; readonly body: string }

/** The whole console on stubbed transport, after its first refresh, in Chinese. */
async function openShell(
  home: HomeReply | (() => HomeReply),
  {
    repositories = REPOSITORIES as readonly object[] | (() => readonly object[]), replies = {} as Readonly<Record<string, object>>, slow = "",
    activity = (): object => homeActivity(Date.now()), dock = [] as string[], shown = [] as Shown[], options = {} as OpenOptions,
    nativeWrite = (_path:string,_body:string):{status:number;body:string}|null|Promise<{status:number;body:string}|null> => null, nativeUuid="request" as string|null, chosen = () => ({ ok: false, cancelled: true }) as object,
  } = {},
): Promise<App> {
  const app = await open("../test-entries/ReadyShell.tsx", {
    platform: "macos", width: 1280, height: 800, ...options,
    network: {
      [`${ORIGIN}/api/v1/repositories`]: () => ({
        body: {
          protocol: 1, kind: "operator_repositories", stale_registrations: 0,
          repositories: typeof repositories === "function" ? repositories() : repositories,
        },
      }),
      [`${ORIGIN}/api/v1/dev-activity`]: () => ({ body: activity() }),
      [`${ORIGIN}/api/v1/runtime/status`]: { body: TERMINALS },
      ...Object.fromEntries(Object.entries(replies).map(([path, body]) => [`${ORIGIN}/api/v1/${path}`, { body }])),
      // Longer than the poll of Home.
      ...(slow ? { [`${ORIGIN}/api/v1/${slow}`]: { delay: 40_000, body: slow === "dev-activity" ? activity() : {} } } : {}),
    },
    modules: {
      "repo-harness-native": {
        "OperatorHost.postWrite": (path:string,body:string) => {
          const custom=nativeWrite(path,body);if(custom)return custom;
          const reply = typeof home === "function" ? home() : home;
          return typeof reply === "string"
            ? { status: 503, body: JSON.stringify({ error: { code: reply, message: "private", next_action: "private" } }) }
            : { status: 200, body: JSON.stringify(reply) };
        },
        ...(nativeUuid===null?{}:{"OperatorHost.randomUuid":nativeUuid}),
        "OperatorHost.chooseRepository": chosen,
        "OperatorHost.setDockBadge": (label: string) => { dock.push(label); },
      },
      nsh: {
        "Notifications.permission": () => "granted",
        "Notifications.show": (notification: Shown) => { shown.push(notification); return true; },
      },
    },
  });
  await app.press("id:locale-toggle");
  await app.press("id:header-refresh");
  await app.waitUntil(() => !app.texts().includes(zh("repository.select")));
  return app;
}

/** Opens the repository switch of the title bar. */
async function openSwitch(app: App) {
  await app.press("id:header-repository");
  await app.waitFor("id:repository-list");
}

async function chooseRepository(app: App, id: string) {
  await openSwitch(app);
  await app.press(`id:repository-option-${id}`);
}

/** The title bar is the first text of the window. */
const breadcrumb = (app: App) => app.texts().slice(0, 2);
const says = (app: App, id: string, text: string) => app.shows(`id:${id} >> text:${text}`);

describe("Open repository", () => {
  const path = "/work/existing app";
  const added = { repository_id: "repo_00000000000000aa", display_name: "existing app" };
  const pickFolder = async (app: App) => {
    await openSwitch(app);
    await app.press("id:repository-open-folder");
  };

  test("ordinary New project from Bot and Code creates a real local repo and opens its persistent PM", async () => {
    for (const mode of ["bot", "code"] as const) {
      let picks=0;
      const created={repository_id:"repo_00000000000000ab",display_name:"fresh-app"};
      const writes: unknown[] = [];
      const app = await openShell(HOME_BOARD, {
        repositories: () => writes.length ? [...REPOSITORIES, created] : REPOSITORIES,
        chosen: () => { picks++; return {ok:true,cancelled:false,value:"/work"}; },
        nativeWrite: (to, body) => {
          if (to !== "/api/v1/repositories/create") return null;
          writes.push(JSON.parse(body));
          return {status:200,body:JSON.stringify({repository_id:created.repository_id,path:"/work/fresh-app"})};
        },
      });
      if(mode==="code") {
        await app.press("id:mode-code");
        await app.waitFor("id:rail-new-project");
        await app.press("id:rail-new-project");
      } else {
        await openSwitch(app);
        await app.press("id:repository-new-project");
      }
      await app.waitFor("id:new-project-create-local");
      expect(app.shows("id:new-project-plans")).toBe(false);
      expect(app.texts().some(text=>text.startsWith("rh run init-project"))).toBe(false);
      await app.clear("id:new-project-name");
      await app.type("id:new-project-name", "fresh-app");
      await app.press("id:new-project-create-local");
      await app.waitFor("id:project-pm-page");
      await app.waitUntil(()=>breadcrumb(app)[0]===created.display_name);
      expect(picks).toBe(1);
      expect(writes).toEqual([{request_id:"request",parent:"/work",name:"fresh-app"}]);
      expect(app.shows("id:rail-project-"+created.repository_id+"-pm")).toBe(true);
    }
  });

  test("registers the chosen folder and opens it; a cancel writes nothing", async () => {
    const writes: unknown[] = [];
    let picks = 0;
    const app = await openShell(HOME_BOARD, {
      repositories: () => (writes.length > 0 ? [...REPOSITORIES, added] : REPOSITORIES),
      replies: { [`repositories/${added.repository_id}/questions`]: { protocol: 1, kind: "operator_questions", repository_id: added.repository_id, questions: [] } },
      chosen: () => (picks++ === 0 ? { ok: false, cancelled: true } : { ok: true, cancelled: false, value: path }),
      nativeWrite: (to, body) => {
        if (to !== "/api/v1/repositories/open") return null;
        writes.push(JSON.parse(body));
        return { status: 200, body: JSON.stringify({ repository_id: added.repository_id }) };
      },
    });
    await pickFolder(app);
    await app.waitUntil(() => picks === 1 && !app.shows("id:repository-list"));
    expect(writes).toEqual([]);
    expect(app.shows("id:open-repository-dialog")).toBe(false);
    await pickFolder(app);
    await app.waitUntil(() => breadcrumb(app)[0] === added.display_name);
    expect(writes).toEqual([{ request_id: "request", path }]);
    // Opening the folder refreshes the same verified host registry that owns the question feed.
    await app.waitUntil(() => app.requests().some(request => request.url.endsWith(`/repositories/${added.repository_id}/questions`)));
  });

  test("a folder without repo-harness is set up with one press; a failed setup shows its reason and can run again", async () => {
    const calls: string[] = [];
    const error = (code: string, message: string) => JSON.stringify({ error: { code, message, next_action: "private" } });
    const app = await openShell(HOME_BOARD, {
      repositories: () => (calls.length === 3 ? [...REPOSITORIES, added] : REPOSITORIES),
      chosen: () => ({ ok: true, cancelled: false, value: path }),
      nativeWrite: (to, body) => {
        if (!to.startsWith("/api/v1/repositories/")) return null;
        expect(JSON.parse(body).path).toBe(path);
        calls.push(to.slice("/api/v1/repositories/".length));
        if (calls.length === 1) return { status: 409, body: error("repository_not_adopted", "private") };
        if (calls.length === 2) return { status: 422, body: error("repository_setup_failed", "disk is full") };
        return { status: 200, body: JSON.stringify({ repository_id: added.repository_id }) };
      },
    });
    await pickFolder(app);
    await app.waitFor("id:open-repository-dialog");
    expect(app.texts()).toContain(zh("openRepository.notAdopted"));
    expect(app.texts()).toContain(path);
    expect(app.texts()).not.toContain("private");
    expect(calls).toEqual(["open"]);
    await app.press("id:open-repository-setup");
    await app.waitFor("text:disk is full");
    await app.press("id:open-repository-setup");
    await app.waitUntil(() => breadcrumb(app)[0] === added.display_name);
    expect(app.shows("id:open-repository-dialog")).toBe(false);
    expect(calls).toEqual(["open", "setup", "setup"]);
  });
});

describe("Sidebar", () => {
  test("the zoom shortcuts change the text size between its limits, and back to normal", async () => {
    const app = await openShell(HOME_BOARD);
    const height = () => app.layout(`id:header-repository >> text:${app.texts()[0]!}`)!.height;
    const normal = height();
    await app.keyboard.press("mod+minus");
    await app.waitUntil(() => height() < normal);
    await app.keyboard.press("mod+0");
    await app.waitUntil(() => height() === normal);
    await app.keyboard.press("mod+plus");
    await app.waitUntil(() => height() > normal);
    const larger = height();
    await app.keyboard.press("mod+shift+plus");
    await app.waitUntil(() => height() > larger);
    for (let press = 0; press < 4; press += 1) await app.keyboard.press("mod+plus");
    await app.waitUntil(() => Math.abs(height() / normal - 1.25) < 0.05);
    await app.keyboard.press("mod+0");
    await app.waitUntil(() => height() === normal);
  });

  test("lists each repository with one short state, the waiting one first, and counts the waits on Home and the Dock", async () => {
    const dock: string[] = [];
    const app = await openShell(HOME_BOARD, { dock });
    await openSwitch(app);
    await app.waitFor(`id:repository-option-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(app, `repository-option-${SECOND}`, zh("console.repo.stale"))).toBe(true);
    expect(app.layout(`id:repository-option-${FIRST}`)!.y).toBeLessThan(app.layout(`id:repository-option-${SECOND}`)!.y);
    // The second repository did not report its count, so the two known waits are not the total.
    expect(says(app, "nav-item-home", "2+")).toBe(true);
    expect(app.texts().filter((text) => text === "2+").length).toBe(1);
    expect(dock.at(-1)).toBe("2+");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:repository-list"));
    await app.press("id:nav-item-home");
    await app.waitFor(`text:${zh("home.waits.known", { count: 2 })}`);

    // A registered repository without a card in the reply has an unknown count too.
    const partial = await openShell({
      ...HOME_BOARD, status: "1 repositories, 1 owner waits", recent_merges: [],
      repositories: HOME_BOARD.repositories.slice(0, 1), owner_waits: HOME_BOARD.owner_waits.slice(0, 1),
    });
    await openSwitch(partial);
    await partial.waitFor(`id:repository-option-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(partial, "nav-item-home", "1+")).toBe(true);
  });

  test("a stopped service shows its repair on Home, and no repository or badge reads zero", async () => {
    const dock: string[] = [];
    const app = await openShell("supervisor_not_running", { dock });
    await app.waitUntil(() => dock.length > 0);
    for (const text of ["0", zh("console.repo.idle"), "private"]) expect(app.texts()).not.toContain(text);
    expect([...new Set(dock)]).toEqual(["?"]);
    await app.waitFor("text:rh board supervisor");
    expect(app.shows("id:home-page")).toBe(true);
  });

  test("the background read brings late pull requests, and Environment has the hc repair of lost terminals", async () => {
    const quiet: BbsHomeV1 = {
      status: "1 repositories, 0 owner waits", next_check_at: null, owner_waits: [], recent_merges: [],
      repositories: [{ ...HOME_BOARD.repositories[0]!, owner_waits: 0, next_check_at: null }],
    };
    const dock: string[] = [];
    let collected = false;
    let late = 0;
    const well = await openShell(quiet, {
      repositories: REPOSITORIES.slice(1), dock, options: STILL_CLOCK, activity: () => (collected ? (late++, homeActivity(Date.now())) : unavailableDevActivitySnapshot()),
    });
    await well.waitUntil(() => dock.at(-1) === "");
    // The service had collected nothing at the first read. The background read brings the rest without a press.
    await well.press("id:nav-item-docs");
    collected = true;
    await well.clock!.runFor(61_000);
    await well.waitUntil(() => late > 0);

    const versions = { expected: { min_version: "0.9.1" }, actual: { version: "0.8.0" } };
    const partial: string[] = [];
    const app = await openShell(quiet, {
      dock: partial,
      replies: {
        "runtime/status": {
          ...TERMINALS, status: "unavailable", observed_at: null, reason: { code: "hc_version_mismatch", ...versions },
        },
        "bot-access": {
          protocol: 2, kind: "operator_bot_access", observed_at: "2026-12-20T03:15:00.000Z",
          hc: {
            state: "ok", version: { state: "ok", value: { state: "mismatch", ...versions } },
            herdr_app: { state: "not_pinned" }, terminals: { state: "unavailable", reason: "hc_version_mismatch" },
          },
          notify: { state: "unavailable", reason: "notify_status_pending" },
        },
      },
    });
    // The second repository has no report, so zero known waits are not zero.
    await app.waitUntil(() => partial.length > 0);
    expect([...new Set(partial)]).toEqual(["?"]);
    await app.press("id:nav-item-environment");
    await app.press("id:environment-open-notify");
    await app.waitFor("text:hc update --version 0.9.1");
    expect(app.texts()).toContain("hc server restart");
  });

  test("the footer shows what is left of the week at each maker, and a press opens the quota area", async () => {
    const weekly = (used: number, state: string) => ({
      window: "weekly", window_minutes: 10080, used_percent: used, resets_at: "2026-12-24T00:00:00.000Z",
      elapsed_percent: 50, pace: 0, state, reason: null,
    });
    const account = (id: string, source: string, state: string, windows: object[]) =>
      ({ account: id, source, observed_at: "2026-12-20T03:15:00.000Z", state, reason: null, windows });
    const app = await openShell(HOME_BOARD, {
      replies: {
        quota: {
          protocol: "repo-harness.quota.v1", read_at: "2026-12-20T03:15:00.000Z",
          accounts: [
            account("claude", "claude_capture_file", "exhausted", [weekly(98, "exhausted")]),
            account("chatgpt", "codex_app_server", "normal", [weekly(45, "normal")]),
            account("agy_gemini", "agy_usage", "unknown", []),
          ],
        },
      },
    });
    await app.waitFor("id:rail-quota-claude >> text:2%");
    expect(says(app, "rail-quota-codex", "55%")).toBe(true);
    // No reading is not zero.
    expect(says(app, "rail-quota-antigravity", "–")).toBe(true);
    await app.press("id:rail-quota-codex");
    await app.waitFor("id:environment-block-quota");
  });

  test("a stale weekly balance is an upper bound, and the Antigravity label identifies only Gemini", async () => {
    const observedAt = "2026-12-20T02:15:00.000Z";
    const app = await openShell(HOME_BOARD, {
      replies: {
        quota: {
          protocol: "repo-harness.quota.v1", read_at: "2026-12-20T03:15:00.000Z",
          accounts: [{
            account: "agy_gemini", source: "agy_usage", observed_at: observedAt,
            state: "unknown", reason: "reading older than 30 min",
            windows: [{
              window: "weekly", window_minutes: 10080, used_percent: 45.7, resets_at: "2026-12-24T00:00:00.000Z",
              elapsed_percent: null, pace: null, state: "unknown", reason: "reading older than 30 min",
            }],
          }],
        },
      },
    });
    await app.waitFor("id:rail-quota-antigravity >> text:≤55%");
    const bound = zh("rail.quota.atMost", { account: zh("setup.quota.account.agy_gemini"), percent: 55 });
    await app.waitFor(`label:${bound} · ${zh("rail.quota.observedAt", { time: observedAt })}`);
    expect(says(app, "rail-quota-claude", "–")).toBe(true);
    expect(says(app, "rail-quota-codex", "–")).toBe(true);
  });

  test("Home and current project share one question read before the delayed Dev Activity reply; a later poll is not a duplicate",async()=>{
    const id="shared-question";
    const card=questionCard(createAskQuestion({question_id:id,repository_id:"77",thread_id:"fixture",issue:213,
      question:"Shared observed question",boundary:"ordinary",choices:[{id:"yes",label:"Yes"}],created_at:"2026-12-20T03:15:00Z"}));
    const board={...HOME_BOARD,owner_waits:[HOME_BOARD.owner_waits[0]!,{...HOME_BOARD.owner_waits[1]!,id:sha256Hex(id)}]};
    const app=await openShell(board,{options:STILL_CLOCK,slow:"dev-activity",replies:{[`repositories/${SECOND}/questions`]:{protocol:1,kind:"operator_questions",repository_id:SECOND,questions:[card]}}});
    const reads=()=>app.requests().filter(request=>request.url.endsWith(`/repositories/${SECOND}/questions`)).length;
    // Progress also renders answer cards; it must consume the same app-owned read.
    await app.press("id:nav-item-board");
    await app.waitFor(`id:question-${id}`);expect(reads()).toBe(1);
    await app.press("id:nav-item-home");await app.press("id:home-waits-more");await app.waitFor("text:Shared observed question");
    expect(reads()).toBe(1);
    await app.clock!.runFor(3_001);await app.waitUntil(()=>reads()===2);expect(reads()).toBe(2);
  });

  test("an old host registry response cannot replace a newer host observation",async()=>{
    const replaced="http://127.0.0.1:43211";
    const registry=(repositories:readonly object[])=>({protocol:1,kind:"operator_repositories",repositories,stale_registrations:0});
    const app=await open("../test-entries/RegistryRefreshEntry.tsx",{
      ...STILL_CLOCK,platform:"macos",width:800,height:600,
      network:{
        [`${ORIGIN}/api/v1/repositories`]:{delay:40_000,body:registry([REPOSITORIES[1]!])},
        [`${ORIGIN}/api/v1/dev-activity`]:{body:homeActivity(Date.now())},
        [`${replaced}/api/v1/repositories`]:{body:registry([REPOSITORIES[0]!])},
        [`${replaced}/api/v1/dev-activity`]:{delay:40_000,body:homeActivity(Date.now())},
      },
    });
    await app.press("id:registry-old");
    await app.waitUntil(()=>app.requests().some(request=>request.url===`${ORIGIN}/api/v1/repositories`));
    await app.press("id:registry-new");
    await app.waitFor(`text:new:${SECOND}`);
    expect(app.texts()).toContain("registry settled");
    await app.clock!.runFor(40_001);
    await app.waitFor("text:refresh settled");
    expect(app.texts()).toContain(`new:${SECOND}`);
    expect(app.texts()).not.toContain(`old:${FIRST}`);
  });

  test("an aged exhausted weekly reading displays an upper bound and its observation time", async () => {
    const readAt = "2026-12-20T03:15:00.000Z", observedAt = "2026-12-20T02:15:00.000Z";
    const account = classifyQuotaReading(decodeClaudeQuotaCapture({ observed_at: observedAt, rate_limits: {
      seven_day: { used_percentage: 98, resets_at: Date.parse("2026-12-24T00:00:00.000Z") / 1000 },
    } }), Date.parse(readAt));
    expect(account.state).toBe("exhausted");
    const app = await openShell(HOME_BOARD, {
      replies: { quota: { protocol: "repo-harness.quota.v1", read_at: readAt, accounts: [account] } },
    });
    await app.waitFor("id:rail-quota-claude >> text:≤2%");
    const bound = zh("rail.quota.atMost", { account: "Claude Code", percent: 2 });
    await app.waitFor(`label:${bound} · ${zh("rail.quota.observedAt", { time: observedAt })}`);
    expect(says(app, "rail-quota-codex", "–")).toBe(true);
  });

  test("the widest quota numbers stay inside the sidebar at each text size", async () => {
    const weekly = { window: "weekly", window_minutes: 10080, used_percent: 0, resets_at: "2026-12-24T00:00:00.000Z", elapsed_percent: null, pace: null, state: "unknown", reason: "reading older than 30 min" };
    const app = await openShell(HOME_BOARD, { replies: { quota: {
      protocol: "repo-harness.quota.v1", read_at: "2026-12-20T03:15:00.000Z",
      accounts: [["claude", "claude_capture_file"], ["chatgpt", "codex_app_server"], ["agy_gemini", "agy_usage"]].map(([account, source]) =>
        ({ account, source, observed_at: "2026-12-20T02:15:00.000Z", state: "unknown", reason: "reading older than 30 min", windows: [weekly] })),
    } } });
    const edge = () => { const box = app.layout("id:rail-quota-antigravity")!; return box.x + box.width; };
    await app.waitFor("id:rail-quota-antigravity >> text:≤100%");
    expect(edge()).toBeLessThanOrEqual(256);
    for (let press = 0; press < 3; press += 1) await app.keyboard.press("mod+plus");
    await app.waitUntil(() => app.layout("id:rail-quota-antigravity")!.width > 60);
    expect(edge()).toBeLessThanOrEqual(256);
  });

  test("a new wait is announced one time, and what waited at the first report of a repository is not", async () => {
    const [first, second] = HOME_BOARD.repositories as [BbsHomeV1["repositories"][number], BbsHomeV1["repositories"][number]];
    const [deploy, question] = HOME_BOARD.owner_waits as [BbsHomeV1["owner_waits"][number], BbsHomeV1["owner_waits"][number]];
    // The question on #214 is older than the release, so the notification of both names the question.
    const release = {
      ...deploy, target_number: 126, category: "release_set_go", id: "c".repeat(64), created_at: "2026-12-20T03:10:00.000Z",
    } as const;
    const unread = { ...question, repository_id: "42", target_number: 214, id: "d".repeat(64) };
    const card = questionCard(createAskQuestion({
      question_id: "ask-215", repository_id: "77", thread_id: "thread", issue: 215, question: "Which server first?",
      boundary: "ordinary", choices: [{ id: "shared", label: "Shared" }, { id: "own", label: "Own" }],
      created_at: "2026-12-20T03:15:00.000Z",
    }));
    const asked = { ...question, target_number: 215, id: sha256Hex("ask-215") };
    let board: HomeReply = {
      ...HOME_BOARD, status: "1 repositories, 1 owner waits", repositories: [first], owner_waits: [deploy], recent_merges: [],
    };
    const dock: string[] = [];
    const shown: Shown[] = [];
    const app = await openShell(() => board, {
      dock, shown, options: STILL_CLOCK, slow: `repositories/${FIRST}/questions`,
      replies: {
        [`repositories/${SECOND}/questions`]: {
          protocol: 1, kind: "operator_questions", repository_id: SECOND, questions: [card],
        },
      },
    });
    const bodies = () => shown.map(({ title, body }) => [title, body]);
    await app.waitUntil(() => dock.at(-1) === "1+");
    expect(shown).toEqual([]);
    await app.press("id:nav-item-docs");

    board = {
      ...board, status: "2 repositories, 4 known owner waits",
      repositories: [{ ...first, owner_waits: 3 }, second], owner_waits: [deploy, release, unread, question],
    };
    await app.clock!.runFor(31_000);
    expect(dock.at(-1)).toBe("4+");
    // The text of the question on #214 does not arrive, and it holds the release for one poll only.
    expect(shown).toEqual([]);
    await app.clock!.runFor(31_000);
    const announced = [[
      zh("home.notify.many", { count: 2 }), `${zh("home.wait.ordinary", { item: "#214" })}\nrepo-harness`,
    ]];
    expect(bodies()).toEqual(announced);

    const complete: BbsHomeV1 = {
      ...board, status: "2 repositories, 4 owner waits",
      repositories: [
        { ...first, owner_waits: 2 },
        { ...second, freshness: "fresh", owner_waits: 2, parents: second.parents.map((row) => ({ ...row, freshness: "fresh" })) },
      ],
      owner_waits: [deploy, release, question, asked],
    };
    board = "supervisor_not_running";
    await app.clock!.runFor(31_000);
    expect(dock.at(-1)).toBe("?");
    board = complete;
    await app.press("id:header-refresh");
    await app.waitUntil(() => dock.at(-1) === "4");
    expect(says(app, "nav-item-home", "4")).toBe(true);
    await app.press("id:nav-item-home");
    await app.waitFor(`text:${zh("home.waits.some", { count: 4 })}`);
    await app.press("id:home-waits-more");
    // The board names a question before its text arrives. The notification waits for the text.
    await app.waitFor("text:Which server first?");
    expect(bodies()).toEqual([...announced, ["Repo Harness", "Which server first?\nrepo-harness-page · #215"]]);
  });

  test("a press opens the Progress room, and a page of one repository stays open", async () => {
    const app = await openShell(HOME_BOARD);
    await app.press("id:nav-item-environment");
    expect(breadcrumb(app)).toEqual(["repo-harness-page", zh("nav.environment")]);
    await chooseRepository(app, SECOND);
    await app.waitUntil(() => !app.shows("id:repository-list"));
    expect(breadcrumb(app)).toEqual(["repo-harness-page", zh("nav.board")]);
    await app.press("id:nav-item-docs");
    await chooseRepository(app, FIRST);
    expect(breadcrumb(app)).toEqual(["repo-harness", zh("nav.docs")]);
  });

  test("switches projects from the real header while staying on Tools", async () => {
    const project = (repository_id:string, skill:string) => ({protocol:1,kind:"project_tool_declarations",repository_id,...unknownProjectToolDeclarations(),claude_skill_folders:[skill]});
    const app=await openShell(HOME_BOARD,{replies:{
      [`repositories/${FIRST}/tool-declarations`]:project(FIRST,"first-only-skill"),
      [`repositories/${SECOND}/tool-declarations`]:project(SECOND,"second-only-skill"),
    }});
    await app.press("id:nav-item-tools");
    expect(app.shows("id:environment-page")).toBe(false);
    await app.press("id:tools-scope-project");
    await chooseRepository(app,FIRST);
    await app.waitFor("text:first-only-skill");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(breadcrumb(app)).toEqual(["repo-harness",zh("nav.tools")]);
    await app.press("id:tools-tab-mcp");
    expect(app.shows("text:first-only-skill")).toBe(false);
    await app.press("id:tools-tab-skills");
    await app.waitFor("text:first-only-skill");
    await chooseRepository(app,SECOND);
    await app.waitFor("text:second-only-skill");
    expect(app.shows("id:tools-page")).toBe(true);
    expect(app.shows("text:first-only-skill")).toBe(false);
    expect(breadcrumb(app)).toEqual(["repo-harness-page",zh("nav.tools")]);
  });

  test("a long list scrolls, and a search opens the first match", async () => {
    const app = await openShell("supervisor_not_running", { repositories: MANY });
    await openSwitch(app);
    const last = `id:repository-option-${MANY[19]!.repository_id}`;
    expect(app.layout(last)!.clipped).toBe(true);
    await app.scroll("id:repository-list", 2_000);
    await app.waitUntil(() => !app.layout(last)!.clipped);
    await app.type("id:repository-search", "nothing");
    await app.waitFor(`text:${zh("header.repositories.none")}`);
    await app.clear("id:repository-search");
    await app.type("id:repository-search", "project-12");
    await app.waitUntil(() => !app.shows(last));
    await app.keyboard.press("enter");
    await app.waitUntil(() => breadcrumb(app)[0] === "project-12");
  });

  test("the title bar switches the repository while the sidebar is collapsed", async () => {
    const app = await openShell(HOME_BOARD);
    await app.press("id:nav-item-architecture");
    await chooseRepository(app, FIRST);
    expect(breadcrumb(app)).toEqual(["repo-harness", zh("nav.architecture")]);
    // The narrow rail keeps one entry for each project, and names the one that is open.
    expect(app.texts(`id:rail-project-${FIRST}-pm`)).toEqual(["RH"]);
    expect(app.texts(`id:rail-project-${SECOND}-pm`)).toEqual(["RHP"]);
    await app.press(`id:rail-project-${SECOND}-pm`);
    await app.waitFor("id:project-pm-page");
    expect(breadcrumb(app)).toEqual(["repo-harness-page", zh("nav.pm")]);
  });

  test("the Bot rail lists flat project entries and the right edge opens the selected PM directly", async () => {
    const seat = (address: string, label: string, more: object = {}) => ({
      address, name: null, agent: "codex", state: "live", status: "idle", status_kind: "idle", status_msg: null,
      status_ms: 1_000, turn: 1, where: null, branch: null, seat_status: "observed", seat: label, issue: null, pr: null,
      parent: null, ...more,
    });
    const seats = (rows: readonly object[]) => ({
      protocol: 1, kind: "repo-harness.board-seats", observed_at: "2026-12-20T03:15:00.000Z", repository_id: "42", seats: rows,
    }) as BoardSeatsV1;
    const app = await openShell(HOME_BOARD, {
      replies: {
        [`repositories/${SECOND}/board/seats`]: seats([]),
        [`repositories/${FIRST}/board/seats`]: seats([
          seat("t3", "gatekeeper"),
          seat("t2", "worker-opus-high", { issue: 812 }),
          seat("t4", "worker-neon-high", { issue: 813, status: "blocked", status_kind: "blocked" }),
          seat("t5", "worker-neon-high", { issue: 813 }),
          seat("t1", "orchestrator"),
        ]),
      },
    });
    const project = (id: string) => `id:rail-project-${id}-pm`;
    await app.waitUntil(() => says(app, `rail-project-${FIRST}-pm`, zh("console.repo.waits", { count: 1 })));
    // Live workers never create a nested Bot sidebar. The chevron is part of the row.
    for (const address of ["t1", "t2", "t3", "t4", "t5"]) expect(app.shows(`id:rail-chat-${address}`)).toBe(false);
    expect(app.shows(`id:rail-project-${FIRST}-toggle`)).toBe(false);
    const first = app.layout(project(FIRST))!;
    await app.press(project(FIRST), { position: { x: first.width - 9, y: first.height / 2 } });
    await app.waitFor("id:project-pm-page");
    expect(app.accessibility(project(FIRST))?.selected).toBe(true);
    expect(app.accessibility(project(SECOND))?.selected).toBe(false);
    expect(app.shows("id:conversation-page")).toBe(false);
    await app.press("id:nav-item-home");
    await app.press(project(SECOND));
    await app.waitFor("id:project-pm-page");
    expect(app.accessibility(project(SECOND))?.selected).toBe(true);
    expect(app.accessibility(project(FIRST))?.selected).toBe(false);
    expect(app.shows("id:conversation-page")).toBe(false);
    expect(app.shows("id:rail-chat-t4")).toBe(false);
  });
  test("a project row opens logical PM and shares the selected scope with Whiteboard, never a Worker grant",async()=>{
    const writes:{path:string;body:Record<string,unknown>}[]=[];
    const grantCalls:string[]=[];
    const app=await openShell(HOME_BOARD,{options:STILL_CLOCK,nativeUuid:"00000000-0000-4000-8000-000000000001",nativeWrite:(path,body)=>{
      if(path.startsWith("/api/v1/conversation/"))grantCalls.push(path);
      if(!path.includes("/pm-chat/"))return null;
      const request=JSON.parse(body);writes.push({path,body:request});
      if(path.endsWith("/read"))return {status:200,body:JSON.stringify({thread:{
        repository_id:path.includes(FIRST)?"101":"202",pm_id:"pm",thread_id:"main",registered_workers:null,
        entries:[],first_unresolved:null,blocked_by_other_identity:false,next_before_seq:null,
        mailbox_route:{state:"logical_active"}
      },approvals:[]})};
      if(path.endsWith("/messages"))return {status:200,body:JSON.stringify({protocol:1,kind:"operator_pm_chat_accepted",turn_id:request.request_id})};
      return {status:503,body:"{}"};
    }});
    await app.press(`id:rail-project-${FIRST}-pm`);
    await app.waitFor("id:project-pm-page");
    await app.waitUntil(()=>writes.some(row=>row.path.includes(FIRST)&&row.path.endsWith("/read")));
    expect(writes[0]?.body).toEqual({include_approvals:true});
    expect(app.shows("id:conversation-page")).toBe(false);
    await app.type("id:pm-input","Draft A");
    const reads=()=>writes.filter(row=>row.path.endsWith("/read")).length;
    const before=reads();
    await app.press("id:nav-item-whiteboard");
    await app.waitFor("id:whiteboard-page");
    await app.waitFor("id:pm-input");
    expect(app.value("id:pm-input")).toBe("Draft A");
    expect(reads()).toBe(before);
    // Whiteboard collapses the rail by default; expand it before returning.
    if(!app.shows(`id:rail-project-${FIRST}-pm`))await app.press("id:nav-rail-toggle");
    await app.press(`id:rail-project-${FIRST}-pm`);
    await app.waitFor("id:project-pm-page");
    expect(app.value("id:pm-input")).toBe("Draft A");
    expect(reads()).toBe(before);
    const sameProject = app.layout(`id:rail-project-${FIRST}-pm`)!;
    await app.press(`id:rail-project-${FIRST}-pm`, {position:{x:sameProject.width-9,y:sameProject.height/2}});
    expect(app.shows("id:project-pm-page")).toBe(true);
    expect(app.value("id:pm-input")).toBe("Draft A");
    await app.press(`id:rail-project-${SECOND}-pm`);
    await app.waitFor("id:project-pm-page");
    await app.waitUntil(()=>writes.some(row=>row.path.includes(SECOND)&&row.path.endsWith("/read")));
    expect(app.value("id:pm-input")).toBe("");
    await app.press(`id:rail-project-${FIRST}-pm`);
    await app.waitUntil(()=>app.value("id:pm-input")==="Draft A");
    expect(writes.filter(row=>row.path.endsWith("/messages"))).toHaveLength(0);
    await app.press("id:pm-send");
    await app.waitUntil(()=>writes.some(row=>row.path.endsWith("/messages")));
    expect(grantCalls).toEqual([]);
    expect(writes.filter(row=>row.path.endsWith("/messages"))).toEqual([{path:`/api/v1/repositories/${FIRST}/pm-chat/messages`,
      body:{request_id:"00000000-0000-4000-8000-000000000001",text:"Draft A",quotes:[]}}]);
  });

  const repairPmConfig=(path:string,configured:boolean)=>{
    const id=path.includes(FIRST)?FIRST:SECOND, repository_id=id===FIRST?"101":"202";
    const github="example/pm";
    const pm=configured?{repository:github,repository_database_id:Number(repository_id),pm_id:"pm",bot_id:null,brains:[{harness:"pi",model:"fixture/model"}]}:null;
    return {status:200,body:JSON.stringify({registration_id:id,repository_id,github,pm,pm_config_revision:pm?projectPmConfigRevision(pm):null,config_revision:"sha256:"+"a".repeat(64)})};
  };
  test("Environment's complex repair sends an ordinary input to the current PM without consuming the separate draft",async()=>{
    const writes:{path:string;body:Record<string,unknown>}[]=[];
    let refused=false;
    const check={id:"status.adapter.claude",status:"needs_agent",title:"Claude adapter mismatch",detail:"Current local installation has drift",command:null};
    const setup={...unavailableSetupSnapshot(),status:"ready",reason:null,collected_at:"2027-01-02T00:00:00Z",setup_status:"attention",summary:{ok:0,warn:0,fail:0,na:0,needs_agent:1},checks:[check],hosts:["claude","codex","pi","antigravity"].map(host=>({host,reported:false,adapter_check:null,detected:null,adapter:null,cli_version:null,...(host==="pi"?{package_check:null}:{})}))};
    const app=await openShell(HOME_BOARD,{options:STILL_CLOCK,nativeUuid:null,replies:{setup},nativeWrite:(path,body)=>{
      if(path.endsWith("/pm-configuration/read"))return repairPmConfig(path,true);
      if(path!==SETUP_REPAIR_PATH&&!path.includes("/pm-chat/"))return null;
      const request=JSON.parse(body);writes.push({path,body:request});
      if(path===SETUP_REPAIR_PATH)return {status:200,body:JSON.stringify({check_id:check.id,outcome:"not_deterministic",observation:check,collected_at:setup.collected_at})};
      if(path.endsWith("/read"))return {status:200,body:JSON.stringify({thread:{repository_id:path.includes(FIRST)?"101":"202",pm_id:"pm",thread_id:"main",registered_workers:null,entries:[],first_unresolved:null,blocked_by_other_identity:false,next_before_seq:null,mailbox_route:{state:"logical_active"}},approvals:[],...(request.pending?{pending_receipt:null}:{})})};
      if(!refused){refused=true;return {status:503,body:JSON.stringify({error:{code:"supervisor_unavailable_before_request",message:"Not ready",next_action:"Retry"}})};}
      return {status:200,body:JSON.stringify({protocol:1,kind:"operator_pm_chat_accepted",turn_id:request.request_id})};
    }});
    await app.press(`id:rail-project-${FIRST}-pm`);
    await app.waitFor("id:pm-input");await app.type("id:pm-input","Unrelated draft A");
    await app.press("id:nav-item-environment");await app.waitFor(`id:check-repair-${check.id}`);await app.press(`id:check-repair-${check.id}`);
    await app.waitFor("id:pm-repair-retry");expect(app.value("id:pm-input")).toBe("Unrelated draft A");
    await app.press("id:pm-repair-retry");
    await app.waitUntil(()=>writes.filter(row=>row.path.endsWith("/messages")).length===2);
    await app.waitUntil(()=>!app.shows("id:pm-repair-waiting"));
    expect(app.value("id:pm-input")).toBe("Unrelated draft A");
    const repair=writes.filter(row=>row.path===SETUP_REPAIR_PATH),messages=writes.filter(row=>row.path.endsWith("/messages"));
    expect(repair).toHaveLength(1);expect(messages).toHaveLength(2);
    expect(messages[0]!.body.text).toBe(messages[1]!.body.text);
    expect(messages[0]!.body.request_id).not.toBe(messages[1]!.body.request_id);
    expect(messages[1]!.path).toBe(`/api/v1/repositories/${FIRST}/pm-chat/messages`);
    expect(messages[0]!.body.text).toContain(check.detail);expect(messages[0]!.body.quotes).toEqual([]);
    expect(messages[0]!.body.request_id).not.toBe(repair[0]!.body.request_id);
  });

  test("registered project without configured PM retains the Environment bootstrap repair input",async()=>{
    const writes:string[]=[];
    const check={id:"status.adapter.claude",status:"needs_agent",title:"Adapter mismatch",detail:"Bootstrap local drift",command:null};
    const setup={...unavailableSetupSnapshot(),status:"ready",reason:null,collected_at:"2027-01-02T00:00:00Z",setup_status:"attention",summary:{ok:0,warn:0,fail:0,na:0,needs_agent:1},checks:[check],hosts:["claude","codex","pi","antigravity"].map(host=>({host,reported:false,adapter_check:null,detected:null,adapter:null,cli_version:null,...(host==="pi"?{package_check:null}:{})}))};
    const app=await openShell(HOME_BOARD,{options:STILL_CLOCK,nativeUuid:null,replies:{setup},nativeWrite:(path)=>{
      if(path===SETUP_REPAIR_PATH)return {status:200,body:JSON.stringify({check_id:check.id,outcome:"not_deterministic",observation:check,collected_at:setup.collected_at})};
      if(path.endsWith("/pm-configuration/read")){writes.push(path);return repairPmConfig(path,false);}
      if(path.includes("/pm-chat/"))writes.push(path);return null;
    }});
    await chooseRepository(app,FIRST);await app.press("id:nav-item-environment");
    await app.waitFor(`id:check-repair-${check.id}`);await app.press(`id:check-repair-${check.id}`);
    await app.waitFor("id:environment-chat-input");
    expect(app.value("id:environment-chat-input")).toContain(check.detail);
    expect(writes).toEqual([`/api/v1/repositories/${FIRST}/pm-configuration/read`]);
    expect(app.shows("id:project-pm-page")).toBe(false);
  });

  test("late Environment repair observation from project A never triggers project B's PM",async()=>{
    const writes:string[]=[];let resolveReply!:(value:{status:number;body:string})=>void;
    const reply=new Promise<{status:number;body:string}>(resolve=>{resolveReply=resolve;});
    const check={id:"status.adapter.claude",status:"needs_agent",title:"Adapter mismatch",detail:"Local drift",command:null};
    const setup={...unavailableSetupSnapshot(),status:"ready",reason:null,collected_at:"2027-01-02T00:00:00Z",setup_status:"attention",summary:{ok:0,warn:0,fail:0,na:0,needs_agent:1},checks:[check],hosts:["claude","codex","pi","antigravity"].map(host=>({host,reported:false,adapter_check:null,detected:null,adapter:null,cli_version:null,...(host==="pi"?{package_check:null}:{})}))};
    const app=await openShell(HOME_BOARD,{options:STILL_CLOCK,nativeUuid:null,replies:{setup},nativeWrite:(path)=>{
      if(path===SETUP_REPAIR_PATH){writes.push(path);return reply;}
      if(path.includes("/pm-chat/")){writes.push(path);return {status:503,body:"{}"};}return null;
    }});
    await chooseRepository(app,FIRST);await app.press("id:nav-item-environment");
    await app.waitFor(`id:check-repair-${check.id}`);await app.press(`id:check-repair-${check.id}`);
    await app.waitUntil(()=>writes.includes(SETUP_REPAIR_PATH));
    await chooseRepository(app,SECOND);
    resolveReply({status:200,body:JSON.stringify({check_id:check.id,outcome:"not_deterministic",observation:check,collected_at:setup.collected_at})});
    await app.waitUntil(()=>!app.shows(`id:check-recheck-${check.id}`));
    expect(writes.filter(path=>path.endsWith("/messages"))).toEqual([]);
    expect(app.shows("id:pm-repair-waiting")).toBe(false);
  });

  test("architecture drift drafts for the same project without replacing or sending a message", async () => {
    const capability = "capability.runtime.operator";
    const finding: PublicArchitectureDriftFindingV1 = { id:"drift_1234567890abcdef",kind:"intent-forbidden-runtime-import",visual_lens:"topology",affected_nodes:[capability],
      diff_attribution:{file:"src/core/operator/example.ts",added_lines:[1],offending_specifier:"node:fs"},
      blast_radius:{upstream_callers:[],downstream_targets:[]},human_summary:"Boundary finding",agent_repair_directive:{why:"Unexpected import",how_to_fix:"Use effect port",verify_command:"rh arch checkpoint --verify-green --json"},profile_id:"local-first-desktop",invariant_id:"no-io",severity:"error" };
    const digest=`sha256:${"1".repeat(64)}`, commit="a".repeat(40);
    const packet: ArchitectureContractDriftViewV1={protocol:2,kind:"architecture_contract_drift",repository_id:FIRST,base_sha:commit,head_sha:commit,measurement:"evaluated",light:"red",auto_extinguish_ready:false,
      active_intents:[{id:"local-first-desktop",title:"Local first"}],blockers:[finding],advisories:[],provenance:{comparison_scope:"head-to-worktree",projection_fresh:true,files_evaluated:1,hunks_evaluated:1},packet_digest:digest};
    const map: ArchitectureMapV1={schema_version:"repo-harness.architecture-map.v8",repository_id:FIRST,commit,head_ref:"main",archctx_version:"0.25.0",collected_at:"2026-12-27T09:00:00.000Z",
      nodes:[{id:capability,kind:"capability",name:"Operator",status:"active",layer:"core",parent:null,summary:"Operator",domain:"runtime",namespace:null,mount:null}],relations:[],flows:[],flow_evidence:[],sizes:{state:"unavailable",reason:"git_read_failed"},dependencies:{state:"ok",edges:[]},layer_order:{state:"ok",layers:["core"]},layers:{
        changes:{state:"unavailable",reason:"history_starts_today"},violations:{debt:{state:"ok",items:[]},flows:{state:"ok",selectors:0,proven:0,unproven:0,used_unproven:0,evidence:[],unprovable:[]},anchors:{state:"ok",citations:0,nodes:[]},dependencies:{state:"ok",edges:[]},layer_direction:{state:"ok",imports:0,edges:[]}},
        worktree_constraints:{measurement:{state:"unavailable",reason:"constraints_pending"},baseline:null,findings:[],other_violations:0},pull_requests:{state:"ok",observed_at:"2026-12-27T09:00:00.000Z",pull_requests:[]},tests:{state:"unavailable",reason:"no_daily_run"},decisions:{state:"ok",items:[]}}};
    const writes: string[]=[], oldRepairWrites:string[]=[];
    const app=await openShell(HOME_BOARD,{options:STILL_CLOCK,replies:{[`repositories/${FIRST}/architecture/map`]:map,[`repositories/${FIRST}/architecture/drift`]:packet},nativeWrite:(path)=>{
      if(path.includes("/architecture/repairs")) oldRepairWrites.push(path);
      if(!path.includes("/pm-chat/"))return null;
      writes.push(path);
      if(path.endsWith("/read"))return {status:200,body:JSON.stringify({thread:{repository_id:"101",pm_id:"pm",thread_id:"main",registered_workers:null,entries:[],first_unresolved:null,blocked_by_other_identity:false,next_before_seq:null,mailbox_route:{state:"logical_active"}},approvals:[]})};
      return {status:503,body:"{}"};
    }});
    await app.press(`id:rail-project-${FIRST}-pm`);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input","Existing draft");
    await app.press("id:nav-item-architecture");
    await app.waitFor(`id:arch-drift-ask-pm-${finding.id}`);
    await app.press(`id:arch-drift-ask-pm-${finding.id}`);
    await app.waitFor("id:architecture-pm-draft-pending");
    expect(app.value("id:pm-input")).toBe("Existing draft");
    expect(writes.filter(path=>path.endsWith("/messages"))).toHaveLength(0);
    await app.clear("id:pm-input");
    await app.press(`text:${zh("architecture.steward.useDraft")}`);
    expect(app.value("id:pm-input")).toContain(finding.id);
    expect(app.value("id:pm-input")).toContain(digest);
    expect(writes.filter(path=>path.endsWith("/messages"))).toHaveLength(0);
    expect(writes.every(path=>path.includes(FIRST))).toBe(true);
    expect(oldRepairWrites).toEqual([]);
  });

});
