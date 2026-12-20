import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { OperatorHost, type HostStatus } from "repo-harness-native";
import "../../theme/fonts";
import { RepoHarnessApp } from "../../shell/RepoHarnessApp";
import { LAYOUT } from "../../theme/tokens";
import { Button } from "../../ui";

export type FixtureReply = Awaited<ReturnType<typeof OperatorHost.postWrite>> & { readonly delayMs?: number };

// NSH waits for module mocks before a step ends. Delay delivery on the app clock so later steps can run.
const postWrite = OperatorHost.postWrite.bind(OperatorHost);
OperatorHost.postWrite = async (path, body) => {
  const { delayMs, ...reply }: FixtureReply = await postWrite(path, body);
  if (delayMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  return reply;
};

const READY: HostStatus = { phase: "ready", origin: "http://127.0.0.1:43210", version: "0.38.4" };

/** The real console without a host process. The test answers its requests and the native write bridge. */
mount(() => {
  const status = signal<HostStatus>(READY);
  return (
    <Window id="main" title="Conversation" titleBar={{ style: "hidden", height: LAYOUT.titleBarHeight }}>
      <View class="flex-1">
        <RepoHarnessApp skipNativeStart statusOverride={status()} />
        <View class="flex-row gap-2">
          <Button testID="host-stop" size="sm" onPress={() => status.set({ phase: "starting" })}>
            Stop
          </Button>
          <Button testID="host-ready" size="sm" onPress={() => status.set(READY)}>
            Ready
          </Button>
        </View>
      </View>
    </Window>
  );
});
