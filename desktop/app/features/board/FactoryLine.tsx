import { Canvas, computed, effect, List, reduceMotion, signal, Text, token, untracked, View, type ViewRef } from "nsh";
import type { BoardDayV1, DayEventKind, DayEventV1 } from "@rh/core/board/day";
import { dayLine, eventsUntil, LINE_STAGES, type LineCard, type LineStage } from "@rh/core/board/day-line";
import { CopyButton } from "../../components/CommandLine";
import { ageWords, localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Card, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Icon, motion, Slider, Spinner, StatusIcon, Tabs, TabsList, TabsTrigger, type StatusTone } from "../../ui";
import { PAGE_SIZE } from "./campus-layout";
import { createDayFeeds, localDay, type DayRead } from "./day-api";
import type { FactoryArtName } from "../../theme/factory-art";
import { FLIGHT_MS, MergeRocket } from "./MergeRocket";
import { agentOf } from "./factory-agents";
import { FactoryCampus } from "./FactoryCampus";
import type { BoardRepositoryOption } from "./board-api";
import { PixelArt } from "./PixelArt";
import { createPlayback, SPEEDS, type Speed } from "./playback";

const MINUTE = 60_000;
const DAYS_BACK = 7;
const GAP = 8;
const CARD_HEIGHT = 136;
/** Cards of one column before and after "show all". The log has every event. */
const FEW = 4;
const MANY = 30;

const EVENT_TONE: Readonly<Record<DayEventKind, StatusTone>> = {
  opened: "muted", work_started: "info", commit_observed: "muted", check_started: "muted", check_failed: "destructive", check_passed: "success",
  review_started: "info", review_returned: "destructive", review_passed: "success", merged: "success", closed: "muted",
};

/** Share the recorded interval, not the playback cursor or claims of complete activity. */
export function recordedActivitySummary(day: BoardDayV1, stale: boolean, label: string): string {
  const lines = day.events.filter(event => Date.parse(event.at) >= Date.parse(day.from) && Date.parse(event.at) <= Date.parse(day.to))
    .map(event => `${localTimeWords(event.at, Date.parse(day.from))} · #${event.pull_request} · ${t(`line.event.${event.kind}` as OperatorMessageKey)}`);
  return [
    `${label} · ${localDay(Date.parse(day.from))}`,
    t("factory.replay.asOf", { time: localTimeWords(day.to, Date.parse(day.from)) }),
    t("factory.replay.status", { status: t(stale ? "factory.replay.stale" : "factory.replay.ready") }),
    day.coverage.status === "measured"
      ? t("factory.replay.coverage", { complete: day.coverage.complete, merged: day.coverage.merged })
      : t("factory.replay.coverageUnknown", { reason: t(`factory.replay.coverage.${day.coverage.reason}`) }),
    t("factory.replay.missing", { count: day.missing.length }),
    ...day.missing.map(gap => `- ${gap.source} · ${gap.reason}${gap.pull_request === null ? "" : ` · #${gap.pull_request}`}`),
    "",
    ...(lines.length ? lines : [t("factory.replay.empty")]),
  ].join("\n");
}

function eventWords(event: DayEventV1): string {
  const words = t(`line.event.${event.kind}` as OperatorMessageKey);
  const detail = event.kind === "check_failed" ? event.detail : agentOf(event.detail)?.name;
  return detail ? `${words} · ${detail}` : words;
}

/** The belt over the columns. It moves with the time of the page, so it rests when the time rests. */
function Belt(props: { readonly at: number }) {
  return (
    <Canvas
      accessibilityElementsHidden
      class="h-3 w-full"
      draw={(cx, { width, height }) => {
        cx.clearRect(0, 0, width, height);
        cx.fillStyle = token("border");
        cx.fillRect(0, 0, width, 2);
        cx.fillRect(0, height - 2, width, 2);
        cx.fillStyle = token("inactive");
        const shift = reduceMotion() ? 0 : (props.at / MINUTE) % 16;
        for (let x = shift - 16; x < width; x += 16) cx.fillRect(x, 4, 8, height - 8);
      }}
    />
  );
}

/** One mark for each event, over the rail of the slider. Failures and merges are taller. */
function Marks(props: { readonly events: readonly DayEventV1[]; readonly from: number; readonly to: number }) {
  return (
    <Canvas
      testID="line-marks"
      accessibilityElementsHidden
      class="h-4 w-full"
      draw={(cx, { width, height }) => {
        cx.clearRect(0, 0, width, height);
        const span = Math.max(1, props.to - props.from);
        const strong = (kind: DayEventKind) => kind === "check_failed" || kind === "review_returned" ? "destructive" : kind === "merged" ? "success" : null;
        for (const pass of [false, true]) {
          for (const event of props.events) {
            const color = strong(event.kind);
            if ((color !== null) !== pass) continue;
            cx.fillStyle = token(color ?? "inactive");
            const tall = pass ? height : height / 2;
            cx.fillRect(Math.min(width - 1, ((Date.parse(event.at) - props.from) / span) * width), height - tall, 1, tall);
          }
        }
      }}
    />
  );
}

function LineCardView(props: {
  readonly card: LineCard;
  readonly now: number;
  readonly at: number;
  readonly followed: number | null;
  readonly onPress: () => void;
}) {
  let card: ViewRef | undefined;
  const agent = () => agentOf(props.card.agent);
  const art = (): FactoryArtName | null => {
    if (props.card.blocked !== null) return "bug";
    const name = agent()?.art ?? null;
    return name === "claude" && props.card.stage === "review" ? "claudeReview" : name;
  };
  const elapsed = () => props.at - Date.parse(props.card.since);
  const launching = computed(() => props.card.stage === "merged" && elapsed() >= 0 && elapsed() < FLIGHT_MS);
  const reason = () =>
    props.card.blocked === "check_failed" ? t("line.blocked.check", { checks: props.card.checks ?? "" })
    : props.card.blocked === "review_returned" ? t("line.blocked.review") : null;
  const who = () => {
    if (props.card.stage === "merged") return t("line.stage.merged");
    const name = agent()?.name;
    if (name === undefined) return t("line.agent.unknown");
    return props.card.stage === "review" ? t("line.agent.review", { name }) : name;
  };
  const age = () => ageWords(props.card.since, Math.max(props.now, Date.parse(props.card.since)));
  return (
    <View
      testID={`line-card-${props.card.pull_request}`}
      role="button"
      accessible
      focusable
      accessibilityState={{ selected: props.followed === props.card.pull_request }}
      accessibilityLabel={[`#${props.card.pull_request} ${props.card.title}`, t(`line.stage.${props.card.stage}` as OperatorMessageKey), age(), reason(), who()].filter(Boolean).join(", ")}
      ref={(view: ViewRef) => { card = view; }}
      onPress={() => {
        // A mouse press gives no focus on a desktop, and Escape needs it.
        card?.focus();
        props.onPress();
      }}
      class={`h-full overflow-hidden rounded-lg border bg-card focus-visible:ring-2 focus-visible:ring-ring ${
        props.card.blocked !== null ? "border-destructive" : props.followed === props.card.pull_request ? "border-primary" : "border-hairline"
      } ${props.followed !== null && props.followed !== props.card.pull_request ? "opacity-30" : "opacity-100"} transition-opacity duration-200 motion-reduce:transition-none`}
    >
      <View class={`flex-1 flex-row items-center gap-1 p-2 hover:bg-accent/30 active:bg-accent/50 ${motion.color}`}>
        <View class="h-full min-w-0 flex-1 justify-between gap-1">
          <View class="gap-1">
            <View class="flex-row items-center justify-between gap-1">
              <Text class="font-mono text-xs text-muted-foreground">{`#${props.card.pull_request}`}</Text>
              <Text class="shrink-0 text-xs text-muted-foreground tabular-nums">{age()}</Text>
            </View>
            <Text class="text-sm font-medium text-foreground line-clamp-2">{props.card.title}</Text>
          </View>
          <View class="min-h-8 flex-row items-end gap-2">
            <If when={art()}>{(name) => <PixelArt name={name()} testID={`line-art-${props.card.pull_request}-${name()}`} />}</If>
            <View class="min-w-0 flex-1">
              <If when={reason()}>{(words) => <Text class="text-xs text-danger-text line-clamp-2">{words()}</Text>}</If>
              <Text class="text-xs text-muted-foreground line-clamp-1">{who()}</Text>
            </View>
          </View>
        </View>
        <If when={launching()}>
          <MergeRocket elapsed={elapsed()} testID={`line-rocket-${props.card.pull_request}`} />
        </If>
      </View>
    </View>
  );
}

/** The campus and the line share the date, playback cursor and repository reads. */
export function FactoryLine(props: {
  readonly origin: string | null;
  readonly repositoryId: string | null;
  readonly repositories: readonly BoardRepositoryOption[];
  readonly campus: boolean;
  readonly onLine: () => void;
}) {
  /** Null is today. */
  const date = signal<string | null>(null);
  const followed = signal<number | null>(null);
  const all = signal(false);
  const width = signal(0);

  const selected = signal<string | null>(null);
  const full = signal(false);
  const current = computed(() => props.repositories.find((r) => r.id === selected())?.id ?? props.repositoryId);
  const campusPage = signal(0);
  const campusPages = computed(() => Math.max(1, Math.ceil(props.repositories.length / PAGE_SIZE)));
  const visiblePage = () => Math.min(campusPage(), campusPages() - 1);
  const visibleRepositories = computed(() => props.repositories.slice(visiblePage() * PAGE_SIZE, (visiblePage() + 1) * PAGE_SIZE));
  const reads = createDayFeeds({
    origin: () => props.origin, date,
    ids: () => props.campus ? visibleRepositories().map((r) => r.id) : current() ? [current()!] : [],
  });
  const read = (): DayRead => reads().get(current() ?? "") ?? { state: "pending" };
  const day = computed(() => {
    const now = read();
    return now.state === "ok" || now.state === "stale" ? now.day : null;
  });
  const timeline = computed(() => {
    if (!props.campus) return day();
    const days = [...reads().values()].flatMap((entry) => entry.state === "ok" ? [entry.day] : []);
    if (!days.length) return null;
    const last = days.reduce((a, b) => Date.parse(a.to) > Date.parse(b.to) ? a : b);
    return {
      from: last.from, to: last.to, observed_at: last.observed_at,
      events: days.flatMap((d) => d.events).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    };
  });
  const play = createPlayback(timeline);
  const enter = (id: string, pr?: number) => {
    selected.set(id);
    full.set(false);
    followed.set(pr ?? null);
    props.onLine();
  };
  effect(() => {
    const campus = props.campus;
    untracked(() => { if (campus) followed.set(null); else full.set(false); });
  });
  effect(() => { void props.repositoryId; untracked(() => selected.set(null)); });
  effect(() => {
    void props.repositoryId;
    date();
    untracked(() => {
      play.live();
      play.dragging.set(false);
      followed.set(null);
    });
  });

  const count = computed(() => (props.campus || day() === null ? 0 : eventsUntil(day()!, play.at())));
  const cards = computed(() => (props.campus || day() === null ? [] : dayLine(day()!, count())));
  const columns = computed(() => new Map(LINE_STAGES.map((stage) => [stage, cards().filter((card) => card.stage === stage)])));
  const limit = () => (all() ? MANY : FEW);
  const placed = computed(() =>
    LINE_STAGES.flatMap((stage, column) => columns().get(stage)!.slice(0, limit()).map((card, row) => ({ card, column, row }))),
  );
  const rows = computed(() => Math.max(1, ...placed().map((place) => place.row + 1)));
  const step = () => (width() + GAP) / LINE_STAGES.length;
  const hidden = computed(() => cards().length - placed().length);

  /** The events of this day. Earlier ones only give the state at its start. */
  const today = computed(() => {
    const first = play.from();
    const own = followed();
    return (timeline()?.events ?? []).filter((event) => Date.parse(event.at) >= first && (own === null || event.pull_request === own));
  });
  const log = computed(() => {
    const before = count();
    const last = before === 0 ? -Infinity : Date.parse(day()!.events[before - 1]!.at);
    return today().filter((event) => Date.parse(event.at) <= last).reverse();
  });
  const titles = computed(() => new Map(day()?.pull_requests.map((pr) => [pr.number, pr.title])));
  /** Ages move in steps while the time plays, so that they do not change on each step. */
  const ageNow = computed(() => (play.playing() ? Math.floor(play.at() / (10 * MINUTE)) * 10 * MINUTE : play.at()));
  const clock = computed(() => localTimeWords(play.at(), play.at()));
  const cut = computed(() => (day()?.missing ?? []).filter((gap) => gap.reason === "truncated"));

  const chosen = () => date() ?? localDay(Date.now());
  const back = (days: number): void => {
    const [year, month, number] = chosen().split("-").map(Number);
    const next = localDay(new Date(year!, month! - 1, number! - days).getTime());
    date.set(next >= localDay(Date.now()) ? null : next);
  };

  return (
    <View
      testID="factory-line"
      class={full() ? "fixed inset-0 gap-2 bg-background p-3" : "gap-4"}
      onKeyDown={(event) => {
        if (event.key === "Escape") { full.set(false); followed.set(null); }
      }}
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <Button size="icon-sm" variant="ghost" testID="line-day-back" accessibilityLabel={t("line.day.back")} disabled={chosen() <= localDay(Date.now(), DAYS_BACK)} onPress={() => back(1)}>
          <Icon name="chevron-left" />
        </Button>
        <Text testID="line-day" class="text-sm font-medium text-foreground tabular-nums">{date() ?? t("line.day.today")}</Text>
        <Button size="icon-sm" variant="ghost" testID="line-day-next" accessibilityLabel={t("line.day.next")} disabled={date() === null} onPress={() => back(-1)}>
          <Icon name="chevron-right" />
        </Button>
        <View class="flex-1" />
        <If when={!props.campus}>
          <Text testID="line-preview" class="text-xs text-warning-text">{t("line.preview")}</Text>
          <Text testID="line-repo" class="text-sm font-medium text-foreground">{props.repositories.find((r) => r.id === current())?.label ?? ""}</Text>
          <If when={day()}>{snapshot => <CopyButton testID="line-copy-summary" label={t("factory.replay.copy")}
            value={recordedActivitySummary(snapshot(), read().state === "stale", props.repositories.find(r => r.id === current())?.label ?? snapshot().repository)} />}</If>
        </If>
        <If when={props.campus}>
          <Button size="sm" variant="outline" testID="campus-full" onPress={() => full.update((v) => !v)}>
            {t(full() ? "campus.exit" : "campus.full")}
          </Button>
        </If>
        <If when={followed()}>
          {(number) => (
            <Button size="sm" variant="secondary" testID="line-unfollow" onPress={() => followed.set(null)}>
              {t("line.follow.stop", { number: number() })}
            </Button>
          )}
        </If>
      </View>

      <If when={props.campus}>
        <FactoryCampus repositories={visibleRepositories()} totalRepositories={props.repositories.length} page={visiblePage()} pages={campusPages()} onPage={campusPage.set} reads={reads()} at={play.at()} full={full()} enter={enter} words={eventWords} />
      </If>
      <If
        when={timeline()}
        else={
          <If when={!props.campus}>
            <If when={read().state === "unavailable"} else={<Spinner label={t("line.loading")} />}>
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t("line.failed")}</EmptyTitle>
                  <EmptyDescription>
                    {t(`line.reason.${(read() as { readonly reason?: string }).reason ?? "unreachable"}` as OperatorMessageKey)}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </If>
          </If>
        }
      >
        <View class="gap-4">
          <View class="gap-2">
            <View class="flex-row flex-wrap items-center gap-3">
              <Button size="sm" testID="line-play" onPress={play.toggle}>
                <Icon name={play.playing() ? "pause" : "play"} />
                {play.playing() ? t("line.pause") : t("line.play")}
              </Button>
              <Text testID="line-clock" class="w-14 font-mono text-base font-semibold text-foreground tabular-nums">{clock()}</Text>
              <Button size="sm" variant="outline" testID="line-live" selected={play.atEnd()} onPress={play.live}>
                {date() === null ? t("line.latest") : t("line.end")}
              </Button>
              <Tabs value={String(play.speed())} onValueChange={(value) => play.speed.set(Number(value) as Speed)}>
                <TabsList accessibilityLabel={t("line.speed")}>
                  {SPEEDS.map((speed) => <TabsTrigger value={String(speed)}>{`${speed}×`}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <View class="flex-1" />
              <If when={read().state === "stale"}>
                <Text testID="line-stale" class="text-xs text-muted-foreground">{t("line.stale")}</Text>
              </If>
              <Text testID="line-read-at" class="text-xs text-muted-foreground">
                {t("line.readAt", { time: localTimeWords(timeline()!.observed_at, Date.now()) })}
              </Text>
            </View>
            <View>
              <Marks events={today()} from={play.from()} to={play.to()} />
              <Slider
                testID="line-time"
                accessibilityLabel={t("line.time")}
                min={0}
                max={Math.max(1, Math.ceil((play.to() - play.from()) / MINUTE))}
                value={Math.ceil((play.at() - play.from()) / MINUTE)}
                onChange={(value) => {
                  play.dragging.set(true);
                  play.seek(play.from() + Number(value) * MINUTE);
                }}
                onChangeEnd={() => play.dragging.set(false)}
              />
            </View>
          </View>

          <If when={!props.campus}>
            <If when={cut().length > 0}>
              <Text testID="line-cut" class="text-xs text-warning-text">
                {cut().some((gap) => gap.pull_request === null) ? t("line.cut.day") : t("line.cut.some", { count: new Set(cut().map((gap) => gap.pull_request)).size })}
              </Text>
            </If>

            <View class="gap-2">
              <View class="flex-row gap-2">
                {LINE_STAGES.map((stage: LineStage) => (
                  <View class="min-w-0 flex-1 flex-row items-center justify-between gap-1 px-1">
                    <Text class="text-sm font-semibold text-foreground line-clamp-1">{t(`line.stage.${stage}` as OperatorMessageKey)}</Text>
                    <Text testID={`line-count-${stage}`} class="text-sm text-muted-foreground tabular-nums">{String(columns().get(stage)!.length)}</Text>
                  </View>
                ))}
              </View>
              <Belt at={play.at()} />
              <View
                testID="line-board"
                class="relative"
                style={{ height: rows() * (CARD_HEIGHT + GAP) - GAP }}
                onLayout={({ bounds }) => width.set(bounds.size.width)}
              >
                <If when={cards().length === 0}>
                  <Text testID="line-empty" class="py-6 text-center text-sm text-muted-foreground">{t("line.empty")}</Text>
                </If>
                <If when={width() > 0}>
                  <Each of={placed()} key={(place) => place.card.pull_request}>
                    {(place) => (
                      <View
                        class={`absolute left-0 top-0 ${play.dragging() ? "" : "transition-transform duration-500 ease-in-out motion-reduce:transition-none"}`}
                        style={{
                          width: step() - GAP, height: CARD_HEIGHT,
                          transform: [{ translateX: place().column * step() }, { translateY: place().row * (CARD_HEIGHT + GAP) }],
                        }}
                      >
                        <LineCardView
                          card={place().card}
                          now={ageNow()}
                          at={play.at()}
                          followed={followed()}
                          onPress={() => followed.update((now) => (now === place().card.pull_request ? null : place().card.pull_request))}
                        />
                      </View>
                    )}
                  </Each>
                </If>
              </View>
              <If when={all() || hidden() > 0}>
                <View class="flex-row items-center gap-2">
                  <Button size="sm" variant="ghost" testID="line-more" expanded={all()} onPress={() => all.set(!all())}>
                    {all() ? t("line.less") : t("line.more", { count: hidden() })}
                  </Button>
                  <If when={all() && hidden() > 0}>
                    <Text class="text-xs text-muted-foreground">{t("line.rest", { count: hidden() })}</Text>
                  </If>
                </View>
              </If>
            </View>

            <Card size="xs" class="gap-2">
              <Text class="text-sm font-semibold text-foreground">{t("line.log")}</Text>
              <List
                testID="line-log"
                class="h-56"
                each={log()}
                keyExtractor={(event) => event.id}
                estimatedItemSize={28}
                empty={<Text class="text-xs text-muted-foreground">{t("line.log.empty")}</Text>}
              >
                {(event) => (
                  <View class="h-7 flex-row items-center gap-2">
                    <Text class="w-11 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{localTimeWords(event().at, Date.parse(event().at))}</Text>
                    <StatusIcon tone={EVENT_TONE[event().kind]} />
                    <Text class="w-12 shrink-0 font-mono text-xs text-muted-foreground">{`#${event().pull_request}`}</Text>
                    <Text class="shrink-0 text-xs text-foreground">{eventWords(event())}</Text>
                    <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">{titles().get(event().pull_request) ?? ""}</Text>
                  </View>
                )}
              </List>
              <Text class="text-xs text-muted-foreground">{t("line.note")}</Text>
            </Card>
          </If>
        </View>
      </If>
    </View>
  );
}
