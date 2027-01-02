import { effect, Scroll, Text, View, type ScrollRef, type ViewRef } from "nsh";
import { t } from "../i18n";
import { PaneMark } from "../components/PaneMark";
import type { DockCommands } from "../features/conversation/code-dock";
import { Button, Icon, SidebarMenuButton } from "../ui";

/** The open terminals of the shown repository, in the title bar. The one that has the keyboard is selected. */
export function CodeTabs(props: { readonly controls: DockCommands }) {
  const ink = (id: string) => (props.controls.focused() === id ? "text-foreground" : "text-muted-foreground");
  let strip: ScrollRef | undefined;
  let row: ViewRef | undefined;
  const refs = new Map<string, ViewRef>();
  /** Scrolls the selected tab into view, by no more than it needs. */
  const reveal = async () => {
    const id = props.controls.focused();
    const [view, content, tab] = await Promise.all([strip?.measure(), row?.measure(), id === null ? null : refs.get(id)?.measure()]);
    if (!view || !content || !tab || id !== props.controls.focused()) return;
    const start = tab.pagePosition.x - content.pagePosition.x;
    const end = start + tab.bounds.size.width - view.bounds.size.width;
    const now = view.pagePosition.x - content.pagePosition.x;
    if (start < now || end > now) strip?.scrollTo({ x: start < now ? start : end, animated: true });
  };
  // A new tab has its place only after the next layout.
  effect(() => {
    props.controls.focused();
    props.controls.tabs();
    const timer = setTimeout(() => void reveal(), 0);
    return () => clearTimeout(timer);
  });
  return (
    <Scroll ref={(ref) => { strip = ref; }} testID="code-tab-strip" horizontal class="min-w-0 shrink grow-0" onLayout={() => void reveal()}>
      <View ref={(ref) => { row = ref; }} class="flex-row items-center gap-1">
        <Each of={props.controls.tabs()} key={(tab) => tab.id}>
          {(tab) => (
            <View ref={(ref) => { const id = tab().id; refs.set(id, ref); return () => refs.delete(id); }}
              class="flex-row items-center" onContextMenu={(event) => props.controls.menu(tab().id, event.pagePosition)}>
              <SidebarMenuButton testID={"code-tab-" + tab().id} size="sm" class="w-auto max-w-48"
                isActive={props.controls.focused() === tab().id} accessibilityLabel={tab().label}
                onPress={() => props.controls.show(tab().id)}>
                <PaneMark host={tab().host} />
                <Text class={`min-w-0 shrink line-clamp-1 text-sm font-medium ${ink(tab().id)}`}>{tab().name}</Text>
              </SidebarMenuButton>
              <If when={tab().host===null&&props.controls.writable()}>
                <Button testID={`code-terminal-x-${tab().id}`} size="icon-xs" variant="ghost" accessibilityLabel={t("code.endShell")}
                  onPress={()=>void props.controls.invoke(tab().id,"end")}><Icon name="x" class="text-muted-foreground"/></Button>
              </If>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}
