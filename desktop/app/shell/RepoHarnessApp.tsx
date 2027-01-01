import { CodeDock, CodeShell, type DockCommands, type OpenedShell } from "../features/conversation/code-dock";
import { cleanup, computed, effect, signal, untracked, View } from "nsh";
import { Application } from "nsh/desktop";
import { OperatorHost, type HostStatus } from "repo-harness-native";
import { createOperatorStore } from "../api/client";
import { announceWaits } from "../desktop/attention";
import { attachDeepLinkHandler } from "../desktop/deep-link";
import { installApplicationMenu } from "../desktop/menu";
import { StartupErrorView } from "../desktop/StartupErrorView";
import { createOpenProjects } from "./ChatList";
import { createThreadFacts } from "../features/conversation/thread-facts";
import { createQuotaController } from "../features/board/quota-api";
import { createHomeFeed } from "../features/home/home-feed";
import { hydrateOperatorLocale, localeFromSystemLanguage, t } from "../i18n";
import { hydrateThemePreference } from "../theme/theme";
import { Card, CardContent, CardDescription, CardTitle, setUiStrings, Spinner } from "../ui";
import { showNativeActionFailure } from "./native-action-failure";
import { createRailCollapseController, NavRail } from "./NavRail";
import { OperatorHeader } from "./OperatorHeader";
import { currentRepository } from "./repository";
import { WorkspaceHost } from "./WorkspaceHost";
import { BrandMark } from "../components/BrandMark";

setUiStrings(() => ({
  close: t("ui.close"),
  loading: t("ui.loading"),
  select: t("ui.select"),
  dismiss: (title) => t("ui.dismiss", { title }),
}));

const DEV_ACTIVITY_POLL_MS = 60_000;
const QUOTA_POLL_MS = 5 * 60_000;
const QUOTA_RETRY_MS = 30_000;

export interface AppControllerProps {
  readonly statusOverride?: HostStatus;
  readonly skipNativeStart?: boolean;
}

export function RepoHarnessApp(props: AppControllerProps = {}) {
  const store = createOperatorStore();
  const dock = signal<DockCommands | null>(null);
  const openedShell = signal<OpenedShell | null>(null);
  const rail = createRailCollapseController();
  const hostStatus = signal<HostStatus>(
    props.statusOverride ?? OperatorHost.status(),
  );
  const status = () =>
    props.statusOverride !== undefined ? props.statusOverride : hostStatus();
  const origin = computed(() => status().origin ?? null);
  const home = createHomeFeed({
    origin,
    refreshTick: store.refreshTick,
    repositories: () => (store.repositoriesError() === null ? store.repositories() : null),
    devActivity: store.devActivity,
  });
  // One reader for the sidebar and Environment: the service refuses a second read at the same time.
  const quota = createQuotaController(origin, origin);
  // A refresh keeps the read that runs. The console refreshes right after it starts, and a new read would be refused then.
  effect(() => {
    store.refreshTick();
    untracked(quota.refresh);
  });
  effect(() => {
    if (origin() === null) return;
    const timer = setTimeout(quota.refresh, quota.view().kind === "ready" ? QUOTA_POLL_MS : QUOTA_RETRY_MS);
    return () => clearTimeout(timer);
  });

  const projects = createOpenProjects(store);
  const threads = createThreadFacts({
    origin,
    repositoryId: computed(() => currentRepository(store)),
    openProjects: projects.ids,
    refreshTick: store.refreshTick,
  });

  announceWaits(home, () => store.navigate({ workspace: "home", module: null, item: null }));

  // The service still collects when it answers the first read, and the console can stay open all day.
  effect(() => {
    const current = origin();
    if (current === null) return;
    const ended = new AbortController();
    const timer = setInterval(() => void store.readDevActivity(current, ended.signal), DEV_ACTIVITY_POLL_MS);
    cleanup(() => {
      clearInterval(timer);
      ended.abort();
    });
  });

  let activeOrigin: string | null = null;

  const deepLinks = attachDeepLinkHandler((fragment) => {
    store.navigateFragment(fragment);
  });

  const refreshData = () => {
    const currentOrigin = origin();
    if (currentOrigin) {
      void store.refresh(currentOrigin);
    }
  };

  const handleChooseEditor = () => {
    void OperatorHost.chooseEditor().then((result) => {
      if (!result.ok && !result.cancelled) {
        showNativeActionFailure("Repo Harness cannot choose editor", result);
      }
    });
  };

  installApplicationMenu({
    onChooseEditor: handleChooseEditor,
    onReload: refreshData,
  });

  effect(() => {
    const current = status();
    if (current.phase === "ready" && current.origin) {
      if (!props.skipNativeStart && activeOrigin !== current.origin) {
        activeOrigin = current.origin;
        void store.refresh(current.origin);
      }
      deepLinks.markReady();
    } else if (current.phase === "error") {
      activeOrigin = null;
      deepLinks.markError();
    } else if (current.phase === "stopped") {
      activeOrigin = null;
    }
  });

  let disposed = false;

  const launchHost = () => {
    hostStatus.set({ phase: "starting" });
    void OperatorHost.start()
      .then((next) => {
        if (!disposed) {
          hostStatus.set(next);
        }
      })
      .catch((err) => {
        if (!disposed) {
          hostStatus.set({
            phase: "error",
            errorCode: "serve_start_failed",
            nextAction: 'Restart Repo Harness Desktop. If the problem persists, reinstall the app.',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      });
  };

  if (!props.skipNativeStart) {
    let seq = OperatorHost.statusSeq();
    void (async () => {
      while (!disposed) {
        try {
          const ev = await OperatorHost.waitStatus(seq);
          if (disposed) break;
          seq = ev.seq;
          hostStatus.set(ev.status);
        } catch {
          break;
        }
      }
    })();

    void Promise.all([
      hydrateThemePreference(),
      hydrateOperatorLocale(),
      rail.hydrate(),
    ]);
    // The first read of the repositories must not choose before the stored choice is known.
    void store.hydrateRepository().then(() => {
      if (!disposed) launchHost();
    });
  }

  const unlistenQuit = Application.on("quit", () => {
    disposed = true;
    OperatorHost.stop();
  });

  cleanup(() => {
    disposed = true;
    deepLinks.stop();
    unlistenQuit();
    if (!props.skipNativeStart) {
      OperatorHost.stop();
    }
  });

  return (
    <View testID="app-root" class="flex-1 bg-background">
      <If
        when={status().phase === "error"}
        else={
          <If
            when={status().phase === "ready" && origin()}
            else={
              <View
                testID="startup-loading-view"
                class="flex-1 bg-background items-center justify-center p-8"
              >
                <Card class="w-full max-w-md">
                  <CardContent class="items-center gap-3">
                    <BrandMark />
                    <CardTitle>{t("desktop.startingTitle")}</CardTitle>
                    <CardDescription>{t("desktop.startingBody")}</CardDescription>
                    <Spinner />
                  </CardContent>
                </Card>
              </View>
            }
          >
            <CodeShell.Provider value={openedShell}><CodeDock.Provider value={dock}>
              <View testID="console-shell" class="flex-1 flex-col bg-background">
                <OperatorHeader
                  store={store}
                  rail={rail}
                  origin={origin()}
                  home={home()}
                  onRefresh={refreshData}
                />
                <View class="flex-1 flex-row min-h-0">
                  <NavRail store={store} rail={rail} home={home()} projects={projects} chats={threads.of} quota={quota} />
                  <WorkspaceHost
                    store={store}
                    origin={origin()}
                    home={home()}
                    threads={threads.selected()}
                    quota={quota}
                    onChooseEditor={handleChooseEditor}
                    onRefresh={refreshData}
                  />
                </View>
              </View>
            </CodeDock.Provider></CodeShell.Provider>
          </If>
        }
      >
        <StartupErrorView
          status={status()}
          onRetry={launchHost}
        />
      </If>
    </View>
  );
}

export { localeFromSystemLanguage };
