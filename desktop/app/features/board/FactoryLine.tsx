import { Canvas, Clipboard, computed, effect, lifecycle, List, reduceMotion, signal, Text, token, untracked, View, windowSize, type ViewRef } from "nsh";
import type { BoardDayV2, DayEventKind, DayEventV1, DayRole } from "@rh/core/board/day";
import { dayLine, eventsUntil, LINE_STAGES, lineMoves, type LineCard, type LineMove, type LineStage } from "@rh/core/board/day-line";
import { PageHeader } from "../../components/PageHeader";
import { ageWords, localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Card, DropdownMenu, DropdownMenuItem, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Icon, motion, Spinner, StatusIcon, Tabs, TabsList, TabsTrigger, type StatusTone } from "../../ui";
import { dayName } from "../home/home-day";
import { PAGE_SIZE } from "./campus-layout";
import { createDayFeeds, localDay, recordedCoverageWords, type DayRead } from "./day-api";
import { LIVE_CELL } from "../../theme/factory-live-art";
import { campus as colors } from "../../theme/campus";
import { FLIGHT_MS, MergeRocket } from "./MergeRocket";
import { brainLabel } from "./factory-agents";
import { FactoryCampus } from "./FactoryCampus";
import type { BoardRepositoryOption } from "./board-api";
import { castOf } from "./line-cast";
import { LiveAgent } from "./LiveAgent";
import { DayStrip } from "./DayStrip";
import { createPlayback } from "./playback";

const MINUTE = 60_000;
const DAYS_BACK = 7;
const GAP = 8;
/** From this width a card has room for the cast at twice its size. */
const WIDE_CARD = 216;
const CARD_HEIGHT = { wide: 172, narrow: 148 } as const;
/** Work rides the belt for this part of a moment: a little under a second at speed 1. */
const RIDE_MS = FLIGHT_MS * 0.4;
/** Under this, no station is slow. */
const SLOW_MS = 30 * MINUTE;
/** Cards of one column before and after "show all". The log has every event. */
const FEW = 4;
const MANY = 30;

const EVENT_TONE: Readonly<Record<DayEventKind, StatusTone>> = {
  opened: "muted", work_started: "info", commit_observed: "muted", check_started: "muted", check_failed: "destructive", check_passed: "success",
  review_started: "info", review_returned: "destructive", review_passed: "success", merged: "success", closed: "muted",
};

function roleWords(role: DayRole | null | undefined): string | null {
  return role == null ? null : t(`line.role.${role}` as OperatorMessageKey);
}

function actorWords(role: DayRole | null | undefined, detail: string | null, model: string | null | undefined): string | null {
  const r = roleWords(role);
  const b = brainLabel(detail, model ?? null);
  return r && b ? t("line.actor.roleBrain", { role: r, brain: b }) : r ?? b;
}

/** Share the recorded interval, not the playback cursor or claims of complete activity. */
export function recordedActivitySummary(day: BoardDayV2, stale: boolean, label: string): string {
  const lines = day.events.filter(event => Date.parse(event.at) >= Date.parse(day.from) && Date.parse(event.at) <= Date.parse(day.to))
    .map(event => {
      const actor = event.kind === "check_failed" ? null : actorWords(event.role, event.detail, event.model);
      return `${localTimeWords(event.at, Date.parse(day.from))} · #${event.pull_request} · ${t(`line.event.${event.kind}` as OperatorMessageKey)}${actor ? ` · ${actor}` : ""}`;
    });
  return [
    `${label} · ${localDay(Date.parse(day.from))}`,
    t("factory.replay.asOf", { time: localTimeWords(day.to, Date.parse(day.from)) }),
    t("factory.replay.status", { status: t(stale ? "factory.replay.stale" : "factory.replay.ready") }),
    recordedCoverageWords(day),
    t("factory.replay.missing", { count: day.missing.length }),
    ...day.missing.map(gap => `- ${gap.source} · ${gap.reason}${gap.pull_request === null ? "" : ` · #${gap.pull_request}`}`),
    "",
    ...(lines.length ? lines : [t("factory.replay.empty")]),
  ].join("\n");
}

function eventWords(event: DayEventV1): string {
  const words = t(`line.event.${event.kind}` as OperatorMessageKey);
  const detail = event.kind === "check_failed" ? event.detail : actorWords(event.role, event.detail, event.model);
  return detail ? `${words} · ${detail}` : words;
}

/** The belt over the columns. It moves with the playback and carries each part from station to station, so it rests when the time rests. */
function Belt(props: { readonly place: number; readonly rides: readonly { readonly move: LineMove; readonly gone: number }[] }) {
  return (
    <Canvas
      testID="line-belt"
      accessibilityElementsHidden
      class="h-7 w-full"
      draw={(cx, { width, height }) => {
        cx.clearRect(0, 0, width, height);
        const top = height - 10;
        cx.fillStyle = token("inactive");
        cx.fillRect(0, top, width, 10);
        cx.fillStyle = token("border");
        cx.fillRect(0, top, width, 2);
        cx.fillStyle = token("background");
        const shift = reduceMotion() ? 0 : Math.round(props.place * 0.06) % 16;
        for (let x = shift - 16; x < width; x += 16) cx.fillRect(x, top + 5, 8, 2);
        if (reduceMotion()) return;
        const stop = (stage: LineStage) => ((LINE_STAGES.indexOf(stage) + 0.5) * width) / LINE_STAGES.length;
        for (const { move: ride, gone } of props.rides) {
          const start = ride.from === null ? -16 : stop(ride.from);
          const x = Math.round(start + (stop(ride.to) - start) * gone);
          const part = (fill: string, left: number, y: number, w: number, h: number) => {
            cx.fillStyle = fill;
            cx.fillRect(x + left, top - 16 + y, w, h);
          };
          part(colors.edge, -10, 0, 20, 16);
          part(colors.repositories[0], -8, 2, 16, 12);
          part(colors.warm, -8, 2, 16, 2);
          part(colors.paper, -2, 2, 4, 12);
        }
      }}
    />
  );
}

function LineCardView(props: {
  readonly card: LineCard;
  readonly now: number;
  readonly at: number;
  /** How long ago the card came to its place, in the time of the show. */
  readonly age: number;
  readonly followed: number | null;
  readonly wide: boolean;
  /** The card is in the window. */
  readonly awake: boolean;
  /** Nothing waits longer on the line. */
  readonly slowest: boolean;
  readonly onPress: () => void;
}) {
  let card: ViewRef | undefined;
  const cast = computed(() => castOf(props.card, props.at, props.age), { equals: (a, b) => a.name === b.name && a.role === b.role && a.reviews === b.reviews && a.art === b.art && a.action === b.action });
  const scale = () => (props.wide ? 2 : 1);
  const launching = computed(() => props.card.stage === "merged" && props.age < FLIGHT_MS);
  const reason = () =>
    props.card.blocked === "check_failed" ? t("line.blocked.check", { checks: props.card.checks ?? "" })
    : props.card.blocked === "review_returned" ? t("line.blocked.review") : null;
  const role = () => roleWords(cast().role);
  const who = () => {
    const { name, reviews } = cast();
    if (name === null) return props.card.stage === "merged" || role() !== null ? "" : t("line.agent.unknown");
    return reviews && role() === null ? t("line.agent.review", { name }) : name;
  };
  const age = () => ageWords(props.card.since, Math.max(props.now, Date.parse(props.card.since)));
  return (
    <View
      testID={`line-card-${props.card.pull_request}`}
      role="button"
      accessible
      focusable
      accessibilityState={{ selected: props.followed === props.card.pull_request }}
      accessibilityLabel={[`#${props.card.pull_request} ${props.card.title}`, t(`line.stage.${props.card.stage}` as OperatorMessageKey), age(), reason(), role(), who()].filter(Boolean).join(", ")}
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
      <View class={`relative flex-1 justify-between gap-1 p-2 hover:bg-accent/30 active:bg-accent/50 ${motion.color}`}>
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-1">
            <Text class="font-mono text-xs text-muted-foreground">{`#${props.card.pull_request}`}</Text>
            <Text class={`shrink-0 text-xs tabular-nums ${props.slowest ? "font-semibold text-warning-text" : "text-muted-foreground"}`}>{age()}</Text>
          </View>
          <Text class="text-sm font-medium text-foreground line-clamp-2">{props.card.title}</Text>
        </View>
        <View class="items-end" style={{ paddingLeft: LIVE_CELL.width * scale() - 8 }}>
          <If when={!launching()}>
            <If when={reason()}>{(words) => <Text class="text-right text-xs text-danger-text line-clamp-1">{words()}</Text>}</If>
            <If when={role()}>{(label) => <Text testID={`line-role-${props.card.pull_request}`} class="text-right text-xs font-medium text-foreground line-clamp-1">{label()}</Text>}</If>
            <If when={who()}>{(words) => <Text testID={`line-actor-${props.card.pull_request}`} class="text-right text-xs text-muted-foreground line-clamp-2">{words()}</Text>}</If>
          </If>
        </View>
        <View class="absolute bottom-0 left-0">
          <LiveAgent
            testID={`line-art-${props.card.pull_request}-${cast().art}-${cast().action}`}
            name={cast().art}
            action={cast().action}
            seed={props.card.pull_request}
            scale={scale()}
            awake={props.awake}
          />
        </View>
        <If when={launching()}>
          <View class="absolute bottom-0 right-1">
            <MergeRocket elapsed={props.age} testID={`line-rocket-${props.card.pull_request}`} />
          </View>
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
  /** The moment to stop at, in milliseconds. Null is the latest record. */
  readonly start: number | null;
  readonly onCampus: (campus: boolean) => void;
  /** `at` is the moment that the page shows, or null at the latest record. */
  readonly onHome: (at: number | null) => void;
}) {
  const dayOf = (at: number | null) => (at === null || localDay(at) >= localDay(Date.now()) ? null : localDay(at));
  /** Null is today. */
  const date = signal<string | null>(untracked(() => dayOf(props.start)));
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
  // The latest record is not a live worker heartbeat. Age its activity with the local clock,
  // without moving the recorded cursor or asking GitHub for another observation.
  const wall = signal(Date.now());
  effect(() => {
    if (props.campus || date() !== null || !play.atEnd() || lifecycle() === "background") return;
    untracked(() => wall.set(Date.now()));
    const timer = setInterval(() => wall.set(Date.now()), MINUTE);
    return () => clearInterval(timer);
  });
  const activityAt = computed(() => date() === null && play.atEnd() ? Math.max(play.at(), wall()) : play.at());
  const enter = (id: string, pr?: number) => {
    selected.set(id);
    full.set(false);
    followed.set(pr ?? null);
    props.onCampus(false);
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

  // The page opens at the chosen moment as soon as its day is read. After that the time belongs to the reader.
  let opening = untracked(() => props.start);
  effect(() => {
    if (timeline() === null || opening === null) return;
    const at = opening;
    opening = null;
    untracked(() => play.seek(at));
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
  const wide = () => step() - GAP >= WIDE_CARD;
  const cardHeight = () => (wide() ? CARD_HEIGHT.wide : CARD_HEIGHT.narrow);

  /** The work that has waited longest at its station, and so where the line is slow. */
  const slowest = computed(() => {
    const first = cards().filter((card) => card.stage !== "merged").sort((a, b) => Date.parse(a.since) - Date.parse(b.since))[0];
    return first !== undefined && ageNow() - Date.parse(first.since) >= SLOW_MS ? first : null;
  });
  const moves = computed(() => (props.campus || day() === null ? [] : lineMoves(day()!)));
  const rides = computed(() => {
    return moves().map((move) => ({ move, gone: play.age(Date.parse(move.at)) / RIDE_MS })).filter(({ gone }) => gone >= 0 && gone < 1);
  });

  /** The part of the board that is in the window. Cards outside it stand still. */
  let board: ViewRef | undefined;
  const seen = signal({ top: 0, bottom: Number.MAX_SAFE_INTEGER });
  effect(() => {
    if (props.campus || day() === null || lifecycle() === "background" || reduceMotion()) return;
    const look = async (): Promise<void> => {
      const place = await board?.measure();
      if (!place) return;
      const next = { top: -place.pagePosition.y, bottom: windowSize().height - place.pagePosition.y };
      untracked(() => { if (next.top !== seen().top || next.bottom !== seen().bottom) seen.set(next); });
    };
    const timer = setInterval(() => void look(), 500);
    return () => clearInterval(timer);
  });
  const awake = (row: number) => {
    const top = row * (cardHeight() + GAP);
    return top + cardHeight() > seen().top && top < seen().bottom;
  };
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
  const cut = computed(() => (day()?.missing ?? []).filter((gap) => gap.reason === "truncated"));

  const chosen = () => date() ?? localDay(Date.now());
  const back = (days: number): void => {
    const [year, month, number] = chosen().split("-").map(Number);
    const next = localDay(new Date(year!, month! - 1, number! - days).getTime());
    date.set(next >= localDay(Date.now()) ? null : next);
  };
  const homeMoment = (): number | null => {
    if (date() === null && play.atEnd()) return null;
    // A historical day remains historical at its end, even when its records cannot be read.
    return timeline() !== null ? play.at() : Date.parse(`${date()}T23:59:59.999`);
  };
  const project = () => props.repositories.find((r) => r.id === current())?.label ?? "";
  const copied = signal<"copied" | "failed" | null>(null);
  const copy = async (snapshot: BoardDayV2): Promise<void> => {
    const done = await Clipboard.writeText(recordedActivitySummary(snapshot, read().state === "stale", project())).catch(() => "failed" as const);
    copied.set(done === "failed" ? "failed" : "copied");
    setTimeout(() => copied.set(null), 1800);
  };

  return (
    <View
      testID="factory-line"
      class={full() ? "fixed inset-0 gap-2 bg-background p-3" : "gap-4"}
      onKeyDown={(event) => {
        if (event.key === "Escape") { full.set(false); followed.set(null); }
      }}
    >
      <If when={!full()}>
        <PageHeader
          title={props.campus ? t("factory.mode.replay") : project()}
          titleID="line-repo"
          actions={<View class="flex-row flex-wrap items-center justify-end gap-2">
            <If when={followed()}>
              {(number) => (
                <Button size="sm" variant="secondary" testID="line-unfollow" onPress={() => followed.set(null)}>
                  {t("line.follow.stop", { number: number() })}
                </Button>
              )}
            </If>
            <Tabs value={props.campus ? "campus" : "line"} onValueChange={(next) => props.onCampus(next === "campus")}>
              <TabsList accessibilityLabel={t("board.view.label")}>
                <TabsTrigger value="campus" testID="board-view-campus">{t("board.view.campus")}</TabsTrigger>
                <TabsTrigger value="line" testID="board-view-line">{t("board.view.line")}</TabsTrigger>
              </TabsList>
            </Tabs>
            <If when={props.campus}>
              <Button size="sm" variant="outline" testID="campus-full" onPress={() => full.set(true)}>{t("campus.full")}</Button>
            </If>
            <Button testID="replay-home" variant="outline" size="sm" onPress={() => props.onHome(homeMoment())}>{t("factory.replay.home")}</Button>
            <If when={props.campus ? null : day()}>
              {(snapshot) => (
                <DropdownMenu
                  align="end"
                  trigger={<Button size="icon-sm" variant="ghost" testID="line-menu" accessibilityLabel={t(copied() === null ? "line.menu" : copied() === "copied" ? "copy.copied" : "copy.failed")}>
                    <Icon name={copied() === null ? "ellipsis" : copied() === "copied" ? "check" : "x"} />
                  </Button>}
                >
                  <DropdownMenuItem testID="line-copy-summary" icon="copy" onSelect={() => void copy(snapshot())}>{t("factory.replay.copy")}</DropdownMenuItem>
                </DropdownMenu>
              )}
            </If>
          </View>}
        />
      </If>
      <If when={full()}>
        <Button size="sm" variant="outline" testID="campus-full" class="self-end" onPress={() => full.set(false)}>{t("campus.exit")}</Button>
      </If>
      <DayStrip
        play={play} events={today()} name={dayName(chosen(), Date.now()).words} isToday={date() === null} ready={timeline() !== null}
        onBack={chosen() <= localDay(Date.now(), DAYS_BACK) ? null : () => back(1)}
        onNext={date() === null ? null : () => back(-1)}
      />

      <If when={!props.campus && (day()?.missing.some((gap) => gap.source === "writers" && gap.reason === "not_read") ?? false)}>
        <Text testID="line-no-workers" class="text-xs text-muted-foreground">{t("line.noWorkers")}</Text>
      </If>
      <If when={props.campus}>
        <FactoryCampus repositories={visibleRepositories()} totalRepositories={props.repositories.length} page={visiblePage()} pages={campusPages()} onPage={campusPage.set} reads={reads()} at={play.at()} age={play.age} full={full()} enter={enter} words={eventWords} />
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
          <If when={!props.campus}>
            <If when={read().state === "stale"}>
              <Text testID="line-stale" class="text-xs text-muted-foreground">{t("line.stale")}</Text>
            </If>
            <If when={cut().length > 0}>
              <Text testID="line-cut" class="text-xs text-warning-text">
                {cut().some((gap) => gap.pull_request === null) ? t("line.cut.day") : t("line.cut.some", { count: new Set(cut().map((gap) => gap.pull_request)).size })}
              </Text>
            </If>

            <View class="gap-2">
              <View class="flex-row gap-2">
                {LINE_STAGES.map((stage: LineStage) => (
                  <View class={`min-w-0 flex-1 flex-row items-center gap-2 rounded-md px-2 py-1 ${slowest()?.stage === stage ? "bg-warning/15" : ""} ${motion.color}`}>
                    <Text class="shrink-0 text-sm font-semibold text-foreground line-clamp-1">{t(`line.stage.${stage}` as OperatorMessageKey)}</Text>
                    <View class="min-w-0 flex-1">
                      <If when={slowest()?.stage === stage ? slowest() : null}>
                        {(card) => <Text testID={`line-slowest-${stage}`} class="text-xs font-medium text-warning-text line-clamp-1">{t("line.slowest", { age: ageWords(card().since, ageNow()) })}</Text>}
                      </If>
                    </View>
                    <Text testID={`line-count-${stage}`} class="text-sm text-muted-foreground tabular-nums">{String(columns().get(stage)!.length)}</Text>
                  </View>
                ))}
              </View>
              <Belt place={play.place()} rides={rides()} />
              <View
                testID="line-board"
                class="relative"
                ref={(view: ViewRef) => { board = view; }}
                style={{ height: rows() * (cardHeight() + GAP) - GAP }}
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
                          width: step() - GAP, height: cardHeight(),
                          transform: [{ translateX: place().column * step() }, { translateY: place().row * (cardHeight() + GAP) }],
                        }}
                      >
                        <LineCardView
                          card={place().card}
                          now={ageNow()}
                          at={activityAt()}
                          age={play.age(Date.parse(place().card.since))}
                          followed={followed()}
                          wide={wide()}
                          awake={awake(place().row)}
                          slowest={slowest()?.pull_request === place().card.pull_request}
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
