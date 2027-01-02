import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../../ui";
import { ToolsPage } from "./ToolsPage";
import type { ToolTab } from "../../api/location";

mount(()=>{
  const tab=signal<ToolTab>("subagents");
  const repository=signal<{id:string;label:string}|null>({id:"repo_0123456789abcdef",label:"same project title"});
  const refresh=signal(0);
  return <Window id="main" title="Native Sub-agents">
    <View class="flex-1">
      <ToolsPage snapshot={null} loading={true} failedReason={null} refreshFailed={false}
        origin="http://127.0.0.1:43210" repository={repository()} refreshGeneration={refresh()} tab={tab()} onTab={tab.set}/>
      <View class="flex-row gap-2">
        <Button testID="native-subagents-select-other" onPress={()=>repository.set({id:"repo_fedcba9876543210",label:"same project title"})}>Other project</Button>
        <Button testID="native-subagents-select-none" onPress={()=>repository.set(null)}>No project</Button>
        <Button testID="native-subagents-refresh" onPress={()=>refresh.update(value=>value+1)}>Refresh</Button>
      </View>
    </View>
  </Window>;
});
