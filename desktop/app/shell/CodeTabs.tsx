import { Scroll, Text, View } from "nsh";
import { WorkerTile } from "../components/WorkerTile";
import type { DockCommands } from "../features/conversation/code-dock";
import { HOST_NAME } from "../features/conversation/thread-list";
import { SidebarMenuButton } from "../ui";

/** The open terminals of the shown repository, in the title bar. The one that has the keyboard is selected. */
export function CodeTabs(props: { readonly controls: DockCommands }) {
  const ink = (id: string) => (props.controls.focused() === id ? "text-foreground" : "text-muted-foreground");
  return (
    <Scroll testID="code-tab-strip" horizontal class="min-w-0 shrink grow-0">
      <View class="flex-row items-center gap-1">
        <Each of={props.controls.tabs()} key={(tab) => tab.id}>
          {(tab) => (
            <View onContextMenu={(event) => props.controls.menu(tab().id, event.pagePosition)}>
              <SidebarMenuButton testID={"code-tab-" + tab().id} size="sm" class="w-auto max-w-48"
                isActive={props.controls.focused() === tab().id} accessibilityLabel={tab().label}
                onPress={() => props.controls.show(tab().id)}>
                <If when={tab().host}>{(host) => <WorkerTile size="xs" family={host()} label={HOST_NAME[host()]} />}</If>
                <Text class={`min-w-0 shrink line-clamp-1 text-sm font-medium ${ink(tab().id)}`}>{tab().name}</Text>
              </SidebarMenuButton>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}
