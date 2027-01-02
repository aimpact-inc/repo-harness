import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../ui";
import { createOperatorStore } from "../api/client";
import { PM_LOCATION } from "../api/location";

const A = "repo_0000000000000001";
const B = "repo_0000000000000002";
const ORIGIN = "http://127.0.0.1:43210";

mount(() => {
  // A fresh store on restart, with the same local preference port.
  const saved = signal<string | null>(null);
  const storage = {
    async getItem(_key: string) { return saved(); },
    async setItem(_key: string, id: string) { saved.set(id); },
  };
  const create = () => createOperatorStore(storage);
  const active = signal(create());
  const start = () => {
    const store = create();
    active.set(store);
    void store.hydrateRepository().then(() => store.refresh(ORIGIN));
  };
  return <Window id="main" title="Last repository">
    <View class="flex-1 bg-background p-6">
      <Button testID="start" onPress={start}>Start or restart</Button>
      <Button testID="refresh" onPress={() => void active().refresh(ORIGIN)}>Refresh</Button>
      <Button testID="choose-a" onPress={() => { active().navigate(PM_LOCATION); active().selectRepo(A); }}>Choose A</Button>
      <Button testID="choose-b" onPress={() => { active().navigate(PM_LOCATION); active().selectRepo(B); }}>Choose B</Button>
      <Button testID="open-a-conversation" onPress={() => active().openConversation(A)}>Open A conversation</Button>
      <Button testID="deep-link" onPress={() => active().navigateFragment("#home")}>Home address</Button>
      <Text>{`${active().location().workspace}:${active().selectedRepoId() ?? "none"}:${active().conversationRepoId() ?? "none"}`}</Text>
      <Text>{`saved:${saved() ?? "none"}`}</Text>
      <Text>{active().repositoriesError() ? "registry error" : active().registryRead() ? "registry settled" : "registry pending"}</Text>
    </View>
  </Window>;
});
