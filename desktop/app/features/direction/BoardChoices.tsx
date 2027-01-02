import { signal, Scroll, Text, View } from "nsh";
import type { DirectionChoiceInput, DirectionChoiceV1 } from "@rh/core/operator/direction";
import type { BoardUnitWords } from "@rh/core/operator/whiteboard-merge";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Popover } from "../../ui";

const UNITS: Readonly<Record<string, OperatorMessageKey>> = {
  goal: "direction.goal",
  order: "direction.order",
  now: "direction.now",
};

/** Why words have no second version to take. */
const ONE_SIDED: Readonly<Record<string, OperatorMessageKey>> = {
  not_public: "direction.choice.private",
  not_answered: "direction.choice.unanswered",
  body_not_answered: "direction.choice.bodyUnanswered",
};

const nameOf = ({ unit, mine, theirs }: DirectionChoiceV1): string => {
  const words = theirs ?? mine;
  return UNITS[unit] !== undefined ? t(UNITS[unit]!) : [words?.id, words?.title].filter(Boolean).join(" ") || t("direction.canvas");
};

/** One version: its words, and the press that keeps it. */
function Version(props: { readonly testID: string; readonly from: OperatorMessageKey; readonly words: BoardUnitWords | null; readonly busy: boolean; readonly onKeep: () => void }) {
  const head = () => [
    t(props.from),
    ...(props.words?.standing ? [t(`direction.standing.${props.words.standing}` as OperatorMessageKey)] : []),
    ...(props.words?.parent ? [props.words.parent] : []),
  ].join(" · ");
  return (
    <View testID={props.testID} class="min-w-0 flex-1 gap-2 rounded-md border border-border bg-card p-3">
      <Text class="text-xs text-muted-foreground">{head()}</Text>
      <View class="flex-1 gap-1">
        <If when={props.words} else={<Text class="text-sm text-muted-foreground">{t("direction.choice.removed")}</Text>}>
          {(words) => (
            <>
              <If when={words().title}>{(title) => <Text class="text-sm font-medium text-strong">{title()}</Text>}</If>
              <Text class="text-sm text-foreground">{words().text}</Text>
            </>
          )}
        </If>
      </View>
      <Button testID={`${props.testID}-keep`} size="sm" variant="outline" disabled={props.busy} onPress={props.onKeep}>{t("direction.choice.keep")}</Button>
    </View>
  );
}

/** Words that this computer and GitHub do not share, over the page. The owner takes one version of each. */
export function BoardChoices(props: {
  readonly choices: readonly DirectionChoiceV1[];
  /** False when the choice was not saved. */
  readonly onChoose: (input: DirectionChoiceInput) => Promise<boolean>;
}) {
  const open = signal(false);
  const busy = signal(false);
  const failed = signal(false);
  const choose = async (choice: string, keep: DirectionChoiceInput["keep"]) => {
    busy.set(true);
    failed.set(!(await props.onChoose({ choice, keep })));
    busy.set(false);
  };
  return (
    <Popover
      testID="direction-choices"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      align="end"
      class="w-128 gap-3 p-4"
      trigger={
        <Button testID="direction-choices-open" size="sm" variant="outline">
          <Text class="text-sm font-medium text-foreground">{t("direction.choice.title")}</Text>
          <Badge variant="warning">{String(props.choices.length)}</Badge>
        </Button>
      }
    >
      <Scroll class="max-h-96" contentClass="gap-4">
        <Each of={[...props.choices]} key={(choice) => choice.id}>
          {(choice) => (
            <View testID={`direction-choice-${choice().unit}`} class="gap-2">
              <Text class="text-sm font-semibold text-strong">{nameOf(choice())}</Text>
              <If
                when={choice().kind === "both_changed"}
                else={
                  <View class="items-start gap-2">
                    <If when={choice().kind !== "body_not_answered" || choice().mine !== null}><Text class="text-sm text-foreground">{choice().mine?.text ?? t("direction.choice.removed")}</Text></If>
                    <Text class="text-xs text-warning-text">{t(ONE_SIDED[choice().kind] ?? "direction.choice.noPlace")}</Text>
                    <If when={choice().kind !== "body_not_answered"}><If
                      when={choice().kind === "not_answered"}
                      else={<Button testID={`direction-choice-${choice().unit}-drop`} size="sm" variant="outline" disabled={busy()} onPress={() => void choose(choice().id, "theirs")}>{t("direction.choice.drop")}</Button>}
                    >
                      <Button testID={`direction-choice-${choice().unit}-again`} size="sm" variant="outline" disabled={busy()} onPress={() => void choose(choice().id, "mine")}>{t("direction.choice.again")}</Button>
                    </If></If>
                  </View>
                }
              >
                <View class="flex-row gap-2">
                  <Version testID={`direction-choice-${choice().unit}-mine`} from="direction.choice.mine" words={choice().mine} busy={busy()} onKeep={() => void choose(choice().id, "mine")} />
                  <Version testID={`direction-choice-${choice().unit}-theirs`} from="direction.choice.theirs" words={choice().theirs} busy={busy()} onKeep={() => void choose(choice().id, "theirs")} />
                </View>
              </If>
            </View>
          )}
        </Each>
      </Scroll>
      <If when={failed()}>
        <Text testID="direction-choice-failed" class="text-xs text-danger-text">{t("direction.choice.failed")}</Text>
      </If>
    </Popover>
  );
}
