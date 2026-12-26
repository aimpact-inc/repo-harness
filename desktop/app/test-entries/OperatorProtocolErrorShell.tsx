import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { RepoHarnessApp } from "../shell/RepoHarnessApp";

mount(() => (
  <Window id="main" title="Repo Harness">
    <RepoHarnessApp
      skipNativeStart
      statusOverride={{
        phase: "error",
        errorCode: "serve_url_invalid",
        nextAction: 'Update Repo Harness Desktop, then reopen the app.',
        detail: "Desktop requires the Operator Protocol 4 startup handshake.",
      }}
    />
  </Window>
));
