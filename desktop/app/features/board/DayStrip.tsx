import { Canvas, computed, pixelRatio, signal, Text, View } from "nsh";
import type { DayEventKind, DayEventV1 } from "@rh/core/board/day";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { campus as colors } from "../../theme/campus";
import { Button, Icon, Slider } from "../../ui";
import { MOMENT_MS } from "../home/home-reel";
import { PixelArt } from "./PixelArt";
import { SPEEDS, type createPlayback } from "./playback";

/** Two marks stay this far apart; closer moments share one mark. */
const MARK_WIDTH = 30;
const MOMENTS: ReadonlySet<DayEventKind> = new Set(["merged", "check_failed", "review_returned"]);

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

/** The day, play, the time and the speed in one row, with the words and the marks of Home. */
export function DayStrip(props: {
  readonly play: ReturnType<typeof createPlayback>;
  /** The events that get a mark: merges, failed checks and returned reviews. */
  readonly events: readonly DayEventV1[];
  readonly name: string;
  readonly isToday: boolean;
  /** Without records, only the day can change. */
  readonly ready: boolean;
  readonly onBack: (() => void) | null;
  readonly onNext: (() => void) | null;
}) {
  const play = props.play;
  const width = signal(0);
  const marks = computed(() => {
    const scale = width() / play.length();
    const groups: { place: number; events: DayEventV1[] }[] = [];
    for (const event of props.events) {
      if (!MOMENTS.has(event.kind)) continue;
      const place = play.placeOf(Date.parse(event.at));
      const last = groups.at(-1);
      if (last && (place - last.place) * scale < MARK_WIDTH) last.events.push(event);
      else groups.push({ place, events: [event] });
    }
    return groups;
  });
  const words = (events: readonly DayEventV1[]) => events.map((event) =>
    `${localTimeWords(event.at, Date.parse(event.at))} #${event.pull_request} ${t(`line.event.${event.kind}` as OperatorMessageKey)}`).join(t("home.day.join"));
  return (
    <View testID="line-controls" class="h-16 flex-row items-center gap-3 rounded-lg px-3" style={{ backgroundColor: colors.night }}>
      <View class="shrink-0 flex-row items-center gap-1">
        <Button size="icon-sm" variant="secondary" testID="line-day-back" accessibilityLabel={t("line.day.back")} disabled={props.onBack === null} onPress={() => props.onBack?.()}>
          <Icon name="chevron-left" />
        </Button>
        <Text testID="line-day" class="min-w-16 text-center text-sm font-semibold tabular-nums" style={{ color: colors.paper }}>{props.name}</Text>
        <Button size="icon-sm" variant="secondary" testID="line-day-next" accessibilityLabel={t("line.day.next")} disabled={props.onNext === null} onPress={() => props.onNext?.()}>
          <Icon name="chevron-right" />
        </Button>
      </View>
      <If when={props.ready}>
        <Button testID="line-play" size="sm" class="min-w-28" onPress={play.toggle}>
          <Icon name={play.playing() ? "pause" : "play"} />
          {play.playing() ? t("line.pause") : t(play.atEnd() ? "home.day.play" : "home.day.resume")}
        </Button>
        <Text testID="line-clock" class="w-12 shrink-0 text-center font-mono text-sm font-semibold tabular-nums" style={{ color: colors.paper }}>{localTimeWords(play.at(), play.at())}</Text>
        <View class="min-w-0 flex-1" onLayout={({ bounds }) => width.set(bounds.size.width)}>
          <View class="relative h-7">
            <Each of={marks()} key={(mark) => mark.events[0]!.id}>
              {(mark) => (
                <View
                  testID={`line-moment-${mark().events[0]!.id}`}
                  role="button"
                  focusable
                  accessibilityLabel={words(mark().events)}
                  onPress={() => play.show(mark().place + MOMENT_MS / 2)}
                  class="absolute bottom-0 h-7 min-w-7 flex-row items-end justify-center rounded-sm hover:bg-white/10 active:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring"
                  style={{ left: Math.min(Math.max(0, (mark().place / play.length()) * width() - 14), Math.max(0, width() - 28)) }}
                >
                  <If when={mark().events.some((event) => event.kind === "merged")} else={<PixelArt name="bug" />}><RocketMark /></If>
                  <If when={mark().events.length > 1}>
                    <Text class="text-xs font-semibold tabular-nums" style={{ color: colors.paper }}>{String(mark().events.length)}</Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
          <Slider
            testID="line-time"
            accessibilityLabel={t("line.time")}
            min={0} max={Math.round(play.length())} step={100}
            value={Math.round(play.place())}
            onChange={(value) => {
              play.dragging.set(true);
              play.show(Number(value));
            }}
            onChangeEnd={() => play.dragging.set(false)}
          />
        </View>
        <Button testID="line-live" size="sm" variant="secondary" disabled={play.atEnd()} onPress={play.live}>
          {t(props.isToday ? "home.day.toNow" : "home.day.toEnd")}
        </Button>
        <Button testID="line-speed" size="sm" variant="secondary" class="w-12" accessibilityLabel={`${t("line.speed")} ${play.speed()}×`}
          onPress={() => play.speed.update((now) => SPEEDS[(SPEEDS.indexOf(now) + 1) % SPEEDS.length]!)}>
          {`${play.speed()}×`}
        </Button>
      </If>
    </View>
  );
}
