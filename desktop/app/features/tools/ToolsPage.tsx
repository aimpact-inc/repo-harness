import { Scroll, signal, Text, View } from "nsh";
import { TOOL_TABS, type ToolTab } from "../../api/location";
import type { ProjectToolsV1 } from "@rh/core/setup/project-tools";
import type { SetupSnapshotV3 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card } from "../../ui";
import { readySetup, SetupFreshness, SetupNotice } from "../setup/SetupSections";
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
}) {
  return <View class="gap-1">
    <Text class="text-sm text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry => entry.id}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{entry().kind === 'override' ? t("tools.project.piOverride") : entry().hostname ?? t("setup.nativeTools.hostnameUnknown")}</Text></View>}</Each>
      </If>
    </If>
  </View>;
}

function ProjectPluginDeclarations(props: { readonly title:OperatorMessageKey; readonly id:string; readonly rows: ProjectToolsV1['claude_plugin_declarations'] }) {
  return <View class="gap-1" testID={props.id}>
    <Text class="text-sm text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry => entry.id}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{t(entry().enabled ? "tools.project.pluginOn" : "tools.project.pluginOff")}</Text></View>}</Each>
      </If>
    </If>
  </View>;
}

export function ToolsPage(props:{
  readonly snapshot:SetupSnapshotV3|null;
  readonly loading:boolean;
  readonly failedReason:string|null;
  readonly refreshFailed:boolean;
  readonly repository?: { readonly id: string; readonly label: string } | null;
  readonly projectDeclarations?: ProjectToolsV1 | null;
  readonly projectLoading?: boolean;
  readonly tab: ToolTab;
  readonly onTab: (tab: ToolTab) => void;
}) {
  const scope = signal<"machine" | "project">("machine");
  const project = () => props.projectDeclarations?.repository_id === props.repository?.id ? props.projectDeclarations : null;
  return (
    <View testID="tools-page" class="flex-1 min-h-0">
      <View class="px-8 pt-6 pb-4 gap-2">
        <Text role="header" class="text-2xl font-semibold text-strong" style={{fontFamily:FONT_DISPLAY}}>{t("nav.tools")}</Text>
        <Text class="text-xs text-muted-foreground">{t("tools.scope")}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={TOOL_TABS} key={tab => tab}>{(tab) => (
            <Button testID={`tools-tab-${tab()}`} size="sm" variant="outline" selected={props.tab === tab()} onPress={() => props.onTab(tab())}>
              {t(`tools.tab.${tab()}`)}
            </Button>
          )}</Each>
        </View>
        <View class="flex-row flex-wrap gap-2">
          <Button testID="tools-scope-machine" size="sm" variant="outline" selected={scope() === "machine"} onPress={() => scope.set("machine")}>{t("tools.scope.machine")}</Button>
          <Button testID="tools-scope-project" size="sm" variant="outline" selected={scope() === "project"} onPress={() => scope.set("project")}>{t("tools.scope.project")}</Button>
        </View>
        <If when={scope() === "machine"}><SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} /></If>
      </View>
      <Scroll class="flex-1 min-h-0" contentClass="px-8 pt-2 pb-12 gap-4">
        <If when={props.tab === "connectors"}>
          <Text class="text-sm text-muted-foreground">{t("tools.connectors.unavailable")}</Text>
        </If>
        <If when={scope() === "machine"}>
          <SetupNotice snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason} icon="sparkles" />
          <If when={props.tab === "skills"}><SkillsSection setup={readySetup(props.snapshot)} /></If>
          <If when={readySetup(props.snapshot)}>
            {(setup) => <>
              <If when={props.tab === "mcp"}><NativeMcp tools={setup().native_tools} /></If>
              <If when={props.tab === "connectors"}><NativePlugins tools={setup().native_tools} /></If>
            </>}
          </If>
        </If>
        <If when={scope() === "project"}>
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
                  <ProjectMcpDeclarations title="tools.project.mcp" rows={project()?.claude_mcp ?? null} />
                  <ProjectMcpDeclarations title="tools.project.codexMcp" rows={project()?.codex_mcp ?? null} />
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
