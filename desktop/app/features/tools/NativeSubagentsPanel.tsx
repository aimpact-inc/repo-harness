import { cleanup, effect, Text, View } from "nsh";
import { decodeNativeSubagents, NATIVE_SUBAGENTS_GLOBAL_PATH, nativeSubagentsProjectPath, type NativeSubagentsV1 } from "@rh/core/setup/native-subagents";
import { getJson } from "../../api/client";
import { createSnapshotLoader } from "../../api/observation";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Card } from "../../ui";

interface Scope {
  readonly origin: string;
  readonly scope: "global" | "project";
  readonly repositoryId: string | null;
}
type NativeAgent = NonNullable<NativeSubagentsV1["claude"]>[number];

function ParameterRow(props: {readonly label:OperatorMessageKey;readonly value:string|number|null}) {
  return <View class="flex-row flex-wrap justify-between gap-2">
    <Text class="text-xs text-muted-foreground">{t(props.label)}</Text>
    <Text class="text-xs text-foreground">{props.value === null ? t("tools.subagents.notConfigured") : String(props.value)}</Text>
  </View>;
}
function NativeParameters(props:{
  readonly harness:"claude"|"codex";
  readonly parameters:NativeSubagentsV1["parameters"];
}) {
  const claude=()=>props.parameters.claude;
  const codex=()=>props.parameters.codex;
  return <View class="gap-1" testID={`native-subagents-parameters-${props.harness}`}>
    <Text class="text-xs font-semibold text-strong">{t("tools.subagents.parameters")}</Text>
    <If when={props.harness==="claude"} else={
      <If when={codex()} else={<Text class="text-xs text-muted-foreground">{t("tools.subagents.parametersUnknown")}</Text>}>
        {config=><>
          <Text class="text-xs text-muted-foreground">config.toml · [agents]</Text>
          <ParameterRow label="tools.subagents.codex.enabled" value={config().enabled === null ? null : t(config().enabled ? "tools.subagents.parameterOn" : "tools.subagents.parameterOff")}/>
          <ParameterRow label="tools.subagents.codex.concurrentThreads" value={config().max_concurrent_threads_per_session}/>
          <ParameterRow label="tools.subagents.codex.maxThreads" value={config().max_threads}/>
          <ParameterRow label="tools.subagents.codex.defaultModel" value={config().default_subagent_model}/>
          <ParameterRow label="tools.subagents.codex.defaultReasoning" value={config().default_subagent_reasoning_effort}/>
        </>}
      </If>
    }>
      <If when={claude()} else={<Text class="text-xs text-muted-foreground">{t("tools.subagents.parametersUnknown")}</Text>}>
        {config=><>
          <ParameterRow label="tools.subagents.claude.agentTool" value={config().agent_tool_denied === null ? null : t(config().agent_tool_denied ? "tools.subagents.claude.denied" : "tools.subagents.claude.noDeny")}/>
          <If when={config().deny_sources.length>0}><Text class="text-xs text-muted-foreground">{config().deny_sources.join(", ")}</Text></If>
          <ParameterRow label="tools.subagents.claude.teams" value={config().agent_teams_enabled === null ? null : t(config().agent_teams_enabled ? "tools.subagents.parameterOn" : "tools.subagents.parameterOff")}/>
          <If when={config().agent_teams_source}>{source=><Text class="text-xs text-muted-foreground">{source()}</Text>}</If>
          <Text class="text-xs text-muted-foreground">{t("tools.subagents.claude.teamsNote")}</Text>
        </>}
      </If>
    </If>
  </View>;
}

function nativeModelLabel(model:string|null):string {
  // A missing configured model is not proof of the effective native default.
  return model===null?t("tools.subagents.modelUnknown"):t("tools.subagents.model",{model});
}

function HarnessDeclarations(props: { readonly harness: "claude" | "codex"; readonly rows: readonly NativeAgent[] | null; readonly parameters: NativeSubagentsV1["parameters"] }) {
  return (
    <Card size="sm" class="gap-3" testID={`native-subagents-${props.harness}`}>
      <Text class="text-sm font-semibold text-strong">{props.harness === "claude" ? "Claude Code" : "Codex"}</Text>
      <NativeParameters harness={props.harness} parameters={props.parameters}/>
      <If when={props.rows !== null} else={
        <Text testID={`native-subagents-${props.harness}-declarations-status`} class="text-sm text-muted-foreground">{t("tools.subagents.unknown")}</Text>
      }>
        <If when={(props.rows?.length ?? 0) > 0} else={<Text testID={`native-subagents-${props.harness}-declarations-status`} class="text-sm text-muted-foreground">{t("tools.subagents.empty")}</Text>}>
          <Each of={props.rows ?? []} key={row => JSON.stringify([row.source, row.id])}>
            {row => <View testID={`native-subagent-${props.harness}-${row().id}`} class="gap-1">
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <Text class="text-sm font-medium text-foreground">{row().id}</Text>
                <Badge variant={row().configured_state === "unknown" ? "outline" : "secondary"}>{t(`tools.subagents.state.${row().configured_state}`)}</Badge>
              </View>
              <Text class="text-xs text-muted-foreground">{nativeModelLabel(row().model)} · {t(`tools.subagents.source.${row().source}`)}</Text>
              <If when={row().description_configured}><Text class="text-xs text-muted-foreground">{t("tools.subagents.descriptionConfigured")}</Text></If>
            </View>}
          </Each>
        </If>
      </If>
    </Card>
  );
}

/** Native configured declarations, not RH-managed seats or runtime session status. */
export function NativeSubagentsPanel(props: {
  readonly origin: string | null;
  readonly scope: "global" | "project";
  readonly repositoryId: string | null;
  readonly refreshGeneration: number;
}) {
  const current = (): Scope | null => {
    if (!props.origin || (props.scope === "project" && !props.repositoryId)) return null;
    return {origin:props.origin,scope:props.scope,repositoryId:props.scope === "global" ? null : props.repositoryId};
  };
  const key = (scope: Scope) => JSON.stringify([scope.origin,scope.scope,scope.repositoryId]);
  const loader = createSnapshotLoader(async signal => {
    const scope=current();
    if (!scope) throw Error("native_subagents_unavailable");
    const path=scope.scope === "global" ? NATIVE_SUBAGENTS_GLOBAL_PATH : nativeSubagentsProjectPath(scope.repositoryId!);
    const answer=await getJson(scope.origin,path,decodeNativeSubagents,signal);
    if (!answer.ok || answer.data.scope !== scope.scope || answer.data.repository_id !== scope.repositoryId) throw Error("native_subagents_unavailable");
    return {key:key(scope),data:answer.data};
  });
  cleanup(loader.reset);
  effect(()=>{
    const scope=current();
    props.refreshGeneration;
    if (!scope) { loader.reset(); return; }
    void loader.load(key(scope));
  });
  const shown=()=>{
    const scope=current(), observed=loader.data();
    // Guard the current identity before the next effect, and do not claim a stale answer is current.
    return scope && observed?.key === key(scope) && loader.error() === null ? observed.data : null;
  };
  return <View testID="native-subagents-panel" class="gap-3">
    <Text class="text-sm text-muted-foreground">{t("tools.subagents.note")}</Text>
    <If when={props.scope === "project" && !props.repositoryId} else={
      <If when={shown()} else={
        <Text testID="native-subagents-status" class="text-sm text-muted-foreground">{t(loader.refreshing() ? "tools.subagents.reading" : "tools.subagents.unavailable")}</Text>
      }>
        {data=><>
          <HarnessDeclarations harness="claude" rows={data().claude} parameters={data().parameters}/>
          <HarnessDeclarations harness="codex" rows={data().codex} parameters={data().parameters}/>
        </>}
      </If>
    }>
      <Text class="text-sm text-muted-foreground">{t("tools.project.none")}</Text>
    </If>
    <Text class="text-xs text-muted-foreground">{t("tools.subagents.other")}</Text>
  </View>;
}
