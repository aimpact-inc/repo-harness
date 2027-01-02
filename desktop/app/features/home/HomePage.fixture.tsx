import "../../theme/fonts";
import { cleanup, computed, effect, mount, setColorScheme, signal, Text, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { fetchBbsHome } from "../../api/client";
import { workspaceHash } from "../../api/location";
import { setOperatorLocale } from "../../i18n";
import { homeActivity } from "../../test-entries/home-board.fixture";
import { Button } from "../../ui";
import { createHomeFeed } from "./home-feed";
import { createQuestionFeed, type QuestionFeedSnapshot } from "../questions/question-feed";
import { fetchQuestions } from "../questions/questions-api";
import { HomePage } from "./HomePage";

const REPOSITORIES: readonly OperatorRepositoryV1[] = [
  { repository_id: "repo_0123456789abcdef", display_name: "repo-harness" },
  { repository_id: "repo_fedcba9876543210", display_name: "repo-harness-page" },
];
const MANY: readonly OperatorRepositoryV1[] = Array.from({ length: 16 }, (_, n) => ({
  repository_id: `repo_00000000000000${String(n).padStart(2, "0")}`, display_name: `project-${n}`,
}));

const registry = signal<readonly OperatorRepositoryV1[] | null>(REPOSITORIES);
const online = signal(true);
const tick = signal(1);
const factoryActive=signal(false);
const route = signal("");
const controls = signal(true);
const adding = signal(false);

// A pending native-module stand-in blocks the test driver, so the decoded reply waits inside the app.
let holdNext = false;
let release: (() => void) | undefined;
const readHome = async (factory?:boolean) => {
  const hold = holdNext;
  holdNext = false;
  const reply = await fetchBbsHome(factory);
  if (hold) await new Promise<void>(resolve => { release = resolve; });
  return reply;
};

/** The live Home page on stubbed transport: `OperatorHost.postWrite` for the board, `fetch` for the question cards. */
mount(() => {
  const scope=computed(()=>{tick();const rows=registry();return online()&&rows!==null?{origin:"http://127.0.0.1:43123",registered:rows.map(row=>row.repository_id)}:null;});
  const snapshot=signal<QuestionFeedSnapshot>({scope:null,rows:new Map()});
  const feed=createQuestionFeed({read:fetchQuestions,publish:value=>snapshot.set(value)});
  cleanup(()=>feed.dispose());
  const homeFeed = createHomeFeed({
    factoryActive,
    origin: () => (online() ? "http://127.0.0.1:43123" : null), hostEpoch:scope,
    questions:()=>{const current=snapshot();return current.scope===scope()?current.rows:new Map();},
    refreshTick: tick, repositories: registry, devActivity: () => homeActivity(Date.now()), readBbsHome: readHome,
  });
  effect(()=>feed.update(scope(),homeFeed.wantedQuestions().map(id=>({id,interval:30_000}))));
  const home=homeFeed.view;
  return (
    <View class="flex-1 bg-background">
      <If when={controls()}>
        <View class="flex-row flex-wrap gap-2 p-2">
          <Button size="sm" testID="hold" onPress={() => { holdNext = true; tick.update(n => n + 1); }}>hold</Button>
          <Button size="sm" testID="release" onPress={() => release?.()}>release</Button>
          <Button size="sm" testID="factory-active" onPress={()=>factoryActive.update(v=>!v)}>Live factory</Button>
          <Button size="sm" testID="refresh" onPress={() => tick.update(n => n + 1)}>refresh</Button>
          <Button size="sm" testID="remove" onPress={() => registry.set(REPOSITORIES.slice(1))}>remove</Button>
          <Button size="sm" testID="many" onPress={() => registry.set(MANY)}>many</Button>
          <Button size="sm" testID="none" onPress={() => registry.set([])}>none</Button>
          <Button size="sm" testID="can-add" onPress={() => adding.set(true)}>can add</Button>
          <Button size="sm" testID="registry-error" onPress={() => registry.set(null)}>registry error</Button>
          <Button size="sm" testID="offline" onPress={() => online.set(false)}>offline</Button>
          <Button size="sm" testID="zh" onPress={() => { setOperatorLocale("zh"); controls.set(false); }}>中文</Button>
          <Button size="sm" testID="dark" onPress={() => setColorScheme("dark")}>dark</Button>
        </View>
      </If>
      <Text testID="route" class="text-foreground">{route()}</Text>
      <HomePage
        view={home()}
        repositories={registry() ?? []}
        origin={online() ? "http://127.0.0.1:43123" : null}
        onAddProject={adding() ? () => route.set("add") : undefined}
        onNavigate={next => route.set(workspaceHash(next))}
        start={null}
        onOpenProject={(id, at) => route.set(at === null ? `pm:${id}` : `replay:${id}:${new Date(at).getHours()}`)}
      />
    </View>
  );
});
