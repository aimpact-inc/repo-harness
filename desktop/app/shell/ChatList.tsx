import { CodeDock } from "../features/conversation/code-dock";
import { computed, signal, Text, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { OperatorStore } from "../api/client";
import { registeredLabel } from "../api/reads";
import type { ChatFacts } from "../features/conversation/thread-facts";
import { chatRows, type ChatRow } from "../features/conversation/thread-list";
import { WorkerTile } from "../components/WorkerTile";
import type { HomeRepository, HomeRepositoryState } from "../features/home/home-view";
import { t } from "../i18n";
import { Button, Collapsible, Icon, ScrollArea, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarSeparator, Tooltip } from "../ui";
import { NewProjectDialog } from "./NewProjectDialog";
import { REPOSITORY_STATE, RepositoryOption, repositoryRows } from "./RepositoryList";

const STATE_CLASS: Readonly<Record<ChatRow["state"], string>> = {
  waits: "font-medium text-warning-text",
  stuck: "font-medium text-danger-text",
  running: "text-muted-foreground",
  idle: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

/** Project status needs no Worker submenu. A quiet project has only its name. */
const PROJECT_STATES: ReadonlySet<HomeRepositoryState> = new Set(["waits", "stuck", "running"]);

interface ProjectChatsProps {
  readonly store: OperatorStore;
  readonly repositoryId: string;
  readonly facts: ChatFacts;
  /** Puts the idle chats in one group that starts closed. */
  readonly foldIdle?: boolean;
}

const workerRows = (repositoryId: string, facts: ChatFacts) =>
  chatRows(repositoryId, facts).filter((row) => row.seat_ref !== null);

/** The live seats of one project. The list itself asks for no grant. */
function ProjectChats(props: ProjectChatsProps) {
  const dock = CodeDock();
  const panel = (row: ChatRow) => {
    const current = dock?.();
    if (current?.project !== props.repositoryId || !row.seat_ref) return null;
    const id = current.panelForSeat(row.seat_ref);
    return id ? { current, id } : null;
  };
  const rows = computed(() => workerRows(props.repositoryId, props.facts));
  const idle = computed(() => (props.foldIdle ? rows().filter((row) => row.state === "idle") : []));
  const listed = () => (props.foldIdle ? rows().filter((row) => row.state !== "idle") : rows());
  const idleOpen = signal(false);
  // Two seats can work on one issue; then only the terminal tells their chats apart.
  const terminal = (row: ChatRow) => (rows().some((other) => other !== row && other.name === row.name) ? row.address : null);
  const isOpen = (row: ChatRow) => {
    const found = panel(row);
    return found !== null && found.current.focused() === found.id;
  };
  /** In Code, a terminal without a pane is quiet. */
  const ink = (row: ChatRow) => {
    const found = panel(row);
    return found && !found.current.visible(found.id) ? "text-muted-foreground" : "text-sidebar-foreground";
  };
  const note = () => {
    if (rows().length > 0 || props.facts.seatsRead === "reading") return null;
    return t(props.facts.seatsRead === "unavailable" ? "rail.chats.unread" : "rail.chats.none");
  };

  const chat = (row: () => ChatRow) => (
    <Tooltip content={`${row().name} · ${row().host}`} placement="right">
      <View onContextMenu={event => {
        const found = panel(row());
        if (found) found.current.menu(found.id, event.pagePosition);
      }}>
        <SidebarMenuButton
          testID={`rail-chat-${row().address}`}
          size="sm"
          isActive={isOpen(row())}
          accessibilityLabel={[row().name, terminal(row()), row().host, t(`conversation.state.${row().state}`)].filter(Boolean).join(", ")}
          onPress={() => {
            const { seat_ref } = row();
            if (!seat_ref) return;
            const found = panel(row());
            if (found) found.current.show(found.id);
            else props.store.setCode({ repositoryId: props.repositoryId, seatRef: seat_ref, binding: null });
          }}
        >
          <If when={row().family}>
            {(family) => <WorkerTile size="xs" family={family()} label={row().host} />}
          </If>
          <Text class={`flex-1 min-w-0 line-clamp-1 text-sm ${ink(row())}`}>{row().name}</Text>
          <If when={terminal(row())}>
            {(address) => <Text class="shrink-0 font-mono text-xs text-muted-foreground">{address()}</Text>}
          </If>
          <If when={row().state !== "idle"}>
            <Text class={`shrink-0 text-xs ${STATE_CLASS[row().state]}`}>
              {t(`conversation.state.${row().state}`)}
            </Text>
          </If>
        </SidebarMenuButton>
      </View>
    </Tooltip>
  );

  return (
    <View class="pb-2">
      <SidebarMenu>
        <Each of={listed()} key={(row) => row.address}>
          {chat}
        </Each>
      </SidebarMenu>
      <If when={idle().length > 0}>
        <Collapsible
          testID="rail-idle"
          open={idleOpen()}
          trigger={
            <SidebarMenuButton testID="rail-idle-toggle" size="sm" accessibilityLabel={`${t("conversation.state.idle")} ${idle().length}`}
              onPress={() => idleOpen.update((open) => !open)}>
              <Text class="flex-1 text-xs font-medium text-muted-foreground">{`${t("conversation.state.idle")} ${idle().length}`}</Text>
              <Icon name={idleOpen() ? "chevron-down" : "chevron-right"} class="text-muted-foreground" />
            </SidebarMenuButton>
          }
        >
          <SidebarMenu>
            <Each of={idle()} key={(row) => row.address}>
              {chat}
            </Each>
          </SidebarMenu>
        </Collapsible>
      </If>
      <If when={note()}>
        {(text) => <Text testID={`rail-chats-note-${props.repositoryId}`} class="px-2 py-1 text-xs text-muted-foreground">{text()}</Text>}
      </If>
    </View>
  );
}

export interface ChatListProps {
  readonly store: OperatorStore;
  /** The repositories that the Home read reported. */
  readonly reported: readonly HomeRepository[];
}

/** The flat Bot rail: one direct persistent PM conversation per registered project. */
export function ChatList(props: ChatListProps) {
  const state = (id: string) => {
    const report = props.reported.find((repo) => repo.id === id);
    const words = report && PROJECT_STATES.has(report.state) ? REPOSITORY_STATE[report.state] : undefined;
    return words ? { text: t(words.key, { count: report?.count ?? 0 }), class: words.class } : null;
  };
  const name = (repo: OperatorRepositoryV1) => registeredLabel(props.store.repositories(), repo.repository_id);
  return (
    <ScrollArea testID="rail-chats" class="flex-1 min-h-0 px-2" contentClass="pb-2">
      <SidebarMenu>
        <Each of={props.store.repositories()} key={repo => repo.repository_id}>
          {(repo) => {
            const id = repo().repository_id;
            return <Tooltip content={name(repo())} placement="right">
              <SidebarMenuButton
                testID={`rail-project-${id}-pm`}
                size="sm"
                isActive={props.store.location().workspace === "pm" && props.store.selectedRepoId() === id}
                accessibilityLabel={[name(repo()), state(id)?.text].filter(Boolean).join(", ")}
                onPress={() => props.store.openProjectPm(id)}
              >
                <Text class="min-w-0 flex-1 line-clamp-1 text-sm text-sidebar-foreground">{name(repo())}</Text>
                <If when={state(id)}>
                  {(found) => <Text class={`shrink-0 text-xs ${found().class}`}>{found().text}</Text>}
                </If>
                <Icon name="chevron-right" class="shrink-0 text-muted-foreground" />
              </SidebarMenuButton>
            </Tooltip>;
          }}
        </Each>
      </SidebarMenu>
    </ScrollArea>
  );
}

/** The sidebar of Code, in two halves that scroll on their own: every repository, then the live tasks of the shown one. */
export function CodeRail(props: ChatListProps & { readonly chats: (repositoryId: string) => ChatFacts }) {
  const shown = () => props.store.code()?.repositoryId ?? null;
  const open = (id: string) => {
    if (id !== shown()) props.store.setCode({ repositoryId: id, binding: null });
  };
  const newProject = signal(false);
  const tasks = () => {
    const id = shown();
    const count = id === null ? 0 : workerRows(id, props.chats(id)).length;
    return count > 0 ? `${t("rail.tasks")} ${count}` : t("rail.tasks");
  };
  return (
    <View class="flex-1 min-h-0">
      <View testID="rail-repositories" class="flex-1 basis-0 min-h-0 px-2 pt-2">
        <SidebarGroupLabel action={
          <Tooltip content={t("newProject.open")} placement="bottom">
            <Button testID="rail-new-project" variant="ghost" size="icon-sm" accessibilityLabel={t("newProject.open")}
              onPress={() => newProject.set(true)}>
              <Icon name="plus" class="text-muted-foreground" />
            </Button>
          </Tooltip>
        }>{t("header.repositories")}</SidebarGroupLabel>
        <ScrollArea class="flex-1 min-h-0" contentClass="pb-2">
          <SidebarMenu>
            <Each of={repositoryRows(props.store.repositories(), props.reported)} key={(row) => row.id}>
              {(row) => <RepositoryOption row={row()} shown={shown() === row().id} testID={`rail-repository-${row().id}`} onOpen={open} />}
            </Each>
          </SidebarMenu>
        </ScrollArea>
      </View>
      <SidebarSeparator />
      <View testID="rail-tasks" class="flex-1 basis-0 min-h-0 px-2 pt-2">
        <SidebarGroupLabel>{tasks()}</SidebarGroupLabel>
        <ScrollArea class="flex-1 min-h-0">
          <Each of={props.store.repositories().filter((repo) => repo.repository_id === shown())} key={(repo) => repo.repository_id}>
            {(repo) => <ProjectChats store={props.store} repositoryId={repo().repository_id} foldIdle
              facts={props.chats(repo().repository_id)} />}
          </Each>
        </ScrollArea>
      </View>
      <NewProjectDialog open={newProject()} onOpenChange={(next) => newProject.set(next)} />
    </View>
  );
}
