import { computed, Scroll, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2, DevActivitySourceHealth } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import {
  ageWords,
  openPullRequests,
  registeredLabel,
  repositoryById,
  worktreeCount,
} from "../../api/reads";
import type { WorkspaceLocation } from "../../api/location";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Badge,
  Button,
  Card,
  Collapsible,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { Mascot } from "../../components/Mascot";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { DocumentationLanguageControl } from "./LanguageControls";

const FIRST_ROWS = 6;

const SOURCE_TONE: Readonly<Record<DevActivitySourceHealth["status"], StatusTone>> = {
  ok: "success",
  stale: "warning",
  unavailable: "destructive",
  not_configured: "muted",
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
      <View class="flex-row items-center justify-between gap-3">
        <Text role="header" class="flex-1 text-base font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.repositories")}
        </Text>
        <Badge variant="secondary">{String(props.repositories.length)}</Badge>
      </View>

      <If when={props.error}>
        <Text class="text-sm text-warning-text">{t("freshness.repositories.refreshFailed")}</Text>
      </If>

      <If
        when={props.repositories.length > 0 || props.staleCount > 0}
        else={
          <View class="gap-3">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Icon name="folder-git-2" class="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle>{t("board.noRepositories.title")}</EmptyTitle>
                <EmptyDescription>{t("board.noRepositories.body")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
            <View class="w-full max-w-md self-center">
              <CommandLine command="rh init --dry-run" />
            </View>
          </View>
        }
      >
        <Card size="xs" class="gap-0">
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
                <View class="gap-2 py-1">
                  <View class="flex-row flex-wrap items-center justify-between gap-3">
                    <Item
                      size="sm"
                      testID={`repo-open-${id()}`}
                      onPress={() =>
                        props.onSelectRepo(id(), {
                          workspace: "board",
                          module: null,
                          item: `office/${id()}`,
                        })
                      }
                      class="flex-1 min-w-0"
                    >
                      <ItemMedia variant="icon">
                        <Text class="text-base font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                          {repo().display_name.slice(0, 1).toUpperCase()}
                        </Text>
                      </ItemMedia>
                      <ItemContent class="gap-0.5">
                        <ItemTitle wrap>{registeredLabel(props.repositories, id())}</ItemTitle>
                        <ItemDescription wrap class="font-mono text-xs">
                          {collected()?.github ?? t("repositories.noRemote")}
                        </ItemDescription>
                      </ItemContent>
                    </Item>

                    <View class="flex-row flex-wrap items-center gap-3 shrink-0 pr-4">
                      <If
                        when={collected()}
                        else={
                          <Text class="text-xs text-muted-foreground">
                            {t("repositories.notCollected")}
                          </Text>
                        }
                      >
                        {(col) => (
                          <View class="flex-row flex-wrap items-center gap-2.5">
                            <Each of={col().sources} key={(s) => s.kind}>
                              {(src) => (
                                <View class="flex-row items-center gap-1">
                                  <StatusMark tone={SOURCE_TONE[src().status]} />
                                  <Text class="text-xs text-foreground">
                                    {t(`source.kind.${src().kind}`)}
                                  </Text>
                                </View>
                              )}
                            </Each>
                            <If when={props.devActivity}>
                              {(snap) => (
                                <View class="flex-row items-center gap-2">
                                  <Text class="text-xs text-muted-foreground">
                                    {t("repositories.worktrees", { count: worktreeCount(snap().items, id()) })}
                                  </Text>
                                  <Text class="text-xs text-muted-foreground">
                                    {t("repositories.openPulls", { count: openPullRequests(snap().items, id()) })}
                                  </Text>
                                </View>
                              )}
                            </If>
                          </View>
                        )}
                      </If>

                      <Badge variant={repo().access_mode === "read_only" ? "secondary" : "outline"}>
                        {t(`repo.accessMode.${repo().access_mode}`)}
                      </Badge>

                      <If when={observed()}>
                        {(at) => (
                          <Text class="text-xs text-muted-foreground">
                            {ageWords(at(), now())}
                          </Text>
                        )}
                      </If>
                    </View>
                  </View>

                  <View class="flex-row flex-wrap items-center gap-1.5 pl-12">
                    {(["board", "worktrees", "docs", "architecture", "tests", "rules"] as const).map((ws) => (
                      <Button
                        size="sm"
                        variant="ghost"
                        onPress={() =>
                          props.onSelectRepo(id(), {
                            workspace: ws,
                            module: null,
                            item: ws === "board" ? `office/${id()}` : null,
                          })
                        }
                      >
                        {t(`nav.${ws}`)}
                      </Button>
                    ))}
                  </View>

                  <View class="pl-14 pb-2">
                    <DocumentationLanguageControl
                      origin={props.origin}
                      repositoryId={id()}
                      refreshTick={props.refreshTick}
                    />
                  </View>
                  <ItemSeparator />
                </View>
              );
            }}
          </Each>

          <If when={hiddenCount() > 0}>
            <Button
              variant="ghost"
              size="sm"
              class="self-start my-1"
              expanded={expanded()}
              onPress={() => expanded.set(!expanded())}
            >
              {expanded()
                ? t("repositories.fewer", { count: FIRST_ROWS })
                : t("repositories.more", { count: hiddenCount() })}
            </Button>
          </If>

          <If when={props.staleCount > 0}>
            <Collapsible
              open={staleOpen()}
              class="gap-2"
              trigger={
                <Item
                  size="sm"
                  variant="muted"
                  expanded={staleOpen()}
                  onPress={() => staleOpen.set(!staleOpen())}
                >
                  <ItemMedia>
                    <Mascot name="buddy-sleep" size={32} />
                  </ItemMedia>
                  <ItemContent class="gap-0.5">
                    <ItemTitle>{t("repositories.stale", { count: props.staleCount })}</ItemTitle>
                    <ItemDescription class="text-xs">{t("repositories.staleReason")}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Icon name={staleOpen() ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
                  </ItemActions>
                </Item>
              }
            >
              <View class="gap-2 pl-14 pr-4 pb-2">
                <Text class="text-xs text-muted-foreground">{t("repositories.staleBody")}</Text>
                <CommandLine command="rh fleet prune" />
                <Text class="text-sm text-danger-text">{t("repositories.staleApply")}</Text>
                <CommandLine command="rh fleet prune --apply --expected-revision <digest>" />
              </View>
            </Collapsible>
          </If>
        </Card>
      </If>
    </Scroll>
  );
}
