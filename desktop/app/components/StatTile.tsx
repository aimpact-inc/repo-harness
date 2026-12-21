import { Text } from "nsh";
import { FONT_DISPLAY } from "../theme/fonts";
import { Item } from "../ui";

/** One number with its name over it and one short line under it. With `onPress` it opens the list behind the number. */
export function StatTile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  readonly testID?: string;
  readonly onPress?: () => void;
}) {
  return (
    <Item
      testID={props.testID}
      variant="outline"
      size="sm"
      class="flex-col items-start gap-0.5 bg-card"
      accessibilityLabel={[props.label, props.value, props.detail].filter(Boolean).join(", ")}
      onPress={props.onPress}
    >
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="text-2xl font-semibold tabular-nums text-strong" style={{ fontFamily: FONT_DISPLAY }}>{props.value}</Text>
      <If when={props.detail}>{detail => <Text class="text-xs text-muted-foreground">{detail()}</Text>}</If>
    </Item>
  );
}
