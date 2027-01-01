import { Image } from "nsh";
import Antigravity from "../../assets/logos/agents/antigravity.svg";
import Claude from "../../assets/logos/agents/claude.svg";
import Codex from "../../assets/logos/agents/codex.svg";

export type AgentMarkName = "claude" | "codex" | "antigravity";

const SOURCE = { claude: Claude, codex: Codex, antigravity: Antigravity } as const;

/** The one-color mark of an agent's maker. The control around it has the name. */
export function AgentMark(props: { readonly agent: AgentMarkName }) {
  return <Image src={SOURCE[props.agent]} accessibilityElementsHidden class="size-3.5 tint-muted-foreground" />;
}
