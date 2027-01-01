import { computed, signal, Text, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { registeredLabel } from "../api/reads";
import type { HomeRepository, HomeRepositoryState } from "../features/home/home-view";
import { t, type OperatorMessageKey } from "../i18n";
import {
  Input,
  ScrollArea,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarSeparator,
  Tooltip,
} from "../ui";

/** With more repositories than this, a search field takes the place of the heading. */
const SEARCH_FROM = 9;

/** A repository without a report has no words on its row: Home names it one time. */
export const REPOSITORY_STATE: Partial<Record<HomeRepositoryState, { readonly key: OperatorMessageKey; readonly class: string }>> = {
  waits: { key: "console.repo.waits", class: "font-medium text-warning-text" },
  stuck: { key: "console.repo.stuck", class: "font-medium text-danger-text" },
  running: { key: "console.repo.running", class: "text-muted-foreground" },
  active: { key: "header.repository.active", class: "text-muted-foreground" },
  idle: { key: "console.repo.idle", class: "text-muted-foreground" },
  stale: { key: "console.repo.stale", class: "text-muted-foreground" },
};

interface RepositoryRow {
  readonly id: string;
  readonly name: string;
  readonly waits: boolean;
  readonly state: { readonly text: string; readonly class: string } | null;
}

/** The registered repositories with their state in words, in the registry order. */
export function repositoryRows(
  repositories: readonly OperatorRepositoryV1[],
  reported: readonly HomeRepository[],
): readonly RepositoryRow[] {
  const states = new Map(reported.map((repo) => [repo.id, repo]));
  return repositories.map((repo) => {
    const report = states.get(repo.repository_id);
    const words = report && REPOSITORY_STATE[report.state];
    return {
      id: repo.repository_id,
      name: registeredLabel(repositories, repo.repository_id),
      waits: report?.state === "waits",
      state: words ? { text: t(words.key, { count: report.count ?? 0 }), class: words.class } : null,
    };
  });
}

export function RepositoryOption(props: {
  readonly row: RepositoryRow;
  readonly shown: boolean;
  readonly testID: string;
  readonly onOpen: (id: string) => void;
}) {
  return (
    <Tooltip content={props.row.name} placement="right">
      <SidebarMenuButton
        testID={props.testID}
        size="sm"
        isActive={props.shown}
        accessibilityLabel={[props.row.name, props.row.state?.text].filter(Boolean).join(", ")}
        onPress={() => props.onOpen(props.row.id)}
      >
        <Text class="flex-1 min-w-0 line-clamp-1 text-sm text-sidebar-foreground">{props.row.name}</Text>
        <If when={props.row.state}>
          {(state) => <Text class={`shrink-0 text-xs ${state().class}`}>{state().text}</Text>}
        </If>
      </SidebarMenuButton>
    </Tooltip>
  );
}

export interface RepositoryListProps {
  readonly repositories: readonly OperatorRepositoryV1[];
  /** The repositories that the Home read reported. */
  readonly reported: readonly HomeRepository[];
  /** The repository in the title bar. */
  readonly shown: string | null;
  readonly onOpen: (id: string) => void;
  /** Picks a folder on this computer and registers it. */
  readonly onOpenFolder: () => void;
  readonly onNewProject: () => void;
}

/** The repositories of the title bar's switch. The ones that wait on the owner come first; the others keep the registry order. */
export function RepositoryList(props: RepositoryListProps) {
  const query = signal("");
  const rows = computed(() => {
    const all = repositoryRows(props.repositories, props.reported);
    return [...all.filter((row) => row.waits), ...all.filter((row) => !row.waits)];
  });
  const searchable = () => props.repositories.length >= SEARCH_FROM;
  const matches = computed(() => {
    const wanted = searchable() ? query().trim().toLocaleLowerCase() : "";
    return rows().filter((row) => row.name.toLocaleLowerCase().includes(wanted));
  });

  return (
    <View class="gap-1">
      <If
        when={searchable()}
        else={<SidebarGroupLabel>{t("header.repositories")}</SidebarGroupLabel>}
      >
        <Input
          testID="repository-search"
          autoFocus
          autoCorrect={false}
          size="sm"
          placeholder={t("header.repositories.search")}
          accessibilityLabel={t("header.repositories.search")}
          value={query()}
          onChange={(e) => query.set(e.value)}
          onSubmit={() => {
            const first = matches()[0];
            if (first) props.onOpen(first.id);
          }}
        />
      </If>
      <ScrollArea testID="repository-list" class="max-h-96">
        <SidebarMenu>
          <Each of={matches()} key={(row) => row.id}>
            {(row) => (
              <RepositoryOption row={row()} shown={props.shown === row().id} testID={`repository-option-${row().id}`}
                onOpen={props.onOpen} />
            )}
          </Each>
        </SidebarMenu>
        <If when={props.repositories.length > 0 && matches().length === 0}>
          <Text class="px-2 py-2 text-xs text-muted-foreground">{t("header.repositories.none")}</Text>
        </If>
      </ScrollArea>
      <SidebarSeparator />
      <SidebarMenu>
        <SidebarMenuButton testID="repository-open-folder" size="sm" icon="folder-open" onPress={props.onOpenFolder}>
          <Text class="flex-1 text-sm text-sidebar-foreground">{t("openRepository.open")}</Text>
        </SidebarMenuButton>
        <SidebarMenuButton testID="repository-new-project" size="sm" icon="plus" onPress={props.onNewProject}>
          <Text class="flex-1 text-sm text-sidebar-foreground">{t("newProject.open")}</Text>
        </SidebarMenuButton>
      </SidebarMenu>
    </View>
  );
}
