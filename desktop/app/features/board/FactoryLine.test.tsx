import { liveCampusHits } from "./campus-live-draw";
import type { FactoryLiveRow } from "./factory-live";
import { campusLayout } from "./campus-layout";
import { describe, expect, open, test, type OpenOptions, type StubResponse } from "nsh/test";
import { projectBoardDay, type BoardDayV2, type DayLaunchV1, type DayPullRequestV1 } from "@rh/core/board/day";
import { translate } from "../../i18n";
import { recordedActivitySummary } from "./FactoryLine";
import { localInstant, sampleDay } from "../home/home-day.fixture";
import { campusTransform } from "./campus-paint";
import { DEFAULT_LOCATION, homeLocation, parseWorkspaceLocation, replayLocation, replayPlace, workspaceHash } from "../../api/location";

const DAY = "http://127.0.0.1:43123/api/v1/repositories/repo_0123456789abcdef/board/day?date=2027-01-01";
const HEAD = "a".repeat(40);
const at = (hour: number, minute = 0) => new Date(2027, 0, 1, hour, minute).toISOString();
const pull = (number: number, fields: Partial<DayPullRequestV1> = {}): DayPullRequestV1 => ({
  number, title: `Title ${number}`, issues: [], created_at: at(8), merged_at: null, closed_at: null, commits: [], reviews: [],
  comments: { truncated: false, comments: [] }, truncated: [], ...fields,
});
const FAILED = pull(1, { commits: [{ oid: HEAD, authored_at: at(8), observed_at: at(8), checks: [
  { id: "1", name: "Required / CI", started_at: at(9), completed_at: at(10), result: "failed" },
] }] });
const MERGED = pull(2, { merged_at: at(11), closed_at: at(11) });
const day = (until: string, pulls: readonly DayPullRequestV1[] = [FAILED, MERGED], launches: readonly DayLaunchV1[] = []): BoardDayV2 => projectBoardDay({
  repository: "o/r", from: at(0), to: until, observed_at: until, pulls, pulls_truncated: false, launches, merged: null, day_finished: false,
});
const ok = (value: BoardDayV2): StubResponse => ({ headers: { etag: `"${value.to}"` }, body: { state: "ready", day: value } });
const refused = (code: string): StubResponse => ({ status: 503, body: { error: { code, message: "private detail", next_action: "private" } } });
const openLine = async (reply: () => StubResponse, options: OpenOptions = {}) => {
  const asked = { count: 0 };
  const app = await open("./FactoryLine.fixture.tsx", {
    platform: "macos", width: 920, height: 1600, clock: { time: new Date(2027, 0, 1, 12) },
    network: { [DAY]: () => { asked.count += 1; return reply(); } }, ...options,
  });
  return { app, asked };
};

const replay = async (app: Awaited<ReturnType<typeof open>>, campus = false) => {
  await app.press("id:fixture-home");
  await app.press("id:home-open-replay");
  await app.waitFor("id:board-replay-page");
  if (campus) await app.press("id:board-view-campus");
};

describe("recorded replay from Home", () => {
  test("share text covers only the recorded day and keeps missing source facts without private details", () => {
    const snapshot = day(at(12));
    const summary = recordedActivitySummary(snapshot, true, "Project");
    expect(summary).toContain("Project · 2027-01-01");
    expect(summary).toContain(translate("en", "factory.replay.stale"));
    expect(summary).toContain(translate("en", "factory.replay.coverage.day_not_finished"));
    expect(summary).toContain("#2");
    expect(summary).toContain(translate("en", "line.event.merged"));
    expect(summary).not.toContain("Required / CI");
    expect(summary).not.toContain(HEAD);
  });
  test("historical summary separates Line and Campus counts and never substitutes zero for an unreadable worker source", () => {
    const observed = { ...day(at(12)), coverage: { status: "measured" as const, merged: 10, github_facts: 9, work_start: 8, complete: 7 } };
    const measured = recordedActivitySummary(observed, false, "Project");
    expect(measured).toContain(translate("en", "factory.replay.coverageLine", { facts: 9, merged: 10 }));
    expect(measured).toContain(translate("en", "factory.replay.coverageCampus", { starts: 8, complete: 7, merged: 10 }));
    const unknown = recordedActivitySummary({ ...observed, coverage: { ...observed.coverage, work_start: null, complete: null } }, false, "Project");
    expect(unknown).toContain(translate("en", "factory.replay.coverageLine", { facts: 9, merged: 10 }));
    expect(unknown).toContain(translate("en", "factory.replay.coverageCampusUnknown"));
    expect(unknown).not.toContain("0/10");
  });
  test("the campus keeps the factory blocks clear of busy agent platforms, the test center and launch pad", () => {
    for (const count of [1, 3, 4, 5, 8, 12, 25, 52]) {
      const layout = campusLayout(count, new Map([["claude", 8], ["other", 8]]));
      expect(layout.factories.length).toBe(count);
      for (const name of ["pi", "dsh", "grok"] as const) expect(layout.stations.has(name)).toBe(true);
      const sites = [layout.home, ...layout.factories, ...layout.stations.values()];
      for (const [index, site] of sites.entries()) {
        for (const peer of sites.slice(index+1)) {
          const span = site.radius + peer.radius;
          const clear = Math.abs(site.x-peer.x) >= 2*span || Math.abs(site.y-peer.y) >= span+40;
          expect(clear).toBe(true);
        }
      }
    }
  });

  test("Factory opens present project and terminal observations before fetching any replay", async () => {
    const { app, asked } = await openLine(() => ok(day(at(12))));
    await app.press("id:board-view-campus");
    expect(app.shows("id:factory-live")).toBe(true);
    expect(app.shows("id:factory-live-map")).toBe(true);
    await app.press("id:factory-live-show-list");
    expect(app.texts("id:factory-live-repo-repo_0123456789abcdef").join(" ")).toContain(translate("en", "factory.live.state.active", { count: 2 }));
    expect(app.texts("id:factory-live-repo-repo_fedcba9876543210").join(" ")).toContain(translate("en", "factory.live.state.stale"));
    expect(app.texts("id:factory-live-repo-repo_1111111111111111").join(" ")).toContain(translate("en", "factory.live.unknown"));
    expect(app.shows("id:campus-map")).toBe(false);
    expect(app.texts("id:factory-live-pm-state")).toContain(translate("en","factory.live.pm.running"));
    expect(asked.count).toBe(0);
    await app.press("id:board-view-line");
    expect(app.shows("id:factory-live-seats")).toBe(true);
    expect(app.texts("id:factory-live-terminal").join(" ")).toContain("Codex");
    expect(asked.count).toBe(0);
    expect(app.shows("id:factory-mode-replay")).toBe(false);
    await replay(app);
    expect(app.shows("id:factory-live")).toBe(false);
    await app.waitFor("id:line-card-1");
    expect(asked.count).toBe(1);
    // The summary is in the menu, not on the page.
    expect(app.shows("id:line-copy-summary")).toBe(false);
    await app.press("id:line-menu");
    await app.waitFor("id:line-copy-summary");
    await app.keyboard.press("Escape");
    expect(app.texts("id:line-day")).toEqual([translate("en", "home.day.today")]);
    await app.press("id:replay-home");
    await app.waitFor("id:home-open-replay");
  });

  test("live canvas fits all 25 registered projects, refreshes facts and opens a building without reading replay", async () => {
    const {app,asked}=await openLine(()=>ok(day(at(12))),{width:1280,height:1600});
    await app.press("id:board-view-campus");
    await app.press("id:factory-many");
    expect(app.texts("id:factory-live-count")).toContain(translate("en","factory.live.allProjects",{count:25}));
    expect(app.shows("id:campus-next")).toBe(false);
    await app.press("id:factory-live-plus");
    await app.drag("id:factory-live-map",{x:30,y:20});
    await app.press("id:factory-live-fit");
    await app.press("id:factory-live-show-list");
    expect(app.texts("id:factory-live-repo-repo_0123456789abcdef").join(" ")).toContain(translate("en","factory.live.pm.running"));
    await app.press("id:factory-source-off");
    expect(app.texts("id:factory-live-repo-repo_0123456789abcdef").join(" ")).toContain(translate("en","factory.live.pm.unobserved"));
    expect(app.texts("id:factory-live-repo-repo_0123456789abcdef").join(" ")).toContain(translate("en","factory.live.workersUnknown"));
    expect(app.shows("id:factory-live-worker")).toBe(false);
    await app.press("id:factory-live-show-map");
    const size=app.layout("id:factory-live-map")!;
    const ids=["repo_0123456789abcdef","repo_fedcba9876543210","repo_1111111111111111",...Array.from({length:22},(_,i)=>`repo_${String(i+1).padStart(16,"0")}`)];
    const rows:FactoryLiveRow[]=ids.map(id=>({repo:{id,label:id},observation:null,facts:null}));
    const hit=liveCampusHits(rows,size.width,size.height,1,{x:0,y:0})[18]!;
    await app.press("id:factory-live-map",{position:{x:hit.x,y:hit.y}});
    expect(app.texts("id:factory-opened")).toContain(ids[18]!);
    expect(app.shows("id:factory-live-seats")).toBe(true);
    expect(asked.count).toBe(0);
  });

  test("campus isolates an offline repository and opens the chosen line at the paused minute", async () => {
    const mobile = "repo_fedcba9876543210";
    const offline = "repo_1111111111111111";
    let requests = 0;
    const { app } = await openLine(() => ok(day(at(12))), {
      network: {
        [DAY]: () => ok(day(at(12))),
        [DAY.replace("repo_0123456789abcdef", mobile)]: () => {
          requests++;
          return ok(day(at(12), [pull(35)], [
            { kind: "worker", receipt: "mobile", at: at(8), issues: [], runtime: "claude", seat: "A", model: null, pull_request: 35 },
          ]));
        },
        [DAY.replace("repo_0123456789abcdef", offline)]: () => refused("day_read_failed"),
      },
    });
    await replay(app, true);
    await app.waitFor("id:line-play");
    await app.wait(100);
    expect(app.layout("id:campus-map")!.height).toBeGreaterThan(0);
    expect(app.texts("id:campus-active")).toEqual([translate("en", "campus.active", {count:2})]);
    expect(app.texts("id:campus-missing")).toEqual([translate("en", "campus.noData", {count:1})]);
    expect(app.texts("id:campus-repo-" + offline).join(" ")).toContain(translate("en","line.reason.day_read_failed"));
    const checkCrew = () => {
      const crew = app.layout("id:campus-crew")!;
      const zoom = app.layout("id:campus-minus")!;
      expect(crew.height).toBeGreaterThan(0);
      expect(crew.x).toBe(zoom.x);
      expect(crew.y + crew.height).toBeLessThan(zoom.y);
      expect(crew.x + crew.width).toBeLessThan(app.layout("id:campus-map")!.x);
      expect(app.texts("id:campus-crew-claude").join(" ")).toContain("Build Mobile #35");
    };
    checkCrew();
    await app.press("id:campus-full");
    checkCrew();
    await app.press("id:campus-plus");
    await app.drag("id:campus-map", {x:40,y:10});
    await app.press("id:campus-fit");
    await app.press("id:campus-full");
    await app.press("id:line-play");
    await app.wait(100);
    expect(app.texts("id:campus-crew-claude").join(" ")).toContain(translate("en", "campus.crew.empty"));
    await app.wait(2300);
    await app.press("id:line-play");
    const clock = app.texts("id:line-clock");
    expect(clock).not.toEqual(["12:00"]);
    await app.press("id:campus-repo-" + mobile);
    await app.waitFor("id:line-card-35");
    expect(app.texts("id:line-clock")).toEqual(clock);
    expect(app.texts("id:line-repo")).toEqual(["Mobile"]);
    expect(app.shows("id:line-art-35-claude-working")).toBe(true);
    expect(requests).toBe(1);
    await app.press("id:board-view-campus");
    expect(app.texts("id:line-clock")).toEqual(clock);
  });

  test("the list stays first and reads no day; the Line shows a failed check, an unknown agent and no released word", async () => {
    const { app, asked } = await openLine(() => ok(day(at(12))));
    expect(app.shows("id:board-parents-filter")).toBe(true);
    expect(asked.count).toBe(0);
    await replay(app);
    await app.waitFor("id:line-card-1");
    expect(app.shows("id:board-parents-filter")).toBe(false);
    const card = app.texts("id:line-card-1").join("\n");
    expect(card).toContain(translate("en", "line.blocked.check", { checks: "Required / CI" }));
    expect(card).toContain(translate("en", "line.agent.unknown"));
    expect(app.shows("id:line-art-1-part-stuck")).toBe(true);
    expect(app.texts("id:line-count-test")).toEqual(["1"]);
    expect(app.texts("id:line-count-merged")).toEqual(["1"]);
    await app.press("id:zh");
    const said = app.texts().join("\n");
    for (const word of ["开工", "执行位", "assignment", "session", "lease"]) expect(said).not.toContain(word);
  });

  test("play starts before the first event, moves the cards and stops at the end", async () => {
    const { app } = await openLine(() => ok(day(at(12))));
    await replay(app);
    await app.waitFor("id:line-card-1");
    await app.press("id:line-play");
    await app.wait(200);
    expect(app.shows("id:line-empty")).toBe(true);
    // The strip begins just before 08:00, not at midnight, and each quiet hour takes 1.6 s at speed 1.
    expect(app.texts("id:line-clock")).toEqual(["07:50"]);
    await app.wait(2_400);
    expect(app.texts("id:line-count-build")).toEqual(["1"]);
    expect(app.texts("id:line-count-test")).toEqual(["1"]);
    expect(app.texts("id:line-count-merged")).toEqual(["0"]);
    expect(app.shows("id:line-rocket-2")).toBe(false);
    await app.wait(3_200);
    expect(app.shows("id:line-rocket-2")).toBe(true);
    await app.press("id:line-play");
    await app.wait(2_100);
    expect(app.shows("id:line-rocket-2")).toBe(true);
    await app.press("id:line-play");
    await app.wait(2_500);
    expect(app.shows("id:line-rocket-2")).toBe(false);
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
    expect(app.texts("id:line-count-merged")).toEqual(["1"]);
    expect(app.texts("id:line-play").join("")).toContain(translate("en", "home.day.play"));
  });

  test("the strip marks a failed check and a merge, and a mark and the speed change only the playback", async () => {
    const { app, asked } = await openLine(() => ok(day(at(12))));
    await replay(app);
    await app.waitFor("id:line-card-1");
    const marks = day(at(12)).events.filter((event) => event.kind === "check_failed" || event.kind === "merged");
    expect(marks.length).toBe(2);
    await app.press(`id:line-moment-${marks.find((event) => event.kind === "merged")!.id}`);
    expect(app.texts("id:line-count-merged")).toEqual(["1"]);
    expect(app.shows("id:line-rocket-2")).toBe(true);
    await app.press(`id:line-moment-${marks.find((event) => event.kind === "check_failed")!.id}`);
    expect(app.texts("id:line-count-merged")).toEqual(["0"]);
    expect(app.shows("id:line-art-1-part-stuck")).toBe(true);
    for (const speed of ["2×", "0.5×", "1×"]) {
      await app.press("id:line-speed");
      expect(app.texts("id:line-speed")).toEqual([speed]);
    }
    await app.press("id:line-live");
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
    // The cards begin right under one row of controls.
    expect(app.layout("id:line-controls")!.height).toBe(64);
    expect(asked.count).toBe(1);
  });

  test("each card has its own agent in motion, by what its records say", async () => {
    const launch = { runtime: "claude", issues: [], model: null, seat: "A" };
    const checked = (number: number, result: "passed" | "failed" | null) => pull(number, { commits: [{ oid: HEAD, authored_at: at(10), observed_at: at(10), checks: [
      { id: String(number), name: "tests", started_at: at(11), completed_at: result === null ? null : at(11, 30), result },
    ] }] });
    const worker = (pull_request: number, hour = 9, runtime = "claude") => ({ ...launch, runtime, kind: "worker" as const, receipt: `w${pull_request}`, at: at(hour), pull_request });
    const { app } = await openLine(() => ok(day(at(12), [pull(3), pull(4), pull(5), checked(6, null), checked(7, "failed"), checked(8, "passed"), pull(9, { merged_at: at(9, 30), closed_at: at(9, 30) })], [
      worker(3, 11), { ...launch, kind: "review", receipt: "review", at: at(11), pull_request: 4 }, worker(5, 8, "codex"),
      worker(6, 9, "pi"), worker(7, 9, "grok"), worker(8, 9, "gemini"), worker(9, 9, "dsh"),
    ])), { height: 2400 });
    await replay(app);
    await app.waitFor("id:line-card-3");
    for (const art of ["3-claude-working", "4-claude-reviewing", "5-codex-idle", "6-pi-testing", "7-grok-stuck", "8-cat-idle", "9-dsh-idle"]) expect(app.shows(`id:line-art-${art}`)).toBe(true);
  });

  test("latest activity expires on the local clock without moving the recorded cursor", async () => {
    const launches = [{ kind: "worker", receipt: "w", issues: [], at: at(10, 1), seat: "A", model: null, runtime: "claude", pull_request: 1 }] as const;
    const { app } = await openLine(() => ok(day(at(12), [pull(1)], launches)));
    await replay(app);
    await app.waitFor("id:line-art-1-claude-working");
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
    await app.wait(61_000);
    expect(app.shows("id:line-art-1-claude-idle")).toBe(true);
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
  });

  test("the pictures move only while the window is open and motion is wanted", async () => {
    const launches = [{ kind: "worker", receipt: "w", issues: [], at: at(11), seat: "A", model: null, runtime: "claude", pull_request: 1 }] as const;
    const art = "id:line-art-1-claude-working";
    const open = (options: OpenOptions = {}) => openLine(() => ok(day(at(12), [pull(1)], launches)), options);
    const frames = async (app: Awaited<ReturnType<typeof openLine>>["app"]) => {
      const seen = new Set<number>();
      for (let i = 0; i < 20; i++) {
        await app.wait(60);
        for (let frame = 0; frame < 9; frame++) if (app.shows(`${art}-${frame}`)) seen.add(frame);
      }
      return seen.size;
    };
    const { app, asked } = await open();
    await replay(app);
    await app.waitFor(art);
    const reads = asked.count;
    expect(await frames(app)).toBeGreaterThan(5);
    await app.setLifecycle("background");
    await app.wait(100);
    expect(await frames(app)).toBe(1);
    await app.setLifecycle("active");
    await app.wait(500);
    expect(await frames(app)).toBeGreaterThan(5);
    // Motion never asks the service for anything.
    expect(asked.count).toBe(reads);
    const calm = await open({ reducedMotion: true });
    await replay(calm.app);
    await calm.app.waitFor(art);
    await calm.app.wait(500);
    expect(await frames(calm.app)).toBe(1);
  });

  test("a link opens one project's line at a chosen moment, and the reader then moves the time", async () => {
    const mobile = "repo_fedcba9876543210";
    const url = DAY.replace("repo_0123456789abcdef", mobile);
    const { app } = await openLine(() => refused("day_pending"), { network: { [url]: () => ok(day(at(12))), [DAY]: () => ok(day(at(12))) } });
    await app.press("id:fixture-moment");
    await app.waitFor("id:line-card-1");
    expect(app.texts("id:line-clock")).toEqual(["10:30"]);
    expect(app.texts("id:line-repo")).toEqual(["Mobile"]);
    await app.press("id:line-live");
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
    // Another link on the open page goes to its own project and moment.
    await app.press("id:fixture-moment-next");
    await app.waitFor("text:09:30");
    expect(app.texts("id:line-clock")).toEqual(["09:30"]);
    expect(app.texts("id:line-repo")).toEqual(["repo-harness"]);
    for (const item of ["replay/repo_x/1", `replay/${mobile}`, `replay/${mobile}/12`]) expect(replayPlace(item)).toBe(null);
    const place = { repository_id: mobile, at: Date.parse(at(10, 30)) };
    expect(parseWorkspaceLocation(`#board/${replayLocation(place).item}`)).toEqual(replayLocation(place));
  });

  test("a press on a building during the replay of Home opens the line of that project at the same moment", async () => {
    const ids = ["repo_0123456789abcdef", "repo_fedcba9876543210", "repo_1111111111111111"];
    const mobile = ids[1]!;
    const { app } = await openLine(() => refused("day_pending"), { network: {
      "http://127.0.0.1:43123/api/v1/factory/day?date=2027-01-01": { body: sampleDay("usual", "2027-01-01", localInstant("2027-01-01", 12), null, ids.map((repository_id) => ({ repository_id, display_name: repository_id }))) },
      [DAY.replace("repo_0123456789abcdef", mobile)]: () => ok(day(at(12))),
    } });
    await app.press("id:fixture-home");
    await app.waitFor("id:home-factory");
    await app.press(`id:home-moment-${ids[0]}:101:check_failed:101-4`);
    const moment = app.texts("id:home-factory-clock");
    expect(moment.join("")).toMatch(/^10:/u);
    const size = app.layout("id:home-factory-picture")!;
    const layout = campusLayout(3, new Map());
    const { scale, tx, ty } = campusTransform(size.width, size.height, layout, 1, { x: 0, y: 0 });
    const building = layout.factories[0]!;
    await app.press("id:home-factory-picture", { position: { x: tx + building.x * scale, y: ty + building.y * scale } });
    await app.waitFor("id:line-card-1");
    expect(app.texts("id:line-repo")).toEqual(["Mobile"]);
    expect(app.texts("id:line-clock")).toEqual(moment);
    // The way back keeps the moment, also after the reader moved it.
    await app.press("id:replay-home");
    await app.waitFor("id:home-factory");
    expect(app.texts("id:home-factory-clock")).toEqual(moment);
    await app.press("id:home-factory-picture", { position: { x: tx + building.x * scale, y: ty + building.y * scale } });
    await app.waitFor("id:line-card-1");
    await app.press("id:line-live");
    await app.press("id:replay-home");
    await app.waitFor("id:home-factory");
    expect(app.texts("id:home-factory-clock")).toEqual([translate("en", "home.day.now")]);
    expect(parseWorkspaceLocation("#home/1")).toEqual(DEFAULT_LOCATION);
    expect(parseWorkspaceLocation(workspaceHash(homeLocation(1_798_800_000_000)))).toEqual(homeLocation(1_798_800_000_000));
  });

  test("returning Home at the end of a previous day preserves that date, not Today", async () => {
    const date = "2026-12-31";
    const end = localInstant(date, 23, 59);
    const historical = projectBoardDay({
      repository: "o/r", from: localInstant(date, 0), to: end, observed_at: end,
      pulls: [pull(31, { created_at: localInstant(date, 8) })], pulls_truncated: false, launches: [], merged: null, day_finished: true,
    });
    const { app } = await openLine(() => ok(day(at(12))), { network: {
      [DAY]: () => ok(day(at(12))),
      [DAY.replace("2027-01-01", date)]: () => ok(historical),
      "http://127.0.0.1:43123/api/v1/factory/day?date=2027-01-01": { body: sampleDay("usual", "2027-01-01", at(12), date) },
      [`http://127.0.0.1:43123/api/v1/factory/day?date=${date}`]: { body: sampleDay("usual", date, end) },
    } });
    await replay(app);
    await app.waitFor("id:line-card-1");
    await app.press("id:line-day-back");
    await app.waitFor("id:line-card-31");
    expect(app.texts("id:line-clock")).toEqual(["23:59"]);
    await app.press("id:replay-home");
    await app.waitFor("id:home-factory");
    expect(app.texts("id:factory-opened")).toContain(String(Date.parse(end)));
    expect(app.texts("id:home-day-earlier")).toContain(translate("en", "home.day.yesterday"));
    expect(app.texts("id:home-factory-clock")).toEqual([translate("en", "home.day.end")]);
    expect(app.texts("id:home-summary").join(" ")).toContain("Yesterday:");
  });

  test("an older replay link asks for that exact day, and an unreadable day never falls back to Today", async () => {
    const previous = "2026-12-31", older = "2026-12-30";
    const historical = (date: string, number: number) => projectBoardDay({
      repository: "o/r", from: localInstant(date, 0), to: localInstant(date, 23, 59), observed_at: localInstant(date, 23, 59),
      pulls: [pull(number, { created_at: localInstant(date, 8) })], pulls_truncated: false, launches: [], merged: null, day_finished: true,
    });
    for (const available of [true, false]) {
      let readOlder = 0;
      const { app } = await openLine(() => ok(day(at(12))), { network: {
        [DAY]: () => ok(day(at(12))),
        [DAY.replace("2027-01-01", previous)]: () => ok(historical(previous, 31)),
        [DAY.replace("2027-01-01", older)]: () => ok(historical(older, 30)),
        "http://127.0.0.1:43123/api/v1/factory/day?date=2027-01-01": { body: sampleDay("usual", "2027-01-01", at(12), previous) },
        [`http://127.0.0.1:43123/api/v1/factory/day?date=${previous}`]: { body: sampleDay("usual", previous, localInstant(previous, 23, 59)) },
        [`http://127.0.0.1:43123/api/v1/factory/day?date=${older}`]: () => {
          readOlder++;
          return available ? { body: sampleDay("usual", older, localInstant(older, 23, 59)) } : refused("factory_day_unavailable");
        },
      } });
      await replay(app);
      await app.waitFor("id:line-card-1");
      await app.press("id:line-day-back");
      await app.waitFor("id:line-card-31");
      await app.press("id:line-day-back");
      await app.waitFor("id:line-card-30");
      await app.press("id:replay-home");
      await app.waitFor(available ? "id:home-factory" : "id:home-factory-unread");
      expect(readOlder).toBe(1);
      expect(app.texts("id:factory-opened")).toContain(String(Date.parse(localInstant(older, 23, 59))));
      expect(app.texts("id:home-day-earlier")).toContain(translate("en", "home.day.date", {month: 12, day: 30}));
      if (available) expect(app.texts("id:home-factory-clock")).toEqual([translate("en", "home.day.end")]);
      else expect(app.shows("id:home-factory")).toBe(false);
      await app.press("id:home-day-today");
      await app.waitFor("id:home-factory");
      expect(app.texts("id:home-factory-clock")).toEqual([translate("en", "home.day.now")]);
    }
  });

  test("the place where work has been longest is marked", async () => {
    const { app } = await openLine(() => ok(day(at(12))));
    await replay(app);
    await app.waitFor("id:line-card-1");
    expect(app.shows("id:line-slowest-test")).toBe(true);
    expect(app.shows("id:line-slowest-build")).toBe(false);
  });

  test("Pi, DSH and Grok have distinct pictures, a model alone does not identify DSH, and nobody is drawn without a record", async () => {
    const worker = { kind: "worker", issues: [], at: at(11), seat: "A", model: null } as const;
    const { app } = await openLine(() => ok(day(at(12), [pull(1), pull(2), pull(3), pull(4), pull(5)], [
      { ...worker, receipt: "pi", pull_request: 1, runtime: "pi" },
      { ...worker, receipt: "dsh", pull_request: 2, runtime: "dsh" },
      { ...worker, receipt: "grok", pull_request: 3, runtime: "grok" },
      { ...worker, receipt: "model", pull_request: 4, kind: "review", runtime: null, model: "deepseek-v4.1-flash" },
    ])), { height: 2400 });
    await replay(app);
    await app.waitFor("id:line-card-1");
    expect(app.shows("id:line-art-1-pi-working")).toBe(true);
    expect(app.shows("id:line-art-2-dsh-working")).toBe(true);
    expect(app.shows("id:line-art-3-grok-working")).toBe(true);
    expect(app.shows("id:line-art-4-part-reviewing")).toBe(true);
    expect(app.texts("id:line-card-4").join(" ")).toContain("deepseek-v4.1-flash");
    expect(app.shows("id:line-art-5-part-idle")).toBe(true);
    expect(app.texts("id:line-card-5").join(" ")).toContain(translate("en", "line.agent.unknown"));
  });

  test("replay shows the recorded brain role on cards, logs, and share summaries without inventing missing roles", async () => {
    const snapshot = day(at(12), [
      pull(1),
      pull(2),
      pull(3, {
        comments: {
          truncated: false,
          comments: [{
            url: "https://github.com/o/r/pull/3#issuecomment-2",
            created_at: at(10),
            author_association: "MEMBER",
            body: `repo-harness acceptance record\nSeat: reviewer\n\n| Round | Role | Subject | Verdict |\n| --- | --- | --- | --- |\n| 1 | codex (gpt), read-only | ${HEAD} | FAIL |`,
          }],
        },
      }),
      pull(4),
      pull(5),
    ], [
      { kind: "worker", receipt: "w1", at: at(9), issues: [], runtime: "codex", seat: "worker-astra-xhigh", model: null, pull_request: 1 },
      { kind: "review", receipt: "r2", at: at(9, 30), issues: [], runtime: "claude", seat: "gatekeeper", model: "opus", pull_request: 2 },
      { kind: "review", receipt: "r5", at: at(9, 45), issues: [], runtime: null, seat: "gatekeeper-fallback", model: "gpt-5.4", pull_request: 5 },
    ]);
    const summary = recordedActivitySummary(snapshot, false, "Project");
    expect(summary).toContain("Worker · Codex");
    expect(summary).toContain("Gatekeeper · Claude (opus)");
    expect(summary).toContain("Second reviewer · Codex (gpt)");
    expect(summary).toContain("Backup gatekeeper · gpt-5.4");
    const { app } = await openLine(() => ok(snapshot), { height: 2400 });
    await replay(app);
    await app.waitFor("id:line-card-1");
    expect(app.texts("id:line-role-1")).toEqual(["Worker"]);
    expect(app.texts("id:line-actor-1")).toEqual(["Codex"]);
    expect(app.texts("id:line-role-2")).toEqual(["Gatekeeper"]);
    expect(app.texts("id:line-actor-2")).toEqual(["Claude (opus)"]);
    expect(app.texts("id:line-role-3")).toEqual(["Second reviewer"]);
    expect(app.texts("id:line-actor-3")).toEqual(["Codex (gpt)"]);
    expect(app.shows("id:line-role-4")).toBe(false);
    expect(app.texts("id:line-actor-4")).toEqual([translate("en", "line.agent.unknown")]);
    expect(app.texts("id:line-role-5")).toEqual(["Backup gatekeeper"]);
    expect(app.texts("id:line-actor-5")).toEqual(["gpt-5.4"]);
    const log = app.texts("id:line-log").join("\n");
    expect(log).toContain("Worker · Codex");
    expect(log).toContain("Gatekeeper · Claude (opus)");
    expect(log).toContain("Second reviewer · Codex (gpt)");
    await app.press("id:zh");
    expect(app.texts("id:line-role-2")).toEqual(["守门人"]);
    expect(app.texts("id:line-role-3")).toEqual(["评审席"]);
    expect(app.texts("id:line-actor-4")).toEqual([translate("zh", "line.agent.unknown")]);
    const zhLog = app.texts("id:line-log").join("\n");
    expect(zhLog).toContain("守门人 · Claude (opus)");
    expect(zhLog).toContain("评审席 · Codex (gpt)");
    const said = app.texts().join("\n");
    for (const word of ["开工", "执行位", "assignment", "session", "lease"]) expect(said).not.toContain(word);
  });

  test("a new read moves the latest time forward and leaves a chosen time alone", async () => {
    let now = at(12);
    const { app } = await openLine(() => ok(day(now)));
    await replay(app);
    await app.waitFor("id:line-card-1");
    now = at(13);
    await app.wait(31_000);
    expect(app.texts("id:line-clock")).toEqual(["13:00"]);
    await app.press("id:line-play");
    await app.wait(2_000);
    await app.press("id:line-play");
    const chosen = app.texts("id:line-clock");
    expect(chosen).not.toEqual(["13:00"]);
    now = at(14);
    await app.wait(31_000);
    expect(app.texts("id:line-clock")).toEqual(chosen);
    await app.press("id:line-live");
    expect(app.texts("id:line-clock")).toEqual(["14:00"]);
  });

  test("same-scope stale is explicit and a pending new scope clears old cards", async () => {
    let reply = ok(day(at(12)));
    const { app } = await openLine(() => reply);
    await replay(app);
    await app.waitFor("id:line-card-1");
    reply = { body: { state: "stale", day: day(at(12)) }, headers: { etag: '"stale"' } };
    await app.wait(31_000);
    expect(app.shows("id:line-stale")).toBe(true);
    expect(app.shows("id:line-card-1")).toBe(true);
    reply = refused("day_pending");
    await app.wait(31_000);
    expect(app.shows("id:line-card-1")).toBe(false);
    reply = ok(day(at(13)));
    await app.waitFor("id:line-card-1");
    expect(app.shows("id:line-stale")).toBe(false);
  });

  test("one followed card keeps only its own events in the log, and Escape shows all again", async () => {
    const { app } = await openLine(() => ok(day(at(12))));
    await replay(app);
    await app.waitFor("id:line-card-1");
    const log = () => app.texts("id:line-log").join("");
    expect(log()).toContain("#1");
    await app.press("id:line-card-2");
    expect(log()).not.toContain("#1");
    expect(log()).toContain("#2");
    expect(app.shows("id:line-unfollow")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("id:line-unfollow")).toBe(false);
    expect(log()).toContain("#1");
  });

  test("a first read in progress, a failed read and a cut read are said in words", async () => {
    let reply = refused("day_pending");
    const { app } = await openLine(() => reply);
    await replay(app);
    await app.waitFor(`text:${translate("en", "line.loading")}`);
    reply = refused("day_read_failed");
    await app.waitFor(`text:${translate("en", "line.reason.day_read_failed")}`);
    expect(app.texts().join("\n")).not.toContain("private");
    reply = ok(day(at(12), [pull(1, { truncated: ["checks"] })]));
    await app.wait(31_000);
    expect(app.texts("id:line-cut")).toEqual([translate("en", "line.cut.some", { count: 1 })]);
  });
});
