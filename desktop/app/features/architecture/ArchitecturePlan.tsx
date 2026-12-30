import { Text, View } from "nsh";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, Badge, Button, Select } from "../../ui";
import type { SceneMark } from "./ArchitectureDiagram";
import { InspectorSectionHeading } from "./ArchitectureMapParts";
import { planAgainst, planOnMap, type EntryPlan, type PlanRole } from "./architecture-plan";

const ROLE_TONE: Readonly<Record<PlanRole, SceneMark["tone"]>> = { lands: "change", meets: "info", outside: "warning" };

/** The impact of one listed pull request; null without a choice or without data. */
export function impactOf(map: ArchitectureMapV1, pullRequest: number | null) {
  const listed = map.layers.pull_requests;
  const impact = listed.state === "ok" ? listed.pull_requests.find((item) => item.number === pullRequest)?.impact : undefined;
  return impact?.state === "ok" ? impact : null;
}

export function planMarks(map: ArchitectureMapV1, plan: EntryPlan, pullRequest: number | null): ReadonlyMap<string, SceneMark> {
  return new Map(
    [...planOnMap(map, plan, impactOf(map, pullRequest)).roles].map(([id, role]) => [
      id, { tone: ROLE_TONE[role], label: t(`direction.plan.mark.${role}` as OperatorMessageKey) },
    ]),
  );
}

function Line(props: { readonly children: string }) {
  return <Text class="text-sm text-foreground">{props.children}</Text>;
}

/** What the map says about one entry of the direction board, at the top of the inspector. */
export function ArchitecturePlan(props: {
  readonly map: ArchitectureMapV1;
  readonly plan: EntryPlan;
  readonly pullRequest: number | null;
  readonly onPullRequest: (number: number) => void;
  readonly onBoard: () => void;
  readonly onEnd: () => void;
}) {
  const on = () => planOnMap(props.map, props.plan, null);
  const list = (names: readonly string[]) => names.join(", ");
  const pullRequests = () =>
    props.map.layers.pull_requests.state === "ok" ? props.map.layers.pull_requests.pull_requests : [];
  const against = () => {
    const impact = impactOf(props.map, props.pullRequest);
    return impact === null ? null : planAgainst(props.map, props.plan, impact);
  };
  const some = (count: number, atLeast: boolean) => `${atLeast ? "≥" : ""}${count}`;
  return (
    <View testID="arch-plan" class="gap-2">
      <Text class="font-mono text-xs text-muted-foreground">{props.plan.id}</Text>
      <Text class="text-base font-semibold text-strong">{props.plan.title}</Text>
      <View class="flex-row flex-wrap gap-2">
        <Button testID="arch-plan-board" size="sm" variant="outline" onPress={() => props.onBoard()}>
          {t("direction.plan.board")}
        </Button>
        <Button testID="arch-plan-end" size="sm" variant="ghost" onPress={() => props.onEnd()}>
          {t("direction.plan.end")}
        </Button>
      </View>
      <If when={on().missing.length > 0}>
        <Alert testID="arch-plan-missing" variant="warning">
          <AlertDescription>{t("direction.plan.missing", { ids: list(on().missing) })}</AlertDescription>
        </Alert>
      </If>
      <If when={props.plan.lands === null}>
        <Line>{t("direction.plan.new")}</Line>
      </If>
      <If when={on().undrawn.length > 0}>
        <Line>{t("direction.plan.undrawn", { names: list(on().undrawn) })}</Line>
      </If>

      <InspectorSectionHeading title={t("direction.plan.relations")} />
      <If
        when={on().relations.length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("direction.plan.relations.none")}</Text>}
      >
        <View testID="arch-plan-relations" class="gap-1">
          <Each of={on().relations} key={(relation) => `${relation.source}\n${relation.target}`}>
            {(relation) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-sm text-foreground">{`${relation().source} → ${relation().target}`}</Text>
                <Each of={relation().kinds} key={(kind) => kind}>
                  {(kind) => <Badge variant="secondary">{kind()}</Badge>}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={on().unconnected.length > 0}>
        <Line>{t("direction.plan.unconnected", { names: list(on().unconnected) })}</Line>
      </If>

      <InspectorSectionHeading title={t("direction.plan.compare")} />
      <If
        when={pullRequests().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("direction.plan.compare.none")}</Text>}
      >
        <Select
          testID="arch-plan-pr"
          accessibilityLabel={t("architecture.layer.pull_requests.pick")}
          placeholder={t("architecture.layer.pull_requests.none")}
          items={pullRequests().map((item) => ({ value: String(item.number), title: `#${item.number} ${item.title}` }))}
          value={props.pullRequest === null ? null : String(props.pullRequest)}
          onValueChange={(value) => props.onPullRequest(Number(value))}
        />
      </If>
      <If when={props.pullRequest !== null && against() === null}>
        <Line>{t("direction.plan.compare.unavailable")}</Line>
      </If>
      <If when={against()}>
        {(result) => (
          <View testID="arch-plan-result" class="gap-1">
            <Line>
              {result().outside.length > 0
                ? t("direction.plan.outside", {
                    count: some(result().outside.length, result().atLeast),
                    names: list(result().outside),
                  })
                : t(result().atLeast ? "direction.plan.outside.unknown" : "direction.plan.outside.none")}
            </Line>
            <If when={(result().untouched?.length ?? 0) > 0}>
              <Line>{t("direction.plan.untouched", { names: list(result().untouched ?? []) })}</Line>
            </If>
            <If when={result().unowned > 0}>
              <Line>{t("direction.plan.unowned", { count: some(result().unowned, result().atLeast) })}</Line>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
