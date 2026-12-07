import { context, Text, View, type JSX } from "nsh";
import { Icon, type IconName } from "./icon";
import { cn, renderContent } from "./utils";

/** shadcn/ui's `default` and `destructive`, plus the kit's `success` and `warning` status tones. */
export type AlertVariant = "default" | "destructive" | "success" | "warning";

const VARIANT_ICON: Readonly<Record<AlertVariant, IconName>> = {
  default: "info",
  destructive: "circle-alert",
  success: "circle-check",
  warning: "triangle-alert",
};

const VARIANT_COLOR: Readonly<Record<AlertVariant, string>> = {
  default: "text-card-foreground",
  destructive: "text-danger-text",
  success: "text-success-text",
  warning: "text-warning-text",
};

/** shadcn/ui colors a destructive alert's description too (`text-destructive/90`; Paper & Ink: `text-danger-text/90`); the other tones keep it muted. */
const DESCRIPTION_COLOR: Readonly<Record<AlertVariant, string>> = {
  default: "text-muted-foreground",
  destructive: "text-danger-text/90",
  success: "text-muted-foreground",
  warning: "text-muted-foreground",
};

const AlertVariantContext = context<() => AlertVariant>(() => "default");

export interface AlertProps {
  variant?: AlertVariant;
  /** The leading Lucide icon (by default the variant's: `info`, `circle-alert`, `circle-check`, `triangle-alert`). */
  icon?: IconName;
  /** Announced as it appears (`role="alert"`): for a state that just changed, not a standing note. */
  live?: boolean;
  testID?: string;
  class?: string;
  /** An `AlertTitle` and an `AlertDescription`. */
  children?: JSX.Element;
}

/** shadcn/ui's Alert: a `card` box with a hairline, an icon of its tone, a title and a description. */
export function Alert(props: AlertProps) {
  const variant = () => props.variant ?? "default";
  return (
    <View
      testID={props.testID}
      role={props.live ? "alert" : undefined}
      class={cn("flex-row items-start gap-3 rounded-lg border border-border bg-card px-4 py-3", props.class)}
    >
      <Icon name={props.icon ?? VARIANT_ICON[variant()]} class={cn("mt-0.5", VARIANT_COLOR[variant()])} />
      <AlertVariantContext.Provider value={variant}>
        <View class="min-w-0 flex-1 gap-0.5">{props.children}</View>
      </AlertVariantContext.Provider>
    </View>
  );
}

/** The title, in the alert's tone (`text-card-foreground` for `default`). */
export function AlertTitle(props: { children: string }) {
  const variant = AlertVariantContext();
  return <Text class={cn("text-sm font-medium", VARIANT_COLOR[variant()])}>{props.children}</Text>;
}

export function AlertDescription(props: { children?: JSX.Element }) {
  const variant = AlertVariantContext();
  return <View class="gap-1">{() => renderContent(props.children, cn("text-sm", DESCRIPTION_COLOR[variant()]))}</View>;
}
