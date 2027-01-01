import { Scroll, Text, View } from "nsh";
import type { ProjectToolsV1 } from "@rh/core/setup/project-tools";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card, Icon } from "../../ui";
import { readySetup, SetupFreshness, SetupNotice } from "../setup/SetupSections";
import { SkillsSection } from "../setup/SkillsSection";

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

function ProjectPluginDeclarations(props: { readonly rows: ProjectToolsV1['claude_plugin_declarations'] }) {
  return <View class="gap-1" testID="project-plugin-declarations">
    <Text class="text-sm text-strong">{t("tools.project.claudePlugins")}</Text>
    <If when={props.rows !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry => entry.id}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{t(entry().enabled ? "tools.project.pluginOn" : "tools.project.pluginOff")}</Text></View>}</Each>
      </If>
    </If>
  </View>;
}

export function ToolsPage(props:{
  readonly snapshot:SetupSnapshotV2|null;
  readonly loading:boolean;
  readonly failedReason:string|null;
  readonly refreshFailed:boolean;
  readonly repository?: { readonly id: string; readonly label: string } | null;
  readonly projectDeclarations?: ProjectToolsV1 | null;
  readonly projectLoading?: boolean;
  readonly onOpenEnvironment:()=>void;
}) {
  const project = () => props.projectDeclarations?.repository_id === props.repository?.id ? props.projectDeclarations : null;
  return (
    <View testID="tools-page" class="flex-1 min-h-0">
      <View class="px-8 pt-6 pb-4 gap-2">
        <Button testID="tools-open-environment" size="sm" variant="ghost" class="self-start -ml-2" onPress={props.onOpenEnvironment}>
          <Icon name="chevron-left" />{t("nav.environment")}
        </Button>
        <Text role="header" class="text-2xl font-semibold text-strong" style={{fontFamily:FONT_DISPLAY}}>{t("nav.tools")}</Text>
        <Text class="text-xs text-muted-foreground">{t("tools.scope")}</Text>
        <SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} />
      </View>
      <Scroll class="flex-1 min-h-0" contentClass="px-8 pt-2 pb-12 gap-4">
        <SetupNotice snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason} icon="sparkles" />
        <If when={props.repository}>
          {(repository) => <Card size="sm" testID="project-tool-declarations">
            <Text class="text-sm font-semibold text-strong">{t("tools.project.title", { project: repository().label })}</Text>
            <Text class="text-xs text-muted-foreground">{t("tools.project.note")}</Text>
            <If when={props.projectLoading && !project()}>
              <Text class="text-xs text-muted-foreground">{t("tools.project.reading")}</Text>
            </If>
            <If when={!props.projectLoading || project()}>
              <ProjectPluginDeclarations rows={project()?.claude_plugin_declarations ?? null} />
              <ProjectSkillDeclarations title="tools.project.skills" rows={project()?.claude_skill_folders ?? null} />
              <ProjectSkillDeclarations title="tools.project.agentSkills" rows={project()?.agent_skill_folders ?? null} />
              <ProjectSkillDeclarations title="tools.project.piSkills" rows={project()?.pi_skill_folders ?? null} />
              <ProjectMcpDeclarations title="tools.project.mcp" rows={project()?.claude_mcp ?? null} />
              <ProjectMcpDeclarations title="tools.project.codexMcp" rows={project()?.codex_mcp ?? null} />
              <ProjectMcpDeclarations title="tools.project.piMcp" rows={project()?.pi_mcp ?? null} />
              <ProjectMcpDeclarations title="tools.project.agyMcp" rows={project()?.antigravity_mcp ?? null} />
            </If>
          </Card>}
        </If>
        <SkillsSection setup={readySetup(props.snapshot)} />
      </Scroll>
    </View>
  );
}
