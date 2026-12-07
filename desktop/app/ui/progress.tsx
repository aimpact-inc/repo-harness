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

/** shadcn/ui's Progress: an 8 pt `primary/20` rail with a `primary` run, read as one progress bar with its value in words. */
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
          trackClass="h-2 w-full overflow-hidden rounded-full bg-primary/20"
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
