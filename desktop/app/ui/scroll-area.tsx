import { Scroll, type JSX } from "nsh";
import type { ScrollbarTheme } from "nsh/base";
import { cn } from "./utils";

/** shadcn/ui's scroll bar: a thin rounded `border` thumb on a clear track, shown while scrolling. */
export const scrollbarTheme: ScrollbarTheme = {
  vertical: { class: "w-2.5 p-px", thumbClass: "rounded-full bg-border" },
  horizontal: { class: "h-2.5 p-px", thumbClass: "rounded-full bg-border" },
};

export interface ScrollAreaProps {
  horizontal?: boolean;
  testID?: string;
  /** The viewport's layout (`flex-1`). */
  class?: string;
  /** The content's layout (`gap-4 p-4`). */
  contentClass?: string;
  children?: JSX.Element;
}

/** shadcn/ui's ScrollArea: NSH's `Scroll` with the kit's scroll bar. */
export function ScrollArea(props: ScrollAreaProps) {
  return (
    <Scroll
      horizontal={props.horizontal}
      testID={props.testID}
      scrollbar={scrollbarTheme}
      class={cn("min-h-0", props.class)}
      contentClass={props.contentClass}
    >
      {props.children}
    </Scroll>
  );
}
