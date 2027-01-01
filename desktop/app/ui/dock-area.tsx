import { DockArea as BaseDockArea, type DockAreaProps } from "nsh/base";
export type { DockAreaLayout, DockAreaRef, DockNode } from "nsh/base";

export function DockArea(props: DockAreaProps) {
  return (
    <BaseDockArea
      groupClass="border border-border rounded-lg overflow-hidden bg-background"
      tabBarClass="bg-muted h-9"
      tabClass="px-3 items-center justify-center"
      contentClass="p-2"
      handleClass="bg-border"
      dropIndicatorClass="bg-accent"
      {...props}
    />
  );
}
