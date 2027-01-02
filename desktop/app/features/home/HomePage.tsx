import { Scroll, signal, untracked, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { BOARD_REPLAY_LOCATION, boardRepositoryLocation, type WorkspaceLocation } from "../../api/location";
import { registeredLabel } from "../../api/reads";
import { t } from "../../i18n";
import { openOrchestrator } from "../conversation/conversation-api";
import { answerQuestion } from "../questions/questions-api";
import { HomeOverview, type HomeAnswer } from "./HomeOverview";
import { createHomeDayFeed } from "./home-day-feed";
import type { HomeView, HomeWait } from "./home-view";

export interface HomePageProps {
  readonly view: HomeView;
  readonly repositories: readonly OperatorRepositoryV1[];
  /** The address of the local service, or null while it has none. */
  readonly origin: string | null;
  /** The moment of the replay to open at, in milliseconds. Null is at rest. */
  readonly start: number | null;
  readonly onAddProject?: () => void;
  readonly onNavigate: (next: WorkspaceLocation) => void;
  /** A press on a building. `at` is the moment of the replay, or null while the picture rests. */
  readonly onOpenProject: (id: string, at: number | null) => void;
}

async function answerWait(wait: HomeWait, choiceId: string): Promise<HomeAnswer> {
  if (wait.kind !== "question" || wait.question_id === null) return { state: "open", reason: t("home.answer.refused") };
  const answer = await answerQuestion(wait.repository, wait.question_id, choiceId,wait.expected_sha256);
  if (answer.state !== "ok") {
    return { state: "open", reason: t(answer.state === "refused" ? "home.answer.refused" : "home.answer.unknown") };
  }
  const { card } = answer.value;
  const choice = card.choices.find(row => row.id === card.selected_choice_id)?.label;
  return choice === undefined ? { state: "open", reason: t("home.answer.unknown") } : { state: "answered", choice };
}

export function HomePage(props: HomePageProps) {
  const board = (id: string) => props.onNavigate(boardRepositoryLocation(id));
  const feed = createHomeDayFeed(() => props.origin, untracked(() => props.start));
  const room = signal({ width: 0, height: 0 });
  const side = () => (room().width < 1000 ? 48 : 64);

  return (
    <View class="min-h-0 flex-1 bg-background" onLayout={({ bounds }) => room.set({ width: bounds.size.width, height: bounds.size.height })}>
      <If when={room().width > 0}>
        <Scroll testID="home-page" class="flex-1" contentClass={room().width < 1000 ? "px-6 pt-5 pb-6" : "px-8 pt-6 pb-8"}>
          <HomeOverview
            view={props.view}
            day={{ read: feed.read(), earlier: feed.earlier(), showsEarlier: feed.showsEarlier(), todayIsEmpty: feed.todayIsEmpty() }}
            width={room().width - side()} height={room().height} now={Date.now()}
            start={props.start}
            onPickDay={feed.pick}
            onAddProject={props.onAddProject}
            onOpenProject={props.onOpenProject}
            onOpenReplay={() => props.onNavigate(BOARD_REPLAY_LOCATION)}
            onOpenWait={wait => board(wait.repository)}
            onOpenPane={wait => {if(wait.kind==='authorization'&&wait.logical_question){board(wait.repository);return Promise.resolve(null);}return openOrchestrator(wait.repository, registeredLabel(props.repositories, wait.repository));}}
            onAnswer={answerWait}
          />
        </Scroll>
      </If>
    </View>
  );
}
