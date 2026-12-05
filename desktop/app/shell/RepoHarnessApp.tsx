import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { Application } from "nsh/desktop";
import { OperatorHost, type HostStatus, type NativeActionResult } from "repo-harness-native";
import { BOARD_PROTOCOL } from "@rh/core/board/board";
import { createOperatorStore } from "../api/client";
import { AttentionPoller } from "../desktop/attention";
import { attachDeepLinkHandler } from "../desktop/deep-link";
import { installApplicationMenu } from "../desktop/menu";
import { StartupErrorView } from "../desktop/StartupErrorView";
import { hydrateOperatorLocale, localeFromSystemLanguage, t } from "../i18n";
import { hydrateThemePreference } from "../theme/theme";
import { Icon, RhCard, RhSpinner } from "../ui";
import { createRailCollapseController, NavRail } from "./NavRail";
import { OperatorHeader } from "./OperatorHeader";
import { WorkspaceHost } from "./WorkspaceHost";

export interface AppControllerProps {
  readonly statusOverride?: HostStatus;
  readonly skipNativeStart?: boolean;
}

export function showNativeActionFailure(title: string, result: NativeActionResult): void {
  if (result.ok || result.cancelled) return;
  const description = [result.nextAction, result.detail].filter(Boolean).join("\n\n");
  void AlertDialog.show({
    title: `${title}${result.code ? ` (${result.code})` : ""}`,
    description: description || "Action failed.",
    actions: [{ id: "ok", label: "OK", role: "default" }],
  }).catch(() => {});
}

export function RepoHarnessApp(props: AppControllerProps = {}) {
  const store = createOperatorStore();
  const rail = createRailCollapseController();
  const hostStatus = signal<HostStatus>(
    props.statusOverride ?? OperatorHost.status(),
  );
  const status = () =>
    props.statusOverride !== undefined ? props.statusOverride : hostStatus();
  const origin = computed(() => status().origin ?? null);
  const version = computed(() => status().version ?? null);

  let poller: AttentionPoller | null = null;
  let activeOrigin: string | null = null;

  const stopPoller = () => {
    if (poller !== null) {
      poller.stop();
      poller = null;
    }
    activeOrigin = null;
  };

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
        stopPoller();
        activeOrigin = current.origin;
        poller = new AttentionPoller(current.origin, () => {
          store.navigate({ workspace: "home", module: null, item: null });
        });
        poller.start();
        void store.refresh(current.origin);
      }
      deepLinks.markReady();
    } else if (current.phase === "error") {
      stopPoller();
      deepLinks.markError();
    } else if (current.phase === "stopped") {
      stopPoller();
    }
  });

  let disposed = false;

  const launchHost = () => {
    hostStatus.set({ phase: "starting" });
    void OperatorHost.start(BOARD_PROTOCOL)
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
            nextAction: 'Run "rh operator serve --port 0" in Terminal to see why it does not start.',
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
      store.hydrate(),
      rail.hydrate(),
    ]);
    launchHost();
  }

  const unlistenQuit = Application.on("quit", () => {
    disposed = true;
    stopPoller();
    OperatorHost.stop();
  });

  cleanup(() => {
    disposed = true;
    stopPoller();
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
                <RhCard class="w-full max-w-md p-6 gap-3 items-center">
                  <Icon name="carrot" size={28} />
                  <Text class="text-[15px] font-semibold text-strong">
                    {t("desktop.startingTitle")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground text-center">
                    {t("desktop.startingBody")}
                  </Text>
                  <RhSpinner />
                </RhCard>
              </View>
            }
          >
            <View testID="console-shell" class="flex-1 flex-row bg-background">
              <NavRail store={store} rail={rail} version={version()} />
              <View class="flex-1 flex-col min-w-0 bg-background">
                <OperatorHeader store={store} origin={origin()} onRefresh={refreshData} />
                <WorkspaceHost
                  store={store}
                  origin={origin()}
                  version={version()}
                  onChooseEditor={handleChooseEditor}
                  onRefresh={refreshData}
                />
              </View>
            </View>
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
