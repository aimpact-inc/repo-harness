import { computed, signal, Text, View } from "nsh";
import type { OperatorWriteFailure } from "../../api/write-result";
import {
  EXHAUSTED_AT_OR_ABOVE_USED_RANGE,
  type QuotaAccountReport,
  type QuotaReport,
  type QuotaWindowReport,
  type QuotaWindowState,
} from "../../contracts/src/core/board/quota";
import {
  SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH,
  type SeatRouteOverrideV1,
} from "../../contracts/src/core/board/seat-overrides";
import { agySeatLimits, buildSeatLaunch, type SeatLimitLevel } from "../../contracts/src/core/board/seat-launch";
import {
  effectiveSeatConfig,
  seatAccount,
  seatAccountQuotas,
  seatOnCredits,
} from "../../contracts/src/core/board/seat-routing";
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
  isRetiredSeatModel,
  isReviewSeat,
  isSeatScaffoldSubAgent,
  neonDeepSeatStarter,
  piSubAgentModel,
  retiredSeatModelField,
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
} from "../../contracts/src/core/board/seats-settings";
import type { SetupSnapshotV2 } from "../../contracts/src/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  RhBadge,
  RhButton,
  RhCard,
  RhDialog,
  RhErrorBanner,
  RhInput,
  RhSectionHeader,
  RhSpinner,
  RhStatusDot,
  RhSwitch,
  type SemanticTone,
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

const LIMIT_TONE: Readonly<Record<SeatLimitLevel, SemanticTone>> = {
  enforced: "ok",
  named_types_only: "warning",
  common_commands: "warning",
  instructions_only: "warning",
};

export const QUOTA_TONE: Readonly<Record<QuotaWindowState, SemanticTone>> = {
  exhausted: "danger",
  tight: "warning",
  unknown: "unknown",
  normal: "ok",
  surplus: "ok",
  absent: "unknown",
};

const QUOTA_ATTENTION_STATES = new Set<QuotaWindowState>(["exhausted", "tight", "unknown"]);
export const quotaAttention = (report: QuotaReport): readonly QuotaAccountReport[] =>
  report.accounts.filter((a) => QUOTA_ATTENTION_STATES.has(a.state));

export function QuotaUnavailable(props: { readonly reason: SettingsReason }) {
  return (
    <RhErrorBanner
      title={t("setup.quota.unavailable")}
      detail={t("setup.quota.unavailableBody", {
        reason: t(`setup.quota.reason.${props.reason}`),
      })}
    />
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
      <Text class="text-[13px] font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
        {props.window.window}
      </Text>
      <If when={props.window.window_minutes !== null}>
        <Text class="text-[12px] text-muted-foreground">
          {windowLength(props.window.window_minutes!)}
        </Text>
      </If>
      <If when={!props.bare}>
        <View class="flex-row items-center gap-1">
          <RhStatusDot tone={QUOTA_TONE[props.window.state]} />
          <Text class="text-[13px] text-foreground">
            {t(`setup.quota.state.${props.window.state}`)}
          </Text>
        </View>
      </If>
      <If when={details().length > 0}>
        <Text class="text-[13px] text-foreground">{details()}</Text>
      </If>
      <If
        when={
          (props.window.state === "unknown" || props.window.state === "absent") &&
          props.window.reason !== null
        }
      >
        <Text class="text-[12px] text-muted-foreground">{props.window.reason!}</Text>
      </If>
    </View>
  );
}

function launchOf(seat: BuiltinSeatId, runtime: SeatRuntime): string {
  if (seat === "orchestrator") {
    return `herdr-app do tab.new --name "$(${ARGV.orchestrator} --json | jq -r .tab)" --space <id> --folder <repo> --argv "$(${ARGV.orchestrator})"`;
  }
  if (seat === "advisor") {
    return `herdr-app do pane.split --direction right --pane <orchestrator-pane> --argv "$(${ARGV.advisor})"`;
  }
  if (isCouncilSeat(seat)) return "rh seats council --issue <n> --members fable,carbon";
  const reviewCommand = "rh board review --parent <n> --pr <n> --space <id>";
  if (seat === "gatekeeper-light") return `${reviewCommand} --gatekeeper-light`;
  if (runtime === "agy" && isReviewSeat(seat) && seat !== "gatekeeper-fallback") {
    return reviewCommand;
  }
  const argv = isReviewSeat(seat)
    ? `rh seats argv ${seat === "gatekeeper-fallback" ? "gatekeeper" : seat} --repository-id <repository-id> --pr <n>`
    : ARGV.worker.replace("argv worker", `argv ${seat}`);
  return `herdr-app do tab.new --name "$(${argv} --json | jq -r .tab)" --space <id> --folder <worktree> --argv "$(${argv})" --task <packet>`;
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
    <View class="flex-row flex-wrap items-center gap-1 rounded-md bg-recessed p-1">
      <Each of={props.options} key={(opt) => opt.value ?? "__null__"}>
        {(opt) => (
          <RhButton
            size="sm"
            variant={props.value === opt().value ? "secondary" : "ghost"}
            selected={props.value === opt().value}
            disabled={props.disabled || opt().off}
            label={opt().label}
            onPress={() => props.onPick(opt().value)}
          />
        )}
      </Each>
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
      <View class="flex-row items-center gap-2 rounded-md border border-border px-2 py-1">
        <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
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
    <View class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center justify-between gap-2">
      <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
        <View class="w-8 h-8 rounded-md bg-recessed items-center justify-center shrink-0">
          <Text class="text-[15px] font-semibold text-strong">
            {props.seat[0]!.toUpperCase()}
          </Text>
        </View>
        <View class="flex-1 min-w-0">
          <Text class="text-[15px] font-semibold text-strong">
            {t(`seats.${props.seat}.title`)}
          </Text>
          <Text class="text-[12px] text-muted-foreground">
            {t(`seats.${props.seat}.duty`)}
          </Text>
        </View>
      </View>
      <View class="flex-row items-center gap-2 shrink-0">
        <If when={props.overridden}>
          <RhBadge tone="warning" label={t("seats.override.badge")} />
        </If>
        <RhBadge tone="neutral" label={t(`seats.${props.seat}.count`)} />
      </View>
    </View>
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
    <RhDialog
      open
      title={t("seats.override.dialogTitle", {
        seat: `${t(`seats.${props.seat}.short`)} (${props.seat})`,
      })}
      onOpenChange={(e) => {
        if (!e.open && !submitting()) props.onClose();
      }}
    >
      <View class="gap-3">
        <View class="gap-1">
          <Text class="text-[12px] text-muted-foreground">{t("seats.field.runtime")}</Text>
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
          <Text class="text-[12px] text-muted-foreground">{t("seats.field.model")}</Text>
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
          <RhInput
            value={model()}
            mono
            disabled={submitting()}
            placeholder={
              runtime() === "pi"
                ? t("seats.override.routePlaceholderPi")
                : t("seats.override.routePlaceholder")
            }
            onChangeText={(text) => {
              failure.set(null);
              model.set(text);
            }}
          />
        </View>

        <View class="gap-1">
          <Text class="text-[12px] text-muted-foreground">{t("seats.field.effort")}</Text>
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
          <Text class="text-[12px] text-muted-foreground">
            {t("seats.override.instruction")}
          </Text>
          <RhInput
            value={instruction()}
            disabled={submitting()}
            placeholder={t("seats.override.instructionPlaceholder")}
            onChangeText={(text) => {
              failure.set(null);
              instruction.set(text.slice(0, SEAT_OVERRIDE_INSTRUCTION_MAX_LENGTH));
            }}
          />
        </View>

        <If when={failure()}>
          {(f) => (
            <RhErrorBanner
              title={
                f().state === "refused"
                  ? (f() as Extract<OperatorWriteFailure, { state: "refused" }>).error.message
                  : t("settings.refused.title")
              }
              detail={
                f().state === "refused"
                  ? (f() as Extract<OperatorWriteFailure, { state: "refused" }>).error.next_action
                  : t("settings.unreachable")
              }
            />
          )}
        </If>

        <View class="flex-row justify-end gap-2 pt-2 border-t border-hairline">
          <RhButton
            size="sm"
            variant="ghost"
            disabled={submitting()}
            label={t("seats.override.cancel")}
            onPress={props.onClose}
          />
          <RhButton
            size="sm"
            variant="primary"
            busy={submitting()}
            disabled={submitting() || instruction().trim().length === 0}
            label={
              submitting() ? t("seats.override.submitting") : t("seats.override.confirm")
            }
            onPress={() => {
              void handleConfirm();
            }}
          />
        </View>
      </View>
    </RhDialog>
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
    if (s === "council") return councilStarter(props.settings.ranges);
    return GATEKEEPER_FALLBACK_STARTER;
  });

  return (
    <RhCard class="p-0 overflow-hidden gap-0">
      <SeatHeader seat={props.seat} overridden={props.overridden} />

      <If when={isOptionalSeat(props.seat)}>
        <View class="px-4 py-3 border-b border-hairline flex-row items-center justify-between gap-3">
          <Text class="text-[14px] text-muted-foreground">{t("seats.field.configured")}</Text>
          <RhSwitch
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
        </View>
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
          const retired = () => isRetiredSeatModel(draft().model);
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
                    label: retired()
                      ? t("seats.model.retired", { model: draft().model! })
                      : draft().model!,
                    off: retired(),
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
              <View class="px-4 py-3 border-b border-hairline gap-2">
                <Text class="text-[12px] text-muted-foreground">{t("seats.field.runtime")}</Text>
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
                  <Text class="text-[12px] text-muted-foreground">
                    {t("seats.runtime.orchestratorMode")}
                  </Text>
                </If>
              </View>

              <View class="px-4 py-3 border-b border-hairline gap-2">
                <Text class="text-[12px] text-muted-foreground">{t("seats.field.model")}</Text>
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
                    <RhInput
                      value={customModel()}
                      mono
                      class="w-48"
                      disabled={props.locked}
                      placeholder={t("seats.model.custom")}
                      onChangeText={(txt) => customModel.set(txt)}
                      onSubmitEditing={() => {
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
              </View>

              <If when={advisorLaunch()}>
                {(al) => (
                  <View class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center gap-2">
                    <Text class="text-[12px] text-muted-foreground">
                      {t("seats.field.launchModel")}
                    </Text>
                    <Text class="text-[13px] font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
                      {al().model ?? t("seats.model.hostDefault")}
                    </Text>
                    <If when={seatAccount(al()) === "antigravity_acp"}>
                      <Text class="text-[12px] text-muted-foreground">
                        {t("seats.quota.antigravityAcp")}
                      </Text>
                    </If>
                  </View>
                )}
              </If>

              <If when={draft().runtime === "claude"}>
                <View class="px-4 py-3 border-b border-hairline gap-2">
                  <Text class="text-[12px] text-muted-foreground">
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
                </View>
              </If>

              <View class="px-4 py-3 border-b border-hairline gap-2">
                <Text class="text-[12px] text-muted-foreground">{t("seats.field.effort")}</Text>
                <SegmentedButtons
                  disabled={props.locked}
                  value={draft().effort}
                  options={effortOptions()}
                  onPick={(val) =>
                    props.form.edit((cur) => setSeatEffort(cur, props.seat, val))
                  }
                />
              </View>

              <View class="px-4 py-2 bg-recessed border-b border-hairline">
                <Text class="text-[13px] font-semibold text-strong">
                  {t("seats.tools.title")}
                </Text>
              </View>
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
                    <View class="px-4 py-2 border-b border-hairline flex-row flex-wrap items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <Text class="text-[14px] font-medium text-strong w-32">
                          {t(`seats.tool.${tool()}`)}
                        </Text>
                        <If when={level()}>
                          {(lvl) => (
                            <RhBadge
                              tone={LIMIT_TONE[lvl()]}
                              label={t(`seats.limit.${lvl()}`)}
                            />
                          )}
                        </If>
                      </View>
                      <RhSwitch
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
                    </View>
                  );
                }}
              </Each>

              <If when={!review()}>
                <View>
                  <View class="px-4 py-2 bg-recessed border-b border-hairline">
                    <Text class="text-[13px] font-semibold text-strong">
                      {t("seats.fleet.title")}
                    </Text>
                  </View>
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
                        <View class="px-4 py-2 border-b border-hairline flex-row flex-wrap items-center justify-between gap-2">
                          <View class="flex-row items-center gap-2 flex-1 min-w-0">
                            <Text
                              class="text-[14px] text-strong w-36"
                              style={{ fontFamily: FONT_MONO }}
                            >
                              {role().name}
                            </Text>
                            <If when={role().writable !== null}>
                              <RhBadge
                                tone={role().writable ? "warning" : "neutral"}
                                label={t(
                                  role().writable
                                    ? "seats.fleet.writable"
                                    : "seats.fleet.readOnly",
                                )}
                              />
                            </If>
                            <Text class="text-[12px] text-muted-foreground flex-1 min-w-0">
                              {detail()}
                            </Text>
                          </View>
                          <RhSwitch
                            checked={on()}
                            disabled={props.locked || (roleDisabled() && !on())}
                            accessibilityLabel={t("seats.fleet.allow", { role: role().name })}
                            onChange={(next) =>
                              props.form.edit((cur) =>
                                setSeatRole(cur, props.seat, role().name, next),
                              )
                            }
                          />
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <View class="px-4 py-3 gap-2">
                <Text class="text-[13px] font-semibold text-strong">
                  {t("seats.launch.title")}
                </Text>
                <CommandLine command={launchOf(props.seat, draft().runtime)} />
              </View>
            </View>
          );
        }}
      </If>
    </RhCard>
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
    <RhCard class="p-0 overflow-hidden gap-0">
      <View class="px-4 py-3 border-b border-hairline">
        <Text class="text-[15px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("seats.routing.title")}
        </Text>
      </View>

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
            <View class="px-4 py-3 border-b border-hairline gap-2">
              <Text class="text-[12px] text-muted-foreground">
                {t(`seats.routing.${task()}`)}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Each of={route()} key={(id) => id}>
                  {(id, index) => (
                    <View class="flex-row items-center gap-1 rounded-md border border-border bg-recessed px-2 py-1">
                      <Text class="text-[13px] text-strong" style={{ fontFamily: FONT_MONO }}>
                        {`${index() + 1}. ${id()}`}
                      </Text>
                      <RhButton
                        size="sm"
                        variant="ghost"
                        disabled={props.locked || index() === 0}
                        label="↑"
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(cur, task(), move(index(), index() - 1) as WorkerSeatId[]),
                          )
                        }
                      />
                      <RhButton
                        size="sm"
                        variant="ghost"
                        disabled={props.locked || index() === route().length - 1}
                        label="↓"
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(cur, task(), move(index(), index() + 1) as WorkerSeatId[]),
                          )
                        }
                      />
                      <RhButton
                        size="sm"
                        variant="ghost"
                        disabled={props.locked || route().length === 1}
                        label="✕"
                        onPress={() =>
                          props.form.edit((cur) =>
                            setRoute(
                              cur,
                              task(),
                              route().filter((s) => s !== id()) as WorkerSeatId[],
                            ),
                          )
                        }
                      />
                    </View>
                  )}
                </Each>
                <Each of={candidates()} key={(c) => c}>
                  {(cand) => (
                    <RhButton
                      size="sm"
                      variant="outline"
                      disabled={props.locked}
                      label={`+ ${cand()}`}
                      onPress={() =>
                        props.form.edit((cur) =>
                          setRoute(cur, task(), [...route(), cand()] as WorkerSeatId[]),
                        )
                      }
                    />
                  )}
                </Each>
              </View>
            </View>
          );
        }}
      </Each>

      <View class="px-4 py-3 border-b border-hairline gap-2">
        <Text class="text-[12px] text-muted-foreground">{t("seats.routing.explorer")}</Text>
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
      </View>

      <View class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[12px] text-muted-foreground">
          {t("seats.threshold.exhausted_at_or_above_used")}
        </Text>
        <RhInput
          class="w-20"
          mono
          disabled={props.locked}
          value={String(draft().routing.exhausted_at_or_above_used)}
          onChangeText={(txt) => {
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
      </View>

      <View class="px-4 py-3 gap-2">
        <Text class="text-[12px] text-muted-foreground">{t("seats.credits.mode")}</Text>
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
          <Text class="text-[12px] text-muted-foreground">
            {t("seats.credits.acting", { seats: onCredits().join(", ") })}
          </Text>
        </If>
      </View>
    </RhCard>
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
  const retiredField = computed(() => {
    const d = draft();
    return d ? retiredSeatModelField(d) : null;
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
      <RhSectionHeader title={t("seats.title")} />

      <If when={view().kind === "loading"}>
        <RhSpinner label={t("settings.pending.title")} />
      </If>

      <If when={unavailableReason()}>
        {(reason) => (
          <RhErrorBanner
            title={t("settings.failed.title")}
            detail={t(`settings.reason.${reason()}`)}
          />
        )}
      </If>

      <If when={readySettings()}>
        {(settings) => (
          <View class="gap-5">
            <Text class="text-[14px] text-muted-foreground">{t("seats.lead")}</Text>

            <View class="gap-2.5">
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-[15px] font-semibold text-strong">
                  {t("seats.layout.title")}
                </Text>
                <Text class="text-[12px] text-muted-foreground">{t("seats.layout.hint")}</Text>
              </View>
              <View class="flex-row flex-wrap gap-3">
                {LAYOUT.map((panes, tabIdx) => (
                  <RhCard class="flex-1 min-w-72 p-3 gap-2">
                    <Text
                      class="text-[12px] text-muted-foreground"
                      style={{ fontFamily: FONT_MONO }}
                    >
                      {t("seats.layout.tab", { n: tabIdx + 1 })}
                    </Text>
                    <View class="flex-row gap-1.5">
                      {panes.map((id) => {
                        const eff = () =>
                          activeOverrides()[id] ?? draft()?.[id] ?? null;
                        return (
                          <RhButton
                            size="md"
                            variant={id === selectedSeat() ? "secondary" : "outline"}
                            selected={id === selectedSeat()}
                            class="flex-1"
                            label={t(`seats.${id}.short`)}
                            onPress={() => selectedSeat.set(id)}
                          />
                        );
                      })}
                    </View>
                  </RhCard>
                ))}
              </View>
            </View>

            <RhCard class="p-0 overflow-hidden gap-0">
              <View class="px-4 py-3 border-b border-hairline">
                <Text class="text-[15px] font-semibold text-strong">
                  {t("seats.routes.title")}
                </Text>
              </View>
              <If when={props.overrides.needsReload()}>
                <View class="p-3 border-b border-hairline">
                  <RhErrorBanner
                    title={t("write.reload.title")}
                    detail={t("write.reload.body")}
                  />
                </View>
              </If>
              <Each of={SEAT_IDS} key={(id) => id}>
                {(id) => {
                  const baseCfg = () => settings().config[id()];
                  const overrideCfg = () => activeOverrides()[id()];
                  const eff = () => overrideCfg() ?? baseCfg();
                  return (
                    <View class="px-4 py-2.5 border-b border-hairline flex-row flex-wrap items-center justify-between gap-3">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-2">
                          <Text class="text-[14px] font-medium text-strong">
                            {t(`seats.${id()}.short`)}
                          </Text>
                          <Text
                            class="text-[12px] text-muted-foreground"
                            style={{ fontFamily: FONT_MONO }}
                          >
                            {id()}
                          </Text>
                          <If when={overrideCfg() !== undefined}>
                            <RhBadge tone="warning" label={t("seats.override.badge")} />
                          </If>
                        </View>
                        <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {eff() === null
                            ? t("seats.routes.unconfigured")
                            : `${eff()!.runtime} · ${eff()!.model ?? t("seats.model.hostDefault")} · ${
                                eff()!.effort ?? t("seats.effort.default")
                              }`}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-2 shrink-0">
                        <RhButton
                          size="sm"
                          variant="secondary"
                          disabled={
                            baseCfg() === null ||
                            props.overrides.needsReload() ||
                            props.overrides.view().kind !== "ready"
                          }
                          label={t("seats.override.change")}
                          onPress={() => overrideTarget.set(id())}
                        />
                        <If when={overrideCfg() !== undefined}>
                          <RhButton
                            size="sm"
                            variant="ghost"
                            disabled={
                              props.overrides.needsReload() ||
                              props.overrides.view().kind !== "ready"
                            }
                            label={t("seats.override.revoke")}
                            onPress={() => {
                              void props.overrides.revoke({
                                expected_revision: overrideRevision(),
                                seat: id(),
                                owner_approved: true,
                              });
                            }}
                          />
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </RhCard>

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

                <RhCard class="p-0 overflow-hidden gap-0">
                  <View class="px-4 py-3 border-b border-hairline">
                    <Text class="text-[15px] font-semibold text-strong">
                      {t("seats.piModels.title")}
                    </Text>
                  </View>
                  <Each of={SEAT_SCAFFOLD_SUB_AGENTS} key={(r) => r}>
                    {(role) => (
                      <View class="px-4 py-2.5 border-b border-hairline flex-row flex-wrap items-center justify-between gap-2">
                        <Text class="text-[14px] text-foreground w-36">{role()}</Text>
                        <RhInput
                          class="flex-1 min-w-60"
                          mono
                          disabled={formLocked(props.form)}
                          placeholder={PI_SUB_AGENT_DEFAULTS[role()].model}
                          value={draft()!.pi_sub_agent_models?.[role()] ?? ""}
                          onChangeText={(txt) =>
                            props.form.edit((cur) =>
                              setPiSubAgentModel(cur, role(), txt),
                            )
                          }
                        />
                      </View>
                    )}
                  </Each>
                </RhCard>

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

            <RhCard class="flex-row flex-wrap items-center justify-between gap-3 py-3">
              <Text class="text-[12px] text-muted-foreground">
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
                <RhButton
                  variant="ghost"
                  disabled={props.form.request() === null || formLocked(props.form)}
                  label={t("settings.discard")}
                  onPress={props.form.discard}
                />
                <RhButton
                  testID="save-seats-settings"
                  variant="primary"
                  busy={props.form.save().kind === "saving"}
                  disabled={
                    props.form.request() === null ||
                    formLocked(props.form) ||
                    notEnabled().length > 0 ||
                    refusedCode() !== null ||
                    retiredField() !== null
                  }
                  label={
                    props.form.save().kind === "saving"
                      ? t("settings.saving")
                      : t("settings.save")
                  }
                  onPress={props.form.submit}
                />
              </View>
            </RhCard>
            <Text class="text-[12px] text-muted-foreground">{t("seats.footnote")}</Text>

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
