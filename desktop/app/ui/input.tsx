import { type InputRef, type ViewRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { cn, focusRing, motion, textFont } from "./utils";

/** shadcn/ui's field frame: `border-input`, transparent (a white wash in dark), a light shadow, the focus ring. */
export function fieldFrame(invalid: boolean | undefined): string {
  return cn(
    "rounded-md border bg-transparent shadow-xs dark:bg-input/30",
    invalid ? "border-destructive ring-[3px] ring-destructive/20 dark:ring-destructive/40" : "border-input",
    motion.color,
    focusRing,
    "disabled:opacity-50",
  );
}

/** The text of a field: its colors and the platform's font (Windows `font-cjk`). */
export function fieldText(): string {
  return cn("text-sm text-foreground placeholder:text-muted-foreground", textFont());
}

export interface InputProps {
  ref?: InputRef | ((ref: InputRef) => void);
  /** `password` hides what is typed. */
  type?: "text" | "password";
  /** `sm` is 32 pt tall, for toolbars and dense rows (shadcn/ui's `h-8`). */
  size?: "default" | "sm";
  /** The mono family, for an identifier typed in full (a model id, a path, a number). */
  mono?: boolean;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  autoFocus?: boolean;
  maxLength?: number;
  accessibilityLabel?: string;
  accessibilityDescribedBy?: ViewRef | null;
  testID?: string;
  /** Layout only. */
  class?: string;
  onChange?: (e: { value: string }) => void;
  onSubmit?: (e: { text: string }) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

/** shadcn/ui's Input on `nsh/base`'s `Input`. */
export function Input(props: InputProps) {
  return (
    <BaseInput
      ref={props.ref}
      value={props.value}
      defaultValue={props.defaultValue}
      placeholder={props.placeholder}
      masked={props.type === "password"}
      readonly={Boolean(props.readonly || props.disabled)}
      disabled={Boolean(props.disabled)}
      autoFocus={props.autoFocus}
      maxLength={props.maxLength}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityDescribedBy={props.accessibilityDescribedBy}
      accessibilityState={{ disabled: Boolean(props.disabled), invalid: Boolean(props.invalid) }}
      testID={props.testID}
      onChange={props.onChange}
      onSubmit={props.onSubmit}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      class={cn(props.size === "sm" ? "h-8" : "h-9", "min-w-0 px-3", fieldFrame(props.invalid), fieldText(), props.mono && "font-mono", props.class)}
    />
  );
}
