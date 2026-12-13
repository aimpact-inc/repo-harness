// The desktop entry owns Paper & Ink defaults and application-specific Markdown.
import { platform } from "nsh";
import { setControlDefaults } from "nsh-design";

setControlDefaults({
  fieldFont: platform.os === "windows" ? "font-cjk" : "",
  statusColors: "separate-text",
  darkSelection: "input",
  radioIndicator: "ring",
});

export * from "nsh-design";
export * from "./markdown";
