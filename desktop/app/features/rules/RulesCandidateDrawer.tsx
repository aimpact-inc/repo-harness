import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import type { OperatorWriteFailure } from "../../api/write-result";
import { ROUTING_CLASSES, type RoutingClass } from "@rh/core/board/seats-settings";
import type {
  RuleCandidateActionV1,
  RuleGovernance,
  RuleTaskV1,
  RuleThemeV1,
} from "@rh/core/ci/rule-candidates";
import { isRulesPromptText, type RulesSnapshotV1 } from "@rh/core/operator/rules";
import { t, type OperatorMessageKey } from "../../i18n";
import { CopyButton } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Icon,
  RadioGroup,
  RadioGroupItem,
  Separator,
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Textarea,
  type BadgeVariant,
  type IconName,
} from "../../ui";
import {
  postRulesPromote,
  postRulesReconcile,
  type RulesPromotionV1,
  type RulesPromotionWrite,
} from "./rules-api";

const GOVERNANCE_BADGE: Readonly<Record<RuleGovernance, BadgeVariant>> = {
  structural: "success",
  judgment_promoted: "secondary",
  judgment_unpromoted: "warning",
};

export function GovernancePill(props: { readonly governance: RuleGovernance }) {
  return (
    <Badge variant={GOVERNANCE_BADGE[props.governance]}>
      {t(`rules.governance.${props.governance}`)}
    </Badge>
  );
}

/** The task's progress mark: a Lucide icon in the status text color, always beside its words. */
const PROGRESS_MARK: Readonly<Record<RuleTaskV1["progress"], { readonly icon: IconName; readonly color: string }>> = {
  waiting_orchestration: { icon: "minus", color: "text-muted-foreground" },
  in_progress: { icon: "refresh-cw", color: "text-info-text" },
  ready_for_go: { icon: "circle-check", color: "text-brand-text" },
  merged: { icon: "circle-check", color: "text-success-text" },
  closed_unfinished: { icon: "circle-x", color: "text-muted-foreground" },
  pr_rejected: { icon: "triangle-alert", color: "text-warning-text" },
  failed: { icon: "circle-alert", color: "text-danger-text" },
  unknown: { icon: "info", color: "text-muted-foreground" },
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
        <Text class="text-xs text-muted-foreground">{t("rules.task.notFiled")}</Text>
      }
    >
      {(task) => (
        <View class="flex-row items-center gap-1.5">
          <Icon
            name={PROGRESS_MARK[task().progress].icon}
            class={`size-3.5 ${PROGRESS_MARK[task().progress].color}`}
          />
          <If
            when={task().progress === "merged" && task().pull_request !== null}
            else={<Text class="text-sm text-foreground">{progressText(task())}</Text>}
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

/** A label and its value on one hairline-ruled row (`mono` for routes, seats and checks). */
function KeyValueRow(props: { readonly label: string; readonly value: string; readonly mono?: boolean }) {
  return (
    <View class="flex-row items-baseline justify-between gap-4 border-b border-border py-2">
      <Text class="text-sm text-muted-foreground">{props.label}</Text>
      <Text class={`shrink text-sm text-foreground ${props.mono ? "font-mono" : ""}`}>{props.value}</Text>
    </View>
  );
}

/** A section's small heading in the drawer. */
function SectionLabel(props: { readonly children: string }) {
  return <Text class="text-xs font-medium text-muted-foreground">{props.children}</Text>;
}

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
    <View class="gap-4">
      <Separator />
      <If when={task()}>
        {(tsk) => (
          <View class="gap-2">
            <SectionLabel>{t("rules.task.heading")}</SectionLabel>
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
            <KeyValueRow label={t("rules.task.route")} mono value={tsk().route ?? "—"} />
            <KeyValueRow
              label={t("rules.task.seat")}
              mono
              value={tsk().seat ?? t("rules.task.seat.none")}
            />
          </View>
        )}
      </If>

      <If when={filed()}>
        {(f) => (
          <View class="gap-1.5">
            <ExternalLink
              href={f().promotion.url}
              label={t("rules.task.filed", { issue: f().promotion.issue })}
            />
            <If when={f().via === "reconcile"}>
              <Text class="text-xs text-muted-foreground">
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
          <SectionLabel>{t("rules.drawer.prompt")}</SectionLabel>
          <If
            when={parts()}
            else={
              <Text class="text-sm text-muted-foreground">
                {t("rules.drawer.prompt.none")}
              </Text>
            }
          >
            {(p) => (
              <View class="gap-2">
                <Textarea
                  testID="rules-prompt-input"
                  mono
                  disabled={busy() !== null}
                  value={bodyText()}
                  accessibilityLabel={t("rules.drawer.prompt")}
                  onChange={(e) => draft.set(e.value)}
                  class="min-h-40"
                />
                <Text class="font-mono text-xs text-muted-foreground">
                  {selected() ? promptParts(selected()!.prompt).marker : p().marker}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("rules.drawer.prompt.marker")}
                </Text>

                <View class="gap-1.5 pt-2">
                  <SectionLabel>{t("rules.drawer.route")}</SectionLabel>
                  <RadioGroup
                    value={route()}
                    accessibilityLabel={t("rules.drawer.route")}
                    onValueChange={(r) => route.set(r as RoutingClass)}
                  >
                    <Each of={routeOptions()} key={(opt) => opt.value}>
                      {(opt) => (
                        <RadioGroupItem
                          value={opt().value}
                          label={opt().label}
                          disabled={busy() !== null}
                        />
                      )}
                    </Each>
                  </RadioGroup>
                  <Text class="text-xs text-muted-foreground">
                    {t("rules.drawer.route.estimate")}
                  </Text>
                </View>
              </View>
            )}
          </If>
        </View>
      </If>

      <If when={props.snapshot.herdr === "unavailable" && !open()}>
        <Alert variant="warning">
          <AlertTitle>{t("rules.herdr.unavailable.body")}</AlertTitle>
        </Alert>
      </If>

      <If when={failureBanner()}>
        {(err) => (
          <View class="gap-2">
            <Alert variant={uncertain(err().failure) ? "warning" : "destructive"} live>
              <AlertTitle>
                {err().failure.state === "reload_required"
                  ? t("write.reload.title")
                  : uncertain(err().failure)
                    ? t("rules.submit.uncertain.title")
                    : t("rules.submit.refused.title")}
              </AlertTitle>
              <AlertDescription>
                {err().failure.state === "reload_required"
                  ? t("write.reload.body")
                  : err().failure.state === "refused"
                    ? `${
                        (err().failure as Extract<OperatorWriteFailure, { state: "refused" }>).error.code
                      }: ${
                        (err().failure as Extract<OperatorWriteFailure, { state: "refused" }>).error.message
                      }`
                    : t("rules.submit.uncertain.body")}
              </AlertDescription>
            </Alert>
            <If when={err().reconcile !== undefined}>
              <Alert variant="destructive" live>
                <AlertTitle>{t("rules.reconcile.failed.title")}</AlertTitle>
              </Alert>
            </If>
          </View>
        )}
      </If>

      <If when={outcome().kind === "not_filed"}>
        <Text class="text-sm text-muted-foreground">{t("rules.reconcile.notFiled")}</Text>
      </If>

      <Separator />
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={submitShown()}>
          <Button
            testID="rules-submit-btn"
            loading={busy() === "submit"}
            disabled={!submitReady()}
            onPress={handleSubmit}
          >
            {busy() === "submit" ? t("rules.drawer.submitting") : t("rules.drawer.submit")}
          </Button>
        </If>
        <If
          when={
            failureBanner() !== null && canReconcileAfter(failureBanner()!.failure)
          }
        >
          <Button
            variant="outline"
            loading={busy() === "reconcile"}
            disabled={busy() !== null}
            onPress={() => handleReconcile(failureBanner()!.failure)}
          >
            {busy() === "reconcile" ? t("rules.reconcile.running") : t("rules.reconcile")}
          </Button>
        </If>
        <If when={!open() && filed() === null && compiledPrompt() !== null}>
          <CopyButton
            value={compiledPrompt() ?? ""}
            label={t("rules.drawer.copyPrompt")}
          />
        </If>
      </View>

      <If when={!open() && filed() === null && route() === null && parts() !== null}>
        <Text class="text-xs text-muted-foreground">{t("rules.drawer.route.required")}</Text>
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
  const title = () => match()?.theme?.key ?? "—";
  const subtitle = () => {
    const theme = match()?.theme;
    return theme
      ? [
          theme.name ?? theme.theme,
          t("rules.seen", { count: theme.seen }),
          theme.lines.map((l) => `L${l}`).join(", "),
        ].join(" · ")
      : null;
  };

  return (
    <Sheet
      testID="drawer"
      open={props.candidateId !== null}
      onOpenChange={(open) => {
        if (!open && !writing()) props.onClose();
      }}
      accessibilityLabel={title()}
      class="w-150 max-w-full gap-0"
    >
      <SheetHeader>
        <SheetTitle>{title()}</SheetTitle>
        <If when={subtitle()}>
          {(sub) => <SheetDescription>{sub()}</SheetDescription>}
        </If>
      </SheetHeader>
      <Separator />

      <Scroll class="flex-1" contentClass="gap-4 p-4">
        <If
          when={match()?.theme && match()?.action}
          else={
            <Text class="text-sm text-foreground">{t("rules.drawer.notFound")}</Text>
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
                  <SectionLabel>{t("rules.drawer.lesson")}</SectionLabel>
                  <KeyValueRow label={t("rules.drawer.mistakePattern")} value={theme().theme} />
                  <KeyValueRow
                    label={t("rules.drawer.preventionRule")}
                    value={theme().prevention_rule}
                  />
                  <KeyValueRow label={t("rules.drawer.why")} value={theme().why} />
                  <KeyValueRow
                    label={t("rules.drawer.corrections")}
                    value={theme().correction_sources.join(" · ") || "—"}
                  />
                  <KeyValueRow label="Enforced by" mono value={theme().enforced_by} />
                </View>

                <Separator />
                <View class="gap-2">
                  <SectionLabel>{t("rules.drawer.action")}</SectionLabel>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={theme().actions} key={(a) => a.candidate_id}>
                      {(entry) => (
                        <Button
                          size="sm"
                          variant="outline"
                          selected={entry().candidate_id === props.candidateId}
                          disabled={writing()}
                          onPress={() => props.onSelect(entry().candidate_id)}
                        >
                          {t(`rules.action.${entry().kind}`)}
                        </Button>
                      )}
                    </Each>
                  </View>
                </View>

                <If when={repository()}>
                  <Text class="text-xs text-muted-foreground">{repository()!}</Text>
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
      </Scroll>
    </Sheet>
  );
}
