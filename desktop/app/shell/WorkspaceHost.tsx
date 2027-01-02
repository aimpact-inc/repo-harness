import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { postDecodedWrite } from "../api/write-result";
import { SETUP_REPAIR_PATH, decodeSetupRepairResult, setupRepairPmMessage } from "@rh/core/setup/repair";
import type { SetupCheck } from "@rh/core/setup/types";
import { getJson, type OperatorStore } from "../api/client";
import { decodeProjectTools, projectToolsPath, type ProjectToolsV1 } from "@rh/core/setup/project-tools";
import { createSnapshotLoader, PENDING_READ_MS } from "../api/observation";
import { registeredLabel } from "../api/reads";
import { ArchitectureWorkspace } from "../features/architecture/ArchitectureWorkspace";
import type { EntryPlan } from "../features/architecture/architecture-plan";
import { BoardPage } from "../features/board/BoardPage";
import { PixelArt } from "../features/board/PixelArt";
import type { QuotaController } from "../features/board/quota-api";
import type { CodeLayouts } from "../features/conversation/CodeArea";
import { CodeShell } from "../features/conversation/code-dock";
import { openDeveloperToolShell } from "../features/conversation/conversation-api";
import { ConversationWorkspace, type ProjectReader, type WorkerRead } from "../features/conversation/ConversationWorkspace";
import { ProjectPmPage } from "../features/conversation/ProjectPmPage";
import { opening } from "../features/conversation/conversation-state";
import { DirectionProjectView } from "../features/direction/DirectionView";
import { ProjectPmScope } from "../features/direction/PmChatScope";
import { fetchDirection } from "../features/direction/direction-api";
import { configuredPm } from "../features/direction/pm-configured";
import { PmOnboarding, clearPmOnboardingCheckpoint } from "../features/direction/PmOnboarding";
import { PmChatPanel } from "../features/direction/PmChat";
import { githubWorkKey, projectWorkFacts, type WorkFacts } from "../features/direction/pm-results";
import { DocsPage } from "../features/docs/DocsPage";
import { EnvironmentWorkspace } from "../features/environment/EnvironmentWorkspace";
import { homeMoment, PM_LOCATION, replayLocation, toolTab, toolsLocation } from "../api/location";
import { removeMcpDeclaration } from "../features/tools/McpRemoveAction";
import { ToolsPage } from "../features/tools/ToolsPage";
import { selectedProjectTools } from "../features/tools/project-tools-api";
import { HomePage } from "../features/home/HomePage";
import { createOpenRepository, OpenRepositoryDialog } from "./OpenRepository";
import type { ThreadFacts } from "../features/conversation/thread-facts";
import type { HomeView } from "../features/home/home-view";
import type { QuestionFeedView } from "../features/questions/question-feed";
import { PagesPage } from "../features/pages/PagesPage";
import { fetchSetupSnapshot } from "../features/setup/setup-api";
import { t } from "../i18n";
import { Button, Card, Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui";

export interface WorkspaceHostProps {
  readonly store: OperatorStore;
  readonly origin: string | null;
  readonly home: HomeView;
  readonly onFactoryLiveActive?: (active:boolean)=>void;
  readonly threads: ThreadFacts;
  readonly quota: QuotaController;
  readonly questions: QuestionFeedView;
  readonly onChooseEditor: () => void;
  readonly onRefresh: () => void;
  readonly onboardingHost?: () => {readonly origin:string}|null;
  readonly onRepairInstallation?: () => void;
}

/**
 * Primary workspace router inside the native NSH shell.
 * Routes the operator workspaces to native NSH components.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const guidedProject=signal<string|null>(null);
  const openFolder=props.onboardingHost===undefined?null:createOpenRepository(props.store,props.onboardingHost);
  /** The first conversation is being set up, and its page owns the screen. */
  const guiding=signal(false);
  const openedShell=CodeShell();
  const layouts: CodeLayouts = new Map();
  const workerRead = signal<WorkerRead | null>(null);
  const currentReader = signal<ProjectReader | null>(null);
  const onWorkerRead = (reader: WorkerRead, active: boolean) =>
    workerRead.update(current => active ? reader : current === reader ? null : current);
  const onReader = (reader: ProjectReader, active: boolean) =>
    currentReader.update(current => active ? reader : current === reader ? null : current);
  const loc = props.store.location;
  const workspace = computed(() => loc().workspace);
  const readRepository = computed(() => {
    if (guiding()) return null;
    const id = props.store.code()?.repositoryId ?? (workspace() === "pm" && workerRead()?.repositoryId === props.store.selectedRepoId() ? workerRead()!.repositoryId : null);
    return id !== null && props.store.repositories().some(row => row.repository_id === id) ? id : null;
  });
  const directionPage = signal<"board" | "features">("board");
  const setupWorkspace = computed(() => workspace() === "environment" || (workspace() === "tools" && toolTab(loc().item) !== "subagents"));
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
  cleanup(() => props.store.setCode(null));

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
  // The PM page has no whiteboard of its own. It asks the local service once which issue holds it.
  const board = signal<{ readonly repositoryId: string; readonly url: string } | null>(null);
  effect(() => {
    const id = selectedRepository()?.id, origin = props.origin;
    if (workspace() !== "pm" || id === undefined || !origin || untracked(board)?.repositoryId === id) return;
    const reading = new AbortController();
    void fetchDirection(origin, id, reading.signal).then((read) => {
      if (!reading.signal.aborted && read.state === "ok") board.set({ repositoryId: id, url: read.value.issue.url });
    });
    return () => reading.abort();
  });
  /** The titles of the selected project's work, from reads that the app makes anyway. */
  const workFacts = computed((): WorkFacts => {
    const id = selectedRepository()?.id;
    const known = board();
    const pulls = (props.store.devActivity()?.items ?? []).flatMap(({ repository_id, pull_request: pull }) =>
      repository_id === id && pull !== null ? [pull] : []);
    const facts = projectWorkFacts(props.threads.issueEvidence ?? [], pulls);
    return (result) => known !== null && known.repositoryId === id && result.key === githubWorkKey(known.url)
      ? { title: t("board.map.whiteboard"), board: true }
      : facts(result);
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
    if (workspace() !== "tools" || toolTab(loc().item) === "subagents" || !repo || !props.origin) { projectToolsLoader.reset(); return; }
    void projectToolsLoader.load(`${props.origin}:${repo.id}`);
  });

  // The entry of the whiteboard that the architecture map shows, for the repository that has it.
  const planned = signal<{ readonly repositoryId: string; readonly plan: EntryPlan } | null>(null);
  const driftHandoff = signal<{ readonly origin: string; readonly repositoryId: string; readonly text: string } | null>(null);
  effect(() => {
    const handoff = driftHandoff();
    if (handoff && (handoff.origin !== props.origin || handoff.repositoryId !== selectedRepository()?.id)) driftHandoff.set(null);
  });
  // One explicit Environment repair, pinned to the selected project and host.
  const repairState=signal<{id:string;state:"running"|"passed"|"unavailable";collectedAt:string|null}|null>(null);
  const repairHandoff=signal<{origin:string;repositoryId:string;hostEpoch:unknown;text:string;state:"queued"|"submitting"|"refused"}|null>(null);
  const repairRequests=new Map<string,{origin:string;repositoryId:string|null;hostEpoch:unknown;checkId:string;requestId:string}>();
  const repairScope=(scope:{origin:string;repositoryId:string|null;hostEpoch:unknown})=>props.origin===scope.origin&&
    (selectedRepository()?.id??null)===scope.repositoryId&&props.store.registryObservation()?.hostEpoch===scope.hostEpoch;
  effect(()=>{const waiting=repairHandoff();if(waiting&&!repairScope(waiting))repairHandoff.set(null);});
  const repairCheck=async(check:SetupCheck):Promise<boolean|{text:string;inspectOnly:boolean}>=>{
    if(!props.origin)return false;
    if(repairState()?.state==="running")return true;
    const scope={origin:props.origin,repositoryId:selectedRepository()?.id??null,hostEpoch:props.store.registryObservation()?.hostEpoch};
    const key=JSON.stringify([scope.origin,check.id]);
    let own=repairRequests.get(key);
    try{if(!own){own={...scope,checkId:check.id,requestId:OperatorHost.randomUuid()};repairRequests.set(key,own);}}catch{return false;}
    repairState.set({id:check.id,state:"running",collectedAt:null});
    const reply=await postDecodedWrite(SETUP_REPAIR_PATH,{check_id:check.id},raw=>decodeSetupRepairResult(raw,check.id),own.requestId);
    if(reply.state!=="ok"){
      // Transport or audit uncertainty retains the exact request ID. Never issue a new repair blindly.
      repairState.set({id:check.id,state:"unavailable",collectedAt:null});return true;
    }
    repairRequests.delete(key);
    if(!repairScope(own)){repairState.set(null);return true;}
    const value=reply.value;
    if(value.outcome==="verified"||value.outcome==="already_clear"){
      repairState.set({id:check.id,state:"passed",collectedAt:value.collected_at});props.onRefresh();return true;
    }
    const configured=own.repositoryId!==null&&await configuredPm(own.repositoryId);
    if(!repairScope(own)){repairState.set(null);return true;}
    repairState.set({id:check.id,state:"unavailable",collectedAt:value.collected_at});
    const text=setupRepairPmMessage(check,value);
    if(!own.repositoryId||!configured)return {text,inspectOnly:value.outcome==="prior_unknown"||value.outcome==="readback_unavailable"};
    repairHandoff.set({origin:own.origin,repositoryId:own.repositoryId,hostEpoch:own.hostEpoch,text,state:"queued"});
    props.store.openProjectPm(own.repositoryId);return true;
  };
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
      <If when={props.onboardingHost!==undefined}>
        <PmOnboarding store={props.store} host={props.onboardingHost!} home={props.home} onShown={guiding.set} onReady={id=>{guidedProject.set(id);props.store.openProjectPm(id);}}/>
      </If>
      <Each of={readRepository() === null ? [] : [readRepository()!]} key={repository => repository}>
        {repository => <ConversationWorkspace
          repositoryId={repository()}
          worker={workerRead}
          code={props.store.code()}
          layouts={layouts}
          writable={props.store.repositories().some(row => row.repository_id === repository())}
          onReader={onReader}
        />}
      </Each>

      <View class="flex-1 min-h-0" style={{ display: guiding() || props.store.code() ? "none" : "flex" }}>
        <If when={workspace() === "environment" && props.onRepairInstallation !== undefined &&
          setupLoader.data()?.status === "ready" && setupLoader.data()?.checks.some(check => check.id === "doctor.install-profile-retired") === true}>
          <View class="gap-2 p-4">
            <Text class="text-sm text-foreground">{t("desktop.repairBody")}</Text>
            <Button testID="environment-clean-repair" size="sm" onPress={() => props.onRepairInstallation?.()}>
              {t("desktop.repairInstallation")}
            </Button>
          </View>
        </If>
        <If when={workspace() === "home"}>
          <HomePage
            view={props.home}
            repositories={props.store.repositories()}
            origin={props.origin}
            onAddProject={openFolder === null ? undefined : () => void openFolder.pick()}
            onNavigate={props.store.navigate}
            start={homeMoment(loc().item)}
            onOpenProject={(id, at) => at === null ? props.store.openProjectPm(id) : props.store.navigate(replayLocation({ repository_id: id, at }))}
          />
        </If>

        <If when={openFolder !== null}><OpenRepositoryDialog flow={openFolder!} /></If>

        <If when={workspace() === "board"}>
          <BoardPage
            locationItem={loc().item}
            repositories={props.store.repositories()}
            selectedRepoId={props.store.selectedRepoId()}
            origin={props.origin}
            refreshTick={props.store.refreshTick()}
            questions={props.questions}
            home={props.home}
            onFactoryLiveActive={props.onFactoryLiveActive}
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
            onRepairCheck={repairCheck} repairState={repairState()}
          />}
        </Each>

        <If when={workspace() === "tools"}>
          <ToolsPage
            origin={props.origin}
            refreshGeneration={props.store.refreshTick()}
            snapshot={setupLoader.data()}
            loading={setupPending()}
            failedReason={setupFailedReason()}
            refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
            repository={selectedRepository()}
            projectDeclarations={!projectToolsLoader.error() ? selectedProjectTools(projectToolsLoader.data(), props.origin, selectedRepository()?.id ?? null) : null}
            projectLoading={projectToolsLoader.refreshing()}
            active={props.store.code()===null}
            launchDeveloperAction={async (repositoryId,action)=>{
              const origin=props.origin;
              if(!origin||selectedRepository()?.id!==repositoryId||props.store.code()!==null)return false;
              const reply=await openDeveloperToolShell(repositoryId,action);
              if(!reply?.threadId||props.origin!==origin||selectedRepository()?.id!==repositoryId||workspace()!=="tools"||props.store.code()!==null)return false;
              openedShell?.set({repositoryId,threadId:reply.threadId});
              props.store.setCode({repositoryId,binding:null});
              return true;
            }}
            removeMcp={async target => {
              const result = await removeMcpDeclaration(target);
              props.onRefresh();
              return result;
            }}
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
              const matchedHandoff = () => {
                const handoff = driftHandoff();
                return handoff?.origin === pm.origin && handoff.repositoryId === pm.repositoryId ? handoff : null;
              };
              const useHandoff = () => {
                const handoff = matchedHandoff();
                if (handoff && props.origin === pm.origin && selectedRepository()?.id === pm.repositoryId && pm.chat.offerDraft(handoff.text)) driftHandoff.set(null);
              };
              effect(()=>{
                const repair=repairHandoff();
                if(!repair||repair.state!=="queued"||repair.origin!==pm.origin||repair.repositoryId!==pm.repositoryId||!repairScope(repair)||workspace()!=="pm"||pm.chat.unread()||pm.chat.view()===null||pm.chat.busy()||pm.chat.pending()!==null)return;
                let cancelled=false;
                void Promise.resolve().then(()=>{
                  if(cancelled||repairHandoff()!==repair||!repairScope(repair)||workspace()!=="pm"||pm.chat.unread()||pm.chat.view()===null||pm.chat.busy()||pm.chat.pending()!==null)return;
                  const submitting={...repair,state:"submitting" as const};
                  repairHandoff.set(submitting);
                  void pm.chat.sendRepair(repair.text).then(sent=>{
                    if(repairHandoff()!==submitting||!repairScope(submitting))return;
                    if(sent||pm.chat.pending()!==null)repairHandoff.set(null);
                    else repairHandoff.set({...submitting,state:"refused"});
                  });
                });
                return ()=>{cancelled=true;};
              });
              // One attempted prefill after the explicit navigation. Existing drafts/quotes stay untouched.
              useHandoff();
              return <>
                <If when={workspace()==="pm"}>
                  <ProjectPmPage
                    shown={props.store.code() === null}
                    codeRepositoryId={props.store.code()?.repositoryId ?? null}
                    onWorkerRead={onWorkerRead}
                    threads={{
                      repositoryId: pm.repositoryId, facts: props.threads, activity: props.store.devActivity(), questions: props.questions,
                      chat: currentReader()?.repositoryId === pm.repositoryId ? currentReader()!.chat : null,
                      onCode: props.store.setCode,
                      onQuote: (who,text) => pm.chat.setDraft([pm.chat.draft(), `> ${who}: ${opening(text,200)}`].filter(Boolean).join("\n\n")),
                      onOpenPage: item => props.store.navigate({workspace:"pages",module:null,item}),
                    }}
                    conversation={toggle => <>
                      <If when={matchedHandoff()}>
                        <View class="gap-2" testID="architecture-pm-draft-pending">
                          <Text class="text-sm text-muted-foreground">{t("architecture.steward.draftPending")}</Text>
                          <Button onPress={useHandoff}>{t("architecture.steward.useDraft")}</Button>
                          <Button variant="outline" onPress={() => driftHandoff.set(null)}>{t("architecture.steward.dismissDraft")}</Button>
                        </View>
                      </If>
                      <If when={repairHandoff()?.repositoryId===pm.repositoryId}>
                        <Card size="sm" class="gap-2" testID="pm-repair-waiting">
                          <Text class="text-sm text-muted-foreground">{t(repairHandoff()?.state==="refused"?"pm.repair.refused":"pm.repair.waiting")}</Text>
                          <If when={repairHandoff()?.state==="refused"}>
                            <Button testID="pm-repair-retry" size="sm" onPress={()=>{const current=repairHandoff();if(current?.state==="refused")repairHandoff.set({...current,state:"queued"});}}>{t("pm.repair.retry")}</Button>
                          </If>
                          <Button size="sm" variant="ghost" disabled={repairHandoff()?.state==="submitting"} onPress={()=>repairHandoff.set(null)}>{t("pm.repair.cancel")}</Button>
                        </Card>
                      </If>
                      <If when={guidedProject()===pm.repositoryId&&!pm.chat.unread()&&pm.chat.view()!==null}>
                        <Card size="sm" class="flex-row flex-wrap items-center gap-3">
                          <PixelArt name="boss" />
                          <Text class="flex-1 min-w-40 text-sm text-foreground">{t("pm.onboard.promptHint")}</Text>
                          <Button testID="pm-onboard-start" size="sm" disabled={pm.chat.busy()||pm.chat.pending()!==null||pm.chat.draft().trim()!==""||pm.chat.quotes().length!==0}
                            onPress={()=>{if(pm.chat.offerDraft(t("pm.onboard.prompt"))){clearPmOnboardingCheckpoint();guidedProject.set(null);}}}>{t("pm.onboard.start")}</Button>
                          <Button variant="ghost" size="sm" onPress={()=>{clearPmOnboardingCheckpoint();guidedProject.set(null);}}>{t("pm.onboard.later")}</Button>
                        </Card>
                      </If>
                      <PmChatPanel chat={pm.chat} board={null} tree={null} selected={null} facts={workFacts()} actions={toggle}/>
                    </>}
                  />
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
                      facts={workFacts()}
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
            onAskPm={input => {
              if (props.origin !== input.origin || selectedRepository()?.id !== input.repositoryId || workspace() !== "architecture") return;
              driftHandoff.set({ origin: input.origin, repositoryId: input.repositoryId,
                text: `Investigate architecture drift ${input.findingId} at observed packet ${input.packetDigest}. Recheck this exact finding using read_architecture_drift; if still current, propose the minimal evidence-backed fix and ordinary issue/worktree plan. Do not dispatch work until I approve the proposal. The observation is not permission to bypass review.` });
              props.store.navigate({ workspace: "pm", module: null, item: null });
            }}
            onBoard={() => props.store.navigate({ workspace: "whiteboard", module: null, item: plan()?.id ?? null })}
          />
        </If>
      </View>
    </View>
  );
}
