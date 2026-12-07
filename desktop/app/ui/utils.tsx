import { context, platform, reduceMotion, signal, Text, type JSX } from "nsh";

/** Joins the truthy class strings (shadcn/ui's `cn`, without tailwind-merge: a kit component's classes never collide). */
export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
}

/**
 * shadcn/ui's focus ring (`focus-visible:ring-[3px] focus-visible:ring-ring/50`, the border taking `ring`): drawn
 * outside the control, so a translucent fill stays intact.
 */
export const focusRing = "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

/** The same ring on a box while the field inside it has the focus (`InputGroup`). */
export const focusWithinRing = "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50";

/** Motion shared by the kit: color washes, press, popups coming in from their trigger (all off under reduced motion). */
export const motion = {
  color: "transition-colors duration-100 ease-out motion-reduce:transition-none",
  press: "transition-all duration-150 ease-out active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100",
  thumb: "transition-transform duration-200 ease-in-out motion-reduce:transition-none",
  popup: "transition-all duration-150 ease-out motion-reduce:transition-none",
  popupHidden: "opacity-0 scale-95",
} as const;

/** How a `Dialog` or a `Sheet` comes in: its layer (backdrop and panel) fades, none under reduced motion. */
export function dialogAnimation(): "fade" | "none" {
  return reduceMotion() ? "none" : "fade";
}

/**
 * Editable and selectable text on Windows uses the `font-cjk` family (`nsh.json` `tailwind.fontFamily.cjk`), so CJK
 * never renders as tofu in Segoe UI. Follows the real OS: the fallback it prevents is the OS's.
 */
export function textFont(): string {
  return platform.os === "windows" ? "font-cjk" : "";
}

/**
 * The color of the text and icons inside a control, which a component gives what it renders: `Icon` without a color of
 * its own takes it, as shadcn/ui's `[&_svg]` rules color an icon after the button's text.
 */
export const Foreground = context<string>("text-foreground");

/** Text the kit says itself (close buttons, placeholders, the spinner): English until the app supplies its own. */
export interface UiStrings {
  close: string;
  loading: string;
  select: string;
  dismiss: (title: string) => string;
}

const ENGLISH: UiStrings = {
  close: "Close",
  loading: "Loading",
  select: "Select an option",
  dismiss: (title) => `Dismiss ${title}`,
};

const strings = signal<{ read: () => UiStrings }>({ read: () => ENGLISH });

/** The app's words for the kit's own text; a function, so a language change follows reactively. */
export function setUiStrings(next: () => UiStrings): void {
  strings.set({ read: next });
}

/** The kit's own text in the app's language. */
export function uiStrings(): UiStrings {
  return strings().read();
}

/**
 * A control's content: text (a string or number, or an expression giving one) becomes a `Text` in `textClass`;
 * elements pass through. Lets a caller write `<Button><Icon name="plus" />Add</Button>` as in shadcn/ui.
 */
export function renderContent(children: JSX.Element, textClass: string): JSX.Element {
  if (typeof children === "string" || typeof children === "number") {
    return <Text class={textClass}>{String(children)}</Text>;
  }
  if (typeof children === "function") {
    const read = children as () => JSX.Element;
    return () => renderContent(read(), textClass);
  }
  if (Array.isArray(children)) {
    return children.map((child) => renderContent(child, textClass));
  }
  return children;
}
