import { Text, View } from "nsh";
import type { WorkerFamily } from "../features/home/home-view";

const LETTER: Readonly<Record<WorkerFamily, string>> = { claude: "C", codex: "Cx", pi: "Pi", agy: "ag" };

// Family colour marks identity, never state, so no family takes the red of an error (docs/prds/DESIGN-operator-console-uiux.md §11).
const TINT: Readonly<Record<WorkerFamily, string>> = {
  claude: "bg-warning-tint",
  codex: "bg-info-tint",
  pi: "bg-secondary",
  agy: "bg-recessed",
};

const INK: Readonly<Record<WorkerFamily, string>> = {
  claude: "text-warning-text",
  codex: "text-info-text",
  pi: "text-secondary-foreground",
  agy: "text-muted-foreground",
};

const BOX = { xs: "size-5 rounded-sm", sm: "size-7 rounded-md", md: "size-9 rounded-lg" } as const;

/** A worker's letter tile. A running worker gets a green ring. */
export function WorkerTile(props: {
  readonly family: WorkerFamily;
  readonly label: string;
  readonly running?: boolean;
  readonly size?: "xs" | "sm" | "md";
}) {
  const box = () => BOX[props.size ?? "sm"];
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
