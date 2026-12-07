import { View, type JSX } from "nsh";
import { cn, Foreground, renderContent } from "./utils";

/**
 * shadcn/ui's badge variants (`ghost`: no fill and no inset, muted, for a status that needs nothing from the user), plus
 * `success` and `warning` (the kit's status tones, on the theme's `success` / `warning` tokens). A status pill always
 * pairs its color with words, and a glyph or icon where it can.
 */
export type BadgeVariant = "default" | "secondary" | "destructive" | "outline" | "ghost" | "success" | "warning";

const VARIANT_BOX: Readonly<Record<BadgeVariant, string>> = {
  default: "border-transparent bg-primary",
  secondary: "border-transparent bg-secondary",
  destructive: "border-transparent bg-destructive dark:bg-destructive/60",
  outline: "border-border",
  ghost: "border-transparent px-0",
  success: "border-transparent bg-success/15",
  warning: "border-transparent bg-warning/15",
};

const VARIANT_TEXT: Readonly<Record<BadgeVariant, string>> = {
  default: "text-primary-foreground",
  secondary: "text-secondary-foreground",
  destructive: "text-white",
  outline: "text-foreground",
  ghost: "text-muted-foreground",
  success: "text-success-text",
  warning: "text-warning-text",
};

export interface BadgeProps {
  variant?: BadgeVariant;
  /**
   * What a screen reader reads instead of the text: the words of a status badge without its glyph (`▲ signed out` is
   * read "signed out"), or what a bare count counts.
   */
  accessibilityLabel?: string;
  testID?: string;
  /** Layout only. */
  class?: string;
  /** Text, optionally led by a Lucide `Icon` (drawn at `size-3`) or a status glyph. */
  children?: JSX.Element;
}

/** shadcn/ui's Badge: a small pill of text, read as one element. */
export function Badge(props: BadgeProps) {
  const variant = () => props.variant ?? "default";
  return (
    <View
      testID={props.testID}
      accessible
      accessibilityLabel={props.accessibilityLabel}
      class={cn(
        "h-5 shrink-0 flex-row items-center justify-center gap-1 self-start rounded-full border px-2",
        VARIANT_BOX[variant()],
        props.class,
      )}
    >
      <Foreground.Provider value={cn("size-3", VARIANT_TEXT[variant()])}>
        {() => renderContent(props.children, cn("text-xs font-medium leading-snug", VARIANT_TEXT[variant()]))}
      </Foreground.Provider>
    </View>
  );
}
