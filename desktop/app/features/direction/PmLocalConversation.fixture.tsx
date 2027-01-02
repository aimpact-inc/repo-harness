import "../../theme/fonts";
import { mount, View } from "nsh";
import { ProjectPmScope } from "./PmChatScope";
import { PmChatPanel } from "./PmChat";

mount(() => <View class="flex-1 p-4 bg-background">
  <ProjectPmScope origin="http://127.0.0.1" repositoryId="repo_0123456789abcdef" render={pm =>
    <PmChatPanel chat={pm.chat} board={null} tree={null} selected={null} facts={() => null} />} />
</View>);
