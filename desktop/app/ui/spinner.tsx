import { reduceMotion, Text, View } from "nsh";
import { Icon } from "./icon";
import { cn, uiStrings } from "./utils";

export interface SpinnerProps {
  /** Shown beside it in muted text, and what a screen reader says (a status: "Loading skills…"). */
  label?: string;
  /** What a screen reader says when no `label` shows (default: the kit's "Loading"). */
  accessibilityLabel?: string;
  /** Size and color, as on an `Icon` (`size-4` by default; the color of the control it sits in). */
  class?: string;
  testID?: string;
}

/**
 * shadcn/ui's Spinner: Lucide's `loader-circle` turning (`animate-spin`; still under reduced motion), with the kit's
 * optional `label` beside it, the whole read as one busy element.
 */
export function Spinner(props: SpinnerProps) {
  return (
    <View
      testID={props.testID}
      accessible
      role="progressbar"
      accessibilityLabel={props.label ?? props.accessibilityLabel ?? uiStrings().loading}
      accessibilityState={{ busy: true }}
      class="flex-row items-center gap-2"
    >
      <View class={cn(reduceMotion() ? "" : "animate-spin")}>
        <Icon name="loader-circle" class={props.class} />
      </View>
      <If when={Boolean(props.label)}>
        <Text class="text-sm text-muted-foreground">{props.label}</Text>
      </If>
    </View>
  );
}
