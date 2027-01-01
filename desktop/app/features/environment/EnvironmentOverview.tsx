import { computed, signal, Text, View } from "nsh";
import type { SetupCheck, SetupHostFacts, SetupSnapshotV2 } from "@rh/core/setup/types";
import { CommandLine } from "../../components/CommandLine";
import { StatusMark } from "../../components/StatusMark";
import { WorkerTile } from "../../components/WorkerTile";
import { t } from "../../i18n";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  Separator,
  type BadgeVariant,
} from "../../ui";
import { orderChecks } from "../setup/setup-api";
import { CheckRow, hostSentenceText, type CheckRepair } from "../setup/SetupParts";
import type { AgentsSettingsForm } from "../settings/settings-api";
import { AgentSettings, HostRuntimeControls, installedRuntime } from "./AgentSettings";
import {
  HOST_FAMILY,
  hostState,
  isReminder,
  type EnvironmentDetail,
  type EnvironmentHostState,
  type EnvironmentRow,
} from "./environment-view";

const RUNTIMES = { gridTemplateColumns: "repeat(auto-fit, minmax(15rem, 1fr))" } as const;

const HOST_BADGE: Readonly<Record<EnvironmentHostState, BadgeVariant>> = {
  ok: "success",
  attention: "warning",
  unused: "ghost",
  missing: "ghost",
  unknown: "ghost",
};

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
function Checks(props: { readonly setup: SetupSnapshotV2; readonly repair: CheckRepair; readonly onOpenTools?: () => void }) {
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

function RuntimeCard(props: { readonly facts: SetupHostFacts; readonly agentsForm: AgentsSettingsForm }) {
  const name = () => t(`setup.host.${props.facts.host}`);
  const installed = () => installedRuntime(props.agentsForm, props.facts.host);
  const state = () => hostState(props.facts, installed() !== null);
  const version = () => props.facts.cli_version ?? installed()?.version ?? null;
  const fact = (label: string, value: () => string) => (
    <View class="flex-row gap-2">
      <Text class="w-16 text-xs text-muted-foreground">{label}</Text>
      <Text class="min-w-0 flex-1 text-xs text-foreground">{value()}</Text>
    </View>
  );
  return (
    <Card size="sm" class="gap-3" testID={`env-runtime-${props.facts.host}`}>
      <View class="flex-row items-center gap-2">
        <WorkerTile family={HOST_FAMILY[props.facts.host]} label={name()} />
        <View class="min-w-0 flex-1"><CardTitle>{name()}</CardTitle></View>
        <View>
          <Badge variant={HOST_BADGE[state()]}>{t(`console.env.host.${state()}`)}</Badge>
        </View>
      </View>
      <View class="flex-1 gap-1.5">
        {fact(t("console.env.version"), () => version() ?? t("setup.unknown"))}
        {fact(t("console.env.hooks"), () => (state() === "unused" ? t("console.env.hooks.none") : hostSentenceText(props.facts)))}
      </View>
      <HostRuntimeControls form={props.agentsForm} id={props.facts.host} />
    </Card>
  );
}

function RowText(props: { readonly row: EnvironmentRow }) {
  return (
    <ItemContent class="flex-row items-center gap-3">
      <Text class="w-24 shrink-0 text-sm font-medium text-strong">{props.row.label}</Text>
      <Text class="min-w-0 flex-1 text-sm text-foreground">{props.row.value}</Text>
    </ItemContent>
  );
}

export interface EnvironmentOverviewProps {
  /** The readable setup snapshot; null while the first check runs and after it failed. */
  readonly setup: SetupSnapshotV2 | null;
  readonly repair: CheckRepair;
  readonly agentsForm: AgentsSettingsForm;
  /** Null when the seat settings are not read. */
  readonly seats: readonly EnvironmentRow[] | null;
  readonly extras: readonly EnvironmentRow[];
  /** The repository of the settings row and its registrations that no longer exist. */
  readonly repositoryLabel: string | null;
  readonly staleRegistrations: number;
  readonly onOpen: (detail: EnvironmentDetail) => void;
  readonly onOpenTools?: () => void;
}

/**
 * The environment in one column: what to fix, the runtimes, the seats, then hooks and notifications. A row opens
 * its settings area. The size of the worktrees is not known here: `rh worktrees list` prints each size and the
 * `rh worktrees clean` command of its green worktrees.
 */
export function EnvironmentOverview(props: EnvironmentOverviewProps) {
  return (
    <View testID="environment-overview" class="gap-5">
      <If when={props.setup}>{(setup) => <Checks setup={setup()} repair={props.repair} onOpenTools={props.onOpenTools} />}</If>

      <View class="gap-3">
        <View class="gap-1">
          <Text role="header" accessibilityLevel={2} class="text-base font-semibold text-strong">
            {t("console.env.runtimes")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("console.env.runtimesUnread")}</Text>
        </View>
        <If when={props.setup}>
          {(setup) => (
            <View class="grid gap-3" style={RUNTIMES}>
              <Each of={setup().hosts} key={(facts) => facts.host}>
                {(facts) => <RuntimeCard facts={facts()} agentsForm={props.agentsForm} />}
              </Each>
            </View>
          )}
        </If>
        <AgentSettings form={props.agentsForm} hostRows={props.setup?.hosts.map((facts) => facts.host) ?? []} />
      </View>

      <Card size="sm" class="gap-2" testID="env-seats">
        <CardHeader
          action={
            <Button testID="environment-open-seats" size="sm" variant="outline" onPress={() => props.onOpen("seats")}>
              {t("console.env.change")}
            </Button>
          }
        >
          <CardTitle>{t("console.env.seats")}</CardTitle>
        </CardHeader>
        <If when={props.seats} else={<Text class="text-sm text-muted-foreground">{t("console.env.notRead")}</Text>}>
          {(rows) => (
            <View>
              <Each of={rows()} key={(row) => row.id}>
                {(row) => (
                  <View>
                    <Separator />
                    <Item size="sm" class="px-0 py-2"><RowText row={row()} /></Item>
                  </View>
                )}
              </Each>
            </View>
          )}
        </If>
      </Card>

      <Card size="sm" class="gap-2" testID="env-extras">
        <CardTitle>{t("console.env.extras")}</CardTitle>
        <View>
          <Each of={props.extras} key={(row) => row.id}>
            {(row) => (
              <View>
                <Separator />
                <Item
                  testID={`environment-open-${row().id}`}
                  size="sm"
                  class="px-1 py-2"
                  accessibilityLabel={`${row().label}, ${row().value}`}
                  onPress={() => props.onOpen(row().detail)}
                >
                  <StatusMark tone={row().tone ?? "muted"} />
                  <RowText row={row()} />
                  <ItemActions>
                    <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
                  </ItemActions>
                </Item>
              </View>
            )}
          </Each>
        </View>
      </Card>

      <If when={props.onOpenTools}>
        <Item testID="environment-open-tools" variant="outline" onPress={props.onOpenTools}>
          <ItemMedia variant="icon"><Icon name="sparkles" class="size-4 text-muted-foreground" /></ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("nav.tools")}</ItemTitle>
            <ItemDescription>{t("tools.scope")}</ItemDescription>
          </ItemContent>
          <ItemActions><Icon name="chevron-right" class="size-3.5 text-muted-foreground" /></ItemActions>
        </Item>
      </If>

      <Item
        testID="environment-open-repository"
        variant="outline"
        class="bg-card"
        onPress={() => props.onOpen("repository")}
      >
        <ItemMedia variant="icon">
          <Icon name="folder-git-2" class="size-4 text-muted-foreground" />
        </ItemMedia>
        <ItemContent class="gap-0.5">
          <ItemTitle>{t("environment.repository")}</ItemTitle>
          <ItemDescription class="text-xs">
            {[
              props.repositoryLabel,
              props.staleRegistrations > 0 ? t("repositories.stale", { count: props.staleRegistrations }) : null,
            ].filter(Boolean).join(" · ")}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <Icon name="chevron-right" class="size-3.5 text-muted-foreground" />
        </ItemActions>
      </Item>

      <Card size="sm" class="gap-2" testID="reclaimable-space">
        <CardTitle>{t("environment.reclaimableSpace")}</CardTitle>
        <Text class="text-sm text-muted-foreground">{t("console.env.reclaimHint")}</Text>
        <CommandLine command="rh worktrees list" />
      </Card>
    </View>
  );
}
