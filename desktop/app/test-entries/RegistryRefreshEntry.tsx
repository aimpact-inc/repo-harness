import "../theme/fonts";
import { mount, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../ui";
import { createOperatorStore } from "../api/client";

mount(() => {
  const store=createOperatorStore();
  const oldEpoch={},newEpoch={};
  const observation=()=>{
    const value=store.registryObservation();
    return value===null?"unobserved":`${value.hostEpoch===newEpoch?"new":"old"}:${value.repositories.map(row=>row.repository_id).join(",")}`;
  };
  return <Window id="main" title="Registry refresh">
    <View class="flex-1 bg-background p-6">
      <Button testID="registry-old" onPress={()=>void store.refresh("http://127.0.0.1:43210",oldEpoch)}>Old host</Button>
      <Button testID="registry-new" onPress={()=>{store.invalidateRegistry();void store.refresh("http://127.0.0.1:43211",newEpoch);}}>New host</Button>
      <Text>{observation()}</Text>
      <Text>{store.registryRead()?"registry settled":"registry pending"}</Text>
      <Text>{store.refreshing()?"refresh pending":"refresh settled"}</Text>
    </View>
  </Window>;
});
