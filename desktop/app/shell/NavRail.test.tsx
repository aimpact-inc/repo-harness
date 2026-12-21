import { describe, expect, open, test, type App } from "nsh/test";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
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
const zh = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("zh", key, values);

/** The whole console on stubbed transport, after its first refresh, in Chinese. */
async function openShell(
  home: BbsHomeV1 | string,
  { repositories = REPOSITORIES as readonly object[], replies = {} as Readonly<Record<string, object>> } = {},
): Promise<App> {
  const app = await open("../test-entries/ReadyShell.tsx", {
    platform: "macos", width: 1280, height: 800,
    network: {
      [`${ORIGIN}/api/v1/repositories`]: {
        body: { protocol: 1, kind: "operator_repositories", repositories, stale_registrations: 0 },
      },
      [`${ORIGIN}/api/v1/dev-activity`]: { body: homeActivity(Date.now()) },
      [`${ORIGIN}/api/v1/runtime/status`]: { body: TERMINALS },
      ...Object.fromEntries(Object.entries(replies).map(([path, body]) => [`${ORIGIN}/api/v1/${path}`, { body }])),
    },
    modules: {
      "repo-harness-native": {
        "OperatorHost.postWrite": () => typeof home === "string"
          ? { status: 503, body: JSON.stringify({ error: { code: home, message: "private", next_action: "private" } }) }
          : { status: 200, body: JSON.stringify(home) },
        "OperatorHost.randomUuid": "request",
      },
    },
  });
  await app.press("id:locale-toggle");
  await app.press("id:header-refresh");
  await app.waitFor(`id:rail-repository-${(repositories[0] as { repository_id: string }).repository_id}`);
  return app;
}

/** The title bar is the first text of the window. */
const breadcrumb = (app: App) => app.texts().slice(0, 2);
const says = (app: App, id: string, text: string) => app.shows(`id:${id} >> text:${text}`);

describe("Sidebar", () => {
  test("lists each repository with one short state, the waiting one first, and counts the waits on the conversation", async () => {
    const app = await openShell(HOME_BOARD);
    await app.waitFor(`id:rail-repository-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(app, `rail-repository-${SECOND}`, zh("console.repo.stale"))).toBe(true);
    expect(app.layout(`id:rail-repository-${FIRST}`)!.y).toBeLessThan(app.layout(`id:rail-repository-${SECOND}`)!.y);
    // The second repository did not report its count, so the two known waits are not the total.
    expect(says(app, "nav-item-chat", "2+")).toBe(true);
    expect(app.texts().filter((text) => text === "2+").length).toBe(1);
    expect(says(app, "rail-status", zh("rail.status.stale", { count: 1 }))).toBe(true);

    // A registered repository without a card in the reply has an unknown count too.
    const partial = await openShell({
      ...HOME_BOARD, status: "1 repositories, 1 owner waits", recent_merges: [],
      repositories: HOME_BOARD.repositories.slice(0, 1), owner_waits: HOME_BOARD.owner_waits.slice(0, 1),
    });
    await partial.waitFor(`id:rail-repository-${FIRST} >> text:${zh("console.repo.waits", { count: 1 })}`);
    expect(says(partial, "nav-item-chat", "1+")).toBe(true);
  });

  test("a stopped service is one line in the footer that opens Home, and no repository or badge reads zero", async () => {
    const app = await openShell("supervisor_not_running");
    await app.waitFor(`id:rail-status >> text:${zh("home.problem.service")}`);
    for (const text of ["0", zh("console.repo.idle"), "private"]) expect(app.texts()).not.toContain(text);
    expect(app.shows("id:home-page")).toBe(false);
    await app.press("id:rail-status");
    await app.waitFor("text:rh board supervisor");
  });

  test("the footer says that all is well, and lost terminals lead to the hc repair in Environment", async () => {
    const quiet: BbsHomeV1 = {
      status: "1 repositories, 0 owner waits", next_check_at: null, owner_waits: [], recent_merges: [],
      repositories: [{ ...HOME_BOARD.repositories[0]!, owner_waits: 0, next_check_at: null }],
    };
    const well = await openShell(quiet);
    await well.waitFor(`id:rail-status >> text:${zh("rail.status.ready")}`);

    const versions = { expected: { min_version: "0.9.1" }, actual: { version: "0.8.0" } };
    const app = await openShell(quiet, {
      replies: {
        "runtime/status": {
          ...TERMINALS, status: "unavailable", observed_at: null, reason: { code: "hc_version_mismatch", ...versions },
        },
        "bot-access": {
          protocol: 2, kind: "operator_bot_access", observed_at: "2026-12-20T03:15:00.000Z",
          bots: { state: "ok", bots: [] }, mcp: { state: "unavailable", reason: "mcp_doctor_failed" },
          registry: { state: "unavailable", reason: "registry_unavailable" },
          hc: {
            state: "ok", version: { state: "ok", value: { state: "mismatch", ...versions } },
            herdr_app: { state: "not_pinned" }, terminals: { state: "unavailable", reason: "hc_version_mismatch" },
          },
          notify: { state: "unavailable", reason: "notify_status_pending" },
        },
      },
    });
    await app.waitFor(`id:rail-status >> text:${zh("rail.status.terminals")}`);
    await app.press("id:rail-status");
    await app.press("id:environment-open-notify");
    await app.waitFor("text:hc update --version 0.9.1");
    expect(app.texts()).toContain("hc server restart");
  });

  test("a press opens the Progress room, and a page of one repository stays open", async () => {
    const app = await openShell(HOME_BOARD);
    await app.press("id:nav-item-environment");
    expect(app.shows("id:header-repository")).toBe(false);
    await app.press(`id:rail-repository-${SECOND}`);
    expect(breadcrumb(app)).toEqual(["repo-harness-page", zh("nav.board")]);
    await app.press("id:nav-item-docs");
    await app.press(`id:rail-repository-${FIRST}`);
    expect(breadcrumb(app)).toEqual(["repo-harness", zh("nav.docs")]);
  });

  test("a long list scrolls, and a search opens the first match", async () => {
    const app = await openShell("supervisor_not_running", { repositories: MANY });
    const last = `id:rail-repository-${MANY[19]!.repository_id}`;
    expect(app.layout(last)!.clipped).toBe(true);
    await app.scroll("id:rail-repositories", 2_000);
    await app.waitUntil(() => !app.layout(last)!.clipped);
    await app.type("id:rail-repository-search", "nothing");
    await app.waitFor(`text:${zh("rail.repositories.none")}`);
    await app.clear("id:rail-repository-search");
    await app.type("id:rail-repository-search", "project-12");
    await app.waitUntil(() => !app.shows(last));
    await app.keyboard.press("enter");
    await app.waitUntil(() => breadcrumb(app)[0] === "project-12");
  });

  test("a collapsed sidebar opens again from its repository button", async () => {
    const app = await openShell(HOME_BOARD);
    await app.press("id:nav-item-architecture");
    expect(app.shows("id:rail-repositories")).toBe(false);
    await app.press("id:rail-open-repositories");
    await app.waitFor(`id:rail-repository-${FIRST}`);
  });
});
