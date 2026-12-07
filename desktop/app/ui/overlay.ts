import { cleanup, effect, signal, untracked } from "nsh";

const openOverlays = signal(0);

/**
 * True while any kit overlay (`Dialog`, `AlertDialog`, `Sheet`, `DropdownMenu`, `ContextMenu`, `Popover`, a `Select`’s popup) is open. Escape closes the
 * topmost overlay first, so an app action bound to Escape stays disabled meanwhile.
 */
export const overlayOpen = () => openOverlays() > 0;

/** Counts the caller's overlay as open while `open()` is true, until its owner goes. */
export function trackOverlay(open: () => boolean): void {
  let counted = false;
  const count = (next: boolean) => {
    if (next === counted) return;
    counted = next;
    openOverlays.update((n) => n + (next ? 1 : -1));
  };
  effect(() => {
    const next = open();
    untracked(() => count(next));
  });
  cleanup(() => count(false));
}
