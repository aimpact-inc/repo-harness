import "../theme/fonts";
import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { ProjectProfileControl } from "../features/environment/ProjectProfileControl";

mount(() => (
  <Window id="main" title="Project profile">
    <View class="flex-1 bg-background p-6">
      <ProjectProfileControl origin="http://127.0.0.1:1" repositoryId="repo_a" repositoryLabel="repo-a" refreshTick={0} />
    </View>
  </Window>
));
