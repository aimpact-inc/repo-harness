import { Scroll } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { boardRoomLocation, type WorkspaceLocation } from "../../api/location";
import { registeredLabel } from "../../api/reads";
import { t } from "../../i18n";
import { closeConversation, focusOrchestrator, readConversation } from "../conversation/conversation-api";
import { answerQuestion } from "../questions/questions-api";
import { HomeOverview, type HomeAnswer } from "./HomeOverview";
import type { HomeView, HomeWait } from "./home-view";

export interface HomePageProps {
  readonly view: HomeView;
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly onNavigate: (next: WorkspaceLocation) => void;
  readonly onOpenChat: () => void;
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
  const board = (id: string) => props.onNavigate(boardRoomLocation(id));

  return (
    <Scroll testID="home-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12">
      <HomeOverview
        view={props.view}
        onOpenChat={props.onOpenChat}
        onOpenRepository={board}
        onOpenSeats={() => props.onNavigate({ workspace: "board", module: null, item: null })}
        onOpenWait={wait => board(wait.repository)}
        onOpenPane={wait => openOrchestrator(wait.repository, registeredLabel(props.repositories, wait.repository))}
        onAnswer={answerWait}
      />
    </Scroll>
  );
}
