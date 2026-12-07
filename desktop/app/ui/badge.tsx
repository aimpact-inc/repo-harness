import { View, type JSX } from "nsh";
import { Icon, type IconName } from "./icon";
import { cn, Foreground, renderContent } from "./utils";

/**
 * shadcn/ui's badge variants (`ghost`: no fill and no inset, muted, for a status that needs nothing from the user), plus
 * `success`, `warning`, `danger` and `info` (the kit's status tones: a `/15` tint of the theme's `success` / `warning` /
 * `destructive` / `info` with the words in the text step). `danger` is the tinted status beside `success` and `warning`;
 * `destructive` stays shadcn/ui's filled pill. A status pill always pairs its color with words, and a glyph or icon
 * where it can.
 */
export type BadgeVariant =
  | "default"
  | "secondary"
  | "destructive"
  | "outline"
  | "ghost"
  | "success"
  | "warning"
  | "danger"
  | "info";

const VARIANT_BOX: Readonly<Record<BadgeVariant, string>> = {
  default: "border-transparent bg-primary",
  secondary: "border-transparent bg-secondary",
  destructive: "border-transparent bg-destructive dark:bg-destructive/60",
  outline: "border-border",
  ghost: "border-transparent px-0",
  success: "border-transparent bg-success/15",
  warning: "border-transparent bg-warning/15",
  danger: "border-transparent bg-destructive/15",
  info: "border-transparent bg-info/15",
};

const VARIANT_TEXT: Readonly<Record<BadgeVariant, string>> = {
  default: "text-primary-foreground",
  secondary: "text-secondary-foreground",
  destructive: "text-white",
  outline: "text-foreground",
  ghost: "text-muted-foreground",
  success: "text-success-text",
  warning: "text-warning-text",
  danger: "text-danger-text",
  info: "text-info-text",
};

export interface BadgeProps {
  variant?: BadgeVariant;
  /**
   * What a screen reader reads instead of the text: the words of a status badge without its glyph (`▲ signed out` is
   * read "signed out"), or what a bare count counts.
   */
  accessibilityLabel?: string;
  testID?: string;
  /**
   * It sits over a picture (a pixel scene, kit extension): an opaque `card` pill lies under its fill, so its text holds
   * its contrast whatever pixels lie under it. `testID` names the badge; the pill under it is `<testID>-underlay`.
   */
  overPicture?: boolean;
  /** Layout only. */
  class?: string;
  /** Text, optionally led by a Lucide `Icon` (drawn at `size-3`) or a status glyph. */
  children?: JSX.Element;
}

/** shadcn/ui's Badge: a small pill of text, read as one element. */
export function Badge(props: BadgeProps) {
  const variant = () => props.variant ?? "default";
  const pill = (layout: string | undefined) => (
    <View
      testID={props.testID}
      accessible
      accessibilityLabel={props.accessibilityLabel}
      class={cn(
        "h-5 shrink-0 flex-row items-center justify-center gap-1 self-start rounded-full border px-2",
        VARIANT_BOX[variant()],
        layout,
      )}
    >
      <Foreground.Provider value={cn("size-3", VARIANT_TEXT[variant()])}>
        {() => renderContent(props.children, cn("text-xs font-medium leading-snug", VARIANT_TEXT[variant()]))}
      </Foreground.Provider>
    </View>
  );
  if (!props.overPicture) return pill(props.class);
  return (
    <View
      testID={props.testID === undefined ? undefined : `${props.testID}-underlay`}
      class={cn("self-start rounded-full bg-card", props.class)}
    >
      {pill(undefined)}
    </View>
  );
}

/**
 * A status mark (kit extension): a Lucide icon in the status's text step, so it holds `4.5:1` where a filled dot would
 * not (the `warning` fill is under `3:1`). `success`, `warning`, `destructive` and `info` are the badge tones; `accent`
 * asks for the user (brand text); `muted` is a settled or idle state; `unknown` is a state not read, a dashed ring.
 */
export type StatusTone = "success" | "warning" | "destructive" | "info" | "accent" | "muted" | "unknown";

const STATUS_MARK: Readonly<Record<StatusTone, { readonly icon: IconName; readonly color: string }>> = {
  success: { icon: "circle-check", color: "text-success-text" },
  warning: { icon: "triangle-alert", color: "text-warning-text" },
  destructive: { icon: "circle-x", color: "text-danger-text" },
  info: { icon: "circle-dot", color: "text-info-text" },
  accent: { icon: "circle-alert", color: "text-brand-text" },
  muted: { icon: "circle", color: "text-muted-foreground" },
  unknown: { icon: "circle-dashed", color: "text-muted-foreground" },
};

export interface StatusIconProps {
  tone: StatusTone;
  /** Read by screen readers; without one the mark is decorative, its words beside it. */
  accessibilityLabel?: string;
  testID?: string;
}

/** A status mark beside its words, never alone: `size-3.5`, the tone's icon in the tone's text step. */
export function StatusIcon(props: StatusIconProps) {
  return (
    <View testID={props.testID} class="shrink-0">
      <Icon
        name={STATUS_MARK[props.tone].icon}
        class={cn("size-3.5", STATUS_MARK[props.tone].color)}
        accessibilityLabel={props.accessibilityLabel}
      />
    </View>
  );
}
