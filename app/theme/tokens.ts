import { token } from "nsh";
import tokensDocument from "./tokens.json";

export const DESIGN_TOKENS = tokensDocument;

export const SPACE = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const RADIUS = {
  xs: 3,
  sm: 5,
  md: 8,
  lg: 12,
  xl: 18,
} as const;

export const LAYOUT = {
  railExpandedWidth: 232,
  railCollapsedWidth: 64,
  titleBarHeight: 44,
  minWindowWidth: 920,
  minWindowHeight: 620,
} as const;

export type SemanticTone =
  | "neutral"
  | "accent"
  | "info"
  | "ok"
  | "warning"
  | "danger"
  | "codex"
  | "claude";

/** Semantic foreground & surface colors resolved dynamically through NSH theme tokens. */
export function toneColors(tone: SemanticTone): { readonly fg: string; readonly bg: string } {
  switch (tone) {
    case "accent":
      return { fg: token("brand-text"), bg: token("rh-accent-tint") };
    case "info":
      return { fg: token("info-text"), bg: token("info-tint") };
    case "ok":
      return { fg: token("success-text"), bg: token("success-tint") };
    case "warning":
      return { fg: token("warning-text"), bg: token("warning-tint") };
    case "danger":
      return { fg: token("danger-text"), bg: token("danger-tint") };
    case "codex":
      return { fg: token("agent-codex"), bg: token("agent-codex-tint") };
    case "claude":
      return { fg: token("agent-claude"), bg: token("agent-claude-tint") };
    case "neutral":
    default:
      return { fg: token("muted-foreground"), bg: token("recessed") };
  }
}
