import { type JSX } from "nsh";
import { ResizablePanel as BaseResizablePanel, ResizablePanelGroup as BaseResizablePanelGroup } from "nsh/base";
import { cn } from "./utils";

export interface ResizablePanelGroupProps {
  direction?: "horizontal" | "vertical";
  /** What screen readers call each handle. */
  handleAccessibilityLabel: string;
  testID?: string;
  class?: string;
  onResize?: (sizes: number[]) => void;
  /** `ResizablePanel`s: a handle sits between each two. */
  children?: JSX.Element;
}

/**
 * shadcn/ui's ResizablePanelGroup on `nsh/base`'s: the handles between panels (shadcn/ui's `ResizableHandle`) are its
 * own, drawn as a 1 pt `border` rule that turns `ring` under the pointer and while dragged.
 */
export function ResizablePanelGroup(props: ResizablePanelGroupProps) {
  return (
    <BaseResizablePanelGroup
      testID={props.testID}
      axis={props.direction === "vertical" ? "vertical" : "horizontal"}
      class={cn("flex-1", props.class)}
      handleClass={cn(
        props.direction === "vertical" ? "h-px" : "w-px",
        "bg-border group-hover:bg-ring group-active:bg-ring",
      )}
      handleAccessibilityLabel={props.handleAccessibilityLabel}
      onResize={(e) => props.onResize?.(e.sizes)}
    >
      {props.children}
    </BaseResizablePanelGroup>
  );
}

export const ResizablePanel = BaseResizablePanel;
