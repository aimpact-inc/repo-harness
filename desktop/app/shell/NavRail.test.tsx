import { describe, expect, open, test, type App, type OpenOptions } from "nsh/test";
import { createAskQuestion, questionCard } from "@rh/core/board/attention-inbox/ask-question";
import type { BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import { unavailableDevActivitySnapshot } from "@rh/core/dev-activity/decode";
import { sha256Hex } from "@rh/core/evidence/sha256";
import { RUNTIME_OVERLAY_VERSION } from "@rh/core/operator/runtime-status";
import { translate } from "../i18n";
import { HOME_BOARD, homeActivity } from "../test-entries/home-board.fixture";

const ORIGIN = "http://127.0.0.1:43210";
const FIRST = "repo_0123456789abcdef";
const SECOND = "repo_fedcba9876543210";
const REPOSITORIES = [
  { repository_id: SECOND, display_name: "repo-harness-page", access_mode: "read_only" },
  { repository_id: FIRST, display_name: "repo-harness", access_mode: "read_write" },
];
const MANY = Array.from({ length: 20 }, (_, n) => ({
  repository_id: `repo_00000000000000${String(n).padStart(2, "0")}`, display_name: `project-${n}`, access_mode: "read_only",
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
    repositories = REPOSITORIES as readonly object[], replies = {} as Readonly<Record<string, object>>, slow = "",
    activity = (): object => homeActivity(Date.now()), dock = [] as string[], shown = [] as Shown[], options = {} as OpenOptions,
    pm = undefined as undefined | ((path:string,body:string)=>{status:number;body:string}|undefined),
    requestId = "request",
  } = {},
): Promise<App> {
  const app = await open("../test-entries/ReadyShell.tsx", {
    platform: "macos", width: 1280, height: 800, ...options,
    network: {
      [`${ORIGIN}/api/v1/repositories`]: {
        body: { protocol: 1, kind: "operator_repositories", repositories, stale_registrations: 0 },
      },
      [`${ORIGIN}/api/v1/dev-activity`]: () => ({ body: activity() }),
      [`${ORIGIN}/api/v1/runtime/status`]: { body: TERMINALS },
      ...Object.fromEntries(Object.entries(replies).map(([path, body]) => [`${ORIGIN}/api/v1/${path}`, { body }])),
      // Longer than the poll of Home.
      ...(slow ? { [`${ORIGIN}/api/v1/${slow}`]: { delay: 40_000, body: {} } } : {}),
    },
    modules: {
      "repo-harness-native": {
        "OperatorHost.postWrite": (path:string,body:string) => {
          const logical = pm?.(path,body);
          if (logical !== undefined) return logical;
          const reply = typeof home === "function" ? home() : home;
          return typeof reply === "string"
            ? { status: 503, body: JSON.stringify({ error: { code: reply, message: "private", next_action: "private" } }) }
            : { status: 200, body: JSON.stringify(reply) };
        },
        "OperatorHost.randomUuid": requestId,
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

describe("Sidebar", () => {
  test("lists each repository with one short state, the waiting one first, and counts the waits on the conversation and the Dock", async () => {
    const dock: string[] = [];
    const app = await openShell(HOME_BOARD, { dock });
    await openSwitch(app);
    await app.waitFor(`id:repository-option-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(app, `repository-option-${SECOND}`, zh("console.repo.stale"))).toBe(true);
    expect(app.layout(`id:repository-option-${FIRST}`)!.y).toBeLessThan(app.layout(`id:repository-option-${SECOND}`)!.y);
    // The second repository did not report its count, so the two known waits are not the total.
    expect(says(app, "nav-item-chat", "2+")).toBe(true);
    expect(app.texts().filter((text) => text === "2+").length).toBe(1);
    expect(dock.at(-1)).toBe("2+");
    expect(says(app, "rail-status", zh("rail.status.stale", { count: 1 }))).toBe(true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:repository-list"));
    await app.press("id:nav-item-home");
    await app.waitFor(`text:${zh("home.known", { count: 2 })}`);

    // A registered repository without a card in the reply has an unknown count too.
    const partial = await openShell({
      ...HOME_BOARD, status: "1 repositories, 1 owner waits", recent_merges: [],
      repositories: HOME_BOARD.repositories.slice(0, 1), owner_waits: HOME_BOARD.owner_waits.slice(0, 1),
    });
    await openSwitch(partial);
    await partial.waitFor(`id:repository-option-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(partial, "nav-item-chat", "1+")).toBe(true);
  });

  test("a stopped service is one line in the footer that opens Home, and no repository or badge reads zero", async () => {
    const dock: string[] = [];
    const app = await openShell("supervisor_not_running", { dock });
    await app.waitFor(`id:rail-status >> text:${zh("home.problem.service")}`);
    for (const text of ["0", zh("console.repo.idle"), "private"]) expect(app.texts()).not.toContain(text);
    expect([...new Set(dock)]).toEqual(["?"]);
    expect(app.shows("id:home-page")).toBe(false);
    await app.press("id:rail-status");
    await app.waitFor("text:rh board supervisor");
  });

  test("the footer says that all is well, and lost terminals lead to the hc repair in Environment", async () => {
    const quiet: BbsHomeV1 = {
      status: "1 repositories, 0 owner waits", next_check_at: null, owner_waits: [], recent_merges: [],
      repositories: [{ ...HOME_BOARD.repositories[0]!, owner_waits: 0, next_check_at: null }],
    };
    const dock: string[] = [];
    let collected = false;
    const well = await openShell(quiet, {
      repositories: REPOSITORIES.slice(1), dock, options: STILL_CLOCK, activity: () => (collected ? homeActivity(Date.now()) : unavailableDevActivitySnapshot()),
    });
    await well.waitUntil(() => dock.at(-1) === "");
    expect(says(well, "rail-status", zh("rail.status.loading"))).toBe(true);
    // The service had collected nothing at the first read. The background read brings the rest without a press.
    await well.press("id:nav-item-docs");
    collected = true;
    await well.clock!.runFor(61_000);
    await well.waitFor(`id:rail-status >> text:${zh("rail.status.ready")}`);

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
    await app.waitFor(`id:rail-status >> text:${zh("rail.status.terminals")}`);
    // The second repository has no report, so zero known waits are not zero.
    expect([...new Set(partial)]).toEqual(["?"]);
    await app.press("id:rail-status");
    await app.press("id:environment-open-notify");
    await app.waitFor("text:hc update --version 0.9.1");
    expect(app.texts()).toContain("hc server restart");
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
    expect(says(app, "nav-item-chat", "4")).toBe(true);
    await app.press("id:nav-item-home");
    expect(says(app, "home-stat-waits", "4")).toBe(true);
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
    expect(app.shows("id:rail-chats")).toBe(false);
    await chooseRepository(app, FIRST);
    expect(breadcrumb(app)).toEqual(["repo-harness", zh("nav.architecture")]);
  });

  test("project name opens its logical PM; worker expansion and legacy grant stay independent", async () => {
    const paths:string[]=[];
    const requestId="00000000-0000-4000-8000-000000000001";
    const A="thread_"+"a".repeat(32), B="thread_"+"b".repeat(32);
    const report=(seq:number,id:string)=>({receipt:{seq,repository_id:"1",pm_id:"pm",request_id:seq===1?"00000000-0000-4000-8000-000000000011":"00000000-0000-4000-8000-000000000012",
      state:"completed",attempt_id:"00000000-0000-4000-8000-000000000003",config_revision:"sha256:"+"a".repeat(64),blocked_reason:null,
      settlement:{state:"completed",cleanup:"confirmed",reply:"PM read report",effects:{kind:"none"},distillation:{kind:"no_change"}},
      settled_at:"2027-01-01T00:00:00.000Z",stop_requested_at:null},created_at:"2027-01-01T00:00:00.000Z",source:"mail",
      worker_thread_id:id,prompt:"Project mailbox message #"+seq,quotes:[]});
    const response=(value:unknown)=>({status:200,body:JSON.stringify(value)});
    const app=await openShell(HOME_BOARD,{requestId,pm:(path,raw)=>{
      paths.push(path);
      const project=path.includes(FIRST)?"1":path.includes(SECOND)?"2":null;
      if(!project||!path.includes("/pm-chat/"))return undefined;
      if(path.endsWith("/read")) return response({repository_id:project,pm_id:"pm",thread_id:"main",mailbox_route:{state:"logical_active",legacy_active:0,legacy_queued:0,legacy_acknowledged:0,legacy_slots:0,legacy_wakes:0,legacy_relaunches:0},
        registered_workers:{threads:project==="1"?[{thread_id:A,issue:42},{thread_id:B,issue:42}]:[],truncated:false}, entries:project==="1"?[report(1,A),report(2,B)]:[],first_unresolved:null,blocked_by_other_identity:false,next_before_seq:null});
      if(path.endsWith("/approvals"))return response([]);
      if(path.endsWith("/messages"))return response({protocol:1,kind:"operator_pm_chat_accepted",turn_id:requestId});
      return {status:503,body:"{}"};
    }});
    await app.press(`id:rail-project-${FIRST}-open`);
    await app.waitFor("id:pm-project-page");
    await app.waitUntil(()=>paths.some(p=>p===`/api/v1/repositories/${FIRST}/pm-chat/read`));
    expect(breadcrumb(app)).toEqual(["repo-harness",zh("pm.title")]);
    expect(app.shows("id:conversation-page")).toBe(false);
    await app.waitFor(`id:pm-worker-${A}`);
    await app.press(`id:pm-worker-${A}`);
    await app.waitFor("id:pm-worker-report-1");
    expect(app.shows("id:pm-worker-report-2")).toBe(false);
    await app.press(`id:pm-worker-${B}`);
    await app.waitFor("id:pm-worker-report-2");
    expect(app.shows("id:pm-worker-report-1")).toBe(false);
    await app.type("id:pm-input","First project draft");
    const before=breadcrumb(app);
    await app.press(`id:rail-project-${FIRST}-toggle`);
    expect(breadcrumb(app)).toEqual(before);
    expect(app.value("id:pm-input")).toBe("First project draft");
    await app.press(`id:rail-project-${SECOND}-open`);
    await app.waitUntil(()=>paths.some(p=>p===`/api/v1/repositories/${SECOND}/pm-chat/read`));
    expect(breadcrumb(app)).toEqual(["repo-harness-page",zh("pm.title")]);
    expect(app.value("id:pm-input")).toBe("");
    expect(app.shows(`id:pm-worker-${A}`)).toBe(false);
    expect(app.shows("id:pm-worker-report-pane")).toBe(false);
    await app.press(`id:rail-project-${FIRST}-open`);
    await app.waitUntil(()=>app.value("id:pm-input")==="First project draft");
    expect(paths.some(p=>p.includes("/conversation/"))).toBe(false);
    expect(paths.some(p=>p.endsWith("/messages"))).toBe(false);
    await app.waitUntil(()=>app.shows("id:pm-send") && !(app.accessibility("id:pm-send")?.disabled ?? false));
    await app.press("id:pm-send");
    await app.waitUntil(()=>paths.some(p=>p===`/api/v1/repositories/${FIRST}/pm-chat/messages`));
    expect(paths.filter(p=>p.endsWith("/messages"))).toEqual([`/api/v1/repositories/${FIRST}/pm-chat/messages`]);
  });

  test("the sidebar groups the chats by project, opens the one in the title bar and asks for no conversation", async () => {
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
    await app.waitFor(`text:${zh("rail.chats.none")}`);
    // A closed project shows its state in place of its chats, and opens without a change of the repository.
    const project = (id: string) => `rail-project-${id}`;
    await app.waitUntil(() => says(app, project(FIRST), zh("console.repo.waits", { count: 1 })));
    expect(app.shows("id:rail-chat-t1")).toBe(false);
    const before = breadcrumb(app);
    await app.press(`id:${project(FIRST)}-toggle`);
    await app.waitFor("id:rail-chat-t1");
    expect(breadcrumb(app)).toEqual(before);
    expect(says(app, project(FIRST), zh("console.repo.waits", { count: 1 }))).toBe(false);
    // The other project stays open until the owner closes it.
    expect(app.shows(`text:${zh("rail.chats.none")}`)).toBe(true);
    await app.press(`id:${project(SECOND)}-toggle`);
    await app.waitUntil(() => !app.shows(`text:${zh("rail.chats.none")}`));
    const top = (address: string) => app.layout(`id:rail-chat-${address}`)!.y;
    expect(top("t1")).toBeLessThan(top("t4"));
    expect(top("t4")).toBeLessThan(top("t2"));
    expect(says(app, "rail-chat-t4", zh("conversation.state.stuck"))).toBe(true);
    // Two seats on one issue show their terminals.
    expect(app.texts()).toContain("t5");
    expect(app.texts()).not.toContain("t2");
    // A review seat has no thread in the conversation.
    expect(app.shows("id:rail-chat-t3")).toBe(false);
    expect(app.shows("id:conversation-page")).toBe(false);
    // A chat of another project opens in its own repository.
    await app.press("id:rail-chat-t4");
    await app.waitUntil(() => breadcrumb(app)[0] === "repo-harness");
    expect(breadcrumb(app)).toEqual(["repo-harness", zh("nav.chat")]);
    expect(app.accessibility("id:rail-chat-t4")?.selected).toBe(true);
  });
});
