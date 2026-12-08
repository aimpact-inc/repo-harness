import { Clipboard, computed, signal, Text, View, type JSX } from "nsh";
import type { OperatorWriteFailure } from "../../api/write-result";
import {
  EXHAUSTED_AT_OR_ABOVE_USED_RANGE,
  type QuotaAccountReport,
  type QuotaReport,
  type QuotaWindowReport,
  type QuotaWindowState,
} from "@rh/core/board/quota";
import {
  SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH,
  type SeatRouteOverrideV1,
} from "@rh/core/board/seat-overrides";
import { agySeatLimits, buildSeatLaunch, type SeatLimitLevel } from "@rh/core/board/seat-launch";
import {
  effectiveSeatConfig,
  seatAccount,
  seatAccountQuotas,
  seatOnCredits,
} from "@rh/core/board/seat-routing";
import {
  CODEX_CREDIT_MODES,
  MODEL_FAMILY_LABELS,
  PI_SUB_AGENT_DEFAULTS,
  SEAT_IDS,
  SEAT_SCAFFOLD_SUB_AGENTS,
  SEAT_TOOLS,
  decodeSeatsSettingsRequest,
  frontendSeatModelFamily,
  getSeatConfig,
  isClaudeOrNeonSeat,
  isCouncilSeat,
  isOptionalSeat,
  isReviewSeat,
  isSeatScaffoldSubAgent,
  neonDeepSeatStarter,
  piSubAgentModel,
  seatHostId,
  seatRequiresEnabledHost,
  type BuiltinSeatId,
  type OptionalSeatId,
  type RoutingClass,
  type SeatConfigV1,
  type SeatRuntime,
  type SeatsConfigV1,
  type SeatsSettingsV1,
  type WorkerSeatId,
} from "@rh/core/board/seats-settings";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import type { SemanticTone } from "../../theme/tokens";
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
import { EnableSwitch, SaveResult } from "../settings/SettingsPage";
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
  councilStarter,
  seatChanges,
  setExplorer,
  setOptionalSeat,
  setPiSubAgentModel,
  setRoute,
  setRoutingValue,
  setSeatAdvisorModel,
  setSeatEffort,
  setSeatModel,
  setSeatRole,
  setSeatRuntime,
  setSeatTool,
  workerDeepStarter,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "./seats-api";

export type FormSeatId = "orchestrator" | "advisor" | "worker";
export const ARGV: Readonly<Record<FormSeatId, string>> = {
  orchestrator: "rh seats argv orchestrator --repository-id <repository-id>",
  advisor: "rh seats argv advisor --repository-id <repository-id>",
  worker: "rh seats argv worker --repository-id <repository-id> --parent <n> --issue <n>",
};

const LAYOUT: readonly (readonly FormSeatId[])[] = [
  ["orchestrator", "advisor", "worker"],
  ["worker", "worker", "worker"],
];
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

function launchOf(seat: BuiltinSeatId, runtime: SeatRuntime): string {
  if (seat === "orchestrator") {
    return `herdr-app do tab.new --name "$(${ARGV.orchestrator} --json | jq -r .tab)" --space "$(rh seats space --cwd <repo> | jq -r .id)" --folder <repo> --argv "$(${ARGV.orchestrator})"`;
  }
  if (seat === "advisor") {
    return `herdr-app do pane.split --direction right --pane <orchestrator-pane> --argv "$(${ARGV.advisor})"`;
  }
  if (isCouncilSeat(seat)) return "rh seats council --issue <n> --members fable,carbon";
  const reviewCommand = "rh board review --parent <n> --pr <n>";
  if (seat === "gatekeeper-light") return `${reviewCommand} --gatekeeper-light`;
  if (runtime === "agy" && isReviewSeat(seat) && seat !== "gatekeeper-fallback") {
    return reviewCommand;
  }
  const argv = isReviewSeat(seat)
    ? `rh seats argv ${seat === "gatekeeper-fallback" ? "gatekeeper" : seat} --repository-id <repository-id> --pr <n>`
    : ARGV.worker.replace("argv worker", `argv ${seat}`);
  return `herdr-app do tab.new --name "$(${argv} --json | jq -r .tab)" --space "$(rh seats space --cwd <worktree> | jq -r .id)" --folder <worktree> --argv "$(${argv})" --task <packet>`;
}

function SegmentedButtons<T extends string | null>(props: {
  readonly options: readonly {
    readonly value: T;
    readonly label: string;
    readonly off?: boolean;
  }[];
  readonly value: T;
  readonly disabled: boolean;
  readonly onPick: (value: T) => void;
}) {
  return (
    <View class="flex-row flex-wrap items-center gap-1">
      <Each of={props.options} key={(opt) => opt.value ?? "__null__"}>
        {(opt) => (
          <Button
            size="sm"
            variant="outline"
            selected={props.value === opt().value}
            disabled={props.disabled || opt().off}
            onPress={() => props.onPick(opt().value)}
          >
            {opt().label}
          </Button>
        )}
      </Each>
    </View>
  );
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
  readonly seat: BuiltinSeatId;
  readonly overridden?: boolean;
}) {
  return (
    <Item size="sm">
      <ItemMedia variant="icon">
        <Text class="text-sm font-semibold text-strong">{props.seat[0]!.toUpperCase()}</Text>
      </ItemMedia>
      <ItemContent class="gap-0.5">
        <ItemTitle>{t(`seats.${props.seat}.title`)}</ItemTitle>
        <Text class="text-xs text-muted-foreground">{t(`seats.${props.seat}.duty`)}</Text>
      </ItemContent>
      <ItemActions>
        <If when={props.overridden}>
          <Badge variant="warning">{t("seats.override.badge")}</Badge>
        </If>
        <Badge variant="secondary">{t(`seats.${props.seat}.count`)}</Badge>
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
  readonly seat: BuiltinSeatId;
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
  const instruction = signal<string>(props.current?.instruction ?? "");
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
    if (submitting() || instruction().trim().length === 0) return;
    submitting.set(true);
    failure.set(null);
    const outcome = await props.overrides.authorize({
      expected_revision: props.expectedRevision,
      seat: props.seat,
      runtime: runtime(),
      model: trimmedModel(),
      effort: effort(),
      instruction: instruction().trim(),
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
            seat: `${t(`seats.${props.seat}.short`)} (${props.seat})`,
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

        <View class="gap-1">
          <Text class="text-xs text-muted-foreground">
            {t("seats.override.instruction")}
          </Text>
          <Input
            value={instruction()}
            disabled={submitting()}
            placeholder={t("seats.override.instructionPlaceholder")}
            onChange={(e) => {
              failure.set(null);
              instruction.set(e.value.slice(0, SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH));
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
          disabled={instruction().trim().length === 0}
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
  readonly seat: BuiltinSeatId;
  readonly form: SeatsSettingsForm;
  readonly agents: AgentsSettingsForm;
  readonly settings: SeatsSettingsV1;
  readonly setup: SetupSnapshotV2 | null;
  readonly quota: QuotaController;
  readonly locked: boolean;
  readonly overridden: boolean;
}) {
  const customModel = signal("");
  const configured = computed(() => props.form.draft()?.[props.seat] ?? null);

  const recommendedOptional = computed(() => {
    const s = props.seat;
    if (!isOptionalSeat(s)) return null;
    if (s === "worker-light") return props.settings.defaults["worker-light"];
    if (s === "worker-neon-deep") {
      return neonDeepSeatStarter(
        props.settings.ranges.runtimes.filter((r) => r.enabled).map((r) => seatHostId(r.id)),
        props.form.draft()!["worker-neon"].runtime,
      );
    }
    if (s === "worker-deep") return workerDeepStarter(props.settings.ranges);
    if (s === "council") return councilStarter(props.settings.ranges);
    return GATEKEEPER_FALLBACK_STARTER;
  });

  return (
    <Card class="gap-0 p-0 overflow-hidden">
      <SeatHeader seat={props.seat} overridden={props.overridden} />

      <If when={isOptionalSeat(props.seat)}>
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
                setOptionalSeat(
                  cur,
                  props.seat as OptionalSeatId,
                  next ? recommendedOptional() : null,
                ),
              )
            }
          />
        </Row>
      </If>

      <If when={configured()}>
        {(draft) => {
          const range = () => props.settings.ranges.seats[props.seat];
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

          const advisorLaunch = () => {
            if (props.seat !== "advisor") return null;
            const qv = props.quota.view();
            const saved =
              (props.form.save().kind === "saved" ? props.form.base() : null) ??
              props.settings.config;
            return effectiveSeatConfig(
              props.seat,
              saved,
              seatAccountQuotas(
                qv.kind === "ready" ? qv.report.accounts : [],
                saved.routing,
              ),
            );
          };

          const limits = () => {
            const launchSeat =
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
                        setSeatRuntime(cur, props.seat, val, props.settings.ranges),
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
                          props.seat,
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
                            props.seat,
                            v,
                            props.settings.ranges.agy_models,
                          ),
                        );
                      }}
                    />
                  </If>
                </View>
              </Row>

              <If when={advisorLaunch()}>
                {(al) => (
                  <Row class="px-4 py-3 flex-row flex-wrap items-center gap-2">
                    <Text class="text-xs text-muted-foreground">
                      {t("seats.field.launchModel")}
                    </Text>
                    <Text class="font-mono text-sm font-medium text-strong">
                      {al().model ?? t("seats.model.hostDefault")}
                    </Text>
                    <If when={seatAccount(al()) === "antigravity_acp"}>
                      <Text class="text-xs text-muted-foreground">
                        {t("seats.quota.antigravityAcp")}
                      </Text>
                    </If>
                  </Row>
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

              <Row class="px-4 py-3 gap-2">
                <Text class="text-xs text-muted-foreground">{t("seats.field.effort")}</Text>
                <SegmentedButtons
                  disabled={props.locked}
                  value={draft().effort}
                  options={effortOptions()}
                  onPick={(val) =>
                    props.form.edit((cur) => setSeatEffort(cur, props.seat, val))
                  }
                />
              </Row>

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
                  const blocked = () =>
                    agyLocked() ||
                    draft().runtime === "pi" ||
                    tool() === "read" ||
                    (draft().runtime === "codex" &&
                      ((tool() === "shell" && on()) ||
                        tool() === "tasks" ||
                        tool() === "schedule"));

                  return (
                    <Row>
                      <Item size="sm" class="py-2">
                        <ItemContent>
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
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            checked={on()}
                            disabled={props.locked || (blocked() && !(ruled() && on()))}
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
                      const roleDisabled = () =>
                        role().writable === null ||
                        !runtime().fleet ||
                        !range().fleet.includes(role().name);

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
                            </ItemContent>
                            <ItemActions>
                              <Switch
                                checked={on()}
                                disabled={props.locked || (roleDisabled() && !on())}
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
    SEAT_IDS.filter(
      (id) => draft()[id] !== null && seatOnCredits(id, draft()[id]!, accounts()),
    ),
  );

  return (
    <Card class="gap-0 p-0 overflow-hidden">
      <CardHeader class="px-4 py-3">
        <CardTitle>{t("seats.routing.title")}</CardTitle>
      </CardHeader>

      <Each of={props.settings.ranges.routing.classes} key={(c) => c}>
        {(task) => {
          const route = () => draft().routing[task()];
          const candidates = () =>
            (task() === "frontend"
              ? props.settings.ranges.routing.frontend_seats
              : props.settings.ranges.routing.worker_seats
            ).filter((id) => {
              const s = getSeatConfig(draft(), id);
              return (
                s !== null &&
                !route().includes(id) &&
                (task() !== "frontend" || frontendSeatModelFamily(s) !== null)
              );
            });
          const move = (from: number, to: number) =>
            route().map((id, idx) =>
              idx === from ? route()[to]! : idx === to ? route()[from]! : id,
            );

          return (
            <Row class="px-4 py-3 gap-2">
              <Text class="text-xs text-muted-foreground">
                {t(`seats.routing.${task()}`)}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Each of={route()} key={(id) => id}>
                  {(id, index) => (
                    <Card variant="muted" size="xs" class="flex-row items-center gap-1 px-2 py-1">
                      <Text class="font-mono text-sm text-strong">
                        {`${index() + 1}. ${id()}`}
                      </Text>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={props.locked || index() === 0}
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(cur, task(), move(index(), index() - 1) as WorkerSeatId[]),
                          )
                        }
                      >
                        ↑
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={props.locked || index() === route().length - 1}
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(cur, task(), move(index(), index() + 1) as WorkerSeatId[]),
                          )
                        }
                      >
                        ↓
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={props.locked || route().length === 1}
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(
                              cur,
                              task(),
                              route().filter((s) => s !== id()) as WorkerSeatId[],
                            ),
                          )
                        }
                      >
                        ✕
                      </Button>
                    </Card>
                  )}
                </Each>
                <Each of={candidates()} key={(c) => c}>
                  {(cand) => (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={props.locked}
                      onPress={() =>
                        props.form.edit((cur) =>
                          setRoute(cur, task(), [...route(), cand()] as WorkerSeatId[]),
                        )
                      }
                    >
                      {`+ ${cand()}`}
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
  const selectedSeat = signal<BuiltinSeatId>("advisor");
  const overrideTarget = signal<BuiltinSeatId | null>(null);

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
  const overrideRevision = computed(() => {
    const ov = props.overrides.view();
    return ov.kind === "ready"
      ? ov.response.config_revision
      : (readySettings()?.config.revision ?? "absent");
  });
  const changedElsewhere = computed(() => {
    const s = readySettings();
    const b = base();
    return (
      s !== null &&
      b !== null &&
      props.form.request() !== null &&
      props.form.save().kind !== "saving" &&
      s.config.revision !== b.revision
    );
  });
  const changes = computed(() => {
    const b = base();
    const d = draft();
    return b && d ? seatChanges(b, d) : 0;
  });
  const refusedCode = computed(() => {
    const s = readySettings();
    const d = draft();
    if (!s || !d) return null;
    try {
      decodeSeatsSettingsRequest({ expected_revision: s.config.revision, seats: d });
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  });
  const notEnabled = computed(() => {
    const s = readySettings();
    const d = draft();
    if (!s || !d) return [];
    return SEAT_IDS.flatMap((id) => {
      const cfg = d[id];
      const runtimeEntry = cfg
        ? s.ranges.runtimes.find((r) => r.id === cfg.runtime)
        : undefined;
      return cfg !== null &&
        seatRequiresEnabledHost(id, cfg) &&
        runtimeEntry &&
        !runtimeEntry.enabled
        ? [{ id, runtime: cfg.runtime }]
        : [];
    });
  });

  return (
    <View testID="seats-section" class="gap-4">
      <Text
        role="header"
        accessibilityLevel={2}
        class="text-base font-semibold text-strong"
        style={{ fontFamily: FONT_DISPLAY }}
      >
        {t("seats.title")}
      </Text>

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

            <View class="gap-2.5">
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-base font-semibold text-strong">
                  {t("seats.layout.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">{t("seats.layout.hint")}</Text>
              </View>
              <View class="flex-row flex-wrap gap-3">
                {LAYOUT.map((panes, tabIdx) => (
                  <Card size="xs" class="flex-1 min-w-72">
                    <Text class="font-mono text-xs text-muted-foreground">
                      {t("seats.layout.tab", { n: tabIdx + 1 })}
                    </Text>
                    <View class="flex-row gap-1.5">
                      {panes.map((id) => (
                        <Button
                          variant="outline"
                          selected={id === selectedSeat()}
                          class="flex-1"
                          onPress={() => selectedSeat.set(id)}
                        >
                          {t(`seats.${id}.short`)}
                        </Button>
                      ))}
                    </View>
                  </Card>
                ))}
              </View>
            </View>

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
              <Each of={SEAT_IDS} key={(id) => id}>
                {(id) => {
                  const baseCfg = () => settings().config[id()];
                  const overrideCfg = () => activeOverrides()[id()];
                  const eff = () => overrideCfg() ?? baseCfg();
                  return (
                    <Row>
                      <Item size="sm" class="py-2.5">
                        <ItemContent class="gap-0.5">
                          <ItemTitle>
                            {t(`seats.${id()}.short`)}
                            <Text class="font-mono text-xs text-muted-foreground">{id()}</Text>
                            <If when={overrideCfg() !== undefined}>
                              <Badge variant="warning">{t("seats.override.badge")}</Badge>
                            </If>
                          </ItemTitle>
                          <Text class="font-mono text-xs text-muted-foreground">
                            {eff() === null
                              ? t("seats.routes.unconfigured")
                              : `${eff()!.runtime} · ${eff()!.model ?? t("seats.model.hostDefault")} · ${
                                  eff()!.effort ?? t("seats.effort.default")
                                }`}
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
                  disabled={false}
                  value={selectedSeat()}
                  options={SEAT_IDS.map((id) => ({
                    value: id,
                    label: t(`seats.${id}.short`),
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
                  overridden={activeOverrides()[selectedSeat()] !== undefined}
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
              changedElsewhere={changedElsewhere()}
            />

            <Card size="sm" class="flex-row flex-wrap items-center justify-between gap-3 py-3">
              <Text class="text-xs text-muted-foreground">
                {`${t("seats.savebar.target")} · ${
                  settings().config.revision === "absent"
                    ? "absent"
                    : `${settings().config.revision.slice(0, 13)}…`
                } · ${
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
                    refusedCode() !== null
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

            <If when={overrideTarget() !== null && settings().config[overrideTarget()!] !== null}>
              <SeatOverrideDialog
                seat={overrideTarget()!}
                base={settings().config[overrideTarget()!]!}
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
