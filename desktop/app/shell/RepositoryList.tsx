import { computed, signal, Text, View } from "nsh";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { registeredLabel } from "../api/reads";
import type { HomeRepository, HomeRepositoryState } from "../features/home/home-view";
import { t, type OperatorMessageKey } from "../i18n";
import {
  Button,
  Icon,
  Input,
  ScrollArea,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  Tooltip,
} from "../ui";
import { NewProjectDialog } from "./NewProjectDialog";

/** With more repositories than this, a search field takes the place of the heading. */
const SEARCH_FROM = 9;

/** A repository without a report has no words on its row: Home names it one time. */
const STATE: Partial<Record<HomeRepositoryState, { readonly key: OperatorMessageKey; readonly class: string }>> = {
  waits: { key: "console.repo.waits", class: "font-medium text-warning-text" },
  stuck: { key: "console.repo.stuck", class: "font-medium text-danger-text" },
  running: { key: "console.repo.running", class: "text-muted-foreground" },
  active: { key: "rail.repository.active", class: "text-muted-foreground" },
  idle: { key: "console.repo.idle", class: "text-muted-foreground" },
  stale: { key: "console.repo.stale", class: "text-muted-foreground" },
};

export interface RepositoryListProps {
  readonly repositories: readonly OperatorRepositoryV1[];
  /** The repositories that the Home read reported. */
  readonly reported: readonly HomeRepository[];
  /** The repository that the open page shows. */
  readonly shown: string | null;
  readonly onOpen: (id: string) => void;
}

/** The sidebar's repositories. The ones that wait on the owner come first; the others keep the registry order. */
export function RepositoryList(props: RepositoryListProps) {
  const query = signal("");
  const newProject = signal(false);
  const rows = computed(() => {
    const states = new Map(props.reported.map((repo) => [repo.id, repo]));
    const all = props.repositories.map((repo) => {
      const report = states.get(repo.repository_id);
      const words = report && STATE[report.state];
      return {
        id: repo.repository_id,
        name: registeredLabel(props.repositories, repo.repository_id),
        waits: report?.state === "waits",
        state: words ? { text: t(words.key, { count: report.count ?? 0 }), class: words.class } : null,
      };
    });
    return [...all.filter((row) => row.waits), ...all.filter((row) => !row.waits)];
  });
  const searchable = () => props.repositories.length >= SEARCH_FROM;
  const matches = computed(() => {
    const wanted = searchable() ? query().trim().toLocaleLowerCase() : "";
    return rows().filter((row) => row.name.toLocaleLowerCase().includes(wanted));
  });

  const add = () => (
    <Tooltip content={t("newProject.open")} placement="top">
      <Button
        testID="rail-new-project"
        variant="ghost"
        size="icon-sm"
        accessibilityLabel={t("newProject.open")}
        onPress={() => newProject.set(true)}
      >
        <Icon name="plus" class="text-muted-foreground" />
      </Button>
    </Tooltip>
  );

  return (
    <View class="flex-1 min-h-0 gap-1 px-2">
      <If
        when={searchable()}
        else={<SidebarGroupLabel action={add()}>{t("rail.repositories")}</SidebarGroupLabel>}
      >
        <View class="flex-row items-center gap-1 pl-1">
          <Input
            testID="rail-repository-search"
            autoCorrect={false}
            size="sm"
            class="flex-1 min-w-0"
            placeholder={t("rail.repositories.search")}
            accessibilityLabel={t("rail.repositories.search")}
            value={query()}
            onChange={(e) => query.set(e.value)}
            onSubmit={() => {
              const first = matches()[0];
              if (first) props.onOpen(first.id);
            }}
          />
          {add()}
        </View>
      </If>
      <ScrollArea testID="rail-repositories" class="flex-1 min-h-0" contentClass="pb-2">
        <SidebarMenu>
          <Each of={matches()} key={(row) => row.id}>
            {(row) => (
              <Tooltip content={row().name} placement="right">
                <SidebarMenuButton
                  testID={`rail-repository-${row().id}`}
                  size="sm"
                  isActive={props.shown === row().id}
                  accessibilityLabel={[row().name, row().state?.text].filter(Boolean).join(", ")}
                  onPress={() => props.onOpen(row().id)}
                >
                  <Text class="flex-1 min-w-0 line-clamp-1 text-sm text-sidebar-foreground">{row().name}</Text>
                  <If when={row().state}>
                    {(state) => <Text class={`shrink-0 text-xs ${state().class}`}>{state().text}</Text>}
                  </If>
                </SidebarMenuButton>
              </Tooltip>
            )}
          </Each>
        </SidebarMenu>
        <If when={props.repositories.length > 0 && matches().length === 0}>
          <Text class="px-2 py-2 text-xs text-muted-foreground">{t("rail.repositories.none")}</Text>
        </If>
      </ScrollArea>
      <NewProjectDialog open={newProject()} onOpenChange={(open) => newProject.set(open)} />
    </View>
  );
}
