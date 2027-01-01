import { Scroll, Text, View } from "nsh";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Button, Icon } from "../../ui";
import { readySetup, SetupFreshness, SetupNotice } from "../setup/SetupSections";
import { SkillsSection } from "../setup/SkillsSection";

export function ToolsPage(props:{
  readonly snapshot:SetupSnapshotV2|null;
  readonly loading:boolean;
  readonly failedReason:string|null;
  readonly refreshFailed:boolean;
  readonly onOpenEnvironment:()=>void;
}) {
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
        <SkillsSection setup={readySetup(props.snapshot)} />
      </Scroll>
    </View>
  );
}
