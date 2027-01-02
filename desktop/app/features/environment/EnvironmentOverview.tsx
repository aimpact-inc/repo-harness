import { computed, signal, Text, View } from "nsh";
import type { SetupCheck, SetupSnapshotV4 } from "@rh/core/setup/types";
import { CommandLine } from "../../components/CommandLine";
import { t } from "../../i18n";
import {
  Button,
  Card,
  CardTitle,
  Collapsible,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  Separator,
} from "../../ui";
import { orderChecks } from "../setup/setup-api";
import { CheckRow, type CheckRepair } from "../setup/SetupParts";
import { isReminder } from "./environment-view";

/** One group of checks: the first `preview` rows, and a button for the rest. */
function CheckCard(props: {
  readonly id: "fixes" | "reminders";
  readonly title: string;
  readonly checks: readonly SetupCheck[];
  readonly preview: number;
  readonly repair: CheckRepair;
  readonly onOpenTools?: () => void;
}) {
  const expanded = signal(false);
  const hidden = () => props.checks.length - props.preview;
  return (
    <If when={props.checks.length > 0}>
      <Card testID={`env-${props.id}`} size="sm" class="gap-2">
        <CardTitle>{props.title}</CardTitle>
        <View>
          <Each of={expanded() ? props.checks : props.checks.slice(0, props.preview)} key={(check) => check.id}>
            {(check) => <CheckRow check={check()} repair={props.repair} onViewTools={["doctor.skill-projection","doctor.antigravity-skills"].includes(check().id) ? props.onOpenTools : undefined} />}
          </Each>
        </View>
        <If when={hidden() > 0}>
          <Button
            testID={`env-${props.id}-more`}
            size="sm"
            variant="ghost"
            class="self-start"
            expanded={expanded()}
            onPress={() => expanded.set(!expanded())}
          >
            {expanded() ? t("setup.agents.less") : t("setup.agents.more", { count: hidden() })}
          </Button>
        </If>
      </Card>
    </If>
  );
}

/** What to fix, then the reminders. The headline counts the first card only. */
function Checks(props: { readonly setup: SetupSnapshotV4; readonly repair: CheckRepair; readonly onOpenTools?: () => void }) {
  const checks = computed(() => orderChecks(props.setup.checks));
  return (
    <View class="gap-4">
      <CheckCard
        id="fixes"
        title={t("console.env.fix")}
        checks={checks().filter((check) => !isReminder(check))}
        preview={5}
        repair={props.repair}
        onOpenTools={props.onOpenTools}
      />
      <CheckCard
        id="reminders"
        title={t("console.env.reminders")}
        checks={checks().filter(isReminder)}
        preview={3}
        repair={props.repair}
        onOpenTools={props.onOpenTools}
      />
    </View>
  );
}

/** Registry rows whose paths no longer exist, and the two `rh fleet prune` commands that remove them. */
function StaleRegistrations(props: { readonly count: number }) {
  const open = signal(false);
  return (
    <Collapsible
      open={open()}
      class="gap-2"
      trigger={
        <Item testID="stale-registrations" size="sm" expanded={open()} onPress={() => open.set(!open())}>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("repositories.stale", { count: props.count })}</ItemTitle>
            <ItemDescription class="text-xs">{t("repositories.staleReason")}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Icon name={open() ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
          </ItemActions>
        </Item>
      }
    >
      <View class="gap-2 px-4 pb-3">
        <Text class="text-xs text-muted-foreground">{t("repositories.staleBody")}</Text>
        <CommandLine command="rh fleet prune" />
        <Text class="text-sm text-danger-text">{t("repositories.staleApply")}</Text>
        <CommandLine command="rh fleet prune --apply --expected-revision <digest>" />
      </View>
    </Collapsible>
  );
}

export interface EnvironmentOverviewProps {
  /** The readable setup snapshot; null while the first check runs and after it failed. */
  readonly setup: SetupSnapshotV4 | null;
  readonly repair: CheckRepair;
  /** Registry rows whose paths no longer exist. */
  readonly staleRegistrations: number;
  readonly onOpenTools?: () => void;
}

/**
 * What needs work on this machine: what to fix, the reminders, then what to clean up. The size of the worktrees is not
 * known here: `rh worktrees list` prints each size and the `rh worktrees clean` command of its green worktrees.
 */
export function EnvironmentOverview(props: EnvironmentOverviewProps) {
  return (
    <View testID="environment-overview" class="gap-4">
      <If when={props.setup}>{(setup) => <Checks setup={setup()} repair={props.repair} onOpenTools={props.onOpenTools} />}</If>
      <Card class="gap-0 overflow-hidden p-0" testID="reclaimable-space">
        <View class="gap-2 px-4 py-3">
          <Text class="text-sm font-medium text-strong">{t("environment.reclaimableSpace")}</Text>
          <Text class="text-xs text-muted-foreground">{t("console.env.reclaimHint")}</Text>
          <CommandLine command="rh worktrees list" />
        </View>
        <If when={props.staleRegistrations > 0}>
          <View>
            <Separator />
            <StaleRegistrations count={props.staleRegistrations} />
          </View>
        </If>
      </Card>
    </View>
  );
}
