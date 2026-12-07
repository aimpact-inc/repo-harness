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
        phase: "ready",
        origin: "http://127.0.0.1:43210",
        version: "0.38.4",
      }}
    />
  </Window>
));
