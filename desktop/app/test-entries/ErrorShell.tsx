import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { LAYOUT } from "../theme/tokens";
import { RepoHarnessApp } from "../shell/RepoHarnessApp";

mount(() => (
  <Window id="main" title="Repo Harness" titleBar={{ style: "hidden", height: LAYOUT.titleBarHeight }}>
    <RepoHarnessApp
      skipNativeStart
      statusOverride={{
        phase: "error",
        errorCode: "cli_not_found",
        nextAction: 'Reinstall Repo Harness Desktop, then reopen the app.',
        detail: "The bundled CLI or its runtime is missing.",
      }}
    />
  </Window>
));
