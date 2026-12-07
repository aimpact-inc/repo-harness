import { type JSX } from "nsh";
import { HoverCard as BaseHoverCard } from "nsh/base";
import { popupSurface } from "./popup";
import { cn, motion } from "./utils";

export interface HoverCardProps {
  trigger: JSX.Element;
  placement?: "top" | "bottom" | "left" | "right";
  testID?: string;
  /** Width and layout (`w-64` by default). */
  class?: string;
  children?: JSX.Element;
}

/** shadcn/ui's HoverCard on `nsh/base`'s: a preview on hover, on the kit's popup surface. */
export function HoverCard(props: HoverCardProps) {
  return (
    <BaseHoverCard
      testID={props.testID}
      placement={props.placement ?? "bottom"}
      offset={4}
      trigger={props.trigger}
      popupClass={cn(popupSurface, "w-64 gap-2 p-4", props.class)}
      popupStartingClass={motion.popupHidden}
      popupEndingClass={motion.popupHidden}
    >
      {props.children}
    </BaseHoverCard>
  );
}
