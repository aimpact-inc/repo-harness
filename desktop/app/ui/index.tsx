import { openUrl, Text, View, token, type JSX } from "nsh";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  Popover,
  Radio,
  RadioGroup,
  Select,
  Switch,
  Tab,
  Tabs,
  Tooltip,
  type DialogChangeReason,
  type SelectItem,
} from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { CopyButton } from "./CopyButton";
import { FONT_DISPLAY, FONT_MONO } from "../theme/fonts";
import { TYPE, toneColors, type SemanticTone } from "../theme/tokens";

export type { SemanticTone };
export { Icon, type IconName };
export { Mascot, type MascotName, type MascotProps } from "./Mascot";
export { RhDrawer, type RhDrawerProps } from "./Drawer";
export { CopyButton, type CopyButtonProps } from "./CopyButton";

export type RhButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
export type RhButtonSize = "sm" | "md" | "lg";

export interface RhButtonProps {
  readonly variant?: RhButtonVariant;
  readonly size?: RhButtonSize;
  readonly label?: string;
  readonly icon?: IconName;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly selected?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly class?: string;
  readonly children?: JSX.Element;
  readonly onPress?: () => void;
}

// Design system Button: sm 32 / md 40 / lg 48, radius-md (sm uses radius-sm), Space Grotesk 600.
const BUTTON_SIZE_CLASS: Readonly<Record<RhButtonSize, string>> = {
  sm: "h-8 px-3 gap-1.5 rounded-sm",
  md: "h-10 px-4 gap-2 rounded-md",
  lg: "h-12 px-5 gap-2 rounded-md",
};

const BUTTON_TEXT_SIZE: Readonly<Record<RhButtonSize, number>> = {
  sm: 13,
  md: 14,
  lg: TYPE.heading,
};

// `outline` is the design system's secondary button; both render the same.
const BUTTON_VARIANT_CLASS: Readonly<Record<RhButtonVariant, string>> = {
  primary: "bg-primary hover:bg-primary-hover border border-primary shadow-sm",
  secondary: "bg-card hover:bg-fill-hover border border-input",
  outline: "bg-card hover:bg-fill-hover border border-input",
  ghost: "bg-transparent hover:bg-fill-hover border border-transparent",
  danger: "bg-destructive hover:bg-destructive/90 border border-destructive",
};

const BUTTON_TEXT_CLASS: Readonly<Record<RhButtonVariant, string>> = {
  primary: "text-primary-foreground font-semibold",
  secondary: "text-strong font-semibold",
  outline: "text-strong font-semibold",
  ghost: "text-foreground font-semibold",
  danger: "text-destructive-foreground font-semibold",
};

const BUTTON_ICON_TOKEN: Readonly<
  Record<RhButtonVariant, "primary-foreground" | "strong" | "foreground" | "destructive-foreground">
> = {
  primary: "primary-foreground",
  secondary: "strong",
  outline: "strong",
  ghost: "foreground",
  danger: "destructive-foreground",
};

export function RhButton(props: RhButtonProps) {
  const variant = () => props.variant ?? "outline";
  const size = () => props.size ?? "sm";
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      busy={props.busy}
      selected={props.selected}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`flex-row items-center justify-center transition-colors disabled:opacity-50 ${BUTTON_SIZE_CLASS[size()]} ${BUTTON_VARIANT_CLASS[variant()]} ${props.class ?? ""}`}
    >
      <If when={props.icon}>
        {(iconName) => (
          <Icon name={iconName()} size={size() === "sm" ? 14 : 16} color={token(BUTTON_ICON_TOKEN[variant()])} />
        )}
      </If>
      <If when={props.label !== undefined}>
        <Text
          class={BUTTON_TEXT_CLASS[variant()]}
          style={{ fontFamily: FONT_DISPLAY, fontSize: BUTTON_TEXT_SIZE[size()] }}
        >
          {props.label}
        </Text>
      </If>
      {props.children}
    </Button>
  );
}

export interface RhInputProps {
  readonly value?: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
  readonly mono?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly class?: string;
  readonly onChangeText?: (text: string) => void;
  readonly onSubmitEditing?: () => void;
}

export function RhInput(props: RhInputProps) {
  return (
    <Input
      testID={props.testID}
      value={props.value}
      defaultValue={props.defaultValue}
      placeholder={props.placeholder}
      disabled={props.disabled}
      multiline={props.multiline}
      accessibilityLabel={props.accessibilityLabel}
      onChange={props.onChangeText ? (e) => props.onChangeText!(e.value) : undefined}
      onSubmit={props.onSubmitEditing ? () => props.onSubmitEditing!() : undefined}
      class={`rounded-md border border-input bg-control px-3 py-2 text-[14px] text-strong focus:border-ring ${props.mono ? "font-mono" : ""} ${props.class ?? ""}`}
    />
  );
}

export interface RhSelectProps {
  readonly items: readonly SelectItem[];
  readonly value?: string | null;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly searchable?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly class?: string;
  readonly onChange?: (value: string | null) => void;
}

export function RhSelect(props: RhSelectProps) {
  return (
    <Select
      testID={props.testID}
      items={[...props.items]}
      value={props.value}
      placeholder={props.placeholder}
      disabled={props.disabled}
      searchable={props.searchable}
      accessibilityLabel={props.accessibilityLabel}
      onChange={props.onChange ? (e) => props.onChange!(e.value) : undefined}
      class={`rounded-md border border-input bg-control px-3 h-9 flex-row items-center justify-between text-[14px] text-strong ${props.class ?? ""}`}
      popupClass="rounded-lg border border-border bg-popover p-1 shadow-lg"
      itemClass="rounded-sm px-2.5 py-2 text-[14px] text-popover-foreground focus:bg-fill-hover selected:bg-accent selected:text-strong"
    />
  );
}

export interface RhTabOption<T extends string = string> {
  readonly id: T;
  readonly label: string;
}

export interface RhTabsProps<T extends string = string> {
  readonly items: readonly RhTabOption<T>[];
  readonly selected: T;
  readonly onSelect: (id: T) => void;
  readonly accessibilityLabel?: string;
  readonly class?: string;
}

export function RhTabs<T extends string>(props: RhTabsProps<T>) {
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      indicatorClass="inset-y-[3px] rounded-sm bg-accent"
      class={`flex-row items-center gap-0.5 self-start rounded-md border border-border bg-card p-[3px] ${props.class ?? ""}`}
    >
      <Each of={props.items} key={(item) => item.id}>
        {(item) => (
          <Tab
            selected={props.selected === item().id}
            onPress={() => props.onSelect(item().id)}
            class="h-[26px] px-3 rounded-sm z-10 justify-center hover:bg-fill-hover"
          >
            <Text
              class={
                props.selected === item().id
                  ? "text-[13px] font-medium text-strong"
                  : "text-[13px] text-muted-foreground"
              }
            >
              {item().label}
            </Text>
          </Tab>
        )}
      </Each>
    </Tabs>
  );
}

export interface RhSwitchProps {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly label?: string;
  readonly accessibilityLabel?: string;
  readonly onChange: (checked: boolean) => void;
}

export function RhSwitch(props: RhSwitchProps) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={(e) => props.onChange(e.checked)}
      class="flex-row items-center gap-2"
      trackClass="w-9 h-5 rounded-full bg-input checked:bg-primary p-0.5 justify-center transition-colors"
      thumbClass="w-4 h-4 rounded-full bg-card shadow-sm checked:translate-x-4 transition-transform"
    >
      <If when={props.label !== undefined}>
        <Text class="text-[14px] text-foreground">{props.label}</Text>
      </If>
    </Switch>
  );
}

export interface RhBadgeProps {
  readonly label: string;
  readonly tone?: SemanticTone;
  readonly mono?: boolean;
  readonly class?: string;
}

export function RhBadge(props: RhBadgeProps) {
  const tone = () => props.tone ?? "neutral";
  return (
    <View
      class={`h-[22px] px-2 rounded-full self-start justify-center ${props.class ?? ""}`}
      style={{ backgroundColor: toneColors(tone()).bg }}
    >
      <Text
        class="font-medium tracking-[0.02em]"
        style={{
          color: toneColors(tone()).fg,
          fontFamily: props.mono ? FONT_MONO : undefined,
          fontSize: props.mono ? TYPE.badge : TYPE.caption,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export interface RhStatusDotProps {
  readonly tone: SemanticTone;
  readonly size?: number;
}

/** Design system StatusBadge: 8pt dot; unknown / not configured is a hollow subtle ring, never a solid grey. */
export function RhStatusDot(props: RhStatusDotProps) {
  const size = () => props.size ?? 8;
  return (
    <View
      style={{
        width: size(),
        height: size(),
        borderRadius: size() / 2,
        backgroundColor: props.tone === "unknown" ? undefined : dotColor(props.tone),
        borderWidth: props.tone === "unknown" ? 1.5 : 0,
        borderColor: props.tone === "unknown" ? token("muted-foreground") : undefined,
        flexShrink: 0,
      }}
    />
  );
}

function dotColor(tone: SemanticTone): string {
  switch (tone) {
    case "accent":
      return token("rh-accent");
    case "info":
      return token("info");
    case "ok":
      return token("success");
    case "warning":
      return token("warning");
    case "danger":
      return token("destructive");
    case "codex":
      return token("agent-codex");
    case "claude":
      return token("agent-claude");
    default:
      return token("muted-foreground");
  }
}

export interface RhCardProps {
  readonly testID?: string;
  readonly class?: string;
  readonly children?: JSX.Element;
}

export function RhCard(props: RhCardProps) {
  return (
    <View testID={props.testID} class={`rounded-lg border border-border bg-card p-5 ${props.class ?? ""}`}>
      {props.children}
    </View>
  );
}

export interface RhSectionHeaderProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly right?: JSX.Element;
}

export function RhSectionHeader(props: RhSectionHeaderProps) {
  return (
    <View class="flex-row items-center justify-between gap-3">
      <View class="flex-1 gap-0.5">
        <Text
          role="header"
          class="font-semibold text-strong"
          style={{ fontFamily: FONT_DISPLAY, fontSize: TYPE.heading }}
        >
          {props.title}
        </Text>
        <If when={props.subtitle}>
          {(sub) => <Text class="text-[13px] text-muted-foreground">{sub()}</Text>}
        </If>
      </View>
      {props.right}
    </View>
  );
}

export interface RhKeyValueProps {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export function RhKeyValue(props: RhKeyValueProps) {
  return (
    <View class="flex-row items-baseline justify-between gap-4 py-2 border-b border-hairline">
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
      <Text
        class="text-[13px] text-strong shrink"
        style={props.mono ? { fontFamily: FONT_MONO } : undefined}
      >
        {props.value}
      </Text>
    </View>
  );
}

export interface RhErrorBannerProps {
  readonly title: string;
  readonly detail?: string | null;
  readonly tone?: SemanticTone;
  readonly action?: JSX.Element;
}

export function RhErrorBanner(props: RhErrorBannerProps) {
  const tone = () => props.tone ?? "danger";
  return (
    <View
      class="flex-row items-center justify-between gap-3 rounded-lg px-4 py-3"
      style={{ backgroundColor: toneColors(tone()).bg }}
    >
      <View class="flex-row items-start gap-3 flex-1">
        <View class="pt-1.5">
          <RhStatusDot tone={tone()} />
        </View>
        <View class="flex-1 gap-0.5">
          <Text class="text-[14px] font-medium" style={{ color: toneColors(tone()).fg }}>
            {props.title}
          </Text>
          <If when={props.detail}>
            {(detail) => <Text class="text-[13px] text-foreground">{detail()}</Text>}
          </If>
        </View>
      </View>
      {props.action}
    </View>
  );
}

export interface RhEmptyStateProps {
  readonly title: string;
  readonly body?: string;
  readonly icon?: IconName;
  readonly action?: JSX.Element;
}

export function RhEmptyState(props: RhEmptyStateProps) {
  return (
    <View class="items-center justify-center rounded-xl border border-border bg-card px-8 py-10 gap-2">
      <View class="w-10 h-10 rounded-full bg-recessed items-center justify-center mb-1">
        <Icon name={props.icon ?? "board"} size={20} color={token("muted-foreground")} />
      </View>
      <Text
        class="font-semibold text-strong text-center"
        style={{ fontFamily: FONT_DISPLAY, fontSize: TYPE.title }}
      >
        {props.title}
      </Text>
      <If when={props.body}>
        {(body) => (
          <Text class="text-[14px] text-muted-foreground text-center max-w-[520px]">{body()}</Text>
        )}
      </If>
      {props.action}
    </View>
  );
}

export interface RhDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly onOpenChange?: (event: { open: boolean; reason: DialogChangeReason }) => void;
  readonly children?: JSX.Element;
}

export function RhDialog(props: RhDialogProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      accessibilityLabel={props.title}
      backdropClass="bg-contrast/40 items-center justify-center p-6"
      class="w-full max-w-lg rounded-xl border border-border bg-card p-6 gap-4 shadow-lg"
    >
      <Text
        role="header"
        class="font-semibold text-strong"
        style={{ fontFamily: FONT_DISPLAY, fontSize: TYPE.title }}
      >
        {props.title}
      </Text>
      {props.children}
    </Dialog>
  );
}

export interface RhPopoverProps {
  readonly open?: boolean | null;
  readonly onOpenChange?: (open: boolean) => void;
  readonly trigger: JSX.Element;
  readonly children?: JSX.Element;
}

export function RhPopover(props: RhPopoverProps) {
  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange ? (e) => props.onOpenChange!(e.open) : undefined}
      trigger={props.trigger}
      popupClass="rounded-lg border border-border bg-popover p-2 shadow-lg"
    >
      {props.children}
    </Popover>
  );
}

export function RhTooltip(label: string) {
  return (
    <Tooltip class="rounded-sm bg-contrast px-2 py-1">
      <Text class="text-[11px] text-contrast-foreground">{label}</Text>
    </Tooltip>
  );
}

export function RhSpinner(props: { readonly label?: string }) {
  return (
    <View class="flex-row items-center gap-2">
      <Icon name="refresh" size={14} color={token("primary")} />
      <If when={props.label}>
        {(lbl) => <Text class="text-[13px] text-muted-foreground">{lbl()}</Text>}
      </If>
    </View>
  );
}

export interface RhCheckboxProps {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly label?: string;
  readonly testID?: string;
  readonly onChange: (checked: boolean) => void;
}

export function RhCheckbox(props: RhCheckboxProps) {
  return (
    <Checkbox
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={(e) => props.onChange(e.checked)}
      class="flex-row items-center gap-2 disabled:opacity-50"
      indicatorClass="w-4 h-4 rounded-xs border border-input bg-control checked:bg-primary checked:border-primary items-center justify-center shrink-0"
      indicator={
        <If when={props.checked}>
          <Icon name="check" size={11} color={token("primary-foreground")} />
        </If>
      }
    >
      <If when={props.label}>
        {(lbl) => <Text class="text-[14px] text-foreground">{lbl()}</Text>}
      </If>
    </Checkbox>
  );
}

export interface RhRadioOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export function RhRadioGroup<T extends string>(props: {
  readonly options: readonly RhRadioOption<T>[];
  readonly value: T;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly onChange: (value: T) => void;
}) {
  return (
    <RadioGroup
      axis="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row flex-wrap items-center gap-4"
    >
      <Each of={props.options} key={(opt) => opt.value}>
        {(opt) => (
          <Radio
            checked={props.value === opt().value}
            disabled={props.disabled || opt().disabled}
            accessibilityLabel={opt().label}
            onChange={(e) => {
              if (e.checked) props.onChange(opt().value);
            }}
            class="flex-row items-center gap-2 disabled:opacity-50"
          >
            <View
              class={`w-4 h-4 rounded-full border items-center justify-center ${
                props.value === opt().value
                  ? "border-primary bg-control"
                  : "border-input bg-control"
              }`}
            >
              <If when={props.value === opt().value}>
                <View class="w-2 h-2 rounded-full bg-primary" />
              </If>
            </View>
            <Text class="text-[14px] text-foreground">{opt().label}</Text>
          </Radio>
        )}
      </Each>
    </RadioGroup>
  );
}

export function CommandLine(props: {
  readonly command: string;
  readonly copyLabel?: string;
  readonly class?: string;
}) {
  return (
    <View
      class={`flex-row items-center justify-between gap-2 min-h-10 rounded-lg border border-input bg-recessed pl-3 pr-1 py-1 ${props.class ?? ""}`}
    >
      <View class="flex-row items-baseline gap-2 flex-1 min-w-0">
        <Text class="text-placeholder" style={{ fontFamily: FONT_MONO, fontSize: TYPE.code }}>
          $
        </Text>
        <Text class="text-strong flex-1 min-w-0" style={{ fontFamily: FONT_MONO, fontSize: TYPE.code }}>
          {props.command}
        </Text>
      </View>
      <CopyButton value={props.command} label={props.copyLabel} variant="ghost" />
    </View>
  );
}

export function ExternalLink(props: {
  readonly href: string;
  readonly label: string;
  readonly testID?: string;
}) {
  return (
    <Button
      testID={props.testID}
      role="link"
      accessibilityLabel={props.label}
      onPress={() => {
        void openUrl(props.href).catch(() => {});
      }}
      class="flex-row items-center gap-1.5 self-start py-0.5 hover:opacity-80"
    >
      <Text class="text-[14px] font-medium" style={{ color: token("link") }}>
        {props.label}
      </Text>
      <Icon name="external-link" size={12} color={token("link")} />
    </Button>
  );
}
