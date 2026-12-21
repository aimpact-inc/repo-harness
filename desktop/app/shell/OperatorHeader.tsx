import { computed, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar } from "nsh/desktop";
import type { Workspace } from "../api/location";
import type { OperatorStore } from "../api/client";
import { registeredLabel } from "../api/reads";
import { t, type OperatorMessageKey } from "../i18n";
import { LAYOUT } from "../theme/tokens";
import { Button, Icon, Tooltip } from "../ui";
import { railWidth, type RailCollapseController } from "./NavRail";
import { shownRepository } from "./repository";

const WORKSPACE_TITLE_KEY: Readonly<Record<Workspace, OperatorMessageKey>> = {
  home: "nav.home",
  chat: "nav.chat",
  board: "nav.board",
  docs: "nav.docs",
  pages: "nav.pages",
  environment: "nav.environment",
  architecture: "nav.architecture",
};

export interface OperatorHeaderProps {
  readonly store: OperatorStore;
  readonly rail: RailCollapseController;
  readonly origin: string | null;
  readonly onRefresh: () => void;
}

// The sidebar toggle's cluster: `pl-2`, a 32 pt icon button and a small gap.
const TOGGLE_CLUSTER_WIDTH = 44;

export function OperatorHeader(props: OperatorHeaderProps) {
  const currentWorkspace = computed(() => props.store.location().workspace);
  const repository = computed(() => {
    const id = shownRepository(props.store);
    return id === null ? null : registeredLabel(props.store.repositories(), id);
  });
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
        <If when={repository()}>
          {(name) => (
            <>
              <Text testID="header-repository" class="min-w-0 line-clamp-1 text-sm text-muted-foreground">
                {name()}
              </Text>
              <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
            </>
          )}
        </If>
        <Text testID="header-workspace-title" class="shrink-0 text-sm font-medium text-foreground">
          {t(WORKSPACE_TITLE_KEY[currentWorkspace()])}
        </Text>
      </View>

      <View class="flex-row items-center gap-2 pr-4">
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
