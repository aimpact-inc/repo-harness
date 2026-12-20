import { computed, signal, Storage, Text, View } from "nsh";
import {
  DEFAULT_LOCATION,
  sidebarWorkspace,
  WORKSPACES,
  type SidebarWorkspace,
  type Workspace,
  type WorkspaceLocation,
} from "../api/location";
import type { OperatorStore } from "../api/client";
import { operatorLocale, t, toggleOperatorLocale, type OperatorMessageKey } from "../i18n";
import { cycleThemePreference, themePreference, type ThemePreference } from "../theme/theme";
import { FONT_DISPLAY_BOLD } from "../theme/fonts";
import { LAYOUT } from "../theme/tokens";
import { BrandMark } from "../components/BrandMark";
import {
  Button,
  Icon,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarSeparator,
  Tooltip,
  type IconName,
} from "../ui";

export const OPERATOR_RAIL_STORAGE_KEY = "repo-harness:operator-rail";

const WORKSPACE_LABEL_KEY: Readonly<Record<SidebarWorkspace, OperatorMessageKey>> = {
  home: "nav.home",
  chat: "nav.chat",
  board: "nav.board",
  docs: "nav.docs",
  environment: "nav.environment",
  architecture: "nav.architecture",
};

const WORKSPACE_ICON: Readonly<Record<SidebarWorkspace, IconName>> = {
  home: "house",
  chat: "messages-square",
  board: "square-kanban",
  docs: "book-open",
  environment: "wrench",
  architecture: "network",
};

const THEME_ICON: Readonly<Record<ThemePreference, IconName>> = {
  system: "monitor",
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

/** The rail's width; the title bar above it lines the page's breadcrumb up with the page by it. */
export function railWidth(collapsed: boolean): number {
  return collapsed ? LAYOUT.railCollapsedWidth : LAYOUT.railExpandedWidth;
}

export interface NavRailProps {
  readonly store: OperatorStore;
  readonly rail: RailCollapseController;
  readonly version: string | null;
}

export function NavRail(props: NavRailProps) {
  const isCollapsed = computed(() => props.rail.collapsed(props.store.location().workspace));

  const attentionCount = computed(() => props.store.devActivity()?.attention.length ?? 0);

  const selectWorkspace = (ws: SidebarWorkspace) => {
    if (ws === "chat") {
      props.store.openConversation(props.store.selectedRepoId());
      return;
    }
    const loc: WorkspaceLocation =
      ws === "board" ? DEFAULT_LOCATION : { workspace: ws, module: null, item: null };
    props.store.navigate(loc);
  };

  const renderItem = (entry: (typeof WORKSPACES)[number]) => {
    const label = () => t(WORKSPACE_LABEL_KEY[entry.id]);
    const isActive = () => sidebarWorkspace(props.store.location().workspace) === entry.id;
    const badge = () => (entry.id === "board" ? attentionCount() : 0);
    const button = () => (
      <SidebarMenuButton
        testID={`nav-item-${entry.id}`}
        isActive={isActive()}
        icon={WORKSPACE_ICON[entry.id]}
        accessibilityLabel={label()}
        class={isCollapsed() ? "justify-center" : undefined}
        onPress={() => selectWorkspace(entry.id)}
      >
        <If when={!isCollapsed()}>
          <Text class={isActive() ? "flex-1 text-sm font-medium text-sidebar-accent-foreground" : "flex-1 text-sm text-sidebar-foreground"}>
            {label()}
          </Text>
          <If when={badge() > 0}>
            <SidebarMenuBadge accessibilityLabel={t("board.office.total.needsYou", { count: badge() })}>
              {String(badge())}
            </SidebarMenuBadge>
          </If>
        </If>
      </SidebarMenuButton>
    );
    return (
      <If when={isCollapsed()} else={button()}>
        <Tooltip content={label()} placement="right">
          {button()}
        </Tooltip>
      </If>
    );
  };

  return (
    <View
      testID="nav-rail"
      style={{
        width: railWidth(isCollapsed()),
        flexShrink: 0,
      }}
    >
      <Sidebar>
        <SidebarHeader class="px-3 pt-3">
          <View class={`flex-row items-center ${isCollapsed() ? "justify-center" : ""}`}>
            <Button
              variant="ghost"
              size={isCollapsed() ? "icon" : "default"}
              accessibilityLabel="repo-harness"
              onPress={() => selectWorkspace("board")}
              class={isCollapsed() ? "" : "px-1"}
            >
              <BrandMark class={isCollapsed() ? "size-6" : "size-7"} />
              <If when={!isCollapsed()}>
                <Text class="text-lg font-bold text-strong" style={{ fontFamily: FONT_DISPLAY_BOLD }}>
                  repo-harness
                </Text>
              </If>
            </Button>
          </View>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarMenu>{WORKSPACES.map((entry) => renderItem(entry))}</SidebarMenu>
          </SidebarGroup>
        </SidebarContent>

        <SidebarSeparator />
        <SidebarFooter class={isCollapsed() ? "items-center px-2 py-3" : "px-3 py-3"}>
          <View class="flex-row items-center gap-2 px-1">
            <Icon
              name={props.store.repositoriesError() ? "circle-alert" : "circle-check"}
              class={props.store.repositoriesError() ? "text-danger-text" : "text-success-text"}
              accessibilityLabel={
                props.store.repositoriesError() ? t("rail.status.refreshFailed") : t("rail.status.ready")
              }
            />
            <If when={!isCollapsed()}>
              <Text class="flex-1 text-xs text-muted-foreground">
                {props.store.repositoriesError() ? t("rail.status.refreshFailed") : t("rail.status.ready")}
              </Text>
              <Text class="font-mono text-xs text-muted-foreground">
                {props.version ? `v${props.version}` : "native"}
              </Text>
            </If>
          </View>

          <View class={`items-center gap-1 ${isCollapsed() ? "flex-col" : "flex-row"}`}>
            <Tooltip content={t("status.language")} placement={isCollapsed() ? "right" : "top"}>
              <Button
                testID="locale-toggle"
                variant="ghost"
                size={isCollapsed() ? "icon-sm" : "sm"}
                accessibilityLabel={t("status.language")}
                onPress={() => toggleOperatorLocale()}
              >
                <Icon name="languages" class="text-muted-foreground" />
                <If when={!isCollapsed()}>
                  <Text class="text-sm text-muted-foreground">
                    {operatorLocale() === "en" ? t("status.languageEnglish") : t("status.languageChinese")}
                  </Text>
                </If>
              </Button>
            </Tooltip>
            <If when={!isCollapsed()}>
              <View class="flex-1" />
            </If>
            <Tooltip content={t(`theme.${themePreference()}`)} placement={isCollapsed() ? "right" : "top"}>
              <Button
                testID="theme-toggle"
                variant="ghost"
                size="icon-sm"
                accessibilityLabel={t("theme.toggle", { mode: t(`theme.${themePreference()}`) })}
                onPress={() => cycleThemePreference()}
              >
                <Icon name={THEME_ICON[themePreference()]} class="text-muted-foreground" />
              </Button>
            </Tooltip>
          </View>
        </SidebarFooter>
      </Sidebar>
    </View>
  );
}
