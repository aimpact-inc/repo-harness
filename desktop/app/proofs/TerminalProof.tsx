import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { HerdrTerminal } from "repo-harness-native";

mount(() => (
  <Window id="main" title="RH Terminal Proof">
    <HerdrTerminal label="RH Terminal Proof" />
  </Window>
));
