import { Text, View, type JSX } from "nsh";
import { Label } from "./label";
import { cn, renderContent } from "./utils";

/** shadcn/ui's FieldSet: a group of related fields, under a `FieldLegend`. */
export function FieldSet(props: { testID?: string; class?: string; children?: JSX.Element }) {
  return <View testID={props.testID} class={cn("gap-4", props.class)}>{props.children}</View>;
}

export function FieldLegend(props: { children: string }) {
  return (
    <Text role="header" accessibilityLevel={3} class="text-base font-medium text-foreground">
      {props.children}
    </Text>
  );
}

/** Fields stacked with the form's rhythm. */
export function FieldGroup(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-5", props.class)}>{props.children}</View>;
}

export interface FieldProps {
  /** `vertical` (default): label over control. `horizontal`: the control at the end of a row (a switch, a checkbox). */
  orientation?: "vertical" | "horizontal";
  invalid?: boolean;
  testID?: string;
  class?: string;
  children?: JSX.Element;
}

/** shadcn/ui's Field: a label, its control, a description and an error on one spine. */
export function Field(props: FieldProps) {
  return (
    <View
      testID={props.testID}
      class={cn(props.orientation === "horizontal" ? "flex-row items-center gap-3" : "gap-2", props.class)}
    >
      {props.children}
    </View>
  );
}

/** A horizontal field's text column: its label and description beside the control. */
export function FieldContent(props: { children?: JSX.Element }) {
  return <View class="min-w-0 flex-1 gap-1">{props.children}</View>;
}

export function FieldLabel(props: { required?: boolean; children: string }) {
  return <Label required={props.required}>{props.children}</Label>;
}

export function FieldDescription(props: { testID?: string; children?: JSX.Element }) {
  return <View testID={props.testID}>{() => renderContent(props.children, "text-sm text-muted-foreground")}</View>;
}

/** The field's error, announced as it appears; renders nothing without text. */
export function FieldError(props: { testID?: string; children?: string | null | false }) {
  return (
    <If when={Boolean(props.children)}>
      <View testID={props.testID} role="alert">
        <Text class="text-sm text-danger-text">{props.children as string}</Text>
      </View>
    </If>
  );
}
