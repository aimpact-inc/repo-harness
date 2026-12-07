import { computed, effect, signal, View } from "nsh";
import type { OperatorStore } from "../api/client";
import {
  RULES_LEDGER_ITEM,
  rulesCandidateId,
} from "../api/location";
import { createSnapshotLoader } from "../api/observation";
import { AntigravityAcpPage } from "../features/antigravity-acp/AntigravityAcpPage";
import { ArchitectureWorkspace } from "../features/architecture/ArchitectureWorkspace";
import { BoardPage } from "../features/board/BoardPage";
import { BotsPage } from "../features/bots/BotsPage";
import { CliPage } from "../features/cli/CliPage";
import { DocsPage } from "../features/docs/DocsPage";
import { HomePage } from "../features/home/HomePage";
import { RepositoriesPage } from "../features/repositories/RepositoriesPage";
import { RulesPage } from "../features/rules/RulesPage";
import { AgentsPage, HooksPage, SkillsPage } from "../features/setup/SetupPages";
import { fetchSetupSnapshot } from "../features/setup/setup-api";
import { SystemPage } from "../features/system/SystemPage";
import { TestsPage } from "../features/tests/TestsPage";
import { ToolsPage } from "../features/tools/ToolsPage";
import { WorktreesPage } from "../features/worktrees/WorktreesPage";
import { fetchWorktrees } from "../features/worktrees/worktrees-api";

export interface WorkspaceHostProps {
  readonly store: OperatorStore;
  readonly origin: string | null;
  readonly version: string | null;
  readonly onChooseEditor: () => void;
  readonly onRefresh: () => void;
}

/**
 * Primary workspace router inside the native NSH shell.
 * Routes all 16 operator workspaces to native NSH components.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const loc = props.store.location;
  const workspace = computed(() => loc().workspace);
  const worktreeReloadTick = signal(0);

  const worktreesLoader = createSnapshotLoader((sig) => fetchWorktrees(props.origin!, sig));
  const setupLoader = createSnapshotLoader((sig) => fetchSetupSnapshot(props.origin!, sig));

  effect(() => {
    const o = props.origin;
    const ws = workspace();
    const tick = props.store.refreshTick() + worktreeReloadTick();
    if (!o) {
      worktreesLoader.reset();
      return;
    }
    if (ws === "home" || ws === "worktrees") {
      void worktreesLoader.load(`${o}:${tick}`);
    }
  });

  effect(() => {
    const o = props.origin;
    const ws = workspace();
    const tick = props.store.refreshTick();
    if (!o) {
      setupLoader.reset();
      return;
    }
    if (ws === "agents" || ws === "skills" || ws === "hooks" || ws === "board") {
      void setupLoader.load(`${o}:${tick}`);
    }
  });

  const setupFailedReason = computed(() => {
    const d = setupLoader.data();
    if (d && d.status === "unavailable" && d.reason !== "collection_pending" && d.reason !== null) {
      return d.reason;
    }
    if (setupLoader.state() === "error") return "unreachable";
    return null;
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
          devActivity={props.store.devActivity()}
          devActivityError={props.store.devActivityError()}
          worktrees={worktreesLoader.data()}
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
          setupSnapshot={setupLoader.data()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          onSelectRepo={(id) => props.store.selectRepo(id)}
          onOpen={props.store.navigate}
        />
      </If>

      <If when={workspace() === "repositories"}>
        <RepositoriesPage
          repositories={props.store.repositories()}
          staleCount={props.store.staleRegistrations()}
          devActivity={props.store.devActivity()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          error={props.store.repositoriesError()}
          onSelectRepo={(repoId, destination) => {
            props.store.selectRepo(repoId);
            if (destination) props.store.navigate(destination);
          }}
        />
      </If>

      <If when={workspace() === "worktrees"}>
        <WorktreesPage
          snapshot={worktreesLoader.data()}
          loading={worktreesLoader.state() === "loading"}
          unreachable={worktreesLoader.state() === "error"}
          refreshFailed={worktreesLoader.data() !== null && worktreesLoader.error() !== null}
          origin={props.origin}
          onReload={() => worktreeReloadTick.update((n) => n + 1)}
        />
      </If>

      <If when={workspace() === "agents"}>
        <AgentsPage
          snapshot={setupLoader.data()}
          loading={setupPending()}
          failedReason={setupFailedReason()}
          refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          onOpen={props.store.navigate}
        />
      </If>

      <If when={workspace() === "antigravity-acp"}>
        <AntigravityAcpPage
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
        />
      </If>

      <If when={workspace() === "skills"}>
        <SkillsPage
          snapshot={setupLoader.data()}
          loading={setupPending()}
          failedReason={setupFailedReason()}
          refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
          onOpenTool={(id) =>
            props.store.navigate({ workspace: "tools", module: null, item: id })
          }
        />
      </If>

      <If when={workspace() === "hooks"}>
        <HooksPage
          snapshot={setupLoader.data()}
          loading={setupPending()}
          failedReason={setupFailedReason()}
          refreshFailed={setupLoader.data() !== null && setupLoader.error() !== null}
        />
      </If>

      <If when={workspace() === "cli"}>
        <CliPage
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          onOpenTool={(id) =>
            props.store.navigate({ workspace: "tools", module: null, item: id })
          }
        />
      </If>

      <If when={workspace() === "bots"}>
        <BotsPage
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
        />
      </If>

      <If when={workspace() === "tests"}>
        <TestsPage
          repositoryId={props.store.selectedRepoId()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
        />
      </If>

      <If when={workspace() === "rules"}>
        <RulesPage
          repositoryId={props.store.selectedRepoId()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
          segment={loc().item === RULES_LEDGER_ITEM ? "ledger" : "candidates"}
          candidateId={rulesCandidateId(loc().item)}
          onOpen={props.store.navigate}
        />
      </If>

      <If when={workspace() === "system"}>
        <SystemPage
          devActivity={props.store.devActivity()}
          origin={props.origin}
          version={props.version}
          refreshTick={props.store.refreshTick()}
        />
      </If>

      <If when={workspace() === "tools"}>
        <ToolsPage
          toolId={loc().item}
          onOpen={(id) => props.store.navigate({ workspace: "tools", module: null, item: id })}
          onClose={() => props.store.navigate({ workspace: "tools", module: null, item: null })}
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
