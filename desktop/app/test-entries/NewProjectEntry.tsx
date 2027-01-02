import "../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { NewProjectDialog } from "../shell/NewProjectDialog";
import { Button } from "../ui";

mount(() => {
  const shown = signal(false);
  return (
    <Window id="main" title="New project" titleBar={{ style: "hidden" }}>
      <View class="flex-1 bg-background p-3">
        <Button testID="open-new-project" size="sm" onPress={() => shown.set(true)}>open</Button>
        <NewProjectDialog open={shown()} onOpenChange={(open) => shown.set(open)} createLocal={async()=>{}} />
      </View>
    </Window>
  );
});
