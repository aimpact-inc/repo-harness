import { computed, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { workspaceGroup, type Workspace } from "../api/location";
import type { OperatorStore } from "../api/client";
import { t, type OperatorMessageKey } from "../i18n";
import { LAYOUT } from "../theme/tokens";
import { RhButton } from "../ui";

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
  readonly origin: string | null;
  readonly onRefresh: () => void;
}

export function OperatorHeader(props: OperatorHeaderProps) {
  const currentWorkspace = computed(() => props.store.location().workspace);
  const currentGroup = computed(() => workspaceGroup(currentWorkspace()));
  const attentionCount = computed(() => props.store.devActivity()?.attention.length ?? 0);

  return (
    <TitleBar
      class="border-b border-border bg-background items-center justify-between pl-8 pr-4"
      style={{ minHeight: LAYOUT.titleBarHeight }}
    >
      <View class="flex-row items-center gap-2 min-w-0">
        <If when={currentGroup()}>
          {(grp) => (
            <View class="flex-row items-center gap-2">
              <Text class="text-[14px] text-muted-foreground">{t(`nav.group.${grp()}`)}</Text>
              <Text class="text-[14px] text-placeholder">/</Text>
            </View>
          )}
        </If>
        <Text testID="header-workspace-title" class="text-[14px] font-medium text-strong">
          {t(WORKSPACE_TITLE_KEY[currentWorkspace()])}
        </Text>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={attentionCount() > 0}>
          <RhButton
            variant="ghost"
            icon="alert"
            label={`${attentionCount()} waiting`}
            onPress={() => props.store.navigate({ workspace: "home", module: null, item: null })}
          />
        </If>
        <RhButton
          testID="header-refresh"
          variant="secondary"
          icon="refresh"
          busy={props.store.refreshing()}
          disabled={props.store.refreshing() || props.origin === null}
          label={t("status.refresh")}
          onPress={props.onRefresh}
        />
      </View>
    </TitleBar>
  );
}
