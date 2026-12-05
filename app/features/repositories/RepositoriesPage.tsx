import { computed, Scroll, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type { DevActivitySnapshotV2, DevActivitySourceHealth } from "../../contracts/src/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "../../contracts/src/core/operator/repositories";
import {
  ageWords,
  openPullRequests,
  registeredLabel,
  repositoryById,
  worktreeCount,
} from "../../api/reads";
import type { WorkspaceLocation } from "../../api/location";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  Icon,
  Mascot,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhSectionHeader,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
import { DocumentationLanguageControl } from "./LanguageControls";

const FIRST_ROWS = 6;

const SOURCE_TONE: Readonly<Record<DevActivitySourceHealth["status"], SemanticTone>> = {
  ok: "ok",
  stale: "warning",
  unavailable: "danger",
  not_configured: "unknown",
};

export interface RepositoriesPageProps {
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly staleCount: number;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly error: string | null;
  readonly onSelectRepo: (repoId: string, destination?: WorkspaceLocation) => void;
}

export function RepositoriesPage(props: RepositoriesPageProps) {
  const expanded = signal(false);
  const staleOpen = signal(false);

  const shown = computed(() =>
    expanded() ? props.repositories : props.repositories.slice(0, FIRST_ROWS),
  );
  const hiddenCount = computed(() => Math.max(0, props.repositories.length - FIRST_ROWS));
  const now = () => Date.now();

  return (
    <Scroll testID="repositories-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <RhSectionHeader
        title={t("nav.repositories")}
        right={<RhBadge tone="neutral" mono label={String(props.repositories.length)} />}
      />

      <If when={props.error}>
        <Text class="text-[13px] text-warning-text">{t("freshness.repositories.refreshFailed")}</Text>
      </If>

      <If
        when={props.repositories.length > 0 || props.staleCount > 0}
        else={
          <View class="gap-3">
            <RhEmptyState
              icon="repositories"
              title={t("board.noRepositories.title")}
              body={t("board.noRepositories.body")}
            />
            <CommandLine command="rh init --dry-run" class="max-w-md self-center" />
          </View>
        }
      >
        <RhCard class="p-0 overflow-hidden gap-0">
          <Each of={shown()} key={(repo) => repo.repository_id}>
            {(repo) => {
              const id = () => repo().repository_id;
              const collected = () =>
                props.devActivity ? repositoryById(props.devActivity, id()) : null;
              const observed = () => {
                const c = collected();
                if (!c) return null;
                const times = c.sources
                  .map((s) => s.observed_at)
                  .filter((at): at is string => at !== null)
                  .sort();
                return times[0] ?? null;
              };

              return (
                <View class="px-4 py-3.5 gap-2">
                  <View class="flex-row flex-wrap items-center justify-between gap-3">
                    <Button
                      testID={`repo-open-${id()}`}
                      onPress={() =>
                        props.onSelectRepo(id(), {
                          workspace: "board",
                          module: null,
                          item: `office/${id()}`,
                        })
                      }
                      class="flex-row items-center gap-3 flex-1 min-w-0 hover:opacity-85"
                    >
                      <View class="w-8 h-8 rounded-md bg-recessed items-center justify-center shrink-0">
                        <Text class="text-[15px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                          {repo().display_name.slice(0, 1).toUpperCase()}
                        </Text>
                      </View>
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-[14px] font-medium text-strong">
                          {registeredLabel(props.repositories, id())}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {collected()?.github ?? t("repositories.noRemote")}
                        </Text>
                      </View>
                    </Button>

                    <View class="flex-row flex-wrap items-center gap-3 shrink-0">
                      <If
                        when={collected()}
                        else={
                          <Text class="text-[12px] text-muted-foreground">
                            {t("repositories.notCollected")}
                          </Text>
                        }
                      >
                        {(col) => (
                          <View class="flex-row flex-wrap items-center gap-2.5">
                            <Each of={col().sources} key={(s) => s.kind}>
                              {(src) => (
                                <View class="flex-row items-center gap-1">
                                  <RhStatusDot tone={SOURCE_TONE[src().status]} />
                                  <Text class="text-[11px] text-foreground">
                                    {t(`source.kind.${src().kind}`)}
                                  </Text>
                                </View>
                              )}
                            </Each>
                            <If when={props.devActivity}>
                              {(snap) => (
                                <View class="flex-row items-center gap-2">
                                  <Text class="text-[11px] text-muted-foreground">
                                    {t("repositories.worktrees", { count: worktreeCount(snap().items, id()) })}
                                  </Text>
                                  <Text class="text-[11px] text-muted-foreground">
                                    {t("repositories.openPulls", { count: openPullRequests(snap().items, id()) })}
                                  </Text>
                                </View>
                              )}
                            </If>
                          </View>
                        )}
                      </If>

                      <RhBadge
                        tone={repo().access_mode === "read_only" ? "neutral" : "accent"}
                        label={t(`repo.accessMode.${repo().access_mode}`)}
                      />

                      <If when={observed()}>
                        {(at) => (
                          <Text class="text-[11px] text-muted-foreground">
                            {ageWords(at(), now())}
                          </Text>
                        )}
                      </If>
                    </View>
                  </View>

                  <View class="flex-row flex-wrap items-center gap-1.5 pl-11">
                    {(["board", "worktrees", "docs", "architecture", "tests", "rules"] as const).map((ws) => (
                      <RhButton
                        size="sm"
                        variant="ghost"
                        label={t(`nav.${ws}`)}
                        onPress={() =>
                          props.onSelectRepo(id(), {
                            workspace: ws,
                            module: null,
                            item: ws === "board" ? `office/${id()}` : null,
                          })
                        }
                      />
                    ))}
                  </View>

                  <View class="pl-11">
                    <DocumentationLanguageControl
                      origin={props.origin}
                      repositoryId={id()}
                      refreshTick={props.refreshTick}
                    />
                  </View>
                </View>
              );
            }}
          </Each>

          <If when={hiddenCount() > 0}>
            <Button
              onPress={() => expanded.set(!expanded())}
              class="px-4 py-2.5 hover:bg-fill-hover"
            >
              <Text class="text-[12px] text-muted-foreground">
                {expanded()
                  ? t("repositories.fewer", { count: FIRST_ROWS })
                  : t("repositories.more", { count: hiddenCount() })}
              </Text>
            </Button>
          </If>

          <If when={props.staleCount > 0}>
            <View class="bg-recessed px-4 py-3 gap-2">
              <Button
                onPress={() => staleOpen.set(!staleOpen())}
                class="flex-row items-center justify-between gap-3"
              >
                <View class="flex-row items-center gap-3 flex-1 min-w-0">
                  <Mascot name="buddy-sleep" size={32} />
                  <View class="flex-1 min-w-0">
                    <Text class="text-[14px] font-medium text-strong">
                      {t("repositories.stale", { count: props.staleCount })}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("repositories.staleReason")}
                    </Text>
                  </View>
                </View>
                <Icon
                  name={staleOpen() ? "chevron-down" : "chevron-right"}
                  size={14}
                  color={token("muted-foreground")}
                />
              </Button>
              <If when={staleOpen()}>
                <View class="gap-2 pl-11">
                  <Text class="text-[12px] text-muted-foreground">{t("repositories.staleBody")}</Text>
                  <CommandLine command="rh fleet prune" />
                  <Text class="text-[13px] text-danger-text">{t("repositories.staleApply")}</Text>
                  <CommandLine command="rh fleet prune --apply --expected-revision <digest>" />
                </View>
              </If>
            </View>
          </If>
        </RhCard>
      </If>
    </Scroll>
  );
}
