import { computed, effect, Scroll, signal, Text, View } from "nsh";
import type { OperatorStore } from "../api/client";
import { workspaceFragment, WORKSPACES } from "../api/location";
import { createSnapshotLoader } from "../api/observation";
import { HomePage } from "../features/home/HomePage";
import { RepositoriesPage } from "../features/repositories/RepositoriesPage";
import { SystemPage } from "../features/system/SystemPage";
import { TestsPage } from "../features/tests/TestsPage";
import { ToolsPage } from "../features/tools/ToolsPage";
import { WorktreesPage } from "../features/worktrees/WorktreesPage";
import { fetchWorktrees } from "../features/worktrees/worktrees-api";
import { t, type OperatorMessageKey } from "../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../theme/fonts";
import {
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhKeyValue,
  RhSectionHeader,
} from "../ui";

const WORKSPACE_LABEL_KEY: Readonly<Record<(typeof WORKSPACES)[number]["id"], OperatorMessageKey>> = {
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

export interface WorkspaceHostProps {
  readonly store: OperatorStore;
  readonly origin: string | null;
  readonly version: string | null;
  readonly onChooseEditor: () => void;
  readonly onRefresh: () => void;
}

function RemainingWorkspaceFallback(props: WorkspaceHostProps) {
  const loc = props.store.location;
  const activeRepo = computed(() => {
    const id = props.store.selectedRepoId();
    return props.store.repositories().find((r) => r.repository_id === id) ?? null;
  });

  return (
    <Scroll testID="workspace-fallback" class="flex-1 bg-background" contentClass="p-6 gap-4 max-w-5xl">
      <RhSectionHeader
        title={t(WORKSPACE_LABEL_KEY[loc().workspace])}
        subtitle={`#${workspaceFragment(loc())}`}
        right={<RhBadge tone="accent" mono label={t("desktop.protocolBadge")} />}
      />

      <If when={props.store.repositoriesError()}>
        {(err) => (
          <RhErrorBanner
            title={t("rail.status.refreshFailed")}
            detail={err()}
            action={
              <RhButton
                size="sm"
                variant="outline"
                label={t("desktop.retry")}
                onPress={props.onRefresh}
              />
            }
          />
        )}
      </If>

      <View class="flex-row gap-4">
        <RhCard class="flex-1 gap-2">
          <Text class="text-[14px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            Host Connection
          </Text>
          <RhKeyValue label="Origin" mono value={props.origin ?? "—"} />
          <RhKeyValue label="CLI Version" mono value={props.version ?? "—"} />
          <RhKeyValue
            label={t("filter.repository")}
            mono
            value={String(props.store.repositories().length)}
          />
          <RhKeyValue
            label="Last Refresh"
            mono
            value={props.store.lastRefreshedAt() ?? "—"}
          />
        </RhCard>

        <RhCard class="flex-1 gap-2">
          <Text class="text-[14px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {t("switch.current")}
          </Text>
          <If
            when={activeRepo()}
            else={
              <RhEmptyState
                icon="repositories"
                title={t("switch.none")}
                body="Register a repository via rh repositories register."
              />
            }
          >
            {(repo) => (
              <View class="gap-1.5">
                <RhKeyValue label="Name" value={repo().display_name || repo().repository_id} />
                <RhKeyValue label="ID" mono value={repo().repository_id} />
                <RhKeyValue label="Access" mono value={repo().access_mode} />
              </View>
            )}
          </If>
        </RhCard>
      </View>

      <RhCard class="gap-3">
        <View class="flex-row items-center justify-between gap-3">
          <View class="gap-0.5">
            <Text class="text-[14px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
              Attention & Native Controls
            </Text>
            <Text class="text-[12px] text-muted-foreground">
              {props.store.devActivity()
                ? `${props.store.devActivity()!.attention.length} attention items · status ${props.store.devActivity()!.status}`
                : t("freshness.loading")}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <RhButton
              size="sm"
              variant="outline"
              icon="folder"
              label={t("menu.chooseEditor")}
              onPress={props.onChooseEditor}
            />
            <RhButton
              size="sm"
              variant="secondary"
              icon="refresh"
              label={t("status.refresh")}
              onPress={props.onRefresh}
            />
          </View>
        </View>
      </RhCard>
    </Scroll>
  );
}

/**
 * Primary workspace router inside the native NSH shell.
 * Batch 3A renders real native views for `home`, `repositories`, `worktrees`,
 * `tests`, `system`, and `tools`. Batches 3B & 3C progressively replace the
 * remaining 10 routes.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const loc = props.store.location;
  const workspace = computed(() => loc().workspace);
  const worktreeReloadTick = signal(0);

  const worktreesLoader = createSnapshotLoader((sig) => fetchWorktrees(props.origin!, sig));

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

  return (
    <View testID="workspace-host" class="flex-1 bg-background">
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

      <If when={workspace() === "tests"}>
        <TestsPage
          repositoryId={props.store.selectedRepoId()}
          origin={props.origin}
          refreshTick={props.store.refreshTick()}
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

      <If
        when={
          workspace() !== "home" &&
          workspace() !== "repositories" &&
          workspace() !== "worktrees" &&
          workspace() !== "tests" &&
          workspace() !== "system" &&
          workspace() !== "tools"
        }
      >
        <RemainingWorkspaceFallback
          store={props.store}
          origin={props.origin}
          version={props.version}
          onChooseEditor={props.onChooseEditor}
          onRefresh={props.onRefresh}
        />
      </If>
    </View>
  );
}
