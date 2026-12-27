import { Text, View } from "nsh";
import type { ArchitectureDocsOutcome, ArchitectureDocsViewV1 } from "@rh/core/operator/architecture-docs";
import { refusalText } from "../../api/refusal-text";
import { CommandLine } from "../../components/CommandLine";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Button, Icon, Spinner, type AlertVariant } from "../../ui";
import type { ArchitectureDocsRun, ArchitectureDocsRuns } from "./architecture-docs-runs";

const VARIANT: Readonly<Record<ArchitectureDocsOutcome, AlertVariant>> = {
  documents: "success",
  model_only: "warning",
  unchanged: "default",
  model_invalid: "destructive",
  agent_failed: "destructive",
  archctx_failed: "destructive",
  git_failed: "destructive",
};

const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  run_active: "architecture.docsRun.refused.active",
  run_not_found: "architecture.docsRun.refused.lost",
  runtime_not_enabled: "architecture.docsRun.refused.runtime",
  agents_config_unavailable: "architecture.docsRun.refused.runtime",
  unreachable: "write.refused.unreachable",
};

/** Starts an agent that writes the architecture model and documents of the shown repository. */
export function ArchitectureDocsButton(props: { readonly runs: ArchitectureDocsRuns; readonly repositoryId: string }) {
  return (
    <Button
      testID="arch-docs-run"
      size="sm"
      variant="outline"
      disabled={props.runs.of(props.repositoryId)?.state === "running"}
      onPress={() => props.runs.start(props.repositoryId)}
    >
      <Icon name="sparkles" />
      {t("architecture.docsRun.start")}
    </Button>
  );
}

function DismissibleTitle(props: { readonly children: string; readonly dismiss: () => void }) {
  return (
    <View class="flex-row items-start gap-2">
      <View class="flex-1">
        <AlertTitle>{props.children}</AlertTitle>
      </View>
      <Button testID="arch-docs-run-dismiss" size="icon-xs" variant="ghost" accessibilityLabel={t("ui.close")} onPress={() => props.dismiss()}>
        <Icon name="x" />
      </Button>
    </View>
  );
}

function Ended(props: { readonly view: ArchitectureDocsViewV1; readonly dismiss: () => void }) {
  return (
    <Alert testID={`arch-docs-run-${props.view.outcome}`} variant={VARIANT[props.view.outcome!]} live>
      <DismissibleTitle dismiss={props.dismiss}>{t(`architecture.docsRun.outcome.${props.view.outcome!}`)}</DismissibleTitle>
      <If when={props.view.summary}>{(summary) => <AlertDescription>{summary()}</AlertDescription>}</If>
      <If when={props.view.branch}>
        {(branch) => (
          <View class="gap-2 pt-1">
            <AlertDescription>{t("architecture.docsRun.merge", { count: props.view.files.length })}</AlertDescription>
            <CommandLine command={`git merge ${branch()}`} />
          </View>
        )}
      </If>
    </Alert>
  );
}

/** What the last run of this repository does now, or what it left. */
export function ArchitectureDocsRunStatus(props: { readonly runs: ArchitectureDocsRuns; readonly repositoryId: string }) {
  const run = () => props.runs.of(props.repositoryId);
  const inState = <S extends ArchitectureDocsRun["state"]>(state: S) => {
    const current = run();
    return current?.state === state ? (current as Extract<ArchitectureDocsRun, { readonly state: S }>) : null;
  };
  const endedView = () => (run()?.state === "ended" ? (run() as { readonly view: ArchitectureDocsViewV1 }).view : null);
  const step = () => (run() as { readonly view: ArchitectureDocsViewV1 | null } | null)?.view?.step ?? "prepare";
  const dismiss = () => props.runs.dismiss(props.repositoryId);
  return (
    <View>
      <If when={run()?.state === "running"}>
        <View testID="arch-docs-run-running" class="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          <Spinner label={t(`architecture.docsRun.step.${step()}` as OperatorMessageKey)} />
          <Text class="text-sm text-muted-foreground">{t("architecture.docsRun.safe")}</Text>
        </View>
      </If>
      <If when={endedView()}>{(view) => <Ended view={view()} dismiss={dismiss} />}</If>
      <If when={inState("refused")}>
        {(refused) => (
          <Alert testID="arch-docs-run-refused" variant="destructive" live>
            <DismissibleTitle dismiss={dismiss}>{refusalText(refused().code, REFUSALS)}</DismissibleTitle>
          </Alert>
        )}
      </If>
    </View>
  );
}
