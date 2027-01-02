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
  "sequence-frame": ".sequence-frame{fill:none;stroke:#8C96A3}",
  "sequence-fragment": ".sequence-fragment{stroke-dasharray:5 4;stroke-width:1}",
  terminal: ".terminal{fill:#FFFFFF}",
  success: ".fragment.success{fill:#EDF7F0;stroke:#2C6A3D}.terminal.success{stroke:#2C6A3D}",
  error: ".fragment.error{fill:#FBEFEF;stroke:#B42318}.terminal.error{stroke:#B42318}",
};

export const SCENE_SVG_ARROW_FILL = "#5B6573";
export const SCENE_SVG_BG_FILL = "#FFFFFF";
