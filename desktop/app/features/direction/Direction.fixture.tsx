import "../../theme/fonts";
import { mount, signal, Text, untracked, View } from "nsh";
import { Window } from "nsh/desktop";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { DirectionView, type DirectionPage } from "./DirectionView";
import { ProjectPmScope } from "./PmChatScope";
import { PmChatPanel } from "./PmChat";
import type { DirectionRead } from "./direction-api";
import { BOARD_TEXT } from "./direction-board.fixture";
import { fixturePm } from "./pm-chat.fixture";
import { FEATURE_TREE } from "../feature-tree/feature-tree.fixture";

const board = (body: string): DirectionRead => ({
  state: "ok",
  value: {
    protocol: 1,
    kind: "operator_direction",
    repository_id: "repo-a",
    collected_at: "2026-12-30T01:00:00.000Z",
    issue: {
      number: 41,
      title: "Project direction",
      url: "https://github.com/owner/repo/issues/41",
      updated_at: "2026-12-30T00:00:00Z",
      body,
    },
  },
});

const live = signal(BOARD_TEXT);
const reads: Readonly<Record<string, DirectionRead>> = {
  swapped: board(BOARD_TEXT.replace("P2 --> P8", "M1 --> P8")),
  changed: board(
    BOARD_TEXT.replace("[Decided · Owner] P2 · [PM discretion]", "[Decided · PM] P2 · [PM asks first]")
      .replace("The view first, then the plugin.", "The plugin first.")
      .replace(/^- \*\*P4\*\* .*\n/mu, "- **P6** [Assumed] M1 · [One language](https://example.com/p6): The owner reads it without help.\n"),
  ),
  broken: board(BOARD_TEXT.replace("[Assumed] M2", "[Assumed] M9")),
  missing: { state: "unavailable", reason: "board_missing" },
  ambiguous: { state: "unavailable", reason: "board_ambiguous" },
  github: { state: "unavailable", reason: "github_unavailable" },
};

const scopeMounts=signal(0);
const heldCount=signal(0);
let releaseHeld:(()=>void)|null=null;
const beforeSend=async(text:string)=>{
  if(text!=="hold admission")return;
  await new Promise<void>(resolve=>{releaseHeld=resolve;heldCount.update(n=>n+1);});
};
const names = ["board", "goal-accepted", "legacy-mail", "new-mail", ...Object.keys(reads)];
const pms = new Map(names.map((name) => [name, fixturePm(live, name === "goal-accepted",
  name === "legacy-mail" ? {state:"legacy_reconciliation_pending",legacy_active:1,legacy_queued:2,legacy_acknowledged:3,legacy_slots:4,legacy_wakes:5,legacy_relaunches:6}
    : name === "new-mail" ? {state:"logical_not_activated",legacy_active:0,legacy_queued:0,legacy_acknowledged:0,legacy_slots:0,legacy_wakes:0,legacy_relaunches:0} : undefined,beforeSend)]));
const shown = signal("board");
const entry = signal<string | null>(null);
const mode = signal<"whiteboard"|"pm">("whiteboard");
const page = signal<DirectionPage>("board");

mount(() => (
  <Window id="main" title="Direction">
    <View class="flex-1 bg-background">
      <View class="flex-1 p-4">
        <ProjectPmScope origin="http://127.0.0.1:43210" repositoryId={shown()} ports={(_origin,repositoryId)=>{untracked(()=>scopeMounts.update(n=>n+1));return pms.get(repositoryId)!}}
          render={(pm)=><View class="flex-1 min-h-0">
            <If when={mode()==="whiteboard"}>
              <DirectionView
                origin="http://127.0.0.1:43210"
                repositoryId={pm.repositoryId}
                refreshGeneration={0}
                pm={pm}
                page={page()} onPage={(next)=>page.set(next)}
                entry={entry()}
                onEntry={(id) => {entry.set(id);mode.set("whiteboard")}}
                read={async (_origin, repositoryId) => reads[repositoryId] ?? board(live())}
                readTree={async (_origin, repositoryId) => (repositoryId === "github" ? { state: "unavailable", reason: "github_unavailable" } : { state: "ok", value: FEATURE_TREE })}
              />
            </If>
            <If when={mode()==="pm"}><PmChatPanel chat={pm.chat} board={null} tree={null} selected={null}/></If>
          </View>} />

      </View>
      <View class="flex-row flex-wrap gap-2 p-2">
        <Each of={names} key={(name) => name}>
          {(name) => (
            <Button testID={`fixture-${name()}`} size="sm" variant="outline" onPress={() => { entry.set(null); shown.set(name()); }}>
              {name()}
            </Button>
          )}
        </Each>
        <Text testID="fixture-pm-scope-mounts">{`scope-mounts:${scopeMounts()}`}</Text>
        <Text testID="fixture-held-count">{`held-count:${heldCount()}`}</Text>
        <Button testID="fixture-release-held" size="sm" onPress={()=>{const release=releaseHeld;releaseHeld=null;release?.()}}>Release held send</Button>
        <Button testID="fixture-mode-pm" size="sm" onPress={()=>mode.set("pm")}>PM</Button>
        <Button testID="fixture-mode-whiteboard" size="sm" onPress={()=>mode.set("whiteboard")}>Whiteboard</Button>
        <Button testID="fixture-zh" size="sm" variant="outline" onPress={() => setOperatorLocale("zh")}>zh</Button>
      </View>
    </View>
  </Window>
));
