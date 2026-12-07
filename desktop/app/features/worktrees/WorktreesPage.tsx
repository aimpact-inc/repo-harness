import { Clipboard, computed, Scroll, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  WORKTREE_CLEANUP_MAX_IDS,
  type WorktreeCleanupItem,
  type WorktreeCleanupResult,
} from "@rh/core/operator/worktree-cleanup";
import type {
  WorktreeView,
  WorktreesSnapshot,
} from "@rh/core/public-projections/worktrees";
import { ageWords } from "../../api/reads";
import { showNativeActionFailure } from "../../shell/native-action-failure";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardHeader,
  CardTitle,
  Checkbox,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  ProgressSegments,
  Separator,
  showAlertDialog,
  Spinner,
  type BadgeVariant,
} from "../../ui";
import { CleanupPlanReview, KeyValue } from "./CleanupPlanReview";
import {
  allWorktrees,
  cleanupCommand,
  createCleanupPlanPorts,
  formatBytes,
  JUDGMENT_TONE,
  postWorktreeCleanup,
  reclaimableSpace,
  refusalText,
  selectionDigest,
  spaceTotal,
  spaceWords,
  type OperatorApiErrorV1,
  type SpaceTotal,
} from "./worktrees-api";

type Judgment = WorktreeView["judgment"];
const JUDGMENTS: readonly Judgment[] = ["green", "yellow", "red"];

export type WorktreeCleanupState =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly count: number }
  | { readonly kind: "cleaned"; readonly result: WorktreeCleanupResult }
  | { readonly kind: "refused"; readonly error: OperatorApiErrorV1 }
  | { readonly kind: "reload_required" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "unreadable" };

const OUTCOME_BADGE: Readonly<Record<WorktreeCleanupItem["outcome"], BadgeVariant>> = {
  removed: "success",
  skipped: "warning",
  failed: "danger",
};

/** A shell command on a muted well, with a button that copies it. */
function CommandLine(props: { readonly command: string; readonly class?: string }) {
  const status = signal<"idle" | "copied" | "failed">("idle");
  const copy = () => {
    const settle = (next: "copied" | "failed") => {
      status.set(next);
      setTimeout(() => status.set("idle"), 1800);
    };
    void Clipboard.writeText(props.command)
      .then((res) => settle(res === "failed" ? "failed" : "copied"))
      .catch(() => settle("failed"));
  };
  return (
    <Card variant="muted" size="xs" class={`flex-row items-center justify-between ${props.class ?? ""}`}>
      <View class="flex-row items-baseline gap-2 flex-1 min-w-0">
        <Text class="text-xs text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
          $
        </Text>
        <Text class="text-xs text-strong flex-1 min-w-0" style={{ fontFamily: FONT_MONO }}>
          {props.command}
        </Text>
      </View>
      <Button size="xs" variant="ghost" onPress={copy}>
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

function EmptyNotice(props: {
  readonly title: string;
  readonly body: string;
  readonly command?: string;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="git-branch" class="text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.body}</EmptyDescription>
      </EmptyHeader>
      <If when={props.command}>
        {(command) => (
          <EmptyContent>
            <CommandLine command={command()} class="w-full" />
          </EmptyContent>
        )}
      </If>
    </Empty>
  );
}

function sizeWords(tree: WorktreeView, now: number): string {
  if (tree.size_bytes !== null) return formatBytes(tree.size_bytes);
  return tree.size_observed_at
    ? t("worktrees.size.lastMeasured", { age: ageWords(tree.size_observed_at, now) })
    : t("worktrees.size.unknown");
}

function lossWords(tree: WorktreeView): string {
  const parts: string[] = [];
  const addCount = (
    value: number | null,
    known: OperatorMessageKey,
    unknown: OperatorMessageKey,
  ) => {
    if (value === null) parts.push(t(unknown));
    else if (value > 0) parts.push(t(known, { count: value }));
  };
  addCount(tree.unpushed_commits, "worktrees.loss.unpushed", "worktrees.loss.unpushedUnknown");
  addCount(tree.dirty_files, "worktrees.loss.dirty", "worktrees.loss.dirtyUnknown");
  addCount(tree.ignored_entries, "worktrees.loss.ignored", "worktrees.loss.ignoredUnknown");
  return parts.length > 0 ? parts.join(" · ") : t("worktrees.loss.none");
}

function DiskBar(props: { readonly worktrees: readonly WorktreeView[] }) {
  const totals = computed(() => {
    const out = {} as Record<Judgment, SpaceTotal>;
    for (const j of JUDGMENTS) {
      out[j] = spaceTotal(props.worktrees.filter((tree) => tree.judgment === j));
    }
    return out;
  });
  const measured = computed(() =>
    JUDGMENTS.reduce((sum, j) => sum + totals()[j].bytes, 0),
  );

  return (
    <View class="gap-1.5">
      <If
        when={measured() > 0}
        else={
          <Text class="text-xs text-muted-foreground">
            {t("worktrees.repository.unmeasured")}
          </Text>
        }
      >
        <ProgressSegments
          segments={JUDGMENTS.map((j) => ({ value: totals()[j].bytes, variant: JUDGMENT_TONE[j] }))}
        />
      </If>

      <View class="flex-row flex-wrap items-center gap-4">
        {JUDGMENTS.map((j) => {
          const total = () => totals()[j];
          const count = () => total().measured + total().unknown;
          return (
            <View class="flex-row items-center gap-1.5">
              <Badge variant={JUDGMENT_TONE[j]}>
                {`${t(`worktrees.judgment.${j}`)} ${count()}`}
              </Badge>
              <If when={count() > 0}>
                <Text class="text-xs text-muted-foreground">
                  {`· ${spaceWords(total())}`}
                </Text>
              </If>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function DisclosureButton(props: {
  readonly open: boolean;
  readonly label: string;
  readonly onToggle: () => void;
}) {
  return (
    <Button size="sm" variant="ghost" expanded={props.open} onPress={props.onToggle}>
      <Icon name={props.open ? "chevron-down" : "chevron-right"} class="text-muted-foreground" />
      {props.label}
    </Button>
  );
}

function WorktreeRow(props: {
  readonly tree: WorktreeView;
  readonly selectable: boolean;
  readonly checked: boolean;
  readonly removed: boolean;
  readonly locked: boolean;
  readonly showCommand: boolean;
  readonly onToggle: (id: string, on: boolean) => void;
}) {
  const showRecord = signal(false);
  const showCli = signal(false);
  const opening = signal<"terminal" | "editor" | null>(null);
  const now = () => Date.now();
  const repoId = () => props.tree.repository_id;
  const canOpen = () => repoId() !== null && !props.tree.reasons.includes("missing");
  const digest = computed(() =>
    props.showCommand ? selectionDigest([props.tree]) : null,
  );

  const openTarget = async (target: "terminal" | "editor") => {
    const rid = repoId();
    if (!rid || opening() !== null) return;
    opening.set(target);
    try {
      const res = await OperatorHost.openWorktree(rid, props.tree.id, target);
      if (!res.ok && !res.cancelled) {
        showNativeActionFailure(
          target === "terminal"
            ? t("worktrees.open.terminal")
            : t("worktrees.open.editor"),
          res,
        );
      }
    } finally {
      opening.set(null);
    }
  };

  return (
    <View class="py-3 flex-row items-start gap-3">
      <View class="pt-0.5 shrink-0">
        <Checkbox
          testID={`select-worktree-${props.tree.id}`}
          checked={props.selectable && props.checked}
          disabled={!props.selectable || props.locked}
          accessibilityLabel={t("worktrees.select", { directory: props.tree.directory })}
          onChange={(on) => props.onToggle(props.tree.id, on)}
        />
      </View>

      <View class="flex-1 min-w-0 gap-1.5">
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row flex-wrap items-center gap-2 flex-1 min-w-0">
            <Badge variant={JUDGMENT_TONE[props.tree.judgment]}>
              {t(`worktrees.judgment.${props.tree.judgment}`)}
            </Badge>
            <Text class="text-sm font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
              {props.tree.directory}
            </Text>
            <Text class="text-xs text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
              {props.tree.branch ?? t("worktrees.noBranch")}
            </Text>
          </View>
          <Text class="text-sm text-foreground shrink-0" style={{ fontFamily: FONT_MONO }}>
            {sizeWords(props.tree, now())}
          </Text>
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-xs text-muted-foreground">
            {t(`worktrees.source.${props.tree.source}`)}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {`· ${t(`worktrees.merge.${props.tree.merge}`)}`}
          </Text>
          <If when={props.tree.process_count === null || (props.tree.process_count ?? 0) > 0}>
            <Text
              class={`text-sm ${
                props.tree.process_count === null ? "text-muted-foreground" : "text-warning-text"
              }`}
            >
              {`· ${
                props.tree.process_count === null
                  ? t("worktrees.processesUnknown")
                  : t("worktrees.processes", { count: props.tree.process_count! })
              }`}
            </Text>
          </If>
        </View>

        <If when={props.tree.reasons.length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={props.tree.reasons} key={(r) => r}>
              {(reason) => (
                <Badge variant="secondary">{t(`worktrees.reason.${reason()}`)}</Badge>
              )}
            </Each>
          </View>
        </If>

        <Text class="text-sm text-foreground">
          {`${t("worktrees.loss")}: ${lossWords(props.tree)}`}
        </Text>

        <If when={props.removed}>
          <Text class="text-sm font-medium text-success-text">
            {t("worktrees.removedPending")}
          </Text>
        </If>

        <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
          <If when={canOpen()}>
            <Button
              testID={`open-worktree-terminal-${props.tree.id}`}
              size="sm"
              variant="outline"
              loading={opening() === "terminal"}
              onPress={() => {
                void openTarget("terminal");
              }}
            >
              <If when={opening() !== "terminal"}>
                <Icon name="square-terminal" />
              </If>
              {t("worktrees.open.terminal")}
            </Button>
            <Button
              testID={`open-worktree-editor-${props.tree.id}`}
              size="sm"
              variant="outline"
              loading={opening() === "editor"}
              onPress={() => {
                void openTarget("editor");
              }}
            >
              <If when={opening() !== "editor"}>
                <Icon name="external-link" />
              </If>
              {t("worktrees.open.editor")}
            </Button>
          </If>

          <If
            when={props.tree.record}
            else={
              <Text class="text-xs text-muted-foreground">
                {t("worktrees.record.none")}
              </Text>
            }
          >
            {(rec) => (
              <DisclosureButton
                open={showRecord()}
                label={`${t("worktrees.record")} · ${rec().purpose}`}
                onToggle={() => showRecord.set(!showRecord())}
              />
            )}
          </If>

          <If when={digest()}>
            <DisclosureButton
              open={showCli()}
              label={t("worktrees.command")}
              onToggle={() => showCli.set(!showCli())}
            />
          </If>
        </View>

        <If when={showRecord() && props.tree.record !== null}>
          <Card variant="muted" size="xs">
            <KeyValue
              label={t("worktrees.record.creator")}
              value={t(`worktrees.source.${props.tree.record!.creator}`)}
            />
            <KeyValue
              label={t("worktrees.record.purpose")}
              value={props.tree.record!.purpose}
            />
            <If when={props.tree.record!.task_id}>
              {(tid) => <KeyValue label={t("worktrees.record.task")} mono value={tid()} />}
            </If>
            <If when={props.tree.record!.pull_request !== null}>
              <KeyValue
                label={t("worktrees.record.pullRequest")}
                mono
                value={`#${props.tree.record!.pull_request!}`}
              />
            </If>
            <KeyValue
              label={t("worktrees.record.created")}
              value={ageWords(props.tree.record!.created_at, now())}
            />
            <KeyValue
              label={t("worktrees.record.state")}
              value={t(`worktrees.record.state.${props.tree.record!.end_state}`)}
            />
            <If when={props.tree.record!.ended_at}>
              {(ended) => (
                <KeyValue
                  label={t("worktrees.record.ended")}
                  value={ageWords(ended(), now())}
                />
              )}
            </If>
          </Card>
        </If>

        <If when={showCli() && digest() !== null}>
          <CommandLine command={cleanupCommand(props.tree.id, digest()!)} />
        </If>
      </View>
    </View>
  );
}

function WorktreeGroup(props: {
  readonly title: string;
  readonly status: "ready" | "unavailable";
  readonly worktrees: readonly WorktreeView[];
  readonly greenSelectableIds: ReadonlySet<string>;
  readonly greenCheckedIds: ReadonlySet<string>;
  readonly removedIds: ReadonlySet<string>;
  readonly planCandidateIds: ReadonlySet<string>;
  readonly planCheckedIds: ReadonlySet<string>;
  readonly locked: boolean;
  readonly onToggleGreen: (id: string, on: boolean) => void;
  readonly onTogglePlan: (id: string, on: boolean) => void;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{props.title}</CardTitle>
        <If when={props.status === "ready"}>
          <CardAction>
            <Badge variant="secondary">{String(props.worktrees.length)}</Badge>
          </CardAction>
        </If>
      </CardHeader>
      <If when={props.status === "ready" && props.worktrees.length > 0}>
        <DiskBar worktrees={props.worktrees} />
      </If>
      <Separator />

      <If
        when={props.status === "unavailable"}
        else={
          <If
            when={props.worktrees.length === 0}
            else={
              <View class="gap-0">
                <Each of={props.worktrees} key={(tree) => tree.id}>
                  {(tree) => {
                    const isPlanCandidate = () => props.planCandidateIds.has(tree().id);
                    return (
                      <WorktreeRow
                        tree={tree()}
                        selectable={
                          isPlanCandidate() || props.greenSelectableIds.has(tree().id)
                        }
                        checked={
                          isPlanCandidate()
                            ? props.planCheckedIds.has(tree().id)
                            : props.greenCheckedIds.has(tree().id)
                        }
                        removed={!isPlanCandidate() && props.removedIds.has(tree().id)}
                        locked={props.locked}
                        showCommand={!isPlanCandidate() && props.greenSelectableIds.has(tree().id)}
                        onToggle={isPlanCandidate() ? props.onTogglePlan : props.onToggleGreen}
                      />
                    );
                  }}
                </Each>
              </View>
            }
          >
            <Text class="py-3 text-sm text-muted-foreground">
              {t("worktrees.repository.empty")}
            </Text>
          </If>
        }
      >
        <Text class="py-3 text-sm text-danger-text">
          {t("worktrees.repository.unavailable")}
        </Text>
      </If>
    </Card>
  );
}

export interface WorktreesPageProps {
  readonly snapshot: WorktreesSnapshot | null;
  readonly loading: boolean;
  readonly unreachable: boolean;
  readonly refreshFailed: boolean;
  readonly origin: string | null;
  readonly onReload: () => void;
}

export function WorktreesPage(props: WorktreesPageProps) {
  const excluded = signal<ReadonlySet<string>>(new Set());
  const removed = signal<ReadonlySet<string>>(new Set());
  const cleanupState = signal<WorktreeCleanupState>({ kind: "idle" });
  const reviewing = signal<readonly string[] | null>(null);
  const planChecked = signal<ReadonlySet<string>>(new Set());

  const planPorts = computed(() => createCleanupPlanPorts(props.origin));

  const readySnapshot = computed(() =>
    props.snapshot && props.snapshot.status !== "unavailable" ? props.snapshot : null,
  );
  const greenSelectable = computed(() => {
    const snap = readySnapshot();
    const rem = removed();
    return snap
      ? allWorktrees(snap).filter((tree) => tree.judgment === "green" && !rem.has(tree.id))
      : [];
  });
  const greenSelected = computed(() => {
    const ex = excluded();
    return greenSelectable().filter((tree) => !ex.has(tree.id));
  });
  const greenSelectableIds = computed(() => new Set(greenSelectable().map((w) => w.id)));
  const greenCheckedIds = computed(() => new Set(greenSelected().map((w) => w.id)));

  const planIds = computed(() => {
    const snap = readySnapshot();
    if (!snap) return [];
    return snap.repositories
      .flatMap((r) => r.worktrees)
      .filter(
        (tree) =>
          tree.judgment !== "green" &&
          !tree.reasons.includes("primary") &&
          !tree.reasons.includes("unregistered"),
      )
      .map((tree) => tree.id);
  });
  const planCandidateIds = computed(() => new Set(planIds()));
  const planSelected = computed(() => planIds().filter((id) => planChecked().has(id)));
  const overLimit = computed(() => greenSelected().length > WORKTREE_CLEANUP_MAX_IDS);
  const planOverLimit = computed(() => planSelected().length > WORKTREE_CLEANUP_MAX_IDS);
  const running = computed(() => cleanupState().kind === "running");
  const cleanedResult = computed<WorktreeCleanupResult | null>(() => {
    const st = cleanupState();
    return st.kind === "cleaned" ? st.result : null;
  });
  const refusedError = computed<OperatorApiErrorV1 | null>(() => {
    const st = cleanupState();
    return st.kind === "refused" ? st.error : null;
  });
  const cleanCount = computed(() => {
    const st = cleanupState();
    return st.kind === "running" ? st.count : greenSelected().length;
  });

  const toggleGreen = (id: string, on: boolean) => {
    const next = new Set(excluded());
    if (on) next.delete(id);
    else next.add(id);
    excluded.set(next);
  };

  const togglePlan = (id: string, on: boolean) => {
    const next = new Set(planChecked());
    if (on) next.add(id);
    else next.delete(id);
    planChecked.set(next);
  };

  const reselect = () => {
    excluded.set(new Set());
    cleanupState.set({ kind: "idle" });
    props.onReload();
  };

  const submitClean = async () => {
    const rows = greenSelected();
    if (running() || rows.length === 0 || rows.length > WORKTREE_CLEANUP_MAX_IDS) return;

    const confirmLabel = t("worktrees.clean", { count: rows.length });
    const answer = await showAlertDialog({
      title: confirmLabel,
      description: rows.map((r) => r.directory).join("\n"),
      actions: [
        { id: "cancel", label: t("seats.override.cancel"), role: "cancel" },
        { id: "clean", label: confirmLabel, role: "destructive" },
      ],
    });
    if (answer.action !== "clean") return;

    cleanupState.set({ kind: "running", count: rows.length });
    const digest = selectionDigest(rows);
    const outcome = await postWorktreeCleanup({
      request_id: OperatorHost.randomUuid(),
      ids: rows.map((tree) => tree.id).sort(),
      expected_digest: digest,
    }).catch((): { readonly state: "unreachable" } => ({ state: "unreachable" }));

    if (outcome.state === "cleaned") {
      const gone = outcome.result.items
        .filter((item) => item.outcome === "removed")
        .map((item) => item.id);
      removed.set(new Set([...removed(), ...gone]));
      cleanupState.set({ kind: "cleaned", result: outcome.result });
    } else if (outcome.state === "refused") {
      cleanupState.set({ kind: "refused", error: outcome.error });
    } else {
      cleanupState.set({ kind: outcome.state });
    }
    props.onReload();
  };

  return (
    <Scroll testID="worktrees-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <If
        when={reviewing()}
        else={
          <View class="gap-5">
            <View class="gap-4">
              <View class="flex-row items-center justify-between gap-3">
                <Text class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                  {t("worktrees.title")}
                </Text>
                <If when={props.refreshFailed}>
                  <Badge variant="warning">{t("rail.status.refreshFailed")}</Badge>
                </If>
              </View>
              <Separator />
            </View>

            <If
              when={!props.loading || readySnapshot() !== null}
              else={<Spinner label={t("freshness.worktrees.loading")} />}
            >
              <If
                when={!props.unreachable || readySnapshot() !== null}
                else={
                  <EmptyNotice
                    title={t("board.unreachable.title")}
                    body={t("board.unreachable.body")}
                    command="rh operator serve"
                  />
                }
              >
                <If
                  when={readySnapshot()}
                  else={
                    <EmptyNotice
                      title={t("worktrees.pending.title")}
                      body={t("worktrees.pending.body")}
                    />
                  }
                >
                  {(snap) => {
                    const emptyAll = () =>
                      snap().repositories.length === 0 && snap().unassigned.length === 0;
                    const reclaimable = () => reclaimableSpace(snap());
                    return (
                      <If
                        when={!emptyAll()}
                        else={
                          <EmptyNotice
                            title={t("board.noRepositories.title")}
                            body={t("board.noRepositories.body")}
                            command="rh init --dry-run"
                          />
                        }
                      >
                        <View class="gap-4">
                          <View class="flex-row flex-wrap items-center justify-between gap-3">
                            <Text class="text-sm text-foreground">
                              <Text class="font-semibold text-strong">
                                {t("worktrees.reclaimable")}
                              </Text>
                              {" · "}
                              <Text style={{ fontFamily: FONT_MONO }}>
                                {spaceWords(reclaimable())}
                              </Text>
                            </Text>
                            <View class="flex-row flex-wrap items-center gap-2">
                              <If when={planIds().length > 0}>
                                <Button
                                  testID="open-plan-review"
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    running() || planSelected().length === 0 || planOverLimit()
                                  }
                                  onPress={() => reviewing.set(planSelected())}
                                >
                                  {t("worktrees.plan.open")}
                                </Button>
                              </If>
                              <If when={greenSelectable().length > 0}>
                                <Button
                                  testID="clean-worktrees-button"
                                  size="sm"
                                  loading={running()}
                                  disabled={cleanCount() === 0 || overLimit()}
                                  onPress={() => {
                                    void submitClean();
                                  }}
                                >
                                  {running()
                                    ? t("worktrees.cleaning", { count: cleanCount() })
                                    : t("worktrees.clean", { count: cleanCount() })}
                                </Button>
                              </If>
                            </View>
                          </View>

                          <If when={overLimit()}>
                            <Text class="text-sm text-warning-text">
                              {t("worktrees.cleanLimit", { max: WORKTREE_CLEANUP_MAX_IDS })}
                            </Text>
                          </If>
                          <If when={planOverLimit()}>
                            <Text class="text-sm text-warning-text">
                              {t("worktrees.plan.limit", { max: WORKTREE_CLEANUP_MAX_IDS })}
                            </Text>
                          </If>

                          <If when={cleanedResult()}>
                            {(res) => (
                              <Card size="sm">
                                <Text class="text-sm font-medium text-strong">
                                  {(["removed", "skipped", "failed"] as const)
                                    .map((o) => {
                                      const c = res().items.filter((i) => i.outcome === o).length;
                                      return c > 0 ? t(`worktrees.result.${o}`, { count: c }) : null;
                                    })
                                    .filter(Boolean)
                                    .join(" · ")}
                                </Text>
                                <Each of={res().items} key={(i) => i.id}>
                                  {(item) => (
                                    <View class="flex-row flex-wrap items-center gap-2">
                                      <Badge variant={OUTCOME_BADGE[item().outcome]}>
                                        {t(`worktrees.outcome.${item().outcome}`)}
                                      </Badge>
                                      <Text
                                        class="text-sm text-foreground"
                                        style={{ fontFamily: FONT_MONO }}
                                      >
                                        {item().directory}
                                      </Text>
                                      <If when={item().reason}>
                                        {(reason) => (
                                          <Text class="text-xs text-muted-foreground">
                                            {`· ${t(`worktrees.reason.${reason()}`)}`}
                                          </Text>
                                        )}
                                      </If>
                                    </View>
                                  )}
                                </Each>
                              </Card>
                            )}
                          </If>

                          <If when={refusedError()}>
                            {(err) => {
                              const text = () => refusalText(err());
                              return (
                                <Alert live variant="destructive">
                                  <AlertTitle>{`${t("worktrees.refused.title")} · ${err().code}`}</AlertTitle>
                                  <AlertDescription>
                                    {`${
                                      !text().localized ? `${t("worktrees.serverText")} ` : ""
                                    }${text().message} ${text().next_action}`.trim()}
                                  </AlertDescription>
                                  <View class="flex-row pt-2">
                                    <Button size="sm" variant="outline" onPress={reselect}>
                                      {t("worktrees.reselect")}
                                    </Button>
                                  </View>
                                </Alert>
                              );
                            }}
                          </If>

                          <If when={cleanupState().kind === "unreachable" || cleanupState().kind === "unreadable" || cleanupState().kind === "reload_required"}>
                            <Alert
                              live
                              variant={cleanupState().kind === "unreadable" ? "warning" : "destructive"}
                            >
                              <AlertTitle>{t("worktrees.refused.title")}</AlertTitle>
                              <AlertDescription>
                                {cleanupState().kind === "reload_required"
                                  ? "Host updated — reload before retrying."
                                  : cleanupState().kind === "unreadable"
                                    ? t("worktrees.unreadable")
                                    : t("worktrees.unreachable")}
                              </AlertDescription>
                              <View class="flex-row pt-2">
                                <Button size="sm" variant="outline" onPress={reselect}>
                                  {t("worktrees.reselect")}
                                </Button>
                              </View>
                            </Alert>
                          </If>

                          <If when={snap().status === "partial"}>
                            <Alert variant="warning">
                              <AlertTitle>{t("worktrees.partial.title")}</AlertTitle>
                              <AlertDescription>{t("worktrees.partial.body")}</AlertDescription>
                            </Alert>
                          </If>

                          <Each of={snap().repositories} key={(r) => r.repository_id}>
                            {(repo) => (
                              <WorktreeGroup
                                title={repo().display_name}
                                status={repo().status}
                                worktrees={repo().worktrees}
                                greenSelectableIds={greenSelectableIds()}
                                greenCheckedIds={greenCheckedIds()}
                                removedIds={removed()}
                                planCandidateIds={planCandidateIds()}
                                planCheckedIds={planChecked()}
                                locked={running()}
                                onToggleGreen={toggleGreen}
                                onTogglePlan={togglePlan}
                              />
                            )}
                          </Each>

                          <If when={snap().unassigned.length > 0}>
                            <WorktreeGroup
                              title={t("worktrees.unassigned")}
                              status="ready"
                              worktrees={snap().unassigned}
                              greenSelectableIds={greenSelectableIds()}
                              greenCheckedIds={greenCheckedIds()}
                              removedIds={removed()}
                              planCandidateIds={planCandidateIds()}
                              planCheckedIds={planChecked()}
                              locked={running()}
                              onToggleGreen={toggleGreen}
                              onTogglePlan={togglePlan}
                            />
                          </If>
                        </View>
                      </If>
                    );
                  }}
                </If>
              </If>
            </If>
          </View>
        }
      >
        {(ids) => (
          <CleanupPlanReview
            ports={planPorts()}
            ids={ids()}
            onBack={() => {
              reviewing.set(null);
              planChecked.set(new Set());
              reselect();
            }}
          />
        )}
      </If>
    </Scroll>
  );
}
