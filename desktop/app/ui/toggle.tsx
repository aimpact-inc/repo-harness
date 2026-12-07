import { type JSX } from "nsh";
import { Toggle as BaseToggle, ToggleGroup as BaseToggleGroup } from "nsh/base";
import { cn, focusRing, Foreground, motion, renderContent } from "./utils";

export interface ToggleProps {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  variant?: "default" | "outline";
  size?: "default" | "sm" | "lg";
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  children?: JSX.Element;
}

const SIZES = { default: "h-9 min-w-9 px-2", sm: "h-8 min-w-8 px-1.5", lg: "h-10 min-w-10 px-2.5" } as const;

/** shadcn/ui's Toggle on `nsh/base`'s: a two-state button, `accent` while on. */
export function Toggle(props: ToggleProps) {
  return (
    <BaseToggle
      testID={props.testID}
      pressed={props.pressed}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      onChange={(e) => props.onPressedChange(e.pressed)}
      class={cn(
        "flex-row items-center justify-center gap-2 rounded-md hover:bg-muted disabled:opacity-50",
        props.variant === "outline" && "border border-input shadow-xs hover:bg-accent",
        props.pressed && "bg-accent",
        SIZES[props.size ?? "default"],
        motion.color,
        focusRing,
      )}
    >
      <Foreground.Provider value={props.pressed ? "text-accent-foreground" : "text-foreground"}>
        {() => renderContent(props.children, cn("text-sm font-medium", props.pressed ? "text-accent-foreground" : "text-foreground"))}
      </Foreground.Provider>
    </BaseToggle>
  );
}

/** Toggles in one row (shadcn/ui's ToggleGroup): arrow keys move between them. */
export function ToggleGroup(props: { testID?: string; children?: JSX.Element }) {
  return (
    <BaseToggleGroup testID={props.testID} class="flex-row items-center gap-1">
      {props.children}
    </BaseToggleGroup>
  );
}
