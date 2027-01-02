import { computed, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { registeredLabel } from "../../api/reads";
import { t } from "../../i18n";
import { REPOSITORY_STATE } from "../../shell/RepositoryList";
import { Button, ChoiceCard, Icon, Input } from "../../ui";
import type { HomeRepository } from "../home/home-view";

/** The cards of the first look. The others are one press away. */
const FIRST_LOOK = 9;

/** A project keeps its tint, so a second look finds it again. The name beside it says which one it is. */
const TILES = [
  { box: "bg-info-tint", ink: "text-info-text" },
  { box: "bg-success-tint", ink: "text-success-text" },
  { box: "bg-rh-accent-tint", ink: "text-brand-text" },
  { box: "bg-secondary", ink: "text-secondary-foreground" },
] as const;
const tile = (id: string) => TILES[[...id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % TILES.length]!;

/** The open project, then the last active ones. A project without a known activity keeps its registry place after them. */
export function byActivity(
  repositories: readonly OperatorRepositoryV1[],
  activity: DevActivitySnapshotV2 | null,
  open: string | null,
): readonly OperatorRepositoryV1[] {
  const last = new Map<string, string>();
  for (const item of activity?.items ?? []) {
    const at = item.pull_request?.updated_at;
    if (at !== undefined && at > (last.get(item.repository_id) ?? "")) last.set(item.repository_id, at);
  }
  const at = (row: OperatorRepositoryV1) => last.get(row.repository_id) ?? "";
  const isOpen = (row: OperatorRepositoryV1) => Number(row.repository_id === open);
  return [...repositories].sort((a, b) => isOpen(b) - isOpen(a) || at(b).localeCompare(at(a)));
}

/** Which project to talk about: the recent ones as cards, then all of them with a search. */
export function PmProjectPicker(props: {
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly activity: DevActivitySnapshotV2 | null;
  readonly reported: readonly HomeRepository[];
  /** The project that the title bar names. */
  readonly open: string | null;
  readonly disabled: boolean;
  readonly onPick: (id: string) => void;
  readonly onOpenFolder: () => void;
  readonly onNewProject: () => void;
}) {
  const all = signal(false);
  const query = signal("");
  const label = (id: string) => registeredLabel(props.repositories, id);
  const rows = computed(() => {
    const sorted = byActivity(props.repositories, props.activity, props.open);
    if (!all()) return sorted.slice(0, FIRST_LOOK);
    const wanted = query().trim().toLocaleLowerCase();
    return sorted.filter((row) => label(row.repository_id).toLocaleLowerCase().includes(wanted));
  });
  const words = (id: string) => {
    const report = props.reported.find((row) => row.id === id);
    const state = report && report.state !== "idle" && report.state !== "stale" ? REPOSITORY_STATE[report.state] : undefined;
    if (state) return { text: t(state.key, { count: report!.count ?? 0 }), class: state.class };
    return id === props.open ? { text: t("pm.onboard.open"), class: "text-muted-foreground" } : null;
  };
  const none = () => props.repositories.length === 0;

  return (
    <View class="w-full items-center gap-6">
      <If when={all()}>
        <View class="w-72">
          <Input
            testID="pm-onboard-search"
            autoFocus
            autoCorrect={false}
            placeholder={t("header.repositories.search")}
            accessibilityLabel={t("header.repositories.search")}
            value={query()}
            onChange={(e) => query.set(e.value)}
            onSubmit={() => {
              const first = rows()[0];
              if (first) props.onPick(first.repository_id);
            }}
          />
        </View>
      </If>
      <If when={!none()}>
        <View testID="pm-onboard-projects" class="w-full grid grid-cols-3 gap-3">
          <Each of={rows()} key={(row) => row.repository_id}>
            {(row) => {
              const name = () => label(row().repository_id);
              const state = () => words(row().repository_id);
              const look = () => tile(row().repository_id);
              return (
                <ChoiceCard
                  testID={`pm-onboard-project-${row().repository_id}`}
                  class="h-16 flex-row items-center gap-3 px-3"
                  disabled={props.disabled}
                  accessibilityLabel={[name(), state()?.text].filter(Boolean).join(", ")}
                  onPress={() => props.onPick(row().repository_id)}
                >
                  <View class={`size-9 shrink-0 items-center justify-center rounded-md ${look().box}`}>
                    <Text class={`text-base font-semibold ${look().ink}`}>{[...name()][0]?.toLocaleUpperCase() ?? ""}</Text>
                  </View>
                  <View class="flex-1 min-w-0">
                    <Text class="line-clamp-1 text-sm font-medium text-strong">{name()}</Text>
                    <If when={state()}>
                      {(known) => <Text class={`line-clamp-1 text-xs ${known().class}`}>{known().text}</Text>}
                    </If>
                  </View>
                </ChoiceCard>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={all() && rows().length === 0}>
        <Text class="text-sm text-muted-foreground">{t("header.repositories.none")}</Text>
      </If>
      <View class="flex-row flex-wrap items-center justify-center gap-2">
        <If when={!all() && props.repositories.length > FIRST_LOOK}>
          <Button testID="pm-onboard-all-projects" size="sm" variant="ghost" onPress={() => all.set(true)}>
            <Icon name="search" />{t("pm.onboard.allProjects", { count: props.repositories.length })}
          </Button>
        </If>
        <Button testID="pm-onboard-open-folder" size={none() ? "lg" : "sm"} variant={none() ? "default" : "ghost"} disabled={props.disabled} onPress={() => props.onOpenFolder()}>
          <Icon name="folder-open" />{t("openRepository.title")}
        </Button>
        <Button testID="pm-onboard-create-project" size={none() ? "lg" : "sm"} variant={none() ? "outline" : "ghost"} disabled={props.disabled} onPress={() => props.onNewProject()}>
          <Icon name="plus" />{t("newProject.title")}
        </Button>
      </View>
    </View>
  );
}
