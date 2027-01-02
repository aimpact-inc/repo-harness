import { describe, expect, open, test, type App, type OpenOptions } from "nsh/test";
import { createAskQuestion, questionCard } from "@rh/core/board/attention-inbox/ask-question";
import { sha256Hex } from "@rh/core/evidence/sha256";
import { translate } from "../../i18n";
import { localTimeWords } from "../../api/reads";
import { HOME_BOARD } from "../../test-entries/home-board.fixture";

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

describe("Home on live reads", () => {
  test("Home opens the distinct recorded replay route without changing project", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.press("id:home-open-replay");
    await app.waitFor("text:#board/replay");
  });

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
    expect(text).toContain("已知 2 件事等你");
    expect(text).toContain("部署 · PR #125");
    expect(text).toContain("repo-harness · Ship the console");
    expect(text).toContain("查看 PR #125 是否可以部署");
    expect(text).toContain("#213 有个问题");
    // The same-day clock omits the date. The fixed fixture crosses New Year.
    const nextCheck = localTimeWords(HOME_BOARD.next_check_at!, Date.now());
    expect(app.shows(`id:home-next-check >> text:${nextCheck}`)).toBe(true);
    expect(text).toContain("repo-harness-page · Fix the page header");
    for (const word of ["BBS", "UTC", "2027-01-01T", "执行位", "议题", "#board/"]) expect(text).not.toContain(word);
    for (const id of [DEPLOY, QUESTION]) expect(app.count(`id:home-wait-${id} >> role:button`)).toBe(1);
    expect(app.shows(`id:home-wait-open-${DEPLOY}`)).toBe(true);

    const answer = `id:home-wait-open-${QUESTION}`;
    expect(app.layout(answer)!.clipped).toBe(false);
    expect(app.layout(answer)!.height).toBeGreaterThanOrEqual(32);
    const card = `id:home-repo-open-${FIRST}`;
    const resting = app.viewStyle(card)!;
    await app.hover(card);
    expect(app.viewStyle(card)?.backgroundColor).not.toBe(resting.backgroundColor);
    await app.press(answer);
    await app.waitFor(`text:#board/${SECOND}`);
    await app.press(card);
    await app.waitFor(`text:#board/${FIRST}`);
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
    expect(app.shows(`id:home-stat-waits >> text:${translate("en", "home.stat.known", { count: 2 })}`)).toBe(true);
    expect(said(app)).not.toContain("3h ago");

    await app.press("id:refresh");
    await app.waitFor(`text:${translate("en", "home.problem.service")}`);
    expect(said(app)).not.toContain(" ago");
    expect(app.texts()).not.toContain("0");

    await app.press("id:refresh");
    await app.waitFor("id:home-stat-waits >> text:Oldest 3h ago");
    await app.press("id:zh");
    expect(app.shows("id:home-stat-waits >> text:最早一件 3 小时前")).toBe(true);
    expect(app.shows(`id:home-wait-${QUESTION} >> text:repo-harness-page · 3 小时前`)).toBe(true);
    expect(app.shows(`id:home-wait-${DEPLOY} >> text:repo-harness · Ship the console · 40 分钟前`)).toBe(true);
    expect(top(QUESTION)).toBeLessThan(top(DEPLOY));
  });

  test("every action is reached by keyboard in reading order, with a visible ring", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.waitFor(`id:home-wait-${DEPLOY}`);
    await app.press("id:zh");
    const ringed = (id: string) => app.viewStyle(`id:${id}`)?.boxShadow?.some(layer => !layer.inset && layer.spread > 0) === true;
    for (const id of [
      "home-open-chat", "home-open-replay", "home-stat-waits", "home-stat-seats", "home-stat-merged",
      `home-wait-open-${DEPLOY}`, `home-wait-open-${QUESTION}`, `home-repo-open-${FIRST}`, `home-repo-open-${SECOND}`,
    ]) {
      await app.keyboard.press("tab");
      expect([id, ringed(id)]).toEqual([id, true]);
    }
    await app.keyboard.press("enter");
    await app.waitFor(`text:#board/${SECOND}`);
  });

  test("repository cards of one row have one width", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.waitFor(`id:home-repo-${SECOND}`);
    const [first, second] = [FIRST, SECOND].map(id => app.layout(`id:home-repo-${id}`)!);
    expect(first!.width).toBe(second!.width);
    expect(first!.y).toBe(second!.y);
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
    const card = questionCard({ ...createAskQuestion({
      question_id: questionId, repository_id: "77", thread_id: "fixture", issue: 213,
      question: "Release the result?", boundary: "release", choices: [], created_at: "2026-12-20T03:15:00Z",
    }), delivery: "pm_inbox" as const });
    const wait = { ...HOME_BOARD.owner_waits[1]!, id: sha256Hex(questionId), category: "release" as const };
    const calls: string[] = [];
    const app = await openHome((path, _body) => {
      if (path === "/api/v1/home/bbs") return ok({ ...HOME_BOARD, owner_waits: [wait] });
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
    await app.press(`id:home-repo-open-${FIRST}`);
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
    expect(app.texts()).toContain(translate("en", "home.unread"));
    expect(app.texts()).not.toContain("0");
    expect(app.texts()).not.toContain(translate("en", "home.unreported"));
    await app.press("id:home-repo-open-repo_0000000000000015");
    await app.waitFor("text:#board/repo_0000000000000015");
  });

  test("a board that no repository reported to says so once without a retired attention command", async () => {
    const app = await openHome(() => refused(403, "home_access_denied"));
    await app.press("id:many");
    await app.waitFor("text:0 of 16 repositories reported");
    expect(app.texts().filter(text => text.includes("0 of 16")).length).toBe(1);
    expect(app.texts()).not.toContain("rh board attention start --parent <n>");
    expect(said(app)).toContain(translate("en", "home.problem.unreported.body"));
    expect(app.texts()).toContain(translate("en", "home.unread"));
    expect(app.texts()).not.toContain("0");
    expect(app.texts()).not.toContain(translate("en", "home.unreported"));
    await app.press("id:zh");
    await app.waitFor("text:16 个仓库里 0 个报上来了");
    expect(said(app)).not.toContain("权限");
  });

  test("a repository that left the registry takes its waits, merges and the shared schedule with it", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.waitFor("id:home-next-check");
    await app.press("id:remove");
    await app.waitUntil(() => !app.shows(`id:home-repo-${FIRST}`));
    await app.waitFor(`id:home-repo-${SECOND}`);
    expect(app.shows(`id:home-wait-${DEPLOY}`)).toBe(false);
    expect(app.shows("id:home-next-check")).toBe(false);
    for (const hidden of ["#125", "#123"]) expect(said(app)).not.toContain(hidden);
    expect(app.shows(`id:home-wait-open-${QUESTION}`)).toBe(true);
    await app.press("id:registry-error");
    await app.waitFor(`text:${translate("en", "home.problem.registry")}`);
    expect(app.shows(`id:home-repo-${SECOND}`)).toBe(false);
    expect(app.shows(`id:home-wait-open-${QUESTION}`)).toBe(false);
  });

  test("an empty board is not a failed one, and a wrapped reply is refused", async () => {
    const empty = { status: "0 repositories, 0 owner waits", repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
    const replies: unknown[] = [empty, { data: HOME_BOARD }];
    const app = await openHome(() => ok(replies.shift()));
    await app.waitFor(`text:${translate("en", "home.unreported")}`);
    expect(said(app)).toContain(translate("en", "home.coverage", { reported: 0, total: 2 }));
    await app.press("id:refresh");
    await app.waitFor(`text:${translate("en", "home.problem.failed")}`);
    expect(app.shows(`id:home-wait-${QUESTION}`)).toBe(false);
  });

  test("says which service is missing when the page has no address or no repository", async () => {
    const app = await openHome(() => ok(HOME_BOARD));
    await app.press("id:none");
    await app.waitFor(`text:${translate("en", "home.problem.none")}`);
    expect(app.texts()).toContain("rh init");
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
    await app.waitFor("id:home-next-check");
    expect(app.shows(`id:home-wait-${DEPLOY}`)).toBe(false);
    await app.clock!.runFor(31_000);
    expect(app.shows(`id:home-wait-${DEPLOY}`)).toBe(true);
    expect(reads).toBe(2);
  });
});
