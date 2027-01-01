import "../../theme/fonts";
import { mount, signal, View } from "nsh";
import { setOperatorLocale } from "../../i18n";
import { Button } from "../../ui";
import { BoardPage } from "./BoardPage";

const shown = signal(true);

/** Progress on a stubbed local service, which the test gives with `network`. */
mount(() => (
  <View class="flex-1 bg-background">
    <If when={shown()}>
      <Button size="sm" testID="zh" onPress={() => { setOperatorLocale("zh"); shown.set(false); }}>中文</Button>
    </If>
    <BoardPage
      locationItem={null}
      repositories={[
        { repository_id: "repo_0123456789abcdef", display_name: "repo-harness", access_mode: "read_write" },
        { repository_id: "repo_fedcba9876543210", display_name: "Mobile", access_mode: "read_write" },
        { repository_id: "repo_1111111111111111", display_name: "Offline", access_mode: "read_write" },
      ]}
      selectedRepoId={null}
      origin="http://127.0.0.1:43123"
      refreshTick={1}
      onOpen={() => {}}
    />
  </View>
));
