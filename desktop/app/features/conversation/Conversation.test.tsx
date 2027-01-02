import { describe, expect, open, test, type App } from "nsh/test";
import {
  conversationSeatRef,
  decodeOperatorConversation,
  type ConversationReportV1,
  type ConversationSpokenMessageV1,
  type ConversationThreadV1,
  type OperatorConversationV1,
} from "@rh/core/operator/conversation";
import type { BoardParentsSeatV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import { translate } from "../../i18n";
import { answerQuestionFromCard, questionCard } from "@rh/core/board/attention-inbox/ask-question";
import { CONVERSATION, OWNER_QUESTION, THREAD_REPLIES } from "../../test-entries/conversation.fixture";
import type { FixtureReply } from "./Conversation.fixture";

const FIRST = "repo_0123456789abcdef";
const SECOND = "repo_fedcba9876543210";
const REPOSITORIES = [
  { repository_id: FIRST, display_name: "repo-harness" },
  { repository_id: SECOND, display_name: "repo-harness-page" },
] as const;
const API = "http://127.0.0.1:43210/api/v1/repositories";
const CONVERSATION_ROUTE = "/api/v1/conversation/";
const SEATS: BoardSeatsV1 = {
  protocol: 1,
  kind: "repo-harness.board-seats",
  observed_at: "2026-12-21T00:00:00.000Z",
  repository_id: "123456",
  seats: [{
    address: "t1", name: null, agent: "claude-code", state: "live", status: "waiting", status_kind: "waiting",
    status_msg: null, status_ms: 1_000, turn: 1, where: null, branch: null,
    seat_status: "observed", seat: "orchestrator", issue: null, pr: null, parent: null,
  }],
};
const binding = (digit: string) => `binding_${digit.repeat(64)}`;
const threadId = (digit: string) => `thread_${digit.repeat(32)}`;
const en = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);

const text = (id: string, body: string, role: ConversationSpokenMessageV1["role"] = "assistant"): ConversationSpokenMessageV1 => ({
  id,
  role,
  parts: [{ kind: "text", text: body, truncated: false }],
});

const thread = (digit: string, changes: Partial<ConversationThreadV1> = {}): ConversationThreadV1 => ({
  thread_id: threadId(digit),
  binding: binding(digit),
  seat_ref: null,
  issue: null,
  host: "claude",
  availability: { state: "available", source: "log" },
  messages: [],
  omitted_messages: 0,
  source_truncated: false,
  activity: [],
  plan: null,
  ...changes,
});

const page = (repository_id: string, changes: Partial<OperatorConversationV1> = {}): OperatorConversationV1 =>
  decodeOperatorConversation({
    protocol: 3,
    kind: "operator_conversation",
    repository_id,
    orchestrator: thread("a", { messages: [text("m1", "Plan the next wave.")] }),
    workers: [],
    shells: [],
    ...changes,
  });

const ok = (value: unknown): FixtureReply => ({ status: 200, body: JSON.stringify(value) });
const refuse = (status: number, code: string, message = "Refused for a test."): FixtureReply => ({
  status,
  body: JSON.stringify({ error: { code, message, next_action: "Try later." } }),
});

/** The other ways to open a thread stand in one menu. */
const openMore = async (app: App) => {
  await app.waitFor("id:conversation-worker-more");
  await app.press("id:conversation-worker-more");
  await app.waitFor("id:conversation-worker-open-pane");
};

async function openConsole(
  routes: Partial<Record<"read" | "feedback" | "focus" | "close" | "answer" | "shell-open" | "shell-end", (body: Record<string, string>) => FixtureReply>>,
  height = 900,
  documents: () => Readonly<Record<string, object>> = () => ({}),
  width = 920,
) {
  const calls: { readonly route: string; readonly body: Record<string, string> }[] = [];
  const registry: { rows: readonly (typeof REPOSITORIES)[number][]; reads: number } = { rows: REPOSITORIES, reads: 0 };
  const app = await open("./Conversation.fixture.tsx", {
    platform: "macos",
    width,
    height,
    colorScheme: "light",
    clock: { time: Date.UTC(2026, 11, 21) },
    network: {
      [API]: () => {
        registry.reads += 1;
        return { body: { protocol: 1, kind: "operator_repositories", repositories: registry.rows, stale_registrations: 0 } };
      },
      ...Object.fromEntries(Object.keys(documents()).map((path) => [`${API}/${FIRST}/${path}`, () => ({ body: documents()[path] })])),
      [`${API}/*/board/seats`]: { body: SEATS },
    },
    modules: {
      "repo-harness-native": {
        "OperatorHost.randomUuid": "00000000-0000-4000-8000-000000000001",
        "OperatorHost.postWrite": (path: string, raw: string) => {
          const answers = path.endsWith("/questions/answers");
          if (!answers && !path.startsWith(CONVERSATION_ROUTE)) return refuse(503, "unavailable");
          const route = answers ? "answer" : path.slice(CONVERSATION_ROUTE.length);
          const body = JSON.parse(raw) as Record<string, string>;
          calls.push({ route, body });
          const answer = routes[route as keyof typeof routes];
          return answer === undefined ? ok({ status: "closed" }) : answer(body);
        },
      },
    },
  });
  /** Reads the registry again through the title bar, as the user does. */
  const refreshRegistry = async (rows = registry.rows) => {
    const reads = registry.reads;
    registry.rows = rows;
    await app.press("id:header-refresh");
    await app.waitUntil(() => registry.reads > reads);
  };
  const chooseRepository = async (id: string) => {
    await app.press("id:header-repository");
    await app.press(`id:repository-option-${id}`);
  };
  const openLink = (fragment: string) => app.openWithUrl(`repo-harness://console/#${fragment}`);
  await refreshRegistry();
  await app.waitUntil(() => !app.texts().includes(en("repository.select")));
  const bodies = (route: string) => calls.filter((call) => call.route === route).map((call) => call.body);
  return { app, clock: app.clock!, calls, bodies, refreshRegistry, chooseRepository, openLink };
}

async function openConversation(...options: Parameters<typeof openConsole>) {
  const opened = await openConsole(...options);
  // Historical conversation access is still explicitly reachable by URL;
  // normal Chat navigation now opens the project PM.
  await opened.openLink("chat");
  await opened.app.waitFor("id:conversation-connect");
  await opened.app.press("id:conversation-connect");
  return opened;
}

describe("Repository conversation", () => {
  test("shows the orchestrator beside the chosen worker and renders only recorded content", async () => {
    const { app, bodies } = await openConversation({
      read: () =>
        ok(
          page(FIRST, {
            orchestrator: thread("a", {
              omitted_messages: 7,
              source_truncated: true,
              messages: [
                text("m1", "Ship the panes", "user"),
                {
                  id: "m2",
                  role: "assistant",
                  parts: [
                    { kind: "thinking", status: "recorded" },
                    { kind: "tool_call", name: "Bash", summary: "run" },
                    { kind: "omitted", reason: "sensitive" },
                    { kind: "image_placeholder", reason: "remote" },
                    {
                      kind: "code_change",
                      tool: "Edit",
                      file: "BoardPage.tsx",
                      diff: "-old line\n+new line",
                      additions: 1,
                      deletions: 1,
                      truncated: false,
                    },
                  ],
                },
              ],
              activity: [{ message_id: "m2", tool: "Edit", summary: "edit", file: "BoardPage.tsx" }],
              plan: {
                message_id: "m2",
                steps: [
                  { text: "Read the contract", status: "completed" },
                  { text: "Build the panes", status: "in_progress" },
                ],
                omitted_steps: 0,
              },
            }),
            workers: [
              thread("b", { issue: 501, host: "codex", messages: [text("m1", "First worker reply")] }),
              thread("c", {
                issue: 502,
                host: "pi",
                availability: { state: "available", source: "pane" },
                messages: [text("m0", "pane output", "terminal")],
              }),
              thread("d", { host: "agy", availability: { state: "unavailable", reason: "session_unbound" } }),
              thread("e", { source_truncated: true }),
              thread("f"),
            ],
          }),
        ),
    });
    await app.waitFor("text:Ship the panes");
    expect(bodies("read")[0]).toEqual({ repository_id: FIRST, mode: "open" });

    const shown = app.texts().join("\n");
    for (const expected of [
      en("conversation.omitted", { count: 7 }),
      en("conversation.thinking"),
      "Bash",
      en("conversation.hidden.sensitive"),
      en("conversation.image.remote"),
      "new line",
      en("conversation.plan", { done: 1, total: 2 }),
      "Build the panes",
    ]) {
      expect(shown).toContain(expected);
    }

    const partial = `text:${en("conversation.source.truncated")}`;
    expect(app.shows(`id:conversation-orchestrator-thread >> ${partial}`)).toBe(true);
    // The question service does not answer here, so the list does not look as if no thread waits.
    expect(app.shows("id:conversation-waits-unread")).toBe(true);
    const openThread = async (digit: string) => {
      if (app.shows("id:conversation-back")) await app.press("id:conversation-back");
      await app.press(`id:conversation-worker-${threadId(digit)}`);
    };
    await openThread("b");
    expect(app.texts()).toContain("First worker reply");
    expect(app.shows(`id:conversation-worker-thread >> ${partial}`)).toBe(false);

    const panes = [app.layout("id:conversation-orchestrator"), app.layout("id:conversation-workers")];
    expect(panes[0]!.x + panes[0]!.width).toBeLessThanOrEqual(panes[1]!.x + 1);
    expect(panes[1]!.x + panes[1]!.width).toBeLessThanOrEqual(920);

    await openThread("c");
    expect(app.texts()).toContain("pane output");
    expect(app.texts()).toContain(en("conversation.source.pane"));
    expect(app.texts().join("\n")).not.toContain("First worker reply");
    await openThread("d");
    expect(app.texts()).toContain(en("conversation.unavailable.session_unbound"));

    // No message in the newest part of a log does not prove that the thread is empty.
    await openThread("e");
    expect(app.shows(`id:conversation-worker-thread >> ${partial}`)).toBe(true);
    expect(app.texts()).not.toContain(en("conversation.empty"));
    await openThread("f");
    expect(app.shows(`id:conversation-worker-thread >> ${partial}`)).toBe(false);
    expect(app.texts()).toContain(en("conversation.empty"));
  });

  test("lists the threads by what they wait for, and answers a question in its thread", async () => {
    const { questions } = THREAD_REPLIES;
    let open: readonly object[] = questions.questions;
    const { app, clock, bodies } = await openConversation({
      read: () => ok(CONVERSATION),
      feedback: () => ok({ status: "sent" }),
      answer: () => {
        open = [];
        const { question } = answerQuestionFromCard(OWNER_QUESTION, { choice_id: "tell", answered_at: "2026-12-21T00:00:00.000Z" });
        return ok({
          protocol: 1, kind: "operator_question_answer", repository_id: FIRST, outcome: "answered", card: questionCard(question),
        });
      },
    }, 900, () => ({ ...THREAD_REPLIES, questions: { ...questions, questions: open } }));
    const inGroup = (group: string, words: string) => app.shows(`id:conversation-group-${group} >> text:${words}`);
    await app.waitUntil(() => inGroup("running", "#812 切换仓库后清空旧消息"));
    expect(inGroup("running", "运行受影响的用例")).toBe(true);
    expect(inGroup("running", "PR #840")).toBe(true);
    expect(inGroup("idle", "#813 窄窗口布局")).toBe(true);
    expect(inGroup("waits", "#814 界面文案")).toBe(true);
    // No seat reported #815 and no board has its title.
    expect(inGroup("unknown", "#815")).toBe(true);
    const words = app.texts();
    expect(words.indexOf("0.44 发布计划")).toBeLessThan(words.indexOf("布局笔记"));

    await app.press(`id:conversation-worker-${threadId("3")}`);
    await app.waitFor("id:conversation-questions >> id:question-q-words");
    await app.press("id:question-q-words >> role:button[发给总控]");
    await app.press(`id:question-q-words >> role:button[${en("questions.submit")}]`);
    await app.waitUntil(() => app.shows(`text:${en("questions.answer", { answer: "发给总控" })}`));
    // The thread does not wait any more, and the answer stays in view until the thread closes.
    await clock.runFor(4000);
    await app.waitFor(`text:Antigravity · ${en("conversation.state.running")} · 12m`);
    expect(app.shows("id:conversation-questions >> id:question-q-words")).toBe(true);
    await app.press("id:conversation-back");
    expect(inGroup("running", "#814 界面文案")).toBe(true);
    await app.press(`id:conversation-worker-${threadId("1")}`);
    expect(app.shows("id:conversation-questions")).toBe(false);

    await app.press("id:conversation-worker-thread >> id:conversation-quote-m14");
    expect(app.shows("id:conversation-quote")).toBe(true);
    await app.type("id:conversation-input", "Merge after the tests");
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-sent");
    expect(bodies("feedback").map((body) => body.body)).toEqual([
      "> #812 切换仓库后清空旧消息: 新用例通过，正在跑受影响的其余用例。\n\nMerge after the tests",
    ]);
    expect(app.shows("id:conversation-quote")).toBe(false);

    await app.press("id:conversation-back");
    await app.press("id:conversation-page-release-plan");
    await app.waitFor("id:pages-page");
  });

  test("two workers on one issue each show the state and the pull request of their own seat", async () => {
    const seat = (address: string, more: object) => ({ ...SEATS.seats[0]!, address, issue: 501, ...more }) as BoardParentsSeatV1;
    const claude = seat("t1", { seat: "worker-opus-high", status: "idle", status_kind: "idle", pr: 601 });
    const agy = seat("t2", { seat: "worker-neon-high", agent: "agy", status: "working", status_kind: "working", pr: 602 });
    const reviewer = seat("t3", { seat: "gatekeeper", status: "blocked", status_kind: "blocked", pr: 601 });
    let seats = [reviewer, agy, claude];
    const { app, clock } = await openConversation({
      read: () => ok(page(FIRST, { workers: [
        thread("5", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t1") }),
        thread("6", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), host: "agy" }),
      ] })),
    }, 900, () => ({ "board/seats": { ...SEATS, seats } }));
    const row = (group: string, digit: string) => `id:conversation-group-${group} >> id:conversation-worker-${threadId(digit)}`;
    await app.waitFor(row("running", "6"));
    // A row of the right thread pane opens its own terminal, not another worker on the same issue.
    await app.press(row("running", "6"));
    await app.waitFor("id:conversation-worker-thread");
    expect(app.shows("id:rail-chat-t2")).toBe(false);
    expect(app.shows("id:rail-chat-t1")).toBe(false);
    expect(app.texts()).toContain("PR #602");
    await app.press("id:conversation-back");
    expect(app.shows(`${row("running", "6")} >> text:PR #602`)).toBe(true);
    expect(app.shows(`${row("idle", "5")} >> text:PR #601`)).toBe(true);

    seats = [reviewer, claude];
    await clock.runFor(4000);
    await app.waitFor(row("unknown", "6"));
    expect(app.texts()).not.toContain("PR #602");
    expect(app.shows(`${row("idle", "5")} >> text:PR #601`)).toBe(true);
  });

  test("a worker report quotes its thread, and only a thread of the read opens from it", async () => {
    const reports = CONVERSATION.orchestrator!.messages.filter((message): message is ConversationReportV1 => message.role === "report");
    const [closed, live] = [reports.find(({ issue }) => issue === 811)!, reports.find(({ issue }) => issue === 812)!];
    const { app } = await openConversation({ read: () => ok(CONVERSATION) }, 900, () => THREAD_REPLIES);
    const inPane = (selector: string) => `id:conversation-orchestrator-thread >> ${selector}`;
    const button = (words: string) => inPane(`role:button[${en("conversation.role.report")}: ${words}]`);
    await app.waitFor(button("#812 切换仓库后清空旧消息"));

    expect(app.shows(`id:conversation-${closed.id} >> text:#811`)).toBe(true);
    expect(app.shows(button("#811"))).toBe(false);
    // This reply only talks about threads. #813 is in the read, but no report of it came.
    expect(app.texts().join("\n")).toContain("#813 正在核对窄窗口布局");
    expect(app.count(inPane("role:button[/#812/]"))).toBe(1);
    expect(app.count(inPane("role:button[/#813/]"))).toBe(0);

    await app.press(`id:conversation-${live.id}`);
    await app.waitFor("id:conversation-worker-thread");
    expect(app.shows("id:conversation-workers >> text:#812 切换仓库后清空旧消息")).toBe(true);
    expect(app.shows(`id:conversation-recent >> text:${en("conversation.recent")}`)).toBe(true);
    expect(app.shows(`id:conversation-plan >> text:${en("conversation.plan", { done: 2, total: 4 })}`)).toBe(true);
  });

  test("sends one message for a double press and clears it only after the mailbox accepts it", async () => {
    const { app, clock, bodies } = await openConversation({
      read: () => ok(page(FIRST)),
      feedback: () => ({ ...ok({ status: "sent" }), delayMs: 4_000 }),
    });
    await app.waitFor("text:Plan the next wave.");
    expect(app.enabled("id:conversation-send")).toBe(false);
    await app.type("id:conversation-input", "Check the small window too.");
    await app.press("id:conversation-send");
    expect(app.enabled("id:conversation-send")).toBe(false);
    await expect(app.press("id:conversation-send")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await clock.runFor(3_000);
    expect(app.value("id:conversation-input")).toBe("Check the small window too.");
    expect(app.shows("id:conversation-sent")).toBe(false);
    expect(bodies("feedback")).toEqual([
      {
        repository_id: FIRST,
        binding: binding("a"),
        request_id: "00000000-0000-4000-8000-000000000001",
        body: "Check the small window too.",
      },
    ]);
    await app.waitFor("id:conversation-sent");
    expect(app.value("id:conversation-input")).toBe("");
    expect(bodies("feedback")).toHaveLength(1);
  });

  test("keeps a refused draft, and never sends a message with an unknown result again", async () => {
    const answers = [refuse(409, "conversation_binding_stale"), refuse(502, "write_request_failed")];
    const { app, clock, bodies, openLink } = await openConversation({
      read: () => ok(page(FIRST)),
      feedback: () => answers.shift() ?? ok({ status: "sent" }),
    });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "One message");
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-send-refused");
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(app.value("id:conversation-input")).toBe("One message");
    await app.waitFor("text:Plan the next wave.");

    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-send-unknown");
    expect(app.enabled("id:conversation-send")).toBe(false);
    await app.press("id:nav-item-board");
    expect(app.shows("id:conversation-view")).toBe(false);
    await openLink("chat");
    await app.press("id:conversation-connect");
    await clock.runFor(5_000);
    expect(app.shows("id:conversation-send-unknown")).toBe(true);
    expect(app.enabled("id:conversation-send")).toBe(false);
    expect(bodies("feedback")).toHaveLength(2);

    await app.press("id:conversation-send-clear");
    expect(app.value("id:conversation-input")).toBe("");
    expect(bodies("feedback")).toHaveLength(2);
  });

  test("keeps an unsent feedback draft available after a pre-execution 503 refusal", async () => {
    const answers = [
      refuse(503, "busy", "Another write to this target is running."),
      refuse(503, "audit_unavailable", "The operator audit log is unavailable."),
      refuse(409, "reconcile_required"),
    ];
    const { app, clock, bodies } = await openConversation({
      read: () => ok(page(FIRST)),
      feedback: () => answers.shift() ?? ok({ status: "sent" }),
    });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "Keep this draft for a deliberate retry");
    for (const reason of [en("write.refused.busy"), en("write.refused.audit")]) {
      await app.press("id:conversation-send");
      await app.waitFor(`text:${reason}`);
      expect(app.texts().join("\n")).not.toContain("Try later.");
      expect(app.shows("id:conversation-send-unknown")).toBe(false);
      expect(app.shows("id:conversation-send-refused")).toBe(true);
      expect(app.value("id:conversation-input")).toBe("Keep this draft for a deliberate retry");
      await app.waitFor("text:Plan the next wave.");
      expect(app.enabled("id:conversation-send")).toBe(true);
    }
    expect(bodies("feedback")).toHaveLength(2);

    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-send-unknown");
    expect(app.shows("id:conversation-send-refused")).toBe(false);
    expect(app.enabled("id:conversation-send")).toBe(false);
    await clock.runFor(5_000);
    expect(bodies("feedback")).toHaveLength(3);
  });

  test("keeps feedback unsent after a relaunch refusal while the view refreshes", async () => {
    const { app, clock, bodies } = await openConversation({
      read: () => ok(page(FIRST)),
      feedback: () => refuse(409, "mail_recipient_relaunching"),
    });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "Keep this draft");
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-send-refused");
    await clock.runFor(5_000);
    expect(app.value("id:conversation-input")).toBe("Keep this draft");
    expect(app.enabled("id:conversation-send")).toBe(true);
    expect(bodies("feedback")).toHaveLength(1);
    expect(bodies("read").length).toBeGreaterThan(1);
    expect(bodies("read").slice(1).every((body) => body.mode === "refresh")).toBe(true);
  });

  test("holds a draft when the orchestrator session changes until the user keeps it", async () => {
    let session = "a";
    const { app, bodies } = await openConversation({
      read: () =>
        ok(
          page(FIRST, {
            orchestrator: thread("a", { binding: binding(session), messages: [text("m1", `Session ${session}`)] }),
          }),
        ),
      feedback: () => ok({ status: "sent" }),
    });
    await app.waitFor("text:Session a");
    await app.type("id:conversation-input", "For the first session");
    session = "e";
    await app.waitFor("id:conversation-draft-moved");
    expect(app.texts()).not.toContain("Session a");
    expect(app.enabled("id:conversation-send")).toBe(false);

    await app.press("id:conversation-draft-keep");
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-sent");
    expect(bodies("feedback").map((body) => body.binding)).toEqual([binding("e")]);
  });

  test("drops a late answer of the earlier repository and ends its lease once", async () => {
    const { app, clock, calls, bodies, refreshRegistry, chooseRepository } = await openConversation({
      read: ({ repository_id }) =>
        repository_id === FIRST
          ? { ...ok(page(FIRST)), delayMs: 6_000 }
          : ok(page(SECOND, { orchestrator: thread("f", { messages: [text("m1", "Second repository")] }) })),
    });
    expect(bodies("read")).toEqual([{ repository_id: FIRST, mode: "open" }]);
    await refreshRegistry();
    await chooseRepository(SECOND);
    await app.waitFor("text:Second repository");
    expect(bodies("read")[1]).toEqual({ repository_id: SECOND, mode: "open" });
    expect(app.texts()).toContain("repo-harness-page");
    // The close waits for the read that can still open a lease.
    await clock.runFor(2_000);
    expect(bodies("close")).toEqual([]);
    await app.waitUntil(() => bodies("close").length > 0);
    expect(app.texts()).toContain("Second repository");
    expect(app.texts()).not.toContain("Plan the next wave.");
    await clock.runFor(2_000);
    expect(app.texts()).toContain("Second repository");
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(bodies("close")).toEqual([{ repository_id: FIRST }]);
    expect(calls.filter((call) => call.route === "read" && call.body.repository_id === FIRST)).toHaveLength(1);

    await app.press("id:nav-item-board");
    expect(app.shows("id:conversation-view")).toBe(false);
    await app.waitUntil(() => bodies("close").length === 2);
    expect(bodies("close")).toEqual([{ repository_id: FIRST }, { repository_id: SECOND }]);
    const reads = bodies("read").length;
    await clock.runFor(5_000);
    expect(bodies("read")).toHaveLength(reads);
  });

  test("closes when a refresh replaces the removed repository, and opens the next one only on request", async () => {
    let delayMs: number | undefined;
    const { app, clock, calls, bodies, refreshRegistry } = await openConversation({
      read: ({ repository_id }) => ({ ...ok(page(repository_id!)), delayMs }),
    });
    await app.waitFor("text:Plan the next wave.");
    delayMs = 4_000;
    const before = bodies("read").length;
    await app.waitUntil(() => bodies("read").length > before);

    // The registry goes from the first repository to the second one. No selection is empty between them.
    await refreshRegistry([REPOSITORIES[1]]);
    await app.waitFor("id:conversation-connect-panel");
    expect(app.texts()).toContain(en("conversation.connect.title", { repository: "repo-harness-page" }));
    expect(app.shows("id:conversation-view")).toBe(false);
    const reads = bodies("read").length;
    await clock.runFor(10_000);
    expect(app.shows("id:conversation-connect-panel")).toBe(true);
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(bodies("read")).toHaveLength(reads);
    expect(bodies("read").every((body) => body.repository_id === FIRST)).toBe(true);
    expect(bodies("close")).toEqual([{ repository_id: FIRST }]);

    delayMs = undefined;
    await app.press("id:conversation-connect");
    await app.waitFor("text:Plan the next wave.");
    expect(calls.filter((call) => call.body.repository_id === SECOND)[0]).toEqual({
      route: "read",
      body: { repository_id: SECOND, mode: "open" },
    });

    await refreshRegistry([]);
    await app.waitFor("id:conversation-no-repository");
    await app.waitUntil(() => bodies("close").length === 2);
    const closed = bodies("read").length;
    await refreshRegistry(REPOSITORIES);
    await app.waitFor("id:conversation-connect-panel");
    await clock.runFor(5_000);
    expect(bodies("read")).toHaveLength(closed);
  });

  test("a link, a switch on another page and a host restart ask for no access", async () => {
    const { app, clock, calls, bodies, chooseRepository, openLink } = await openConsole({
      read: ({ repository_id }) => ok(page(repository_id!)),
    });
    await openLink("chat");
    await app.waitFor("id:conversation-connect-panel");
    await clock.runFor(5_000);
    expect(calls).toEqual([]);

    // The sidebar list on this page is the user's own choice of a conversation.
    await chooseRepository(SECOND);
    await app.waitFor("text:Plan the next wave.");
    expect(bodies("read")[0]).toEqual({ repository_id: SECOND, mode: "open" });

    await openLink("docs");
    await app.waitUntil(() => bodies("close").length === 1);
    await chooseRepository(FIRST);
    await openLink("chat");
    await app.waitFor("id:conversation-connect-panel");
    await clock.runFor(5_000);
    expect(bodies("read").every((body) => body.repository_id === SECOND)).toBe(true);

    await app.press("id:conversation-connect");
    await app.waitFor("text:Plan the next wave.");
    await app.press("id:host-stop");
    await app.waitUntil(() => bodies("close").length === 2);
    const reads = bodies("read").length;
    await app.press("id:host-ready");
    await app.waitFor("id:conversation-connect-panel");
    await clock.runFor(5_000);
    expect(bodies("read")).toHaveLength(reads);
  });

  test("opens Pages from the right pane only on a press, and the lease ends once", async () => {
    let granted = true;
    const { app, clock, bodies, openLink } = await openConversation({
      read: () => (granted ? ok(page(FIRST)) : refuse(403, "conversation_access_ended")),
    });
    await app.waitFor("text:Plan the next wave.");
    expect(app.shows("id:pages-page")).toBe(false);
    await app.press("id:conversation-workers >> id:conversation-open-pages");
    expect(app.shows("id:pages-page")).toBe(true);
    expect(app.shows("id:conversation-view")).toBe(false);
    await app.waitUntil(() => bodies("close").length > 0);
    const reads = bodies("read").length;
    await clock.runFor(5_000);
    expect(bodies("read")).toHaveLength(reads);
    expect(bodies("close")).toEqual([{ repository_id: FIRST }]);

    // Pages needs no conversation grant, so its entry stays when the access ends.
    granted = false;
    await openLink("chat");
    await app.press("id:conversation-connect");
    await app.waitFor("id:conversation-problem-ended");
    await app.press("id:conversation-workers >> id:conversation-open-pages");
    expect(app.shows("id:pages-page")).toBe(true);
  });

  test("clears the content and stops when the grant ends, and reads again only on request", async () => {
    let granted = true;
    const { app, clock, bodies, calls } = await openConversation({
      read: () => (granted ? ok(page(FIRST)) : refuse(403, "conversation_access_ended")),
    });
    await app.waitFor("text:Plan the next wave.");
    granted = false;
    await app.waitFor("id:conversation-problem-ended");
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(app.enabled("id:conversation-open-pane")).toBe(false);
    expect(bodies("read").at(-1)).toEqual({ repository_id: FIRST, mode: "refresh" });
    const reads = bodies("read").length;
    await clock.runFor(10_000);
    expect(bodies("read")).toHaveLength(reads);

    granted = true;
    await app.press("id:conversation-reconnect");
    await app.waitFor("text:Plan the next wave.");
    expect(bodies("close")).toEqual([{ repository_id: FIRST }]);
    expect(calls.slice(-2)).toEqual([
      { route: "close", body: { repository_id: FIRST } },
      { route: "read", body: { repository_id: FIRST, mode: "open" } },
    ]);
  });

  test("ends the page when an action finds that the grant is gone", async () => {
    const { app, clock, bodies } = await openConversation({
      read: () => ok(page(FIRST)),
      feedback: () => refuse(403, "conversation_access_ended"),
    });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "Too late");
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-problem-ended");
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(app.value("id:conversation-input")).toBe("Too late");
    const reads = bodies("read").length;
    await clock.runFor(10_000);
    expect(bodies("read")).toHaveLength(reads);
    expect(bodies("feedback")).toHaveLength(1);
  });

  test("reports pre-execution 503 focus refusals without marking the pane opening as unknown", async () => {
    const answers = [
      refuse(503, "busy", "Another write to this target is running."),
      refuse(503, "audit_unavailable", "The operator audit log is unavailable."),
      refuse(409, "reconcile_required"),
    ];
    const { app, clock, bodies } = await openConversation({
      read: () => ok(page(FIRST)),
      focus: () => answers.shift() ?? ok({ status: "focused" }),
    });
    await app.waitFor("text:Plan the next wave.");
    for (const reason of [en("write.refused.busy"), en("write.refused.audit")]) {
      await app.press("id:conversation-open-pane");
      await app.waitFor(`text:${en("conversation.pane.refused")}. ${reason}`);
      expect(app.texts()).not.toContain(en("conversation.pane.unknown"));
      await app.waitFor("text:Plan the next wave.");
      expect(app.enabled("id:conversation-open-pane")).toBe(true);
    }
    expect(bodies("focus")).toHaveLength(2);

    await app.press("id:conversation-open-pane");
    await app.waitFor(`text:${en("conversation.pane.unknown")}`);
    expect(app.texts().join("\n")).not.toContain(en("conversation.pane.refused"));
    await clock.runFor(5_000);
    expect(bodies("focus")).toHaveLength(3);
  });

  test("a late feedback refusal cannot replace the ended view or restart reads", async () => {
    let ended = false;
    const { app, clock, bodies } = await openConversation({
      read: () => (ended ? refuse(403, "conversation_access_ended") : ok(page(FIRST))),
      feedback: () => ({ ...refuse(409, "mail_recipient_relaunching"), delayMs: 4_000 }),
    });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "Still unsent");
    await app.press("id:conversation-send");
    ended = true;
    await app.waitFor("id:conversation-problem-ended");
    const reads = bodies("read").length;
    await clock.runFor(5_000);
    expect(app.shows("id:conversation-send-refused")).toBe(true);
    expect(app.shows("id:conversation-reconnect")).toBe(true);
    expect(app.value("id:conversation-input")).toBe("Still unsent");
    expect(bodies("feedback")).toHaveLength(1);
    expect(bodies("read")).toHaveLength(reads);
  });

  test("a stopped message service keeps its own cause on the page until the user connects again", async () => {
    // The service drops the grant with this refusal, and a timed read without a grant gets 403.
    let running = false;
    const { app, clock, bodies } = await openConversation({
      read: ({ mode }) =>
        running ? ok(page(FIRST)) : mode === "open" ? refuse(503, "conversation_unavailable") : refuse(403, "conversation_access_ended"),
    });
    await app.waitFor("id:conversation-problem-refused");
    await clock.runFor(5_000);
    expect(app.shows("id:conversation-problem-ended")).toBe(false);
    expect(app.texts().join("\n")).toContain(en("conversation.refused.service"));
    expect(app.texts().join("\n")).not.toContain(en("conversation.problem.retry"));
    expect(bodies("read")).toEqual([{ repository_id: FIRST, mode: "open" }]);

    running = true;
    await app.press("id:conversation-reconnect");
    await app.waitFor("text:Plan the next wave.");
  });

  test("takes the page away on every failed answer and keeps the draft unsent", async () => {
    let answer = ok(page(FIRST));
    const { app, clock, bodies } = await openConversation({ read: () => answer });
    await app.waitFor("text:Plan the next wave.");
    await app.type("id:conversation-input", "Wait for the service");
    expect(app.enabled("id:conversation-send")).toBe(true);

    for (const [problem, failed] of [
      ["unreachable", refuse(502, "write_request_failed")],
      ["unreadable", ok({ ...page(FIRST), extra: true })],
      ["refused", refuse(503, "busy")],
    ] as const) {
      answer = failed;
      await app.waitFor(`id:conversation-problem-${problem}`);
      expect(app.texts()).not.toContain("Plan the next wave.");
      expect(app.enabled("id:conversation-send")).toBe(false);
      expect(app.enabled("id:conversation-open-pane")).toBe(false);
      expect(app.value("id:conversation-input")).toBe("Wait for the service");
      answer = ok(page(FIRST));
      await app.waitFor("text:Plan the next wave.");
    }
    expect(app.enabled("id:conversation-send")).toBe(true);

    // A read that still runs has not failed: the page stays, but nothing can be sent.
    answer = { ...refuse(502, "write_request_failed"), delayMs: 9_000 };
    await clock.runFor(8_000);
    expect(app.shows("id:conversation-stale")).toBe(true);
    expect(app.texts()).toContain("Plan the next wave.");
    expect(app.enabled("id:conversation-send")).toBe(false);
    expect(app.enabled("id:conversation-open-pane")).toBe(false);
    await expect(app.press("id:conversation-send")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await expect(app.press("id:conversation-open-pane")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.waitFor("id:conversation-problem-unreachable");
    expect(app.texts()).not.toContain("Plan the next wave.");
    expect(app.value("id:conversation-input")).toBe("Wait for the service");
    expect(bodies("feedback")).toEqual([]);
    expect(bodies("focus")).toEqual([]);
  });

  test("asks for the recipient of a draft that was started while no orchestrator showed", async () => {
    let online = false;
    const { app, bodies } = await openConversation({
      read: () => (online ? ok(page(FIRST)) : refuse(502, "write_request_failed")),
      feedback: () => ok({ status: "sent" }),
    });
    await app.waitFor("id:conversation-problem-unreachable");
    await app.type("id:conversation-input", "Started without a page");
    online = true;
    await app.waitFor("id:conversation-draft-moved");
    expect(app.enabled("id:conversation-send")).toBe(false);
    expect(bodies("read").at(-1)).toEqual({ repository_id: FIRST, mode: "refresh" });
    await app.press("id:conversation-draft-keep");
    expect(bodies("feedback")).toEqual([]);
    await app.press("id:conversation-send");
    await app.waitFor("id:conversation-sent");
    expect(bodies("feedback").map((body) => body.binding)).toEqual([binding("a")]);
  });

  test("shows the repository of a Progress list address while another one is selected", async () => {
    const { app, bodies, openLink } = await openConsole(
      { read: ({ repository_id }) => ok(page(repository_id!)), focus: () => ok({ status: "focused" }) },
      1_600,
    );
    const shown = () => app.texts().slice(0, 2);
    await openLink("docs");
    await app.waitUntil(() => shown()[1] === en("nav.docs"));
    expect(shown()[0]).toBe("repo-harness");
    await openLink(`board/${SECOND}`);
    await app.waitUntil(() => shown()[1] === en("nav.board"));
    expect(shown()).toEqual(["repo-harness-page", en("nav.board")]);
    expect(bodies("read")).toEqual([]);
    expect(bodies("feedback")).toEqual([]);
    expect(bodies("focus")).toEqual([]);
  });

  test("focuses a bound worker pane from its thread view, disables unbound workers, and isolates focus notes", async () => {
    const { app, bodies } = await openConversation({
      read: () => ok(CONVERSATION),
      focus: () => ({ ...ok({ status: "focused" }), delayMs: 3_000 }),
    }, 900, () => THREAD_REPLIES);
    await app.waitFor(`id:conversation-worker-${threadId("4")}`);

    // An unbound worker (#815) has no terminal to focus.
    await app.press(`id:conversation-worker-${threadId("4")}`);
    await openMore(app);
    expect(app.enabled("id:conversation-worker-observe")).toBe(false);
    expect(app.enabled("id:conversation-worker-open-pane")).toBe(false);
    await expect(app.press("id:conversation-worker-open-pane")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.keyboard.press("escape");

    // A bound worker (#812) sends only its binding and shows its own focus states.
    await app.press("id:conversation-back");
    await app.press(`id:conversation-worker-${threadId("1")}`);
    await openMore(app);
    expect(app.enabled("id:conversation-worker-open-pane")).toBe(true);
    await app.press("id:conversation-worker-observe");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.worker.ended")}`);
    expect(app.shows("id:conversation-worker-thread")).toBe(false);
    expect(bodies("focus")).toEqual([]);
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    expect(app.shows("id:conversation-worker-thread")).toBe(false);
    // The button of the menu waits with the request, so a second one cannot start.
    await expect(app.press("id:conversation-worker-more")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.worker.pane.done")}`);
    expect(app.texts("id:conversation-worker-focus-note")).toEqual([en("conversation.worker.pane.done")]);
    expect(bodies("focus")).toEqual([
      { repository_id: FIRST, binding: binding("1"), request_id: "00000000-0000-4000-8000-000000000001" },
    ]);
    expect(bodies("feedback")).toEqual([]);
    expect(app.shows("id:conversation-focus-note")).toBe(false);

    await app.waitFor(`id:conversation-workers >> text:${en("conversation.worker.ended")}`);
    await app.press("id:conversation-worker-messages");
    await app.waitFor("id:conversation-worker-thread");

    // Another worker thread does not inherit the first worker's focus note.
    await app.press("id:conversation-back");
    await app.press(`id:conversation-worker-${threadId("2")}`);
    await app.waitFor("id:conversation-worker-more");
    expect(app.shows("id:conversation-worker-focus-note")).toBe(false);
  });

  test("keeps the page and draft when a worker pane closed, and never retries an uncertain worker focus", async () => {
    const answers = [
      refuse(409, "conversation_pane_unavailable", "This worker window cannot be confirmed. It may have closed or belong to another task."),
      refuse(503, "busy", "Another write to this target is running."),
      refuse(409, "reconcile_required"),
      refuse(403, "conversation_access_ended"),
    ];
    const { app, clock, bodies } = await openConversation({
      read: () => ok(CONVERSATION),
      focus: () => answers.shift() ?? ok({ status: "focused" }),
    }, 900, () => THREAD_REPLIES);
    await app.waitFor(`id:conversation-worker-${threadId("1")}`);
    await app.type("id:conversation-input", "Keep this draft untouched");
    await app.press(`id:conversation-worker-${threadId("1")}`);
    await app.waitFor("id:conversation-worker-more");

    // 409 pane unavailable shows its reason while the conversation, worker thread and draft stay.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`);
    expect(app.texts("id:conversation-worker-focus-note")).toEqual([`${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`]);
    expect(app.texts().join("\n")).not.toContain("Try later.");
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    expect(app.shows("id:conversation-orchestrator-thread")).toBe(true);
    expect(app.shows("id:conversation-problem-ended")).toBe(false);
    expect(app.shows("id:conversation-draft-moved")).toBe(false);
    expect(app.value("id:conversation-input")).toBe("Keep this draft untouched");

    // Pre-execution 503 keeps the page and draft and lets the user press again.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("write.refused.busy")}`);
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    expect(app.value("id:conversation-input")).toBe("Keep this draft untouched");
    expect(app.enabled("id:conversation-worker-more")).toBe(true);

    // Uncertain focus keeps the page and never retries automatically.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.unknown")}`);
    expect(app.texts().join("\n")).not.toContain(en("conversation.pane.refused"));
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    expect(app.value("id:conversation-input")).toBe("Keep this draft untouched");
    await clock.runFor(5_000);
    expect(bodies("focus")).toHaveLength(3);

    // A 403 ended grant still ends the page and stops reads while keeping the draft.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor("id:conversation-problem-ended");
    expect(app.value("id:conversation-input")).toBe("Keep this draft untouched");
    const reads = bodies("read").length;
    await clock.runFor(5_000);
    expect(bodies("read")).toHaveLength(reads);
    expect(bodies("focus")).toHaveLength(4);
  });

  test("retains a departed worker's focus refusal or uncertain result in the worker list in both arrival orders", async () => {
    let workers = CONVERSATION.workers;
    const answers: FixtureReply[] = [
      refuse(409, "conversation_pane_unavailable"),
      { ...refuse(409, "reconcile_required"), delayMs: 3_000 },
      ok({ status: "focused" }),
      refuse(409, "conversation_pane_unavailable"),
    ];
    const { app, clock, chooseRepository } = await openConversation({
      read: ({ repository_id }) => ok(repository_id === FIRST ? { ...CONVERSATION, workers } : page(SECOND)),
      focus: () => answers.shift() ?? ok({ status: "focused" }),
    }, 900, () => THREAD_REPLIES);
    await app.waitFor(`id:conversation-worker-${threadId("1")}`);
    await app.type("id:conversation-input", "Draft stays across departure");

    // Order 1: focus refusal arrives before the refresh removes the worker thread.
    await app.press(`id:conversation-worker-${threadId("1")}`);
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`);
    workers = CONVERSATION.workers.filter((worker) => worker.issue !== 812);
    await app.waitFor("id:conversation-worker-focus-departed");
    expect(app.shows("id:conversation-worker-thread")).toBe(false);
    expect(app.shows("id:conversation-worker-more")).toBe(false);
    expect(app.shows("id:conversation-worker-focus-departed >> text:#812 切换仓库后清空旧消息")).toBe(true);
    expect(
      app.shows(`id:conversation-worker-focus-departed >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`),
    ).toBe(true);
    expect(app.value("id:conversation-input")).toBe("Draft stays across departure");
    await app.press("id:conversation-worker-focus-dismiss");
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);

    // Order 2: refresh removes the worker thread before the focus answer arrives.
    await app.press(`id:conversation-worker-${threadId("2")}`);
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    workers = workers.filter((worker) => worker.issue !== 813);
    await clock.runFor(1_500);
    expect(app.shows("id:conversation-worker-thread")).toBe(false);
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);
    await app.waitFor("id:conversation-worker-focus-departed");
    expect(app.shows("id:conversation-worker-more")).toBe(false);
    expect(app.shows("id:conversation-worker-focus-departed >> text:#813 窄窗口布局")).toBe(true);
    expect(app.shows(`id:conversation-worker-focus-departed >> text:${en("conversation.pane.unknown")}`)).toBe(true);

    // A newer focus request replaces the departed worker notice.
    await app.press("id:conversation-open-pane");
    await app.waitFor(`text:${en("conversation.pane.done")}`);
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);

    // Switching repository clears the departed worker notice.
    await app.press(`id:conversation-worker-${threadId("3")}`);
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`);
    workers = workers.filter((worker) => worker.issue !== 814);
    await app.waitFor("id:conversation-worker-focus-departed");
    expect(app.shows("id:conversation-worker-focus-departed >> text:#814 界面文案")).toBe(true);
    await chooseRepository(SECOND);
    await app.waitFor("text:Plan the next wave.");
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);
  });
});

test("Code shows local service failure instead of expired access", async () => {
  const { app } = await openConsole({ read: () => refuse(503, "conversation_unavailable") });
  await app.press("id:mode-code");
  await app.waitFor(`text:${en("conversation.problem.refused")}`);
  expect(app.texts()).not.toContain(en("code.ended"));
  await app.press("id:code-back-to-bot");
  await app.waitUntil(() => !app.shows("id:code-area"));
});

test("Code opens the selected repository and returns to Bot without navigation", async () => {
  const { app, bodies, clock } = await openConsole({ read: () => ok(CONVERSATION) });
  await app.press("id:mode-code");
  await app.waitFor("id:code-dock");
  expect(bodies("read")[0]).toEqual({repository_id:FIRST, mode:"open"});
  expect(app.shows("id:nav-item-home")).toBe(false);
  expect(app.shows("id:rail-tasks")).toBe(true);
  await app.waitFor("id:header-code-layout");
  expect(app.layout("id:code-tabs")!.y).toBe(app.layout("id:mode-code")!.y);
  await app.press("id:code-tabs");
  await app.rightClick(`id:code-tab-${threadId("1")}`);
  expect(app.menu()?.map(item => item.label)).toContain(en("code.splitDown"));
  await app.chooseMenuItem(en("code.splitDown"));
  await app.waitFor(`id:code-panel-${threadId("2")}`);
  await app.rightClick(`id:code-tab-${threadId("2")}`);
  await app.chooseMenuItem(en("code.zoom"));
  await app.waitUntil(() => !app.shows(`id:code-panel-${threadId("1")}`));
  await app.rightClick(`id:code-tab-${threadId("2")}`);
  await app.chooseMenuItem(en("code.restore"));
  await app.waitFor(`id:code-panel-${threadId("1")}`);
  await app.rightClick(`id:code-tab-${threadId("2")}`);
  await app.chooseMenuItem(en("code.closePane"));
  await app.waitUntil(() => !app.shows(`id:code-panel-${threadId("2")}`));
  await app.press("id:code-rows");
  await app.press("id:mode-bot");
  await app.waitUntil(() => !app.shows("id:code-area"));
  expect(app.shows("id:header-code-layout")).toBe(false);
  expect(app.shows("id:nav-item-home")).toBe(true);
  await app.press("id:mode-code");
  await app.waitFor("id:code-dock");
  await app.press("id:host-stop");
  await app.waitUntil(() => bodies("close").length === 2);
  const reads = bodies("read").length;
  await app.press("id:host-ready");
  await app.waitFor("id:mode-code");
  await clock.runFor(5000);
  expect(app.shows("id:code-area")).toBe(false);
  expect(bodies("read")).toHaveLength(reads);
});

test("the Code sidebar lists every repository above and the tasks of the shown one below", async () => {
  const { app, bodies } = await openConsole({ read: () => ok(CONVERSATION) });
  await app.press("id:mode-code");
  await app.waitFor("id:code-dock");
  const [top, bottom] = [app.layout("id:rail-repositories")!, app.layout("id:rail-tasks")!];
  expect(Math.abs(top.height - bottom.height)).toBeLessThanOrEqual(1);
  expect(bottom.y).toBeGreaterThanOrEqual(top.y + top.height);
  expect(app.accessibility(`id:rail-repository-${FIRST}`)?.selected).toBe(true);
  await app.press(`id:rail-repository-${SECOND}`);
  await app.waitUntil(() => bodies("read").some((body) => body.repository_id === SECOND));
  expect(app.accessibility(`id:rail-repository-${SECOND}`)?.selected).toBe(true);
  expect(app.accessibility(`id:rail-repository-${FIRST}`)?.selected).toBe(false);
  await app.press(`id:rail-repository-${FIRST}`);
  await app.waitFor("id:code-dock");
});

test("Code marks the one terminal that was chosen, from the chat list, a tab and the pane menu", async () => {
  let workers = ["5", "6", "7"].map((digit, at) =>
    thread(digit, { issue: 501 + at, seat_ref: conversationSeatRef(FIRST, `t${at + 1}`) }));
  let seats = workers.map((worker, at) =>
    ({ ...SEATS.seats[0]!, address: `t${at + 1}`, seat: "worker-opus-high", issue: worker.issue, status: "working", status_kind: "working" }) as BoardParentsSeatV1);
  const { app, clock } = await openConsole({ read: () => ok(page(FIRST, { workers })) }, 900,
    () => ({ "board/seats": { ...SEATS, seats } }));
  const chosen = () => ["t1", "t2", "t3"].filter((seat) => app.accessibility(`id:rail-chat-${seat}`)?.selected);
  await app.press("id:mode-code");
  await app.waitFor("id:code-dock");
  await app.waitFor("id:rail-chat-t2");
  // Three terminals open in two panes: the second and the third share one.
  await app.press("id:rail-chat-t2");
  await app.waitUntil(() => chosen().join() === "t2");
  await app.press("id:rail-chat-t3");
  await app.waitFor(`id:code-panel-${threadId("7")}`);
  await app.waitUntil(() => chosen().join() === "t3");
  await app.press(`id:code-tab-${threadId("6")}`);
  await app.waitUntil(() => chosen().join() === "t2");
  // A tab dropped over the chosen terminal takes its place.
  await app.press("id:rail-chat-t1");
  await app.waitUntil(() => chosen().join() === "t1");
  await app.drag(`id:code-pane-${threadId("6")}`, `id:code-pane-${threadId("5")}`);
  await app.waitUntil(() => !app.shows(`id:code-panel-${threadId("5")}`));
  await app.waitUntil(() => chosen().join() === "t2");
  await app.press("id:rail-chat-t3");
  // An idle task folds away in the sidebar; its terminal keeps its tab.
  seats = seats.map((seat) => seat.address === "t1" ? { ...seat, status: "idle", status_kind: "idle" } : seat);
  await clock.runFor(5000);
  await app.waitUntil(() => !app.shows("id:rail-chat-t1"));
  expect(app.shows(`id:code-tab-${threadId("5")}`)).toBe(true);
  await app.press("id:rail-idle-toggle");
  await app.waitFor("id:rail-chat-t1");
  // Another worker, or a new session of one, rebuilds the panes and leaves the choice.
  await app.press("id:rail-chat-t2");
  await app.waitUntil(() => chosen().join() === "t2");
  workers = [thread("8", { issue: 509, seat_ref: conversationSeatRef(FIRST, "t9") }), ...workers];
  await clock.runFor(5000);
  await app.waitFor(`id:code-tab-${threadId("8")}`);
  await app.waitUntil(() => chosen().join() === "t2");
  workers = workers.map((worker) => worker.issue === 501 ? { ...worker, binding: binding("9") } : worker);
  await clock.runFor(5000);
  await app.waitUntil(() => chosen().join() === "t2");
  // A new layout keeps the chosen terminal in front.
  await app.press("id:code-tabs");
  await app.waitUntil(() => !app.shows(`id:code-panel-${threadId("5")}`));
  expect(app.shows(`id:code-panel-${threadId("6")}`)).toBe(true);
  expect(chosen()).toEqual(["t2"]);
  // One pane has no header of its own.
  expect(app.shows(`id:code-actions-${threadId("6")}`)).toBe(false);
  await app.rightClick(`id:code-tab-${threadId("6")}`);
  await app.chooseMenuItem(en("code.closePane"));
  await app.waitUntil(() => !app.shows(`id:code-tab-${threadId("6")}`));
  await app.waitUntil(() => chosen().length === 1 && chosen()[0] !== "t2");
});

test("New terminal opens a shell beside the chosen terminal, keeps the panes, and only a shell can be ended", async () => {
  const shell = (digit: string) => ({ thread_id: threadId(digit), binding: binding(digit) });
  let shells: ReturnType<typeof shell>[] = [];
  let workers = ["5", "6", "7"].map((digit, at) => thread(digit, { issue: 501 + at, seat_ref: conversationSeatRef(FIRST, `t${at + 1}`) }));
  const agents = workers;
  let refused = false;
  const { app, bodies } = await openConsole({
    read: () => ok(page(FIRST, { orchestrator: null, workers, shells })),
    "shell-open": () => {
      if (refused) return refuse(503, "unavailable");
      const next = shell(["c", "d", "e"][bodies("shell-open").length - 1]!);
      shells = [...shells, next];
      return ok({ status: "opened", thread_id: next.thread_id });
    },
    "shell-end": (body) => {
      shells = shells.filter((row) => row.binding !== body.binding);
      return ok({ status: "ended" });
    },
  });
  const selected = (digit: string) => app.accessibility(`id:code-tab-${threadId(digit)}`)?.selected === true;
  // A project without an agent: the button is there, and it opens the first terminal.
  workers = [];
  await app.press("id:mode-code");
  await app.waitFor(`text:${en("code.empty")}`);
  await app.press("id:code-new-terminal");
  await app.waitFor(`id:code-panel-${threadId("c")}`);
  await app.waitUntil(() => selected("c"));
  expect(app.shows(`id:code-tab-${threadId("c")} >> text:${en("code.shell", { number: 1 })}`)).toBe(true);
  expect(bodies("shell-open")[0]).toMatchObject({ repository_id: FIRST });
  // It is no task.
  expect(app.shows(`id:rail-tasks >> text:${en("code.shell", { number: 1 })}`)).toBe(false);

  // The owner's own arrangement stays when a terminal opens or goes.
  workers = agents;
  await app.waitFor(`id:code-tab-${threadId("7")}`);
  await app.press("id:code-rows");
  await app.press(`id:code-tab-${threadId("6")}`);
  await app.waitUntil(() => selected("6"));
  const upper = app.layout(`id:code-pane-${threadId("5")}`);
  await app.press("id:code-new-terminal");
  await app.waitFor(`id:code-panel-${threadId("d")}`);
  await app.waitUntil(() => selected("d"));
  expect(app.layout(`id:code-pane-${threadId("5")}`)).toEqual(upper);
  expect(app.accessibility("id:code-rows")?.selected).toBe(true);

  await app.rightClick(`id:code-tab-${threadId("6")}`);
  await expect(app.chooseMenuItem(en("code.endShell"))).rejects.toThrow();
  expect(app.shows(`id:code-terminal-x-${threadId("6")}`)).toBe(false);
  await app.press(`id:code-terminal-x-${threadId("d")}`);
  await app.waitFor("id:code-end-terminal-confirm");
  await app.press("id:code-end-terminal-cancel");
  expect(bodies("shell-end")).toEqual([]);
  expect(app.shows(`id:code-tab-${threadId("d")}`)).toBe(true);
  await app.rightClick(`id:code-tab-${threadId("d")}`);
  await app.chooseMenuItem(en("code.endShell"));
  await app.waitFor("id:code-end-terminal-confirm");
  await app.press("id:code-end-terminal-accept");
  await app.waitUntil(() => !app.shows(`id:code-tab-${threadId("d")}`));
  expect(bodies("shell-end")).toMatchObject([{ repository_id: FIRST, binding: binding("d") }]);
  expect(app.shows(`id:code-tab-${threadId("c")}`)).toBe(true);
  expect(app.accessibility("id:code-rows")?.selected).toBe(true);

  refused = true;
  const said: string[] = [];
  app.onDialog((dialog) => { said.push(dialog.title ?? ""); return "OK"; });
  await app.press("id:code-new-terminal");
  await app.waitUntil(() => said.length > 0);
  expect(said).toEqual([en("code.newTerminal.failed")]);
});

test("an unregistered project has no New terminal", async () => {
  const { app, refreshRegistry } = await openConsole({ read: (body) => ok(page(body.repository_id!)) });
  await app.press("id:mode-code");
  await app.waitFor("id:code-new-terminal");
  await refreshRegistry([] as never);
  await app.waitUntil(() => !app.shows("id:code-new-terminal"));
  expect(app.shows("id:code-new-terminal")).toBe(false);
});

test("a worker jump preserves the open conversation and its unsent message", async () => {
  const { app, bodies } = await openConversation({ read: () => ok(CONVERSATION) });
  await app.waitFor(`id:conversation-worker-${threadId("2")}`);
  await app.type("id:conversation-input", "Keep this draft");
  await app.press(`id:conversation-worker-${threadId("2")}`);
  await app.press("id:worker-to-code");
  await app.waitFor(`id:code-panel-${threadId("2")}`);
  expect(app.shows(`id:code-panel-${threadId("4")}`)).toBe(false);
  await app.press("id:code-back-to-bot");
  await app.waitFor("id:worker-to-code");
  expect(app.value("id:conversation-input")).toBe("Keep this draft");
  expect(bodies("close")).toEqual([]);
  expect(bodies("feedback")).toEqual([]);
});

test("a project PM keeps its main draft while an explicitly selected worker owns only a side transcript", async () => {
  const seat = { ...SEATS.seats[0]!, address: "t2", seat: "worker-opus-high", issue: 501 } as BoardParentsSeatV1;
  const { app, bodies, chooseRepository } = await openConsole({
    read: ({ repository_id }) => ok(page(repository_id!, { workers: [
      thread("b", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), messages: [text("m1", "Worker result A")] }),
    ] })),
  }, 900, () => ({ "board/seats": { ...SEATS, seats: [seat] } }), 1440);
  await chooseRepository(FIRST);
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitFor("id:project-thread-t2");
  // The conversation is the page, and the threads stand in a panel that folds.
  expect(app.layout("id:pm-chat")!.width).toBeGreaterThan(app.layout("id:project-threads-pane")!.width);
  await app.press("id:project-threads-toggle");
  expect(app.shows("id:project-threads-pane")).toBe(false);
  await app.press("id:project-threads-toggle");
  await app.waitFor("id:project-thread-t2");
  expect(app.shows("id:project-pm-page")).toBe(true);
  expect(app.shows("id:pm-chat")).toBe(true);
  expect(app.shows("id:conversation-page")).toBe(false);
  expect(bodies("read")).toEqual([]);
  await app.type("id:pm-input", "PM draft A");
  await app.press("id:project-thread-t2");
  await app.waitFor("id:conversation-worker-thread");
  expect(app.shows("text:Worker result A")).toBe(true);
  expect(bodies("read")).toEqual([{ repository_id: FIRST, mode: "open" }]);
  expect(app.shows("id:pm-chat")).toBe(true);
  expect(app.shows("id:conversation-orchestrator-thread")).toBe(false);
  expect(app.value("id:pm-input")).toBe("PM draft A");
  await app.press("id:conversation-back");
  await app.waitFor("id:project-thread-t2");
  await app.waitUntil(() => bodies("close").length === 1);
  expect(bodies("close")).toEqual([{ repository_id: FIRST }]);
  expect(app.shows("text:Worker result A")).toBe(false);
  expect(app.value("id:pm-input")).toBe("PM draft A");
  await app.press("id:project-thread-t2");
  await app.waitFor("id:conversation-worker-thread");
  await chooseRepository(SECOND);
  await app.waitUntil(() => !app.shows("id:conversation-worker-thread"));
  await app.waitUntil(() => bodies("close").length === 2);
  expect(app.shows("id:project-pm-page")).toBe(true);
  expect(app.shows("text:Worker result A")).toBe(false);
  expect(bodies("read").filter(body => body.mode === "open")).toEqual([
    { repository_id: FIRST, mode: "open" }, { repository_id: FIRST, mode: "open" },
  ]);
  expect(bodies("close")).toEqual([{ repository_id: FIRST }, { repository_id: FIRST }]);
  expect(bodies("shell-end")).toEqual([]);
  expect(bodies("feedback")).toEqual([]);
});

test("a drag on the line beside the PM changes the panel within its limits, and the page keeps the width", async () => {
  const seat = { ...SEATS.seats[0]!, address: "t2", seat: "worker-opus-high", issue: 501 } as BoardParentsSeatV1;
  const { app } = await openConsole({ read: () => ok(page(FIRST)) }, 900, () => ({ "board/seats": { ...SEATS, seats: [seat] } }), 1440);
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitFor("id:project-thread-t2");
  const panel = () => Math.round(app.layout("id:project-threads-pane")!.width);
  const first = panel();
  await app.drag("id:project-pm-resize-0", { x: -120, y: 0 });
  expect(panel() - first).toBe(120);
  await app.press("id:nav-item-home");
  await app.waitUntil(() => !app.shows("id:project-pm-page"));
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitUntil(() => app.shows("id:project-threads-pane") && panel() === first + 120);
  // The panel stays wide enough for a thread, and the conversation stays wide enough to read.
  await app.drag("id:project-pm-resize-0", { x: 900, y: 0 });
  expect(panel()).toBeGreaterThan(270);
  await app.drag("id:project-pm-resize-0", { x: -900, y: 0 });
  expect(Math.round(app.layout("id:pm-chat")!.width)).toBeGreaterThan(360);
});

test("in a narrow window the threads lie over the PM until they are closed", async () => {
  const seat = { ...SEATS.seats[0]!, address: "t2", seat: "worker-opus-high", issue: 501 } as BoardParentsSeatV1;
  const { app } = await openConsole({ read: () => ok(page(FIRST)) }, 900, () => ({ "board/seats": { ...SEATS, seats: [seat] } }));
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitFor("id:project-threads-toggle >> text:1");
  expect(app.shows("id:project-threads-pane")).toBe(false);
  const width = app.layout("id:pm-chat")!.width;
  await app.press("id:project-threads-toggle");
  await app.waitFor("id:project-thread-t2");
  expect(app.layout("id:pm-chat")!.width).toBe(width);
  await app.press("id:project-threads-close");
  expect(app.shows("id:project-threads-pane")).toBe(false);
});

test("an open thread stays with the reader when the page gets narrow", async () => {
  const seat = { ...SEATS.seats[0]!, address: "t2", seat: "worker-opus-high", issue: 501 } as BoardParentsSeatV1;
  const { app } = await openConsole({ read: ({ repository_id }) => ok(page(repository_id!, { workers: [
    thread("b", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), messages: [text("m1", "Worker result A")] }),
  ] })) }, 900, () => ({ "board/seats": { ...SEATS, seats: [seat] } }), 1000);
  // The whole sidebar takes the room for both; the thin one gives it back.
  const narrow = () => app.shows("id:project-threads-close") || !app.shows("id:project-threads-pane");
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitFor("id:pm-chat");
  if (narrow()) await app.press("id:nav-rail-toggle");
  await app.waitFor("id:project-thread-t2");
  await app.press("id:project-thread-t2");
  await app.waitFor("text:Worker result A");
  await app.press("id:nav-rail-toggle");
  await app.waitFor("text:Worker result A");
  expect(app.shows("id:project-threads-pane")).toBe(true);
  expect(app.layout("id:pm-chat")!.width).toBeLessThan(760);
});

test("a project without a thread gives the whole page to the PM", async () => {
  const { app } = await openConsole({ read: () => ok(page(FIRST)) }, 900, () => ({ "board/seats": { ...SEATS, seats: [] } }), 1440);
  await app.press(`id:rail-project-${FIRST}-pm`);
  await app.waitFor("id:pm-chat");
  expect(app.shows("id:project-threads-pane")).toBe(false);
  await app.press("id:project-threads-toggle");
  await app.waitFor("id:project-threads-pane");
  await app.waitFor(`text:${en("conversation.workers.none")}`);
});


test("terminal close refusal and unknown outcome leave the actual pane until a new observation proves it ended",async()=>{
  const terminal={thread_id:threadId("c"),binding:binding("c")};
  let shells=[terminal], unknown=false;
  const {app,bodies}=await openConsole({
    read:()=>ok(page(FIRST,{orchestrator:null,workers:[],shells})),
    "shell-end":()=>refuse(409,unknown?"reconcile_required":"conversation_shell_unavailable"),
  });
  const said:string[]=[];
  app.onDialog(dialog=>{said.push(dialog.title??"");return "OK";});
  await app.press("id:mode-code");
  await app.waitFor(`id:code-terminal-x-${terminal.thread_id}`);
  const press=async()=>{
    await app.press(`id:code-terminal-x-${terminal.thread_id}`);
    await app.waitFor("id:code-end-terminal-confirm");
    await app.press("id:code-end-terminal-accept");
  };
  await press();
  await app.waitUntil(()=>said.includes(en("code.endShell.failed")));
  expect(app.shows(`id:code-tab-${terminal.thread_id}`)).toBe(true);
  expect(bodies("shell-end")).toHaveLength(1);
  unknown=true;
  await press();
  await app.waitUntil(()=>said.includes(en("code.endShell.unknown")));
  expect(app.shows(`id:code-tab-${terminal.thread_id}`)).toBe(true);
  expect(bodies("shell-end")).toHaveLength(2);
  // No optimistic disappearance or automatic retry. A later authoritative read proves termination.
  shells=[];
  await app.waitUntil(()=>!app.shows(`id:code-tab-${terminal.thread_id}`));
  expect(bodies("shell-end")).toHaveLength(2);
});
