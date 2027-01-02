import "../../theme/fonts";
import { cleanup, mount, signal, Text, View } from "nsh";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { BoardPage } from "./BoardPage";
import { HomePage } from "../home/HomePage";
import { homeMoment, replayLocation, type WorkspaceLocation } from "../../api/location";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { HomeView } from "../home/home-view";
import type { BoardSeatsRead } from "./board-api";
import { createQuestionFeed, type QuestionFeedSnapshot } from "../questions/question-feed";
import { fetchQuestions } from "../questions/questions-api";

const shown = signal(true);
const many=signal(false),missing=signal(false),opened=signal<string|null>(null);
const onHome = signal(false);
const navigate = (next: WorkspaceLocation) => { onHome.set(next.workspace === "home"); opened.set(next.item); };
const registered:readonly OperatorRepositoryV1[]=[
  { repository_id: "repo_0123456789abcdef", display_name: "repo-harness" },
  { repository_id: "repo_fedcba9876543210", display_name: "Mobile" },
  { repository_id: "repo_1111111111111111", display_name: "Offline" },
];
const more=Array.from({length:22},(_,i):OperatorRepositoryV1=>({repository_id:`repo_${String(i+1).padStart(16,"0")}`,display_name:`Project ${i+4}`}));
const at="2027-01-01T12:00:00.000Z";
const factory=(unknown:boolean):NonNullable<HomeView["factory"]>=>({protocol:2,observed_at:at,repositories:[{
  repository_id:"1",operator_repository_id:registered[0]!.repository_id,
  pm:unknown?{state:"unobserved",observed_at:null}:{state:"running",observed_at:at},
  workers:unknown?[]:[{id:"t1",seat:"worker-codex",agent:"Codex",issue:1,status:"working",state:"observed",observed_at:at}],
  workers_observed_at:unknown?null:at,
}]});
const home: HomeView = {
  updated: "12:00", gap: null, reading: false, waiting: null, running: null, waits: [],
  repositories: [
    { id: "repo_0123456789abcdef", name: "repo-harness", state: "active", count: 2, observed: null },
    { id: "repo_fedcba9876543210", name: "Mobile", state: "stale", count: null, observed: "11:30" },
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
      <View class="flex-row gap-2"><Button size="sm" testID="zh" onPress={() => { setOperatorLocale("zh"); shown.set(false); }}>中文</Button><Button size="sm" testID="fixture-home" onPress={()=>onHome.set(true)}>Home</Button><Button size="sm" testID="fixture-moment" onPress={()=>navigate(replayLocation({repository_id:"repo_fedcba9876543210",at:new Date(2027,0,1,10,30).getTime()}))}>Moment</Button><Button size="sm" testID="fixture-moment-next" onPress={()=>navigate(replayLocation({repository_id:"repo_0123456789abcdef",at:new Date(2027,0,1,9,30).getTime()}))}>Next moment</Button><Button size="sm" testID="factory-many" onPress={()=>many.set(true)}>25 projects</Button><Button size="sm" testID="factory-source-off" onPress={()=>missing.set(true)}>Source unavailable</Button><Text testID="factory-opened" class="text-foreground">{opened()??""}</Text></View>
    </If>
    <If when={onHome()} else={<BoardPage
      locationItem={opened()}
      repositories={many()?[...registered,...more]:registered}
      selectedRepoId={null}
      origin="http://127.0.0.1:43123"
      refreshTick={1}
      home={{...home,factory:factory(missing())}}
      initialSeats={seats}
      questions={{scope:()=>scope,rows:()=>snapshot().rows,reload:feed.reload}}
      onOpen={navigate}
    />}>
      <HomePage view={home} repositories={registered} origin="http://127.0.0.1:43123" onNavigate={navigate} start={homeMoment(opened())} onOpenProject={(repository_id,at)=>{if(at!==null)navigate(replayLocation({repository_id,at}));}} />
    </If>
  </View>
  );
});
