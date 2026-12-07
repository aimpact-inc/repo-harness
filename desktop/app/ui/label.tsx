import { Text, View } from "nsh";
import { cn } from "./utils";

export interface LabelProps {
  /** Marks a required field with a `*` after the text. */
  required?: boolean;
  disabled?: boolean;
  class?: string;
  children: string;
}

/** shadcn/ui's Label: `text-sm font-medium`, beside or above its control. */
export function Label(props: LabelProps) {
  return (
    <View class={cn("flex-row items-center gap-1", props.disabled ? "opacity-50" : "", props.class)}>
      <Text class="text-sm font-medium leading-snug text-foreground">{props.children}</Text>
      <If when={props.required}>
        <Text accessibilityElementsHidden class="text-sm font-medium leading-snug text-danger-text">*</Text>
      </If>
    </View>
  );
}
