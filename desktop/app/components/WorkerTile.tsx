import { View } from "nsh";
import { PixelArt, type ArtCrop } from "../features/board/PixelArt";
import type { WorkerFamily } from "../features/home/home-view";
import type { FactoryArtName } from "../theme/factory-art";

/** The character of each agent, and its face for a small tile. */
export const LOOK: Readonly<Record<WorkerFamily, { readonly art: FactoryArtName; readonly face: ArtCrop }>> = {
  claude: { art: "claude", face: [0, 2, 24, 24] },
  codex: { art: "codex", face: [1, 0, 24, 24] },
  pi: { art: "pi", face: [2, 1, 24, 24] },
  agy: { art: "cat", face: [2, 1, 24, 24] },
};

/** A worker as its character of the factory. A running worker gets a green ring. Each cell is 1pt, so nothing is blurred. */
export function WorkerTile(props: {
  readonly family: WorkerFamily;
  readonly label: string;
  readonly running?: boolean;
  /** `xs`: the face alone, for a row of one line. */
  readonly size?: "xs" | "sm";
}) {
  const small = () => props.size === "xs";
  const ring = () => (props.running ? "border-2 border-success" : "border border-hairline");
  return (
    <View
      accessible
      accessibilityLabel={props.label}
      class={`shrink-0 items-center justify-center overflow-hidden ${small() ? "size-6" : `size-9 rounded-lg bg-recessed ${ring()}`}`}
    >
      <PixelArt name={LOOK[props.family].art} crop={small() ? LOOK[props.family].face : undefined} />
    </View>
  );
}
