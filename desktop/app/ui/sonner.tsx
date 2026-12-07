import { Overlay, Text, View } from "nsh";
import { Toast as BaseToast, ToastStack as BaseToastStack, type ToastTransitionStatus } from "nsh/base";
import { Button } from "./button";
import { Icon, type IconName } from "./icon";
import { cn, motion, uiStrings } from "./utils";

/** A toast's kind (sonner's `toast.success` / `toast.info` / `toast.warning` / `toast.error`). */
export type ToastType = "info" | "success" | "warning" | "error";

export interface ToastData {
  id: string;
  type: ToastType;
  /** Text, or a function reading it, so a language change follows. */
  title: string | (() => string);
  description?: string | (() => string);
  status?: ToastTransitionStatus;
}

/** Shows a toast (sonner's `toast(...)`): its kind, title and description. */
export type ToastNotify = (type: ToastType, title: ToastData["title"], description?: ToastData["description"]) => void;

const TYPE_ICON: Readonly<Record<ToastType, IconName>> = {
  info: "info",
  success: "circle-check",
  warning: "triangle-alert",
  error: "circle-x",
};

const TYPE_COLOR: Readonly<Record<ToastType, string>> = {
  info: "text-foreground",
  success: "text-success-text",
  warning: "text-warning-text",
  error: "text-danger-text",
};

const read = (copy: ToastData["description"]) => (typeof copy === "function" ? copy() : copy);

/** One toast, as sonner draws it in shadcn/ui: the popover surface, an icon of its kind, its text and a close button. */
export function Toast(props: { toast: ToastData; onDismiss: (id: string) => void }) {
  const title = () => read(props.toast.title)!;
  const description = () => read(props.toast.description);
  return (
    <BaseToast
      accessibilityLabel={title()}
      transitionStatus={props.toast.status ?? "present"}
      class={cn("w-90 flex-row items-start gap-3 rounded-lg border border-border bg-popover p-4 shadow-lg", motion.popup)}
      startingClass={motion.popupHidden}
      endingClass={motion.popupHidden}
      swipingClass="transition-none"
      onDismissRequest={() => props.onDismiss(props.toast.id)}
    >
      <Icon name={TYPE_ICON[props.toast.type]} class={cn("mt-0.5", TYPE_COLOR[props.toast.type])} />
      <View class="min-w-0 flex-1 gap-1">
        <Text class="text-sm font-medium text-popover-foreground">{title()}</Text>
        <If when={Boolean(description())}>
          <Text class="text-sm text-muted-foreground">{description()}</Text>
        </If>
      </View>
      <Button
        variant="ghost"
        size="icon-xs"
        accessibilityLabel={uiStrings().dismiss(title())}
        onPress={() => props.onDismiss(props.toast.id)}
      >
        <Icon name="x" class="text-muted-foreground" />
      </Button>
    </BaseToast>
  );
}

export interface ToasterProps {
  toasts: ToastData[];
  onDismiss: (id: string) => void;
  onClearAll: () => void;
  onExpandedChange?: (expanded: boolean) => void;
}

/** shadcn/ui's Toaster (sonner): the stack of toasts at the bottom right, on `nsh/base`'s `ToastStack`. */
export function Toaster(props: ToasterProps) {
  return (
    <If when={props.toasts.length > 0}>
      <Overlay testID="toast-overlay" class="bottom-0 left-0 right-0 items-end p-4" style={{ pointerEvents: "box-none" }}>
        <BaseToastStack
          testID="toast-stack"
          placement="bottomRight"
          closeOnEscape={false}
          class="w-90 gap-2"
          style={{ pointerEvents: "auto" }}
          onCancel={props.onClearAll}
          onExpandedChange={(e) => props.onExpandedChange?.(e.expanded)}
        >
          <Each of={props.toasts} key={(item) => item.id}>
            {(item) => <Toast toast={item()} onDismiss={props.onDismiss} />}
          </Each>
        </BaseToastStack>
      </Overlay>
    </If>
  );
}
