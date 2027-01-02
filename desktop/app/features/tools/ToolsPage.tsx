import { Scroll, signal, Text, View } from "nsh";
import { DeveloperConnections } from "./DeveloperConnections";
import type { RepositoryOnboardingToolAction } from "@rh/core/operator/repository-onboarding";
import { TOOL_TABS, type ToolTab } from "../../api/location";
import type { ProjectToolsV1 } from "@rh/core/setup/project-tools";
import type { SetupSnapshotV4 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { ToolGroup } from "../../components/ToolGroup";
import { CommandLine } from "../../components/CommandLine";
import cargoPin from "@rh/core/tools/huacnlee-cargo.json";
import { PageHeader } from "../../components/PageHeader";
import { Badge, Card, SegmentedControl, Tabs, TabsList, TabsTrigger } from "../../ui";
import { readySetup, SetupFreshness, SetupNotice } from "../setup/SetupSections";
import { McpRemoveAction, type McpRemove } from "./McpRemoveAction";
import { NativeSubagentsPanel } from "./NativeSubagentsPanel";
import { NativeMcp, NativePlugins, SkillsSection } from "../setup/SkillsSection";

/** One declared source is rendered once; these are not native capability matrices. */
function ProjectSkillDeclarations(props: { readonly title: OperatorMessageKey; readonly rows: ProjectToolsV1['claude_skill_folders'] }) {
  return <View class="gap-1">
    <Text class="text-sm text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <View class="flex-row flex-wrap gap-1.5"><Each of={props.rows ?? []} key={name => name}>{(name) => <Badge variant="outline">{name()}</Badge>}</Each></View>
      </If>
    </If>
  </View>;
}
function ProjectMcpDeclarations(props: {
  readonly title: OperatorMessageKey;
  readonly rows: readonly { readonly id:string; readonly hostname:string|null; readonly kind?: 'definition'|'override' }[]|null;
  readonly provider?:'claude'|'codex'; readonly repository?:{readonly id:string; readonly label:string}; readonly remove?:McpRemove;
}) {
  return <View class="gap-1">
    <Text class="text-sm text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry => `${props.repository?.id ?? "none"}:${entry.id}`}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm text-foreground">{entry().id}</Text><View class="gap-1 items-end"><Text class="text-xs text-muted-foreground">{entry().kind === 'override' ? t("tools.project.piOverride") : entry().hostname ?? t("setup.nativeTools.hostnameUnknown")}</Text><If when={props.provider && props.repository && props.remove}><McpRemoveAction target={{provider:props.provider!,id:entry().id,repository_id:props.repository!.id}} label={`${t(props.title)} · ${props.repository!.label}`} remove={props.remove!} /></If></View></View>}</Each>
      </If>
    </If>
  </View>;
}

function ProjectPluginDeclarations(props: { readonly title:OperatorMessageKey; readonly id:string; readonly rows: ProjectToolsV1['claude_plugin_declarations'] }) {
  return <View class="gap-1" testID={props.id}>
    <Text class="text-sm text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry => entry.id}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm text-foreground">{entry().id}</Text><Text class="text-xs text-muted-foreground">{t(entry().enabled ? "tools.project.pluginOn" : "tools.project.pluginOff")}</Text></View>}</Each>
      </If>
    </If>
  </View>;
}

function RecommendedClis(props: { readonly snapshot: SetupSnapshotV4 | null }) {
  const cargo = () => props.snapshot?.huacnlee_cargo;
  const status = () => {
    const state = cargo();
    if (!state) return t("setup.nativeTools.unknown");
    return state.status === "present"
      ? t("tools.cargo.present", { version: state.version })
      : t(`tools.cargo.${state.status}`);
  };
  const action = (): "tools.cargo.upgrade" | "tools.cargo.install" | null => {
    const state = cargo();
    if (state?.status === "present" && state.upgrade) return "tools.cargo.upgrade";
    if (state?.status === "missing" || state?.status === "other") return "tools.cargo.install";
    return null;
  };
  return <View class="gap-3">
    <ToolGroup kind="cli" />
    <Card size="sm" testID="cargo-recommendation">
      <Text class="text-sm font-semibold text-strong">huacnlee/cargo</Text>
      <Text class="text-sm text-muted-foreground">{status()}</Text>
      <If when={action()}>{(label) => <CommandLine command="rh run install-huacnlee-cargo" copyLabel={t(label(), { version: cargoPin.version })} />}</If>
      <CommandLine command="rh run check-agent-tooling --check-updates" copyLabel={t("tools.cargo.check")} />
    </Card>
  </View>;
}

export function ToolsPage(props:{
  readonly snapshot:SetupSnapshotV4|null;
  readonly loading:boolean;
  readonly failedReason:string|null;
  readonly refreshFailed:boolean;
  readonly repository?: { readonly id: string; readonly label: string } | null;
  readonly origin?: string | null;
  readonly active?: boolean;
  readonly refreshTick?: number;
  readonly launchDeveloperAction?: (repositoryId:string, action:RepositoryOnboardingToolAction)=>Promise<boolean>;
  readonly projectDeclarations?: ProjectToolsV1 | null;
  readonly projectLoading?: boolean;
  readonly tab: ToolTab;
  readonly onTab: (tab: ToolTab) => void;
  readonly removeMcp?: McpRemove;
  readonly origin?: string | null;
  readonly refreshGeneration?: number;
}) {
  const scope = signal<"machine" | "project">("machine");
  const project = () => props.projectDeclarations?.repository_id === props.repository?.id ? props.projectDeclarations : null;
  return (
    <View testID="tools-page" class="flex-1 min-h-0">
      <View class="px-8 pt-6 pb-4 gap-2">
        <PageHeader title={t("nav.tools")} subtitle={t("tools.scope")}>
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <Tabs value={props.tab} onValueChange={(next) => props.onTab(next as ToolTab)}>
              <TabsList accessibilityLabel={t("nav.tools")}>
                {TOOL_TABS.map((tab) => (
                  <TabsTrigger value={tab} testID={`tools-tab-${tab}`}>{t(`tools.tab.${tab}`)}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <If when={props.tab !== "cli"}><SegmentedControl
              options={(["machine", "project"] as const).map((value) => ({
                value, label: t(props.tab === "subagents" && value === "machine" ? "tools.subagents.global" : `tools.scope.${value}`), testID: `tools-scope-${value}`,
              }))}
              value={scope()}
              onPick={(next) => scope.set(next)}
            /></If>
          </View>
        </PageHeader>
        <If when={props.tab !== "subagents" && (scope() === "machine" || props.tab === "cli")}><SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} /></If>
      </View>
      <Scroll class="flex-1 min-h-0" contentClass="px-8 pt-2 pb-12 gap-4">
        <If when={props.tab === "connectors"}>
          <If when={props.repository} else={<Text class="text-sm text-muted-foreground">{t("tools.project.none")}</Text>}>
            {repo=><Each of={[repo().id]} key={id=>id}>{id=><DeveloperConnections repositoryId={id()} origin={props.origin??null}
              active={props.active!==false} refreshTick={props.refreshTick} launch={props.launchDeveloperAction===undefined?undefined:action=>props.launchDeveloperAction!(id(),action)}/>}</Each>}
          </If>
          <Text class="text-sm text-muted-foreground">{t("tools.connectors.unavailable")}</Text>
        </If>
        <If when={props.tab === "cli"}><RecommendedClis snapshot={props.snapshot} /></If>
        <If when={props.tab === "subagents"}>
          <NativeSubagentsPanel origin={props.origin ?? null} scope={scope() === "machine" ? "global" : "project"}
            repositoryId={props.repository?.id ?? null} refreshGeneration={props.refreshGeneration ?? 0}/>
        </If>
        <If when={scope() === "machine" && props.tab !== "cli" && props.tab !== "subagents"}>
          <SetupNotice snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason} icon="sparkles" />
          <If when={props.tab === "skills"}><SkillsSection setup={readySetup(props.snapshot)} /></If>
          <If when={readySetup(props.snapshot)}>
            {(setup) => <>
              <If when={props.tab === "mcp"}><NativeMcp tools={setup().native_tools} remove={props.removeMcp} /></If>
              <If when={props.tab === "connectors"}><NativePlugins tools={setup().native_tools} /></If>
            </>}
          </If>
        </If>
        <If when={scope() === "project" && props.tab !== "cli" && props.tab !== "subagents"}>
          <If when={props.repository} else={<Text class="text-sm text-muted-foreground">{t("tools.project.none")}</Text>}>
            {(repository) => <Card size="sm" testID="project-tool-declarations">
              <Text class="text-sm font-semibold text-strong">{t("tools.project.title", { project: repository().label })}</Text>
              <Text class="text-xs text-muted-foreground">{t("tools.project.note")}</Text>
              <If when={props.projectLoading && !project()}>
                <Text class="text-xs text-muted-foreground">{t("tools.project.reading")}</Text>
              </If>
              <If when={!props.projectLoading || project()}>
                <If when={props.tab === "skills"}>
                  <ProjectSkillDeclarations title="tools.project.skills" rows={project()?.claude_skill_folders ?? null} />
                  <ProjectSkillDeclarations title="tools.project.agentSkills" rows={project()?.agent_skill_folders ?? null} />
                  <ProjectSkillDeclarations title="tools.project.piSkills" rows={project()?.pi_skill_folders ?? null} />
                </If>
                <If when={props.tab === "mcp"}>
                  <ProjectMcpDeclarations title="tools.project.mcp" rows={project()?.claude_mcp ?? null} provider="claude" repository={repository()} remove={props.removeMcp} />
                  <ProjectMcpDeclarations title="tools.project.codexMcp" rows={project()?.codex_mcp ?? null} provider="codex" repository={repository()} remove={props.removeMcp} />
                  <ProjectMcpDeclarations title="tools.project.piMcp" rows={project()?.pi_mcp ?? null} />
                  <ProjectMcpDeclarations title="tools.project.agyMcp" rows={project()?.antigravity_mcp ?? null} />
                </If>
                <If when={props.tab === "connectors"}><><ProjectPluginDeclarations id="project-plugin-declarations" title="tools.project.claudePlugins" rows={project()?.claude_plugin_declarations ?? null} /><ProjectPluginDeclarations id="project-codex-plugin-declarations" title="tools.project.codexPlugins" rows={project()?.codex_plugin_declarations ?? null} /></></If>
              </If>
            </Card>}
          </If>
        </If>
      </Scroll>
    </View>
  );
}
