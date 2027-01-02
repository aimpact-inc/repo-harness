import { computed, signal, Text, View, type JSX } from "nsh";
import type { OperatorWriteFailure } from "../../api/write-result";
import {
  EXHAUSTED_AT_OR_ABOVE_USED_RANGE,
  type QuotaAccountReport,
  type QuotaReport,
  type QuotaWindowReport,
  type QuotaWindowState,
} from "@rh/core/board/seats-dispatch/quota";
import type { SeatRouteOverrideV1 } from "@rh/core/board/seats-dispatch/seat-overrides";
import { agySeatLimits, buildSeatLaunch, type SeatLimitLevel } from "@rh/core/board/seats-dispatch/seat-launch";
import {
  seatAccountQuotas,
  seatOnCredits,
} from "@rh/core/board/seats-dispatch/seat-routing";
import {
  CODEX_CREDIT_MODES,
  MODEL_FAMILY_LABELS,
  CURRENT_ROLE_SEAT_IDS,
  ROUTING_CLASSES,
  SEAT_TOOLS,
  WORKER_HARNESSES,
  allSeatIds,
  decodeSeatsSettingsRequest,
  getSeatConfig,
  isReviewSeat,
  isCurrentRoleSeatId,
  isWorkerSeat,
  routesOfSeat,
  seatHostId,
  seatRequiresEnabledHost,
  withSeatConfig,
  workerSeatIds,
  type LaunchSeatId,
  type RoutingClass,
  type SeatModelEntryV1,
  type CurrentRoleSeatId,
  type SeatConfigV1,
  type CurrentSeatId,
  type SeatRuntime,
  type CurrentSeatsConfigV1,
  type SeatsSettingsV1,
  type WorkerSeatId,
} from "@rh/core/board/seats-settings";
import { workerSeatId } from "@rh/core/board/worker-seat-id";
import { t } from "../../i18n";
import { CommandLine } from "../../components/CommandLine";
import { SettingRow } from "../../components/SettingRow";
import { WorkerTile } from "../../components/WorkerTile";
import type { SemanticTone } from "../../theme/tokens";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Icon,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  SegmentedControl,
  Separator,
  Spinner,
  Switch,
  type BadgeVariant,
} from "../../ui";
import { EnableSwitch } from "../environment/AgentSettings";
import { SettingsSaveBar } from "../settings/SettingsSaveBar";
import {
  formLocked,
  runtimeRowOf,
  type AgentsSettingsForm,
  type SettingsReason,
} from "../settings/settings-api";
import type { QuotaController } from "./quota-api";
import { routeLine, routeWords, type Route } from "./seat-words";
import {
  GATEKEEPER_FALLBACK_STARTER,
  addWorker,
  agyEffortMenu,
  agyToolLocked,
  byPriority,
  restoreWorker,
  seatChanges,
  seatIdsOf,
  seatsDraftOf,
  setOptionalSeat,
  setPriority,
  setRoutingValue,
  setSeatAdvisorModel,
  setSeatEffort,
  setSeatHarness,
  setSeatModel,
  setSeatRuntime,
  setSeatTool,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "./seats-api";

const LIMIT_BADGE: Readonly<Record<SeatLimitLevel, BadgeVariant>> = {
  enforced: "success",
  common_commands: "warning",
  instructions_only: "warning",
};

type QuotaTone = Extract<SemanticTone, "danger" | "warning" | "unknown" | "ok">;

export const QUOTA_TONE: Readonly<Record<QuotaWindowState, QuotaTone>> = {
  exhausted: "danger",
  tight: "warning",
  unknown: "unknown",
  normal: "ok",
  surplus: "ok",
  absent: "unknown",
};

const QUOTA_TONE_BADGE: Readonly<Record<QuotaTone, BadgeVariant>> = {
  danger: "destructive",
  warning: "warning",
  unknown: "outline",
  ok: "success",
};

const QUOTA_ATTENTION_STATES = new Set<QuotaWindowState>(["exhausted", "tight", "unknown"]);
export const quotaAttention = (report: QuotaReport): readonly QuotaAccountReport[] =>
  report.accounts.filter((a) => QUOTA_ATTENTION_STATES.has(a.state));

export function QuotaUnavailable(props: { readonly reason: SettingsReason }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{t("setup.quota.unavailable")}</AlertTitle>
      <AlertDescription>
        {t("setup.quota.unavailableBody", {
          reason: t(`setup.quota.reason.${props.reason}`),
        })}
      </AlertDescription>
    </Alert>
  );
}

function windowLength(minutes: number): string {
  if (minutes % 1440 === 0) return t("setup.quota.days", { count: minutes / 1440 });
  if (minutes % 60 === 0) return t("setup.quota.hours", { count: minutes / 60 });
  return t("setup.quota.minutes", { count: minutes });
}

export function QuotaWindow(props: {
  readonly window: QuotaWindowReport;
  readonly bare?: boolean;
}) {
  const details = () => {
    const parts: string[] = [];
    if (props.window.used_percent !== null) {
      parts.push(t("setup.quota.used", { percent: props.window.used_percent }));
    }
    if (props.window.resets_at !== null) {
      parts.push(
        t("setup.quota.resets", {
          time: new Date(props.window.resets_at).toLocaleString(),
        }),
      );
    }
    if (props.window.pace !== null) {
      parts.push(
        t("setup.quota.pace", {
          pace: `${props.window.pace > 0 ? "+" : ""}${props.window.pace}`,
        }),
      );
    }
    return parts.join(" · ");
  };

  return (
    <View class="flex-row flex-wrap items-center gap-2">
      <Text class="font-mono text-sm font-medium text-strong">{props.window.window}</Text>
      <If when={props.window.window_minutes !== null}>
        <Text class="text-xs text-muted-foreground">
          {windowLength(props.window.window_minutes!)}
        </Text>
      </If>
      <If when={!props.bare}>
        <Badge variant={QUOTA_TONE_BADGE[QUOTA_TONE[props.window.state]]}>
          {t(`setup.quota.state.${props.window.state}`)}
        </Badge>
      </If>
      <If when={details().length > 0}>
        <Text class="text-sm text-foreground">{details()}</Text>
      </If>
      <If
        when={
          (props.window.state === "unknown" || props.window.state === "absent") &&
          props.window.reason !== null
        }
      >
        <Text class="text-xs text-muted-foreground">{props.window.reason!}</Text>
      </If>
    </View>
  );
}

/** A role seat has its own name. A worker seat goes by its model, as its id does. */
const seatName = (seat: CurrentSeatId, config: SeatConfigV1 | null): string => {
  if (isCurrentRoleSeatId(seat)) return t(`seats.${seat}.name`);
  return config === null ? seat : routeLine(config);
};

function launchOf(seat: CurrentSeatId, runtime: SeatRuntime): string {
  const reviewCommand = "rh board review --parent <n> --pr <n>";
  if (seat === "gatekeeper-light") return `${reviewCommand} --gatekeeper-light`;
  if (runtime === "agy" && isReviewSeat(seat) && seat !== "gatekeeper-fallback") {
    return reviewCommand;
  }
  const argv = isReviewSeat(seat)
    ? `rh seats argv ${seat === "gatekeeper-fallback" ? "gatekeeper" : seat} --repository-id <repository-id> --pr <n>`
    : `rh seats argv ${seat} --repository-id <repository-id> --parent <n> --issue <n>`;
  return `herdr-app do tab.new --name "$(${argv} --json | jq -r .tab)" --space "$(rh seats space --cwd <worktree> | jq -r .id)" --folder <worktree> --argv "$(${argv})" --task <packet>`;
}

/** The runtime tile, the model and the effort. */
function RouteLabel(props: { readonly route: Route; readonly wide?: boolean }) {
  const words = () => routeWords(props.route);
  return (
    <View class="flex-row items-center gap-2">
      <WorkerTile size="xs" family={props.route.runtime} label={words().runtime} />
      <Text class="text-sm text-strong">{words().model}</Text>
      <If when={words().effort}>{(effort) => <Text class="text-xs text-muted-foreground">{effort()}</Text>}</If>
      <If when={props.wide}><Text class="text-xs text-muted-foreground">{words().runtime}</Text></If>
    </View>
  );
}

/** A card of this page: what it is for, then its rows. */
function Group(props: { readonly title: string; readonly hint: string; readonly children?: JSX.Element }) {
  return (
    <Card class="gap-0 p-0 overflow-hidden">
      <CardHeader class="px-4 py-3">
        <CardTitle>{props.title}</CardTitle>
        <CardDescription>{props.hint}</CardDescription>
      </CardHeader>
      {props.children}
    </Card>
  );
}

/** A row that says what is set, and opens its controls in place. */
function OpenRow(props: {
  readonly testID: string;
  readonly title: string;
  readonly hint: string;
  readonly mark?: JSX.Element;
  readonly summary: JSX.Element;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children?: JSX.Element;
}) {
  return (
    <View>
      <Separator />
      <Item testID={props.testID} size="sm" expanded={props.open} onPress={props.onToggle}>
        <View class="w-48 gap-0.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-medium text-strong">{props.title}</Text>
            {props.mark}
          </View>
          <Text class="text-xs text-muted-foreground">{props.hint}</Text>
        </View>
        <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-x-5 gap-y-2">{props.summary}</View>
        <Icon name={props.open ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
      </Item>
      <If when={props.open}>
        <View testID={`${props.testID}-open`} class="gap-4 bg-background px-4 py-4">{props.children}</View>
      </If>
    </View>
  );
}

function InPlaceEnable(props: {
  readonly runtime: SeatRuntime;
  readonly agents: AgentsSettingsForm;
}) {
  const row = computed(() => runtimeRowOf(props.agents, seatHostId(props.runtime)));
  return (
    <If when={row() !== null && props.agents.draft() !== null}>
      <View class="flex-row items-center gap-2 px-2 py-1">
        <Text class="text-xs text-muted-foreground">{t(`seats.runtime.${props.runtime}`)}</Text>
        <EnableSwitch
          row={row()!}
          draft={props.agents.draft()!}
          locked={formLocked(props.agents)}
          onEdit={props.agents.edit}
        />
      </View>
    </If>
  );
}

type EditSeats = (change: (draft: CurrentSeatsConfigV1) => CurrentSeatsConfigV1) => void;

/** The choice of a runtime, a model and an effort. The parent holds the route and what each choice changes. */
function RouteFields(props: {
  readonly id: string;
  readonly route: Route;
  readonly ranges: SeatsSettingsV1["ranges"];
  /** The models on offer, for every runtime. */
  readonly models: readonly SeatModelEntryV1[];
  /** Also offers the default model of the runtime and a typed id. */
  readonly anyModel?: boolean;
  readonly locked: boolean;
  /** Turns on a runtime that is off, in place. */
  readonly agents?: AgentsSettingsForm;
  readonly onRuntime: (runtime: SeatRuntime) => void;
  readonly onModel: (model: string | null, effort: string | undefined) => void;
  readonly onEffort: (effort: string | null) => void;
}) {
  const typing = signal(false);
  const agy = () => props.route.runtime === "agy";
  const offered = () => props.models.filter((entry) => entry.runtime === props.route.runtime);
  const models = (): readonly (string | null)[] => {
    const known: readonly (string | null)[] = [
      ...(agy() || !props.anyModel ? [] : [null]),
      ...offered().map((entry) => entry.model),
    ];
    // A route without a model is the default of the runtime, or a model that is still to choose.
    return props.route.model === null || known.includes(props.route.model) || typing() ? known : [...known, props.route.model];
  };
  /** An Antigravity model id holds its effort, so the name alone does not tell two of them apart. */
  const modelText = (model: string | null) => {
    if (model === null && !props.anyModel) return t("seats.new.pick");
    const words = routeWords({ runtime: props.route.runtime, model, effort: null });
    return [words.model, words.effort].filter(Boolean).join(" ");
  };
  const pick = (model: string | null) =>
    props.onModel(model, offered().find((entry) => entry.model === model)?.effort);
  const efforts = () =>
    agy() ? agyEffortMenu(props.route.model, props.ranges.agy_models) ?? [] : props.ranges.efforts;

  return (
    <>
      <SettingRow title={t("seats.field.runtime")} hint={t("seats.field.runtimeHint")}>
        <View class="flex-row flex-wrap items-center gap-2">
          <SegmentedControl
            disabled={props.locked}
            accessibilityLabel={t("seats.field.runtime")}
            value={props.route.runtime}
            options={props.ranges.runtimes
              .filter((entry) => entry.enabled || entry.id === props.route.runtime)
              .map((entry) => ({ value: entry.id, label: t(`seats.runtime.${entry.id}`) }))}
            onPick={(runtime) => {
              typing.set(false);
              props.onRuntime(runtime);
            }}
          />
          <If when={props.agents}>
            {(agents) => (
              <Each of={props.ranges.runtimes.filter((entry) => !entry.enabled)} key={(entry) => entry.id}>
                {(entry) => <InPlaceEnable runtime={entry().id} agents={agents()} />}
              </Each>
            )}
          </If>
        </View>
      </SettingRow>

      <SettingRow title={t("seats.field.model")}>
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={typing()}>
            <Input
              testID={`${props.id}-model-id`}
              size="sm"
              value={props.route.model ?? ""}
              mono
              autoCorrect={false}
              class="w-64"
              disabled={props.locked}
              accessibilityLabel={t("seats.model.other")}
              placeholder={props.route.runtime === "pi" ? "provider/model" : t("seats.model.id")}
              onChange={(e) => pick(e.value.trim() === "" ? null : e.value.trim())}
            />
          </If>
          <DropdownMenu
            align="end"
            trigger={
              <Button
                testID={`${props.id}-model`}
                size="sm"
                variant="outline"
                disabled={props.locked}
                accessibilityLabel={`${t("seats.field.model")} ${modelText(props.route.model)}`}
              >
                {typing() ? t("seats.model.other") : modelText(props.route.model)}
                <Icon name="chevron-down" class="text-muted-foreground" />
              </Button>
            }
          >
            <Each of={models()} key={(model) => model ?? "__default__"}>
              {(model) => (
                <DropdownMenuItem
                  testID={`${props.id}-model-${model() ?? "default"}`}
                  description={model() ?? undefined}
                  trailingIcon={!typing() && model() === props.route.model ? "check" : undefined}
                  onSelect={() => {
                    typing.set(false);
                    pick(model());
                  }}
                >
                  {modelText(model())}
                </DropdownMenuItem>
              )}
            </Each>
            <If when={props.anyModel}>
              <DropdownMenuItem testID={`${props.id}-model-other`} onSelect={() => typing.set(true)}>
                {t("seats.model.other")}
              </DropdownMenuItem>
            </If>
          </DropdownMenu>
        </View>
      </SettingRow>

      <If when={efforts().length > 0}>
        <SettingRow title={t("seats.field.effort")}>
          <SegmentedControl
            disabled={props.locked}
            accessibilityLabel={t("seats.field.effort")}
            value={props.route.effort}
            options={[
              { value: null as string | null, label: t("seats.effort.default") },
              ...efforts().map((value) => ({ value: value as string | null, label: value })),
            ]}
            onPick={props.onEffort}
          />
        </SettingRow>
      </If>
    </>
  );
}

/** The route of a role seat, for the saved setting and for a temporary one. */
function SeatRouteFields(props: {
  readonly seat: CurrentRoleSeatId;
  readonly config: SeatConfigV1;
  readonly ranges: SeatsSettingsV1["ranges"];
  readonly locked: boolean;
  readonly onEdit: EditSeats;
  readonly agents?: AgentsSettingsForm;
}) {
  return (
    <RouteFields
      id={`seat-${props.seat}`}
      route={props.config}
      ranges={props.ranges}
      models={props.ranges.seats[props.seat].models}
      anyModel
      locked={props.locked}
      agents={props.agents}
      onRuntime={(runtime) => props.onEdit((cur) => setSeatRuntime(cur, props.seat, runtime, props.ranges))}
      onModel={(model, effort) =>
        props.onEdit((cur) => setSeatModel(cur, props.seat, model, props.ranges.agy_models, effort))
      }
      onEffort={(effort) => props.onEdit((cur) => setSeatEffort(cur, props.seat, effort))}
    />
  );
}

/** A new worker for one tier. The edit saves with the rest of the page. */
function NewWorkerDialog(props: {
  readonly task: RoutingClass;
  readonly settings: SeatsSettingsV1;
  readonly draft: CurrentSeatsConfigV1;
  readonly onAdd: (route: Route) => void;
  readonly onClose: () => void;
}) {
  const ranges = () => props.settings.ranges;
  /** Only a runtime that is on and has a model of the catalog can hold a worker. */
  const usable = () =>
    ranges().runtimes.filter(
      (entry) => entry.enabled && ranges().worker.models.some((model) => model.runtime === entry.id),
    );
  /** The owner picks the model: rh prefers none, and a preset one could be the dearest. */
  const route = signal<Route>({ runtime: usable()[0]?.id ?? "claude", model: null, effort: null });
  const listed = () => props.draft.routing[props.task].some((entry) => entry.seat === workerSeatId(route()));
  return (
    <Dialog open onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogHeader>
        <DialogTitle>{t("seats.new.title", { tier: t(`seats.routing.${props.task}`) })}</DialogTitle>
        <DialogDescription>{t("seats.new.hint")}</DialogDescription>
      </DialogHeader>
      <If when={usable().length > 0} else={<Text class="text-sm text-muted-foreground">{t("seats.new.noRuntime")}</Text>}>
        <View class="gap-4">
          <RouteFields
            id="new-worker"
            route={route()}
            ranges={{ ...ranges(), runtimes: usable() }}
            models={ranges().worker.models}
            locked={false}
            onRuntime={(runtime) => route.set({ runtime, model: null, effort: null })}
            onModel={(model, effort) =>
              route.set({ ...route(), model, effort: effort ?? (route().runtime === "agy" ? null : route().effort) })
            }
            onEffort={(effort) => route.set({ ...route(), effort })}
          />
          <If when={listed()}>
            <Text class="text-sm text-warning-text">{t("seats.new.listed")}</Text>
          </If>
        </View>
      </If>
      <DialogFooter>
        <Button size="sm" variant="ghost" onPress={props.onClose}>{t("seats.override.cancel")}</Button>
        <Button
          testID="new-worker-add"
          size="sm"
          disabled={route().model === null || listed()}
          onPress={() => {
            props.onAdd(route());
            props.onClose();
          }}
        >
          {t("seats.new.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Another route for one seat that takes effect at once. The saved setting stays, and comes back with one press. */
function TemporaryRouteDialog(props: {
  readonly seat: CurrentRoleSeatId;
  readonly base: SeatConfigV1;
  readonly current: SeatRouteOverrideV1 | undefined;
  readonly settings: SeatsSettingsV1;
  readonly expectedRevision: string;
  readonly overrides: SeatOverridesController;
  readonly onClose: () => void;
}) {
  const { runtime, model, effort } = props.current ?? props.base;
  const draft = signal<CurrentSeatsConfigV1>(
    withSeatConfig(seatsDraftOf(props.settings.config), props.seat, { ...props.base, runtime, model, effort }),
  );
  const config = () => getSeatConfig(draft(), props.seat)!;
  const submitting = signal(false);
  const failure = signal<OperatorWriteFailure | null>(null);

  const handleConfirm = async () => {
    if (submitting()) return;
    submitting.set(true);
    failure.set(null);
    const outcome = await props.overrides.authorize({
      expected_revision: props.expectedRevision,
      seat: props.seat,
      runtime: config().runtime,
      model: config().model,
      effort: config().effort,
      owner_approved: true,
    });
    submitting.set(false);
    if (outcome.state === "ok") {
      props.onClose();
      return;
    }
    failure.set(outcome);
  };

  return (
    <Dialog
      open
      dismissible={!submitting()}
      onOpenChange={(open) => {
        if (!open && !submitting()) props.onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("seats.override.dialogTitle", { seat: t(`seats.${props.seat}.name`) })}</DialogTitle>
        <DialogDescription>{t("seats.override.hint")}</DialogDescription>
      </DialogHeader>
      <View class="gap-4">
        <SeatRouteFields
          seat={props.seat}
          config={config()}
          ranges={props.settings.ranges}
          locked={submitting()}
          onEdit={(change) => {
            failure.set(null);
            draft.set(change(draft()));
          }}
        />
        <If when={failure()}>
          {(f) => (
            <Alert variant="destructive">
              <AlertTitle>
                {f().state === "refused"
                  ? (f() as Extract<OperatorWriteFailure, { state: "refused" }>).error.message
                  : t("settings.refused.title")}
              </AlertTitle>
              <AlertDescription>
                {f().state === "refused"
                  ? (f() as Extract<OperatorWriteFailure, { state: "refused" }>).error.next_action
                  : t("settings.unreachable")}
              </AlertDescription>
            </Alert>
          )}
        </If>
      </View>
      <DialogFooter>
        <Button size="sm" variant="ghost" disabled={submitting()} onPress={props.onClose}>
          {t("seats.override.cancel")}
        </Button>
        <Button
          size="sm"
          loading={submitting()}
          onPress={() => {
            void handleConfirm();
          }}
        >
          {submitting() ? t("seats.override.submitting") : t("seats.override.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** What few owners change: the advisor, the tools and the launch command. */
function MoreFields(props: {
  readonly seat: CurrentSeatId;
  readonly config: SeatConfigV1;
  readonly settings: SeatsSettingsV1;
  readonly locked: boolean;
  readonly onEdit: EditSeats;
}) {
  const range = () =>
    isCurrentRoleSeatId(props.seat) ? props.settings.ranges.seats[props.seat] : props.settings.ranges.worker;
  const agy = () => props.config.runtime === "agy";
  const limits = () => {
    const launchSeat: LaunchSeatId = props.seat === "gatekeeper-fallback" ? "gatekeeper" : props.seat;
    return agy() ? agySeatLimits(launchSeat, props.config) : buildSeatLaunch(launchSeat, props.config, "seats").limits;
  };
  return (
    <>
      <If when={props.config.runtime === "claude"}>
        <SettingRow title={t("seats.field.advisor")} hint={t("seats.field.advisorHint")}>
          <SegmentedControl
            disabled={props.locked}
            accessibilityLabel={t("seats.field.advisor")}
            value={props.config.advisor_model}
            options={[
              { value: null as string | null, label: t("seats.advisor.off") },
              ...Object.entries(MODEL_FAMILY_LABELS).map(([id, label]) => ({ value: id as string | null, label })),
            ]}
            onPick={(val) => props.onEdit((cur) => setSeatAdvisorModel(cur, props.seat, val))}
          />
        </SettingRow>
      </If>

      <View class="gap-3">
        <Text class="text-sm font-medium text-strong">{t("seats.tools.title")}</Text>
        <Each
          of={SEAT_TOOLS.filter((tool) => !isReviewSeat(props.seat) || range().tools.includes(tool))}
          key={(tool) => tool}
        >
          {(tool) => {
            const on = () => props.config.tools.includes(tool());
            const ruled = () => !range().tools.includes(tool());
            const level = () => limits().find((l) => l.subject === tool())?.level ?? null;
            /** Why the switch cannot move; null when it can. */
            const why = (): string | null => {
              if (ruled()) {
                const id = tool();
                return t(id === "edit" || id === "gh" ? `seats.tools.rule.${id}` : "seats.tools.rule.other");
              }
              if (agy() && agyToolLocked(props.seat, props.config.tools, tool())) return t("seats.tools.why.agy");
              if (props.config.runtime === "pi") return t("seats.tools.why.pi");
              if (tool() === "read") return t("seats.tools.why.read");
              if (props.config.runtime !== "codex") return null;
              if (tool() === "shell" && on()) return t("seats.tools.why.codexShell");
              return tool() === "tasks" || tool() === "schedule" ? t("seats.tools.why.codexTasks") : null;
            };
            return (
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-2">
                  <Text class="text-sm text-foreground">{t(`seats.tool.${tool()}`)}</Text>
                  <If when={level()}>
                    {(lvl) => <Badge variant={LIMIT_BADGE[lvl()]}>{t(`seats.limit.${lvl()}`)}</Badge>}
                  </If>
                  <If when={why()}>{(reason) => <Text class="text-xs text-muted-foreground">{reason()}</Text>}</If>
                </View>
                <Switch
                  checked={on()}
                  disabled={props.locked || (why() !== null && !(ruled() && on()))}
                  accessibilityLabel={t("seats.tools.allow", { tool: t(`seats.tool.${tool()}`) })}
                  onChange={(next) => props.onEdit((cur) => setSeatTool(cur, props.seat, tool(), next))}
                />
              </View>
            );
          }}
        </Each>
      </View>

      <View class="gap-2">
        <Text class="text-sm font-medium text-strong">{t("seats.launch.title")}</Text>
        <CommandLine command={launchOf(props.seat, props.config.runtime)} />
      </View>
    </>
  );
}

interface EditorProps {
  readonly form: SeatsSettingsForm;
  readonly settings: SeatsSettingsV1;
  readonly locked: boolean;
  /** One row of the page is open at a time. */
  readonly open: string | null;
  readonly onOpen: (row: string | null) => void;
}

/** The workers of each tier in their order; an open tier can add, move and remove them. */
function TierRows(props: EditorProps) {
  const draft = () => props.form.draft()!;
  return (
    <Each of={ROUTING_CLASSES} key={(task) => task}>
      {(task) => {
        const id = () => `route-${task()}`;
        const entries = () => byPriority(draft().routing[task()]);
        const candidates = () =>
          workerSeatIds(draft()).filter((seat) => !entries().some((entry) => entry.seat === seat));
        const config = (seat: WorkerSeatId) => getSeatConfig(draft(), seat)!;
        const last = () => entries().at(-1)?.priority ?? 0;
        const creating = signal(false);
        const set = (seat: WorkerSeatId, priority: number | null) =>
          props.form.edit((cur) => setPriority(cur, task(), seat, priority));
        return (
          <OpenRow
            testID={id()}
            title={t(`seats.routing.${task()}`)}
            hint={t(`seats.routing.${task()}Hint`)}
            open={props.open === id()}
            onToggle={() => props.onOpen(props.open === id() ? null : id())}
            summary={
              <If
                when={entries().length > 0}
                else={<Text class="text-sm text-warning-text">{t("seats.routing.empty")}</Text>}
              >
                <Each of={entries()} key={(entry) => entry.seat}>
                  {(entry) => (
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-xs text-muted-foreground">{String(entry().priority)}</Text>
                      <RouteLabel route={config(entry().seat)} />
                    </View>
                  )}
                </Each>
              </If>
            }
          >
            <Each of={entries()} key={(entry) => entry.seat}>
              {(entry) => {
                const name = () => routeLine(config(entry().seat));
                return (
                  <View class="flex-row items-center gap-3">
                    <Text class="w-4 text-sm text-muted-foreground">{String(entry().priority)}</Text>
                    <View class="flex-1 min-w-0"><RouteLabel route={config(entry().seat)} wide /></View>
                    <View class="flex-row items-center gap-1">
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.up", { seat: name() })}
                        disabled={props.locked || entry().priority === 1}
                        onPress={() => set(entry().seat, entry().priority - 1)}
                      >
                        <Icon name="chevron-up" />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.down", { seat: name() })}
                        disabled={props.locked}
                        onPress={() => set(entry().seat, entry().priority + 1)}
                      >
                        <Icon name="chevron-down" />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.remove", { seat: name() })}
                        disabled={props.locked}
                        onPress={() => set(entry().seat, null)}
                      >
                        <Icon name="x" />
                      </Button>
                    </View>
                  </View>
                );
              }}
            </Each>
            <View class="flex-row flex-wrap items-center justify-between gap-3">
              <Text class="flex-1 min-w-40 text-xs text-muted-foreground">{t("seats.routing.sameNumber")}</Text>
              <DropdownMenu
                align="end"
                trigger={
                  <Button testID={`${id()}-add`} size="sm" variant="outline" disabled={props.locked}>
                    <Icon name="plus" />
                    {t("seats.routing.add")}
                  </Button>
                }
              >
                <Each of={candidates()} key={(seat) => seat}>
                  {(seat) => (
                    <DropdownMenuItem
                      testID={`${id()}-add-${seat()}`}
                      onSelect={() => set(seat(), last() + 1)}
                    >
                      {routeLine(config(seat()))}
                    </DropdownMenuItem>
                  )}
                </Each>
                <If when={candidates().length > 0}><DropdownMenuSeparator /></If>
                <DropdownMenuItem testID={`${id()}-new`} icon="plus" onSelect={() => creating.set(true)}>
                  {t("seats.routing.new")}
                </DropdownMenuItem>
              </DropdownMenu>
            </View>
            <If when={creating()}>
              <NewWorkerDialog
                task={task()}
                settings={props.settings}
                draft={draft()}
                onAdd={(route) => props.form.edit((cur) => addWorker(cur, task(), route, last() + 1))}
                onClose={() => creating.set(false)}
              />
            </If>
          </OpenRow>
        );
      }}
    </Each>
  );
}

/** Every worker, folded: the tiers above say what matters, and a worker has only its own few settings. */
function WorkerRows(props: EditorProps) {
  const listed = signal(false);
  const draft = () => props.form.draft()!;
  const saved = () => seatsDraftOf(props.settings.config);
  const workers = () => seatIdsOf(saved(), draft()).filter(isWorkerSeat);
  const places = (seat: WorkerSeatId) =>
    routesOfSeat(draft().routing, seat).map((task) => t(`seats.routing.${task}`)).join(t("seats.savebar.separator"));
  return (
    <If when={workers().length > 0}>
      <Card class="gap-0 p-0 overflow-hidden">
        <Item testID="seat-workers" size="sm" expanded={listed()} onPress={() => listed.set(!listed())}>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("seats.workers.title", { count: workers().length })}</ItemTitle>
            <Text class="text-xs text-muted-foreground">{t("seats.workers.hint")}</Text>
          </ItemContent>
          <ItemActions>
            <Icon name={listed() ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
          </ItemActions>
        </Item>
        <If when={listed()}>
          <Each of={workers()} key={(seat) => seat}>
            {(seat) => {
              const id = () => `seat-${seat()}`;
              const config = () => getSeatConfig(draft(), seat());
              /** A worker that the edit removes still shows, so the owner can take it back. */
              const shown = () => config() ?? getSeatConfig(saved(), seat())!;
              const words = () => routeWords(shown());
              return (
                <OpenRow
                  testID={id()}
                  title={[words().model, words().effort].filter(Boolean).join(" ")}
                  hint={words().runtime}
                  mark={
                    <If when={config() === null}>
                      <Badge variant="warning">{t("seats.workers.removed")}</Badge>
                    </If>
                  }
                  open={props.open === id()}
                  onToggle={() => props.onOpen(props.open === id() ? null : id())}
                  summary={
                    <Text class="text-sm text-muted-foreground">{places(seat()) || t("seats.workers.unused")}</Text>
                  }
                >
                  <If
                    when={config()}
                    else={
                      <Button
                        size="sm"
                        variant="outline"
                        class="self-start"
                        disabled={props.locked}
                        onPress={() => props.form.edit((cur) => restoreWorker(cur, saved(), seat()))}
                      >
                        {t("seats.workers.restore")}
                      </Button>
                    }
                  >
                    {(worker) => (
                      <>
                        <SettingRow title={t("seats.field.harness")} hint={t("seats.field.harnessHint")}>
                          <SegmentedControl
                            disabled={props.locked}
                            accessibilityLabel={t("seats.field.harness")}
                            value={worker().harness ?? null}
                            options={[
                              { value: null, label: t("seats.harness.default") },
                              ...WORKER_HARNESSES.map((value) => ({ value, label: t(`seats.harness.${value}`) })),
                            ]}
                            onPick={(val) => props.form.edit((cur) => setSeatHarness(cur, seat(), val))}
                          />
                        </SettingRow>
                        <MoreFields
                          seat={seat()}
                          config={worker()}
                          settings={props.settings}
                          locked={props.locked}
                          onEdit={props.form.edit}
                        />
                        <Button
                          testID={`${id()}-remove`}
                          size="sm"
                          variant="outline"
                          class="self-start"
                          disabled={props.locked}
                          onPress={() => props.form.edit((cur) => setOptionalSeat(cur, seat(), null))}
                        >
                          {t("seats.workers.remove")}
                        </Button>
                      </>
                    )}
                  </If>
                </OpenRow>
              );
            }}
          </Each>
        </If>
      </Card>
    </If>
  );
}

/** The four review seats: what each is for, what runs on it, and its controls in place. */
function ReviewRows(
  props: EditorProps & { readonly agents: AgentsSettingsForm; readonly overrides: SeatOverridesController },
) {
  const more = signal(false);
  const replacing = signal<CurrentRoleSeatId | null>(null);
  const response = () => {
    const view = props.overrides.view();
    return view.kind === "ready" ? view.response : null;
  };
  const revision = () => response()?.config_revision ?? props.settings.config.revision;
  const canReplace = () => response() !== null && !props.overrides.needsReload();
  const savedConfig = (seat: CurrentRoleSeatId) => getSeatConfig(props.settings.config, seat);
  return (
    <>
      <If when={props.overrides.needsReload()}>
        <View class="px-4 pb-3">
          <Alert variant="destructive">
            <AlertTitle>{t("write.reload.title")}</AlertTitle>
            <AlertDescription>{t("write.reload.body")}</AlertDescription>
          </Alert>
        </View>
      </If>
      <Each of={CURRENT_ROLE_SEAT_IDS} key={(seat) => seat}>
        {(seat) => {
          const id = () => `seat-${seat()}`;
          const config = () => getSeatConfig(props.form.draft()!, seat());
          const temporary = () => response()?.overrides[seat()];
          const running = (): Route | null => temporary() ?? config();
          return (
            <OpenRow
              testID={id()}
              title={t(`seats.${seat()}.name`)}
              hint={t(`seats.${seat()}.duty`)}
              mark={
                <If when={temporary()}><Badge variant="warning">{t("seats.override.badge")}</Badge></If>
              }
              open={props.open === id()}
              onToggle={() => {
                more.set(false);
                props.onOpen(props.open === id() ? null : id());
              }}
              summary={
                <If
                  when={running()}
                  else={<Text class="text-sm text-muted-foreground">{t("seats.review.off")}</Text>}
                >
                  {(route) => <RouteLabel route={route()} />}
                </If>
              }
            >
              <If when={temporary()}>
                {(route) => (
                  <Alert testID={`${id()}-temporary`} variant="warning">
                    <AlertTitle>{t("seats.override.active", { route: routeLine(route()) })}</AlertTitle>
                    <AlertDescription>
                      <Button
                        size="sm"
                        variant="outline"
                        class="self-start"
                        disabled={!canReplace()}
                        onPress={() => {
                          void props.overrides.revoke({
                            expected_revision: revision(),
                            seat: seat(),
                            owner_approved: true,
                          });
                        }}
                      >
                        {t("seats.override.revoke")}
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}
              </If>

              <If when={seat() === "gatekeeper-fallback"}>
                <SettingRow title={t("seats.review.use")}>
                  <Switch
                    checked={config() !== null}
                    disabled={props.locked}
                    accessibilityLabel={t("seats.review.use")}
                    onChange={(on) =>
                      props.form.edit((cur) =>
                        setOptionalSeat(cur, "gatekeeper-fallback", on ? GATEKEEPER_FALLBACK_STARTER : null),
                      )
                    }
                  />
                </SettingRow>
              </If>

              <If when={config()}>
                {(current) => (
                  <>
                    <SeatRouteFields
                      seat={seat()}
                      config={current()}
                      ranges={props.settings.ranges}
                      locked={props.locked}
                      agents={props.agents}
                      onEdit={props.form.edit}
                    />
                    <View class="flex-row flex-wrap items-center justify-between gap-2">
                      <Button
                        testID={`${id()}-more`}
                        size="sm"
                        variant="ghost"
                        expanded={more()}
                        onPress={() => more.set(!more())}
                      >
                        <Icon name={more() ? "chevron-down" : "chevron-right"} />
                        {t("seats.more")}
                      </Button>
                      <If when={savedConfig(seat()) !== null}>
                        <Button
                          testID={`${id()}-replace`}
                          size="sm"
                          variant="ghost"
                          disabled={!canReplace()}
                          onPress={() => replacing.set(seat())}
                        >
                          {t("seats.override.change")}
                        </Button>
                      </If>
                    </View>
                    <If when={more()}>
                      <MoreFields
                        seat={seat()}
                        config={current()}
                        settings={props.settings}
                        locked={props.locked}
                        onEdit={props.form.edit}
                      />
                    </If>
                  </>
                )}
              </If>
            </OpenRow>
          );
        }}
      </Each>
      <If when={replacing()}>
        {(seat) => (
          <If when={savedConfig(seat())}>
            {(base) => (
              <TemporaryRouteDialog
                seat={seat()}
                base={base()}
                current={response()?.overrides[seat()]}
                settings={props.settings}
                expectedRevision={revision()}
                overrides={props.overrides}
                onClose={() => replacing.set(null)}
              />
            )}
          </If>
        )}
      </If>
    </>
  );
}

/** When an account counts as used up, and whether Codex then goes on with paid credits. */
function QuotaRules(props: {
  readonly form: SeatsSettingsForm;
  readonly quota: QuotaController;
  readonly locked: boolean;
}) {
  const routing = () => props.form.draft()!.routing;
  const onCredits = computed(() => {
    const view = props.quota.view();
    const draft = props.form.draft()!;
    const accounts = seatAccountQuotas(view.kind === "ready" ? view.report.accounts : [], draft.routing);
    return allSeatIds(draft).flatMap((id) => {
      const seat = getSeatConfig(draft, id);
      return seat !== null && seatOnCredits(id, seat, accounts) ? [seatName(id, seat)] : [];
    });
  });
  return (
    <>
      <View>
        <Separator />
        <View class="px-4 py-3">
          <SettingRow title={t("seats.threshold.title")} hint={t("seats.threshold.hint")}>
            <View class="flex-row items-center gap-2">
              <Input
                size="sm"
                class="w-16"
                mono
                accessibilityLabel={t("seats.threshold.title")}
                disabled={props.locked}
                value={String(routing().exhausted_at_or_above_used)}
                onChange={(e) => {
                  const parsed = Number(e.value);
                  if (
                    e.value.trim() !== "" &&
                    Number.isInteger(parsed) &&
                    parsed >= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.min &&
                    parsed <= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.max
                  ) {
                    props.form.edit((cur) => setRoutingValue(cur, "exhausted_at_or_above_used", parsed));
                  }
                }}
              />
              <Text class="text-sm text-muted-foreground">%</Text>
            </View>
          </SettingRow>
        </View>
      </View>
      <View>
        <Separator />
        <View class="px-4 py-3">
          <SettingRow
            title={t("seats.credits.mode")}
            hint={
              onCredits().length > 0
                ? t("seats.credits.acting", { seats: onCredits().join(t("seats.savebar.separator")) })
                : t("seats.credits.hint")
            }
          >
            <SegmentedControl
              disabled={props.locked}
              accessibilityLabel={t("seats.credits.mode")}
              value={routing().codex_credit_mode}
              options={CODEX_CREDIT_MODES.map((mode) => ({ value: mode, label: t(`seats.credits.${mode}`) }))}
              onPick={(mode) => props.form.edit((cur) => setRoutingValue(cur, "codex_credit_mode", mode))}
            />
          </SettingRow>
        </View>
      </View>
    </>
  );
}

export interface SeatsSectionProps {
  readonly form: SeatsSettingsForm;
  readonly overrides: SeatOverridesController;
  readonly agents: AgentsSettingsForm;
  readonly quota: QuotaController;
}

/**
 * Who writes, who reviews, and what happens when the quota ends. Each row says what is set in plain words, and a press
 * opens its controls in place.
 */
export function SeatsSection(props: SeatsSectionProps) {
  const open = signal<string | null>(null);
  const view = props.form.view;
  const settings = computed<SeatsSettingsV1 | null>(() => {
    const v = view();
    return v.kind === "ready" ? v.settings : null;
  });
  const unavailableReason = computed(() => {
    const v = view();
    return v.kind === "unavailable" ? v.reason : null;
  });
  const locked = () => formLocked(props.form);
  return (
    <View testID="seats-section" class="gap-4">
      <If when={view().kind === "loading"}>
        <Spinner label={t("settings.pending.title")} />
      </If>

      <If when={unavailableReason()}>
        {(reason) => (
          <Alert variant="destructive">
            <AlertTitle>{t("settings.failed.title")}</AlertTitle>
            <AlertDescription>{t(`settings.reason.${reason()}`)}</AlertDescription>
          </Alert>
        )}
      </If>

      <If when={props.form.draft() === null ? null : settings()}>
        {(ready) => (
          <>
            <Group title={t("seats.write.title")} hint={t("seats.write.hint")}>
              <TierRows form={props.form} settings={ready()} locked={locked()} open={open()} onOpen={(row) => open.set(row)} />
            </Group>
            <WorkerRows form={props.form} settings={ready()} locked={locked()} open={open()} onOpen={(row) => open.set(row)} />
            <Group title={t("seats.review.title")} hint={t("seats.review.hint")}>
              <ReviewRows
                form={props.form}
                settings={ready()}
                locked={locked()}
                open={open()}
                onOpen={(row) => open.set(row)}
                agents={props.agents}
                overrides={props.overrides}
              />
            </Group>
            <Group title={t("seats.quota.title")} hint={t("seats.quota.hint")}>
              <QuotaRules form={props.form} quota={props.quota} locked={locked()} />
            </Group>
          </>
        )}
      </If>
    </View>
  );
}

/** The foot of the seats area. It also says which seats use a runtime that is off, because that blocks every save. */
export function SeatsSaveBar(props: { readonly form: SeatsSettingsForm }) {
  const { base, draft, view } = props.form;
  const readySettings = computed<SeatsSettingsV1 | null>(() => {
    const v = view();
    return v.kind === "ready" ? v.settings : null;
  });
  const changes = computed(() => {
    const b = base();
    const d = draft();
    return b && d ? seatChanges(b, d) : 0;
  });
  const refused = computed(() => {
    const s = readySettings();
    const d = draft();
    if (!s || !d) return false;
    try {
      decodeSeatsSettingsRequest({ expected_revision: s.config.revision, seats: d });
      return false;
    } catch {
      return true;
    }
  });
  /** The runtimes that are off, each with the seats that still use it. */
  const notEnabled = computed(() => {
    const s = readySettings();
    const d = draft();
    if (!s || !d) return [];
    return s.ranges.runtimes
      .filter((entry) => !entry.enabled)
      .map((entry) => ({
        runtime: entry.id,
        seats: allSeatIds(d).filter((id) => {
          const cfg = getSeatConfig(d, id);
          return cfg !== null && cfg.runtime === entry.id && seatRequiresEnabledHost(id, cfg);
        }),
      }))
      .filter((entry) => entry.seats.length > 0);
  });

  const blocked = () => notEnabled().length > 0 || refused();

  return (
    <SettingsSaveBar
      testID="save-seats-settings"
      form={props.form}
      summary={`${t("seats.savebar.target")} · ${t("seats.savebar.dirty", { count: changes() })}`}
      isBlocked={blocked()}
      blocked={
        <If when={blocked()}>
          <Alert testID="seats-save-blocked" variant="warning" live>
            <AlertTitle>
              {[
                ...notEnabled().map(({ seats, runtime }) =>
                  t("seats.savebar.notEnabled", {
                    seats: seats.map((id) => seatName(id, getSeatConfig(draft()!, id))).join(t("seats.savebar.separator")),
                    runtime: t(`seats.runtime.${runtime}`),
                  }),
                ),
                ...(refused() ? [t("seats.savebar.refused")] : []),
              ].join(" ")}
            </AlertTitle>
          </Alert>
        </If>
      }
    />
  );
}
