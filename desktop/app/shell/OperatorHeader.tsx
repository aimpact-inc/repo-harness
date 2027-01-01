import { computed, signal, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar } from "nsh/desktop";
import type { Workspace } from "../api/location";
import type { OperatorStore } from "../api/client";
import { registeredLabel } from "../api/reads";
import type { HomeView } from "../features/home/home-view";
import { t, type OperatorMessageKey } from "../i18n";
import { LAYOUT } from "../theme/tokens";
import { Button, Icon, Popover, Tooltip } from "../ui";
import { railWidth, type RailCollapseController } from "./NavRail";
import { NewProjectDialog } from "./NewProjectDialog";
import { createOpenRepository, OpenRepositoryDialog } from "./OpenRepository";
import { currentRepository, openRepository } from "./repository";
import { RepositoryList } from "./RepositoryList";

const WORKSPACE_TITLE_KEY: Readonly<Record<Workspace, OperatorMessageKey>> = {
  home: "nav.home",
  chat: "nav.chat",
  pm: "nav.pm",
  board: "nav.board",
  docs: "nav.docs",
  pages: "nav.pages",
  environment: "nav.environment",
  tools: "nav.tools",
  architecture: "nav.architecture",
  whiteboard: "nav.whiteboard",
};

export interface OperatorHeaderProps {
  readonly store: OperatorStore;
  readonly rail: RailCollapseController;
  readonly origin: string | null;
  readonly home: HomeView;
  readonly onRefresh: () => void;
}

// The sidebar toggle's cluster: `pl-2`, a 32 pt icon button and a small gap.
const TOGGLE_CLUSTER_WIDTH = 44;

/** The console's one repository switch. The sidebar's chats and each page of one repository follow it. */
function RepositorySwitch(props: { readonly store: OperatorStore; readonly origin: string | null; readonly home: HomeView }) {
  const open = signal(false);
  const newProject = signal(false);
  const openFolder = createOpenRepository(props.store, () => props.origin);
  const current = computed(() => currentRepository(props.store));
  const label = () => {
    const id = current();
    return id === null ? t("repository.select") : registeredLabel(props.store.repositories(), id);
  };
  return (
    <>
      <Popover
        testID="header-repositories"
        open={open()}
        onOpenChange={(next) => open.set(next)}
        align="start"
        class="w-80 p-2"
        trigger={
          <Button
            testID="header-repository"
            variant="ghost"
            size="sm"
            class="min-w-0 shrink px-2"
            accessibilityLabel={`${t("repository.select")}: ${label()}`}
          >
            <Icon name="folder-git-2" class="text-muted-foreground" />
            <Text class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">{label()}</Text>
            <Icon name="chevrons-up-down" class="size-3.5 text-muted-foreground" />
          </Button>
        }
      >
        <RepositoryList
          repositories={props.store.repositories()}
          reported={props.home.repositories}
          shown={current()}
          onOpen={(id) => {
            open.set(false);
            openRepository(props.store, id);
          }}
          onOpenFolder={() => {
            open.set(false);
            void openFolder.pick();
          }}
          onNewProject={() => {
            open.set(false);
            newProject.set(true);
          }}
        />
      </Popover>
      <NewProjectDialog open={newProject()} onOpenChange={(next) => newProject.set(next)} />
      <OpenRepositoryDialog flow={openFolder} />
    </>
  );
}

export function OperatorHeader(props: OperatorHeaderProps) {
  const currentWorkspace = computed(() => props.store.location().workspace);
  const collapsed = computed(() => props.rail.collapsed(currentWorkspace()));
  // `TitleBar` pads its left end by the window controls' width; the toggle cluster then reaches the rail's edge, so the
  // breadcrumb starts where the page does.
  const clusterWidth = () => Math.max(railWidth(collapsed()) - titleBar().left, TOGGLE_CLUSTER_WIDTH);

  return (
    <TitleBar
      class="border-b border-border bg-background items-center"
      style={{ minHeight: LAYOUT.titleBarHeight }}
    >
      <View class="flex-row items-center pl-2" style={{ width: clusterWidth(), flexShrink: 0 }}>
        <Tooltip content={t("rail.toggle")} placement="bottom">
          <Button
            testID="nav-rail-toggle"
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("rail.toggle")}
            onPress={() => props.rail.toggle(currentWorkspace())}
          >
            <Icon name="panel-left" class="text-muted-foreground" />
          </Button>
        </Tooltip>
      </View>
      <View class={`flex-1 flex-row items-center gap-1 min-w-0 ${collapsed() ? "pl-0" : "pl-6"}`}>
        <RepositorySwitch store={props.store} origin={props.origin} home={props.home} />
        <Icon name="chevron-right" class="size-3.5 shrink-0 text-muted-foreground" />
        <Text testID="header-workspace-title" class="shrink-0 text-sm font-medium text-foreground">
          {props.store.code() ? t("code.terminals") : t(WORKSPACE_TITLE_KEY[currentWorkspace()])}
        </Text>
      </View>

      <View class="flex-row items-center gap-2 pr-4">
        <View class="flex-row items-center rounded-lg bg-muted p-1">
          <Button testID="mode-bot" size="sm" variant={props.store.code() ? "ghost" : "outline"}
            onPress={() => props.store.setCode(null)}>Bot</Button>
          <Button testID="mode-code" size="sm" variant={props.store.code() ? "outline" : "ghost"}
            disabled={!currentRepository(props.store) || !props.origin}
            onPress={() => {
              const repositoryId = currentRepository(props.store);
              if (repositoryId && !props.store.code()) props.store.setCode({ repositoryId, binding: null });
            }}>Code</Button>
        </View>
        <Button
          testID="header-refresh"
          variant="outline"
          size="sm"
          loading={props.store.refreshing()}
          disabled={props.origin === null}
          onPress={props.onRefresh}
        >
          <If when={!props.store.refreshing()}>
            <Icon name="refresh-cw" />
          </If>
          {t("status.refresh")}
        </Button>
      </View>
    </TitleBar>
  );
}
