import { signal, Text, View } from "nsh";
import { Select as BaseSelect, type SelectItem } from "nsh/base";
import { Icon } from "./icon";
import { fieldFrame } from "./input";
import { trackOverlay } from "./overlay";
import { popupItem, popupSurface } from "./popup";
import { cn, motion, uiStrings } from "./utils";

export type SelectOption = SelectItem;

export interface SelectProps {
  /** The options; adjacent ones with the same `group` show under one label. */
  items: SelectItem[];
  value?: string | null;
  defaultValue?: string | null;
  placeholder?: string;
  /** `sm` is 32 pt tall (shadcn/ui's `SelectTrigger size="sm"`). */
  size?: "default" | "sm";
  disabled?: boolean;
  invalid?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  /** Layout only. */
  class?: string;
  onValueChange?: (value: string | null) => void;
}

/**
 * shadcn/ui's Select on `nsh/base`'s, which owns the popup (as wide as the trigger), typeahead and keys. Its options come
 * as `items`, not `SelectItem` children: `nsh/base` builds the list.
 */
export function Select(props: SelectProps) {
  const shown = signal(false);
  trackOverlay(() => shown());
  // An uncontrolled Select (no `value`) keeps its own choice, so the trigger shows what was picked last.
  const picked = signal<string | null>(props.defaultValue ?? null);
  const title = () => {
    const current = props.value !== undefined ? props.value : picked();
    return props.items.find((item) => item.value === current)?.title;
  };
  return (
    <BaseSelect
      items={props.items}
      value={props.value}
      defaultValue={props.defaultValue}
      placeholder={props.placeholder ?? uiStrings().select}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      offset={4}
      onChange={(e) => {
        if (props.value === undefined) picked.set(e.value);
        props.onValueChange?.(e.value);
      }}
      onOpenChange={(e) => shown.set(e.open)}
      trigger={
        // The trigger is the combobox screen readers and UI Automation see, so it carries the `testID` (its AutomationId
        // on Windows); on `nsh/base`'s `Select` the id would name a wrapper that is no element of its own.
        <View
          testID={props.testID}
          class={cn(
            props.size === "sm" ? "h-8" : "h-9",
            "flex-row items-center justify-between gap-2 px-3 dark:hover:bg-input/50",
            fieldFrame(props.invalid),
            props.class,
          )}
        >
          <Text class={cn("line-clamp-1 text-sm", title() ? "text-foreground" : "text-muted-foreground")}>
            {title() ?? props.placeholder ?? uiStrings().select}
          </Text>
          {/* Full `muted-foreground`: shadcn/ui's `opacity-50` leaves the chevron near 2.2:1, under a mark's 3:1. */}
          <Icon
            name="chevron-down"
            testID={props.testID === undefined ? undefined : `${props.testID}-chevron`}
            class="size-4 text-muted-foreground"
          />
        </View>
      }
      popupClass={cn(popupSurface, "p-1")}
      popupStartingClass={motion.popupHidden}
      popupEndingClass={motion.popupHidden}
      listClass="gap-0.5"
      groupClass="px-2 py-1.5 text-xs text-muted-foreground"
      itemClass={cn(popupItem, "text-sm text-popover-foreground")}
    />
  );
}
