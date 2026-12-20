import { mount, Scroll, signal, Text, View } from "nsh";
import { HomeOverview } from "./HomeOverview";
import { HOME_VIEW_SAMPLE } from "./home-view.fixture";

const last = signal("");

mount(() => (
  <Scroll class="bg-background">
    <View testID="home-overview-root" class="p-6">
      <HomeOverview
        view={HOME_VIEW_SAMPLE}
        onAnswer={(wait, choice) => last.set(`answer:${wait}:${choice}`)}
        onOpenPane={(wait) => last.set(`pane:${wait}`)}
        onOpenWait={(wait) => last.set(`open:${wait}`)}
        onOpenRepository={(id) => last.set(`repo:${id}`)}
        onOpenChat={() => last.set("chat")}
      />
      <Text testID="home-overview-last">{last()}</Text>
    </View>
  </Scroll>
));
