import { context, Text, View, type JSX } from "nsh";
import { cn, renderContent } from "./utils";

/** `default` 24 pt of padding, `sm` 16 pt for dense panels, `xs` 12 pt for list cards and tiles. */
export type CardSize = "default" | "sm" | "xs";

/**
 * shadcn/ui's card, plus two kit variants: `muted` (a flat `muted` well: a figure tile, a quoted block) and `warning`
 * (outlined in `warning`: something that waits on the user, an approval).
 */
export type CardVariant = "default" | "muted" | "warning";

const VARIANT_CLASSES: Readonly<Record<CardVariant, string>> = {
  default: "border-border bg-card shadow-sm",
  muted: "border-transparent bg-muted",
  warning: "border-warning/60 bg-card shadow-sm",
};

const SIZE_CLASSES: Readonly<Record<CardSize, string>> = {
  default: "gap-6 p-6",
  sm: "gap-4 p-4",
  xs: "gap-2 p-3",
};

const CardSizeContext = context<CardSize>("default");

export interface CardProps {
  variant?: CardVariant;
  size?: CardSize;
  testID?: string;
  /** Layout only (width, direction, alignment, gaps between its own children). */
  class?: string;
  children?: JSX.Element;
}

/** shadcn/ui's Card: `bg-card`, a hairline border, `rounded-lg` (Paper & Ink's card radius, README § Deviations), a light shadow; it pads its parts by `size`. */
export function Card(props: CardProps) {
  const size = () => props.size ?? "default";
  return (
    <CardSizeContext.Provider value={size()}>
      <View
        testID={props.testID}
        class={cn("rounded-lg border", VARIANT_CLASSES[props.variant ?? "default"], SIZE_CLASSES[size()], props.class)}
      >
        {props.children}
      </View>
    </CardSizeContext.Provider>
  );
}

/**
 * The card's heading: title over description, with an optional `action` at its top end (shadcn/ui's `CardAction`). The
 * action keeps its width and the heading wraps beside it, so a long title never runs under it.
 */
export function CardHeader(props: { class?: string; action?: JSX.Element; children?: JSX.Element }) {
  // `in` tells whether the caller passed an action without building it a second time.
  if (!("action" in props)) return <View class={cn("gap-1.5", props.class)}>{props.children}</View>;
  return (
    <View class={cn("flex-row items-start gap-2", props.class)}>
      <View class="min-w-0 flex-1 gap-1.5">{props.children}</View>
      <View class="shrink-0">{props.action}</View>
    </View>
  );
}

export function CardTitle(props: { level?: number; children?: JSX.Element }) {
  const size = CardSizeContext();
  return (
    <Text
      role="header"
      accessibilityLevel={props.level ?? 2}
      class={cn(size === "default" ? "text-base" : "text-sm", "font-semibold leading-snug text-card-foreground")}
    >
      {props.children}
    </Text>
  );
}

export function CardDescription(props: { children?: JSX.Element }) {
  return <View>{() => renderContent(props.children, "text-sm text-muted-foreground")}</View>;
}

export function CardContent(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-3", props.class)}>{props.children}</View>;
}

export function CardFooter(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("flex-row items-center gap-2", props.class)}>{props.children}</View>;
}
