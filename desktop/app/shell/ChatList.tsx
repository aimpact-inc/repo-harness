import { batch, computed, effect, signal, Text, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { OperatorStore } from "../api/client";
import { PM_LOCATION } from "../api/location";
import { registeredLabel } from "../api/reads";
import type { ChatFacts } from "../features/conversation/thread-facts";
import { chatRows, type ChatRow } from "../features/conversation/thread-list";
import type { HomeRepository, HomeRepositoryState } from "../features/home/home-view";
import { t } from "../i18n";
import { Button, Collapsible, Icon, ScrollArea, SidebarMenu, SidebarMenuButton, Tooltip } from "../ui";
import { currentRepository } from "./repository";
import { REPOSITORY_STATE } from "./RepositoryList";

const STATE_CLASS: Readonly<Record<ChatRow["state"], string>> = {
  waits: "font-medium text-warning-text",
  stuck: "font-medium text-danger-text",
  running: "text-muted-foreground",
  idle: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

/** A closed project hides its chats, so these states show beside its name. A quiet project has only its name. */
const PROJECT_STATES: ReadonlySet<HomeRepositoryState> = new Set(["waits", "stuck", "running"]);

export interface OpenProjects {
  readonly ids: () => readonly string[];
  readonly isOpen: (id: string) => boolean;
  readonly set: (id: string, open: boolean) => void;
}

/** The projects that are open in the sidebar. The repository in the title bar opens when it changes; the owner can close it. */
export function createOpenProjects(store: OperatorStore): OpenProjects {
  const opened = signal<ReadonlySet<string>>(new Set());
  const set = (id: string, open: boolean) =>
    opened.update((all) => {
      const next = new Set(all);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  const current = computed(() => currentRepository(store));
  effect(() => {
    const id = current();
    if (id !== null) set(id, true);
  });
  const ids = computed(() => store.repositories().map((repo) => repo.repository_id).filter((id) => opened().has(id)));
  return { ids, isOpen: (id) => opened().has(id), set };
}

interface ProjectChatsProps {
  readonly store: OperatorStore;
  readonly repositoryId: string;
  readonly facts: ChatFacts;
}

/** The live seats of one project. The list itself asks for no grant. */
function ProjectChats(props: ProjectChatsProps) {
  const rows = computed(() => chatRows(props.repositoryId, props.facts).filter(row=>row.seat_ref!==null));
  // Two seats can work on one issue; then only the terminal tells their chats apart.
  const terminal = (row: ChatRow) => (rows().some((other) => other !== row && other.name === row.name) ? row.address : null);
  const isOpen = (row: ChatRow) => {
    if (props.store.conversationRepoId() !== props.repositoryId) return false;
    const thread = props.store.openThread();
    return row.seat_ref === null ? thread === null : thread?.seat_ref === row.seat_ref;
  };
  const note = () => {
    if (rows().length > 0 || props.facts.seatsRead === "reading") return null;
    return t(props.facts.seatsRead === "unavailable" ? "rail.chats.unread" : "rail.chats.none");
  };

  return (
    <View class="pb-2">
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
                    props.repositoryId,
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
        {(text) => <Text testID={`rail-chats-note-${props.repositoryId}`} class="px-2 py-1 text-xs text-muted-foreground">{text()}</Text>}
      </If>
    </View>
  );
}

export interface ChatListProps {
  readonly store: OperatorStore;
  readonly projects: OpenProjects;
  /** The repositories that the Home read reported. */
  readonly reported: readonly HomeRepository[];
  readonly chats: (repositoryId: string) => ChatFacts;
}

/** The sidebar's chats, by project. The projects keep the registry order, so a row does not move while the owner reads. */
export function ChatList(props: ChatListProps) {
  const state = (id: string) => {
    const report = props.projects.isOpen(id) ? undefined : props.reported.find((repo) => repo.id === id);
    const words = report && PROJECT_STATES.has(report.state) ? REPOSITORY_STATE[report.state] : undefined;
    return words ? { text: t(words.key, { count: report?.count ?? 0 }), class: words.class } : null;
  };
  const name = (repo: OperatorRepositoryV1) => registeredLabel(props.store.repositories(), repo.repository_id);

  return (
    <ScrollArea testID="rail-chats" class="flex-1 min-h-0 px-2" contentClass="pb-2">
      <Each of={props.store.repositories()} key={(repo) => repo.repository_id}>
        {(repo) => {
          const id = repo().repository_id;
          return (
            <Collapsible
              testID={`rail-project-${id}`}
              open={props.projects.isOpen(id)}
              trigger={
                <View class="min-w-0 flex-row items-center gap-2 pr-2">
                  <SidebarMenuButton testID={`rail-project-${id}-pm`} size="sm"
                    isActive={props.store.location().workspace==="pm"&&props.store.selectedRepoId()===id}
                    class="min-w-0 flex-1" accessibilityLabel={name(repo())}
                    onPress={()=>batch(()=>{
                      if(!props.store.repositories().some(row=>row.repository_id===id))return;
                      props.store.navigate(PM_LOCATION);
                      props.store.selectRepo(id);
                    })}>
                    <Text class="min-w-0 flex-1 line-clamp-1 text-xs font-medium text-sidebar-foreground">{name(repo())}</Text>
                  </SidebarMenuButton>
                  <Button testID={`rail-project-${id}-toggle`} variant="ghost" size="icon-sm"
                    accessibilityLabel={t("rail.project.workers",{project:name(repo())})}
                    onPress={()=>props.projects.set(id,!props.projects.isOpen(id))}>
                    <Icon name={props.projects.isOpen(id)?"chevron-down":"chevron-right"} class="text-muted-foreground"/>
                  </Button>
                  <If when={state(id)}>
                    {(found) => <Text class={`shrink-0 text-xs ${found().class}`}>{found().text}</Text>}
                  </If>
                </View>
              }
            >
              <ProjectChats store={props.store} repositoryId={id} facts={props.chats(id)} />
            </Collapsible>
          );
        }}
      </Each>
    </ScrollArea>
  );
}
