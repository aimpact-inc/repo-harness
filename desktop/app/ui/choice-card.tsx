import type { JSX } from "nsh";
import { Button } from "nsh/base";

/**
 * One thing to choose, as a card: a picture or a tile with its name. `selected` draws the carrot outline; a card that
 * opens something leaves it out. The caller lays out the content and the card's place in a grid.
 */
export function ChoiceCard(props: {
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel: string;
  readonly testID?: string;
  /** Layout only. */
  readonly class?: string;
  readonly onPress: () => void;
  readonly children?: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      selected={Boolean(props.selected)}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => props.onPress()}
      class={`min-w-0 rounded-lg border bg-card disabled:opacity-50 transition-colors duration-100 ease-out motion-reduce:transition-none focus-visible:ring-[3px] focus-visible:ring-ring/50 ${
        props.selected ? "border-primary ring-1 ring-primary" : "border-hairline hover:border-input hover:bg-accent/30 active:bg-accent/50"
      } ${props.class ?? ""}`}
    >
      {props.children}
    </Button>
  );
}
