import { computed, effect, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import type { OperatorWriteFailure } from "../../api/write-result";
import { ROUTING_CLASSES, type RoutingClass } from "../../contracts/src/core/board/seats-settings";
import type {
  RuleCandidateActionV1,
  RuleGovernance,
  RuleTaskV1,
  RuleThemeV1,
} from "../../contracts/src/core/ci/rule-candidates";
import { isRulesPromptText, type RulesSnapshotV1 } from "../../contracts/src/core/operator/rules";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  CopyButton,
  ExternalLink,
  RhBadge,
  RhButton,
  RhDrawer,
  RhErrorBanner,
  RhInput,
  RhKeyValue,
  RhRadioGroup,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
import {
  postRulesPromote,
  postRulesReconcile,
  type RulesPromotionV1,
  type RulesPromotionWrite,
} from "./rules-api";

const GOVERNANCE_TONE: Readonly<Record<RuleGovernance, SemanticTone>> = {
  structural: "ok",
  judgment_promoted: "neutral",
  judgment_unpromoted: "warning",
};

export function GovernancePill(props: { readonly governance: RuleGovernance }) {
  return (
    <RhBadge
      tone={GOVERNANCE_TONE[props.governance]}
      label={t(`rules.governance.${props.governance}`)}
    />
  );
}

const PROGRESS_TONE: Readonly<Record<RuleTaskV1["progress"], SemanticTone>> = {
  waiting_orchestration: "neutral",
  in_progress: "info",
  ready_for_go: "accent",
  merged: "ok",
  closed_unfinished: "neutral",
  pr_rejected: "warning",
  failed: "danger",
  unknown: "unknown",
};

const OPEN_PROGRESS: readonly RuleTaskV1["progress"][] = [
  "waiting_orchestration",
  "in_progress",
  "ready_for_go",
  "unknown",
];
const isOpenTask = (task: RuleTaskV1 | null | undefined): boolean =>
  task != null && OPEN_PROGRESS.includes(task.progress);

function progressText(task: RuleTaskV1): string {
  const pr = task.pull_request;
  if ((task.progress === "in_progress" || task.progress === "merged") && pr !== null) {
    return t(`rules.progress.${task.progress}.pr`, { number: pr.number });
  }
  return t(`rules.progress.${task.progress}`);
}

export function ProgressLabel(props: { readonly task: RuleTaskV1 | null | undefined }) {
  return (
    <If
      when={props.task}
      else={
        <Text class="text-[12px] text-muted-foreground">{t("rules.task.notFiled")}</Text>
      }
    >
      {(task) => (
        <View class="flex-row items-center gap-1.5">
          <RhStatusDot tone={PROGRESS_TONE[task().progress]} />
          <If
            when={task().progress === "merged" && task().pull_request !== null}
            else={<Text class="text-[13px] text-foreground">{progressText(task())}</Text>}
          >
            <ExternalLink href={task().pull_request!.url} label={progressText(task())} />
          </If>
        </View>
      )}
    </If>
  );
}

function promptParts(prompt: string): {
  readonly body: string;
  readonly tail: string;
  readonly marker: string;
} {
  const end = prompt.endsWith("\n") ? prompt.length - 1 : prompt.length;
  const at = prompt.lastIndexOf("\n", end - 1) + 1;
  return {
    body: prompt.slice(0, at),
    tail: prompt.slice(at),
    marker: prompt.slice(at, end),
  };
}

const composePrompt = (body: string, tail: string): string =>
  (body === "" || body.endsWith("\n") ? body : `${body}\n`) + tail;

const RESUBMIT_CODES: readonly string[] = [
  "request_mismatch",
  "prompt_marker_missing",
  "rules_busy",
  "prompt_write_failed",
];
const REFRESH_CODES: readonly string[] = [
  "ledger_changed",
  "candidate_not_found",
  "ledger_invalid",
  "rules_parent_ambiguous",
  "herdr_unavailable",
  "repository_unavailable",
  "repository_not_found",
  "registry_unavailable",
];

const uncertain = (failure: OperatorWriteFailure) =>
  failure.state === "unreachable" ||
  failure.state === "unreadable" ||
  (failure.state === "refused" && failure.error.code === "reconcile_required");

type Outcome =
  | { readonly kind: "none" }
  | {
      readonly kind: "filed";
      readonly promotion: RulesPromotionV1;
      readonly via: "submit" | "reconcile";
    }
  | {
      readonly kind: "failed";
      readonly failure: OperatorWriteFailure;
      readonly reconcile?: OperatorWriteFailure;
    }
  | { readonly kind: "not_filed" };

function canSubmitAfter(outcome: Outcome): boolean {
  if (outcome.kind === "none" || outcome.kind === "not_filed") return true;
  return (
    outcome.kind === "failed" &&
    outcome.failure.state === "refused" &&
    RESUBMIT_CODES.includes(outcome.failure.error.code)
  );
}

function canReconcileAfter(attempt: OperatorWriteFailure): boolean {
  if (attempt.state === "reload_required") return false;
  if (attempt.state !== "refused" || uncertain(attempt)) return true;
  const { code } = attempt.error;
  return !RESUBMIT_CODES.includes(code) && !REFRESH_CODES.includes(code);
}

const githubRepository = (snapshot: RulesSnapshotV1): string | null =>
  snapshot.status.repository_id.startsWith("github:")
    ? snapshot.status.repository_id.slice("github:".length)
    : null;

function CandidateActionBody(props: {
  readonly snapshot: RulesSnapshotV1;
  readonly theme: RuleThemeV1;
  readonly action: RuleCandidateActionV1;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const route = signal<RoutingClass | null>(null);
  const draft = signal<string | null>(null);
  const outcome = signal<Outcome>({ kind: "none" });
  const busy = signal<"submit" | "reconcile" | null>(null);

  // Reset per candidate action when user switches action tabs inside drawer.
  effect(() => {
    const _cid = props.action.candidate_id;
    route.set(null);
    draft.set(null);
    outcome.set({ kind: "none" });
  });

  const ledger = () => props.snapshot.status.ledger;
  const prompts = computed(() =>
    props.snapshot.prompts.filter((row) => row.candidate_id === props.action.candidate_id),
  );
  const task = () => props.action.task;
  const open = () => isOpenTask(task());
  const selected = computed(() => prompts().find((r) => r.route === route()) ?? null);
  const base = computed(() => selected() ?? prompts()[0] ?? null);
  const parts = computed(() => (base() ? promptParts(base()!.prompt) : null));
  const bodyText = computed(() => draft() ?? parts()?.body ?? "");
  const compiledPrompt = computed(() => {
    const sel = selected();
    return sel ? composePrompt(bodyText(), promptParts(sel.prompt).tail) : null;
  });

  const writable = computed(
    () => props.snapshot.herdr === "ready" && ledger().valid && !ledger().dirty,
  );
  const submitShown = computed(
    () =>
      writable() && !open() && canSubmitAfter(outcome()) && prompts().length > 0,
  );
  const submitReady = computed(
    () =>
      busy() === null &&
      compiledPrompt() !== null &&
      isRulesPromptText(compiledPrompt()!),
  );

  const runWrite = async (
    kind: "submit" | "reconcile",
    send: () => Promise<RulesPromotionWrite>,
    onFailure: (failure: OperatorWriteFailure) => Outcome,
  ) => {
    if (busy() !== null) return;
    busy.set(kind);
    props.onBusyChange(true);
    try {
      const answer = await send();
      outcome.set(
        answer.state === "ok"
          ? { kind: "filed", promotion: answer.value, via: kind }
          : onFailure(answer),
      );
    } finally {
      busy.set(null);
      props.onBusyChange(false);
    }
  };

  const handleSubmit = () => {
    const r = route();
    const p = compiledPrompt();
    if (!submitShown() || !submitReady() || r === null || p === null) return;
    void runWrite(
      "submit",
      () =>
        postRulesPromote(props.snapshot.repository_id, {
          request_id: OperatorHost.randomUuid(),
          candidate_id: props.action.candidate_id,
          route: r,
          ledger_blob: ledger().blob,
          prompt: p,
        }),
      (failure) => ({ kind: "failed", failure }),
    );
  };

  const handleReconcile = (attempt: OperatorWriteFailure) => {
    void runWrite(
      "reconcile",
      () =>
        postRulesReconcile(props.snapshot.repository_id, {
          request_id: OperatorHost.randomUuid(),
          candidate_id: props.action.candidate_id,
        }),
      (failure) =>
        failure.state === "refused" && failure.error.code === "candidate_not_filed"
          ? { kind: "not_filed" }
          : { kind: "failed", failure: attempt, reconcile: failure },
    );
  };

  const filed = computed(() => {
    const o = outcome();
    return o.kind === "filed" ? o : null;
  });

  const failureBanner = computed(() => {
    const o = outcome();
    return o.kind === "failed" ? o : null;
  });

  const routeOptions = computed(() =>
    ROUTING_CLASSES.map((name, idx) => {
      const expected = props.snapshot.routes?.[idx] ?? null;
      const suffix =
        expected?.seat == null
          ? "—"
          : [expected.seat, expected.runtime, expected.model ?? "—"].join(" · ");
      return { value: name, label: `${name} (${suffix})` };
    }),
  );

  return (
    <View class="gap-4 border-t border-hairline pt-4">
      <If when={task()}>
        {(tsk) => (
          <View class="gap-2">
            <Text class="text-[12px] font-medium text-muted-foreground">
              {t("rules.task.heading")}
            </Text>
            <ProgressLabel task={tsk()} />
            <If when={tsk().issue !== null && tsk().url !== null}>
              <ExternalLink href={tsk().url!} label={`#${tsk().issue!}`} />
            </If>
            <If when={tsk().pull_request !== null}>
              <ExternalLink
                href={tsk().pull_request!.url}
                label={`PR #${tsk().pull_request!.number}`}
              />
            </If>
            <RhKeyValue label={t("rules.task.route")} mono value={tsk().route ?? "—"} />
            <RhKeyValue
              label={t("rules.task.seat")}
              mono
              value={tsk().seat ?? t("rules.task.seat.none")}
            />
          </View>
        )}
      </If>

      <If when={filed()}>
        {(f) => (
          <View class="gap-1.5 border-t border-hairline pt-3">
            <ExternalLink
              href={f().promotion.url}
              label={t("rules.task.filed", { issue: f().promotion.issue })}
            />
            <If when={f().via === "reconcile"}>
              <Text class="text-[12px] text-muted-foreground">
                {t("rules.reconcile.done", {
                  issue: f().promotion.issue,
                  issueStep: t(`rules.reconcile.step.${f().promotion.steps.issue}`),
                  labelStep: t(`rules.reconcile.step.${f().promotion.steps.label}`),
                  subIssueStep: t(`rules.reconcile.step.${f().promotion.steps.sub_issue}`),
                })}
              </Text>
            </If>
          </View>
        )}
      </If>

      <If when={!open() && filed() === null}>
        <View class="gap-3">
          <Text class="text-[12px] font-medium text-muted-foreground">
            {t("rules.drawer.prompt")}
          </Text>
          <If
            when={parts()}
            else={
              <Text class="text-[14px] text-muted-foreground">
                {t("rules.drawer.prompt.none")}
              </Text>
            }
          >
            {(p) => (
              <View class="gap-2">
                <RhInput
                  testID="rules-prompt-input"
                  multiline
                  mono
                  disabled={busy() !== null}
                  value={bodyText()}
                  accessibilityLabel={t("rules.drawer.prompt")}
                  onChangeText={(txt) => draft.set(txt)}
                  class="min-h-40"
                />
                <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                  {selected() ? promptParts(selected()!.prompt).marker : p().marker}
                </Text>
                <Text class="text-[12px] text-muted-foreground">
                  {t("rules.drawer.prompt.marker")}
                </Text>

                <View class="gap-1.5 pt-2">
                  <Text class="text-[12px] font-medium text-muted-foreground">
                    {t("rules.drawer.route")}
                  </Text>
                  <RhRadioGroup
                    options={routeOptions()}
                    value={route() ?? ("unknown" as RoutingClass)}
                    disabled={busy() !== null}
                    onChange={(r) => route.set(r)}
                  />
                  <Text class="text-[12px] text-muted-foreground">
                    {t("rules.drawer.route.estimate")}
                  </Text>
                </View>
              </View>
            )}
          </If>
        </View>
      </If>

      <If when={props.snapshot.herdr === "unavailable" && !open()}>
        <RhErrorBanner
          tone="warning"
          title={t("rules.herdr.unavailable.body")}
        />
      </If>

      <If when={failureBanner()}>
        {(err) => (
          <View class="gap-2">
            <RhErrorBanner
              tone={uncertain(err().failure) ? "warning" : "danger"}
              title={
                err().failure.state === "reload_required"
                  ? t("write.reload.title")
                  : uncertain(err().failure)
                    ? t("rules.submit.uncertain.title")
                    : t("rules.submit.refused.title")
              }
              detail={
                err().failure.state === "reload_required"
                  ? t("write.reload.body")
                  : err().failure.state === "refused"
                    ? `${
                        (err().failure as Extract<OperatorWriteFailure, { state: "refused" }>).error.code
                      }: ${
                        (err().failure as Extract<OperatorWriteFailure, { state: "refused" }>).error.message
                      }`
                    : t("rules.submit.uncertain.body")
              }
            />
            <If when={err().reconcile !== undefined}>
              <RhErrorBanner title={t("rules.reconcile.failed.title")} />
            </If>
          </View>
        )}
      </If>

      <If when={outcome().kind === "not_filed"}>
        <Text class="text-[14px] text-muted-foreground">{t("rules.reconcile.notFiled")}</Text>
      </If>

      <View class="flex-row flex-wrap items-center gap-2 border-t border-hairline pt-3">
        <If when={submitShown()}>
          <RhButton
            testID="rules-submit-btn"
            variant="primary"
            busy={busy() === "submit"}
            disabled={!submitReady()}
            label={busy() === "submit" ? t("rules.drawer.submitting") : t("rules.drawer.submit")}
            onPress={handleSubmit}
          />
        </If>
        <If
          when={
            failureBanner() !== null && canReconcileAfter(failureBanner()!.failure)
          }
        >
          <RhButton
            variant="secondary"
            busy={busy() === "reconcile"}
            disabled={busy() !== null}
            label={busy() === "reconcile" ? t("rules.reconcile.running") : t("rules.reconcile")}
            onPress={() => handleReconcile(failureBanner()!.failure)}
          />
        </If>
        <If when={!open() && filed() === null && compiledPrompt() !== null}>
          <CopyButton
            value={compiledPrompt() ?? ""}
            label={t("rules.drawer.copyPrompt")}
          />
        </If>
      </View>

      <If when={!open() && filed() === null && route() === null && parts() !== null}>
        <Text class="text-[12px] text-muted-foreground">{t("rules.drawer.route.required")}</Text>
      </If>
    </View>
  );
}

export interface RulesCandidateDrawerProps {
  readonly snapshot: RulesSnapshotV1;
  readonly candidateId: string | null;
  readonly onSelect: (candidateId: string) => void;
  readonly onClose: () => void;
}

export function RulesCandidateDrawer(props: RulesCandidateDrawerProps) {
  const writing = signal(false);

  const match = computed(() => {
    const cid = props.candidateId;
    if (!cid) return null;
    for (const theme of props.snapshot.status.themes) {
      const action = theme.actions.find((a) => a.candidate_id === cid);
      if (action) return { theme, action };
    }
    return { theme: null, action: null };
  });

  const repository = () => githubRepository(props.snapshot);

  return (
    <RhDrawer
      open={props.candidateId !== null}
      title={match()?.theme?.key ?? "—"}
      subtitle={
        match()?.theme
          ? [
              match()!.theme!.name ?? match()!.theme!.theme,
              t("rules.seen", { count: match()!.theme!.seen }),
              match()!.theme!.lines.map((l) => `L${l}`).join(", "),
            ].join(" · ")
          : undefined
      }
      onClose={() => {
        if (!writing()) props.onClose();
      }}
      width={600}
    >
      <If
        when={match()?.theme && match()?.action}
        else={
          <Text class="text-[14px] text-foreground">{t("rules.drawer.notFound")}</Text>
        }
      >
        {() => {
          const theme = () => match()!.theme!;
          const action = () => match()!.action!;
          return (
            <View class="gap-4">
              <View class="flex-row items-center gap-2">
                <GovernancePill governance={theme().governance} />
              </View>

              <View class="gap-2">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {t("rules.drawer.lesson")}
                </Text>
                <RhKeyValue label={t("rules.drawer.mistakePattern")} value={theme().theme} />
                <RhKeyValue
                  label={t("rules.drawer.preventionRule")}
                  value={theme().prevention_rule}
                />
                <RhKeyValue label={t("rules.drawer.why")} value={theme().why} />
                <RhKeyValue
                  label={t("rules.drawer.corrections")}
                  value={theme().correction_sources.join(" · ") || "—"}
                />
                <RhKeyValue label="Enforced by" mono value={theme().enforced_by} />
              </View>

              <View class="gap-2 border-t border-hairline pt-3">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {t("rules.drawer.action")}
                </Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={theme().actions} key={(a) => a.candidate_id}>
                    {(entry) => (
                      <RhButton
                        size="sm"
                        variant={
                          entry().candidate_id === props.candidateId ? "secondary" : "outline"
                        }
                        selected={entry().candidate_id === props.candidateId}
                        disabled={writing()}
                        label={t(`rules.action.${entry().kind}`)}
                        onPress={() => props.onSelect(entry().candidate_id)}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <If when={repository()}>
                <Text class="text-[11px] text-muted-foreground">
                  {repository()!}
                </Text>
              </If>

              <CandidateActionBody
                snapshot={props.snapshot}
                theme={theme()}
                action={action()}
                onBusyChange={(b) => writing.set(b)}
              />
            </View>
          );
        }}
      </If>
    </RhDrawer>
  );
}
