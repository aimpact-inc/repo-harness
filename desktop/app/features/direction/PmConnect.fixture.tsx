import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { PmConnectCard } from "./PmConnect";

mount(()=>{
  const connected=signal(0);
  return <View class="flex-1 p-4 bg-background gap-2">
    <PmConnectCard auto={false} repositoryId="repo_0123456789abcdef" onConnected={()=>connected.update(value=>value+1)} />
    <Text testID="pm-connected-count" class="text-foreground">{String(connected())}</Text>
  </View>;
});
