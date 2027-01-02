// The desktop entry owns Paper & Ink defaults and application-specific Markdown.
import { platform } from "nsh";
import { setControlDefaults } from "nsh-design";
import { DESIGN_TOKENS } from "../theme/tokens";

setControlDefaults({
  fontStacks: DESIGN_TOKENS.type.families,
  fieldFont: platform.os === "windows" ? "font-cjk" : "",
  statusColors: "separate-text",
  darkSelection: "input",
  radioIndicator: "ring",
});

export * from "nsh-design";
export * from "./markdown";
export * from "./sidebar-group-trigger";
export * from "./dock-area";
export * from "./segmented-control";
export * from "./thread-line";
export { ItemSeparator, Separator } from "./separator";
export * from "./choice-card";
