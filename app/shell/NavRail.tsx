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
import { FONT_DISPLAY_BOLD, FONT_MONO } from "../theme/fonts";
import { LAYOUT, TYPE } from "../theme/tokens";
import { Icon, RhSelect, RhStatusDot, RhTooltip, type IconName } from "../ui";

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

  const selectedRepo = computed(() => {
    const id = props.store.selectedRepoId();
    return props.store.repositories().find((r) => r.repository_id === id) ?? null;
  });

  const repoTile = computed(() => {
    const repo = selectedRepo();
    if (repo) return (repo.display_name || repo.repository_id).slice(0, 1).toUpperCase();
    return String(props.store.repositories().length);
  });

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
        class={`rounded-md flex-row items-center gap-3 transition-colors ${
          isActive() ? "bg-sidebar-accent" : "bg-transparent hover:bg-fill-hover"
        } ${isCollapsed() ? "h-10 w-10 self-center justify-center" : "h-[34px] px-3"}`}
      >
        <Icon
          name={entry.id}
          size={16}
          color={isActive() ? token("strong") : token("muted-foreground")}
        />
        <If when={!isCollapsed()}>
          <View class="flex-1 flex-row items-center justify-between gap-2">
            <Text
              class={
                isActive()
                  ? "text-[14px] font-medium text-strong"
                  : "text-[14px] text-sidebar-foreground"
              }
            >
              {t(WORKSPACE_LABEL_KEY[entry.id])}
            </Text>
            <If when={entry.id === "board" && attentionCount() > 0}>
              <View class="h-5 min-w-5 px-1.5 rounded-full bg-rh-accent items-center justify-center">
                <Text
                  class="font-medium text-rh-on-accent"
                  style={{ fontFamily: FONT_MONO, fontSize: TYPE.badge }}
                >
                  {String(attentionCount())}
                </Text>
              </View>
            </If>
          </View>
        </If>
      </Button>
    );
  };

  const railButton = "w-8 h-8 rounded-md items-center justify-center hover:bg-fill-hover";

  return (
    <View
      testID="nav-rail"
      class="bg-sidebar border-r border-sidebar-border flex-col justify-between"
      style={{
        width: isCollapsed() ? LAYOUT.railCollapsedWidth : LAYOUT.railExpandedWidth,
        flexShrink: 0,
      }}
    >
      <View class={`pt-10 pb-3 gap-3 ${isCollapsed() ? "px-3" : "px-4"}`}>
        <View
          class={`flex-row items-center ${isCollapsed() ? "justify-center" : "justify-between"} gap-2`}
        >
          <Button
            onPress={() => selectWorkspace("board")}
            accessibilityLabel="repo-harness"
            class="flex-row items-center gap-2 rounded-md py-1 pr-1"
          >
            <Icon name="carrot" size={isCollapsed() ? 28 : 34} />
            <If when={!isCollapsed()}>
              <Text
                class="font-bold text-strong tracking-[-0.02em]"
                style={{ fontFamily: FONT_DISPLAY_BOLD, fontSize: 18 }}
              >
                repo-harness
              </Text>
            </If>
          </Button>
          <If when={!isCollapsed()}>
            <Button
              testID="nav-collapse-toggle"
              accessibilityLabel={t("rail.toggle")}
              onPress={() => props.rail.toggle(props.store.location().workspace)}
              class={railButton}
            >
              <Icon name="sidebar" size={16} color={token("muted-foreground")} />
            </Button>
          </If>
        </View>

        <If when={repoSelectItems().length > 0}>
          <If
            when={!isCollapsed()}
            else={
              <View class="w-8 h-8 self-center rounded-sm bg-rh-accent-tint items-center justify-center">
                <Text
                  class="font-semibold text-brand-text"
                  style={{ fontFamily: FONT_MONO, fontSize: 13 }}
                >
                  {repoTile()}
                </Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-2.5 rounded-lg border border-input bg-card pl-2.5 pr-1 py-2 shadow-sm">
              <View class="w-8 h-8 rounded-sm bg-rh-accent-tint items-center justify-center">
                <Text
                  class="font-semibold text-brand-text"
                  style={{ fontFamily: FONT_MONO, fontSize: 13 }}
                >
                  {repoTile()}
                </Text>
              </View>
              <View class="flex-1 min-w-0">
                <Text
                  class="font-medium text-brand-text uppercase tracking-[0.12em]"
                  style={{ fontFamily: FONT_MONO, fontSize: TYPE.eyebrow }}
                >
                  {selectedRepo() ? t("switch.current") : t("filter.allRepositories")}
                </Text>
                <RhSelect
                  testID="nav-repo-selector"
                  items={repoSelectItems()}
                  value={props.store.selectedRepoId()}
                  placeholder={t("filter.repository")}
                  accessibilityLabel={t("switch.current")}
                  onChange={(val) => props.store.selectRepo(val)}
                  class="h-6 border-0 bg-transparent px-0 text-[14px] font-semibold"
                />
              </View>
            </View>
          </If>
        </If>
      </View>

      <Scroll class="flex-1" contentClass="gap-4 px-3 pb-3">
        <View class="gap-0.5">{renderItem(WORKSPACES[0])}</View>

        {GROUPS.map((group) => (
          <View class="gap-0.5">
            <If
              when={!isCollapsed()}
              else={<View class="h-px bg-sidebar-border mx-2 mb-1" />}
            >
              <Text class="px-3 pb-1 text-[12px] text-muted-foreground">
                {t(GROUP_LABEL_KEY[group])}
              </Text>
            </If>
            {WORKSPACES.filter((w) => w.group === group).map((entry) => renderItem(entry))}
          </View>
        ))}
      </Scroll>

      <View class={`border-t border-sidebar-border gap-2.5 ${isCollapsed() ? "px-3 py-3 items-center" : "px-4 py-3"}`}>
        <View class="flex-row items-center gap-2">
          <RhStatusDot tone={props.store.repositoriesError() ? "danger" : "ok"} />
          <If when={!isCollapsed()}>
            <Text class="text-[12px] text-muted-foreground flex-1">
              {props.store.repositoriesError()
                ? t("rail.status.refreshFailed")
                : t("rail.status.ready")}
            </Text>
            <Text class="text-placeholder" style={{ fontFamily: FONT_MONO, fontSize: 11 }}>
              {props.version ? `v${props.version}` : "native"}
            </Text>
          </If>
        </View>

        <View
          class={`${isCollapsed() ? "flex-col" : "flex-row justify-between"} items-center gap-1`}
        >
          <If when={!isCollapsed()}>
            <Button
              testID="locale-toggle"
              accessibilityLabel={t("status.language")}
              onPress={() => {
                toggleOperatorLocale();
              }}
              class="flex-row items-center rounded-md border border-border bg-card p-[3px]"
            >
              {(["en", "zh"] as const).map((loc) => (
                <View
                  class={`h-6 px-2 rounded-sm justify-center ${
                    (operatorLocale() === "en") === (loc === "en") ? "bg-accent" : ""
                  }`}
                >
                  <Text
                    class={`text-[12px] ${
                      (operatorLocale() === "en") === (loc === "en")
                        ? "font-medium text-strong"
                        : "text-muted-foreground"
                    }`}
                  >
                    {loc === "en" ? t("status.languageEnglish") : t("status.languageChinese")}
                  </Text>
                </View>
              ))}
            </Button>
          </If>
          <View class={`${isCollapsed() ? "flex-col" : "flex-row"} items-center gap-1`}>
            <Button
              testID="theme-toggle"
              accessibilityLabel={t("theme.toggle", { mode: t(`theme.${themePreference()}`) })}
              tooltip={RhTooltip(t(`theme.${themePreference()}`))}
              onPress={() => {
                cycleThemePreference();
              }}
              class={railButton}
            >
              <Icon
                name={THEME_ICON[themePreference()]}
                size={16}
                color={token("muted-foreground")}
              />
            </Button>
            <If when={isCollapsed()}>
              <Button
                testID="nav-expand-toggle"
                accessibilityLabel={t("rail.open")}
                onPress={() => props.rail.toggle(props.store.location().workspace)}
                class={railButton}
              >
                <Icon name="chevron-right" size={16} color={token("muted-foreground")} />
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
