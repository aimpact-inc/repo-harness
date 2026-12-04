import { computed, Scroll, signal, Storage, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import {
  DEFAULT_LOCATION,
  WORKSPACES,
  type NavGroup,
  type Workspace,
  type WorkspaceLocation,
} from "../api/location";
import type { OperatorStore } from "../api/client";
import { operatorLocale, t, toggleOperatorLocale, type OperatorMessageKey } from "../i18n";
import { cycleThemePreference, themePreference, type ThemePreference } from "../theme/theme";
import { LAYOUT } from "../theme/tokens";
import { Icon, RhBadge, RhSelect, RhStatusDot, RhTooltip, type IconName } from "../ui";

export const OPERATOR_RAIL_STORAGE_KEY = "repo-harness:operator-rail";
const GROUPS: readonly NavGroup[] = ["work", "setup", "observe"];

const WORKSPACE_LABEL_KEY: Readonly<Record<Workspace, OperatorMessageKey>> = {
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

const GROUP_LABEL_KEY: Readonly<Record<NavGroup, OperatorMessageKey>> = {
  work: "nav.group.work",
  setup: "nav.group.setup",
  observe: "nav.group.observe",
};

const THEME_ICON: Readonly<Record<ThemePreference, IconName>> = {
  system: "desktop",
  light: "sun",
  dark: "moon",
};

export interface RailCollapseController {
  readonly collapsed: (workspace: Workspace) => boolean;
  readonly toggle: (workspace: Workspace) => void;
  readonly hydrate: () => Promise<void>;
}

export function createRailCollapseController(): RailCollapseController {
  const archChoice = signal<boolean | null>(null);
  const pagesChoice = signal<boolean | null>(null);

  const scopeFor = (ws: Workspace) => (ws === "architecture" ? "architecture" : "pages");

  const collapsed = (ws: Workspace): boolean => {
    const scope = scopeFor(ws);
    if (scope === "architecture") return archChoice() ?? true;
    return pagesChoice() ?? false;
  };

  const toggle = (ws: Workspace) => {
    const scope = scopeFor(ws);
    const next = !collapsed(ws);
    if (scope === "architecture") archChoice.set(next);
    else pagesChoice.set(next);
    void Storage.setItem(
      `${OPERATOR_RAIL_STORAGE_KEY}:${scope}`,
      next ? "collapsed" : "expanded",
    ).catch(() => {});
  };

  const hydrate = async () => {
    try {
      const [archRaw, pagesRaw] = await Promise.all([
        Storage.getItem(`${OPERATOR_RAIL_STORAGE_KEY}:architecture`),
        Storage.getItem(`${OPERATOR_RAIL_STORAGE_KEY}:pages`),
      ]);
      if (archRaw === "collapsed") archChoice.set(true);
      else if (archRaw === "expanded") archChoice.set(false);
      if (pagesRaw === "collapsed") pagesChoice.set(true);
      else if (pagesRaw === "expanded") pagesChoice.set(false);
    } catch {
      // Keep default collapse settings.
    }
  };

  return { collapsed, toggle, hydrate };
}

export interface NavRailProps {
  readonly store: OperatorStore;
  readonly rail: RailCollapseController;
  readonly version: string | null;
}

export function NavRail(props: NavRailProps) {
  const isCollapsed = computed(() => props.rail.collapsed(props.store.location().workspace));

  const repoSelectItems = computed(() =>
    props.store.repositories().map((repo) => ({
      value: repo.repository_id,
      title: repo.display_name || repo.repository_id,
    })),
  );

  const attentionCount = computed(() => props.store.devActivity()?.attention.length ?? 0);

  const selectWorkspace = (ws: Workspace) => {
    const loc: WorkspaceLocation =
      ws === "board"
        ? DEFAULT_LOCATION
        : { workspace: ws, module: null, item: null };
    props.store.navigate(loc);
  };

  const renderItem = (entry: (typeof WORKSPACES)[number]) => {
    const isActive = () => props.store.location().workspace === entry.id;
    return (
      <Button
        testID={`nav-item-${entry.id}`}
        role="tab"
        selected={isActive()}
        accessibilityLabel={t(WORKSPACE_LABEL_KEY[entry.id])}
        tooltip={isCollapsed() ? RhTooltip(t(WORKSPACE_LABEL_KEY[entry.id])) : undefined}
        onPress={() => selectWorkspace(entry.id)}
        class={`h-8 px-2.5 rounded-md flex-row items-center gap-2.5 transition-colors ${
          isActive()
            ? "bg-sidebar-accent border border-sidebar-border"
            : "bg-transparent hover:bg-fill-hover border border-transparent"
        } ${isCollapsed() ? "justify-center px-0" : ""}`}
      >
        <Icon
          name={entry.id}
          size={15}
          color={isActive() ? token("sidebar-primary") : token("muted-foreground")}
        />
        <If when={!isCollapsed()}>
          <View class="flex-1 flex-row items-center justify-between gap-2">
            <Text
              class={
                isActive()
                  ? "text-[13px] font-semibold text-strong"
                  : "text-[13px] font-medium text-sidebar-foreground"
              }
            >
              {t(WORKSPACE_LABEL_KEY[entry.id])}
            </Text>
            <If when={entry.id === "home" && attentionCount() > 0}>
              <RhBadge tone="accent" mono label={String(attentionCount())} />
            </If>
          </View>
        </If>
      </Button>
    );
  };

  return (
    <View
      testID="nav-rail"
      class="bg-sidebar border-r border-sidebar-border flex-col justify-between"
      style={{
        width: isCollapsed() ? LAYOUT.railCollapsedWidth : LAYOUT.railExpandedWidth,
        flexShrink: 0,
      }}
    >
      <View class="px-3 pt-10 pb-2 gap-2 border-b border-sidebar-border">
        <View
          class={`flex-row items-center ${isCollapsed() ? "justify-center" : "justify-between"} gap-2`}
        >
          <Button
            onPress={() => selectWorkspace("board")}
            accessibilityLabel="repo-harness"
            class="flex-row items-center gap-2 rounded-md py-1 px-1 hover:bg-fill-hover"
          >
            <Icon name="carrot" size={20} />
            <If when={!isCollapsed()}>
              <View class="gap-0">
                <Text class="text-[14px] font-semibold text-strong">repo-harness</Text>
                <Text class="text-[10px] text-muted-foreground">
                  {props.version ? `v${props.version}` : "native"}
                </Text>
              </View>
            </If>
          </Button>
          <If when={!isCollapsed()}>
            <Button
              testID="nav-collapse-toggle"
              accessibilityLabel={t("rail.toggle")}
              onPress={() => props.rail.toggle(props.store.location().workspace)}
              class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
            >
              <Icon name="sidebar" size={14} color={token("muted-foreground")} />
            </Button>
          </If>
        </View>

        <If when={!isCollapsed() && repoSelectItems().length > 0}>
          <RhSelect
            testID="nav-repo-selector"
            items={repoSelectItems()}
            value={props.store.selectedRepoId()}
            placeholder={t("filter.repository")}
            accessibilityLabel={t("switch.current")}
            onChange={(val) => props.store.selectRepo(val)}
            class="h-7 text-[12px]"
          />
        </If>
      </View>

      <Scroll class="flex-1 px-2 py-2" contentClass="gap-3">
        <View class="gap-0.5">{renderItem(WORKSPACES[0])}</View>

        {GROUPS.map((group) => (
          <View class="gap-1">
            <If
              when={!isCollapsed()}
              else={<View class="h-px bg-sidebar-border mx-2 my-1" />}
            >
              <Text class="px-2.5 pt-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                {t(GROUP_LABEL_KEY[group])}
              </Text>
            </If>
            <View class="gap-0.5">
              {WORKSPACES.filter((w) => w.group === group).map((entry) => renderItem(entry))}
            </View>
          </View>
        ))}
      </Scroll>

      <View class="px-2.5 py-2.5 border-t border-sidebar-border gap-2">
        <View
          class={`flex-row items-center ${isCollapsed() ? "justify-center" : "justify-between"} gap-2`}
        >
          <View class="flex-row items-center gap-1.5">
            <RhStatusDot tone={props.store.repositoriesError() ? "danger" : "ok"} />
            <If when={!isCollapsed()}>
              <Text class="text-[11px] text-muted-foreground">
                {props.store.repositoriesError()
                  ? t("rail.status.refreshFailed")
                  : t("rail.status.ready")}
              </Text>
            </If>
          </View>

          <View class="flex-row items-center gap-1">
            <Button
              testID="theme-toggle"
              accessibilityLabel={t("theme.toggle", { mode: t(`theme.${themePreference()}`) })}
              onPress={() => {
                cycleThemePreference();
              }}
              class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
            >
              <Icon
                name={THEME_ICON[themePreference()]}
                size={14}
                color={token("muted-foreground")}
              />
            </Button>
            <If
              when={!isCollapsed()}
              else={
                <Button
                  testID="nav-expand-toggle"
                  accessibilityLabel={t("rail.open")}
                  onPress={() => props.rail.toggle(props.store.location().workspace)}
                  class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
                >
                  <Icon name="chevron-right" size={14} color={token("muted-foreground")} />
                </Button>
              }
            >
              <Button
                testID="locale-toggle"
                accessibilityLabel={t("status.language")}
                onPress={() => {
                  toggleOperatorLocale();
                }}
                class="h-7 px-2 rounded-sm flex-row items-center gap-1 hover:bg-fill-hover"
              >
                <Icon name="globe" size={13} color={token("muted-foreground")} />
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {operatorLocale() === "en"
                    ? t("status.languageEnglish")
                    : t("status.languageChinese")}
                </Text>
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
