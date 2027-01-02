import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { PmConnect } from "./PmConnect";

mount(()=>{
  const connected=signal(0),environment=signal("");
  return <View class="flex-1 p-4 bg-background gap-2">
    <PmConnect origin="http://127.0.0.1:43123" onEnvironment={()=>environment.set("environment")} repositoryId="repo_0123456789abcdef" onConnected={()=>connected.update(value=>value+1)} />
    <Text testID="pm-connected-count" class="text-foreground">{String(connected())}</Text>
    <Text testID="pm-connect-route" class="text-foreground">{environment()}</Text>
  </View>;
});
