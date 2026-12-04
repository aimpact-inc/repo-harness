import { computed, Scroll, Text, View } from "nsh";
import type { OperatorStore } from "../api/client";
import { workspaceFragment, WORKSPACES } from "../api/location";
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

/**
 * Phase 2 native workspace frame wired to live Protocol 4 host connection,
 * repository registry, and dev-activity state. Phase 3 replaces each workspace
 * route with its dedicated full feature implementation under `app/features/`.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const loc = props.store.location;
  const activeRepo = computed(() => {
    const id = props.store.selectedRepoId();
    return props.store.repositories().find((r) => r.repository_id === id) ?? null;
  });

  return (
    <Scroll testID="workspace-host" class="flex-1 bg-background" contentClass="p-6 gap-4 max-w-5xl">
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
                body="Register a repository via rh repositories register or use the Board view once Phase 3 lands."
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
              {() => {
                const activity = props.store.devActivity();
                if (!activity) return t("freshness.loading");
                return `${activity.attention.length} attention items · status ${activity.status}`;
              }}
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
              icon="board"
              label="Board"
              onPress={() => props.store.navigate({ workspace: "board", module: null, item: "office" })}
            />
          </View>
        </View>
        <View class="rounded-md bg-recessed p-3">
          <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
            {`route=#${workspaceFragment(loc())} workspace=${loc().workspace}`}
          </Text>
        </View>
      </RhCard>
    </Scroll>
  );
}
