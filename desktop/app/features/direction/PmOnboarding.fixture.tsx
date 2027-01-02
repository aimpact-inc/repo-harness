import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { createOperatorStore } from "../../api/client";
import { Button } from "../../ui";
import { PmOnboarding } from "./PmOnboarding";

mount(()=>{
  const host=signal({origin:"http://127.0.0.1:43123"});
  const store=createOperatorStore();
  const repositories=[{repository_id:"repo_0123456789abcdef",display_name:"First",access_mode:"read_write" as const},
    {repository_id:"repo_fedcba9876543210",display_name:"Second",access_mode:"read_write" as const},
    {repository_id:"readonly",display_name:"Read only",access_mode:"read_only" as const}];
  const registry=()=>{const actual=store.registryObservation();return actual?.hostEpoch===host()?actual:{origin:host().origin,hostEpoch:host(),repositories};};
  const connected=signal("");
  const epoch=signal(0);
  return <View class="flex-1 bg-background p-4">
    <Button testID="pm-onboard-restart-fixture" onPress={()=>{connected.set("");epoch.update(n=>n+1);}}>Restart fixture</Button>
    <Button testID="pm-onboard-host-fixture" onPress={()=>host.set({origin:host().origin})}>Change host epoch</Button>
    <Each of={[epoch()]} key={value=>value}>{()=><PmOnboarding host={host} store={{...store,repositories:()=>registry().repositories,registryObservation:registry}}
      onReady={id=>connected.set(id)}/>}</Each>
    <Text class="text-foreground" testID="onboard-connected">{connected()}</Text>
    <Text class="text-foreground" testID="onboard-route">{store.location().workspace}</Text>
  </View>;
});
