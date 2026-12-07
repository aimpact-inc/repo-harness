import { View } from "nsh";
import { cn } from "./utils";

/** shadcn/ui's Separator: a 1 pt `border` rule, decorative. */
export function Separator(props: { orientation?: "horizontal" | "vertical"; class?: string }) {
  return (
    <View
      accessibilityElementsHidden
      class={cn("shrink-0 bg-border", props.orientation === "vertical" ? "h-full w-px" : "h-px w-full", props.class)}
    />
  );
}
