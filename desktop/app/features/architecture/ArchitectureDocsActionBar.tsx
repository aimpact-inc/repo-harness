import { cleanup, effect, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  architectureDocsModeForAction,
  type ArchitectureDocsActionKind,
  type ArchitectureDocsRunViewV1,
  type ArchitectureDocsStatusV1,
} from "@rh/core/operator/architecture-docs-action";
import { refusalText } from "../../api/refusal-text";
import { CopyButton } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, type BadgeVariant } from "../../ui";
import { ARCHIMAP_DOC_PATH } from "../docs/docs-api";
import {
  ARCHITECTURE_DOCS_POLL_MS,
  dispatchArchitectureDocsRun,
  fetchArchitectureDocsRunView,
  fetchArchitectureDocsStatus,
  type ArchitectureDocsRunWrite,
  type ArchitectureDocsStatusRead,
  type ArchitectureDocsStatusReader,
} from "./architecture-docs-api";

const RUN_POLL_MAX_FAILED_READS = 5;

const STATUS_VARIANT: Readonly<Record<ArchitectureDocsStatusV1["recommended_action"], BadgeVariant>> = {
  bootstrap_model: "warning",
  sync_projection: "warning",
  refresh_docs: "warning",
  up_to_date: "success",
};

/** A failed check asks for a sync too, but it does not prove that the projection is stale. */
const isUnknown = (status: ArchitectureDocsStatusV1) =>
  status.recommended_action === "sync_projection" && status.projection_fresh !== false;

const docsRefusal = (code: string) =>
  refusalText(code, {
    default_branch_unreachable: "architecture.docsAction.refused.defaultBranch",
    agents_config_unavailable: "architecture.docsAction.refused.runtime",
    runtime_not_enabled: "architecture.docsAction.refused.runtime",
    runtime_unavailable: "architecture.docsAction.refused.runtime",
  });

export type ArchitectureDocsRunDispatcher = (input: {
  readonly request_id: string;
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
}) => Promise<ArchitectureDocsRunWrite>;

export function ArchitectureDocsActionBar(props: {
  readonly repositoryId: string;
  readonly origin: string | null;
  readonly refreshGeneration: number;
  readonly initialStatus?: ArchitectureDocsStatusV1 | null;
  readonly readStatus?: ArchitectureDocsStatusReader;
  readonly dispatchRun?: ArchitectureDocsRunDispatcher;
  readonly onOpenDoc?: (path: string) => void;
  readonly onCompleted?: () => void;
}) {
  const statusRead = signal<ArchitectureDocsStatusRead | null>(
    props.initialStatus ? { state: "ok", status: props.initialStatus } : null,
  );
  const activeRun = signal<ArchitectureDocsRunViewV1 | null>(null);
  const dispatchError = signal<string | null>(null);
  const localRefresh = signal(0);
  const polls = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  cleanup(() => {
    polls.abort();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });

  const pollRun = (origin: string, runId: string) => {
    let failedReads = 0;
    const schedule = (delayMs: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void tick();
      }, delayMs);
      timers.add(timer);
    };
    const tick = async () => {
      const read = await fetchArchitectureDocsRunView(origin, runId, polls.signal);
      if (polls.signal.aborted) return;
      if (read.state !== "ok") {
        failedReads += 1;
        if (failedReads < RUN_POLL_MAX_FAILED_READS) {
          schedule(ARCHITECTURE_DOCS_POLL_MS * 2 ** failedReads);
          return;
        }
        // The server can lose a run on a restart. Release the button for the next run.
        activeRun.update((last) => last?.run_id === runId ? { ...last, state: "failed" } : last);
        dispatchError.set(
          read.state === "refused" ? docsRefusal(read.error.code) : t("architecture.map.unavailable.unreachable"),
        );
        return;
      }
      failedReads = 0;
      activeRun.set(read.view);
      if (read.view.state === "running") {
        schedule(ARCHITECTURE_DOCS_POLL_MS);
        return;
      }
      localRefresh.update((n) => n + 1);
      if (read.view.state === "completed") props.onCompleted?.();
    };
    void tick();
  };

  effect(() => {
    if (props.initialStatus) {
      statusRead.set({ state: "ok", status: props.initialStatus });
      return;
    }
    const origin = props.origin;
    const repoId = props.repositoryId;
    const gen = props.refreshGeneration + localRefresh();
    void gen;
    if (!origin) return;
    const ac = new AbortController();
    const reader = props.readStatus ?? fetchArchitectureDocsStatus;
    void (async () => {
      const read = await reader(origin, repoId, ac.signal);
      if (ac.signal.aborted) return;
      statusRead.set(read);
      if (read.state === "ok" && read.status.active_run_id !== null && activeRun()?.run_id !== read.status.active_run_id) {
        pollRun(origin, read.status.active_run_id);
      }
    })();
    return () => ac.abort();
  });

  const currentStatus = () => {
    const read = statusRead();
    return read !== null && read.state === "ok" ? read.status : null;
  };

  const buttonAction = (): ArchitectureDocsActionKind => {
    const status = currentStatus();
    if (status === null || status.recommended_action === "up_to_date") return "refresh_docs";
    return status.recommended_action;
  };

  const running = () => activeRun()?.state === "running";

  const handlePress = async () => {
    const origin = props.origin;
    if (!origin || running()) return;
    dispatchError.set(null);
    const action = buttonAction();
    const dispatch = props.dispatchRun ?? dispatchArchitectureDocsRun;
    const answer = await dispatch({
      request_id: OperatorHost.randomUuid(),
      repository_id: props.repositoryId,
      action,
    });
    if (polls.signal.aborted) return;
    if (answer.state !== "ok") {
      dispatchError.set(
        answer.state === "refused" ? docsRefusal(answer.error.code) : t("architecture.map.unavailable.unreachable"),
      );
      return;
    }
    activeRun.set({
      protocol: 1,
      kind: "architecture_docs_run_view",
      run_id: answer.value.run_id,
      repository_id: answer.value.repository_id,
      action: answer.value.action,
      mode: answer.value.mode,
      state: "running",
      delivery: "none",
      pr_url: null,
      branch: null,
      commit_sha: null,
      summary: answer.value.mode === "cli"
        ? t("architecture.docsAction.running.cli")
        : t("architecture.docsAction.running.agent"),
    });
    if (!props.dispatchRun) pollRun(origin, answer.value.run_id);
  };

  return (
    <View testID="arch-docs-action-bar" class="min-w-0 shrink flex-row flex-wrap items-center gap-2">
      <If when={currentStatus()}>
        {(status) => (
          <>
            <Badge testID="arch-docs-status-badge" variant={isUnknown(status()) ? "outline" : STATUS_VARIANT[status().recommended_action]}>
              {isUnknown(status())
                ? t("architecture.value.unknown")
                : t(`architecture.docsAction.status.${status().recommended_action}` as OperatorMessageKey)}
            </Badge>
            <Button
              testID="arch-docs-action-button"
              size="xs"
              variant={status().recommended_action === "up_to_date" ? "outline" : "default"}
              disabled={running()}
              onPress={() => void handlePress()}
            >
              {running()
                ? t(
                    activeRun()?.mode === "cli"
                      ? "architecture.docsAction.running.cli"
                      : "architecture.docsAction.running.agent",
                  )
                : t(`architecture.docsAction.button.${status().recommended_action}` as OperatorMessageKey)}
            </Button>
            <If when={status().archimap_present && props.onOpenDoc !== undefined}>
              <Button
                testID="arch-open-archimap"
                size="xs"
                variant="outline"
                onPress={() => props.onOpenDoc?.(ARCHIMAP_DOC_PATH)}
              >
                {t("architecture.docsAction.openArchimap")}
              </Button>
            </If>
          </>
        )}
      </If>
      <If when={running() ? null : currentStatus()}>
        {(status) => (
          <Text testID="arch-docs-action-hint" class="min-w-0 max-w-full text-xs text-muted-foreground">
            {t(`architecture.docsAction.hint.${architectureDocsModeForAction(buttonAction())}.${status().delivery}` as OperatorMessageKey)}
          </Text>
        )}
      </If>
      <If when={activeRun()}>
        {(run) => (
          <If when={run().state !== "running"}>
            <If when={run().pr_url !== null}>
              <ExternalLink
                testID="arch-docs-run-result"
                href={run().pr_url!}
                label={t("architecture.docsAction.result.pr")}
              />
            </If>
            <If when={run().pr_url === null}>
              <Badge testID="arch-docs-run-result" variant={run().state === "completed" ? "success" : "destructive"}>
                {run().state === "completed" && run().delivery === "local_branch"
                  ? t("architecture.docsAction.result.local")
                  : run().delivery === "up_to_date"
                    ? t(`architecture.docsAction.result.upToDate.${currentStatus()?.delivery ?? "local_branch"}` as OperatorMessageKey)
                    : t("architecture.docsAction.result.failed")}
              </Badge>
              <If when={run().branch}>
                {(branch) => (
                  <CopyButton
                    testID="arch-docs-run-merge"
                    size="xs"
                    value={`git merge ${branch()}`}
                    label={t("architecture.docsAction.copyMerge")}
                  />
                )}
              </If>
            </If>
          </If>
        )}
      </If>
      <If when={dispatchError()}>
        {(message) => <Text testID="arch-docs-action-error" class="text-xs text-destructive">{message()}</Text>}
      </If>
    </View>
  );
}
