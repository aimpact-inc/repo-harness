import { type InputRef, type SubmitBehavior, type ViewRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { fieldFrame, fieldText } from "./input";
import { cn } from "./utils";

export interface TextareaProps {
  ref?: InputRef | ((ref: InputRef) => void);
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  invalid?: boolean;
  /** The mono family, for text an agent reads back verbatim (a prompt, a command). */
  mono?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  autoFocus?: boolean;
  maxLength?: number;
  accessibilityLabel?: string;
  /** What a screen reader adds after the label (the keys a completion list under way takes). */
  accessibilityHint?: string;
  accessibilityDescribedBy?: ViewRef | null;
  testID?: string;
  /** What Return does: `"newline"` (default), `"submit"` (Shift / Option+Return still breaks the line), `"blurAndSubmit"`. */
  submitBehavior?: SubmitBehavior;
  /** Layout only. */
  class?: string;
  onChange?: (e: { value: string }) => void;
  onSubmit?: (e: { text: string }) => void;
  /** Before the text changes: `key` is the typed text, `Backspace` or `Enter`. */
  onKeyPress?: (e: { key: string }) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

/** The native multi-line input with the props every textarea shares; `frame` is its look. */
export function TextareaBase(props: TextareaProps & { frame: string }) {
  return (
    <BaseInput
      ref={props.ref}
      multiline
      value={props.value}
      defaultValue={props.defaultValue}
      placeholder={props.placeholder}
      readonly={Boolean(props.readonly || props.disabled)}
      disabled={Boolean(props.disabled)}
      autoFocus={props.autoFocus}
      maxLength={props.maxLength}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityDescribedBy={props.accessibilityDescribedBy}
      accessibilityState={{ disabled: Boolean(props.disabled), invalid: Boolean(props.invalid) }}
      testID={props.testID}
      submitBehavior={props.submitBehavior}
      onChange={props.onChange}
      onSubmit={props.onSubmit}
      onKeyPress={props.onKeyPress}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      class={cn(props.frame, fieldText(), props.mono && "font-mono", props.class)}
    />
  );
}

/** shadcn/ui's Textarea on `nsh/base`'s multi-line `Input`. */
export function Textarea(props: TextareaProps) {
  return <TextareaBase {...props} frame={cn("min-h-16 px-3 py-2", fieldFrame(props.invalid))} />;
}
