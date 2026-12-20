import { mount, Scroll, signal, Text, View } from "nsh";
import { OfficeBuilding, OfficeRoomScene } from "./OfficeScenes";
import { OFFICE_BUILDING_SAMPLE, OFFICE_ROOM_SAMPLE } from "./office-view.fixture";

const room = signal<string | null>(null);
const last = signal("");

mount(() => (
  <Scroll class="bg-background">
    <View testID="office-root" class="p-6">
      <If when={room()} else={
        <OfficeBuilding view={OFFICE_BUILDING_SAMPLE} onOpenRoom={(id) => room.set(id)} />
      }>
        <OfficeRoomScene
          view={OFFICE_ROOM_SAMPLE}
          onBack={() => room.set(null)}
          onAnswer={(desk, choice) => last.set(`answer:${desk}:${choice}`)}
          onOpenPane={() => last.set("pane")}
          onBoss={(command) => last.set(`boss:${command}`)}
        />
      </If>
      <Text testID="office-last">{last()}</Text>
    </View>
  </Scroll>
));
