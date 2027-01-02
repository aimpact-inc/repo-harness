import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { NewProjectDialog } from "../shell/NewProjectDialog";
import { Button } from "../ui";

mount(() => {
  const shown = signal(false), opened = signal("");
  const host = signal({ origin: "http://127.0.0.1:43123" });
  return (
    <Window id="main" title="New project" titleBar={{ style: "hidden" }}>
      <View class="flex-1 bg-background p-3">
        <Button testID="open-new-project" size="sm" onPress={() => shown.set(true)}>open</Button>
        <Text testID="opened-project">{opened()}</Text>
        <NewProjectDialog open={shown()} onOpenChange={(open) => shown.set(open)} host={host}
          create={() => Promise.resolve("repo_1234567890abcdef")} onCreated={(id) => opened.set(id)} />
      </View>
    </Window>
  );
});
