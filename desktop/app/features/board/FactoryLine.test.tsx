import { liveCampusHits } from "./campus-live-draw";
import type { FactoryLiveRow } from "./factory-live";
import { campusLayout } from "./campus-layout";
import { describe, expect, open, test, type OpenOptions, type StubResponse } from "nsh/test";
import { projectBoardDay, type BoardDayV1, type DayLaunchV1, type DayPullRequestV1 } from "@rh/core/board/day";
import { translate } from "../../i18n";
import { recordedActivitySummary } from "./FactoryLine";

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
const day = (until: string, pulls: readonly DayPullRequestV1[] = [FAILED, MERGED], launches: readonly DayLaunchV1[] = []): BoardDayV1 => projectBoardDay({
  repository: "o/r", from: at(0), to: until, observed_at: until, pulls, pulls_truncated: false, launches, merged: null, day_finished: false,
});
const ok = (value: BoardDayV1): StubResponse => ({ headers: { etag: `"${value.to}"` }, body: { state: "ready", day: value } });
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
    expect(app.shows("id:line-copy-summary")).toBe(true);
    expect(app.texts("id:line-day")).toEqual([translate("en", "line.day.today")]);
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
    expect(app.shows("id:line-art-35-claude")).toBe(true);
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
    expect(app.shows("id:line-art-1-bug")).toBe(true);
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
    // 08:00 to 11:00 is 7.5 s at speed 1.
    await app.wait(4_000);
    expect(app.texts("id:line-count-build")).toEqual(["1"]);
    expect(app.texts("id:line-count-test")).toEqual(["1"]);
    expect(app.texts("id:line-count-merged")).toEqual(["0"]);
    expect(app.shows("id:line-rocket-2")).toBe(false);
    await app.wait(4_500);
    expect(app.shows("id:line-rocket-2")).toBe(true);
    await app.press("id:line-play");
    await app.wait(2_100);
    expect(app.shows("id:line-rocket-2")).toBe(true);
    await app.press("id:line-play");
    await app.wait(3_500);
    expect(app.shows("id:line-rocket-2")).toBe(false);
    expect(app.texts("id:line-clock")).toEqual(["12:00"]);
    expect(app.texts("id:line-count-merged")).toEqual(["1"]);
    expect(app.texts("id:line-play").join("")).toContain(translate("en", "line.play"));
  });

  test("Claude wears a headset only when the record names Claude as reviewer", async () => {
    const launch = { runtime: "claude", issues: [], model: null, seat: "A" };
    const { app } = await openLine(() => ok(day(at(12), [pull(3), pull(4)], [
      { ...launch, kind: "worker", receipt: "build", at: at(9), pull_request: 3 },
      { ...launch, kind: "review", receipt: "review", at: at(10), pull_request: 4 },
    ])));
    await replay(app);
    await app.waitFor("id:line-card-3");
    expect(app.shows("id:line-art-3-claude")).toBe(true);
    expect(app.shows("id:line-art-4-claudeReview")).toBe(true);
  });

  test("Pi, DSH and Grok have distinct pictures and a model alone does not identify DSH", async () => {
    const worker = { kind: "worker", issues: [], at: at(9), seat: "A", model: null } as const;
    const { app } = await openLine(() => ok(day(at(12), [pull(1), pull(2), pull(3), pull(4)], [
      { ...worker, receipt: "pi", pull_request: 1, runtime: "pi" },
      { ...worker, receipt: "dsh", pull_request: 2, runtime: "dsh" },
      { ...worker, receipt: "grok", pull_request: 3, runtime: "grok" },
      { ...worker, receipt: "model", pull_request: 4, kind: "review", runtime: null, model: "deepseek-v4.1-flash" },
    ])));
    await replay(app);
    await app.waitFor("id:line-card-1");
    expect(app.shows("id:line-art-1-pi")).toBe(true);
    expect(app.shows("id:line-art-2-dsh")).toBe(true);
    expect(app.shows("id:line-art-3-grok")).toBe(true);
    expect(app.shows("id:line-art-4-dsh")).toBe(false);
    expect(app.texts("id:line-card-4").join(" ")).toContain("deepseek-v4.1-flash");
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
