import { cn, motion } from "./utils";

/**
 * The one popup surface of the kit (shadcn/ui's `bg-popover`, hairline border, `rounded-md`, `shadow-md`), shared by
 * `DropdownMenu`, `ContextMenu`, `Select`, `Popover` and `HoverCard`, coming in from their trigger.
 */
export const popupSurface = cn("rounded-md border border-border bg-popover shadow-md", motion.popup);

/** A menu's or a select's row: `rounded-sm`, `px-2 py-1.5`, lit by the pointer and the keyboard in `accent`. */
export const popupItem = cn(
  "min-h-8 flex-row items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-accent focus:bg-accent selected:bg-accent disabled:opacity-50",
  motion.color,
);
