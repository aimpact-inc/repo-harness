import { signal, Text, View } from "nsh";
import { StatCards } from "dev-ui";
import { WorkerTile } from "../../components/WorkerTile";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card, CardHeader, CardTitle, Separator, type BadgeVariant } from "../../ui";
import type { HomeFreshness, HomeRepository, HomeRepositoryState, HomeStat, HomeView, HomeWait } from "./home-view";

export interface HomeOverviewActions {
  readonly onOpenChat?: () => void;
  readonly onOpenRepository?: (id: string) => void;
  /**
   * An ordinary question answered on its row. The service still decides whether the card may answer it:
   * the row says answered only after this resolves `true`. Without it, the choices cannot be pressed.
   */
  readonly onAnswer?: (waitId: string, choiceId: string) => boolean | Promise<boolean>;
  /** A question without choices, or a review: open it where it lives. */
  readonly onOpenWait?: (waitId: string) => void;
  /** An authorization: open the orchestrator pane, where the owner types the words. */
  readonly onOpenPane?: (waitId: string) => void;
}

const STAT_LABEL: Readonly<Record<HomeStat["id"], OperatorMessageKey>> = {
  waits: "console.stat.waits",
  busy: "console.stat.busy",
  seats: "console.stat.seats",
  merged: "console.stat.merged",
  stuck: "console.stat.stuck",
};

const WAIT_LABEL: Readonly<Record<HomeWait["kind"], OperatorMessageKey>> = {
  question: "console.wait.question",
  authorization: "console.wait.authorization",
  review: "console.wait.review",
};

const WAIT_BADGE: Readonly<Record<HomeWait["kind"], BadgeVariant>> = {
  question: "info",
  authorization: "warning",
  review: "secondary",
};

const STATE_BADGE: Readonly<Record<HomeRepositoryState, BadgeVariant>> = {
  waits: "warning",
  running: "success",
  active: "secondary",
  stuck: "danger",
  idle: "ghost",
  stale: "outline",
  unobserved: "outline",
  unknown: "outline",
};

const FRESHNESS_LABEL: Readonly<Record<Exclude<HomeFreshness, "fresh">, OperatorMessageKey>> = {
  stale: "console.repo.stale",
  unobserved: "console.repo.unobserved",
};

export function repositoryStateLabel(repo: Pick<HomeRepository, "state" | "count">): string {
  const count = repo.count ?? 0;
  switch (repo.state) {
    case "waits": return t("console.repo.waits", { count });
    case "running": return t("console.repo.running", { count });
    case "active": return t("console.repo.active", { count });
    case "unobserved": return t("console.repo.unobserved");
    case "stuck": return t("console.repo.stuck", { count });
    case "stale": return t("console.repo.stale");
    case "unknown": return t("console.repo.unknown");
    default: return t("console.repo.idle");
  }
}

interface AnswerState {
  /** The answer the service accepted for this question, if any. */
  readonly confirmed: (waitId: string) => string | null;
  readonly pending: (waitId: string) => boolean;
  readonly pick: (waitId: string, choiceId: string, label: string) => void;
  readonly live: boolean;
}

function WaitRow(props: { readonly wait: HomeWait; readonly actions: HomeOverviewActions; readonly answers: AnswerState }) {
  const wait = props.wait;
  const action = () => {
    if (wait.kind === "authorization") {
      return (
        <Button size="sm" testID={`home-wait-pane-${wait.id}`} onPress={() => props.actions.onOpenPane?.(wait.id)}>
          {t("console.wait.openPane")}
        </Button>
      );
    }
    if (wait.kind === "review" || !wait.choices.length) {
      return (
        <Button size="sm" variant="outline" onPress={() => props.actions.onOpenWait?.(wait.id)}>
          {t(wait.kind === "review" ? "console.wait.openReview" : "console.wait.answer")}
        </Button>
      );
    }
    const answer = () => wait.answer ?? props.answers.confirmed(wait.id);
    return (
      <If when={answer() === null} else={
        <Text testID={`home-wait-answer-${wait.id}`} class="text-sm text-success-text">
          {t("console.wait.answered", { choice: answer() ?? "" })}
        </Text>
      }>
        <View class="flex-row flex-wrap gap-2">
          <Each of={wait.choices} key={choice => choice.id}>
            {choice => (
              <Button
                size="sm" variant="outline" testID={`home-wait-choice-${wait.id}-${choice().id}`}
                disabled={!props.answers.live || props.answers.pending(wait.id)}
                onPress={() => props.answers.pick(wait.id, choice().id, choice().label)}
              >
                {choice().label}
              </Button>
            )}
          </Each>
        </View>
      </If>
    );
  };
  return (
    <View testID={`home-wait-${wait.id}`} class="gap-2">
      <Separator />
      <View class="flex-row flex-wrap items-center gap-3">
        <Badge variant={WAIT_BADGE[wait.kind]}>{t(WAIT_LABEL[wait.kind])}</Badge>
        <If when={wait.freshness !== "fresh"}>
          <Badge variant="outline">{t(FRESHNESS_LABEL[wait.freshness === "stale" ? "stale" : "unobserved"])}</Badge>
        </If>
        <View class="flex-1 min-w-60 gap-1">
          <Text class="text-sm font-medium text-strong">{wait.title}</Text>
          <Text class="text-xs text-muted-foreground">
            {wait.kind === "authorization" ? `${wait.context} · ${wait.words}` : wait.context}
          </Text>
        </View>
        {action()}
      </View>
    </View>
  );
}

function RepositoryCard(props: { readonly repo: HomeRepository; readonly onOpen: (id: string) => void }) {
  const repo = props.repo;
  return (
    <Card size="sm" class="flex-1 min-w-72 gap-2" testID={`home-repo-${repo.id}`}>
      <CardHeader action={<Badge variant={STATE_BADGE[repo.state]}>{repositoryStateLabel(repo)}</Badge>}>
        <CardTitle>{repo.name}</CardTitle>
      </CardHeader>
      <If when={repo.doing}>{doing => <Text class="text-sm text-foreground">{doing()}</Text>}</If>
      <If when={repo.observed}>{observed => (
        <Text class="text-xs text-muted-foreground">{t("console.repo.observed", { time: observed() })}</Text>
      )}</If>
      <View class="flex-row items-center flex-wrap gap-2">
        <View class="flex-1 flex-row items-center gap-1">
          <Each of={repo.workers} key={worker => worker.id}>
            {worker => <WorkerTile family={worker().family} label={worker().label} running={worker().running} />}
          </Each>
        </View>
        <If when={repo.progress}>{progress => <Text class="text-xs font-mono text-muted-foreground">{progress()}</Text>}</If>
        <Button size="sm" variant="ghost" accessibilityLabel={t("console.repo.open", { name: repo.name })}
          onPress={() => props.onOpen(repo.id)}>
          {t("nav.board")}
        </Button>
      </View>
    </Card>
  );
}

/** The status sentence. An unknown count is said as unknown, never as zero. */
export function homeSummary(view: Pick<HomeView, "waiting" | "running">): string {
  const { waiting, running } = view;
  if (waiting === null) return t("console.home.summaryUnknown");
  if (running === null) return t("console.home.summaryWaitsOnly", { waits: waiting });
  return t("console.home.summary", { waits: waiting, running });
}

/** Home across all repositories (V3). It draws only what the model holds. */
export function HomeOverview(props: { readonly view: HomeView } & HomeOverviewActions) {
  const view = () => props.view;
  // Accepted answers live here, keyed by question, so a row rebuilt from a new model keeps them.
  const confirmed = signal<ReadonlyMap<string, string>>(new Map());
  const pending = signal<ReadonlySet<string>>(new Set());
  const answers: AnswerState = {
    confirmed: (id) => confirmed().get(id) ?? null,
    pending: (id) => pending().has(id),
    live: props.onAnswer !== undefined,
    pick: (id, choiceId, label) => {
      const send = props.onAnswer;
      if (!send || pending().has(id)) return;
      pending.update(set => new Set([...set, id]));
      void Promise.resolve()
        .then(() => send(id, choiceId))
        .catch(() => false)
        .then((accepted) => {
          pending.update(set => new Set([...set].filter(key => key !== id)));
          if (accepted) confirmed.update(map => new Map([...map, [id, label]]));
        });
    },
  };
  const stats = () => view().stats.map(stat => ({
    id: stat.id,
    label: t(STAT_LABEL[stat.id]),
    ...(stat.detail === null ? {} : { detail: stat.detail }),
    value: stat.value === null ? t("console.stat.unknown") : String(stat.value),
    values: [],
  }));
  return (
    <View testID="home-overview" class="gap-5">
      <View class="flex-row items-center gap-4">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-xs font-medium text-muted-foreground">
            {[t("console.home.scope"), view().updated ? t("console.home.updated", { time: view().updated ?? "" }) : null]
              .filter(Boolean).join(" · ")}
          </Text>
          <Text role="header" class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {homeSummary(view())}
          </Text>
        </View>
        <Button testID="home-open-chat" onPress={() => props.onOpenChat?.()}>{t("console.home.openChat")}</Button>
      </View>
      <StatCards stats={stats()} />
      <View class="flex-row flex-wrap gap-4 items-start">
        <Card size="sm" class="flex-1 min-w-96 gap-2" testID="home-waits">
          <CardTitle>{t("console.waits.title")}</CardTitle>
          <If when={view().waits.length} else={
            <Text class="text-sm text-muted-foreground">
              {t(view().waiting === 0 ? "console.waits.empty" : "console.waits.unknown")}
            </Text>
          }>
            <Each of={view().waits} key={wait => wait.id}>
              {wait => <WaitRow wait={wait()} actions={props} answers={answers} />}
            </Each>
          </If>
        </Card>
        <View class="flex-1 min-w-64 gap-4">
          <If when={view().nextCheck}>{next => (
            <Card size="sm" class="gap-1" testID="home-next-check">
              <CardTitle>{t("console.next.title")}</CardTitle>
              <Text class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>{next().at}</Text>
              <If when={next().cadence}>{cadence => <Text class="text-xs text-muted-foreground">{cadence()}</Text>}</If>
              <If when={next().plan}>{plan => <Text class="text-sm text-foreground">{plan()}</Text>}</If>
            </Card>
          )}</If>
          <If when={view().merges.length}>
            <Card size="sm" class="gap-2" testID="home-merges">
              <CardTitle>{t("console.merges.title")}</CardTitle>
              <Each of={view().merges.slice(0, 4)} key={merge => merge.id}>
                {merge => (
                  <View class="flex-row items-center gap-2">
                    <Text class="text-xs font-mono text-muted-foreground">{`#${merge().pr}`}</Text>
                    <Text class="flex-1 text-sm text-foreground line-clamp-1">
                      {merge().title ? `${merge().repository} · ${merge().title}` : merge().repository}
                    </Text>
                    <If when={merge().at}>{at => <Text class="text-xs text-muted-foreground">{at()}</Text>}</If>
                  </View>
                )}
              </Each>
            </Card>
          </If>
        </View>
      </View>
      <View class="gap-3">
        <Text role="header" class="text-base font-semibold text-strong">{t("console.repos.title")}</Text>
        <View class="flex-row flex-wrap gap-3">
          <Each of={view().repositories} key={repo => repo.id}>
            {repo => <RepositoryCard repo={repo()} onOpen={(id) => props.onOpenRepository?.(id)} />}
          </Each>
        </View>
      </View>
    </View>
  );
}
