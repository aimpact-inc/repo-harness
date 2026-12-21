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
import { StatusMark, type StatusTone } from "../components/StatusMark";
import type { HomeView } from "../features/home/home-view";
import {
  Button,
  Icon,
  Sidebar,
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
import { openRepository, shownRepository } from "./repository";
import { RepositoryList } from "./RepositoryList";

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
  readonly home: HomeView;
  readonly terminalsLost: boolean;
  readonly version: string | null;
}

export function NavRail(props: NavRailProps) {
  const isCollapsed = computed(() => props.rail.collapsed(props.store.location().workspace));

  // The total is unknown while one repository has not reported, but the owner must still see the known waits.
  const waits = computed(() => {
    const { waiting, waits: known, unreported } = props.home;
    const count = waiting ?? known.length;
    if (count === 0) return null;
    return waiting === null || unreported.length > 0 ? `${count}+` : String(count);
  });

  /** The first problem in words and the page that has the way out of it, or that all is well. */
  const status = computed((): { readonly tone: StatusTone; readonly text: string; readonly page: SidebarWorkspace } => {
    const { gap, repositories } = props.home;
    const activity = props.store.devActivity();
    const problem = (text: string, page: SidebarWorkspace = "home") => ({ tone: "warning", text, page }) as const;
    if (gap?.kind === "problem") return problem(gap.title);
    if (props.terminalsLost) return problem(t("rail.status.terminals"), "environment");
    if (props.store.devActivityError() !== null || (activity?.status === "unavailable" && activity.collected_at !== null)) {
      return problem(t("rail.status.activity"));
    }
    const stale = repositories.filter((repo) => repo.state === "stale").length;
    if (stale > 0) return problem(t("rail.status.stale", { count: stale }));
    // The service answers at once and collects the pull requests after that.
    if (gap !== null || !activity?.collected_at) return { tone: "muted", text: t("rail.status.loading"), page: "home" };
    return { tone: "success", text: t("rail.status.ready"), page: "home" };
  });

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
    const badge = () => (entry.id === "chat" ? waits() : null);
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
          <If when={badge()}>
            {(count) => (
              <SidebarMenuBadge accessibilityLabel={t("console.repo.waits", { count: count() })}>{count()}</SidebarMenuBadge>
            )}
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

        <SidebarGroup>
          <SidebarMenu>{WORKSPACES.map((entry) => renderItem(entry))}</SidebarMenu>
        </SidebarGroup>
        <SidebarSeparator class="mb-2" />
        <If
          when={isCollapsed()}
          else={
            <RepositoryList
              repositories={props.store.repositories()}
              reported={props.home.repositories}
              shown={shownRepository(props.store)}
              onOpen={(id) => openRepository(props.store, id)}
            />
          }
        >
          <View class="flex-1 items-center">
            <Tooltip content={t("rail.repositories")} placement="right">
              <Button
                testID="rail-open-repositories"
                variant="ghost"
                size="icon-sm"
                accessibilityLabel={t("rail.repositories")}
                onPress={() => props.rail.toggle(props.store.location().workspace)}
              >
                <Icon name="folder-git-2" class="text-muted-foreground" />
              </Button>
            </Tooltip>
          </View>
        </If>

        <SidebarSeparator />
        <SidebarFooter class={isCollapsed() ? "items-center px-2 py-3" : "px-3 py-3"}>
          <Tooltip content={status().text} placement={isCollapsed() ? "right" : "top"}>
            <SidebarMenuButton
              testID="rail-status"
              size="sm"
              accessibilityLabel={status().text}
              class={isCollapsed() ? "justify-center" : "px-1"}
              onPress={() => selectWorkspace(status().page)}
            >
              <StatusMark tone={status().tone} />
              <If when={!isCollapsed()}>
                <Text class="flex-1 min-w-0 line-clamp-1 text-xs text-muted-foreground">
                  {status().text}
                </Text>
                <If when={props.version}>
                  {(version) => <Text class="font-mono text-xs text-muted-foreground">{`v${version()}`}</Text>}
                </If>
              </If>
            </SidebarMenuButton>
          </Tooltip>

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
