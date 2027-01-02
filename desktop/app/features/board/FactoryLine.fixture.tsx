import "../../theme/fonts";
import { cleanup, mount, signal, View } from "nsh";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { BoardPage } from "./BoardPage";
import type { HomeView } from "../home/home-view";
import type { BoardSeatsRead } from "./board-api";
import { createQuestionFeed, type QuestionFeedSnapshot } from "../questions/question-feed";
import { fetchQuestions } from "../questions/questions-api";

const shown = signal(true);
const home: HomeView = {
  updated: "12:00", gap: null, reading: false, waiting: null, running: null, stats: [], waits: [], nextCheck: null, merges: [],
  repositories: [
    { id: "repo_0123456789abcdef", name: "repo-harness", state: "active", count: 2, doing: null, workers: [], progress: null, observed: null },
    { id: "repo_fedcba9876543210", name: "Mobile", state: "stale", count: null, doing: null, workers: [], progress: null, observed: "11:30" },
  ],
  unreported: [{ id: "repo_1111111111111111", name: "Offline" }],
};
const seats: BoardSeatsRead = { state: "ok", seats: { protocol: 1, kind: "repo-harness.board-seats", observed_at: "2027-01-01T12:00:00.000Z", repository_id: "1", seats: [
  { address: "t1", name: null, agent: "Codex", state: "live", status: "working", status_kind: "working", status_msg: null, status_ms: null, turn: 1, where: null, branch: null, seat_status: "observed", seat: "worker-codex", issue: 1, pr: null, parent: "1" },
] } };

/** Progress on a stubbed local service, which the test gives with `network`. */
mount(() => {
  const scope={origin:"http://127.0.0.1:43123",registered:["repo_0123456789abcdef","repo_fedcba9876543210","repo_1111111111111111"]};
  const snapshot=signal<QuestionFeedSnapshot>({scope:null,rows:new Map()});
  const feed=createQuestionFeed({read:fetchQuestions,publish:value=>snapshot.set(value)});
  feed.update(scope,[{id:scope.registered[0]!,interval:3000}]);
  cleanup(()=>feed.dispose());
  return (
  <View class="flex-1 bg-background">
    <If when={shown()}>
      <Button size="sm" testID="zh" onPress={() => { setOperatorLocale("zh"); shown.set(false); }}>中文</Button>
    </If>
    <BoardPage
      locationItem={null}
      repositories={[
        { repository_id: "repo_0123456789abcdef", display_name: "repo-harness", access_mode: "read_write" },
        { repository_id: "repo_fedcba9876543210", display_name: "Mobile", access_mode: "read_write" },
        { repository_id: "repo_1111111111111111", display_name: "Offline", access_mode: "read_write" },
      ]}
      selectedRepoId={null}
      origin="http://127.0.0.1:43123"
      refreshTick={1}
      home={home}
      initialSeats={seats}
      questions={{scope:()=>scope,rows:()=>snapshot().rows,reload:feed.reload}}
      onOpen={() => {}}
    />
  </View>
  );
});
