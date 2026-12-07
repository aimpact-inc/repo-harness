import tokensDocument from "@rh/design-tokens";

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

/** Design-system type roles (repo-harness design-system tokens.json `type.groups`), in pt. */
export const TYPE = {
  display: 28,
  title: 18,
  heading: 15,
  reading: 16,
  body: 14,
  small: 13,
  caption: 12,
  code: 12.5,
  eyebrow: 11,
  badge: 11.5,
} as const;

export const LAYOUT = {
  railExpandedWidth: 256,
  contentMaxWidth: 1152,
  railCollapsedWidth: 64,
  titleBarHeight: 52,
  minWindowWidth: 920,
  minWindowHeight: 620,
} as const;

export type SemanticTone =
  | "neutral"
  | "unknown"
  | "accent"
  | "info"
  | "ok"
  | "warning"
  | "danger"
  | "codex"
  | "claude";
