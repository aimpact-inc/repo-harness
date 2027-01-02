import { computed, effect, Image, lifecycle, reduceMotion, signal, View } from "nsh";
import { LIVE_ACTIONS, LIVE_ART, LIVE_CELL, type LiveAction, type LiveArtName } from "../../theme/factory-live-art";

/** How many times an action plays, and how long the agent then rests, so that a page with many cards stays quiet. */
const ROUNDS: Readonly<Record<LiveAction, readonly [times: number, rest: number]>> = {
  working: [3, 1_600], testing: [2, 1_000], reviewing: [2, 1_000], stuck: [2, 2_800], idle: [1, 1_500], happy: [1, 0],
};

/** All agents change their picture on the same beat, so a full page paints once for all of them and not once for each. */
const BEAT_MS = 50;

/** The frame that stands for the action when nothing moves. */
const restOf = (action: LiveAction, count: number): number => (action === "happy" ? count - 1 : 0);

/**
 * One member of the cast, in motion. `seed` puts each card out of step with the others. It stands still when it is not
 * `awake`, when the window is hidden and when the user asked for less motion.
 */
export function LiveAgent(props: {
  readonly name: LiveArtName;
  readonly action: LiveAction;
  readonly seed: number;
  readonly scale: number;
  readonly awake: boolean;
  readonly testID?: string;
}) {
  const key = computed(() => `${props.name}:${props.action}`);
  const frames = computed<readonly number[]>(() => LIVE_ART[props.name].frames[props.action]);
  const shown = signal({ key: "", frame: 0 });
  const frame = computed(() => (shown().key === key() ? shown().frame : restOf(props.action, frames().length)));
  effect(() => {
    const [now, times, action] = [key(), frames(), props.action];
    if (!props.awake || reduceMotion() || lifecycle() === "background" || times.length === 1) return;
    const [rounds, rest] = ROUNDS[action];
    let index = -1, round = 0, due = Date.now(), timer: ReturnType<typeof setTimeout>;
    const after = (time: number): void => {
      const at = Date.now();
      // The first beat at or after the time that the frame asks for. Each frame shows, also after a late timer.
      due = Math.max(due + time, at + 1);
      timer = setTimeout(step, Math.ceil(due / BEAT_MS) * BEAT_MS - at);
    };
    const step = (): void => {
      index += 1;
      if (index === times.length) {
        index = 0;
        round += 1;
      }
      shown.set({ key: now, frame: index });
      const pause = index === 0 && round > 0 && round % rounds === 0 ? rest + (props.seed % 7) * 130 : 0;
      after(times[index]! + pause);
    };
    after((props.seed * 97) % 420);
    return () => clearTimeout(timer);
  });
  const size = (cells: number, pixels: number) => cells * pixels * props.scale;
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      class="overflow-hidden"
      style={{ width: size(1, LIVE_CELL.width), height: size(1, LIVE_CELL.height) }}
    >
      <Image
        testID={props.testID === undefined ? undefined : `${props.testID}-${frame()}`}
        src={LIVE_ART[props.name].sheet}
        fadeDuration={0}
        class="absolute left-0 top-0"
        style={{
          imageRendering: "pixelated",
          width: size(LIVE_CELL.columns, LIVE_CELL.width),
          height: size(LIVE_ACTIONS.length, LIVE_CELL.height),
          transform: [
            { translateX: -size(frame(), LIVE_CELL.width) },
            { translateY: -size(LIVE_ACTIONS.indexOf(props.action), LIVE_CELL.height) },
          ],
        }}
      />
    </View>
  );
}
