import { signal, Text, View, type ViewRef } from "nsh";
import { CommandLine } from "../../components/CommandLine";
import { StatTile } from "../../components/StatTile";
import { WorkerTile } from "../../components/WorkerTile";
import { t, type OperatorMessageKey } from "../../i18n";
import { PageHeader } from "../../components/PageHeader";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Card, CardHeader, CardTitle, Separator, Spinner, type BadgeVariant } from "../../ui";
import type { HomeFreshness, HomeGap, HomeRepository, HomeRepositoryState, HomeStat, HomeView, HomeWait } from "./home-view";

/** `choice` is the answer that the service recorded. It can be an earlier one. */
export type HomeAnswer =
  | { readonly state: "answered"; readonly choice: string }
  | { readonly state: "open"; readonly reason: string };

export interface HomeOverviewActions {
  readonly onOpenChat: () => void;
  readonly onOpenReplay?: () => void;
  readonly onOpenRepository: (id: string) => void;
  /** Where the active seats are drawn. */
  readonly onOpenSeats: () => void;
  /** An ordinary question answered on its row. The service still decides: the row says answered only when it did. */
  readonly onAnswer: (wait: HomeWait, choiceId: string) => Promise<HomeAnswer>;
  /** A question without choices, or a review: open it where it lives. */
  readonly onOpenWait: (wait: HomeWait) => void;
  /** An authorization: open the orchestrator pane, where the owner types the words. Resolves why it did not open. */
  readonly onOpenPane: (wait: HomeWait) => Promise<string | null>;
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

/** What the presses on the waits led to, by wait, so a row built from a newer model keeps it. */
interface WaitPresses {
  readonly pending: (id: string) => boolean;
  /** The answer the service recorded for this question, if any. */
  readonly answered: (id: string) => string | null;
  /** Why the last press on this wait did not do its job. */
  readonly problem: (id: string) => string | null;
  readonly answer: (wait: HomeWait, choiceId: string) => void;
  readonly openPane: (wait: HomeWait) => void;
}

function createWaitPresses(actions: HomeOverviewActions): WaitPresses {
  const pending = signal<ReadonlySet<string>>(new Set());
  const answered = signal<ReadonlyMap<string, string>>(new Map());
  const problems = signal<ReadonlyMap<string, string>>(new Map());
  const press = async (id: string, run: () => Promise<string | null>) => {
    if (pending().has(id)) return;
    pending.update(set => new Set([...set, id]));
    problems.update(map => new Map([...map].filter(([key]) => key !== id)));
    const problem = await run();
    pending.update(set => new Set([...set].filter(key => key !== id)));
    if (problem !== null) problems.update(map => new Map([...map, [id, problem]]));
  };
  return {
    pending: id => pending().has(id),
    answered: id => answered().get(id) ?? null,
    problem: id => problems().get(id) ?? null,
    answer: (wait, choiceId) => void press(wait.id, async () => {
      const result = await actions.onAnswer(wait, choiceId);
      if (result.state === "open") return result.reason;
      answered.update(map => new Map([...map, [wait.id, result.choice]]));
      return null;
    }),
    openPane: wait => void press(wait.id, () => actions.onOpenPane(wait)),
  };
}

function WaitRow(props: { readonly wait: HomeWait; readonly actions: HomeOverviewActions; readonly presses: WaitPresses }) {
  const id = () => props.wait.id;
  const question = () => (props.wait.kind === "question" ? props.wait : null);
  const answer = () => question()?.answer ?? props.presses.answered(id());
  const choices = () => question()?.choices ?? [];
  return (
    <View testID={`home-wait-${id()}`} class="gap-3">
      <Separator />
      <View class="flex-row flex-wrap items-center gap-3">
        <View class="flex-1 min-w-60 gap-1.5">
          <Text class="text-sm font-medium text-strong">{props.wait.title}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <Badge variant={WAIT_BADGE[props.wait.kind]}>{t(WAIT_LABEL[props.wait.kind])}</Badge>
            <If when={props.wait.freshness !== "fresh"}>
              <Badge variant="outline">
                {t(FRESHNESS_LABEL[props.wait.freshness === "stale" ? "stale" : "unobserved"])}
              </Badge>
            </If>
            <Text class="shrink text-xs text-muted-foreground">
              {[props.wait.context, props.wait.age].filter(Boolean).join(" · ")}
            </Text>
          </View>
          <If when={props.wait.kind === "authorization" ? props.wait.words : null}>
            {words => <Text class="text-sm text-foreground">{words()}</Text>}
          </If>
          <If when={props.presses.problem(id())}>
            {problem => (
              <Text testID={`home-wait-problem-${id()}`} role="alert" class="text-sm text-danger-text">{problem()}</Text>
            )}
          </If>
        </View>
        <If when={props.wait.kind === "authorization"}>
          <Button size="sm" testID={`home-wait-pane-${id()}`} loading={props.presses.pending(id())}
            onPress={() => props.presses.openPane(props.wait)}>
            {t("console.wait.openPane")}
          </Button>
        </If>
        <If when={answer()}>
          {choice => (
            <Text testID={`home-wait-answer-${id()}`} class="text-sm text-success-text">
              {t("console.wait.answered", { choice: choice() })}
            </Text>
          )}
        </If>
        <If when={answer() === null && choices().length > 0}>
          <View class="flex-row flex-wrap gap-2">
            <Each of={choices()} key={choice => choice.id}>
              {choice => (
                <Button
                  size="sm" variant="outline" testID={`home-wait-choice-${id()}-${choice().id}`}
                  disabled={props.presses.pending(id())}
                  onPress={() => props.presses.answer(props.wait, choice().id)}
                >
                  {choice().label}
                </Button>
              )}
            </Each>
          </View>
        </If>
        <If when={props.wait.kind !== "authorization" && answer() === null && choices().length === 0}>
          <Button size="sm" variant="outline" testID={`home-wait-open-${id()}`}
            onPress={() => props.actions.onOpenWait(props.wait)}>
            {t(props.wait.kind === "review" ? "console.wait.openReview" : "console.wait.answer")}
          </Button>
        </If>
      </View>
    </View>
  );
}

function RepositoryCard(props: { readonly repo: HomeRepository; readonly onOpen: (id: string) => void }) {
  return (
    <Card size="sm" class="gap-2" testID={`home-repo-${props.repo.id}`}>
      <CardHeader action={<Badge variant={STATE_BADGE[props.repo.state]}>{repositoryStateLabel(props.repo)}</Badge>}>
        <CardTitle>{props.repo.name}</CardTitle>
      </CardHeader>
      <If when={props.repo.doing}>{doing => <Text class="text-sm text-foreground line-clamp-2">{doing()}</Text>}</If>
      <If when={props.repo.observed}>{observed => (
        <Text class="text-xs text-muted-foreground">{t("console.repo.observed", { time: observed() })}</Text>
      )}</If>
      <View class="mt-auto flex-row items-center gap-2">
        <View class="flex-1 flex-row flex-wrap items-center gap-1">
          <Each of={props.repo.workers} key={worker => worker.id}>
            {worker => <WorkerTile family={worker().family} label={worker().label} running={worker().running} />}
          </Each>
          <If when={props.repo.progress}>
            {progress => <Text class="text-xs text-muted-foreground">{t("console.repo.plan", { progress: progress() })}</Text>}
          </If>
        </View>
        <Button size="sm" variant="ghost" testID={`home-repo-open-${props.repo.id}`}
          accessibilityLabel={t("console.repo.open", { name: props.repo.name })}
          onPress={() => props.onOpen(props.repo.id)}>
          {t("nav.board")}
        </Button>
      </View>
    </Card>
  );
}

/** The status sentence. An unknown count is said as unknown, never as zero. */
export function homeSummary(view: Pick<HomeView, "waiting" | "running" | "waits" | "gap">): string {
  const { waiting, running, waits, gap } = view;
  if (gap !== null) return t(gap.kind === "loading" ? "home.loading" : "home.unread");
  if (waiting === null) return waits.length ? t("home.known", { count: waits.length }) : t("console.home.summaryUnknown");
  if (running === null) return t("console.home.summaryWaitsOnly", { waits: waiting });
  return t("console.home.summary", { waits: waiting, running });
}

function Problem(props: { readonly problem: Extract<HomeGap, { kind: "problem" }> }) {
  return (
    <Alert variant="warning" live>
      <AlertTitle>{props.problem.title}</AlertTitle>
      <AlertDescription>{props.problem.body}</AlertDescription>
      <If when={props.problem.command}>{command => <View class="pt-2"><CommandLine command={command()} /></View>}</If>
    </Alert>
  );
}

/** Tracks as wide as the page: every card of a row has one width, and a short last row keeps it. */
const CARDS = { gridTemplateColumns: "repeat(auto-fill, minmax(18rem, 1fr))" } as const;
const TILES = { gridTemplateColumns: "repeat(auto-fit, minmax(10rem, 1fr))" } as const;

/** Home across all repositories (V3). It draws only what the model holds. */
export function HomeOverview(props: { readonly view: HomeView } & HomeOverviewActions) {
  const presses = createWaitPresses(props);
  let waitsCard: ViewRef | undefined;
  let mergesCard: ViewRef | undefined;
  const problem = () => (props.view.gap?.kind === "problem" ? props.view.gap : null);
  const loading = () => props.view.gap?.kind === "loading";
  const scope = () => {
    const reported = props.view.repositories.length;
    const total = reported + props.view.unreported.length;
    return props.view.gap === null && reported < total
      ? t("home.coverage", { reported, total }) : t("console.home.scope");
  };
  /** A number opens its list. A number without a list is text. */
  const opens = (id: HomeStat["id"]): (() => void) | undefined => {
    if (id === "seats" || id === "busy") return () => props.onOpenSeats();
    if (id === "waits") return () => waitsCard?.reveal();
    return id === "merged" && props.view.merges.length ? () => mergesCard?.reveal() : undefined;
  };
  return (
    <View testID="home-overview" class="gap-5">
      <PageHeader
        title={homeSummary(props.view)}
        titleID="home-summary"
        subtitle={[scope(), props.view.updated ? t("console.home.updated", { time: props.view.updated }) : null]
          .filter(Boolean).join(" · ")}
        subtitleID="home-scope"
        actions={<View class="flex-row flex-wrap gap-2">
          <Button testID="home-open-chat" size="sm" onPress={() => props.onOpenChat()}>{t("console.home.openChat")}</Button>
          <If when={props.onOpenReplay !== undefined}>
            <Button testID="home-open-replay" size="sm" variant="outline" onPress={() => props.onOpenReplay?.()}>{t("home.replay.today")}</Button>
          </If>
        </View>}
      />
      <View class="grid gap-3" style={TILES}>
        <Each of={props.view.stats} key={stat => stat.id}>
          {stat => (
            <StatTile
              testID={`home-stat-${stat().id}`} label={t(STAT_LABEL[stat().id])} detail={stat().detail}
              value={stat().value === null ? t("console.stat.unknown") : String(stat().value)}
              onPress={opens(stat().id)}
            />
          )}
        </Each>
      </View>
      <View class="flex-row flex-wrap gap-4 items-start">
        <View ref={waitsCard} class="min-w-96" style={{ flex: "2 1 0" }}>
          <If when={problem()} else={
            <Card size="sm" class="gap-3" testID="home-waits">
              <CardTitle>{t("console.waits.title")}</CardTitle>
              <If when={loading()}><Spinner label={t("home.loading")} /></If>
              <If when={!loading() && !props.view.waits.length}>
                <Text class="text-sm text-muted-foreground">
                  {t(props.view.waiting === 0 ? "console.waits.empty" : "console.waits.unknown")}
                </Text>
              </If>
              <Each of={props.view.waits} key={wait => wait.id}>
                {wait => <WaitRow wait={wait()} actions={props} presses={presses} />}
              </Each>
            </Card>
          }>
            {found => <Problem problem={found()} />}
          </If>
        </View>
        <If when={props.view.nextCheck !== null || props.view.merges.length > 0}>
          <View class="min-w-64 gap-4" style={{ flex: "1 1 0" }}>
            <If when={props.view.nextCheck}>{next => (
              <Card size="sm" class="gap-1" testID="home-next-check">
                <CardTitle>{t(next().past ? "home.next.past" : "console.next.title")}</CardTitle>
                <Text class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>{next().at}</Text>
                <If when={next().cadence}>{cadence => <Text class="text-xs text-muted-foreground">{cadence()}</Text>}</If>
                <If when={next().plan}>{plan => <Text class="text-sm text-foreground">{plan()}</Text>}</If>
              </Card>
            )}</If>
            <If when={props.view.merges.length}>
              <View ref={mergesCard}>
                <Card size="sm" class="gap-2" testID="home-merges">
                  <CardTitle>{t("console.merges.title")}</CardTitle>
                  <Each of={props.view.merges.slice(0, 4)} key={merge => merge.id}>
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
              </View>
            </If>
          </View>
        </If>
      </View>
      <If when={props.view.repositories.length + props.view.unreported.length > 0}>
        <View class="gap-3">
          <Text role="header" class="text-base font-semibold text-strong">{t("console.repos.title")}</Text>
          <If when={props.view.repositories.length}>
            <View class="grid gap-3" style={CARDS}>
              <Each of={props.view.repositories} key={repo => repo.id}>
                {repo => <RepositoryCard repo={repo()} onOpen={(id) => props.onOpenRepository(id)} />}
              </Each>
            </View>
          </If>
          <If when={props.view.unreported.length}>
            <View testID="home-unreported" class="gap-2">
              <If when={props.view.gap === null}>
                <Text class="text-sm text-muted-foreground">{t("home.unreported")}</Text>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <Each of={props.view.unreported} key={repo => repo.id}>
                  {repo => (
                    <Button size="sm" variant="outline" testID={`home-repo-open-${repo().id}`}
                      accessibilityLabel={t("console.repo.open", { name: repo().name })}
                      onPress={() => props.onOpenRepository(repo().id)}>
                      {repo().name}
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
