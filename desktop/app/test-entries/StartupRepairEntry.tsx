import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { StartupErrorView } from "../desktop/StartupErrorView";

mount(() => {
  const repairs = signal(0);
  return <Window id="main" title="Repair">
    <View class="flex-1 flex-col bg-background">
      <StartupErrorView status={{phase:"error",errorCode:"install_state_protocol_retired"}} onRetry={() => {}} onRepair={() => repairs.update(value => value + 1)} />
      <Text testID="repair-observed" class="text-foreground shrink-0">{String(repairs())}</Text>
    </View>
  </Window>;
});
