import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { BOARD_PROTOCOL } from "@rh/core/board/board";
import { RepoHarnessApp } from "../shell/RepoHarnessApp";

mount(() => (
  <Window id="main" title="Repo Harness">
    <RepoHarnessApp
      skipNativeStart
      statusOverride={{
        phase: "error",
        errorCode: "board_protocol_unsupported",
        nextAction: 'Run "rh update", then reopen the app.',
        detail: `Server Board Protocol ${BOARD_PROTOCOL - 1} is too old. Desktop requires Board Protocol ${BOARD_PROTOCOL}.`,
      }}
    />
  </Window>
));
