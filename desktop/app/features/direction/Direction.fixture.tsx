import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import type { DirectionChoiceV1, DirectionSnapshotV1 } from "@rh/core/operator/direction";
import { Window } from "nsh/desktop";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { DirectionView } from "./DirectionView";
import type { DirectionRead } from "./direction-api";
import { AWAY_TEXT, BOARD_TEXT, STEERED_TEXT } from "./direction-board.fixture";
import { fixturePm } from "./pm-chat.fixture";
import { FEATURE_TREE } from "../feature-tree/feature-tree.fixture";

const board = (body: string, own: Partial<DirectionSnapshotV1> = {}): DirectionRead => ({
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
    ...own,
  },
});

const GOAL_HERE = { id: null, title: null, text: "One person steers.", standing: null, parent: null };
const choices = signal<readonly DirectionChoiceV1[]>([
  { id: "8b0f1c1e-1c3e-4a7a-9a53-1b2c3d4e5f60", kind: "both_changed", unit: "goal", mine: GOAL_HERE, theirs: { ...GOAL_HERE, text: "Let one person steer many agents with little attention." } },
  { id: "8b0f1c1e-1c3e-4a7a-9a53-1b2c3d4e5f61", kind: "both_changed", unit: "item", mine: null,
    theirs: { id: "P14", title: "Manual trial", text: "The contract can be tested without live push.", standing: "assumed", parent: "M2" } },
  { id: "8b0f1c1e-1c3e-4a7a-9a53-1b2c3d4e5f62", kind: "not_public", unit: "order", mine: { ...GOAL_HERE, text: "Ask someone@example.com first." }, theirs: null },
]);
const UNANSWERED: DirectionChoiceV1 = { id: "8b0f1c1e-1c3e-4a7a-9a53-1b2c3d4e5f63", kind: "not_answered", unit: "goal", mine: GOAL_HERE, theirs: null };
const BODY_UNANSWERED: DirectionChoiceV1 = { ...UNANSWERED, kind: "body_not_answered" };
const unanswered = signal(true);
const chosen = signal("");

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

const names = ["board", "choices", "waiting", "body-waiting", "goal-accepted", "identity-mismatch", "new-mail", ...Object.keys(reads)];
const pms = new Map(names.map(name=>[name,fixturePm(live,name==="goal-accepted",
  name==="identity-mismatch"?{state:"identity_mismatch"}
  :name==="new-mail"?{state:"logical_not_activated"}:undefined)]));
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
          read={async (_origin, repositoryId) => repositoryId === "choices" ? board(live(), choices().length === 0 ? {} : { local: { waiting: 0, choices: choices() } })
            : repositoryId === "body-waiting" ? board(live(), { local: { waiting: 1, choices: [BODY_UNANSWERED] } })
            : repositoryId === "waiting" ? board(live(), { local: { waiting: 1, choices: unanswered() ? [UNANSWERED] : [] } }) : reads[repositoryId] ?? board(live())}
          choose={async (_repositoryId, { choice, keep }) => {
            if (choice === UNANSWERED.id) unanswered.set(false);
            choices.set(choices().filter(({ id }) => id !== choice));
            chosen.set(`${choice.slice(-2)} ${keep}`);
            return true;
          }}
          readTree={async (_origin, repositoryId) => (repositoryId === "github" ? { state: "unavailable", reason: "github_unavailable" } : { state: "ok", value: FEATURE_TREE })}
          chatPorts={(_origin, repositoryId) => {
            const ports = pms.get(repositoryId)!;
            return {...ports, read: (before, signal, pending) => pmAvailable ? ports.read(before, signal, pending) : Promise.resolve(null)};
          }}
        />
      </View>
      <View class="flex-row gap-1 p-2">
        <Text testID="fixture-chosen" class="text-xs text-muted-foreground">{chosen()}</Text>
        <Each of={names} key={(name) => name}>
          {(name) => (
            <Button testID={`fixture-${name()}`} size="xs" variant="outline" onPress={() => { entry.set(null); shown.set(name()); }}>
              {name()}
            </Button>
          )}
        </Each>
        <Button testID="fixture-pm-offline" size="xs" variant="outline" onPress={() => {pmAvailable = false;}}>Offline PM</Button>
        <Button testID="fixture-pm-online" size="xs" variant="outline" onPress={() => {pmAvailable = true;}}>Online PM</Button>
        <Button testID="fixture-zh" size="xs" variant="outline" onPress={() => setOperatorLocale("zh")}>zh</Button>
      </View>
    </View>
  </Window>
));
