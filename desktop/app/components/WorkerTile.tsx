import { Text, View } from "nsh";
import type { WorkerFamily } from "../features/home/home-view";

const LETTER: Readonly<Record<WorkerFamily, string>> = { claude: "C", codex: "Cx", pi: "Pi", agy: "ag" };

// Family colour marks identity, never state (docs/prds/DESIGN-operator-console-uiux.md §11).
const TINT: Readonly<Record<WorkerFamily, string>> = {
  claude: "bg-warning-tint",
  codex: "bg-info-tint",
  pi: "bg-danger-tint",
  agy: "bg-secondary",
};

const INK: Readonly<Record<WorkerFamily, string>> = {
  claude: "text-warning-text",
  codex: "text-info-text",
  pi: "text-danger-text",
  agy: "text-secondary-foreground",
};

/** A worker's letter tile. A running worker gets a green ring. */
export function WorkerTile(props: {
  readonly family: WorkerFamily;
  readonly label: string;
  readonly running?: boolean;
  readonly size?: "sm" | "md";
}) {
  const box = () => (props.size === "md" ? "size-9 rounded-lg" : "size-7 rounded-md");
  const ring = () => (props.running ? "border-2 border-success" : "border border-hairline");
  return (
    <View
      accessible
      accessibilityLabel={props.label}
      class={`items-center justify-center ${box()} ${ring()} ${TINT[props.family]}`}
    >
      <Text class={`text-xs font-semibold font-mono ${INK[props.family]}`}>{LETTER[props.family]}</Text>
    </View>
  );
}
