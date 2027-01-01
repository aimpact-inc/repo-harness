import "../../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { DirectionView } from "./DirectionView";
import type { DirectionRead } from "./direction-api";
import { AWAY_TEXT, BOARD_TEXT, STEERED_TEXT } from "./direction-board.fixture";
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
  steered: board(STEERED_TEXT),
  away: board(AWAY_TEXT),
  broken: board(BOARD_TEXT.replace("[Assumed] M2", "[Assumed] M9")),
  missing: { state: "unavailable", reason: "board_missing" },
  ambiguous: { state: "unavailable", reason: "board_ambiguous" },
  github: { state: "unavailable", reason: "github_unavailable" },
};

const names = ["board", "goal-accepted", "legacy-mail", "new-mail", ...Object.keys(reads)];
const pms = new Map(names.map(name=>[name,fixturePm(live,name==="goal-accepted",
  name==="legacy-mail"?{state:"legacy_reconciliation_pending",legacy_active:1,legacy_queued:2,legacy_acknowledged:3,legacy_slots:4,legacy_wakes:5,legacy_relaunches:6}
  :name==="new-mail"?{state:"logical_not_activated",legacy_active:0,legacy_queued:0,legacy_acknowledged:0,legacy_slots:0,legacy_wakes:0,legacy_relaunches:0}:undefined)]));
const shown = signal("board");
let pmAvailable = true;
const entry = signal<string | null>(null);

mount(() => (
  <Window id="main" title="Direction">
    <View class="flex-1 bg-background">
      <View class="flex-1 p-4">
        <DirectionView
          origin="http://127.0.0.1:43210"
          repositoryId={shown()}
          refreshGeneration={0}
          entry={entry()}
          onEntry={(id) => entry.set(id)}
          read={async (_origin, repositoryId) => reads[repositoryId] ?? board(live())}
          readTree={async (_origin, repositoryId) => (repositoryId === "github" ? { state: "unavailable", reason: "github_unavailable" } : { state: "ok", value: FEATURE_TREE })}
          chatPorts={(_origin, repositoryId) => {
            const ports = pms.get(repositoryId)!;
            return {...ports, read: (before, signal, pending) => pmAvailable ? ports.read(before, signal, pending) : Promise.resolve(null)};
          }}
        />
      </View>
      <View class="flex-row gap-2 p-2">
        <Each of={names} key={(name) => name}>
          {(name) => (
            <Button testID={`fixture-${name()}`} size="sm" variant="outline" onPress={() => { entry.set(null); shown.set(name()); }}>
              {name()}
            </Button>
          )}
        </Each>
        <Button testID="fixture-pm-offline" size="sm" variant="outline" onPress={() => {pmAvailable = false;}}>Offline PM</Button>
        <Button testID="fixture-pm-online" size="sm" variant="outline" onPress={() => {pmAvailable = true;}}>Online PM</Button>
        <Button testID="fixture-zh" size="sm" variant="outline" onPress={() => setOperatorLocale("zh")}>zh</Button>
      </View>
    </View>
  </Window>
));
