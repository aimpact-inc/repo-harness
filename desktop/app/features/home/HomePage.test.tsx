import { describe, expect, open, test, type App, type OpenOptions } from "nsh/test";
import { createAskQuestion, questionCard } from "@rh/core/board/attention-inbox/ask-question";
import { decodeBbsHome } from "@rh/core/board/bbs";
import { sha256Hex } from "@rh/core/evidence/sha256";
import { translate } from "../../i18n";
import { localTimeWords } from "../../api/reads";
import { HOME_BOARD } from "../../test-entries/home-board.fixture";
import { campusLayout } from "../board/campus-layout";
import { campusTransform } from "../board/campus-paint";
import { localDay } from "../board/day-api";
import { localInstant, sampleDay, type SampleDay } from "./home-day.fixture";

const FIRST = "repo_0123456789abcdef";
const SECOND = "repo_fedcba9876543210";
const DEPLOY = `42-120-${"a".repeat(64)}`;
const QUESTION = `77-0-${"b".repeat(64)}`;

type Reply = { readonly status: number; readonly body: string };
type Post = (path: string, body: string) => Reply;
const ok = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) });
const refused = (status: number, code: string): Reply => ({
  status, body: JSON.stringify({ error: { code, message: "private failure detail", next_action: "private next action" } }),
});
const openHome = (post: Post, options: OpenOptions = {}): Promise<App> => open("./HomePage.fixture.tsx", {
  platform: "macos", width: 1280, height: 1400, colorScheme: "light", ...options,
  modules: { "repo-harness-native": { "OperatorHost.postWrite": post, "OperatorHost.randomUuid": "request" } },
});
const said = (app: App) => app.texts().join("\n");
const sees = (app: App, words: string) => app.waitUntil(() => said(app).includes(words));

describe("Home on live reads", () => {
  test("a local schedule switches from date plus clock to clock only at New Year", () => {
    const next = new Date(2027, 0, 1, 8, 30).getTime();
    expect(localTimeWords(next, new Date(2026, 11, 31, 23, 59).getTime())).toBe("2027-01-01 08:30");
    expect(localTimeWords(next, new Date(2027, 0, 1, 0, 1).getTime())).toBe("08:30");
    expect(localTimeWords(next, new Date(2027, 0, 2, 0, 1).getTime())).toBe("01-01 08:30");
  });

  test("names each wait with one action, opens only registered repositories and draws no approve button", async () => {
    const app = await openHome(() => ok(HOME_BOARD), {
      width: 920, height: 1400, fontScale: 1.15, colorScheme: "dark", reducedMotion: true,
    });
    await app.waitFor(`id:home-wait-${DEPLOY}`);
    await app.press("id:zh");
    const text = said(app);
    expect(text).toContain("至少 2 件事等你。");
    expect(text).toContain("部署 · PR #125");
    expect(text).toContain("repo-harness · Ship the console");
    expect(text).toContain("查看 PR #125 是否可以部署");
    for (const word of ["BBS", "UTC", "2027-01-01T", "执行位", "议题", "#board/"]) expect(text).not.toContain(word);
    // The narrow page shows the oldest wait, and one press shows the others.
    expect(app.shows(`id:home-wait-${QUESTION}`)).toBe(false);
    await app.press("id:home-waits-more");
    for (const id of [DEPLOY, QUESTION]) expect(app.count(`id:home-wait-${id} >> role:button`)).toBe(1);
    expect(app.shows(`id:home-wait-open-${DEPLOY}`)).toBe(true);

    const answer = `id:home-wait-open-${QUESTION}`;
    expect(app.layout(answer)!.clipped).toBe(false);
    expect(app.layout(answer)!.height).toBeGreaterThanOrEqual(32);
    await app.press(answer);
    await app.waitFor(`text:#board/${SECOND}`);
  });

  test("shows the oldest wait of all repositories first with its age, and a stale or failed read shows no age", async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const [deploy, question] = HOME_BOARD.owner_waits;
    const waits = [{ ...deploy!, created_at: ago(40.5) }, { ...question!, created_at: ago(190) }];
    const stale = { ...HOME_BOARD, owner_waits: waits };
    const fresh = {
      ...HOME_BOARD, status: "2 repositories, 2 owner waits", owner_waits: waits,
      repositories: HOME_BOARD.repositories.map(card => (
        { ...card, freshness: "fresh", owner_waits: 1, parents: card.parents.map(parent => ({ ...parent, freshness: "fresh" })) }
      )),
    };
    const replies = [ok(stale), refused(503, "supervisor_not_running"), ok(fresh)];
    const app = await openHome(() => replies.shift()!);
    const top = (id: string) => app.layout(`id:home-wait-${id}`)!.y;
    await app.waitFor("text:repo-harness · Ship the console · 40m ago");
    expect(top(QUESTION)).toBeLessThan(top(DEPLOY));
    expect(app.shows(`id:home-wait-${QUESTION} >> text:repo-harness-page`)).toBe(true);
    expect(said(app)).toContain("At least 2");
    expect(said(app)).not.toContain("3h ago");

    await app.press("id:refresh");
    await app.waitFor(`text:${translate("en", "home.problem.service")}`);
    expect(said(app)).not.toContain(" ago");
    expect(app.texts()).not.toContain("0");

    await app.press("id:refresh");
    await sees(app, "2 waiting for you.");
    await app.press("id:zh");
    expect(said(app)).toContain("2 件事等你。");
    expect(app.shows(`id:home-wait-${QUESTION} >> text:repo-harness-page · 3 小时前`)).toBe(true);
    expect(app.shows(`id:home-wait-${DEPLOY} >> text:repo-harness · Ship the console · 40 分钟前`)).toBe(true);
    expect(top(QUESTION)).toBeLessThan(top(DEPLOY));
  });

  test("every action is reached by keyboard in reading order, with a visible ring", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.waitFor(`id:home-wait-${DEPLOY}`);
    await app.press("id:zh");
    const ringed = (id: string) => app.viewStyle(`id:${id}`)?.boxShadow?.some(layer => !layer.inset && layer.spread > 0) === true;
    for (const id of [`home-wait-open-${DEPLOY}`, `home-wait-open-${QUESTION}`, "home-open-replay"]) {
      await app.keyboard.press("tab");
      expect([id, ringed(id)]).toEqual([id, true]);
    }
    await app.keyboard.press("enter");
    await app.waitFor("text:#board/replay");
  });

  test("a card with the same question hash but a different numeric repository is never joined",async()=>{
    const id="wrong-repository-card";
    const card=questionCard(createAskQuestion({question_id:id,repository_id:"42",thread_id:"fixture",issue:213,
      question:"Foreign card must stay hidden",boundary:"ordinary",choices:[{id:"yes",label:"Yes"}],created_at:"2026-12-20T03:15:00Z"}));
    const board={...HOME_BOARD,owner_waits:[HOME_BOARD.owner_waits[0]!,{...HOME_BOARD.owner_waits[1]!,id:sha256Hex(id)}]};
    const app=await openHome(()=>ok(board),{network:{[`http://127.0.0.1:43123/api/v1/repositories/${SECOND}/questions`]:{
      body:{protocol:1,kind:"operator_questions",repository_id:SECOND,questions:[card]},
    }}});
    const row=`77-0-${sha256Hex(id)}`;
    await app.waitFor(`id:home-wait-${row}`);
    await app.waitUntil(()=>app.requests().some(request=>request.url.endsWith(`/repositories/${SECOND}/questions`)));
    expect(app.shows("text:Foreign card must stay hidden")).toBe(false);
    expect(app.shows(`id:home-wait-choice-${row}-yes`)).toBe(false);
  });

  test("an ordinary question shows its choices and says answered only after the service records the answer", async () => {
    const id = "ask-213";
    const card = questionCard(createAskQuestion({
      question_id: id, repository_id: "77", thread_id: "thread", issue: 213, question: "Which server first?",
      boundary: "ordinary", choices: [{ id: "shared", label: "Shared" }, { id: "own", label: "Own" }],
      created_at: "2026-12-20T03:15:00.000Z",
    }));
    const wait = { ...HOME_BOARD.owner_waits[1]!, id: sha256Hex(id) };
    const sent: Record<string, unknown>[] = [];
    let accept = false;
    const app = await openHome((path, body) => {
      if (path === "/api/v1/home/bbs") return ok({ ...HOME_BOARD, owner_waits: [HOME_BOARD.owner_waits[0]!, wait] });
      sent.push({ path, ...(JSON.parse(body) as object) });
      return accept
        ? ok({
          protocol: 1, kind: "operator_question_answer", repository_id: SECOND, outcome: "already_answered",
          card: { ...card, status: "answered", selected_choice_id: "own" },
        })
        : refused(409, "question_refused");
    }, {
      network: {
        [`http://127.0.0.1:43123/api/v1/repositories/${SECOND}/questions`]: {
          body: { protocol: 1, kind: "operator_questions", repository_id: SECOND, questions: [card] },
        },
      },
    });
    const row = `77-0-${sha256Hex(id)}`;
    await app.waitFor("text:Which server first?");
    await app.press(`id:home-wait-choice-${row}-shared`);
    await app.waitFor(`id:home-wait-problem-${row}`);
    expect(said(app)).toContain(translate("en", "home.answer.refused"));
    expect(said(app)).not.toContain("private");
    expect(app.shows(`id:home-wait-answer-${row}`)).toBe(false);
    accept = true;
    await app.press(`id:home-wait-choice-${row}-shared`);
    await app.waitFor(`id:home-wait-answer-${row}`);
    // An earlier answer counts, so the row shows the recorded one.
    expect(said(app)).toContain("Answered “Own”");
    expect(app.shows(`id:home-wait-choice-${row}-shared`)).toBe(false);
    expect(app.shows(`id:home-wait-open-${DEPLOY}`)).toBe(true);
    expect(sent.map(({ path, question_id, choice_id }) => [path, question_id, choice_id])).toEqual(
      Array(2).fill([`/api/v1/repositories/${SECOND}/questions/answers`, id, "shared"]),
    );
  });

  test("an authorization opens its actual project without a native conversation grant or action", async () => {
    const calls: string[] = [];
    const app = await openHome((path, _body) => {
      if (path === "/api/v1/home/bbs") return ok(HOME_BOARD);
      calls.push(path);
      return refused(403, "unexpected_write");
    });
    const button = `id:home-wait-open-${DEPLOY}`;
    await app.waitFor(button);
    await app.press(button);
    await app.waitFor(`text:#board/${FIRST}`);
    expect(calls).toEqual([]);
    expect(app.shows(`id:home-wait-problem-${DEPLOY}`)).toBe(false);
  });

  test("a logical PM owner decision opens its project without answering or acquiring a native grant", async () => {
    const questionId = "owner-decision";
    const card = questionCard(createAskQuestion({
      question_id: questionId, repository_id: "77", thread_id: "fixture", issue: 213,
      question: "Release the result?", boundary: "release", choices: [], created_at: "2026-12-20T03:15:00Z", delivery: "pm_inbox",
    }));
    const wait = { ...HOME_BOARD.owner_waits[1]!, id: sha256Hex(questionId), category: "release" as const };
    // Keep the first repository's genuine wait: its exact owner_waits count
    // and the aggregate status must still agree with the transported rows.
    const observed = decodeBbsHome({ ...HOME_BOARD, owner_waits: [HOME_BOARD.owner_waits[0]!, wait] });
    const calls: string[] = [];
    const app = await openHome((path, _body) => {
      if (path === "/api/v1/home/bbs") return ok(observed);
      calls.push(path);
      return refused(403, "unexpected_write");
    }, { network: {
      [`http://127.0.0.1:43123/api/v1/repositories/${SECOND}/questions`]: {
        body: { protocol: 1, kind: "operator_questions", repository_id: SECOND, questions: [card] },
      },
    } });
    await app.waitFor("text:Release the result?");
    await app.press(`id:home-wait-open-77-0-${wait.id}`);
    await app.waitFor(`text:#board/${SECOND}`);
    expect(calls).toEqual([]);
  });

  test("posts only the private empty read, drops refused data and ignores a late earlier success", async () => {
    const calls: string[][] = [];
    const app = await openHome((path, body) => {
      calls.push([path, body]);
      return calls.length <= 2 ? ok(HOME_BOARD) : refused(403, "home_access_denied");
    });
    const row = `id:home-wait-${QUESTION}`;
    await app.waitFor(row);
    await app.press("id:hold");
    await app.waitFor(`text:${translate("en", "home.loading")}`);
    expect(app.shows(row)).toBe(false);
    await app.press("id:refresh");
    await app.waitFor("text:0 of 2 repositories reported");
    await app.press("id:release");
    await app.wait(50);
    expect(app.shows(row)).toBe(false);
    expect(said(app)).toContain("0 of 2 repositories reported");
    expect(said(app)).not.toContain("private");
    expect(calls).toEqual(Array(3).fill(["/api/v1/home/bbs", "{}"]));
  });

  test("only active Factory opts into 3-second local observations then restores the ordinary read",async()=>{
    const bodies:string[]=[];
    const app=await openHome((path,body)=>{if(path==="/api/v1/home/bbs")bodies.push(body);return ok(HOME_BOARD);});
    await app.waitUntil(()=>bodies.length===1);
    expect(bodies).toEqual(["{}"]);
    await app.press("id:factory-active");
    await app.waitUntil(()=>bodies.includes('{"factory":true}'));
    await app.wait(3200);
    expect(bodies.filter(body=>body==='{"factory":true}').length).toBeGreaterThanOrEqual(2);
    await app.press("id:factory-active");
    await app.waitUntil(()=>bodies.at(-1)==="{}");
    const count=bodies.length;
    await app.wait(3200);
    expect(bodies.length).toBe(count);
  });

  test("a stopped message service is named one time with its command, and nothing reads zero", async () => {
    const app = await openHome(() => refused(503, "supervisor_not_running"));
    await app.press("id:many");
    await app.waitFor(`text:${translate("en", "home.problem.service")}`);
    expect(app.texts().filter(text => text === translate("en", "home.problem.service")).length).toBe(1);
    expect(app.texts()).toContain("rh board supervisor");
    expect(app.texts()).toContain(translate("en", "home.waits.unseen"));
    expect(app.texts()).not.toContain("0");
  });

  test("a board that no repository reported to says so once without a retired attention command", async () => {
    const app = await openHome(() => refused(403, "home_access_denied"));
    await app.press("id:many");
    await app.waitFor("text:0 of 16 repositories reported");
    expect(app.texts().filter(text => text.includes("0 of 16")).length).toBe(1);
    expect(app.texts()).not.toContain("rh board attention start --parent <n>");
    expect(said(app)).toContain(translate("en", "home.problem.unreported.body"));
    expect(app.texts()).not.toContain("0");
    await app.press("id:zh");
    await app.waitFor("text:16 个仓库里 0 个报上来了");
    expect(said(app)).not.toContain("权限");
  });

  test("a repository that left the registry takes its waits with it", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.waitFor(`id:home-wait-${DEPLOY}`);
    await app.press("id:remove");
    await app.waitUntil(() => !app.shows(`id:home-wait-${DEPLOY}`));
    for (const hidden of ["#125", "#123"]) expect(said(app)).not.toContain(hidden);
    expect(app.shows(`id:home-wait-open-${QUESTION}`)).toBe(true);
    await app.press("id:registry-error");
    await app.waitFor(`text:${translate("en", "home.problem.registry")}`);
    expect(app.shows(`id:home-wait-open-${QUESTION}`)).toBe(false);
  });

  test("an empty board is not a failed one, and a wrapped reply is refused", async () => {
    const empty = { status: "0 repositories, 0 owner waits", repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
    const replies: unknown[] = [empty, { data: HOME_BOARD }];
    const app = await openHome(() => ok(replies.shift()));
    await app.waitFor(`text:${translate("en", "home.waits.unknown")}`);
    await app.press("id:refresh");
    await app.waitFor(`text:${translate("en", "home.problem.failed")}`);
    expect(app.shows(`id:home-wait-${QUESTION}`)).toBe(false);
  });

  test("says which service is missing when the page has no address or no repository", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.press("id:none");
    await app.waitFor(`text:${translate("en", "home.problem.none")}`);
    expect(app.texts()).toContain("rh init");
    expect(said(app)).toContain(translate("en", "home.empty.title"));
    await app.press("id:can-add");
    await app.press("id:home-add-project");
    await app.waitFor("text:add");
    await app.press("id:offline");
    await app.waitFor(`text:${translate("en", "home.problem.offline")}`);
    expect(app.texts()).toContain(translate("en", "home.problem.offline.body"));
  });

  test("reads the board again in the background and keeps the page while it reads", async () => {
    let reads = 0;
    const quiet = {
      ...HOME_BOARD, status: "2 repositories, 0 known owner waits", owner_waits: [],
      repositories: HOME_BOARD.repositories.map(card => ({ ...card, owner_waits: card.owner_waits === null ? null : 0 })),
    };
    const app = await openHome(() => ok(reads++ === 0 ? quiet : HOME_BOARD), { clock: {} });
    await app.waitUntil(() => reads === 1);
    expect(app.shows(`id:home-wait-${DEPLOY}`)).toBe(false);
    await app.clock!.runFor(31_000);
    expect(app.shows(`id:home-wait-${DEPLOY}`)).toBe(true);
    expect(reads).toBe(2);
  });
});

describe("the day of the factory on Home", () => {
  const ORIGIN = "http://127.0.0.1:43123";
  const TODAY = localDay(Date.now()), YESTERDAY = localDay(Date.now(), 1);
  const PROJECTS = [{ repository_id: FIRST, display_name: "repo-harness" }, { repository_id: SECOND, display_name: "repo-harness-page" }];
  const NONE = { status: "2 repositories, 0 owner waits", repositories: HOME_BOARD.repositories.map(card => ({ ...card, freshness: "fresh", owner_waits: 0, next_check_at: null, parents: card.parents.map(parent => ({ ...parent, freshness: "fresh" })) })), owner_waits: [], recent_merges: [], next_check_at: null };
  /** The end of today keeps every sample record in the past of the page. */
  const openDay = (today: SampleDay, previous: string | null, options: OpenOptions = {}) => openHome(() => ok(NONE), {
    network: {
      [`${ORIGIN}/api/v1/factory/day?date=${TODAY}`]: { body: sampleDay(today, TODAY, localInstant(TODAY, 18), previous, PROJECTS) },
      [`${ORIGIN}/api/v1/factory/day?date=${YESTERDAY}`]: { body: sampleDay("usual", YESTERDAY, localInstant(YESTERDAY, 23, 59), null, PROJECTS) },
    },
    ...options,
  });

  test("one sentence says what merged and what waits, and the page rests on the present", async () => {
    const app = await openDay("usual", null);
    await app.waitFor("id:home-factory");
    expect(said(app)).toContain("Today: 3 of your merges observed. Nothing waits for you.");
    expect(app.texts()).toContain("Now");
    // At rest, the line of words is the newest record.
    expect(app.texts("id:home-factory-caption").join(" ")).toContain("15:10");
    expect(app.shows("id:home-waits")).toBe(false);
    for (const word of ["Coverage", "Missing", "source", "GitHub", "record"]) expect(said(app)).not.toContain(word);
  });

  test("a press plays the day to its end, and every mark goes to its own moment", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    await app.press("id:home-factory-play");
    await app.clock!.runFor(1_000);
    expect(app.texts()).not.toContain("Now");
    expect(app.shows("id:home-factory-caption")).toBe(true);
    await app.clock!.runFor(30_000);
    expect(app.texts()).toContain("Now");
    await app.press(`id:home-moment-${FIRST}:101:check_failed:101-4`);
    expect(app.shows("id:home-factory-caption >> text:repo-harness #101 failed its checks")).toBe(true);
    expect(app.shows("id:home-factory-caption >> text:10:04")).toBe(true);
  });

  test("a failed check has a mark at its time, and a review without a time has none", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    expect(app.shows(`id:home-moment-${FIRST}:101:check_failed:101-4`)).toBe(true);
    expect(app.shows(`id:home-moment-${SECOND}:102:review_returned:102-6`)).toBe(false);
  });

  test("nothing plays by itself", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    await app.clock!.runFor(5_000);
    expect(app.texts()).toContain("Now");
  });

  test("an empty morning shows the last day with a record, named as such, and today is one press away", async () => {
    const app = await openDay("quiet", YESTERDAY);
    await sees(app, "Yesterday: 3 of yours merged. Nothing seen yet today. Nothing waits for you.");
    expect(app.texts()).toContain("End");
    await app.press("id:home-day-today");
    await sees(app, "Today: nothing seen yet. Nothing waits for you.");
  });

  test("revalidates the previous day while Home stays mounted and includes a late observed merge", async () => {
    let reads = 0;
    const complete = sampleDay("usual", YESTERDAY, localInstant(YESTERDAY, 23, 59), null, PROJECTS);
    const incomplete = { ...complete, repositories: complete.repositories.map(repo => ({
      ...repo, merges_complete: false, events: repo.events.filter(event => event.kind !== "merged" || event.pull_request !== 105),
    })) };
    const app = await openDay("quiet", YESTERDAY, { clock: {}, network: {
      [`${ORIGIN}/api/v1/factory/day?date=${TODAY}`]: { body: sampleDay("quiet", TODAY, localInstant(TODAY, 18), YESTERDAY, PROJECTS) },
      [`${ORIGIN}/api/v1/factory/day?date=${YESTERDAY}`]: () => ({ body: reads++ === 0 ? incomplete : complete }),
    } });
    await sees(app, "Yesterday: at least 2 of yours merged.");
    await app.clock!.runFor(31_000);
    await sees(app, "Yesterday: 3 of yours merged.");
    expect(reads).toBe(2);
  });

  test("a project that could not be read makes the count a lower bound", async () => {
    const app = await openDay("partial", null);
    await sees(app, "Today: at least 3 of yours merged.");
  });

  test("today says how old its oldest answer of GitHub is, and an earlier day does not", async () => {
    const current = sampleDay("usual", TODAY, localInstant(TODAY, 18), YESTERDAY, PROJECTS);
    // A newer answer (17:55) includes a merge after the oldest answer (17:50).
    const first = current.repositories[0]!;
    const pr = 999;
    const event = { id: "later-merge", at: localInstant(TODAY, 17, 53), kind: "merged" as const, pull_request: pr, head_sha: null, source_ref: "pull_request", commit_time: null, detail: null, timed: true };
    const body = { ...current, repositories: [{ ...first, events: [...first.events, event], pull_requests: [...first.pull_requests, { number: pr, title: "Later merge", issues: [] }] }, ...current.repositories.slice(1)] };
    const app = await openDay("usual", YESTERDAY, { network: {
      [`${ORIGIN}/api/v1/factory/day?date=${TODAY}`]: { body },
      [`${ORIGIN}/api/v1/factory/day?date=${YESTERDAY}`]: { body: sampleDay("usual", YESTERDAY, localInstant(YESTERDAY, 23, 59), null, PROJECTS) },
    } });
    await app.waitFor("id:home-day-read");
    expect(app.texts("id:home-day-read")).toEqual(["Oldest update 17:50"]);
    await sees(app, "Today: 4 of your merges observed.");
    await app.press("id:home-day-earlier");
    await sees(app, "Yesterday: 3 of yours merged.");
    expect(app.shows("id:home-day-read")).toBe(false);
  });

  test("a service that stops answering leaves the last picture with its time, and not as the present", async () => {
    let answers = true;
    const body = sampleDay("usual", TODAY, localInstant(TODAY, 18), null, PROJECTS);
    const app = await openDay("usual", null, { clock: {}, network: {
      [`${ORIGIN}/api/v1/factory/day?date=${TODAY}`]: () => (answers ? { body } : { status: 503, body: { error: { code: "x", message: "x", next_action: "x" } } }),
    } });
    await app.waitFor("id:home-factory");
    expect(app.texts("id:home-factory-clock")).toEqual(["Now"]);
    answers = false;
    await app.clock!.runFor(31_000);
    await app.waitFor("text:The local service does not answer. This is 18:00.");
    expect(app.texts("id:home-factory-clock")).toEqual(["18:00"]);
    answers = true;
    await app.clock!.runFor(31_000);
    await app.waitUntil(() => app.texts("id:home-factory-clock")[0] === "Now");
  });

  test("a day that cannot be read says so and shows no picture of a quiet factory", async () => {
    const app = await openHome(() => ok(NONE), { network: {} });
    await app.waitFor("id:home-factory-unread");
    expect(app.shows("id:home-factory")).toBe(false);
  });

  test("a press on a building opens the conversation with the PM of its project", async () => {
    const app = await openDay("quiet", null);
    await app.waitFor("id:home-factory-picture");
    const size = app.layout("id:home-factory-picture")!;
    const layout = campusLayout(2, new Map());
    const { scale, tx, ty } = campusTransform(size.width, size.height, layout, 1, { x: 0, y: 0 });
    const building = layout.factories[1]!;
    await app.press("id:home-factory-picture", { position: { x: tx + building.x * scale, y: ty + building.y * scale } });
    await app.waitFor(`text:pm:${SECOND}`);
  });

  test("a press on a building during the replay names the moment too", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    await app.press(`id:home-moment-${FIRST}:101:check_failed:101-4`);
    const size = app.layout("id:home-factory-picture")!;
    const layout = campusLayout(2, new Map());
    const { scale, tx, ty } = campusTransform(size.width, size.height, layout, 1, { x: 0, y: 0 });
    const building = layout.factories[1]!;
    await app.press("id:home-factory-picture", { position: { x: tx + building.x * scale, y: ty + building.y * scale } });
    await app.waitFor(`text:replay:${SECOND}:10`);
  });

  test("one button pauses and continues, and another goes back to now", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    expect(app.texts("id:home-factory-play")).toEqual(["Play the day"]);
    expect(app.shows("id:home-factory-rest")).toBe(false);
    await app.press("id:home-factory-play");
    await app.clock!.runFor(5_000);
    expect(app.texts("id:home-factory-play")).toEqual(["Pause"]);
    await app.press("id:home-factory-play");
    expect(app.texts("id:home-factory-play")).toEqual(["Continue"]);
    const paused = app.texts("id:home-factory-clock");
    await app.clock!.runFor(3_000);
    expect(app.texts("id:home-factory-clock")).toEqual(paused);
    await app.press("id:home-factory-play");
    await app.clock!.runFor(2_000);
    expect(app.texts("id:home-factory-clock")).not.toEqual(paused);
    await app.press("id:home-factory-rest");
    expect(app.texts("id:home-factory-clock")).toEqual(["Now"]);
    expect(app.texts("id:home-factory-play")).toEqual(["Play the day"]);
  });

  test("the line of words has its own place and never covers the picture", async () => {
    for (const width of [920, 1280]) {
      const app = await openDay("usual", null, { width, height: 700 });
      await app.waitFor("id:home-factory-caption");
      const picture = app.layout("id:home-factory-picture")!, words = app.layout("id:home-factory-caption")!;
      expect(words.y).toBeGreaterThanOrEqual(picture.y + picture.height);
    }
  });

  test("the day adds one read of the local service, and none for each project", async () => {
    const app = await openDay("usual", null, { clock: {} });
    await app.waitFor("id:home-factory");
    await app.clock!.runFor(65_000);
    const paths = new Set(app.requests().map(request => request.url).filter(url => url.includes("/api/v1/")));
    expect([...paths]).toEqual([`${ORIGIN}/api/v1/factory/day?date=${TODAY}`]);
  });

  test("the page with every step stays one press away", async () => {
    const app = await openDay("usual", null);
    await app.waitFor("id:home-factory");
    await app.press("id:home-open-replay");
    await app.waitFor("text:#board/replay");
  });
});
