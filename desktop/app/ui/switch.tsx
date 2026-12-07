import { Text } from "nsh";
import { Switch as BaseSwitch } from "nsh/base";
import { cn, focusRing, motion } from "./utils";

export interface SwitchProps {
  checked?: boolean;
  disabled?: boolean;
  /** Its label, after the track and part of the control. */
  label?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
  onChange?: (checked: boolean) => void;
}

/** shadcn/ui's Switch on `nsh/base`'s: a 32 × 18 pt track, `primary` when on, the thumb sliding across. */
export function Switch(props: SwitchProps) {
  return (
    <BaseSwitch
      testID={props.testID}
      checked={Boolean(props.checked)}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      onChange={(e) => props.onChange?.(e.checked)}
      class={cn("flex-row items-center gap-2 rounded-full disabled:opacity-50", focusRing)}
      trackClass={cn(
        "h-[18px] w-8 flex-row items-center rounded-full border border-transparent bg-input px-px shadow-xs dark:bg-input/80",
        "checked:bg-primary dark:checked:bg-primary",
        motion.color,
      )}
      thumbClass={cn(
        "size-4 rounded-full bg-background dark:bg-foreground checked:translate-x-3.5 dark:checked:bg-primary-foreground",
        motion.thumb,
      )}
    >
      <If when={Boolean(props.label)}>
        <Text class="text-sm font-medium leading-snug text-foreground">{props.label}</Text>
      </If>
    </BaseSwitch>
  );
}
