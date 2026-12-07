import { View, type JSX } from "nsh";
import { Button, type ButtonProps } from "./button";
import { TextareaBase, type TextareaProps } from "./textarea";
import { cn, focusWithinRing, motion } from "./utils";

export interface InputGroupProps {
  invalid?: boolean;
  disabled?: boolean;
  testID?: string;
  /** Layout, and the corner radius where a screen rounds it further (the chat composer's `rounded-2xl`). */
  class?: string;
  children?: JSX.Element;
}

/**
 * shadcn/ui's InputGroup: one field frame around a borderless control and its addons (a hint, a send button), ringed
 * while anything inside has the focus.
 */
export function InputGroup(props: InputGroupProps) {
  return (
    <View
      testID={props.testID}
      class={cn(
        "min-w-0 rounded-md border bg-transparent shadow-xs dark:bg-input/30",
        props.invalid ? "border-destructive ring-[3px] ring-destructive/20" : "border-input",
        motion.color,
        focusWithinRing,
        props.disabled ? "opacity-50" : "",
        props.class,
      )}
    >
      {props.children}
    </View>
  );
}

/** The group's borderless multi-line input (`InputGroupTextarea`), growing with its text up to a limit. */
export function InputGroupTextarea(props: TextareaProps) {
  return <TextareaBase {...props} frame="min-h-12 max-h-60 self-stretch bg-transparent px-3 pt-3 pb-1" />;
}

export interface InputGroupAddonProps {
  /** `block-end`: a row under the control (shadcn/ui's chat composer); `inline-end`: at the control's end. */
  align?: "block-end" | "inline-end";
  class?: string;
  children?: JSX.Element;
}

export function InputGroupAddon(props: InputGroupAddonProps) {
  return (
    <View
      class={cn(
        "flex-row items-center gap-2",
        props.align === "inline-end" ? "pr-2" : "min-h-11 px-3 pb-2",
        props.class,
      )}
    >
      {props.children}
    </View>
  );
}

/** A button in an addon: `xs` / `icon-xs` by default, and round for the composer's Send / Stop (`class="rounded-full"`). */
export function InputGroupButton(props: ButtonProps) {
  return <Button {...props} variant={props.variant ?? "ghost"} size={props.size ?? "icon-xs"} />;
}
