import { computed, effect, openUrl, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  cleanupEligible,
  type CleanupAdvice,
  type CleanupChoice,
  type CleanupExecutionItem,
  type CleanupExecutionResult,
  type CleanupInvestigationStatus,
  type CleanupPlan,
  type CleanupPlanItem,
} from "@rh/core/operator/worktree-cleanup-plan";
import type { WorktreeView } from "@rh/core/public-projections/worktrees";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Checkbox,
  Collapsible,
  CollapsibleTrigger,
  Icon,
  RadioGroup,
  RadioGroupItem,
  Select,
  Separator,
  Spinner,
  type BadgeVariant,
  type SelectOption,
} from "../../ui";
import {
  JUDGMENT_TONE,
  refusalText,
  selectionDigest,
  type CleanupPlanAnswer,
  type CleanupPlanPorts,
  type OperatorWriteFailure,
} from "./worktrees-api";

export const CLEANUP_INVESTIGATION_POLL_MS = 2_000;

type Destination = "git" | "private";
export interface Draft {
  readonly recommendation: CleanupAdvice["recommendation"];
  readonly destinations: Readonly<Record<string, Destination>>;
}

function draftOf(advice: CleanupAdvice): Draft {
  const destinations: Record<string, Destination> = {};
  for (const path of advice.archive.git?.paths ?? []) destinations[path] = "git";
  for (const path of advice.archive.private?.paths ?? []) destinations[path] = "private";
  return { recommendation: advice.recommendation, destinations };
}

function sameDraft(left: Draft, right: Draft): boolean {
  return (
    left.recommendation === right.recommendation &&
    JSON.stringify(Object.entries(left.destinations).sort()) ===
      JSON.stringify(Object.entries(right.destinations).sort())
  );
}

const archivable = (item: CleanupPlanItem): readonly string[] => item.loss?.archivable ?? [];

const destinationsOf = (
  item: CleanupPlanItem,
  path: string,
): readonly ("none" | Destination)[] =>
  item.loss?.no_destination.includes(path)
    ? ["none"]
    : item.loss?.private_only.includes(path)
      ? ["none", "private"]
      : ["none", "git", "private"];

const hasCommits = (item: CleanupPlanItem) => (item.loss?.commits.length ?? 0) > 0;

function draftProblem(
  item: CleanupPlanItem,
  draft: Draft,
): "commitsNeedArchive" | "archiveEmpty" | null {
  if (draft.recommendation === "delete" && hasCommits(item)) return "commitsNeedArchive";
  if (
    draft.recommendation === "archive_then_delete" &&
    Object.keys(draft.destinations).length === 0 &&
    !hasCommits(item)
  ) {
    return "archiveEmpty";
  }
  return null;
}

function archiveSlug(tree: WorktreeView): string {
  const words = tree.directory
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 71)
    .replace(/^-+|-+$/gu, "");
  return [words, tree.id.slice(3, 11)].filter(Boolean).join("-");
}

export function choiceOf(item: CleanupPlanItem, draft: Draft, day: string): CleanupChoice {
  const id = item.worktree.id;
  if (draft.recommendation !== "archive_then_delete") {
    return {
      id,
      recommendation: draft.recommendation,
      archive: { git: null, private: null },
    };
  }
  const pick = (destination: Destination) =>
    archivable(item).filter((path) => draft.destinations[path] === destination);
  const git = pick("git");
  const local = pick("private");
  const slug = archiveSlug(item.worktree);
  return {
    id,
    recommendation: "archive_then_delete",
    archive: {
      git:
        git.length > 0 || hasCommits(item)
          ? {
              directory: `docs/archive/${day}-${slug}`,
              branch: `docs/archive-${slug}`,
              paths: git,
              include_commits: hasCommits(item),
            }
          : null,
      private:
        local.length > 0
          ? { directory: item.worktree.repository_id!, paths: local }
          : null,
    },
  };
}

const editable = (item: CleanupPlanItem) =>
  item.worktree.judgment !== "green" && cleanupEligible(item);

const OUTCOME_BADGE: Readonly<Record<CleanupExecutionItem["outcome"], BadgeVariant>> = {
  removed: "success",
  skipped: "warning",
  reconcile_required: "danger",
};

interface ChoiceOption {
  readonly value: CleanupAdvice["recommendation"];
  readonly label: string;
  readonly disabled: boolean;
}

/** A label and its value on one row: a record field, a digest. */
export function KeyValue(props: {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}) {
  return (
    <View class="flex-row items-baseline justify-between gap-4">
      <Text class="text-sm text-muted-foreground">{props.label}</Text>
      <Text
        class="text-sm text-strong shrink"
        style={props.mono ? { fontFamily: FONT_MONO } : undefined}
      >
        {props.value}
      </Text>
    </View>
  );
}

function PlanFailureBanner(props: {
  readonly failure: OperatorWriteFailure;
  readonly during: "plan" | "execute";
  readonly onRetry?: (() => void) | null;
}) {
  const titleAndDetail = computed(() => {
    const f = props.failure;
    if (f.state === "reload_required") {
      return {
        title: t("settings.refused.title"),
        detail: "Host updated — reload the console before writing.",
      };
    }
    if (f.state === "refused") {
      const text = refusalText(f.error);
      const prefix = !text.localized ? `${t("worktrees.serverText")} ` : "";
      return {
        title: `${t("worktrees.refused.title")} · ${f.error.code}`,
        detail: `${prefix}${text.message} ${text.next_action}`.trim(),
      };
    }
    const key =
      props.during === "execute"
        ? (`worktrees.${f.state}` as const)
        : (`worktrees.plan.${f.state}` as const);
    return {
      title: t("worktrees.refused.title"),
      detail: t(key),
    };
  });

  return (
    <Alert live variant={props.failure.state === "unreadable" ? "warning" : "destructive"}>
      <AlertTitle>{titleAndDetail().title}</AlertTitle>
      <AlertDescription>{titleAndDetail().detail}</AlertDescription>
      <If when={props.onRetry}>
        {(retry) => (
          <View class="flex-row pt-2">
            <Button size="sm" variant="outline" onPress={retry()}>
              {t("worktrees.plan.retry")}
            </Button>
          </View>
        )}
      </If>
    </Alert>
  );
}

function LossDetailsSection(props: { readonly item: CleanupPlanItem }) {
  const openKind = signal<ReadonlySet<string>>(new Set());
  const toggleKind = (kind: string) => {
    const next = new Set(openKind());
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    openKind.set(next);
  };

  const lists = computed(() => {
    const loss = props.item.loss;
    if (!loss) return [];
    const pairs: readonly (readonly ["files" | "ignored" | "commits", readonly string[]])[] = [
      ["files", loss.files],
      ["ignored", loss.ignored],
      ["commits", loss.commits.map((oid) => oid.slice(0, 12))],
    ];
    return pairs.filter(([, entries]) => entries.length > 0);
  });

  return (
    <If
      when={props.item.loss !== null}
      else={
        <Text class="text-sm text-warning-text">{t("worktrees.plan.lossUnknown")}</Text>
      }
    >
      <If
        when={lists().length > 0}
        else={
          <Text class="text-xs text-muted-foreground">{t("worktrees.plan.loss.none")}</Text>
        }
      >
        <View class="gap-1.5">
          <Each of={lists()} key={([kind]) => kind}>
            {(entry) => (
              <Collapsible
                class="gap-1"
                open={openKind().has(entry()[0])}
                trigger={
                  <CollapsibleTrigger
                    open={openKind().has(entry()[0])}
                    onOpenChange={() => toggleKind(entry()[0])}
                  >
                    {t(`worktrees.plan.loss.${entry()[0]}`, { count: entry()[1].length })}
                  </CollapsibleTrigger>
                }
              >
                <View class="pl-4 gap-0.5">
                  <Each of={entry()[1]} key={(line) => line}>
                    {(line) => (
                      <Text
                        class="text-xs text-muted-foreground"
                        style={{ fontFamily: FONT_MONO }}
                      >
                        {line()}
                      </Text>
                    )}
                  </Each>
                </View>
              </Collapsible>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

export interface CleanupPlanReviewProps {
  readonly ports: CleanupPlanPorts;
  readonly ids: readonly string[];
  readonly onBack: () => void;
  readonly pollIntervalMs?: number;
}

export function CleanupPlanReview(props: CleanupPlanReviewProps) {
  const plan = signal<CleanupPlan | null>(null);
  const drafts = signal<Readonly<Record<string, Draft>>>({});
  const authorized = signal<ReadonlySet<string>>(new Set());
  const pending = signal<"open" | "choose" | "execute" | "investigate" | null>("open");
  const failure = signal<{
    readonly failure: OperatorWriteFailure;
    readonly during: "plan" | "execute";
  } | null>(null);
  const result = signal<CleanupExecutionResult | null>(null);
  const investigation = signal<CleanupInvestigationStatus | null>(null);
  const investigationFailure = signal<OperatorWriteFailure | null>(null);
  const pollGen = signal(0);
  const buildSeconds = signal(0);
  let disposed = false;

  effect(() => () => {
    disposed = true;
  });

  const accept = (answer: CleanupPlanAnswer) => {
    pending.set(null);
    if (answer.state !== "ready") {
      failure.set({ failure: answer, during: "plan" });
      return;
    }
    failure.set(null);
    plan.set(answer.plan);
    drafts.set(
      Object.fromEntries(answer.plan.items.map((item) => [item.worktree.id, draftOf(item.advice)])),
    );
    authorized.set(new Set());
  };

  const openPlan = () => {
    pending.set("open");
    buildSeconds.set(0);
    void props.ports
      .open(props.ids)
      .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
      .then(accept);
  };

  effect(() => {
    const _ids = props.ids;
    openPlan();
  });

  effect(() => {
    if (pending() !== "open" && pending() !== "choose") return;
    const started = Date.now();
    buildSeconds.set(0);
    const timer = setInterval(() => {
      buildSeconds.set(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  });

  const investigating = computed(() => investigation()?.state === "running");

  const followInvestigation = (
    answer:
      | { readonly state: "investigation"; readonly status: CleanupInvestigationStatus }
      | OperatorWriteFailure,
  ) => {
    if (disposed) return;
    if (answer.state !== "investigation") {
      investigationFailure.set(answer);
      return;
    }
    investigationFailure.set(null);
    investigation.set(answer.status);
    if (answer.status.state === "running") {
      pollGen.update((n) => n + 1);
    }
    if (answer.status.plan !== null) {
      accept({ state: "ready", plan: answer.status.plan });
    }
  };

  const pollInvestigation = () => {
    if (disposed) return;
    const sid = plan()?.session_id ?? null;
    if (!sid) return;
    void props.ports
      .investigation(sid)
      .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
      .then((answer) => {
        if (!disposed) followInvestigation(answer);
      });
  };

  effect(() => {
    if (!investigating()) return;
    const _gen = pollGen();
    const timer = setTimeout(
      pollInvestigation,
      props.pollIntervalMs ?? CLEANUP_INVESTIGATION_POLL_MS,
    );
    return () => clearTimeout(timer);
  });

  const draftOfItem = (item: CleanupPlanItem): Draft =>
    drafts()[item.worktree.id] ?? draftOf(item.advice);

  const items = computed(() => plan()?.items ?? []);
  const editableItems = computed(() => items().filter(editable));
  const changed = computed(() =>
    editableItems().some((item) => !sameDraft(draftOfItem(item), draftOf(item.advice))),
  );
  const invalid = computed(() =>
    editableItems().some((item) => draftProblem(item, draftOfItem(item)) !== null),
  );
  const authorizable = computed(
    () =>
      new Set(
        editableItems()
          .filter(
            (item) =>
              item.advice.recommendation !== "keep" &&
              sameDraft(draftOfItem(item), draftOf(item.advice)),
          )
          .map((item) => item.worktree.id),
      ),
  );
  const chosen = computed(() =>
    items().filter(
      (item) => authorized().has(item.worktree.id) && authorizable().has(item.worktree.id),
    ),
  );
  const locked = computed(
    () => pending() !== null || result() !== null || investigating(),
  );

  const startInvestigate = () => {
    const p = plan();
    if (!p || locked()) return;
    pending.set("investigate");
    const sessionOf = p.session_id;
    void props.ports
      .investigate(sessionOf)
      .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
      .then((answer) => {
        pending.set(null);
        if (
          answer.state === "investigation" ||
          answer.state === "reload_required" ||
          (answer.state === "refused" && answer.error.code !== "investigation_running")
        ) {
          followInvestigation(answer);
          return;
        }
        void props.ports
          .investigation(sessionOf)
          .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
          .then((status) =>
            followInvestigation(status.state === "investigation" ? status : answer),
          );
      });
  };

  const applyChoices = () => {
    const p = plan();
    if (!p || locked() || !changed() || invalid()) return;
    const day = new Date().toISOString().slice(0, 10);
    pending.set("choose");
    void props.ports
      .choose(
        p.session_id,
        items().map((item) =>
          editable(item)
            ? choiceOf(item, draftOfItem(item), day)
            : {
                id: item.worktree.id,
                recommendation: "keep" as const,
                archive: { git: null, private: null },
              },
        ),
      )
      .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
      .then(accept);
  };

  const executeAuthorized = () => {
    const p = plan();
    const list = chosen();
    if (!p || locked() || list.length === 0) return;
    const rows = [...list].sort((left, right) =>
      left.worktree.id < right.worktree.id ? -1 : 1,
    );
    pending.set("execute");
    const digest = selectionDigest(rows.map((item) => item.worktree));
    void props.ports
      .execute({
        request_id: OperatorHost.randomUuid(),
        session_id: p.session_id,
        ids: rows.map((item) => item.worktree.id),
        expected_digest: digest,
        approvals: rows.map((item) => ({
          id: item.worktree.id,
          loss_sha256: item.loss_sha256!,
          plan_sha256: item.plan_sha256,
        })),
      })
      .catch((): OperatorWriteFailure => ({ state: "unreachable" }))
      .then((answer) => {
        pending.set(null);
        if (answer.state === "done") {
          failure.set(null);
          result.set(answer.result);
        } else {
          failure.set({ failure: answer, during: "execute" });
        }
      });
  };

  return (
    <View testID="cleanup-plan-review" class="gap-5">
      <View class="gap-4">
        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <Text class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {t("worktrees.plan.title")}
          </Text>
          <Button testID="plan-back" size="sm" variant="outline" onPress={props.onBack}>
            {t("worktrees.plan.back")}
          </Button>
        </View>
        <Separator />
      </View>

      <If when={pending() === "open" || pending() === "choose"}>
        <Spinner
          label={t("worktrees.plan.building", {
            count: props.ids.length,
            seconds: buildSeconds(),
          })}
        />
      </If>

      <If when={failure()}>
        {(f) => (
          <PlanFailureBanner
            failure={f().failure}
            during={f().during}
            onRetry={plan() === null ? openPlan : null}
          />
        )}
      </If>

      <If when={result() !== null && plan() !== null}>
        <Card size="sm">
          <Text class="text-base font-semibold text-strong">
            {(["removed", "skipped", "reconcile_required"] as const)
              .map((outcome) => {
                const count =
                  result()?.items.filter((item) => item.outcome === outcome).length ?? 0;
                return count > 0 ? t(`worktrees.plan.result.${outcome}`, { count }) : null;
              })
              .filter(Boolean)
              .join(" · ")}
          </Text>
          <View class="gap-2">
            <Each of={result()?.items ?? []} key={(item) => item.id}>
              {(item) => (
                <View class="gap-0.5">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Badge variant={OUTCOME_BADGE[item().outcome]}>
                      {t(`worktrees.plan.outcome.${item().outcome}`)}
                    </Badge>
                    <Text class="text-sm text-foreground" style={{ fontFamily: FONT_MONO }}>
                      {plan()?.items.find((p) => p.worktree.id === item().id)?.worktree.directory ??
                        item().id}
                    </Text>
                    <If when={item().archive_pr}>
                      {(pr) => (
                        <Button
                          size="xs"
                          variant="link"
                          role="link"
                          onPress={() => {
                            void openUrl(pr()).catch(() => {});
                          }}
                        >
                          {t("worktrees.plan.archivePr")}
                          <Icon name="external-link" class="size-3" />
                        </Button>
                      )}
                    </If>
                  </View>
                  <If when={item().reason}>
                    {(reason) => (
                      <Text class="text-xs text-muted-foreground pl-4">
                        {t(`worktrees.plan.reason.${reason()}`)}
                      </Text>
                    )}
                  </If>
                </View>
              )}
            </Each>
          </View>
        </Card>
      </If>

      <If when={plan()}>
        <View class="gap-4">
          <If when={result() === null}>
            <View class="gap-2">
              <View class="flex-row flex-wrap items-center gap-3">
                <Button
                  testID="plan-investigate"
                  size="sm"
                  variant="outline"
                  disabled={locked()}
                  onPress={startInvestigate}
                >
                  {pending() === "investigate"
                    ? t("worktrees.plan.investigating")
                    : t("worktrees.plan.investigate")}
                </Button>
                <If when={investigation()}>
                  {(inv) => (
                    <Text
                      class={`text-sm ${
                        inv().state === "failed" ? "text-danger-text" : "text-foreground"
                      }`}
                    >
                      {`${t(`worktrees.plan.investigation.${inv().state}`)}${
                        inv().failure !== null
                          ? ` ${t(`worktrees.plan.investigation.failure.${inv().failure!}`)}`
                          : ""
                      }`}
                    </Text>
                  )}
                </If>
              </View>
              <If when={investigationFailure()}>
                {(invErr) => (
                  <PlanFailureBanner
                    failure={invErr()}
                    during="plan"
                    onRetry={investigating() ? pollInvestigation : null}
                  />
                )}
              </If>
            </View>
          </If>

          <Card size="sm">
            <View class="gap-4">
              <Each of={items()} key={(item) => item.worktree.id}>
                {(item) => {
                  const tree = () => item().worktree;
                  const canEdit = () => editable(item());
                  const currentDraft = () => draftOfItem(item());
                  const bound = () =>
                    canEdit() &&
                    item().advice.recommendation !== "keep" &&
                    sameDraft(currentDraft(), draftOf(item().advice));
                  const choiceOptions = (): readonly ChoiceOption[] => [
                    { value: "keep", label: t("worktrees.plan.choice.keep"), disabled: false },
                    {
                      value: "delete",
                      label: t("worktrees.plan.choice.delete"),
                      disabled: hasCommits(item()),
                    },
                    {
                      value: "archive_then_delete",
                      label: t("worktrees.plan.choice.archive_then_delete"),
                      disabled: false,
                    },
                  ];
                  const noteKey = () =>
                    draftProblem(item(), currentDraft()) ??
                    (currentDraft().recommendation === "keep" && hasCommits(item())
                      ? "commitsNeedArchive"
                      : null);

                  return (
                    <View class="gap-2">
                      <View class="flex-row flex-wrap items-center gap-2.5">
                        <Badge variant={JUDGMENT_TONE[tree().judgment]}>
                          {t(`worktrees.judgment.${tree().judgment}`)}
                        </Badge>
                        <Text
                          class="text-sm font-medium text-strong"
                          style={{ fontFamily: FONT_MONO }}
                        >
                          {tree().directory}
                        </Text>
                        <Text
                          class="text-xs text-muted-foreground"
                          style={{ fontFamily: FONT_MONO }}
                        >
                          {tree().branch ?? t("worktrees.noBranch")}
                        </Text>
                        <If when={tree().process_count === null || (tree().process_count ?? 0) > 0}>
                          <Text class="text-sm text-warning-text">
                            {tree().process_count === null
                              ? t("worktrees.processesUnknown")
                              : t("worktrees.processes", { count: tree().process_count! })}
                          </Text>
                        </If>
                      </View>

                      <If when={tree().reasons.length > 0}>
                        <View class="flex-row flex-wrap gap-1.5">
                          <Each of={tree().reasons} key={(r) => r}>
                            {(reason) => (
                              <Badge variant="secondary">{t(`worktrees.reason.${reason()}`)}</Badge>
                            )}
                          </Each>
                        </View>
                      </If>

                      <View class="gap-1">
                        <Text class="text-sm text-foreground">
                          <Text class="font-semibold text-strong">
                            {t("worktrees.plan.advice", {
                              choice: t(`worktrees.plan.choice.${item().advice.recommendation}`),
                            })}
                          </Text>{" "}
                          {item().advice.reason}
                        </Text>
                        <Each of={item().advice.evidence} key={(line) => line}>
                          {(line) => (
                            <Text
                              class="text-xs text-muted-foreground pl-3"
                              style={{ fontFamily: FONT_MONO }}
                            >
                              {line()}
                            </Text>
                          )}
                        </Each>
                      </View>

                      <LossDetailsSection item={item()} />

                      <If
                        when={tree().judgment === "green"}
                        else={
                          <If
                            when={canEdit()}
                            else={
                              <Text class="text-sm font-medium text-danger-text">
                                {t("worktrees.plan.locked")}
                              </Text>
                            }
                          >
                            <View class="gap-2 pt-1">
                              <RadioGroup
                                axis="horizontal"
                                value={currentDraft().recommendation}
                                accessibilityLabel={t("worktrees.plan.choice", {
                                  directory: tree().directory,
                                })}
                                onValueChange={(rec) =>
                                  drafts.set({
                                    ...drafts(),
                                    [tree().id]: {
                                      ...currentDraft(),
                                      recommendation: rec as CleanupAdvice["recommendation"],
                                    },
                                  })
                                }
                              >
                                <Each of={choiceOptions()} key={(option) => option.value}>
                                  {(option) => (
                                    <RadioGroupItem
                                      value={option().value}
                                      label={option().label}
                                      disabled={locked() || option().disabled}
                                    />
                                  )}
                                </Each>
                              </RadioGroup>

                              <If when={currentDraft().recommendation === "archive_then_delete"}>
                                <View class="gap-1.5 pl-2">
                                  <Each of={archivable(item())} key={(path) => path}>
                                    {(path) => {
                                      const destItems: SelectOption[] = destinationsOf(
                                        item(),
                                        path(),
                                      ).map((v) => ({
                                        value: v,
                                        title: t(`worktrees.plan.destination.${v}`),
                                      }));
                                      return (
                                        <View class="flex-row items-center gap-2">
                                          <Select
                                            items={destItems}
                                            value={currentDraft().destinations[path()] ?? "none"}
                                            disabled={locked()}
                                            class="w-40"
                                            accessibilityLabel={t(
                                              "worktrees.plan.destination.label",
                                              { path: path() },
                                            )}
                                            onValueChange={(nextVal) => {
                                              const destinations = { ...currentDraft().destinations };
                                              if (nextVal === "git" || nextVal === "private") {
                                                destinations[path()] = nextVal;
                                              } else {
                                                delete destinations[path()];
                                              }
                                              drafts.set({
                                                ...drafts(),
                                                [tree().id]: {
                                                  ...currentDraft(),
                                                  destinations,
                                                },
                                              });
                                            }}
                                          />
                                          <Text
                                            class="text-sm text-foreground flex-1 min-w-0"
                                            style={{ fontFamily: FONT_MONO }}
                                          >
                                            {path()}
                                          </Text>
                                        </View>
                                      );
                                    }}
                                  </Each>
                                  <If when={hasCommits(item())}>
                                    <Text class="text-xs text-muted-foreground">
                                      {t("worktrees.plan.commitsToGit")}
                                    </Text>
                                  </If>
                                </View>
                              </If>

                              <If when={noteKey()}>
                                {(key) => (
                                  <Text class="text-sm text-warning-text">
                                    {t(`worktrees.plan.choice.${key()}`)}
                                  </Text>
                                )}
                              </If>
                            </View>
                          </If>
                        }
                      >
                        <Text class="text-xs text-muted-foreground">
                          {t("worktrees.plan.green")}
                        </Text>
                      </If>

                      <If when={bound()}>
                        <Card variant="muted" size="xs">
                          <If when={item().advice.archive.git}>
                            {(git) => (
                              <Text class="text-sm text-foreground">
                                {t("worktrees.plan.bound.git", {
                                  directory: git().directory,
                                  branch: git().branch,
                                  count: git().paths.length,
                                })}
                              </Text>
                            )}
                          </If>
                          <If when={item().advice.archive.private}>
                            {(priv) => (
                              <Text class="text-sm text-foreground">
                                {t("worktrees.plan.bound.private", {
                                  count: priv().paths.length,
                                })}
                              </Text>
                            )}
                          </If>
                          <KeyValue
                            label={t("worktrees.plan.digest.plan")}
                            mono
                            value={item().plan_sha256}
                          />
                          <KeyValue
                            label={t("worktrees.plan.digest.loss")}
                            mono
                            value={item().loss_sha256 ?? "—"}
                          />
                          <Checkbox
                            testID={`plan-authorize-${tree().id}`}
                            checked={authorized().has(tree().id)}
                            disabled={locked()}
                            label={t("worktrees.plan.authorize", {
                              choice: t(`worktrees.plan.choice.${item().advice.recommendation}`),
                              directory: tree().directory,
                            })}
                            onChange={(on) => {
                              const next = new Set(authorized());
                              if (on) next.add(tree().id);
                              else next.delete(tree().id);
                              authorized.set(next);
                            }}
                          />
                        </Card>
                      </If>

                      <If when={canEdit() && !bound() && item().advice.recommendation !== "keep"}>
                        <Text class="text-sm text-warning-text">
                          {t("worktrees.plan.stale")}
                        </Text>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Card>

          <If when={result() === null}>
            <View class="flex-row flex-wrap items-center justify-end gap-3">
              <Button
                testID="plan-choose"
                size="sm"
                variant="outline"
                disabled={locked() || !changed() || invalid()}
                onPress={applyChoices}
              >
                {pending() === "choose"
                  ? t("worktrees.plan.choosing")
                  : t("worktrees.plan.choose")}
              </Button>
              <Button
                testID="plan-execute"
                size="sm"
                disabled={locked() || chosen().length === 0}
                onPress={executeAuthorized}
              >
                {pending() === "execute"
                  ? t("worktrees.plan.executing", { count: chosen().length })
                  : t("worktrees.plan.execute", { count: chosen().length })}
              </Button>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
