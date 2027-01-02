import { Canvas, computed, effect, pixelRatio, reduceMotion, signal, Text, untracked, View } from "nsh";
import { eventsUntil } from "@rh/core/board/day-line";
import type { FactoryDayV1 } from "@rh/core/dev-activity/factory-day";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { campus as colors } from "../../theme/campus";
import { Button, Icon, Slider } from "../../ui";
import { drawCampus, type CampusHit, type CampusWorker } from "../board/campus-draw";
import { campusProjection, type CampusScene } from "../board/campus-model";
import { FLIGHT_MS } from "../board/MergeRocket";
import { PixelArt } from "../board/PixelArt";
import { dayCaptions, dayMoments, hasRecords, type HomeMoment, type MomentKind } from "./home-day";
import { createReelPlayer, dayReel, MOMENT_MS } from "./home-reel";

/** More buildings than this are too small to press. The sidebar has every project. */
export const MAX_BUILDINGS = 12;
/** Two marks on the time line stay this far apart; closer moments share one mark. */
const MARK_WIDTH = 30;

export interface FactoryProject {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  /** The times at which the open waits of this project began; null when no record proves it. */
  readonly waits: readonly (number | null)[];
}

/** A rocket of the merge pad, small enough for the time line. */
function RocketMark() {
  return (
    <Canvas accessibilityElementsHidden class="h-5 w-4" draw={(cx) => {
      const density = pixelRatio();
      const snap = (value: number) => Math.round(value * density) / density;
      const box = (fill: string, x: number, y: number, w: number, h: number) => {
        cx.fillStyle = fill;
        cx.fillRect(snap(x * 1.25), snap(y * 1.25), snap(w * 1.25), snap(h * 1.25));
      };
      box(colors.red, 5, 0, 2, 1); box(colors.red, 4, 1, 4, 2);
      box(colors.paper, 3, 3, 6, 8); box(colors.steel, 8, 3, 1, 8);
      box(colors.blueSide, 5, 5, 2, 2);
      box(colors.red, 1, 8, 2, 4); box(colors.red, 9, 8, 2, 4);
      box(colors.slate, 4, 11, 4, 1); box(colors.warm, 5, 12, 2, 2); box(colors.amber, 5, 14, 2, 1);
    }} />
  );
}

interface Mark { readonly place: number; readonly moments: readonly HomeMoment[]; readonly kind: MomentKind }

/**
 * The day of all projects as one picture. It rests on the present, and a press plays the day. Every movement is a
 * recorded fact at its recorded time.
 */
export function HomeFactory(props: {
  readonly day: FactoryDayV1;
  readonly projects: readonly FactoryProject[];
  /** What the end of the time line is: the present, the last time that the service answered today, or the end of a day. */
  readonly end: "now" | "stopped" | "day";
  readonly height: number;
  /** The moment to open at, in milliseconds. Null is at rest. */
  readonly start: number | null;
  /** `at` is the moment that the picture shows, or null while it rests. */
  readonly onOpenProject: (id: string, at: number | null) => void;
}) {
  const project = campusProjection();
  const name = (id: string) => props.projects.find(row => row.id === id)?.name ?? "";
  const records = computed(() => new Map(props.day.repositories.map(repo => [repo.repository_id, {
    from: props.day.from, events: repo.events, pull_requests: repo.pull_requests, workers: repo.workers,
    known: repo.merges_complete || repo.events.length > 0 || repo.workers.length > 0,
  }])));
  const from = computed(() => Date.parse(props.day.from));
  const to = computed(() => Date.parse(props.day.to));
  const shown = computed(() => new Set(props.projects.map(row => row.id)));
  const visible = computed((): FactoryDayV1 => ({ ...props.day, repositories: props.day.repositories.filter(repo => shown().has(repo.repository_id)) }));
  const reel = computed(() => dayReel(from(), to(), visible().repositories.flatMap(repo => [
    ...repo.events.filter(event => Date.parse(event.at) >= from()).map(event => Date.parse(event.at)), ...repo.workers.map(worker => Date.parse(worker.at)),
  ])));
  const player = createReelPlayer(reel);
  const time = computed(() => (player.atEnd() ? to() : Math.round(reel().timeAt(player.at()))));
  // The page opens at the chosen moment as soon as its day is here. After that the time belongs to the reader.
  let opening = untracked(() => props.start);
  effect(() => {
    if (opening === null || opening < from() || opening >= to()) return;
    const at = opening;
    opening = null;
    untracked(() => player.seek(reel().positionOf(at)));
  });
  /** The pictures change only at a record, and the canvas on each step. */
  const seen = computed(() => [...records().values()].reduce((sum, day) => sum + eventsUntil(day, time()), 0));
  const scenes = computed((): readonly CampusScene[] => {
    seen();
    const at = untracked(time);
    return props.projects.map((row) => {
      const record = records().get(row.id);
      return project({ id: row.id, label: row.name }, row.color, record?.known ? record : null, at);
    });
  });
  const workers = (): CampusWorker[] => props.projects.flatMap((row, repo) => (records().get(row.id)?.workers ?? [])
    .map(worker => ({ id: worker.id, repo, agent: worker.agent, since: Date.parse(worker.at) }))
    // A start on an issue is a moment. No record says how long the work went on, so the worker does not stay in the picture.
    .filter(({ since }) => !player.atEnd() && since <= time() && player.at() - reel().positionOf(since) < MOMENT_MS));
  const waits = (): number[] => props.projects.flatMap((row, i) =>
    (row.waits.length > 0 && props.end === "now" && player.atEnd() ? [i] : []));
  /** A state without a time of its own is in its place at once. Only a record with a time moves. */
  const timed = computed(() => new Set(props.day.repositories.flatMap(repo =>
    repo.events.filter(event => event.timed).map(event => `${repo.repository_id}:${event.pull_request}:${Date.parse(event.at)}`))));
  const age = (since: number, repo: string, pull: number | null): number =>
    (player.atEnd() || since < from() || (pull !== null && !timed().has(`${repo}:${pull}:${since}`)) ? FLIGHT_MS * 2 : ((player.at() - reel().positionOf(since)) / MOMENT_MS) * FLIGHT_MS);

  const captions = computed(() => dayCaptions(visible(), name).map(caption => ({ ...caption, place: reel().positionOf(caption.time) })));
  /** The newest record while the picture rests; the record of the moment while it plays. */
  const caption = computed(() => {
    if (player.atEnd()) return captions().at(-1) ?? null;
    const now = player.at();
    return captions().filter(row => row.place <= now && now - row.place < MOMENT_MS)
      .sort((a, b) => b.rank - a.rank || b.place - a.place)[0] ?? null;
  });

  const width = signal(0);
  const marks = computed((): readonly Mark[] => {
    const scale = width() / reel().length;
    const groups: { place: number; moments: HomeMoment[] }[] = [];
    for (const moment of dayMoments(visible())) {
      const place = reel().positionOf(moment.time);
      const last = groups.at(-1);
      if (last && (place - last.place) * scale < MARK_WIDTH) last.moments.push(moment);
      else groups.push({ place, moments: [moment] });
    }
    return groups.map(group => ({ ...group, kind: group.moments.find(row => row.kind === "merged")?.kind ?? group.moments[0]!.kind }));
  });
  const markWords = (mark: Mark) => mark.moments.map(row =>
    `${localTimeWords(row.time, row.time)} ${t(`home.day.moment.${row.kind}` as OperatorMessageKey, { project: name(row.repository), number: row.pull })}`).join(t("home.day.join"));
  const clock = () => (player.atEnd() && props.end !== "stopped" ? t(props.end === "now" ? "home.day.now" : "home.day.end") : localTimeWords(time(), time()));

  let hits: CampusHit[] = [];
  return (
    <View testID="home-factory" class="overflow-hidden rounded-lg" style={{ backgroundColor: colors.night }}>
      <View class="relative" style={{ height: props.height }}>
        <Canvas
          testID="home-factory-picture"
          class="flex-1"
          accessibilityLabel={t("home.day.picture")}
          onPress={(event) => {
            if (!event) return;
            const { x, y } = event.position;
            const target = hits.filter(hit => Math.abs(x - hit.x) <= hit.radius && Math.abs(y - hit.y) <= hit.radius)
              .sort((a, b) => Math.hypot(x - a.x, y - a.y) - Math.hypot(x - b.x, y - b.y))[0];
            if (target) props.onOpenProject(target.id, player.atEnd() ? null : time());
          }}
          draw={(cx, size) => {
            hits = drawCampus(cx, size.width, size.height, {
              repos: scenes(), workers: workers(), waits: waits(), at: time(), age, still: reduceMotion(), density: pixelRatio(), zoom: 1, pan: { x: 0, y: 0 },
              labels: { home: t("campus.you"), test: t("campus.test"), dock: t("campus.pad"), other: t("campus.other"), merged: t("line.stage.merged") },
            });
          }}
        />
      </View>
      <If when={hasRecords(visible())}>
      <View class="relative h-8 flex-row items-center justify-center px-28">
        <If when={caption()}>{row => (
          <View testID="home-factory-caption" class="min-w-0 flex-row items-center gap-2">
            <Text class="shrink-0 font-mono text-sm tabular-nums" style={{ color: colors.steel }}>{localTimeWords(row().time, row().time)}</Text>
            <Text class="shrink-0 text-sm font-semibold" style={{ color: row().tone === "merged" ? colors.green : row().tone === "trouble" ? colors.trouble : colors.paper }}>{row().words}</Text>
            <If when={row().title}>{title => <Text class="min-w-0 shrink text-sm line-clamp-1" style={{ color: colors.roof }}>{title()}</Text>}</If>
          </View>
        )}</If>
        <If when={!player.atEnd()}>
          <Button testID="home-factory-rest" size="xs" variant="secondary" class="absolute right-3 top-1" onPress={player.rest}>
            {t(props.end === "now" ? "home.day.toNow" : "home.day.toEnd")}
          </Button>
        </If>
      </View>
      <View class="flex-row items-center gap-3 px-3 pb-3 pt-1">
        <Button testID="home-factory-play" size="sm" class="min-w-28" onPress={player.toggle}>
          <Icon name={player.playing() ? "pause" : "play"} />
          {player.playing() ? t("line.pause") : t(player.atEnd() ? "home.day.play" : "home.day.resume")}
        </Button>
        <Text testID="home-factory-clock" class="w-12 shrink-0 text-center font-mono text-sm font-semibold tabular-nums" style={{ color: colors.paper }}>{clock()}</Text>
        <View class="min-w-0 flex-1" onLayout={({ bounds }) => width.set(bounds.size.width)}>
          <View class="relative h-7">
            <Each of={marks()} key={mark => mark.moments[0]!.id}>
              {mark => (
                <View
                  testID={`home-moment-${mark().moments[0]!.id}`}
                  role="button"
                  focusable
                  accessibilityLabel={markWords(mark())}
                  onPress={() => player.seek(mark().place + MOMENT_MS / 2)}
                  class="absolute bottom-0 h-7 min-w-7 flex-row items-end justify-center rounded-sm hover:bg-white/10 active:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring"
                  style={{ left: Math.min(Math.max(0, (mark().place / reel().length) * width() - 14), Math.max(0, width() - 28)) }}
                >
                  <If when={mark().kind === "merged"} else={<PixelArt name="bug" />}><RocketMark /></If>
                  <If when={mark().moments.length > 1}>
                    <Text class="text-xs font-semibold tabular-nums" style={{ color: colors.paper }}>{String(mark().moments.length)}</Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
          <Slider
            testID="home-factory-time"
            accessibilityLabel={t("line.time")}
            min={0} max={Math.round(reel().length)} step={100}
            value={Math.round(player.at())}
            onChange={value => player.seek(Number(value))}
          />
        </View>
      </View>
      </If>
    </View>
  );
}
