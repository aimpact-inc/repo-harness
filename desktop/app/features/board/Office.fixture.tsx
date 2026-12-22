import { mount, Scroll, signal, Text, View } from "nsh";
import { OfficeBuilding, OfficeRoomScene } from "./OfficeScenes";
import { OFFICE_BUILDING_SAMPLE, OFFICE_ROOM_SAMPLES } from "./office-view.fixture";

const room = signal<string | null>(null);
const last = signal("");

mount(() => (
  <Scroll class="bg-background">
    <View testID="office-root" class="p-6">
      <If when={room() ? OFFICE_ROOM_SAMPLES[room()!] : undefined} else={
        <OfficeBuilding
          view={OFFICE_BUILDING_SAMPLE}
          canOpen={(id) => id in OFFICE_ROOM_SAMPLES}
          onOpenRoom={(id) => room.set(id)}
        />
      }>{sample => (
        <OfficeRoomScene
          view={sample()}
          onBack={() => room.set(null)}
          onAnswer={(desk, choice) => {
            last.set(`answer:${desk}:${choice}`);
            return true;
          }}
          onOpenPane={async () => {
            last.set("pane");
            return "The window did not open.";
          }}
          onPickDesk={(desk) => last.set(`desk:${desk}`)}
          onBoss={(command) => {
            last.set(`boss:${command}`);
            return command === "pace" ? "The last message is still on its way." : null;
          }}
        />
      )}</If>
      <Text testID="office-last">{last()}</Text>
    </View>
  </Scroll>
));
