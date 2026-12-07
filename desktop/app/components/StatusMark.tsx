import { Icon, type IconName } from "../ui";

/**
 * A status's tone: `success`, `warning`, `destructive` and `info` as on `Badge` and `Alert`; `accent` waits on the user
 * (brand text); `muted` is idle, not configured or not read.
 */
export type StatusTone = "success" | "warning" | "destructive" | "info" | "accent" | "muted";

const MARK: Readonly<Record<StatusTone, { readonly icon: IconName; readonly color: string }>> = {
  success: { icon: "circle-check", color: "text-success-text" },
  warning: { icon: "triangle-alert", color: "text-warning-text" },
  destructive: { icon: "circle-x", color: "text-danger-text" },
  info: { icon: "info", color: "text-info-text" },
  accent: { icon: "circle-alert", color: "text-brand-text" },
  muted: { icon: "minus", color: "text-muted-foreground" },
};

/**
 * The mark in front of a status's words, never alone: a Lucide icon in the tone's text step. It replaces the legacy
 * colored dot, whose `warning` fill is under `3:1` as a mark on the light page.
 */
export function StatusMark(props: { readonly tone: StatusTone }) {
  return <Icon name={MARK[props.tone].icon} class={`size-3.5 ${MARK[props.tone].color}`} />;
}
