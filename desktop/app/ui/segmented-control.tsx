import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { Icon, Tooltip, type IconName } from "nsh-design";

/** A pane arrangement, drawn as the panes themselves. */
export type LayoutGlyph = "tabs" | "columns" | "rows";

function LayoutMark(props: { readonly layout: LayoutGlyph; readonly chosen: boolean }) {
  const line = () => (props.chosen ? "border-foreground" : "border-muted-foreground");
  const bar = () => (props.chosen ? "bg-foreground" : "bg-muted-foreground");
  return (
    <View class={`h-3.5 w-4 rounded-sm border ${line()}`}>
      <If when={props.layout === "tabs"}><View class={`absolute left-0 top-0 h-1 w-1.5 ${bar()}`} /></If>
      <If when={props.layout === "columns"}><View class={`absolute inset-y-0 left-1.5 w-px ${bar()}`} /></If>
      <If when={props.layout === "rows"}><View class={`absolute inset-x-0 top-1 h-px ${bar()}`} /></If>
    </View>
  );
}

export interface SegmentedOption<T extends string | null> {
  readonly value: T;
  readonly label: string;
  /** Shows the icon in place of the label; the label is then the tooltip and the accessible name. */
  readonly icon?: IconName;
  /** As `icon`, for a choice of pane arrangement. */
  readonly layout?: LayoutGlyph;
  readonly off?: boolean;
  readonly testID?: string;
}

/**
 * One choice of a few, in the look of `TabsList`: a `muted` track with the chosen segment raised. Unlike `Tabs`, it can
 * show no choice, a press on the chosen segment counts, and the segments wrap. Use `Tabs` when the choice swaps a panel.
 */
export function SegmentedControl<T extends string | null>(props: {
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly accessibilityLabel?: string;
  readonly onPick: (value: T) => void;
}) {
  const segment = (option: () => SegmentedOption<T>) => {
    const chosen = () => props.value === option().value;
    const pictured = () => option().icon !== undefined || option().layout !== undefined;
    const ink = () => (chosen() ? "text-foreground" : "text-muted-foreground");
    return (
      <Button
        testID={option().testID}
        selected={chosen()}
        disabled={Boolean(props.disabled || option().off)}
        accessibilityLabel={option().label}
        onPress={() => props.onPick(option().value)}
        class={`h-7 flex-row items-center justify-center rounded-md border border-transparent disabled:opacity-50 transition-colors duration-100 ease-out motion-reduce:transition-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 ${
          pictured() ? "w-8" : "px-2.5"
        } ${chosen() ? "bg-background shadow-sm dark:border-input dark:bg-input/30" : "hover:bg-accent/50 active:bg-accent"}`}
      >
        <If when={option().icon}>{(icon) => <Icon name={icon()} class={`size-4 ${ink()}`} />}</If>
        <If when={option().layout}>{(layout) => <LayoutMark layout={layout()} chosen={chosen()} />}</If>
        <If when={!pictured()}>
          <Text class={`text-sm font-medium line-clamp-1 ${ink()}`}>{option().label}</Text>
        </If>
      </Button>
    );
  };
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row flex-wrap items-center gap-0.5 self-start rounded-lg bg-muted p-1"
    >
      <Each of={props.options} key={(option) => option.value ?? "__null__"}>
        {(option) => (
          <If when={option().icon !== undefined || option().layout !== undefined} else={segment(option)}>
            <Tooltip content={option().label} placement="bottom">{segment(option)}</Tooltip>
          </If>
        )}
      </Each>
    </View>
  );
}
