import { cleanup, computed, effect, signal, View } from "nsh";
import { getJson, type OperatorStore } from "../api/client";
import { decodeProjectTools, projectToolsPath, type ProjectToolsV1 } from "@rh/core/setup/project-tools";
import { createSnapshotLoader, PENDING_READ_MS } from "../api/observation";
import { registeredLabel } from "../api/reads";
import { ArchitectureWorkspace } from "../features/architecture/ArchitectureWorkspace";
import type { EntryPlan } from "../features/architecture/architecture-plan";
import { BoardPage } from "../features/board/BoardPage";
import type { QuotaController } from "../features/board/quota-api";
import type { CodeLayouts } from "../features/conversation/CodeArea";
import { ConversationPage } from "../features/conversation/ConversationPage";
import { DirectionProjectView } from "../features/direction/DirectionView";
import { ProjectPmScope } from "../features/direction/PmChatScope";
import { PmChatPanel } from "../features/direction/PmChat";
import { DocsPage } from "../features/docs/DocsPage";
import { EnvironmentWorkspace } from "../features/environment/EnvironmentWorkspace";
import { toolTab, toolsLocation } from "../api/location";
import { ToolsPage } from "../features/tools/ToolsPage";
import { selectedProjectTools } from "../features/tools/project-tools-api";
import { HomePage } from "../features/home/HomePage";
import type { ThreadFacts } from "../features/conversation/thread-facts";
import type { HomeView } from "../features/home/home-view";
import type { QuestionFeedView } from "../features/questions/question-feed";
import { PagesPage } from "../features/pages/PagesPage";
import { fetchSetupSnapshot } from "../features/setup/setup-api";
import { t } from "../i18n";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui";

export interface WorkspaceHostProps {
  readonly store: OperatorStore;
  readonly origin: string | null;
  readonly home: HomeView;
  readonly threads: ThreadFacts;
  readonly quota: QuotaController;
  readonly questions: QuestionFeedView;
  readonly onChooseEditor: () => void;
  readonly onRefresh: () => void;
}

/**
 * Primary workspace router inside the native NSH shell.
 * Routes the operator workspaces to native NSH components.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const layouts: CodeLayouts = new Map();
  const loc = props.store.location;
  const workspace = computed(() => loc().workspace);
  const directionPage = signal<"board" | "features">("board");
  const setupWorkspace = computed(() => workspace() === "environment" || workspace() === "tools");
  const setupLoader = createSnapshotLoader((sig) => fetchSetupSnapshot(props.origin!, sig));

  effect(() => {
    const o = props.origin;
    const active = setupWorkspace();
    props.store.refreshTick();
    if (!o) {
      setupLoader.reset();
      return;
    }
    // The key is the service, so a refresh keeps the shown snapshot until the new one arrives.
    if (active) void setupLoader.load(o);
  });

  // The first setup check runs in the background for some seconds: the page reads again until it ends.
  effect(() => {
    const o = props.origin;
    if (!o || !setupWorkspace() || setupLoader.refreshing()) return;
    if (setupLoader.data()?.reason !== "collection_pending") return;
    const timer = setTimeout(() => void setupLoader.load(o), PENDING_READ_MS);
    return () => clearTimeout(timer);
  });

  // The store outlives this shell. A console that comes back after a host restart must not open a grant by itself.
  cleanup(props.store.closeConversation);

  const setupFailedReason = computed(() => {
    const d = setupLoader.data();
    if (d && d.status === "unavailable" && d.reason !== "collection_pending" && d.reason !== null) {
      return d.reason;
    }
    if (setupLoader.state() === "error") return "unreachable";
    return null;
  });

  // Only a read can say that no repository is registered.
  const noRepository = () =>
    props.store.selectedRepoId() === null && props.store.lastRefreshedAt() !== null && props.store.repositoriesError() === null;

  const selectedRepository = computed(() => {
    const id = props.store.selectedRepoId();
    const repositories = props.store.repositories();
    return id !== null && repositories.some((repo) => repo.repository_id === id)
      ? { id, label: registeredLabel(repositories, id) }
      : null;
  });

  const projectToolsLoader = createSnapshotLoader(async (sig) => {
    const repo = selectedRepository();
    const origin = props.origin;
    if (!repo || !origin) throw new Error("project_tool_declarations_unavailable");
    const answer = await getJson<ProjectToolsV1>(origin, projectToolsPath(repo.id), decodeProjectTools, sig);
    if (!answer.ok || answer.data.repository_id !== repo.id) throw new Error("project_tool_declarations_unavailable");
    return { origin, data: answer.data };
  });
  cleanup(projectToolsLoader.reset);
  effect(() => {
    const repo = selectedRepository();
    props.store.refreshTick();
    if (workspace() !== "tools" || !repo || !props.origin) { projectToolsLoader.reset(); return; }
    void projectToolsLoader.load(`${props.origin}:${repo.id}`);
  });

  // The entry of the whiteboard that the architecture map shows, for the repository that has it.
  const planned = signal<{ readonly repositoryId: string; readonly plan: EntryPlan } | null>(null);
  const plan = () => (planned()?.repositoryId === props.store.selectedRepoId() ? planned()!.plan : null);

  const setupPending = computed(() => {
    const d = setupLoader.data();
    return (
      setupLoader.state() === "loading" ||
      (d !== null &&
        d.status === "unavailable" &&
        (d.reason === "collection_pending" || d.reason === null))
    );
  });

  return (
    <View testID="workspace-host" class="flex-1 min-w-0 bg-background">
      <If when={workspace() === "chat" || props.store.code() !== null}>
        <ConversationPage
          openedRepositoryId={props.store.code()?.repositoryId ?? props.store.conversationRepoId()}
          code={props.store.code()}
          layouts={layouts}
          writable={props.store.repositories().some(r => r.repository_id === props.store.code()?.repositoryId && r.access_mode === "read_write")}
          onCode={props.store.setCode}
          selection={selectedRepository()}
          onConnect={props.store.openConversation}
          questions={props.questions}
          activity={props.store.devActivity()}
          facts={props.threads}
          thread={{ current: props.store.openThread, pick: props.store.pickThread }}
          onOpenPage={(item) => props.store.navigate({ workspace: "pages", module: null, item })}
        />
      </If>

      <View class="flex-1 min-h-0" style={{ display: props.store.code() || workspace() === "chat" ? "none" : "flex" }}>
        <If when={workspace() === "home"}>
          <HomePage
            view={props.home}
            repositories={props.store.repositories()}
            onNavigate={props.store.navigate}
            onOpenChat={() => props.store.openConversation(props.store.selectedRepoId())}
          />
        </If>

        <If when={workspace() === "board"}>
          <BoardPage
            locationItem={loc().item}
            repositories={props.store.repositories()}
            selectedRepoId={props.store.selectedRepoId()}
            origin={props.origin}
            refreshTick={props.store.refreshTick()}
            questions={props.questions}
            home={props.home}
            onOpen={props.store.navigate}
          />
        </If>

        <Each of={[props.origin ?? ""]} key={origin => origin}>
          {(origin) => <EnvironmentWorkspace
            active={workspace() === "environment"}
            quota={props.quota}
            place={loc()}
            snapshot={setupLoader.data()}
            loading={setupPending()}
            failedReason={setupFailedReason()}
            refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
            repository={selectedRepository()}
            staleRegistrations={props.store.staleRegistrations()}
            origin={origin() || null}
            refreshTick={props.store.refreshTick()}
            onOpenTools={() => props.store.navigate(toolsLocation("skills"))}
          />}
        </Each>

        <If when={workspace() === "tools"}>
          <ToolsPage
            snapshot={setupLoader.data()}
            loading={setupPending()}
            failedReason={setupFailedReason()}
            refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
            repository={selectedRepository()}
            projectDeclarations={!projectToolsLoader.error() ? selectedProjectTools(projectToolsLoader.data(), props.origin, selectedRepository()?.id ?? null) : null}
            projectLoading={projectToolsLoader.refreshing()}
            tab={toolTab(loc().item)}
            onTab={(tab) => props.store.navigate(toolsLocation(tab))}
          />
        </If>

        <If when={workspace() === "docs"}>
          <DocsPage
            repositoryId={props.store.selectedRepoId()}
            path={loc().item}
            origin={props.origin}
            refreshTick={props.store.refreshTick()}
            onOpen={props.store.navigate}
          />
        </If>

        <If when={workspace() === "pages"}>
          <PagesPage
            origin={props.origin}
            repositoryId={props.store.selectedRepoId()}
            item={loc().item}
            refreshTick={props.store.refreshTick()}
            onOpen={props.store.navigate}
          />
        </If>

        <If when={(workspace()==="whiteboard"||workspace()==="pm")&&props.origin?selectedRepository():null}>
          {(repository) => <ProjectPmScope origin={props.origin!} repositoryId={repository().id}
            render={pm=>{
              const current=()=>workspace()==="whiteboard"&&props.origin===pm.origin&&selectedRepository()?.id===pm.repositoryId;
              return <>
                <If when={workspace()==="pm"}>
                  <View testID="project-pm-page" class="flex-1 min-h-0 p-4">
                    <PmChatPanel chat={pm.chat} board={null} tree={null} selected={null}/>
                  </View>
                </If>
                <If when={workspace()==="whiteboard"}>
                  <View testID="whiteboard-page" class="flex-1 min-h-0 p-4">
                    <DirectionProjectView origin={pm.origin} repositoryId={pm.repositoryId} pm={pm}
                      page={directionPage} onPage={next=>directionPage.set(next)}
                      refreshGeneration={props.store.refreshTick()} entry={loc().item}
                      onEntry={id=>{if(current())props.store.navigate({workspace:"whiteboard",module:null,item:id});}}
                      onPlan={next=>{if(current()){
                        planned.set({repositoryId:pm.repositoryId,plan:next});
                        props.store.navigate({workspace:"architecture",module:null,item:null});
                      }}}
                    />
                  </View>
                </If>
              </>;
            }}/>}
        </If>

        <If when={workspace() === "pm" && !noRepository() && (!props.origin || !selectedRepository())}>
          <View testID="project-pm-unavailable" class="flex-1">
            <Empty><EmptyHeader><EmptyTitle>{t("pm.title")}</EmptyTitle>
              <EmptyDescription>{t("pm.unread")}</EmptyDescription></EmptyHeader></Empty>
          </View>
        </If>

        <If when={(workspace() === "whiteboard" || workspace() === "pm") && noRepository()}>
          <View testID="whiteboard-no-repository" class="flex-1">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{t(props.store.staleRegistrations() > 0 ? "repositories.unreachable.title" : "board.parents.noRepository.title")}</EmptyTitle>
                <EmptyDescription>{t(props.store.staleRegistrations() > 0 ? "repositories.unreachable.body" : "board.parents.noRepository.body")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </View>
        </If>

        <If when={workspace() === "architecture"}>
          <ArchitectureWorkspace
            repositoryId={props.store.selectedRepoId()}
            github={
              props.store.devActivity()?.repositories.find(
                (r) => r.repository_id === props.store.selectedRepoId(),
              )?.github ?? null
            }
            origin={props.origin}
            moduleId={loc().module}
            onModule={(id) =>
              props.store.navigate({ workspace: "architecture", module: id, item: null })
            }
            onOpenDoc={(path) =>
              props.store.navigate({ workspace: "docs", module: null, item: path })
            }
            refreshGeneration={props.store.refreshTick()}
            plan={plan()}
            onPlanEnd={() => planned.set(null)}
            onBoard={() => props.store.navigate({ workspace: "whiteboard", module: null, item: plan()?.id ?? null })}
          />
        </If>
      </View>
    </View>
  );
}
