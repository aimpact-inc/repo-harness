import { signal, type JSX } from "nsh";
import { ContextMenu as BaseContextMenu } from "nsh/base";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
} from "./dropdown-menu";
import { trackOverlay } from "./overlay";
import { popupSurface } from "./popup";
import { cn, motion } from "./utils";

export interface ContextMenuProps {
  /** The area a right click (Ctrl-click, Shift+F10, the Menu key, a held finger) opens the menu on. */
  trigger: JSX.Element;
  disabled?: boolean;
  testID?: string;
  onOpenChange?: (open: boolean) => void;
  /** Its items: the same parts as a `DropdownMenu`'s. */
  children?: JSX.Element;
}

/**
 * shadcn/ui's ContextMenu on `nsh/base`'s, opening at the pointer with the kit's popup surface. Like `DropdownMenu`, it
 * leaves at once (no exit transition), so a dialog one of its items opens takes the first Escape.
 */
export function ContextMenu(props: ContextMenuProps) {
  const shown = signal(false);
  trackOverlay(() => shown());
  return (
    <BaseContextMenu
      testID={props.testID}
      disabled={Boolean(props.disabled)}
      trigger={props.trigger}
      popupClass={cn(popupSurface, "min-w-32 p-1")}
      popupStartingClass={motion.popupHidden}
      onOpenChange={(e) => {
        shown.set(e.open);
        props.onOpenChange?.(e.open);
      }}
    >
      {props.children}
    </BaseContextMenu>
  );
}

// shadcn/ui names a context menu's parts apart from a dropdown's; in NSH they are the same `nsh/base` menu parts.
export const ContextMenuItem = DropdownMenuItem;
export const ContextMenuCheckboxItem = DropdownMenuCheckboxItem;
export const ContextMenuLabel = DropdownMenuLabel;
export const ContextMenuSeparator = DropdownMenuSeparator;
export const ContextMenuShortcut = DropdownMenuShortcut;
export const ContextMenuSub = DropdownMenuSub;
