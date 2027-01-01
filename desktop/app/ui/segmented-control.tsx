import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { Icon, Tooltip, type IconName } from "nsh-design";

export interface SegmentedOption<T extends string | null> {
  readonly value: T;
  readonly label: string;
  /** Shows the icon in place of the label; the label is then the tooltip and the accessible name. */
  readonly icon?: IconName;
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
    const ink = () => (chosen() ? "text-foreground" : "text-muted-foreground");
    return (
      <Button
        testID={option().testID}
        selected={chosen()}
        disabled={Boolean(props.disabled || option().off)}
        accessibilityLabel={option().label}
        onPress={() => props.onPick(option().value)}
        class={`h-7 flex-row items-center justify-center rounded-md border border-transparent disabled:opacity-50 transition-colors duration-100 ease-out motion-reduce:transition-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 ${
          option().icon ? "w-8" : "px-2.5"
        } ${chosen() ? "bg-background shadow-sm dark:border-input dark:bg-input/30" : "hover:bg-accent/50 active:bg-accent"}`}
      >
        <If
          when={option().icon}
          else={<Text class={`text-sm font-medium line-clamp-1 ${ink()}`}>{option().label}</Text>}
        >
          {(icon) => <Icon name={icon()} class={`size-4 ${ink()}`} />}
        </If>
      </Button>
    );
  };
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row flex-wrap items-center gap-0.5 self-start rounded-lg bg-muted p-0.5"
    >
      <Each of={props.options} key={(option) => option.value ?? "__null__"}>
        {(option) => (
          <If when={option().icon !== undefined} else={segment(option)}>
            <Tooltip content={option().label} placement="bottom">{segment(option)}</Tooltip>
          </If>
        )}
      </Each>
    </View>
  );
}
