import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { DeveloperConnections } from "./DeveloperConnections";
import { Button } from "../../ui";
import { openDeveloperToolShell } from "../conversation/conversation-api";

mount(()=>{
  const active=signal(true), action=signal("");
  return <View class="flex-1 bg-background p-4">
    <DeveloperConnections repositoryId="repo_0123456789abcdef" origin="http://127.0.0.1:43123" active={active()}
      launch={async next=>{const reply=await openDeveloperToolShell("repo_0123456789abcdef",next);if(!reply?.threadId)return false;action.set(next);active.set(false);return true;}}/>
    <Text testID="developer-fixture-action" class="text-foreground">{action()}</Text>
    <Button testID="developer-fixture-return" onPress={()=>active.set(true)}>Return from Herdr</Button>
  </View>;
});
