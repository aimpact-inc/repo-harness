import { Text, View, type JSX } from "nsh";
import { DockArea as BaseDockArea, type DockAreaProps } from "nsh/base";
export type { DockAreaLayout, DockAreaRef, DockNode } from "nsh/base";

/**
 * The app keeps the tabs of all panes in one strip of its own, so a pane has a header with the one it shows, and a
 * single pane (`single`) has none. Panes side by side on one surface: a hairline between them, no card around each. `nsh/base` lays a panel over its
 * content frame, so a padding on `contentClass` does nothing; the panel insets its own content.
 */
export function DockArea(props: DockAreaProps & { readonly single?: boolean }) {
  return (
    <BaseDockArea
      groupClass="bg-background"
      tabBarClass={props.single ? "hidden" : "h-9 shrink-0 flex-row items-center border-b border-hairline"}
      tabClass="hidden h-9 selected:flex"
      handleClass="bg-border group-hover:bg-ring group-active:bg-ring"
      dropIndicatorClass="rounded-md border border-ring bg-accent/50"
      {...props}
    />
  );
}

/** The header of a pane, and its drag handle. The pane that has the keyboard shows the accent line. */
export function DockTabLabel(props: {
  readonly label: string;
  readonly active: boolean;
  readonly focused: boolean;
  readonly testID?: string;
  /** A click on the tab of the pane that already shows; `DockArea` reports only a change. */
  readonly onReselect?: () => void;
  readonly onContextMenu?: (event: { readonly pagePosition: { x: number; y: number } }) => void;
  /** The mark before the label. */
  readonly children?: JSX.Element;
}) {
  return (
    <View testID={props.testID} class="h-9 flex-row items-center gap-2 px-3" onContextMenu={props.onContextMenu}
      onMouseUp={event => { if (event.button === "left" && props.active) props.onReselect?.(); }}>
      <If when={props.focused}>
        <View class="absolute inset-x-0 top-0 h-0.5 bg-primary" />
      </If>
      {props.children}
      <Text class={`text-sm font-medium line-clamp-1 ${props.active && props.focused ? "text-foreground" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </View>
  );
}
