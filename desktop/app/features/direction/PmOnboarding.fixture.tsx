import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { createOperatorStore } from "../../api/client";
import type { WorkspaceLocation } from "../../api/location";
import { Button } from "../../ui";
import { PmOnboarding } from "./PmOnboarding";

const FIRST="repo_0123456789abcdef",SECOND="repo_fedcba9876543210";

mount(()=>{
  const host=signal({origin:"http://127.0.0.1:43123"});
  const store=createOperatorStore();
  const many=signal(false);
  const repositories=()=>[{repository_id:FIRST,display_name:"First"},{repository_id:SECOND,display_name:"Second"},
    ...(many()?Array.from({length:18},(_,n)=>({repository_id:`repo_00000000000000${String(n).padStart(2,"0")}`,display_name:`project-${n}`})):[])];
  const registry=()=>{const actual=store.registryObservation();return actual?.hostEpoch===host()?actual:{origin:host().origin,hostEpoch:host(),repositories:repositories()};};
  const connected=signal(""),shown=signal(false);
  const epoch=signal(0);
  // A project page that is open, as the sidebar and the title bar open it.
  const open=signal<string|null>(null);
  const location=():WorkspaceLocation=>open()===null?store.location():{workspace:"pm",module:null,item:null};
  const navigate=(next:WorkspaceLocation)=>{open.set(null);store.navigate(next);};
  return <View class="flex-1 bg-background p-4">
    <View class="flex-row flex-wrap">
      <Button testID="pm-onboard-restart-fixture" onPress={()=>{connected.set("");epoch.update(n=>n+1);}}>Restart fixture</Button>
      <Button testID="pm-onboard-return-fixture" onPress={()=>navigate({workspace:"home",module:null,item:null})}>Return to conversation</Button>
      <Button testID="pm-onboard-host-fixture" onPress={()=>host.set({origin:host().origin})}>Change host epoch</Button>
      <Button testID="pm-onboard-many-fixture" onPress={()=>many.set(true)}>Many projects</Button>
      <Button testID="pm-onboard-open-first-fixture" onPress={()=>open.set(FIRST)}>Open first</Button>
      <Button testID="pm-onboard-open-second-fixture" onPress={()=>open.set(SECOND)}>Open second</Button>
    </View>
    <Each of={[epoch()]} key={value=>value}>{()=><PmOnboarding host={host} home={null} onShown={shown.set}
      store={{...store,repositories:()=>registry().repositories,registryObservation:registry,location,navigate,
        selectedRepoId:()=>open()??store.selectedRepoId(),openProjectPm:id=>open.set(id)}}
      onReady={id=>{connected.set(id);open.set(id);}}/>}</Each>
    <Text class="text-foreground" testID="onboard-connected">{connected()}</Text>
    <Text class="text-foreground" testID="onboard-route">{location().workspace}</Text>
    <Text class="text-foreground" testID="onboard-route-item">{location().item??""}</Text>
    <Text class="text-foreground" testID="onboard-shown">{String(shown())}</Text>
  </View>;
});
