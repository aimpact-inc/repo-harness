import { mount, Scroll, signal, Text, View } from "nsh";
import type { BbsCardV1 } from "@rh/core/board/bbs";
import { HOME_BOARD } from "../../test-entries/home-board.fixture";
import { Button } from "../../ui";
import { HomeOverview } from "./HomeOverview";
import { homeViewFromBbs, type HomeView } from "./home-view";
import { HOME_VIEW_SAMPLE } from "./home-view.fixture";

const last = signal("");
const accept = signal(true);
const shown = signal<HomeView>(HOME_VIEW_SAMPLE);

/** One BBS card with no wait rows, through the real mapper. */
const emptyQueue = (card: BbsCardV1): HomeView => homeViewFromBbs(
  { ...HOME_BOARD, repositories: [card], owner_waits: [], recent_merges: [], next_check_at: null },
  [{ repository_id: card.operator_repository_id, display_name: "sample" }],
  { question: () => null, time: iso => iso, age: iso => iso, waitTitle: wait => wait.id, waitContext: (_wait, repository) => repository, paneWords: () => "" },
);

mount(() => (
  <Scroll class="bg-background">
    <View testID="home-overview-root" class="p-6">
      <View class="flex-row gap-2">
        <Button size="sm" testID="home-fixture-unknown" onPress={() => shown.set(emptyQueue(HOME_BOARD.repositories[1]!))}>
          Unknown queue
        </Button>
        <Button size="sm" testID="home-fixture-zero"
          onPress={() => shown.set(emptyQueue({ ...HOME_BOARD.repositories[0]!, owner_waits: 0, active_assignments: 0 }))}>
          Zero queue
        </Button>
        <Button size="sm" testID="home-fixture-refuse" onPress={() => accept.set(false)}>
          Refuse answers
        </Button>
      </View>
      <HomeOverview
        view={shown()}
        day={{ read: { state: "pending" }, earlier: null, showsEarlier: false, todayIsEmpty: false }}
        width={1200} height={900} now={Date.now()}
        onAnswer={async (wait, choice) => {
          last.set(`${accept() ? "answer" : "refused"}:${wait.id}:${choice}`);
          const label = wait.kind === "question" ? wait.choices.find(row => row.id === choice)?.label : undefined;
          return accept() && label ? { state: "answered", choice: label } : { state: "open", reason: "No answer yet" };
        }}
        onOpenPane={async (wait) => { last.set(`pane:${wait.id}`); return null; }}
        onOpenWait={(wait) => last.set(`open:${wait.id}`)}
        onOpenReplay={() => last.set("replay")}
        onPickDay={day => last.set(`day:${day}`)}
        start={null}
        onOpenProject={id => last.set(`project:${id}`)}
      />
      <Text testID="home-overview-last" class="text-foreground">{last()}</Text>
    </View>
  </Scroll>
));
