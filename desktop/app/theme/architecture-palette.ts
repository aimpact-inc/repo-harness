import { token } from "nsh";
import { resolvedColorScheme } from "./theme";

export interface ArchitectureCanvasPalette {
  readonly scheme: "light" | "dark";
  readonly bg: string;
  readonly dot: string;
  readonly line: string;
  readonly surface: string;
  readonly recessed: string;
  readonly card: string;
  readonly border: string;
  readonly hairline: string;
  readonly strong: string;
  readonly foreground: string;
  readonly muted: string;
  readonly placeholder: string;
  readonly accent: string;
  readonly accentTint: string;
  readonly info: string;
  readonly infoText: string;
  readonly infoTint: string;
  readonly success: string;
  readonly successText: string;
  readonly successTint: string;
  readonly warning: string;
  readonly warningText: string;
  readonly warningTint: string;
  readonly danger: string;
  readonly dangerText: string;
  readonly dangerTint: string;
}

/** Reactive canvas color palette driven strictly from NSH light/dark CSS tokens. */
export function architectureCanvasPalette(): ArchitectureCanvasPalette {
  return {
    scheme: resolvedColorScheme(),
    bg: token("diagram-bg"),
    dot: token("diagram-dot"),
    line: token("diagram-line"),
    surface: token("background"),
    recessed: token("recessed"),
    card: token("card"),
    border: token("border"),
    hairline: token("hairline"),
    strong: token("strong"),
    foreground: token("foreground"),
    muted: token("muted-foreground"),
    placeholder: token("placeholder"),
    accent: token("rh-accent"),
    accentTint: token("rh-accent-tint"),
    info: token("info"),
    infoText: token("info-text"),
    infoTint: token("info-tint"),
    success: token("success"),
    successText: token("success-text"),
    successTint: token("success-tint"),
    warning: token("warning"),
    warningText: token("warning-text"),
    warningTint: token("warning-tint"),
    danger: token("destructive"),
    dangerText: token("danger-text"),
    dangerTint: token("danger-tint"),
  };
}

/** Standalone SVG stylesheet for light-ground exported architecture diagrams (identical to core web SVG output). */
export const SCENE_SVG_STYLE = [
  "text{font-family:system-ui,sans-serif;font-size:12px;fill:#1F2328}",
  ".box{fill:#F2F4F7;stroke:#D3D9E0}.frame{fill:#FFFFFF;stroke:#D3D9E0}.external{fill:#FFFFFF;stroke:#D3D9E0;stroke-dasharray:6 4}.member{fill:#FFFFFF;stroke:#D3D9E0}",
  ".writer{fill:#E4F2EA;stroke:#1F8A5B}.reader{fill:#FFFFFF;stroke:#8C96A3;stroke-dasharray:4 3}.point{fill:#E8EFFB;stroke:#2D5BB8}",
  ".title{font-size:13px;font-weight:600}.detail{fill:#5B6573}",
  ".route{fill:none;stroke:#5B6573}.route.dashed{stroke-dasharray:6 4}",
  ".label-box{fill:#FFFFFF}.label{font-family:ui-monospace,monospace;font-size:11px;fill:#1F2328}",
].join("");

export const SCENE_SVG_VIEW_STYLE: Readonly<Record<string, string>> = {
  band: ".band{fill:none;stroke:none}",
  selected: ".selected{stroke:#F08A3C;stroke-width:2}",
  lifeline: ".lifeline{fill:#8C96A3;stroke:none}",
  fragment: ".fragment{stroke-dasharray:5 4}",
  terminal: ".terminal{fill:#FFFFFF}",
  success: ".fragment.success{fill:#EDF7F0;stroke:#2C6A3D}.terminal.success{stroke:#2C6A3D}",
  error: ".fragment.error{fill:#FBEFEF;stroke:#B42318}.terminal.error{stroke:#B42318}",
};

export const SCENE_SVG_ARROW_FILL = "#5B6573";
export const SCENE_SVG_BG_FILL = "#FFFFFF";
