import { effect, signal, Text, View } from "nsh";
import { PROJECT_USERS, type ProjectProfileState, type ProjectUsers } from "@rh/core/workflow/project-profile";
import { fetchProjectProfile, writeProjectProfile } from "../../api/reads";
import { SegmentedButtons } from "../../components/SegmentedButtons";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Badge, Card, CardHeader, CardTitle } from "../../ui";

export interface ProjectProfileControlProps {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly repositoryLabel: string;
  readonly refreshTick: number;
  readonly initialProfile?: ProjectProfileState;
}

/**
 * Who uses the product of the repository that the title bar's switch selects.
 * Only the user knows it, so an absent answer selects no button. A press saves;
 * a press on the saved value confirms it again and moves its date to today.
 */
export function ProjectProfileControl(props: ProjectProfileControlProps) {
  const state = signal<ProjectProfileState | null>(props.initialProfile ?? null);
  const saving = signal(false);
  const failure = signal<{ readonly title: OperatorMessageKey; readonly text: string } | null>(null);
  let shownRepositoryId = props.repositoryId;
  /** Each save and repository switch makes the answer of an earlier read stale. */
  let revision = 0;

  const refuse = (
    title: OperatorMessageKey,
    error: { readonly code: string; readonly message: string; readonly nextAction: string | null },
  ) => failure.set({ title, text: `${error.code}: ${error.message}${error.nextAction ? ` — ${error.nextAction}` : ""}` });

  const load = async (origin: string, repositoryId: string) => {
    const started = revision;
    const answer = await fetchProjectProfile(origin, repositoryId);
    if (started !== revision) return;
    if (!answer.ok) return refuse("projectProfile.readFailed", answer);
    state.set(answer.data);
    failure.set(null);
  };

  effect(() => {
    const origin = props.origin;
    const id = props.repositoryId;
    const _tick = props.refreshTick;
    if (id !== shownRepositoryId) {
      shownRepositoryId = id;
      revision += 1;
      state.set(null);
      saving.set(false);
      failure.set(null);
    }
    if (origin && props.initialProfile === undefined) void load(origin, id);
  });

  const choose = async (users: ProjectUsers) => {
    if (state() === null || saving()) return;
    saving.set(true);
    failure.set(null);
    revision += 1;
    const started = revision;
    const answer = await writeProjectProfile(props.repositoryId, users);
    if (started !== revision) return;
    saving.set(false);
    if (answer.ok) state.set(answer.data);
    else refuse("settings.refused.title", answer);
  };

  const saved = () => {
    const current = state();
    return current?.status === "set" ? current : null;
  };
  const invalid = () => {
    const current = state();
    return current?.status === "invalid" ? current.reason : null;
  };

  return (
    <Card testID="project-profile-card" size="sm">
      <CardHeader class="flex-row items-center justify-between gap-3">
        <View class="flex-1 min-w-0">
          <CardTitle>{t("projectProfile.title")}</CardTitle>
        </View>
        <Badge variant="outline">{props.repositoryLabel}</Badge>
      </CardHeader>
      <View class="flex-row flex-wrap items-center gap-3">
        <SegmentedButtons
          testID="project-profile"
          accessibilityLabel={t("projectProfile.title")}
          options={PROJECT_USERS.map((users) => ({ value: users, label: t(`projectProfile.users.${users}`) }))}
          value={saved()?.profile.users ?? null}
          disabled={state() === null || saving()}
          onPick={(users) => {
            if (users !== null) void choose(users);
          }}
        />
        <If when={state()?.status === "unset"}>
          <Badge variant="secondary" class="self-center">{t("language.option.unset")}</Badge>
        </If>
        <If when={saved()?.due}>
          <Badge variant="warning" class="self-center">{t("projectProfile.due")}</Badge>
        </If>
      </View>
      <If when={saved()}>
        {(current) => (
          <Text class="text-sm text-muted-foreground">
            {`${t(`projectProfile.rule.${current().profile.users}`)} ${t("projectProfile.confirmed", { date: current().profile.confirmed_on })}`}
          </Text>
        )}
      </If>
      <If when={invalid()}>
        {(reason) => (
          <Alert variant="warning">
            <AlertTitle>{t("projectProfile.invalid")}</AlertTitle>
            <AlertDescription>{reason()}</AlertDescription>
          </Alert>
        )}
      </If>
      <If when={failure()}>
        {(shown) => (
          <Alert variant="destructive" live>
            <AlertTitle>{t(shown().title)}</AlertTitle>
            <AlertDescription>{shown().text}</AlertDescription>
          </Alert>
        )}
      </If>
    </Card>
  );
}
