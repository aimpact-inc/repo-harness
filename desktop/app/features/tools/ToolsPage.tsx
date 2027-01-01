import { Scroll, Text, View } from "nsh";
import type { ProjectToolsV1 } from "@rh/core/setup/project-tools";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card, Icon } from "../../ui";
import { readySetup, SetupFreshness, SetupNotice } from "../setup/SetupSections";
import { SkillsSection } from "../setup/SkillsSection";

/** The same presentation for every verified project declaration source, not a native capability matrix. */
function ProjectProviderDeclarations(props: {
  readonly skillsTitle: OperatorMessageKey;
  readonly mcpTitle: OperatorMessageKey;
  readonly skills: ProjectToolsV1['claude_skill_folders'];
  readonly mcp: ProjectToolsV1['claude_mcp'];
}) {
  return <View class="gap-1">
    <Text class="text-sm text-strong">{t(props.skillsTitle)}</Text>
    <If when={props.skills !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.skills?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <View class="flex-row flex-wrap gap-1.5"><Each of={props.skills ?? []} key={name => name}>{(name) => <Badge variant="outline">{name()}</Badge>}</Each></View>
      </If>
    </If>
    <Text class="text-sm text-strong">{t(props.mcpTitle)}</Text>
    <If when={props.mcp !== null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
      <If when={(props.mcp?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.mcp ?? []} key={entry => entry.id}>{(entry) => <View class="flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{entry().hostname ?? t("setup.nativeTools.hostnameUnknown")}</Text></View>}</Each>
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
              <ProjectProviderDeclarations skillsTitle="tools.project.skills" mcpTitle="tools.project.mcp"
                skills={project()?.claude_skill_folders ?? null} mcp={project()?.claude_mcp ?? null} />
              <ProjectProviderDeclarations skillsTitle="tools.project.codexSkills" mcpTitle="tools.project.codexMcp"
                skills={project()?.codex_skill_folders ?? null} mcp={project()?.codex_mcp ?? null} />
            </If>
          </Card>}
        </If>
        <SkillsSection setup={readySetup(props.snapshot)} />
      </Scroll>
    </View>
  );
}
