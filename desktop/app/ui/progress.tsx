import { Text, View } from "nsh";
import { Progress as BaseProgress } from "nsh/base";
import { cn } from "./utils";

export interface ProgressProps {
  /** 0 to 100; without it the bar is indeterminate (a third pulsing, still under reduced motion). */
  value?: number;
  /** What it measures: shown under the bar with `valueText`, and read by screen readers. */
  label?: string;
  /** What it measures, for screen readers, when no `label` shows. */
  accessibilityLabel?: string;
  /** The progress in words (a percentage), so it never depends on the bar alone. */
  valueText: string;
  testID?: string;
  class?: string;
}

/**
 * shadcn/ui's Progress: an 8 pt `primary/20` rail (`muted` in dark, where `primary` on `primary/20` is 2.45:1) with a
 * `primary` run, read as one progress bar with its value in words. */
export function Progress(props: ProgressProps) {
  const indeterminate = () => props.value === undefined;
  return (
    <View
      testID={props.testID}
      accessible
      role="progressbar"
      accessibilityLabel={props.label ?? props.accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: props.value, text: props.valueText }}
      class={cn("gap-1.5", props.class)}
    >
      <View accessibilityElementsHidden>
        <BaseProgress
          value={props.value ?? 0}
          indeterminate={indeterminate()}
          trackClass="h-2 w-full overflow-hidden rounded-full bg-primary/20 dark:bg-muted"
          indicatorClass={cn(
            "h-full rounded-full bg-primary",
            indeterminate() && "w-1/3 animate-pulse motion-reduce:animate-none",
          )}
        />
      </View>
      <If when={Boolean(props.label)}>
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-sm text-foreground">{props.label}</Text>
          <Text class="text-xs tabular-nums text-muted-foreground">{props.valueText}</Text>
        </View>
      </If>
    </View>
  );
}

/** One run of a `ProgressSegments` rail: its amount and its status tone. */
export interface ProgressSegment {
  value: number;
  variant: "success" | "warning" | "danger";
}

const SEGMENT_FILL: Readonly<Record<ProgressSegment["variant"], string>> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

/**
 * Kit extension: Progress's 8 pt rail split into status runs, each as wide as its share of the total (disk space by
 * judgment). Hidden from screen readers: the words beside it carry every number, so it never stands on color alone.
 */
export function ProgressSegments(props: { segments: readonly ProgressSegment[]; testID?: string; class?: string }) {
  const total = () => props.segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0);
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      class={cn("h-2 w-full flex-row overflow-hidden rounded-full bg-muted", props.class)}
    >
      {() =>
        props.segments
          .filter((segment) => segment.value > 0 && total() > 0)
          .map((segment) => (
            <View
              testID={props.testID ? `${props.testID}-${segment.variant}` : undefined}
              class={SEGMENT_FILL[segment.variant]}
              style={{ width: `${(segment.value / total()) * 100}%` }}
            />
          ))
      }
    </View>
  );
}
