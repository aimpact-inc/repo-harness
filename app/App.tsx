import "./contracts/shims/runtime-polyfills";
import "./theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { RepoHarnessApp } from "./shell/RepoHarnessApp";

mount(() => (
  <Window id="main" title="Repo Harness" titleBar={{ style: "hidden" }}>
    <RepoHarnessApp />
  </Window>
));
