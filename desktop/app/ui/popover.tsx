import { signal, type JSX } from "nsh";
import { Popover as BasePopover } from "nsh/base";
import { trackOverlay } from "./overlay";
import { popupSurface } from "./popup";
import { cn, motion } from "./utils";

export interface PopoverProps {
  /** What opens it (shadcn/ui's `PopoverTrigger asChild`). */
  trigger: JSX.Element;
  open?: boolean | null;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  testID?: string;
  /** Width and layout of the content (`w-72` by default, as shadcn/ui's). */
  class?: string;
  /** The content (shadcn/ui's `PopoverContent`). */
  children?: JSX.Element;
}

/** shadcn/ui's Popover on `nsh/base`'s: the kit's popup surface, `p-4`, anchored to its trigger. */
export function Popover(props: PopoverProps) {
  const shown = signal(Boolean(props.defaultOpen));
  trackOverlay(() => props.open ?? shown());
  return (
    <BasePopover
      testID={props.testID}
      open={props.open}
      defaultOpen={props.defaultOpen}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "center"}
      offset={4}
      trigger={props.trigger}
      popupClass={cn(popupSurface, "w-72 gap-2 p-4", props.class)}
      popupStartingClass={motion.popupHidden}
      popupEndingClass={motion.popupHidden}
      onOpenChange={(e) => {
        shown.set(e.open);
        props.onOpenChange?.(e.open);
      }}
    >
      {props.children}
    </BasePopover>
  );
}
