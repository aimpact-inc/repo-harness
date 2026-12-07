import { computed, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { workspaceGroup, type Workspace } from "../api/location";
import type { OperatorStore } from "../api/client";
import { t, type OperatorMessageKey } from "../i18n";
import { LAYOUT } from "../theme/tokens";
import { Button, Icon, Tooltip } from "../ui";
import { railWidth, type RailCollapseController } from "./NavRail";

const WORKSPACE_TITLE_KEY: Readonly<Record<Workspace, OperatorMessageKey>> = {
  home: "nav.home",
  board: "nav.board",
  repositories: "nav.repositories",
  worktrees: "nav.worktrees",
  docs: "nav.docs",
  agents: "nav.agents",
  "antigravity-acp": "nav.antigravity-acp",
  skills: "nav.skills",
  hooks: "nav.hooks",
  cli: "nav.cli",
  bots: "nav.bots",
  architecture: "nav.architecture",
  tests: "nav.tests",
  rules: "nav.rules",
  system: "nav.system",
  tools: "nav.tools",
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
  const currentGroup = computed(() => workspaceGroup(currentWorkspace()));
  const attentionCount = computed(() => props.store.devActivity()?.attention.length ?? 0);
  const collapsed = computed(() => props.rail.collapsed(currentWorkspace()));
  // `TitleBar` pads its left end by the window controls' width; the toggle cluster then reaches the rail's edge, so the
  // breadcrumb starts where the page does.
  const clusterWidth = () => Math.max(railWidth(collapsed()) - titleBar().left, TOGGLE_CLUSTER_WIDTH);

  return (
    <TitleBar
      class="border-b border-border bg-background items-center pr-4"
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
      <View class={`flex-1 flex-row items-center gap-2 min-w-0 ${collapsed() ? "pl-2" : "pl-8"}`}>
        <If when={currentGroup()}>
          {(grp) => (
            <View class="flex-row items-center gap-2">
              <Text class="text-sm text-muted-foreground">{t(`nav.group.${grp()}`)}</Text>
              <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
            </View>
          )}
        </If>
        <Text testID="header-workspace-title" class="text-sm font-medium text-foreground">
          {t(WORKSPACE_TITLE_KEY[currentWorkspace()])}
        </Text>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={attentionCount() > 0}>
          <Button
            variant="ghost"
            size="sm"
            onPress={() => props.store.navigate({ workspace: "home", module: null, item: null })}
          >
            <Icon name="triangle-alert" class="text-warning-text" />
            {t("board.office.total.needsYou", { count: attentionCount() })}
          </Button>
        </If>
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
