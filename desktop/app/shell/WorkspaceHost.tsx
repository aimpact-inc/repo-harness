import { cleanup, computed, effect, View, type Signal } from "nsh";
import type { OperatorStore } from "../api/client";
import { createSnapshotLoader } from "../api/observation";
import { registeredLabel } from "../api/reads";
import { ArchitectureWorkspace } from "../features/architecture/ArchitectureWorkspace";
import { BoardPage } from "../features/board/BoardPage";
import { ConversationPage } from "../features/conversation/ConversationPage";
import { DocsPage } from "../features/docs/DocsPage";
import { EnvironmentPage } from "../features/environment/EnvironmentPage";
import { HomePage } from "../features/home/HomePage";
import { PagesPage } from "../features/pages/PagesPage";
import { fetchSetupSnapshot } from "../features/setup/setup-api";

export interface WorkspaceHostProps {
  readonly store: OperatorStore;
  readonly origin: string | null;
  readonly onChooseEditor: () => void;
  readonly onRefresh: () => void;
  readonly chatOpen: Signal<boolean>;
}

/**
 * Primary workspace router inside the native NSH shell.
 * Routes the operator workspaces to native NSH components. Home and
 * Environment share one setup snapshot read.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const loc = props.store.location;
  const workspace = computed(() => loc().workspace);
  const setupLoader = createSnapshotLoader((sig) => fetchSetupSnapshot(props.origin!, sig));

  effect(() => {
    const o = props.origin;
    const ws = workspace();
    const tick = props.store.refreshTick();
    if (!o) {
      setupLoader.reset();
      return;
    }
    if (ws === "environment" || ws === "home") {
      void setupLoader.load(`${o}:${tick}`);
    }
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

  const selectedRepository = computed(() => {
    const id = props.store.selectedRepoId();
    const repositories = props.store.repositories();
    return id !== null && repositories.some((repo) => repo.repository_id === id)
      ? { id, label: registeredLabel(repositories, id) }
      : null;
  });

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
      <If when={workspace() === "home"}>
        <HomePage
          repositories={props.store.repositoriesError() === null ? props.store.repositories() : null}
          devActivity={props.store.devActivity()}
          devActivityError={props.store.devActivityError()}
          setup={setupLoader.data()}
          setupLoading={setupPending()}
          setupFailedReason={setupFailedReason()}
          repositoryId={props.store.selectedRepoId()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          onNavigate={props.store.navigate}
        />
      </If>

      <If when={workspace() === "board"}>
        <BoardPage
          locationItem={loc().item}
          repositories={props.store.repositories()}
          selectedRepoId={props.store.selectedRepoId()}
          devActivity={props.store.devActivity()}
          devActivityError={props.store.devActivityError()}
          repositoriesError={props.store.repositoriesError()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          onOpen={props.store.navigate}
          onOpenConversation={props.store.openConversation}
        />
      </If>

      <If when={workspace() === "chat"}>
        <ConversationPage
          openedRepositoryId={props.store.conversationRepoId()}
          selection={selectedRepository()}
          onConnect={props.store.openConversation}
          onOpenPages={() => props.store.navigate({ workspace: "pages", module: null, item: null })}
        />
      </If>

      <If when={workspace() === "environment"}>
        <EnvironmentPage
          snapshot={setupLoader.data()}
          loading={setupPending()}
          failedReason={setupFailedReason()}
          refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
          repository={selectedRepository()}
          staleRegistrations={props.store.staleRegistrations()}
          chatOpen={props.chatOpen}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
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
          refreshGeneration={props.store.refreshTick()}
        />
      </If>
    </View>
  );
}
