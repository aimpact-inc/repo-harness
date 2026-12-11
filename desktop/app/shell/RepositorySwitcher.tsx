import { computed, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2, DevActivitySourceHealth } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { ageWords, registeredLabel, repositoryById } from "../api/reads";
import { t, type OperatorMessageKey } from "../i18n";
import {
  Badge,
  Button,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  Popover,
  Separator,
} from "../ui";
import { CommandLine } from "../components/CommandLine";
import { StatusMark, type StatusTone } from "../components/StatusMark";

const SOURCE_TONE: Readonly<Record<DevActivitySourceHealth["status"], StatusTone>> = {
  ok: "success",
  stale: "warning",
  unavailable: "destructive",
  not_configured: "muted",
};

/**
 * The remote line of one registered repository. The registry and Dev Activity reads succeed or fail independently,
 * so a repository without a Dev Activity record has an unknown remote: the line then tells that the read is in
 * progress, that it failed, or that the last collection did not include the repository. Only a record with
 * `github === null` states that the repository has no GitHub remote.
 */
export type RemoteLine =
  | { readonly kind: "remote"; readonly github: string }
  | { readonly kind: "message"; readonly key: OperatorMessageKey };

export function remoteLine(
  devActivity: DevActivitySnapshotV2 | null,
  devActivityError: string | null,
  repositoryId: string,
): RemoteLine {
  if (devActivity === null) {
    return {
      kind: "message",
      key: devActivityError === null ? "repositories.remote.loading" : "repositories.remote.unavailable",
    };
  }
  const record = repositoryById(devActivity, repositoryId);
  if (record === null) return { kind: "message", key: "repositories.remote.notCollected" };
  return record.github === null
    ? { kind: "message", key: "repositories.noRemote" }
    : { kind: "remote", github: record.github };
}

export interface RepositorySwitcherProps {
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly selectedRepoId: string | null;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly onSelect: (repoId: string) => void;
  readonly onNewProject: () => void;
  readonly now?: number;
}

/**
 * The console's one repository switch, in the title bar. Each row shows the
 * repository's GitHub remote (see `remoteLine`) and the health and age of its Dev Activity sources.
 */
export function RepositorySwitcher(props: RepositorySwitcherProps) {
  const open = signal(false);
  const now = () => props.now ?? Date.now();
  const selectedLabel = computed(() => {
    const id = props.selectedRepoId;
    return id !== null && props.repositories.some((repo) => repo.repository_id === id)
      ? registeredLabel(props.repositories, id)
      : null;
  });

  return (
    <Popover
      testID="header-repo-popover"
      placement="bottom"
      align="start"
      class="w-96"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      trigger={
        <Button
          testID="header-repo-switcher"
          variant="ghost"
          size="sm"
          accessibilityLabel={t("switch.current")}
        >
          <Icon name="folder-git-2" class="text-muted-foreground" />
          {selectedLabel() ?? t("repository.select")}
          <Icon name="chevron-down" class="size-3.5 text-muted-foreground" />
        </Button>
      }
    >
      <If
        when={props.repositories.length > 0}
        else={
          <View class="gap-2">
            <Text class="text-sm font-medium text-strong">{t("board.noRepositories.title")}</Text>
            <Text class="text-xs text-muted-foreground">{t("board.noRepositories.body")}</Text>
            <CommandLine command="rh init --dry-run" />
          </View>
        }
      >
        <View class="gap-0.5">
          <Each of={props.repositories} key={(repo) => repo.repository_id}>
            {(repo) => {
              const id = () => repo().repository_id;
              const collected = () =>
                props.devActivity ? repositoryById(props.devActivity, id()) : null;
              const remote = () => remoteLine(props.devActivity, props.devActivityError, id());
              const remoteText = () => {
                const line = remote();
                return line.kind === "remote" ? line.github : t(line.key);
              };
              const observed = () =>
                collected()
                  ?.sources.map((s) => s.observed_at)
                  .filter((at): at is string => at !== null)
                  .sort()[0] ?? null;
              return (
                <Item
                  size="sm"
                  testID={`repo-option-${id()}`}
                  selected={id() === props.selectedRepoId}
                  onPress={() => {
                    props.onSelect(id());
                    open.set(false);
                  }}
                >
                  <ItemContent class="gap-0.5">
                    <ItemTitle wrap>{registeredLabel(props.repositories, id())}</ItemTitle>
                    <ItemDescription wrap class={remote().kind === "remote" ? "font-mono text-xs" : "text-xs"}>
                      {remoteText()}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <View class="flex-row flex-wrap items-center justify-end gap-2">
                      <If when={repo().access_mode === "read_only"}>
                        <Badge variant="secondary">{t("repo.accessMode.read_only")}</Badge>
                      </If>
                      <Each of={collected()?.sources ?? []} key={(s) => s.kind}>
                        {(src) => (
                          <View class="flex-row items-center gap-1">
                            <StatusMark tone={SOURCE_TONE[src().status]} />
                            <Text class="text-xs text-foreground">{t(`source.kind.${src().kind}`)}</Text>
                          </View>
                        )}
                      </Each>
                      <If when={observed()}>
                        {(at) => (
                          <Text class="font-mono text-xs text-muted-foreground">{ageWords(at(), now())}</Text>
                        )}
                      </If>
                    </View>
                  </ItemActions>
                </Item>
              );
            }}
          </Each>
        </View>
      </If>
      <Separator class="my-1" />
      <Button
        testID="header-new-project"
        variant="ghost"
        size="sm"
        class="self-start"
        onPress={() => {
          open.set(false);
          props.onNewProject();
        }}
      >
        <Icon name="plus" class="text-muted-foreground" />
        {t("newProject.open")}
      </Button>
    </Popover>
  );
}
