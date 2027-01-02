import { describe, expect, open, test, type App } from "nsh/test";
import {
  conversationSeatRef,
  decodeOperatorConversation,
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

async function openProject(...options: Parameters<typeof openConsole>) {
  const opened = await openConsole(...options);
  await opened.app.press(`id:rail-project-${FIRST}-pm`);
  await opened.app.waitFor("id:pm-chat");
  if (!opened.app.shows("id:project-threads-pane")) await opened.app.press("id:project-threads-toggle");
  return opened;
}

async function pickWorker(app: App, address: string) {
  if (app.shows("id:conversation-back")) await app.press("id:conversation-back");
  if (app.shows("id:project-thread-back")) await app.press("id:project-thread-back");
  await app.waitFor(`id:project-thread-${address}`);
  await app.press(`id:project-thread-${address}`);
}

const workerSeat = (address: string, issue: number | null = 501, changes: Partial<BoardParentsSeatV1> = {}) => ({
  ...SEATS.seats[0]!, address, issue, seat: "worker-opus-high", ...changes,
} as BoardParentsSeatV1);
const workerPage = (repository: string, message = "Worker result") => page(repository, {
  workers: [thread("b", { issue: 501, seat_ref: conversationSeatRef(repository, "t2"), messages: [text("m1", message)] })],
});
const workerDocs = () => ({ "board/seats": { ...SEATS, seats: [workerSeat("t2")] } });

describe("Current project worker conversations", () => {
  test("shows only a selected worker's recorded content beside the PM", async () => {
    const addresses = ["a", "b", "c", "d", "e", "f"];
    const worker = (digit: string, changes: Partial<ConversationThreadV1>) => thread(digit, {
      seat_ref: conversationSeatRef(FIRST, "t" + digit), ...changes,
    });
    const observed = page(FIRST, {
      // A real old coordinator can still exist in the read. It is not the project PM.
      orchestrator: thread("9", { messages: [text("m1", "Retired coordinator history")] }),
      workers: [
        worker("a", { omitted_messages: 7, source_truncated: true,
          messages: [text("m1", "Ship the panes", "user"), {
            id: "m2", role: "assistant", parts: [
              { kind: "thinking", status: "recorded" }, { kind: "tool_call", name: "Bash", summary: "run" },
              { kind: "omitted", reason: "sensitive" }, { kind: "image_placeholder", reason: "remote" },
              { kind: "code_change", tool: "Edit", file: "BoardPage.tsx", diff: "-old line\n+new line", additions: 1, deletions: 1, truncated: false },
            ],
          }], activity: [{ message_id: "m2", tool: "Edit", summary: "edit", file: "BoardPage.tsx" }],
          plan: { message_id: "m2", steps: [{ text: "Read the contract", status: "completed" }, { text: "Build the panes", status: "in_progress" }], omitted_steps: 0 },
        }),
        worker("b", { issue: 501, host: "codex", messages: [text("m1", "First worker reply")] }),
        worker("c", { issue: 502, host: "pi", availability: { state: "available", source: "pane" }, messages: [text("m0", "pane output", "terminal")] }),
        worker("d", { host: "agy", availability: { state: "unavailable", reason: "session_unbound" } }),
        worker("e", { source_truncated: true }), worker("f", {}),
      ],
    });
    const { app, bodies } = await openProject({ read: () => ok(observed) }, 1000, () => ({ "board/seats": { ...SEATS, seats: addresses.map(digit => workerSeat("t" + digit)) } }), 1440);
    expect(bodies("read")).toEqual([]);
    await pickWorker(app, "ta");
    await app.waitFor("text:Ship the panes");
    expect(bodies("read")[0]).toEqual({ repository_id: FIRST, mode: "open" });
    const shown = app.texts().join("\n");
    for (const expected of [en("conversation.omitted", { count: 7 }), en("conversation.thinking"), "Bash", en("conversation.hidden.sensitive"), en("conversation.image.remote"), "new line", en("conversation.plan", { done: 1, total: 2 }), "Build the panes"]) expect(shown).toContain(expected);
    expect(shown).not.toContain("Retired coordinator history");
    expect(app.shows("id:pm-chat")).toBe(true);
    const partial = `text:${en("conversation.source.truncated")}`;
    expect(app.shows(`id:conversation-worker-thread >> ${partial}`)).toBe(true);
    await pickWorker(app, "tb"); await app.waitFor("text:First worker reply");
    expect(app.shows(`id:conversation-worker-thread >> ${partial}`)).toBe(false);
    await pickWorker(app, "tc"); await app.waitFor("text:pane output");
    expect(app.texts()).toContain(en("conversation.source.pane"));
    expect(app.texts()).not.toContain("First worker reply");
    await pickWorker(app, "td"); await app.waitFor(`text:${en("conversation.unavailable.session_unbound")}`);
    await openMore(app);
    expect(app.enabled("id:conversation-worker-observe")).toBe(false);
    expect(app.enabled("id:conversation-worker-open-pane")).toBe(false);
    await app.keyboard.press("escape");
    await pickWorker(app, "te"); await app.waitFor(`id:conversation-worker-thread >> ${partial}`);
    expect(app.texts()).not.toContain(en("conversation.empty"));
    await pickWorker(app, "tf"); await app.waitFor(`text:${en("conversation.empty")}`);
  });

  test("lists current seats and answers a question on the selected worker; Pages needs no read lease", async () => {
    const { questions } = THREAD_REPLIES;
    let waiting: readonly object[] = questions.questions;
    const { app, clock, bodies } = await openProject({ read: () => ok(CONVERSATION), answer: () => {
      waiting = [];
      const { question } = answerQuestionFromCard(OWNER_QUESTION, { choice_id: "tell", answered_at: "2026-12-21T00:00:00.000Z" });
      return ok({ protocol: 1, kind: "operator_question_answer", repository_id: FIRST, outcome: "answered", card: questionCard(question) });
    } }, 1000, () => ({ ...THREAD_REPLIES, questions: { ...questions, questions: waiting } }), 1440);
    await app.waitFor("id:project-thread-t812");
    expect(app.shows("id:project-thread-t812 >> text:PR #840")).toBe(true);
    expect(app.shows("id:project-thread-t813")).toBe(true);
    expect(app.shows("id:project-thread-t814")).toBe(true);
    expect(bodies("read")).toEqual([]);
    await pickWorker(app, "t814");
    await app.waitFor("id:conversation-questions >> id:question-q-words");
    await app.press("id:question-q-words >> role:button[发给总控]");
    await app.press(`id:question-q-words >> role:button[${en("questions.submit")}]`);
    await app.waitUntil(() => app.shows(`text:${en("questions.answer", { answer: "发给总控" })}`));
    await clock.runFor(4000);
    expect(app.shows("id:conversation-questions >> id:question-q-words")).toBe(true);
    await pickWorker(app, "t812");
    await app.waitFor("id:conversation-worker-thread");
    expect(app.shows("id:conversation-questions")).toBe(false);
    await app.press("id:conversation-back");
    await app.waitFor("id:conversation-page-release-plan");
    await app.waitUntil(() => bodies("close").length === 2);
    await app.press("id:conversation-page-release-plan");
    await app.waitFor("id:pages-page");
    expect(bodies("feedback")).toEqual([]);
    expect(bodies("close")).toEqual([{ repository_id: FIRST }, { repository_id: FIRST }]);
  });

  test("historic coordinator reports stay out of current Worker transcripts; the user chooses the actual thread", async () => {
    const source = thread("a", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), messages: [text("m1", "Actual first thread")] });
    const target = thread("b", { issue: 502, seat_ref: conversationSeatRef(FIRST, "t3"), messages: [text("m1", "Actual second thread")] });
    // Protocol reports are the old coordinator's log records, not legal Worker messages.
    const reports = [
      { id: "report_" + "8".repeat(32), role: "report" as const, thread_id: threadId("f"), issue: 503 },
      { id: "report_" + "9".repeat(32), role: "report" as const, thread_id: threadId("b"), issue: 502 },
      text("m1", "Read the historic report"),
    ];
    const observed = page(FIRST, { orchestrator: thread("9", { messages: reports }), workers: [source, target] });
    expect(() => page(FIRST, { workers: [{ ...source, messages: reports }, target] })).toThrow("operator conversation is invalid");
    const { app, bodies } = await openProject({ read: () => ok(observed) }, 900,
      () => ({ "board/seats": { ...SEATS, seats: [workerSeat("t2"), workerSeat("t3", 502)] } }), 1440);
    await pickWorker(app, "t2");
    await app.waitFor("text:Actual first thread");
    expect(app.shows(`id:conversation-report_${"8".repeat(32)}`)).toBe(false);
    expect(app.shows(`id:conversation-report_${"9".repeat(32)}`)).toBe(false);
    expect(app.texts()).not.toContain("Read the historic report");
    expect(app.texts()).not.toContain("Actual second thread");
    await pickWorker(app, "t3");
    await app.waitFor("text:Actual second thread");
    expect(app.texts()).not.toContain("Actual first thread");
    expect(bodies("read").filter(body => body.mode === "open")).toEqual([
      { repository_id: FIRST, mode: "open" }, { repository_id: FIRST, mode: "open" },
    ]);
  });

  test("two workers on one issue use their own observed seat and pull request", async () => {
    let seats = [workerSeat("t1", 501, { status: "idle", status_kind: "idle", pr: 601 }),
      workerSeat("t2", 501, { agent: "agy", status: "working", status_kind: "working", pr: 602 }),
      workerSeat("t3", 501, { seat: "gatekeeper", status: "blocked", status_kind: "blocked", pr: 601 })];
    const { app, clock } = await openProject({ read: () => ok(page(FIRST, { workers: [
      thread("5", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t1") }),
      thread("6", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), host: "agy" }),
    ] })) }, 900, () => ({ "board/seats": { ...SEATS, seats } }), 1440);
    await app.waitFor("id:project-thread-t2 >> text:PR #602");
    expect(app.shows("id:project-thread-t1 >> text:PR #601")).toBe(true);
    expect(app.shows("id:project-thread-t3")).toBe(false);
    await pickWorker(app, "t2");
    await app.waitFor("id:conversation-worker-thread");
    expect(app.texts()).toContain("PR #602");
    await app.press("id:conversation-back");
    seats = seats.filter(seat => seat.address !== "t2");
    await clock.runFor(4000);
    await app.waitUntil(() => !app.shows("id:project-thread-t2"));
    expect(app.texts()).not.toContain("PR #602");
    expect(app.shows("id:project-thread-t1 >> text:PR #601")).toBe(true);
  });

  test("retired chat address, PM selection and host restart do not open a worker lease", async () => {
    const { app, clock, bodies, calls, openLink } = await openConsole({ read: ({repository_id}) => ok(workerPage(repository_id!)) }, 900, workerDocs, 1440);
    await openLink("chat");
    await clock.runFor(5000);
    expect(app.shows("id:conversation-view")).toBe(false);
    expect(calls).toEqual([]);
    await openLink("pm");
    await app.waitFor("id:pm-chat");
    expect(bodies("read")).toEqual([]);
    await pickWorker(app, "t2");
    await app.waitFor("text:Worker result");
    await app.press("id:host-stop");
    await app.waitUntil(() => bodies("close").length === 1);
    const reads = bodies("read").length;
    await app.press("id:host-ready");
    await clock.runFor(5000);
    expect(bodies("read")).toHaveLength(reads);
  });

  test("drops delayed old worker reads on registry replacement; no new implicit lease", async () => {
    const { app, clock, bodies, refreshRegistry, chooseRepository } = await openProject({ read: ({ repository_id }) =>
      repository_id === FIRST ? { ...ok(workerPage(FIRST, "Old project")), delayMs: 6000 } : ok(workerPage(SECOND, "New project")),
    }, 900, workerDocs, 1440);
    await pickWorker(app, "t2");
    await app.waitUntil(() => bodies("read").length === 1);
    await refreshRegistry([REPOSITORIES[1]]);
    await clock.runFor(10000);
    expect(app.texts()).not.toContain("Old project");
    expect(bodies("read")).toEqual([{ repository_id: FIRST, mode: "open" }]);
    expect(bodies("close")).toEqual([{ repository_id: FIRST }]);
    await chooseRepository(SECOND);
    await app.press(`id:rail-project-${SECOND}-pm`);
    await app.waitFor("id:pm-chat");
    expect(bodies("read")).toHaveLength(1);
    await refreshRegistry([]);
    await clock.runFor(5000);
    expect(bodies("read")).toHaveLength(1);
  });

  test("clears an ended or failed worker read and only reconnects on request", async () => {
    let reply = ok(workerPage(FIRST));
    const { app, clock, bodies, calls } = await openProject({ read: () => reply }, 900, workerDocs, 1440);
    await pickWorker(app, "t2");
    await app.waitFor("text:Worker result");
    for (const [kind, failed] of [
      ["unreachable", refuse(502, "write_request_failed")],
      ["unreadable", ok({ ...workerPage(FIRST), extra: true })],
      ["refused", refuse(503, "busy")],
    ] as const) {
      reply = failed;
      await app.waitFor(`id:conversation-problem-${kind}`);
      expect(app.texts()).not.toContain("Worker result");
      expect(app.shows("id:conversation-worker-more")).toBe(false);
      reply = ok(workerPage(FIRST));
      await app.waitFor("text:Worker result");
    }
    reply = { ...refuse(502, "write_request_failed"), delayMs: 9000 };
    await clock.runFor(8000);
    expect(app.shows("id:conversation-stale")).toBe(true);
    expect(app.texts()).toContain("Worker result");
    await openMore(app);
    expect(app.enabled("id:conversation-worker-open-pane")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:conversation-problem-unreachable");
    reply = ok(workerPage(FIRST)); await app.waitFor("text:Worker result");
    reply = refuse(403, "conversation_access_ended");
    await app.waitFor("id:conversation-problem-ended");
    const reads = bodies("read").length;
    await clock.runFor(10000); expect(bodies("read")).toHaveLength(reads);
    reply = ok(workerPage(FIRST)); await app.press("id:conversation-reconnect");
    await app.waitFor("text:Worker result");
    expect(calls.slice(-2)).toEqual([{ route: "close", body: { repository_id: FIRST } }, { route: "read", body: { repository_id: FIRST, mode: "open" } }]);
    expect(bodies("focus")).toEqual([]);
    expect(bodies("feedback")).toEqual([]);
  });

  test("a stopped worker service reports its cause until explicit reconnect", async () => {
    let running = false;
    const { app, clock, bodies } = await openProject({ read: ({mode}) => running ? ok(workerPage(FIRST)) : mode === "open" ? refuse(503, "conversation_unavailable") : refuse(403, "conversation_access_ended") }, 900, workerDocs, 1440);
    await pickWorker(app, "t2");
    await app.waitFor("id:conversation-problem-refused");
    await clock.runFor(5000);
    expect(app.shows("id:conversation-problem-ended")).toBe(false);
    expect(app.texts().join("\n")).toContain(en("conversation.refused.service"));
    expect(bodies("read")).toEqual([{ repository_id: FIRST, mode: "open" }]);
    running = true; await app.press("id:conversation-reconnect");
    await app.waitFor("text:Worker result");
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
    const { app, bodies } = await openProject({
      read: () => ok(CONVERSATION),
      focus: () => ({ ...ok({ status: "focused" }), delayMs: 3_000 }),
    }, 900, () => THREAD_REPLIES, 1440);
    await app.waitFor("id:project-thread-t812");
    expect(app.shows("id:project-thread-t815")).toBe(false);
    await pickWorker(app, "t812");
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

    await app.waitFor(`id:conversation-workers >> text:${en("conversation.worker.ended")}`);
    await app.press("id:conversation-worker-messages");
    await app.waitFor("id:conversation-worker-thread");

    // Another worker thread does not inherit the first worker's focus note.
    await pickWorker(app, "t813");
    await app.waitFor("id:conversation-worker-more");
    expect(app.shows("id:conversation-worker-focus-note")).toBe(false);
  });

  test("keeps the page when a worker pane closed, and never retries an uncertain worker focus", async () => {
    const answers = [
      refuse(409, "conversation_pane_unavailable", "This worker window cannot be confirmed. It may have closed or belong to another task."),
      refuse(503, "busy", "Another write to this target is running."),
      refuse(409, "reconcile_required"),
      refuse(403, "conversation_access_ended"),
    ];
    const { app, clock, bodies } = await openProject({
      read: () => ok(CONVERSATION),
      focus: () => answers.shift() ?? ok({ status: "focused" }),
    }, 900, () => THREAD_REPLIES, 1440);
    await pickWorker(app, "t812");
    await app.waitFor("id:conversation-worker-more");

    // 409 pane unavailable shows its reason while the conversation and worker thread stay.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`);
    expect(app.texts("id:conversation-worker-focus-note")).toEqual([`${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`]);
    expect(app.texts().join("\n")).not.toContain("Try later.");
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    expect(app.shows("id:pm-chat")).toBe(true);
    expect(app.shows("id:conversation-problem-ended")).toBe(false);

    // Pre-execution 503 keeps the page and lets the user press again.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("write.refused.busy")}`);
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    expect(app.enabled("id:conversation-worker-more")).toBe(true);

    // Uncertain focus keeps the page and never retries automatically.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.unknown")}`);
    expect(app.texts().join("\n")).not.toContain(en("conversation.pane.refused"));
    expect(app.shows("id:conversation-worker-thread")).toBe(true);
    await clock.runFor(5_000);
    expect(bodies("focus")).toHaveLength(3);

    // A 403 ended grant still ends the page and stops reads.
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor("id:conversation-problem-ended");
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
      refuse(409, "conversation_pane_unavailable"),
    ];
    const { app, clock, chooseRepository } = await openProject({
      read: ({ repository_id }) => ok(repository_id === FIRST ? { ...CONVERSATION, workers } : page(SECOND)),
      focus: () => answers.shift() ?? ok({ status: "focused" }),
    }, 900, () => THREAD_REPLIES, 1440);
    await app.waitFor("id:project-thread-t812");

    // Order 1: focus refusal arrives before the refresh removes the worker thread.
    await pickWorker(app, "t812");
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
    await app.press("id:conversation-worker-focus-dismiss");
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);

    // Order 2: refresh removes the worker thread before the focus answer arrives.
    await pickWorker(app, "t813");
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

    // Switch to another current project worker instead of the retired lead.
    await app.press("id:conversation-worker-focus-dismiss");
    await pickWorker(app, "t814");
    expect(app.shows("id:conversation-worker-focus-departed")).toBe(false);
    await openMore(app);
    await app.press("id:conversation-worker-open-pane");
    await app.waitFor(`id:conversation-workers >> text:${en("conversation.pane.refused")}. ${en("conversation.refused.pane")}`);
    workers = workers.filter((worker) => worker.issue !== 814);
    await app.waitFor("id:conversation-worker-focus-departed");
    expect(app.shows("id:conversation-worker-focus-departed >> text:#814 界面文案")).toBe(true);
    await chooseRepository(SECOND);
    await app.waitFor("id:pm-chat");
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

test("Bot and Code share one native lease for the exact selected worker of two on one issue", async () => {
  const seats = [workerSeat("t1"), workerSeat("t2")];
  let nonce = 0, replaced = false, grant = false;
  const observation = (repositoryId: string, generation: number, replacement: boolean) => page(repositoryId, {
    orchestrator: null,
    workers: [
      thread("5", { binding: binding(generation === 1 ? "5" : "d"), issue: 501, seat_ref: conversationSeatRef(FIRST, "t1"), messages: [text("m1", "First same-name worker")] }),
      thread("6", { binding: binding(replacement ? "a" : generation === 1 ? "6" : "e"), issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), messages: [text("m1", replacement ? "Replacement process" : "Second same-name worker")] }),
    ],
  });
  // Validate every mock state outside the native bridge: a decoder failure must fail this test directly.
  for (const generation of [1, 2]) for (const replacement of [false, true]) expect(() => observation(FIRST, generation, replacement)).not.toThrow();
  const { app, clock, bodies } = await openProject({
    read: ({mode, repository_id}) => {
      // Like the real service: a new view after close gets a new nonce and bindings.
      if (mode === "open" && !grant) { grant = true; nonce++; }
      return grant ? ok(observation(repository_id!, nonce, replaced)) : refuse(403, "conversation_access_ended");
    },
    close: () => { grant = false; return ok({status:"closed"}); },
    focus: ({binding: target}) => target === binding("6") ? ok({status:"focused"}) : refuse(409, "conversation_pane_unavailable"),
  }, 900, () => ({ "board/seats": { ...SEATS, seats } }), 1440);
  await pickWorker(app, "t2");
  await app.waitFor("text:Second same-name worker");
  expect(app.texts()).not.toContain("First same-name worker");
  await app.type("id:pm-input", "Keep this PM draft");
  await app.press("id:worker-to-code");
  await app.waitFor(`id:code-panel-${threadId("6")}`);
  await app.waitUntil(() => app.accessibility("id:rail-chat-t2")?.selected === true);
  expect(app.accessibility("id:rail-chat-t1")?.selected).not.toBe(true);
  await clock.runFor(5000);
  expect(app.shows(`id:code-panel-${threadId("6")}`)).toBe(true);
  await app.press("id:code-back-to-bot");
  await app.waitFor("text:Second same-name worker");
  expect(app.texts()).not.toContain("First same-name worker");
  expect(app.value("id:pm-input")).toBe("Keep this PM draft");
  await clock.runFor(5000);
  expect(app.shows("id:conversation-worker-thread")).toBe(true);
  await openMore(app);
  await app.press("id:conversation-worker-open-pane");
  await app.waitFor(`text:${en("conversation.worker.pane.done")}`);
  expect(bodies("focus")).toMatchObject([{repository_id:FIRST,binding:binding("6")}]);
  expect(bodies("read").filter(body => body.mode === "open")).toEqual([{repository_id:FIRST,mode:"open"}]);
  expect(bodies("close")).toEqual([]);
  // The generic mode button also preserves the current worker rather than picking the first pane.
  await app.press("id:mode-code");
  await app.waitFor(`id:code-panel-${threadId("6")}`);
  expect(app.accessibility("id:rail-chat-t2")?.selected).toBe(true);
  // The same logical thread/seat can be reused by a different process. Never adopt that binding.
  replaced = true;
  await app.waitFor(`text:${en("code.gone")}`);
  expect(app.shows(`id:code-panel-${threadId("5")}`)).toBe(false);
  expect(app.shows(`id:code-panel-${threadId("6")}`)).toBe(false);
  await app.press("id:code-back-to-bot");
  await app.waitFor(`text:${en("conversation.worker.unavailable")}`);
  expect(app.texts()).not.toContain("Replacement process");
  expect(bodies("read").filter(body => body.mode === "open")).toHaveLength(1);
  expect(bodies("close")).toEqual([]);
  await app.press("id:nav-item-home");
  await app.waitUntil(() => bodies("close").length === 1);
  const reads = bodies("read").length;
  await clock.runFor(5000);
  expect(bodies("read")).toHaveLength(reads);
  expect(bodies("shell-open")).toEqual([]);
  expect(bodies("shell-end")).toEqual([]);
  expect(bodies("feedback")).toEqual([]);
});

test("Code while the selected Worker's first read is delayed never opens a different same-name pane", async () => {
  const workers = [
    thread("5", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t1"), messages:[text("m1","First worker")] }),
    thread("6", { issue: 501, seat_ref: conversationSeatRef(FIRST, "t2"), messages:[text("m1","Second worker")] }),
  ];
  const observed = page(FIRST, {orchestrator:null,workers});
  const { app, bodies, clock } = await openProject({
    read: ({mode}) => ({...ok(observed), ...(mode === "open" ? {delayMs:6000} : {})}),
  }, 900, () => ({"board/seats":{...SEATS,seats:[workerSeat("t1"),workerSeat("t2")]}}), 1440);
  await pickWorker(app,"t2");
  await app.waitUntil(() => bodies("read").length === 1);
  expect(app.shows("text:Second worker")).toBe(false);
  await app.press("id:mode-code");
  await clock.runFor(6000);
  await app.waitFor(`id:code-panel-${threadId("6")}`);
  await app.waitUntil(() => app.accessibility("id:rail-chat-t2")?.selected === true);
  expect(app.accessibility("id:rail-chat-t1")?.selected).not.toBe(true);
  expect(bodies("read").filter(body=>body.mode==="open")).toHaveLength(1);
  expect(bodies("close")).toEqual([]);
  expect(bodies("shell-open")).toEqual([]);
  expect(bodies("shell-end")).toEqual([]);
});

test("Code on a different repository releases the old worker and returns to its PM without opening a replacement grant", async () => {
  const { app, bodies, clock } = await openProject({
    read: ({ repository_id }) => ok(workerPage(repository_id!, repository_id === FIRST ? "First project's worker" : "Second project's worker")),
  }, 900, workerDocs, 1440);
  await pickWorker(app, "t2");
  await app.waitFor("text:First project's worker");
  await app.press("id:worker-to-code");
  await app.waitFor(`id:code-panel-${threadId("b")}`);
  await app.press(`id:rail-repository-${SECOND}`);
  await app.waitUntil(() => bodies("read").some(body => body.repository_id === SECOND && body.mode === "open"));
  await app.waitUntil(() => bodies("close").some(body => body.repository_id === FIRST));
  await app.press("id:code-back-to-bot");
  await app.waitFor("id:pm-chat");
  await app.waitFor("id:project-thread-t2");
  await app.waitUntil(() => bodies("close").some(body => body.repository_id === SECOND));
  await clock.runFor(5000);
  expect(app.texts()).not.toContain("First project's worker");
  expect(app.texts()).not.toContain("Second project's worker");
  expect(bodies("read").filter(body => body.mode === "open")).toEqual([
    { repository_id: FIRST, mode: "open" }, { repository_id: SECOND, mode: "open" },
  ]);
  expect(bodies("close")).toEqual([{repository_id:FIRST},{repository_id:SECOND}]);
  await pickWorker(app, "t2");
  await app.waitFor("text:First project's worker");
  expect(bodies("read").filter(body => body.repository_id === FIRST && body.mode === "open")).toHaveLength(2);
  expect(bodies("shell-end")).toEqual([]);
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
  await app.press("id:conversation-worker-thread >> id:conversation-quote-m1");
  const quotedDraft = app.value("id:pm-input");
  expect(quotedDraft).toContain("PM draft A");
  expect(quotedDraft).toContain("Worker result A");
  await app.press("id:conversation-back");
  await app.waitFor("id:project-thread-t2");
  await app.waitUntil(() => bodies("close").length === 1);
  expect(bodies("close")).toEqual([{ repository_id: FIRST }]);
  expect(app.shows("text:Worker result A")).toBe(false);
  expect(app.value("id:pm-input")).toBe(quotedDraft);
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
