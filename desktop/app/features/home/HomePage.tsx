import { cleanup, computed, effect, Scroll, signal } from "nsh";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { fetchBbsHome } from "../../api/client";
import { boardRoomLocation, type WorkspaceLocation } from "../../api/location";
import { registeredLabel } from "../../api/reads";
import { t } from "../../i18n";
import { closeConversation, focusOrchestrator, readConversation } from "../conversation/conversation-api";
import { answerQuestion, fetchQuestions } from "../questions/questions-api";
import { HomeOverview, type HomeAnswer } from "./HomeOverview";
import { liveHomeView, type HomeRead } from "./home-live";
import type { HomeWait } from "./home-view";

/** The page can stay open all day, and a new wait must reach it without a press. */
const HOME_POLL_MS = 30_000;

export interface HomePageProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  /** The store retains its old list on read failure. Only a verified list may join the board read. */
  readonly repositories: readonly OperatorRepositoryV1[] | null;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly onNavigate: (next: WorkspaceLocation) => void;
  readonly onOpenChat: () => void;
  readonly readBbsHome?: typeof fetchBbsHome;
}

interface Answer {
  readonly scope: object;
  readonly read: HomeRead;
  readonly questions: ReadonlyMap<string, readonly QuestionCardV1[]>;
}

/** Opens the orchestrator's Herdr pane. The focus call needs a binding, and only a conversation read gives one. */
async function openOrchestrator(repositoryId: string, repository: string): Promise<string | null> {
  const read = await readConversation(repositoryId, "open");
  try {
    if (read.state !== "ok") return t("home.open.failed", { repository });
    const { orchestrator } = read.conversation;
    if (orchestrator === null) return t("home.open.none", { repository });
    const result = await focusOrchestrator({ repository_id: repositoryId, binding: orchestrator.binding });
    if (result.state === "done") return null;
    return result.state === "refused" ? t("home.open.failed", { repository }) : t("home.open.unknown");
  } finally {
    void closeConversation(repositoryId);
  }
}

async function answerWait(wait: HomeWait, choiceId: string): Promise<HomeAnswer> {
  if (wait.kind !== "question" || wait.question_id === null) return { state: "open", reason: t("home.answer.refused") };
  const answer = await answerQuestion(wait.repository, wait.question_id, choiceId);
  if (answer.state !== "ok") {
    return { state: "open", reason: t(answer.state === "refused" ? "home.answer.refused" : "home.answer.unknown") };
  }
  const { card } = answer.value;
  const choice = card.choices.find(row => row.id === card.selected_choice_id)?.label;
  return choice === undefined ? { state: "open", reason: t("home.answer.unknown") } : { state: "answered", choice };
}

export function HomePage(props: HomePageProps) {
  const registered = computed(() => props.repositories?.map(repo => repo.repository_id).join() ?? "");
  // A new scope is a new object, so an answer counts only for the scope that asked for it.
  const scope = computed(() => {
    const ids = registered();
    return props.origin && ids ? { origin: props.origin, ids: ids.split(","), tick: props.refreshTick } : null;
  });
  const answer = signal<Answer | null>(null);
  const current = computed(() => {
    const value = answer();
    return value !== null && value.scope === scope() ? value : null;
  });

  effect(() => {
    const asked = scope();
    if (asked === null) return;
    const readHome = props.readBbsHome ?? fetchBbsHome;
    let live = true;
    let turn = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const mine = ++turn;
      const result = await readHome();
      if (!live) return;
      const read = result.state === "ok" ? { ...result, at: Date.now() } : result;
      answer.update(last => ({ scope: asked, read, questions: last?.scope === asked ? last.questions : new Map() }));
      timer = setTimeout(() => void run(), HOME_POLL_MS);
      if (result.state !== "ok") return;
      const waiting = new Set(result.home.owner_waits.filter(wait => wait.target_kind === "question").map(wait => wait.repository_id));
      const cards = await Promise.all(result.home.repositories
        .filter(card => waiting.has(card.repository_id) && asked.ids.includes(card.operator_repository_id))
        .map(async card => [card.operator_repository_id, await fetchQuestions(asked.origin, card.operator_repository_id)] as const));
      // The question reads can outlast the poll interval. A later board read then owns the page.
      if (!live || mine !== turn) return;
      const questions = new Map(cards.flatMap(([id, reply]) => (reply.ok ? [[id, reply.data.questions] as const] : [])));
      answer.set({ scope: asked, read, questions });
    };
    void run();
    cleanup(() => {
      live = false;
      clearTimeout(timer);
    });
  });

  const view = computed(() => liveHomeView({
    online: Boolean(props.origin),
    read: current()?.read ?? { state: "loading" },
    registry: props.repositories,
    registryRead: props.refreshTick > 0,
    activity: props.devActivity,
    questions: current()?.questions ?? new Map(),
    now: Date.now(),
  }));
  const board = (id: string) => props.onNavigate(boardRoomLocation(id));

  return (
    <Scroll testID="home-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12">
      <HomeOverview
        view={view()}
        onOpenChat={props.onOpenChat}
        onOpenRepository={board}
        onOpenSeats={() => props.onNavigate({ workspace: "board", module: null, item: null })}
        onOpenWait={wait => board(wait.repository)}
        onOpenPane={wait => openOrchestrator(wait.repository, registeredLabel(props.repositories ?? [], wait.repository))}
        onAnswer={answerWait}
      />
    </Scroll>
  );
}
