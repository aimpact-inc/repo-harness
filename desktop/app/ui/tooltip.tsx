import { Text, View, type JSX } from "nsh";
import { Tooltip as BaseTooltip } from "nsh/base";
import { cn, motion } from "./utils";

export interface TooltipProps {
  /** The tip (shadcn/ui's `TooltipContent`): short text naming what its control does. */
  content: string;
  placement?: "top" | "bottom" | "left" | "right";
  /** The control it describes (shadcn/ui's `TooltipTrigger asChild`). */
  children: JSX.Element;
}

/** shadcn/ui's Tooltip: inverted (`bg-foreground`, `text-background`), `text-xs`, on hover and keyboard focus. */
export function Tooltip(props: TooltipProps) {
  return (
    <View
      tooltip={
        <BaseTooltip
          placement={props.placement ?? "top"}
          offset={4}
          class={cn("rounded-md bg-foreground px-3 py-1.5", motion.popup)}
          startingClass={motion.popupHidden}
          endingClass={motion.popupHidden}
        >
          <Text class="text-xs text-background">{props.content}</Text>
        </BaseTooltip>
      }
    >
      {props.children}
    </View>
  );
}
