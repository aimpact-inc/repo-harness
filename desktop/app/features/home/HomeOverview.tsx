import { computed, signal, Text, View } from "nsh";
import { CommandLine } from "../../components/CommandLine";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { PageHeader } from "../../components/PageHeader";
import { campus as colors } from "../../theme/campus";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Card, Icon, SegmentedControl, Separator, Skeleton, type BadgeVariant } from "../../ui";
import { dayName, dayProjects, dayReadAt, daySentence, type HomeDayProject, type HomeDayRead } from "./home-day";
import { HomeFactory, MAX_BUILDINGS, type FactoryProject } from "./HomeFactory";
import type { HomeFreshness, HomeGap, HomeView, HomeWait } from "./home-view";

/** `choice` is the answer that the service recorded. It can be an earlier one. */
export type HomeAnswer =
  | { readonly state: "answered"; readonly choice: string }
  | { readonly state: "open"; readonly reason: string };

export interface HomeOverviewActions {
  /** The page with every step of every pull request. */
  readonly onOpenReplay: () => void;
  /** A building opens its project. `at` is the moment of the replay, or null while the picture rests. */
  readonly onOpenProject: (id: string) => void;
  /** Adds the first project. Without it, the page names the command. */
  readonly onAddProject?: () => void;
  /** An ordinary question answered on its row. The service still decides: the row says answered only when it did. */
  readonly onAnswer: (wait: HomeWait, choiceId: string) => Promise<HomeAnswer>;
  /** A question without choices, or a review: open it where it lives. */
  readonly onOpenWait: (wait: HomeWait) => void;
  /** An authorization: open the orchestrator pane, where the owner types the words. Resolves why it did not open. */
  readonly onOpenPane: (wait: HomeWait) => Promise<string | null>;
  readonly onPickDay: (day: "today" | "earlier") => void;
}

/** The recorded day, and the choice between it and the last day with records. */
export interface HomeOverviewDay {
  readonly read: HomeDayRead;
  readonly earlier: string | null;
  readonly showsEarlier: boolean;
  readonly todayIsEmpty: boolean;
}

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

const FRESHNESS_LABEL: Readonly<Record<Exclude<HomeFreshness, "fresh">, OperatorMessageKey>> = {
  stale: "console.repo.stale",
  unobserved: "console.repo.unobserved",
};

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
    <View testID={`home-wait-${id()}`}>
      <View class="flex-row flex-wrap items-center gap-3">
        <View class="flex-1 min-w-60 gap-1.5">
          <Text class="text-sm font-medium text-strong">{props.wait.title}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={props.wait.kind !== "question"}><Badge variant={WAIT_BADGE[props.wait.kind]}>{t(WAIT_LABEL[props.wait.kind])}</Badge></If>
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

function Problem(props: { readonly problem: Extract<HomeGap, { kind: "problem" }> }) {
  return (
    <Alert variant="warning" live>
      <AlertTitle>{props.problem.title}</AlertTitle>
      <AlertDescription>{props.problem.body}</AlertDescription>
      <If when={props.problem.command}>{command => <View class="pt-2"><CommandLine command={command()} /></View>}</If>
    </Alert>
  );
}

/** What waits for the owner, in words. An unknown count is never said as zero. */
export function waitSentence(view: Pick<HomeView, "waiting" | "waits" | "unreported" | "gap">): string | null {
  if (view.gap !== null) return null;
  const count = view.waiting ?? view.waits.length;
  if (view.waiting !== null && view.unreported.length === 0) return count > 0 ? t("home.waits.some", { count }) : t("home.waits.none");
  return count > 0 ? t("home.waits.known", { count }) : t("home.waits.unknown");
}

/** The sentence at the top: what the day came to, and what waits. */
export function homeHeadline(view: HomeView, day: HomeOverviewDay, now: number): string {
  if (view.gap?.kind === "problem" && view.repositories.length + view.unreported.length === 0) return t("home.empty.title");
  const parts = [
    day.read.state === "ok" ? daySentence(day.read.day, now) : null,
    day.read.state === "ok" && day.showsEarlier && day.todayIsEmpty ? t("home.day.todayQuiet") : null,
    waitSentence(view),
  ].filter((part): part is string => part !== null);
  if (parts.length) return parts.join(t("home.sentence.join"));
  return t(view.gap?.kind === "problem" ? "home.waits.unseen" : "home.loading");
}

const FEW_WAITS = 3;
/** From this width, the waits have their own column beside the picture. */
const WIDE = 1000;
const SIDE = 336;

function Waits(props: { readonly waits: readonly HomeWait[]; readonly wide: boolean; readonly actions: HomeOverviewActions; readonly presses: WaitPresses }) {
  const all = signal(false);
  const shown = () => (all() ? props.waits : props.waits.slice(0, props.wide ? FEW_WAITS : 1));
  const hidden = () => props.waits.length - shown().length;
  const more = () => (
    <Button testID="home-waits-more" size="sm" variant="ghost" class={props.wide ? "self-start" : "self-center"} onPress={() => all.set(true)}>{t("home.waits.more", { count: hidden() })}</Button>
  );
  return (
    <View testID="home-waits" accessibilityLabel={t("console.waits.title")}><Card size="sm" class="gap-3">
      <Each of={shown()} key={wait => wait.id}>
        {(wait, i) => (
          <View class="gap-3">
            <If when={i() > 0}><Separator /></If>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1"><WaitRow wait={wait()} actions={props.actions} presses={props.presses} /></View>
              <If when={!props.wide && hidden() > 0}>{more()}</If>
            </View>
          </View>
        )}
      </Each>
      <If when={props.wide && hidden() > 0}>{more()}</If>
    </Card></View>
  );
}

interface ListedProject {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly waits: readonly (number | null)[];
  readonly day: HomeDayProject | null;
  /** Work that stands open, also without a record today. */
  readonly open: boolean;
}

/** Home across all projects: one sentence, the day of the factory, and what waits for the owner. */
export function HomeOverview(props: {
  readonly view: HomeView;
  readonly day: HomeOverviewDay;
  /** The room of the page. The picture takes what the words leave. */
  readonly width: number;
  readonly height: number;
  readonly now: number;
} & HomeOverviewActions) {
  const presses = createWaitPresses(props);
  const problem = () => (props.view.gap?.kind === "problem" ? props.view.gap : null);
  const day = () => (props.day.read.state === "ok" ? props.day.read.day : null);
  const projects = computed((): readonly ListedProject[] => {
    const shown = day();
    const byId = new Map(shown === null ? [] : dayProjects(shown).map(row => [row.id, row]));
    const open = new Set(shown?.repositories.filter(repo => repo.events.length > 0 || repo.workers.length > 0).map(repo => repo.repository_id));
    return [...props.view.repositories, ...props.view.unreported].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      // The colour of a project stays the same while the others come and go.
      .map(({ id, name }, i) => ({
        id, name, color: colors.repositories[i % colors.repositories.length]!, day: byId.get(id) ?? null, open: open.has(id),
        waits: props.view.waits.filter(wait => wait.repository === id).map(wait => (wait.since === null ? null : Date.parse(wait.since))),
      }));
  });
  const busy = (project: ListedProject) => (project.day?.merged ?? 0) + (project.day?.moved ?? 0);
  const ranked = computed(() => [...projects()].sort((a, b) =>
    Number(b.waits.length > 0) - Number(a.waits.length > 0) || busy(b) - busy(a) || Number(b.open) - Number(a.open)));
  const buildings = computed((): readonly FactoryProject[] => {
    const lively = ranked().filter(project => project.waits.length > 0 || busy(project) > 0 || project.open);
    if (!lively.length && !projects().length) return [{ id: "", name: t("home.empty.plot"), color: colors.slate, waits: [] }];
    const chosen = new Set((lively.length ? lively : ranked()).slice(0, MAX_BUILDINGS).map(project => project.id));
    const used = new Set<string>();
    return projects().filter(project => chosen.has(project.id)).map((project) => {
      // With more projects than colours, two in one picture can share one. The second takes the next free colour.
      const color = used.has(project.color) ? colors.repositories.find(free => !used.has(free)) ?? project.color : project.color;
      used.add(color);
      return { ...project, color };
    });
  });
  const wide = () => props.width >= WIDE;
  const side = () => props.view.waits.length > 0 || problem() !== null;
  const empty = () => projects().length === 0;
  const stopped = () => props.day.read.state === "ok" && props.day.read.stopped;
  const end = () => (stopped() ? "stopped" : day() !== null && dayName(day()!.date, props.now).key === "today" ? "now" : "day");
  const readAt = () => (end() === "now" && !empty() ? dayReadAt(day()!) : null);
  /** The header, the time line and, in a narrow window, the oldest wait stay in view with the picture. */
  const height = () => {
    const width = wide() && side() ? props.width - SIDE - 16 : props.width;
    const words = (wide() || !side() ? 240 : problem() === null ? 274 : empty() ? 250 : 380) + (wide() || readAt() === null ? 0 : 20);
    return Math.round(Math.min(620, width * 0.66, Math.max(wide() ? 300 : 200, props.height - words)));
  };
  return (
    <View testID="home-overview" class="gap-4">
      <PageHeader
        title={homeHeadline(props.view, props.day, props.now)}
        titleID="home-summary"
        // In a narrow window the time stands under the days, so the sentence keeps its one line.
        actions={<View class={wide() ? "flex-row items-center gap-3" : "flex-col-reverse items-end gap-1"}>
          <If when={readAt()}>{at => (
            <Text testID="home-day-read" class="shrink-0 text-xs tabular-nums text-muted-foreground">{t("home.day.readAt", { time: localTimeWords(at(), props.now) })}</Text>
          )}</If>
          <If when={empty() ? null : props.day.earlier}>{earlier => (
            <SegmentedControl
              testID="home-day" accessibilityLabel={t("home.day.pick")}
              options={[
                { value: "earlier" as const, label: dayName(earlier(), props.now).words, testID: "home-day-earlier" },
                { value: "today" as const, label: t("home.day.today"), testID: "home-day-today" },
              ]}
              value={props.day.showsEarlier ? "earlier" : "today"} onPick={value => props.onPickDay(value)}
            />
          )}</If>
        </View>}
      />
      <View class={wide() ? "flex-row-reverse items-start gap-4" : "gap-4"}>
        <If when={side()}>
          <View testID="home-side" class="shrink-0 gap-4" style={wide() ? { width: SIDE } : {}}>
            <If when={problem()}>{found => (
              <If when={empty() && props.onAddProject !== undefined && found().command !== null} else={<Problem problem={found()} />}>
                <Card size="sm" class="gap-3" testID="home-first-project">
                  <Text class="text-sm text-foreground">{t("home.empty.body")}</Text>
                  <Button testID="home-add-project" onPress={() => props.onAddProject?.()}>{t("home.empty.action")}</Button>
                </Card>
              </If>
            )}</If>
            <If when={props.view.waits.length > 0}>
              <Waits waits={props.view.waits} wide={wide()} actions={props} presses={presses} />
            </If>
          </View>
        </If>
        <View class={wide() ? "min-w-0 flex-1 gap-3" : "gap-3"}>
          <If when={day()} else={<View>
            <If when={props.day.read.state === "unavailable" && !empty() && props.view.gap?.kind !== "problem"}>
              <Text testID="home-factory-unread" class="text-sm text-muted-foreground">{t("home.day.unread")}</Text>
            </If>
            <If when={props.day.read.state === "pending" && !empty()}>
              <View testID="home-factory-loading" style={{ height: height() + 64 }}><Skeleton class="flex-1 rounded-lg" /></View>
            </If>
          </View>}>{shown => (
            <HomeFactory day={shown()} projects={buildings()} end={end()} height={height()} onOpenProject={id => { if (id) props.onOpenProject(id); }} />
          )}</If>
          <If when={!empty()}>
            <View class="flex-row items-center justify-between gap-3">
              <Text testID="home-factory-stopped" role="status" class="shrink text-sm text-warning-text">{stopped() ? t("home.day.stopped", { time: localTimeWords(Date.parse(day()!.to), props.now) }) : ""}</Text>
              <Button testID="home-open-replay" size="sm" variant="ghost" onPress={() => props.onOpenReplay()}>
                {t("home.replay.steps")}
                <Icon name="chevron-right" />
              </Button>
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}
