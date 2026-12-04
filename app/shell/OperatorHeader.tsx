import { computed, Text, token, View } from "nsh";
import { TitleBar } from "nsh/base";
import { workspaceGroup, workspaceHash, type Workspace } from "../api/location";
import type { OperatorStore } from "../api/client";
import { t, type OperatorMessageKey } from "../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../theme/fonts";
import { LAYOUT } from "../theme/tokens";
import { Icon, RhBadge, RhButton } from "../ui";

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
  const selectedRepo = computed(() => {
    const id = props.store.selectedRepoId();
    return props.store.repositories().find((r) => r.repository_id === id) ?? null;
  });
  const attentionCount = computed(() => props.store.devActivity()?.attention.length ?? 0);

  return (
    <TitleBar
      class="border-b border-border bg-background items-center justify-between px-4"
      style={{ minHeight: LAYOUT.titleBarHeight }}
    >
      <View class="flex-row items-center gap-2 min-w-0">
        <If when={currentGroup()}>
          {(grp) => (
            <View class="flex-row items-center gap-1.5">
              <Text class="text-[12px] text-muted-foreground">{t(`nav.group.${grp()}`)}</Text>
              <Icon name="chevron-right" size={12} color={token("placeholder")} />
            </View>
          )}
        </If>
        <Text
          testID="header-workspace-title"
          class="text-[15px] font-semibold text-strong"
          style={{ fontFamily: FONT_DISPLAY }}
        >
          {t(WORKSPACE_TITLE_KEY[currentWorkspace()])}
        </Text>
        <Text
          class="text-[11px] text-muted-foreground"
          style={{ fontFamily: FONT_MONO }}
        >
          {workspaceHash(props.store.location())}
        </Text>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={selectedRepo()}>
          {(repo) => (
            <RhBadge
              tone="neutral"
              mono
              label={repo().display_name || repo().repository_id}
            />
          )}
        </If>
        <If when={attentionCount() > 0}>
          <RhButton
            size="sm"
            variant="secondary"
            icon="alert"
            label={`${attentionCount()} waiting`}
            onPress={() => props.store.navigate({ workspace: "home", module: null, item: null })}
          />
        </If>
        <RhButton
          testID="header-refresh"
          size="sm"
          variant="outline"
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
