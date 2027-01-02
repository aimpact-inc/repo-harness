import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../ui";
import { createOperatorStore } from "../api/client";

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
      <Button testID="choose-a" onPress={() => active().openProjectPm(A)}>Choose A</Button>
      <Button testID="choose-b" onPress={() => active().openProjectPm(B)}>Choose B</Button>
      <Button testID="open-board-a" onPress={() => active().navigateFragment(`#board/${A}`)}>Board A</Button>
      <Button testID="open-replay-a" onPress={() => active().navigateFragment(`#board/replay/${A}/1798800000000`)}>Replay A</Button>
      <Button testID="select-b" onPress={() => active().selectRepo(B)}>Select B</Button>
      <Button testID="deep-link" onPress={() => active().navigateFragment("#home")}>Home address</Button>
      <Text>{`${active().location().workspace}:${active().selectedRepoId() ?? "none"}:${active().code()?.repositoryId ?? "none"}`}</Text>
      <Text>{`item:${active().location().item ?? "none"}`}</Text>
      <Text>{`saved:${saved() ?? "none"}`}</Text>
      <Text>{active().repositoriesError() ? "registry error" : active().registryRead() ? "registry settled" : "registry pending"}</Text>
    </View>
  </Window>;
});
