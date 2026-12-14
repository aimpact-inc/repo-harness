import { View } from "nsh";
import { Button } from "../ui";

/** One choice of a few that saves on press. Unlike `Tabs`, it can show no choice, and a press on the chosen one counts. */
export function SegmentedButtons<T extends string | null>(props: {
  readonly options: readonly {
    readonly value: T;
    readonly label: string;
    readonly off?: boolean;
  }[];
  readonly value: T;
  readonly disabled: boolean;
  readonly testID?: string;
  readonly accessibilityLabel?: string;
  readonly onPick: (value: T) => void;
}) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row flex-wrap items-center gap-1"
    >
      <Each of={props.options} key={(opt) => opt.value ?? "__null__"}>
        {(opt) => (
          <Button
            size="sm"
            variant="outline"
            selected={props.value === opt().value}
            disabled={props.disabled || opt().off}
            onPress={() => props.onPick(opt().value)}
          >
            {opt().label}
          </Button>
        )}
      </Each>
    </View>
  );
}
