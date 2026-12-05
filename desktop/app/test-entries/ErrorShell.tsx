import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { RepoHarnessApp } from "../shell/RepoHarnessApp";

mount(() => (
  <Window id="main" title="Repo Harness" titleBar={{ style: "hidden" }}>
    <RepoHarnessApp
      skipNativeStart
      statusOverride={{
        phase: "error",
        errorCode: "cli_not_found",
        nextAction: 'Install rh so that "rh" runs in Terminal.',
        detail: "rh is not on PATH",
      }}
    />
  </Window>
));
