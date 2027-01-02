import { Text, View } from "nsh";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import { t } from "../../i18n";
import { PixelArt } from "../board/PixelArt";
import { ChoiceCard, Select, Skeleton } from "../../ui";
import { agentArt, agentName, modelName } from "./PmWelcome";

export type PmBrain = Pick<PmBrainChoice, "harness" | "model">;
export const sameBrain = (a: PmBrain | null, b: PmBrain | null): boolean => a?.harness === b?.harness && a?.model === b?.model;

/** The choice that stands before a press: the picked one, then the one this computer starts with, then an agent's own default. */
export const standingBrain = (choices: readonly PmBrainChoice[], ...wanted: readonly (PmBrain | null)[]): PmBrainChoice | null => {
  for (const brain of wanted) {
    const found = brain && choices.find((choice) => sameBrain(choice, brain));
    if (found) return found;
  }
  return choices.find((choice) => choice.preferred) ?? choices[0] ?? null;
};

/** Who is the PM: one card for each agent, and its model when there is a choice. Null choices are not read yet. */
export function PmBrainPicker(props: {
  readonly choices: readonly PmBrainChoice[] | null;
  readonly value: PmBrain | null;
  readonly disabled: boolean;
  /** Smaller cards, for a conversation. */
  readonly compact?: boolean;
  /** From the left edge, as a field of a form. */
  readonly start?: boolean;
  readonly onChange: (brain: PmBrainChoice) => void;
}) {
  const choices = () => [...(props.choices ?? [])].sort((a, b) => Number(b.preferred) - Number(a.preferred));
  const people = () => [...new Set(choices().map((choice) => choice.harness))];
  const modelsOf = (harness: string) => choices().filter((choice) => choice.harness === harness);
  const box = () => props.compact ? "h-24 w-24 py-2" : people().length > 4 ? "h-32 w-28 py-4" : "h-32 w-36 py-4";
  const wrap = () => !props.compact && people().length === 6 ? "max-w-96 xl:max-w-none" : "";
  return (
    <View class={`${props.compact ? "gap-2" : "gap-3"} ${props.start ? "items-start" : "items-center"}`}>
      <If when={props.choices !== null} else={
        <View class="flex-row gap-3">{[0, 1, 2].map(() => <Skeleton class={props.compact ? "h-24 w-24" : "h-32 w-36"} />)}</View>
      }>
        <View testID="pm-brains" class={`flex-row flex-wrap ${props.compact || people().length > 4 ? "gap-2" : "gap-3"} ${props.start ? "" : "justify-center"} ${wrap()}`}>
          <Each of={people()} key={(id) => id}>
            {(id) => {
              const chosen = () => props.value?.harness === id();
              return (
                <ChoiceCard testID={`pm-brain-${id()}`} class={`items-center justify-between px-2 ${box()}`}
                  selected={chosen()} disabled={props.disabled} accessibilityLabel={agentName(id())}
                  onPress={() => { if (!chosen()) props.onChange(modelsOf(id())[0]!); }}>
                  <View class={`items-center justify-end ${props.compact ? "h-12" : "h-16"}`}>
                    <If when={agentArt(id())}>{(name) => <PixelArt name={name()} scale={props.compact ? 1 : 2} />}</If>
                  </View>
                  <Text class={`line-clamp-1 font-semibold text-strong ${props.compact ? "text-xs" : "text-sm"}`}>{agentName(id())}</Text>
                </ChoiceCard>
              );
            }}
          </Each>
        </View>
        <If when={props.value}>
          {(value) => (
            <If when={modelsOf(value().harness).length > 1} else={
              <View class={`justify-center ${props.compact ? "" : "h-9"}`}>
                <Text class={`text-muted-foreground ${props.compact ? "text-xs" : "text-sm"}`}>{modelName(value(), [value().model])}</Text>
              </View>
            }>
              <Select testID="pm-brain-model" class="w-60" size={props.compact ? "sm" : "default"} disabled={props.disabled} accessibilityLabel={t("pm.onboard.model")}
                value={value().model}
                items={modelsOf(value().harness).map((choice, _n, all) => ({ value: choice.model, title: modelName(choice, all.map((row) => row.model)) }))}
                onValueChange={(model) => {
                  const next = modelsOf(value().harness).find((choice) => choice.model === model);
                  if (next) props.onChange(next);
                }} />
            </If>
          )}
        </If>
      </If>
    </View>
  );
}
