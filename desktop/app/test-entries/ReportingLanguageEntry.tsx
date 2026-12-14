import "../theme/fonts";
import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { ReportingLanguageCard } from "../features/setup/SetupSections";

mount(() => (
  <Window id="main" title="Reporting language">
    <View class="flex-1 bg-background p-6">
      <ReportingLanguageCard origin="http://127.0.0.1:1" refreshTick={0} />
    </View>
  </Window>
));
