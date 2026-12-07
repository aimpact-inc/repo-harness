import { reduceMotion, View } from "nsh";
import { cn } from "./utils";

/** shadcn/ui's Skeleton: an `accent` block pulsing while content loads (still under reduced motion). */
export function Skeleton(props: { class?: string }) {
  return (
    <View
      accessibilityElementsHidden
      class={cn("h-4 rounded-md bg-accent", reduceMotion() ? "" : "animate-pulse", props.class)}
    />
  );
}
