import { Scroll, Text, View, type JSX } from "nsh";
import { seatRuntimeForAgent } from "@rh/core/operator/pm-default-brain";
import type { SeatRuntime } from "@rh/core/board/seats-settings";
import type { FactoryArtName } from "../../theme/factory-art";
import { FONT_DISPLAY } from "../../theme/fonts";
import { TYPE } from "../../theme/tokens";
import { t } from "../../i18n";
import { agentOf } from "../board/factory-agents";
import { PixelArt } from "../board/PixelArt";
import { routeWords } from "../board/seat-words";

/** One question of the first conversation: who asks, the question, and its answers in one centred column. */
export function PmWelcome(props: {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly testID?: string;
  /** The way out, in the corner. */
  readonly aside?: JSX.Element;
  readonly children?: JSX.Element;
}) {
  return (
    <View testID={props.testID} class="flex-1 min-h-0">
      <Scroll class="flex-1" contentClass="min-h-full items-center justify-center px-8 py-12">
        <View class="w-full max-w-3xl items-center gap-8">
          <View class="items-center gap-4">
            <PixelArt name="boss" scale={2} />
            <View class="items-center gap-2">
              <Text role="header" accessibilityLevel={1} class="text-center font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY, fontSize: TYPE.display }}>
                {props.title}
              </Text>
              <If when={props.subtitle}>
                {(words) => <Text class="text-center text-body text-muted-foreground">{words()}</Text>}
              </If>
            </View>
          </View>
          {props.children}
        </View>
      </Scroll>
      <View class="absolute right-4 top-4">{props.aside}</View>
    </View>
  );
}

const ART: Readonly<Record<SeatRuntime, FactoryArtName>> = { claude: "claude", codex: "codex", pi: "pi", agy: "cat" };

/** The picture of an agent, or null for one that the cast does not have. */
export const agentArt = (harness: string): FactoryArtName | null => {
  const seat = seatRuntimeForAgent(harness);
  return seat === null ? agentOf(harness)?.art ?? null : ART[seat];
};

export const agentName = (harness: string): string => {
  const seat = seatRuntimeForAgent(harness);
  return seat === null ? agentOf(harness)?.name ?? harness : t(`seats.runtime.${seat}`);
};

/** The name of a model. Two models of one line keep their ids, so a list never shows the same words two times. */
export function modelName(route: { readonly harness: string; readonly model: string }, siblings: readonly string[]): string {
  const runtime = seatRuntimeForAgent(route.harness);
  if (runtime === null) return route.model;
  const name = (model: string) => routeWords({ runtime, model, effort: null }).model;
  const words = name(route.model);
  return siblings.filter((model) => name(model) === words).length > 1 ? route.model : words;
}
