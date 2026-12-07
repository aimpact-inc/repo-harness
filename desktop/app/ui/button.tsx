import { type JSX, type ViewRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Spinner } from "./spinner";
import { cn, focusRing, Foreground, motion, renderContent } from "./utils";

/**
 * shadcn/ui's variants, plus `overlay` (kit extension): a transparent hit area over a picture (a pixel scene). It draws
 * no fill, so the picture under it stays visible, and only a ring: on hover a two-tone ring, a `foreground` border inside
 * a `card` halo, so one of the two tones holds `3:1` on any pixel under it; `primary` while selected.
 */
export type ButtonVariant = "default" | "destructive" | "outline" | "secondary" | "ghost" | "link" | "overlay";
export type ButtonSize = "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";

// shadcn/ui new-york v4 `buttonVariants`, split into the box (the `nsh/base` Button) and its label's color, since a
// native text takes no color from its parent.
const VARIANT_BOX: Readonly<Record<ButtonVariant, string>> = {
  // A selected box keeps the accent fill under the pointer: its label is `accent-foreground`, unreadable on `primary`.
  default: "bg-primary shadow-xs hover:bg-primary/90 selected:hover:bg-accent dark:selected:hover:bg-accent",
  destructive:
    "bg-destructive shadow-xs hover:bg-destructive/90 selected:hover:bg-accent dark:selected:hover:bg-accent focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:focus-visible:ring-destructive/40",
  outline:
    "border border-border bg-background shadow-xs hover:bg-accent dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  secondary: "bg-secondary shadow-xs hover:bg-secondary/80",
  ghost: "hover:bg-accent dark:hover:bg-accent/50",
  // No hover fade: `opacity-80` took the link label under 4.5:1 on a row's hover wash. The underline marks it.
  link: "",
  overlay: "border-2 hover:border-foreground hover:ring-2 hover:ring-card selected:border-primary",
};

const VARIANT_TEXT: Readonly<Record<ButtonVariant, string>> = {
  default: "text-primary-foreground",
  destructive: "text-white",
  outline: "text-foreground",
  secondary: "text-secondary-foreground",
  ghost: "text-foreground",
  link: "text-link underline",
  overlay: "text-foreground",
};

const SIZE_BOX: Readonly<Record<ButtonSize, string>> = {
  default: "h-9 px-4 gap-2",
  xs: "h-6 px-2 gap-1",
  sm: "h-8 px-3 gap-1.5",
  lg: "h-10 px-6 gap-2",
  icon: "size-9",
  "icon-xs": "size-6",
  "icon-sm": "size-8",
  "icon-lg": "size-10",
};

/** shadcn/ui's `buttonVariants`: the box classes of a button, for a trigger that is not a `Button` itself. */
export function buttonVariants(options: { variant?: ButtonVariant; size?: ButtonSize } = {}): string {
  const variant = options.variant ?? "default";
  const size = options.size ?? "default";
  return cn(
    "flex-row shrink-0 items-center justify-center rounded-md border border-transparent",
    variant === "link" || variant === "overlay" ? "" : motion.press,
    motion.color,
    focusRing,
    SIZE_BOX[size],
    VARIANT_BOX[variant],
    variant === "overlay" ? "" : "selected:bg-accent",
    "disabled:opacity-50",
    // Dark `accent` matches the `secondary` fill and the outline's `input/30`: a selected button there takes `input`.
    // A link keeps `accent`, since its `link` text on `input` falls below 4.5:1.
    variant === "link" || variant === "overlay" ? "" : "dark:selected:bg-input",
  );
}

function variantText(variant: ButtonVariant, selected = false): string {
  if (selected && (variant === "default" || variant === "destructive")) {
    return "text-accent-foreground";
  }
  return VARIANT_TEXT[variant];
}

/** The label classes of a button: its variant's color, at its size. */
export function buttonText(options: { variant?: ButtonVariant; size?: ButtonSize; selected?: boolean } = {}): string {
  const size = options.size ?? "default";
  return cn(size === "xs" ? "text-xs" : "text-sm", "font-medium", variantText(options.variant ?? "default", Boolean(options.selected)));
}

export interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  /** Work it started is going on: a `Spinner` before the label, the button disabled. */
  loading?: boolean;
  /** Shown as chosen (what it opens is open, or it is the current one of a few). */
  selected?: boolean;
  /** For a button that shows something (a disclosure, a menu): whether it is shown now (`aria-expanded`). */
  expanded?: boolean;
  /** It opens a menu or popover (`aria-haspopup`); `expanded` then says whether it is open. */
  hasPopup?: boolean;
  /** `link` for a button that opens a page outside the app (a URL, an issue on GitHub; shadcn/ui's `<Button asChild><a>`): screen readers list it with the links. */
  role?: "button" | "link";
  /** Required for the icon sizes, which have no text to read. */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
  /** Layout only (width, flex, margin): the look comes from `variant` and `size`. */
  class?: string;
  /** Forwarded to the base button, so that an owner can give it the focus back. */
  ref?: ViewRef | ((node: ViewRef) => void);
  onPress?: () => void;
  /** Text, a Lucide `Icon`, or both (`<Icon name="plus" />Add`). */
  children?: JSX.Element;
}

/**
 * shadcn/ui's Button on `nsh/base`'s `Button`, which owns press, focus, keyboard and accessibility. The default cursor,
 * never `cursor-pointer` (NSH Design Guides: a pointing hand is for links).
 */
export function Button(props: ButtonProps) {
  const variant = () => props.variant ?? "default";
  const size = () => props.size ?? "default";
  const selected = () => Boolean(props.selected);
  const text = () => buttonText({ variant: variant(), size: size(), selected: selected() });
  return (
    <BaseButton
      testID={props.testID}
      disabled={Boolean(props.disabled || props.loading)}
      busy={Boolean(props.loading)}
      selected={selected()}
      expanded={props.expanded}
      hasPopup={props.hasPopup}
      role={props.role}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      onPress={props.onPress}
      ref={props.ref}
      class={cn(buttonVariants({ variant: variant(), size: size() }), props.class)}
    >
      <Foreground.Provider value={variantText(variant(), selected())}>
        <If when={props.loading}>
          <Spinner />
        </If>
        {() => renderContent(props.children, text())}
      </Foreground.Provider>
    </BaseButton>
  );
}
