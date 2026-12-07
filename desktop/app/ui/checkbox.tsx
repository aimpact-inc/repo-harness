import { Text, View } from "nsh";
import { Checkbox as BaseCheckbox } from "nsh/base";
import { Icon } from "./icon";
import { cn, focusRing, motion } from "./utils";

export interface CheckboxProps {
  checked?: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  /** Its label, beside the box and part of the control (a press on it toggles). */
  label?: string;
  accessibilityLabel?: string;
  testID?: string;
  onChange?: (checked: boolean) => void;
}

/** shadcn/ui's Checkbox on `nsh/base`'s: a 16 pt box, `primary` with a check when on. */
export function Checkbox(props: CheckboxProps) {
  const on = () => Boolean(props.checked || props.indeterminate);
  return (
    <BaseCheckbox
      testID={props.testID}
      checked={Boolean(props.checked)}
      indeterminate={Boolean(props.indeterminate)}
      disabled={Boolean(props.disabled)}
      invalid={Boolean(props.invalid)}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={(e) => props.onChange?.(e.checked)}
      class={cn("flex-row items-center gap-2 rounded-sm disabled:opacity-50", focusRing)}
      indicatorClass={cn(
        "size-4 items-center justify-center rounded-[4px] border shadow-xs dark:bg-input/30",
        props.invalid ? "border-destructive" : "border-input",
        "checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary dark:checked:bg-primary dark:indeterminate:bg-primary",
        motion.color,
      )}
      indicator={
        <View class="items-center justify-center">
          <If when={on()}>
            <Icon name={props.indeterminate ? "minus" : "check"} class="size-3.5 text-primary-foreground" />
          </If>
        </View>
      }
    >
      <If when={Boolean(props.label)}>
        <Text class="text-sm font-medium leading-snug text-foreground">{props.label}</Text>
      </If>
    </BaseCheckbox>
  );
}
