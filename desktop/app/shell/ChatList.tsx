import { computed, Text, View } from "nsh";
import type { OperatorStore } from "../api/client";
import type { ThreadFacts } from "../features/conversation/thread-facts";
import { chatRows, type ChatRow } from "../features/conversation/thread-list";
import { t } from "../i18n";
import { ScrollArea, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, Tooltip } from "../ui";
import { currentRepository } from "./repository";

const STATE_CLASS: Readonly<Record<ChatRow["state"], string>> = {
  waits: "font-medium text-warning-text",
  stuck: "font-medium text-danger-text",
  running: "text-muted-foreground",
  idle: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

/** The sidebar's chats: the live seats of the repository in the title bar. The list itself asks for no grant. */
export function ChatList(props: { readonly store: OperatorStore; readonly facts: ThreadFacts }) {
  const repository = computed(() => currentRepository(props.store));
  const rows = computed(() => {
    const id = repository();
    return id === null ? [] : chatRows(id, props.facts);
  });
  // Two seats can work on one issue; then only the terminal tells their chats apart.
  const terminal = (row: ChatRow) => (rows().some((other) => other !== row && other.name === row.name) ? row.address : null);
  const isOpen = (row: ChatRow) => {
    if (props.store.conversationRepoId() === null) return false;
    const thread = props.store.openThread();
    return row.seat_ref === null ? thread === null : thread?.seat_ref === row.seat_ref;
  };
  const note = () => {
    if (repository() === null || rows().length > 0 || props.facts.seatsRead === "reading") return null;
    return t(props.facts.seatsRead === "unavailable" ? "rail.chats.unread" : "rail.chats.none");
  };

  return (
    <View class="flex-1 min-h-0 gap-1 px-2">
      <SidebarGroupLabel>{t("rail.chats")}</SidebarGroupLabel>
      <ScrollArea testID="rail-chats" class="flex-1 min-h-0" contentClass="pb-2">
        <SidebarMenu>
          <Each of={rows()} key={(row) => row.address}>
            {(row) => (
              <Tooltip content={`${row().name} · ${row().host}`} placement="right">
                <SidebarMenuButton
                  testID={`rail-chat-${row().address}`}
                  size="sm"
                  isActive={isOpen(row())}
                  accessibilityLabel={[row().name, terminal(row()), row().host, t(`conversation.state.${row().state}`)].filter(Boolean).join(", ")}
                  onPress={() => {
                    const { seat_ref } = row();
                    props.store.openConversation(
                      repository(),
                      seat_ref === null ? undefined : { thread_id: null, seat_ref },
                    );
                  }}
                >
                  <Text class="flex-1 min-w-0 line-clamp-1 text-sm text-sidebar-foreground">{row().name}</Text>
                  <If when={terminal(row())}>
                    {(address) => <Text class="shrink-0 font-mono text-xs text-muted-foreground">{address()}</Text>}
                  </If>
                  <Text class={`shrink-0 text-xs ${STATE_CLASS[row().state]}`}>
                    {t(`conversation.state.${row().state}`)}
                  </Text>
                </SidebarMenuButton>
              </Tooltip>
            )}
          </Each>
        </SidebarMenu>
        <If when={note()}>
          {(text) => <Text testID="rail-chats-note" class="px-2 py-2 text-xs text-muted-foreground">{text()}</Text>}
        </If>
      </ScrollArea>
    </View>
  );
}
