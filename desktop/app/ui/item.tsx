import { Text, View, type JSX } from "nsh";
import { cn, focusRing, motion, renderContent } from "./utils";

/**
 * shadcn/ui's variants, plus `warning` (kit extension, as on `Card`): a row that waits on the user, outlined in
 * `warning-text` (the `warning` fill is under the `3:1` an outline needs on the page).
 */
export type ItemVariant = "default" | "outline" | "muted" | "warning";
export type ItemSize = "default" | "sm";

const VARIANT_CLASSES: Readonly<Record<ItemVariant, string>> = {
  default: "border-transparent bg-transparent",
  outline: "border-border",
  muted: "border-transparent bg-muted/50",
  warning: "border-warning-text",
};

export interface ItemProps {
  variant?: ItemVariant;
  size?: ItemSize;
  /** Makes the whole row a button (`role="button"`, hover and focus). */
  onPress?: () => void;
  /** The current one of a list (a sidebar's open conversation). */
  selected?: boolean;
  /** For a row that shows and hides something (a `Collapsible` trigger): whether it is shown now. */
  expanded?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
  children?: JSX.Element;
}

/**
 * shadcn/ui's Item: a row of media, content and actions (a list row, a settings row, a resource). With `onPress` the
 * row is one control.
 */
export function Item(props: ItemProps) {
  const pressable = () => props.onPress !== undefined;
  return (
    <View
      testID={props.testID}
      accessible={pressable() || props.accessibilityLabel !== undefined}
      role={pressable() ? "button" : undefined}
      focusable={pressable() && !props.disabled}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={
        pressable()
          ? { selected: Boolean(props.selected), disabled: Boolean(props.disabled), expanded: props.expanded }
          : undefined
      }
      onPress={props.disabled ? undefined : props.onPress}
      class={cn(
        "flex-row items-center rounded-md border",
        props.size === "sm" ? "gap-2.5 px-4 py-3" : "gap-4 p-4",
        VARIANT_CLASSES[props.variant ?? "default"],
        // Light washes stay at `accent/30` and `accent/50`, so a status badge or a link on the row keeps 4.5:1 while it
        // is hovered or pressed (theme.test.tsx); dark `accent` is deep enough for the full press wash.
        pressable() && cn("hover:bg-accent/30 active:bg-accent/50 dark:hover:bg-accent/50 dark:active:bg-accent", focusRing),
        props.selected && "bg-accent",
        props.disabled && "opacity-50",
        motion.color,
        props.class,
      )}
    >
      {props.children}
    </View>
  );
}

/** The row's leading media: `icon` puts a Lucide icon in a muted 32 pt tile; `default` places it as given. */
export function ItemMedia(props: { variant?: "default" | "icon"; children?: JSX.Element }) {
  return (
    <View
      class={cn(
        "shrink-0 items-center justify-center self-start",
        props.variant === "icon" && "size-8 rounded-sm border border-border bg-muted",
      )}
    >
      {props.children}
    </View>
  );
}

export function ItemContent(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("min-w-0 flex-1 gap-1", props.class)}>{props.children}</View>;
}

/**
 * The row's title: one line, cut with an ellipsis. Text, optionally with a `Badge` after it. `wrap` (kit extension)
 * shows all of it on as many lines as it needs, for a row whose text no other view shows in full.
 */
export function ItemTitle(props: { wrap?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-w-0 flex-row items-center gap-2">
      {() =>
        renderContent(
          props.children,
          cn("min-w-0 shrink text-sm font-medium leading-snug text-foreground", !props.wrap && "line-clamp-1"),
        )
      }
    </View>
  );
}

/**
 * The row's description: at most two lines, cut with an ellipsis; `wrap` (kit extension) shows all of it, as on
 * `ItemTitle`. `class` styles its text (`line-clamp-1` for one line).
 */
export function ItemDescription(props: { wrap?: boolean; class?: string; children?: JSX.Element }) {
  return (
    <View class="min-w-0 flex-row items-start gap-1">
      {() =>
        renderContent(
          props.children,
          cn("min-w-0 flex-1 text-sm text-muted-foreground", !props.wrap && "line-clamp-2", props.class),
        )
      }
    </View>
  );
}

export function ItemActions(props: { children?: JSX.Element }) {
  return <View class="shrink-0 flex-row items-center gap-2">{props.children}</View>;
}

/** Rows in one list, `ItemSeparator`s between them. */
export function ItemGroup(props: { testID?: string; class?: string; children?: JSX.Element }) {
  return <View testID={props.testID} class={cn("gap-0", props.class)}>{props.children}</View>;
}

export function ItemSeparator() {
  return <View accessibilityElementsHidden class="h-px w-full shrink-0 bg-border" />;
}

/** A section's heading over a list of items. */
export function ItemHeader(props: { children: string }) {
  return (
    <Text role="header" accessibilityLevel={2} class="text-sm font-medium text-foreground">
      {props.children}
    </Text>
  );
}
