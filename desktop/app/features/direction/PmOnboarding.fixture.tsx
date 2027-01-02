import "../../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { createOperatorStore } from "../../api/client";
import { Button } from "../../ui";
import { PmOnboarding } from "./PmOnboarding";

mount(() => {
  const host = signal({ origin: "http://127.0.0.1:43123" });
  const store = createOperatorStore();
  const given = signal<readonly { repository_id: string; display_name: string }[]>([]);
  const stale = signal(0), epoch = signal(0), connected = signal(""), shown = signal(false);
  // The registry of the service after a refresh, else the one that this page is given.
  const registry = () => {
    const actual = store.registryObservation();
    return actual?.hostEpoch === host() ? actual : { origin: host().origin, hostEpoch: host(), repositories: given() };
  };
  return <View class="flex-1 bg-background p-4">
    <View class="flex-row flex-wrap">
      <Button testID="restart-fixture" onPress={() => { connected.set(""); epoch.update(n => n + 1); }}>Restart</Button>
      <Button testID="host-fixture" onPress={() => host.set({ origin: host().origin })}>Change host</Button>
      <Button testID="project-fixture" onPress={() => given.set([{ repository_id: "repo_0123456789abcdef", display_name: "First" }])}>A project appears</Button>
      <Button testID="stale-fixture" onPress={() => stale.set(1)}>A folder is away</Button>
      <Button testID="home-fixture" onPress={() => store.navigate({ workspace: "home", module: null, item: null })}>Home</Button>
    </View>
    <Each of={[epoch()]} key={value => value}>{() => <PmOnboarding host={host} onShown={shown.set}
      store={{ ...store, repositories: () => registry().repositories, registryObservation: registry, staleRegistrations: stale }}
      onReady={id => { connected.set(id); store.navigate({ workspace: "pm", module: null, item: null }); }} />}</Each>
    <Text class="text-foreground" testID="onboard-connected">{connected()}</Text>
    <Text class="text-foreground" testID="onboard-route">{[store.location().workspace, store.location().item].filter(Boolean).join("/")}</Text>
    <Text class="text-foreground" testID="onboard-shown">{String(shown())}</Text>
  </View>;
});
