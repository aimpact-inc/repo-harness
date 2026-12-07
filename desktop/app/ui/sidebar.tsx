import { Text, View, type JSX, type ViewRef } from "nsh";
import { Icon, type IconName } from "./icon";
import { ScrollArea } from "./scroll-area";
import { cn, focusRing, Foreground, motion, renderContent } from "./utils";

/** shadcn/ui's Sidebar: the `sidebar` surface with its `sidebar-border` edge. Its width comes from its column. */
export function Sidebar(props: { testID?: string; class?: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class={cn("flex-1 border-r border-sidebar-border bg-sidebar", props.class)}>
      {props.children}
    </View>
  );
}

export function SidebarHeader(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-2 p-2", props.class)}>{props.children}</View>;
}

/** The scrolling middle of the sidebar. */
export function SidebarContent(props: { testID?: string; children?: JSX.Element }) {
  return (
    <ScrollArea testID={props.testID} class="flex-1" contentClass="gap-2">
      {props.children}
    </ScrollArea>
  );
}

export function SidebarFooter(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-2 p-2", props.class)}>{props.children}</View>;
}

export function SidebarSeparator() {
  return <View accessibilityElementsHidden class="mx-2 h-px shrink-0 bg-sidebar-border" />;
}

export function SidebarGroup(props: { testID?: string; children?: JSX.Element }) {
  return <View testID={props.testID} class="min-w-0 p-2">{props.children}</View>;
}

/** A group's heading, with an optional `SidebarGroupAction` at its end. */
export function SidebarGroupLabel(props: { action?: JSX.Element; children: string }) {
  return (
    <View class="h-8 shrink-0 flex-row items-center gap-2 px-2">
      <Text role="header" accessibilityLevel={2} class="flex-1 text-xs font-medium text-sidebar-foreground/70">
        {props.children}
      </Text>
      {props.action}
    </View>
  );
}

export function SidebarMenu(props: { testID?: string; children?: JSX.Element }) {
  return <View testID={props.testID} class="min-w-0 gap-1">{props.children}</View>;
}

export interface SidebarMenuButtonProps {
  /** The current page or conversation. */
  isActive?: boolean;
  icon?: IconName;
  /** `sm` 28 pt, `default` 32 pt, `lg` 48 pt (a row with a second line). */
  size?: "default" | "sm" | "lg";
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  /** Layout only (`justify-center` for an icon-only row in a collapsed rail). */
  class?: string;
  ref?: ViewRef | ((node: ViewRef) => void);
  onPress?: () => void;
  /** Its label; trailing elements (a `SidebarMenuBadge`) after it. */
  children?: JSX.Element;
}

const BUTTON_SIZES = { default: "h-8", sm: "h-7", lg: "h-12" } as const;

/** shadcn/ui's SidebarMenuButton: a row lit in `sidebar-accent` under the pointer and while active. */
export function SidebarMenuButton(props: SidebarMenuButtonProps) {
  const text = () =>
    cn(
      "min-w-0 flex-1 line-clamp-1",
      props.size === "sm" ? "text-xs" : "text-sm",
      props.isActive ? "font-medium text-sidebar-accent-foreground" : "text-sidebar-foreground",
    );
  return (
    <View
      testID={props.testID}
      ref={props.ref}
      accessible
      role="button"
      focusable={!props.disabled}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: Boolean(props.isActive), disabled: Boolean(props.disabled) }}
      onPress={props.disabled ? undefined : props.onPress}
      class={cn(
        "min-w-0 flex-row items-center gap-2 rounded-md p-2 hover:bg-sidebar-accent active:bg-sidebar-accent",
        BUTTON_SIZES[props.size ?? "default"],
        props.isActive && "bg-sidebar-accent",
        props.disabled && "opacity-50",
        motion.color,
        focusRing,
        props.class,
      )}
    >
      <Foreground.Provider value={props.isActive ? "text-sidebar-accent-foreground" : "text-sidebar-foreground"}>
        <If when={props.icon !== undefined}>
          <Icon name={props.icon!} />
        </If>
        {() => renderContent(props.children, text())}
      </Foreground.Provider>
    </View>
  );
}

/** A count or status at the end of a `SidebarMenuButton`. */
export function SidebarMenuBadge(props: { accessibilityLabel?: string; children: string }) {
  return (
    <View
      accessible={props.accessibilityLabel !== undefined}
      accessibilityLabel={props.accessibilityLabel}
      class="h-5 min-w-5 shrink-0 items-center justify-center rounded-md px-1"
    >
      <Text class="text-xs font-medium tabular-nums text-sidebar-foreground">{props.children}</Text>
    </View>
  );
}
