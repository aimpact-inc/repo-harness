import { mount, Scroll, signal, Text, View } from "nsh";
import { EnvironmentOverview } from "./EnvironmentOverview";
import { ENVIRONMENT_VIEW_SAMPLE } from "./environment-view.fixture";

const sent = signal("");

mount(() => (
  <Scroll class="bg-background">
    <View testID="environment-overview-root" class="p-6">
      <EnvironmentOverview view={ENVIRONMENT_VIEW_SAMPLE} onSend={(text) => sent.set(`sent:${text}`)} />
      <Text testID="environment-overview-sent">{sent()}</Text>
    </View>
  </Scroll>
));
