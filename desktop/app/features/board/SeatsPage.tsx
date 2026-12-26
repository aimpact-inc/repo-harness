import { Clipboard, computed, signal, Text, View, type JSX } from "nsh";
import type { OperatorWriteFailure } from "../../api/write-result";
import {
  EXHAUSTED_AT_OR_ABOVE_USED_RANGE,
  type QuotaAccountReport,
  type QuotaReport,
  type QuotaWindowReport,
  type QuotaWindowState,
} from "@rh/core/board/seats-dispatch/quota";
import {
  seatOverrideIds,
  type SeatRouteOverrideV1,
} from "@rh/core/board/seats-dispatch/seat-overrides";
import { agySeatLimits, buildSeatLaunch, type SeatLimitLevel } from "@rh/core/board/seats-dispatch/seat-launch";
import {
  seatAccountQuotas,
  seatOnCredits,
} from "@rh/core/board/seats-dispatch/seat-routing";
import {
  CODEX_CREDIT_MODES,
  MODEL_FAMILY_LABELS,
  PI_SUB_AGENT_DEFAULTS,
  ROLE_SEAT_IDS,
  ROUTING_CLASSES,
  SEAT_SCAFFOLD_SUB_AGENTS,
  SEAT_TOOLS,
  WORKER_HARNESSES,
  allSeatIds,
  decodeSeatsSettingsRequest,
  getSeatConfig,
  isClaudeOrNeonSeat,
  isCouncilSeat,
  isOptionalSeat,
  isReviewSeat,
  isRoleSeatId,
  isSeatScaffoldSubAgent,
  isWorkerSeat,
  piSubAgentModel,
  seatHostId,
  seatRequiresEnabledHost,
  workerSeatIds,
  type LaunchSeatId,
  type RoleSeatId,
  type SeatConfigV1,
  type SeatId,
  type SeatRuntime,
  type SeatsConfigV1,
  type SeatsSettingsV1,
  type WorkerSeatId,
} from "@rh/core/board/seats-settings";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import type { SemanticTone } from "../../theme/tokens";
import { SegmentedButtons } from "../../components/SegmentedButtons";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Icon,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemHeader,
  ItemMedia,
  ItemTitle,
  Separator,
  Spinner,
  Switch,
  type BadgeVariant,
} from "../../ui";
import { EnableSwitch, SaveResult } from "../environment/AgentSettings";
import {
  formLocked,
  runtimeRowOf,
  type AgentsSettingsForm,
  type SettingsReason,
} from "../settings/settings-api";
import type { QuotaController } from "./quota-api";
import {
  GATEKEEPER_FALLBACK_STARTER,
  agyEffortMenu,
  agyToolLocked,
  byPriority,
  councilStarter,
  seatChanges,
  seatIdsOf,
  seatsDraftOf,
  setExplorer,
  setOptionalSeat,
  setPiSubAgentModel,
  setPriority,
  setRoutingValue,
  setSeatAdvisorModel,
  setSeatEffort,
  setSeatHarness,
  setSeatModel,
  setSeatRole,
  setSeatRuntime,
  setSeatTool,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "./seats-api";

export const ORCHESTRATOR_ARGV = "rh seats argv orchestrator --repository-id <repository-id>";

const CLAUDE_FAMILIES = Object.keys(MODEL_FAMILY_LABELS);

const LIMIT_BADGE: Readonly<Record<SeatLimitLevel, BadgeVariant>> = {
  enforced: "success",
  named_types_only: "warning",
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

/** A role seat has its own texts. A worker seat shows its id, which states the model and the effort. */
const seatText = (seat: SeatId, field: "title" | "short" | "duty" | "count"): string =>
  isRoleSeatId(seat)
    ? t(`seats.${seat}.${field}`)
    : field === "title" || field === "short"
      ? seat
      : t(`seats.worker.${field}`);

const routeText = (route: SeatRouteOverrideV1 | SeatConfigV1): string =>
  `${route.runtime} · ${route.model ?? t("seats.model.hostDefault")} · ${route.effort ?? t("seats.effort.default")}`;

function launchOf(seat: SeatId, runtime: SeatRuntime): string {
  if (seat === "orchestrator") {
    return `herdr-app do tab.new --name "$(${ORCHESTRATOR_ARGV} --json | jq -r .tab)" --space "$(rh seats space --cwd <repo> | jq -r .id)" --folder <repo> --argv "$(${ORCHESTRATOR_ARGV})"`;
  }
  if (isCouncilSeat(seat)) return "rh seats council --issue <n> --members fable,carbon";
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

/** A card row under a hairline rule. */
function Row(props: { readonly class?: string; readonly children?: JSX.Element }) {
  return (
    <View>
      <Separator />
      <View class={props.class}>{props.children}</View>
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
        <Text class="font-mono text-xs text-muted-foreground">
          {t(`seats.runtime.${props.runtime}`)}
        </Text>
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

function SeatHeader(props: {
  readonly seat: SeatId;
  readonly overridden?: boolean;
}) {
  return (
    <Item size="sm">
      <ItemMedia variant="icon">
        <Text class="text-sm font-semibold text-strong">{props.seat[0]!.toUpperCase()}</Text>
      </ItemMedia>
      <ItemContent class="gap-0.5">
        <ItemTitle>{seatText(props.seat, "title")}</ItemTitle>
        <Text class="text-xs text-muted-foreground">{seatText(props.seat, "duty")}</Text>
      </ItemContent>
      <ItemActions>
        <If when={props.overridden}>
          <Badge variant="warning">{t("seats.override.badge")}</Badge>
        </If>
        <Badge variant="secondary">{seatText(props.seat, "count")}</Badge>
      </ItemActions>
    </Item>
  );
}

function CommandLine(props: { readonly command: string }) {
  const status = signal<"idle" | "copied" | "failed">("idle");
  const settle = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), 1800);
  };
  const copy = () => {
    void Clipboard.writeText(props.command)
      .then((res) => settle(res === "failed" ? "failed" : "copied"))
      .catch(() => settle("failed"));
  };
  return (
    <Card variant="muted" size="xs" class="flex-row items-center justify-between gap-2 py-1 pr-1">
      <View class="flex-row items-baseline gap-2 flex-1 min-w-0">
        <Text class="font-mono text-xs text-placeholder">$</Text>
        <Text class="font-mono text-xs text-strong flex-1 min-w-0">{props.command}</Text>
      </View>
      <Button size="sm" variant="ghost" onPress={copy}>
        <Icon name={status() === "copied" ? "check" : "copy"} />
        {status() === "copied"
          ? t("copy.copied")
          : status() === "failed"
            ? t("copy.failed")
            : t("copy.idle")}
      </Button>
    </Card>
  );
}

function SeatOverrideDialog(props: {
  readonly seat: RoleSeatId;
  readonly base: SeatConfigV1;
  readonly current: SeatRouteOverrideV1 | undefined;
  readonly settings: SeatsSettingsV1;
  readonly expectedRevision: string;
  readonly overrides: SeatOverridesController;
  readonly onClose: () => void;
}) {
  const initial = props.current ?? props.base;
  const runtime = signal<SeatRuntime>(initial.runtime);
  const model = signal<string>(initial.model ?? "");
  const effort = signal<string | null>(initial.effort);
  const submitting = signal(false);
  const failure = signal<OperatorWriteFailure | null>(null);

  const trimmedModel = computed(() =>
    model().trim() === "" ? null : model().trim(),
  );
  const suggested = computed(() =>
    props.settings.ranges.seats[props.seat].models
      .filter((entry) => entry.runtime === runtime())
      .map((entry) => entry.model),
  );
  const agyMenu = computed(() =>
    runtime() === "agy"
      ? agyEffortMenu(trimmedModel(), props.settings.ranges.agy_models)
      : null,
  );
  const effortChoices = computed(() => [
    { value: null as string | null, label: t("seats.effort.default") },
    ...(runtime() === "agy" ? agyMenu() ?? [] : props.settings.ranges.efforts).map(
      (val) => ({ value: val as string | null, label: val }),
    ),
  ]);
  const modelChoices = computed(() => [
    ...(runtime() === "agy" ? [] : [{ value: "", label: t("seats.model.hostDefault") }]),
    ...suggested().map((v) => ({ value: v, label: v })),
  ]);

  const handleConfirm = async () => {
    if (submitting()) return;
    submitting.set(true);
    failure.set(null);
    const outcome = await props.overrides.authorize({
      expected_revision: props.expectedRevision,
      seat: props.seat,
      runtime: runtime(),
      model: trimmedModel(),
      effort: effort(),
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
        <DialogTitle>
          {t("seats.override.dialogTitle", {
            seat: `${seatText(props.seat, "short")} (${props.seat})`,
          })}
        </DialogTitle>
      </DialogHeader>
      <View class="gap-3">
        <View class="gap-1">
          <Text class="text-xs text-muted-foreground">{t("seats.field.runtime")}</Text>
          <SegmentedButtons
            disabled={submitting()}
            value={runtime()}
            options={props.settings.ranges.runtimes.map((entry) => ({
              value: entry.id,
              label: t(`seats.runtime.${entry.id}`),
            }))}
            onPick={(next) => {
              failure.set(null);
              runtime.set(next);
            }}
          />
        </View>

        <View class="gap-1">
          <Text class="text-xs text-muted-foreground">{t("seats.field.model")}</Text>
          <If when={modelChoices().length > 0}>
            <SegmentedButtons
              disabled={submitting()}
              value={model()}
              options={modelChoices()}
              onPick={(next) => {
                failure.set(null);
                model.set(next);
              }}
            />
          </If>
          <Input
            value={model()}
            mono
            autoCorrect={false}
            disabled={submitting()}
            placeholder={
              runtime() === "pi"
                ? t("seats.override.routePlaceholderPi")
                : t("seats.override.routePlaceholder")
            }
            onChange={(e) => {
              failure.set(null);
              model.set(e.value);
            }}
          />
        </View>

        <View class="gap-1">
          <Text class="text-xs text-muted-foreground">{t("seats.field.effort")}</Text>
          <SegmentedButtons
            disabled={submitting()}
            value={effort()}
            options={effortChoices()}
            onPick={(next) => {
              failure.set(null);
              effort.set(next);
            }}
          />
        </View>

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
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting()}
          onPress={props.onClose}
        >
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

function SeatCard(props: {
  readonly seat: SeatId;
  readonly form: SeatsSettingsForm;
  readonly agents: AgentsSettingsForm;
  readonly settings: SeatsSettingsV1;
  readonly setup: SetupSnapshotV2 | null;
  readonly quota: QuotaController;
  readonly locked: boolean;
  readonly overridden: boolean;
}) {
  const customModel = signal("");
  const configured = computed(() => {
    const draft = props.form.draft();
    return draft === null ? null : getSeatConfig(draft, props.seat);
  });

  const recommendedOptional = computed(() => {
    const s = props.seat;
    if (isWorkerSeat(s)) return getSeatConfig(props.settings.config, s);
    if (!isOptionalSeat(s)) return null;
    if (s === "council") return councilStarter(props.settings.ranges);
    return GATEKEEPER_FALLBACK_STARTER;
  });

  return (
    <Card class="gap-0 p-0 overflow-hidden">
      <SeatHeader seat={props.seat} overridden={props.overridden} />

      <If when={isOptionalSeat(props.seat) || isWorkerSeat(props.seat)}>
        <Row class="px-4 py-3 flex-row items-center justify-between gap-3">
          <Text class="text-sm text-muted-foreground">{t("seats.field.configured")}</Text>
          <Switch
            checked={configured() !== null}
            disabled={
              props.locked || (configured() === null && recommendedOptional() === null)
            }
            accessibilityLabel={t("seats.field.configured")}
            onChange={(next) =>
              props.form.edit((cur) =>
                isOptionalSeat(props.seat) || isWorkerSeat(props.seat)
                  ? setOptionalSeat(cur, props.seat, next ? recommendedOptional() : null)
                  : cur,
              )
            }
          />
        </Row>
      </If>

      <If when={configured()}>
        {(draft) => {
          const range = () =>
            isRoleSeatId(props.seat)
              ? props.settings.ranges.seats[props.seat]
              : props.settings.ranges.worker;
          /** The role seat whose route the form edits. The id of a worker seat states its route. */
          const role = (): RoleSeatId | null => (isRoleSeatId(props.seat) ? props.seat : null);
          const runtime = () =>
            props.settings.ranges.runtimes.find((r) => r.id === draft().runtime)!;
          const agy = () => draft().runtime === "agy";
          const suggested = () =>
            range().models.filter((e) => e.runtime === draft().runtime);
          const selected = () => suggested().find((e) => e.model === draft().model);
          const review = () => isReviewSeat(props.seat);
          const council = () => isCouncilSeat(props.seat);

          const modelOptions = () => [
            ...(agy() || council()
              ? []
              : [{ value: null as string | null, label: t("seats.model.hostDefault") }]),
            ...suggested().map((e) => ({ value: e.model as string | null, label: e.model })),
            ...(draft().model !== null && selected() === undefined
              ? [
                  {
                    value: draft().model as string | null,
                    label: draft().model!,
                  },
                ]
              : []),
          ];

          const agyMenu = () =>
            agy() ? agyEffortMenu(draft().model, props.settings.ranges.agy_models) : null;

          const effortOptions = () => [
            { value: null as string | null, label: t("seats.effort.default") },
            ...(agy() ? agyMenu() ?? [] : props.settings.ranges.efforts).map((ef) => ({
              value: ef as string | null,
              label: ef,
              off: !runtime().effort,
            })),
          ];

          const limits = () => {
            const launchSeat: LaunchSeatId =
              props.seat === "gatekeeper-fallback" ? "gatekeeper" : props.seat;
            return agy()
              ? agySeatLimits(launchSeat, draft())
              : buildSeatLaunch(launchSeat, draft(), "seats", []).limits;
          };

          const rolesList = () => [
            ...props.settings.ranges.roles,
            ...draft()
              .fleet.filter(
                (name) => !props.settings.ranges.roles.some((r) => r.name === name),
              )
              .map((name) => ({ name, writable: null as boolean | null })),
          ];

          return (
            <View class="gap-0">
              <If
                when={role()}
                else={
                  <Row class="px-4 py-3 gap-2">
                    <Text class="text-xs text-muted-foreground">{t("seats.field.route")}</Text>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="font-mono text-sm text-strong">{routeText(draft())}</Text>
                      <If when={!runtime().enabled}>
                        <InPlaceEnable runtime={draft().runtime} agents={props.agents} />
                      </If>
                    </View>
                  </Row>
                }
              >
                {(seat) => (
                  <View>
                      <Row class="px-4 py-3 gap-2">
                        <Text class="text-xs text-muted-foreground">{t("seats.field.runtime")}</Text>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <SegmentedButtons
                            disabled={props.locked}
                            value={draft().runtime as SeatRuntime}
                            options={props.settings.ranges.runtimes
                              .filter((e) => e.enabled)
                              .map((e) => ({ value: e.id, label: t(`seats.runtime.${e.id}`) }))}
                            onPick={(val) =>
                              props.form.edit((cur) =>
                                setSeatRuntime(cur, seat(), val, props.settings.ranges),
                              )
                            }
                          />
                          <Each
                            of={props.settings.ranges.runtimes.filter((e) => !e.enabled)}
                            key={(e) => e.id}
                          >
                            {(entry) => (
                              <InPlaceEnable runtime={entry().id} agents={props.agents} />
                            )}
                          </Each>
                        </View>
                        <If
                          when={
                            runtime().enabled &&
                            props.seat === "orchestrator" &&
                            !isClaudeOrNeonSeat(draft())
                          }
                        >
                          <Text class="text-xs text-muted-foreground">
                            {t("seats.runtime.orchestratorMode")}
                          </Text>
                        </If>
                      </Row>

                      <Row class="px-4 py-3 gap-2">
                        <Text class="text-xs text-muted-foreground">{t("seats.field.model")}</Text>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <SegmentedButtons
                            disabled={props.locked}
                            value={draft().model}
                            options={modelOptions()}
                            onPick={(val) =>
                              props.form.edit((cur) =>
                                setSeatModel(
                                  cur,
                                  seat(),
                                  val,
                                  props.settings.ranges.agy_models,
                                  suggested().find((e) => e.model === val)?.effort,
                                ),
                              )
                            }
                          />
                          <If when={!council()}>
                            <Input
                              size="sm"
                              value={customModel()}
                              mono
                              autoCorrect={false}
                              class="w-48"
                              disabled={props.locked}
                              placeholder={t("seats.model.custom")}
                              onChange={(e) => customModel.set(e.value)}
                              onSubmit={() => {
                                const v = customModel().trim();
                                if (!v) return;
                                customModel.set("");
                                props.form.edit((cur) =>
                                  setSeatModel(
                                    cur,
                                    seat(),
                                    v,
                                    props.settings.ranges.agy_models,
                                  ),
                                );
                              }}
                            />
                          </If>
                        </View>
                      </Row>
                  </View>
                )}
              </If>

              <If when={draft().runtime === "claude"}>
                <Row class="px-4 py-3 gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {t("seats.field.advisor")}
                  </Text>
                  <SegmentedButtons
                    disabled={props.locked}
                    value={draft().advisor_model}
                    options={[
                      { value: null as string | null, label: t("seats.advisor.off") },
                      ...CLAUDE_FAMILIES.map((m) => ({ value: m as string | null, label: m })),
                    ]}
                    onPick={(val) =>
                      props.form.edit((cur) => setSeatAdvisorModel(cur, props.seat, val))
                    }
                  />
                </Row>
              </If>

              <If when={role()}>
                {(seat) => (
                  <Row class="px-4 py-3 gap-2">
                    <Text class="text-xs text-muted-foreground">{t("seats.field.effort")}</Text>
                    <SegmentedButtons
                      disabled={props.locked}
                      value={draft().effort}
                      options={effortOptions()}
                      onPick={(val) =>
                        props.form.edit((cur) => setSeatEffort(cur, seat(), val))
                      }
                    />
                  </Row>
                )}
              </If>

              <If when={isWorkerSeat(props.seat) ? props.seat : null}>
                {(seat) => (
                  <Row class="px-4 py-3 gap-2">
                    <Text class="text-xs text-muted-foreground">{t("seats.field.harness")}</Text>
                    <SegmentedButtons
                      disabled={props.locked}
                      value={draft().harness ?? null}
                      options={[
                        { value: null, label: t("seats.harness.default") },
                        ...WORKER_HARNESSES.map((value) => ({ value, label: t(`seats.harness.${value}`) })),
                      ]}
                      onPick={(val) => props.form.edit((cur) => setSeatHarness(cur, seat(), val))}
                    />
                  </Row>
                )}
              </If>

              <Row class="px-4 pt-3 pb-1">
                <ItemHeader>{t("seats.tools.title")}</ItemHeader>
              </Row>
              <Each
                of={SEAT_TOOLS.filter(
                  (tool) => !(review() || council()) || range().tools.includes(tool),
                )}
                key={(tool) => tool}
              >
                {(tool) => {
                  const on = () => draft().tools.includes(tool());
                  const ruled = () => !range().tools.includes(tool());
                  const agyLocked = () =>
                    agy() && agyToolLocked(props.seat, draft().tools, tool());
                  const level = () =>
                    limits().find((l) => l.subject === tool())?.level ?? null;
                  /** Why the switch cannot move; null when it can. */
                  const why = (): string | null => {
                    if (ruled()) {
                      const id = tool();
                      return t(id === "edit" || id === "gh" ? `seats.tools.rule.${id}` : "seats.tools.rule.other");
                    }
                    if (agyLocked()) return t("seats.tools.why.agy");
                    if (draft().runtime === "pi") return t("seats.tools.why.pi");
                    if (tool() === "read") return t("seats.tools.why.read");
                    if (draft().runtime !== "codex") return null;
                    if (tool() === "shell" && on()) return t("seats.tools.why.codexShell");
                    return tool() === "tasks" || tool() === "schedule" ? t("seats.tools.why.codexTasks") : null;
                  };

                  return (
                    <Row>
                      <Item size="sm" class="py-2">
                        <ItemContent class="gap-0.5">
                          <ItemTitle>
                            {t(`seats.tool.${tool()}`)}
                            <If when={level()}>
                              {(lvl) => (
                                <Badge variant={LIMIT_BADGE[lvl()]}>
                                  {t(`seats.limit.${lvl()}`)}
                                </Badge>
                              )}
                            </If>
                          </ItemTitle>
                          <If when={why()}>
                            {(reason) => <Text class="text-xs text-muted-foreground">{reason()}</Text>}
                          </If>
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            checked={on()}
                            disabled={props.locked || (why() !== null && !(ruled() && on()))}
                            accessibilityLabel={t("seats.tools.allow", {
                              tool: t(`seats.tool.${tool()}`),
                            })}
                            onChange={(next) =>
                              props.form.edit((cur) =>
                                setSeatTool(cur, props.seat, tool(), next),
                              )
                            }
                          />
                        </ItemActions>
                      </Item>
                    </Row>
                  );
                }}
              </Each>

              <If when={!review()}>
                <View>
                  <Row class="px-4 pt-3 pb-1">
                    <ItemHeader>{t("seats.fleet.title")}</ItemHeader>
                  </Row>
                  <Each of={rolesList()} key={(r) => r.name}>
                    {(role) => {
                      const on = () => draft().fleet.includes(role().name);
                      const detail = () => {
                        const name = role().name;
                        return draft().runtime === "pi" && isSeatScaffoldSubAgent(name)
                          ? piSubAgentModel(name, props.form.draft()?.pi_sub_agent_models)
                          : props.setup?.fleet.find((f) => f.name === name)?.description ?? "";
                      };
                      const why = (): string | null => {
                        if (role().writable === null) return t("seats.fleet.why.unknown");
                        if (!runtime().fleet) return t("seats.fleet.why.runtime");
                        return range().fleet.includes(role().name) ? null : t("seats.fleet.why.writable");
                      };

                      return (
                        <Row>
                          <Item size="sm" class="py-2">
                            <ItemContent class="gap-0.5">
                              <ItemTitle>
                                <Text class="font-mono text-sm text-strong">{role().name}</Text>
                                <If when={role().writable !== null}>
                                  <Badge variant={role().writable ? "warning" : "secondary"}>
                                    {t(
                                      role().writable
                                        ? "seats.fleet.writable"
                                        : "seats.fleet.readOnly",
                                    )}
                                  </Badge>
                                </If>
                              </ItemTitle>
                              <If when={detail() !== ""}>
                                <Text class="text-xs text-muted-foreground">{detail()}</Text>
                              </If>
                              <If when={why()}>
                                {(reason) => <Text class="text-xs text-muted-foreground">{reason()}</Text>}
                              </If>
                            </ItemContent>
                            <ItemActions>
                              <Switch
                                checked={on()}
                                disabled={props.locked || (why() !== null && !on())}
                                accessibilityLabel={t("seats.fleet.allow", { role: role().name })}
                                onChange={(next) =>
                                  props.form.edit((cur) =>
                                    setSeatRole(cur, props.seat, role().name, next),
                                  )
                                }
                              />
                            </ItemActions>
                          </Item>
                        </Row>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <Row class="px-4 py-3 gap-2">
                <ItemHeader>{t("seats.launch.title")}</ItemHeader>
                <CommandLine command={launchOf(props.seat, draft().runtime)} />
              </Row>
            </View>
          );
        }}
      </If>
    </Card>
  );
}

function RoutingEditor(props: {
  readonly form: SeatsSettingsForm;
  readonly settings: SeatsSettingsV1;
  readonly quota: QuotaController;
  readonly locked: boolean;
}) {
  const draft = () => props.form.draft()!;
  const accounts = computed(() => {
    const qv = props.quota.view();
    return seatAccountQuotas(
      qv.kind === "ready" ? qv.report.accounts : [],
      draft().routing,
    );
  });
  const onCredits = computed(() =>
    allSeatIds(draft()).filter((id) => {
      const seat = getSeatConfig(draft(), id);
      return seat !== null && seatOnCredits(id, seat, accounts());
    }),
  );

  return (
    <Card class="gap-0 p-0 overflow-hidden">
      <CardHeader class="px-4 py-3">
        <CardTitle>{t("seats.routing.title")}</CardTitle>
      </CardHeader>

      <Each of={ROUTING_CLASSES} key={(c) => c}>
        {(task) => {
          const entries = () => byPriority(draft().routing[task()]);
          const candidates = () =>
            workerSeatIds(draft()).filter((id) => !entries().some((entry) => entry.seat === id));
          const set = (seat: WorkerSeatId, priority: number | null) =>
            props.form.edit((cur) => setPriority(cur, task(), seat, priority));

          return (
            <Row class="px-4 py-3 gap-2">
              <Text class="text-xs text-muted-foreground">
                {t(`seats.routing.${task()}`)}
              </Text>
              <If when={entries().length === 0}>
                <Text class="text-sm text-muted-foreground">{t("seats.routing.empty")}</Text>
              </If>
              <View testID={`route-${task()}`} class="flex-row flex-wrap items-center gap-2">
                <Each of={entries()} key={(entry) => entry.seat}>
                  {(entry) => (
                    <Card variant="muted" size="xs" class="flex-row items-center gap-1 px-2 py-1">
                      <Text class="font-mono text-sm text-strong">
                        {`${entry().priority} · ${entry().seat}`}
                      </Text>
                      <Button
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.up", { seat: entry().seat })}
                        disabled={props.locked || entry().priority === 1}
                        onPress={() => set(entry().seat, entry().priority - 1)}
                      >
                        <Icon name="chevron-up" />
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.down", { seat: entry().seat })}
                        disabled={props.locked}
                        onPress={() => set(entry().seat, entry().priority + 1)}
                      >
                        <Icon name="chevron-down" />
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={t("seats.routing.remove", { seat: entry().seat })}
                        disabled={props.locked}
                        onPress={() => set(entry().seat, null)}
                      >
                        <Icon name="x" />
                      </Button>
                    </Card>
                  )}
                </Each>
                <Each of={candidates()} key={(c) => c}>
                  {(cand) => (
                    <Button
                      size="sm"
                      variant="outline"
                      accessibilityLabel={t("seats.routing.add", { seat: cand() })}
                      disabled={props.locked}
                      onPress={() => set(cand(), (entries().at(-1)?.priority ?? 0) + 1)}
                    >
                      <Icon name="plus" />
                      {cand()}
                    </Button>
                  )}
                </Each>
              </View>
            </Row>
          );
        }}
      </Each>

      <Row class="px-4 py-3 gap-2">
        <Text class="text-xs text-muted-foreground">{t("seats.routing.explorer")}</Text>
        <SegmentedButtons
          disabled={props.locked}
          value={draft().routing.low_quota_explorer.model ?? ""}
          options={[
            ...CLAUDE_FAMILIES,
            ...(draft().routing.low_quota_explorer.model !== null &&
            !CLAUDE_FAMILIES.includes(draft().routing.low_quota_explorer.model!)
              ? [draft().routing.low_quota_explorer.model!]
              : []),
          ].map((m) => ({ value: m, label: m }))}
          onPick={(model) => props.form.edit((cur) => setExplorer(cur, { model }))}
        />
      </Row>

      <Row class="px-4 py-3 flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-xs text-muted-foreground">
          {t("seats.threshold.exhausted_at_or_above_used")}
        </Text>
        <Input
          size="sm"
          class="w-20"
          mono
          disabled={props.locked}
          value={String(draft().routing.exhausted_at_or_above_used)}
          onChange={(e) => {
            const txt = e.value;
            const parsed = Number(txt);
            if (
              txt.trim() !== "" &&
              Number.isInteger(parsed) &&
              parsed >= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.min &&
              parsed <= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.max
            ) {
              props.form.edit((cur) =>
                setRoutingValue(cur, "exhausted_at_or_above_used", parsed),
              );
            }
          }}
        />
      </Row>

      <Row class="px-4 py-3 gap-2">
        <Text class="text-xs text-muted-foreground">{t("seats.credits.mode")}</Text>
        <SegmentedButtons
          disabled={props.locked}
          value={draft().routing.codex_credit_mode}
          options={CODEX_CREDIT_MODES.map((m) => ({
            value: m,
            label: t(`seats.credits.${m}`),
          }))}
          onPick={(mode) =>
            props.form.edit((cur) => setRoutingValue(cur, "codex_credit_mode", mode))
          }
        />
        <If when={onCredits().length > 0}>
          <Text class="text-xs text-muted-foreground">
            {t("seats.credits.acting", { seats: onCredits().join(", ") })}
          </Text>
        </If>
      </Row>
    </Card>
  );
}

export interface SeatsSectionProps {
  readonly form: SeatsSettingsForm;
  readonly overrides: SeatOverridesController;
  readonly agents: AgentsSettingsForm;
  readonly setup: SetupSnapshotV2 | null;
  readonly quota: QuotaController;
}

export function SeatsSection(props: SeatsSectionProps) {
  const selectedSeat = signal<SeatId>("orchestrator");
  const overrideTarget = signal<RoleSeatId | null>(null);

  const view = props.form.view;
  const draft = props.form.draft;
  const base = props.form.base;

  const readySettings = computed<SeatsSettingsV1 | null>(() => {
    const v = view();
    return v.kind === "ready" ? v.settings : null;
  });
  const unavailableReason = computed(() => {
    const v = view();
    return v.kind === "unavailable" ? v.reason : null;
  });
  const activeOverrides = computed(() => {
    const ov = props.overrides.view();
    return ov.kind === "ready" ? ov.response.overrides : {};
  });
  const overriddenSeats = computed<readonly SeatId[]>(() => seatOverrideIds(activeOverrides()));
  const overrideRevision = computed(() => {
    const ov = props.overrides.view();
    return ov.kind === "ready"
      ? ov.response.config_revision
      : (readySettings()?.config.revision ?? "absent");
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

      <If when={readySettings()}>
        {(settings) => (
          <View class="gap-5">
            <Text class="text-sm text-muted-foreground">{t("seats.lead")}</Text>

            <Card class="gap-0 p-0 overflow-hidden">
              <CardHeader class="px-4 py-3">
                <CardTitle>{t("seats.routes.title")}</CardTitle>
              </CardHeader>
              <If when={props.overrides.needsReload()}>
                <Row class="p-3">
                  <Alert variant="destructive">
                    <AlertTitle>{t("write.reload.title")}</AlertTitle>
                    <AlertDescription>{t("write.reload.body")}</AlertDescription>
                  </Alert>
                </Row>
              </If>
              <Each of={ROLE_SEAT_IDS} key={(id) => id}>
                {(id) => {
                  const baseCfg = () => getSeatConfig(settings().config, id());
                  const overrideCfg = () => activeOverrides()[id()];
                  const eff = () => overrideCfg() ?? baseCfg();
                  return (
                    <Row>
                      <Item size="sm" class="py-2.5">
                        <ItemContent class="gap-0.5">
                          <ItemTitle>
                            {seatText(id(), "short")}
                            <Text class="font-mono text-xs text-muted-foreground">{id()}</Text>
                            <If when={overrideCfg() !== undefined}>
                              <Badge variant="warning">{t("seats.override.badge")}</Badge>
                            </If>
                          </ItemTitle>
                          <Text class="font-mono text-xs text-muted-foreground">
                            {eff() === null ? t("seats.routes.unconfigured") : routeText(eff()!)}
                          </Text>
                        </ItemContent>
                        <ItemActions>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={
                              baseCfg() === null ||
                              props.overrides.needsReload() ||
                              props.overrides.view().kind !== "ready"
                            }
                            onPress={() => overrideTarget.set(id())}
                          >
                            {t("seats.override.change")}
                          </Button>
                          <If when={overrideCfg() !== undefined}>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={
                                props.overrides.needsReload() ||
                                props.overrides.view().kind !== "ready"
                              }
                              onPress={() => {
                                void props.overrides.revoke({
                                  expected_revision: overrideRevision(),
                                  seat: id(),
                                  owner_approved: true,
                                });
                              }}
                            >
                              {t("seats.override.revoke")}
                            </Button>
                          </If>
                        </ItemActions>
                      </Item>
                    </Row>
                  );
                }}
              </Each>
            </Card>

            <If when={draft()}>
              <View class="gap-4">
                <SegmentedButtons
                  testID="seat-picker"
                  disabled={false}
                  value={selectedSeat()}
                  options={seatIdsOf(seatsDraftOf(settings().config), draft()!).map((id) => ({
                    value: id,
                    label: seatText(id, "short"),
                  }))}
                  onPick={(s) => selectedSeat.set(s)}
                />

                <SeatCard
                  seat={selectedSeat()}
                  form={props.form}
                  agents={props.agents}
                  settings={settings()}
                  setup={props.setup}
                  quota={props.quota}
                  locked={formLocked(props.form)}
                  overridden={overriddenSeats().includes(selectedSeat())}
                />

                <Card class="gap-0 p-0 overflow-hidden">
                  <CardHeader class="px-4 py-3">
                    <CardTitle>{t("seats.piModels.title")}</CardTitle>
                  </CardHeader>
                  <Each of={SEAT_SCAFFOLD_SUB_AGENTS} key={(r) => r}>
                    {(role) => (
                      <Row class="px-4 py-2.5 flex-row flex-wrap items-center justify-between gap-2">
                        <Text class="text-sm text-foreground w-36">{role()}</Text>
                        <Input
                          size="sm"
                          class="flex-1 min-w-60"
                          mono
                          autoCorrect={false}
                          disabled={formLocked(props.form)}
                          placeholder={PI_SUB_AGENT_DEFAULTS[role()].model}
                          value={draft()!.pi_sub_agent_models?.[role()] ?? ""}
                          onChange={(e) =>
                            props.form.edit((cur) =>
                              setPiSubAgentModel(cur, role(), e.value),
                            )
                          }
                        />
                      </Row>
                    )}
                  </Each>
                </Card>

                <RoutingEditor
                  form={props.form}
                  settings={settings()}
                  quota={props.quota}
                  locked={formLocked(props.form)}
                />
              </View>
            </If>

            <SaveResult
              save={props.form.save()}
              reload={props.form.reload}
              changedElsewhere={props.form.changedElsewhere()}
            />

            <If when={notEnabled().length > 0 || refused()}>
              <Alert testID="seats-save-blocked" variant="warning" live>
                <AlertTitle>
                  {[
                    ...notEnabled().map(({ seats, runtime }) =>
                      t("seats.savebar.notEnabled", {
                        seats: seats.map((id) => seatText(id, "short")).join(t("seats.savebar.separator")),
                        runtime: t(`seats.runtime.${runtime}`),
                      }),
                    ),
                    ...(refused() ? [t("seats.savebar.refused")] : []),
                  ].join(" ")}
                </AlertTitle>
              </Alert>
            </If>

            <Card size="sm" class="flex-row flex-wrap items-center justify-between gap-3 py-3">
              <Text class="text-xs text-muted-foreground">
                {`${t("seats.savebar.target")} · ${
                  changes() === 0
                    ? t("seats.savebar.clean")
                    : t("seats.savebar.dirty", { count: changes() })
                }`}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  disabled={props.form.request() === null || formLocked(props.form)}
                  onPress={props.form.discard}
                >
                  {t("settings.discard")}
                </Button>
                <Button
                  testID="save-seats-settings"
                  loading={props.form.save().kind === "saving"}
                  disabled={
                    props.form.request() === null ||
                    formLocked(props.form) ||
                    notEnabled().length > 0 ||
                    refused()
                  }
                  onPress={props.form.submit}
                >
                  {props.form.save().kind === "saving"
                    ? t("settings.saving")
                    : t("settings.save")}
                </Button>
              </View>
            </Card>
            <Text class="text-xs text-muted-foreground">{t("seats.footnote")}</Text>

            <If when={overrideTarget() !== null && getSeatConfig(settings().config, overrideTarget()!) !== null}>
              <SeatOverrideDialog
                seat={overrideTarget()!}
                base={getSeatConfig(settings().config, overrideTarget()!)!}
                current={activeOverrides()[overrideTarget()!]}
                settings={settings()}
                expectedRevision={overrideRevision()}
                overrides={props.overrides}
                onClose={() => overrideTarget.set(null)}
              />
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
