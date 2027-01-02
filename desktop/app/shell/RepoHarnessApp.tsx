import { CodeDock, CodeShell, type DockCommands, type OpenedShell } from "../features/conversation/code-dock";
import { cleanup, computed, effect, keymap, signal, untracked, View } from "nsh";
import { Application } from "nsh/desktop";
import { OperatorHost, type HostStatus } from "repo-harness-native";
import { createOperatorStore, fetchBbsHome } from "../api/client";
import { announceWaits } from "../desktop/attention";
import { attachDeepLinkHandler } from "../desktop/deep-link";
import { installApplicationMenu } from "../desktop/menu";
import { StartupErrorView } from "../desktop/StartupErrorView";
import { createThreadFacts } from "../features/conversation/thread-facts";
import { createQuotaController } from "../features/board/quota-api";
import { createHomeFeed } from "../features/home/home-feed";
import { createQuestionFeed, type QuestionFeedScope, type QuestionFeedSnapshot } from "../features/questions/question-feed";
import { fetchQuestions } from "../features/questions/questions-api";
import { BOARD_CACHE_POLL_MS } from "../features/board/board-api";
import { hydrateOperatorLocale, localeFromSystemLanguage, t } from "../i18n";
import { hydrateThemePreference } from "../theme/theme";
import { hydrateZoom, stepZoom } from "../theme/zoom";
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
  // A host can already be ready at startup. Start the local read before any registry effect.
  const repositoryHydrated = props.skipNativeStart ? Promise.resolve() : store.hydrateRepository();
  const dock = signal<DockCommands | null>(null);
  const openedShell = signal<OpenedShell | null>(null);
  const rail = createRailCollapseController();
  const hostStatus = signal<HostStatus>(
    props.statusOverride ?? OperatorHost.status(),
  );
  const status = () =>
    props.statusOverride !== undefined ? props.statusOverride : hostStatus();
  // A reused port is not a host epoch. The native status sequence distinguishes restarts;
  // test fixtures use the actual ready/stopped observation instead of a native process.
  type ReadyHost = { readonly origin:string; readonly seq:number|null };
  let lastReadyHost:ReadyHost|null=null;
  const readyHost = computed(():ReadyHost|null => {
    const current=status();
    if(current.phase!=="ready"||!current.origin){lastReadyHost=null;return null;}
    const seq=props.skipNativeStart?null:OperatorHost.statusSeq();
    if(!props.skipNativeStart){
      const native=OperatorHost.status();
      if(native.phase!=="ready"||native.origin!==current.origin||OperatorHost.statusSeq()!==seq){lastReadyHost=null;return null;}
    }
    if(lastReadyHost?.origin===current.origin&&lastReadyHost.seq===seq)return lastReadyHost;
    return lastReadyHost={origin:current.origin,seq};
  });
  const currentHost=(host:ReadyHost|null)=>host!==null&&readyHost()===host&&(props.skipNativeStart||OperatorHost.statusSeq()===host.seq);
  const origin = computed(() => readyHost()?.origin ?? null);
  let lastQuestionRegistry:object|null=null;
  let lastQuestionScope:QuestionFeedScope|null=null;
  const questionScope=computed(():QuestionFeedScope|null=>{
    const host=readyHost(),observed=store.registryObservation();
    if(!host||!currentHost(host)||!observed||observed.origin!==host.origin||observed.hostEpoch!==host){
      lastQuestionRegistry=null;lastQuestionScope=null;return null;
    }
    // Unrelated UI invalidations cannot manufacture a new verified registry epoch.
    if(lastQuestionRegistry===observed)return lastQuestionScope;
    lastQuestionRegistry=observed;
    return lastQuestionScope={origin:host.origin,registered:observed.repositories.map(row=>row.repository_id)};
  });
  const questionSnapshot=signal<QuestionFeedSnapshot>({scope:null,rows:new Map()});
  const questions=computed(()=>{const current=questionSnapshot();return current.scope===questionScope()?current.rows:new Map();});
  const feed=createQuestionFeed({async read(expected,id,abort){
    const host=readyHost();if(!currentHost(host)||host?.origin!==expected)return {ok:false};
    const reply=await fetchQuestions(expected,id,abort);
    return currentHost(host)?reply:{ok:false};
  },publish:value=>questionSnapshot.set(value)});
  const questionViews={scope:questionScope,rows:questions,reload:feed.reload};
  cleanup(()=>feed.dispose());
  const factoryActive=signal(false);
  const homeFeed = createHomeFeed({
    factoryActive,
    origin, hostEpoch:questionScope, questions,
    refreshTick: store.refreshTick, registryRead:store.registryRead,
    repositories: () => questionScope()!==null?store.registryObservation()!.repositories:null,
    devActivity: store.devActivity,
    readBbsHome:async(factory)=>{
      const host=readyHost();if(!currentHost(host))return {state:"refused",code:"server_unavailable"};
      const reply=await fetchBbsHome(factory);return currentHost(host)?reply:{state:"refused",code:"server_unavailable"};
    },
  });
  const home=homeFeed.view;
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

  const selectedRepository=computed(()=>currentRepository(store));
  const threads = createThreadFacts({
    origin, repositoryId:selectedRepository, refreshTick: store.refreshTick, questions,
  });
  effect(()=>{
    const selected=selectedRepository(),conversation=store.conversationRepoId(),code=store.code()?.repositoryId??null;
    feed.update(questionScope(),[
      ...[selected,conversation,code].flatMap(id=>id===null?[]:[{id,interval:BOARD_CACHE_POLL_MS}]),
      ...homeFeed.wantedQuestions().map(id=>({id,interval:30_000})),
    ]);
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

  let activeHost: object | null = null;

  const deepLinks = attachDeepLinkHandler((fragment) => {
    store.navigateFragment(fragment);
  });

  const refreshData = () => {
    const currentHost = readyHost();
    if (currentHost) void store.refresh(currentHost.origin,currentHost);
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
  // `+` is typed with Shift on most keyboards, and a menu item has one shortcut.
  keymap.bind("mod+shift+plus", () => stepZoom(1));

  effect(() => {
    const current = status();
    const host=readyHost();
    if (activeHost !== host) {
      activeHost=host;
      store.invalidateRegistry();
      if(host&&!props.skipNativeStart)void store.refresh(host.origin,host);
    }
    if(host)deepLinks.markReady();
    else if(current.phase === "error")deepLinks.markError();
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

  const repairInstallation = () => {
    const code = status().errorCode;
    if (props.skipNativeStart || (status().phase !== "ready" && (status().phase !== "error" ||
      (code !== "install_state_protocol_retired" && code !== "clean_install_failed")))) return;
    hostStatus.set({ phase: "starting" });
    void OperatorHost.repairInstallation()
      .then(next => { if (!disposed) hostStatus.set(next); })
      .catch(() => {
        if (!disposed) hostStatus.set({
          phase: "error", errorCode: "clean_install_failed",
          nextAction: t("desktop.repairFailed"),
        });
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
      hydrateZoom(),
      hydrateOperatorLocale(),
      rail.hydrate(),
    ]);
    // The first read of the repositories must not choose before the stored choice is known.
    void repositoryHydrated.then(() => {
      if (!disposed) launchHost();
    });
  }

  const unlistenQuit = Application.on("quit", () => {
    disposed = true;
    OperatorHost.stop();
  });

  cleanup(() => {
    disposed = true;
    store.invalidateRegistry();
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
                  host={() => { const host = readyHost(); return currentHost(host) ? host : null; }}
                  home={home()}
                  onRefresh={refreshData}
                />
                <View class="flex-1 flex-row min-h-0">
                  <NavRail store={store} rail={rail} home={home()} chats={threads.of} quota={quota} host={() => { const host = readyHost(); return currentHost(host) ? host : null; }} />
                  <WorkspaceHost
                    store={store}
                    origin={origin()}
                    home={home()}
                    onFactoryLiveActive={factoryActive.set}
                    threads={threads.selected()}
                    quota={quota}
                    questions={questionViews}
                    onChooseEditor={handleChooseEditor}
                    onRefresh={refreshData}
                    onboardingHost={props.skipNativeStart?undefined:readyHost}
                    onRepairInstallation={props.skipNativeStart ? undefined : repairInstallation}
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
          onRepair={props.skipNativeStart ? undefined : repairInstallation}
        />
      </If>
    </View>
  );
}

export { localeFromSystemLanguage };
