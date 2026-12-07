import { cleanup, context, effect, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { AlertDialog as BaseAlertDialog, type AlertDialogOptions as BaseAlertDialogOptions } from "nsh/base";
import { Button } from "./button";
import { Icon } from "./icon";
import { ModalLayer } from "./modal";
import { trackOverlay } from "./overlay";
import { cn, renderContent, uiStrings } from "./utils";

interface DialogState {
  setTitle: (title: string) => void;
  setDescription: (description: string | undefined) => void;
}

const DialogContext = context<DialogState>({ setTitle: () => {}, setDescription: () => {} });

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `alertdialog` for a dialog that asks before something happens. */
  role?: "dialog" | "alertdialog";
  /** Escape, the close button and (unless `closeOnBackdropPress` is false) the backdrop close it only while true. */
  dismissible?: boolean;
  /** A form keeps its edits: a press on the backdrop does not close it. Default true. */
  closeOnBackdropPress?: boolean;
  /** shadcn/ui's `showCloseButton`: the ✕ at the top right. Default true. */
  showCloseButton?: boolean;
  /** The control to focus once it opens (else its close button). */
  initialFocusRef?: () => ViewRef | undefined;
  /** Gives the focus back to the opener after it closes. */
  onReturnFocus?: () => void;
  testID?: string;
  /** Size and padding (`max-w-lg p-6` by default; a form sheet: `w-140 h-170 p-0 gap-0`). */
  class?: string;
  /** A `DialogHeader` (its `DialogTitle` names the dialog for screen readers), the body, a `DialogFooter`. */
  children?: JSX.Element;
}

/**
 * shadcn/ui's Dialog on the kit's `ModalLayer` (`nsh/base`'s modal `Dialog`, which owns the focus trap, Escape and screen
 * readers, under the kit's own backdrop). The root is also the content panel (shadcn/ui's `DialogContent`). Open it from
 * state; there is no `DialogTrigger`.
 */
export function Dialog(props: DialogProps) {
  const title = signal("");
  const description = signal<string | undefined>(undefined);
  let closeButton: ViewRef | undefined;
  let wasOpen = false;
  trackOverlay(() => props.open);
  cleanup(() => {
    closeButton = undefined;
  });
  effect(() => {
    const open = props.open;
    if (wasOpen && !open) untracked(() => props.onReturnFocus?.());
    wasOpen = open;
  });
  const dismissible = () => props.dismissible ?? true;
  const close = () => {
    if (dismissible()) props.onOpenChange(false);
  };
  return (
    <DialogContext.Provider value={{ setTitle: (next) => title.set(next), setDescription: (next) => description.set(next) }}>
      <ModalLayer
        testID={props.testID}
        open={props.open}
        role={props.role}
        closeOnEscape={dismissible()}
        accessibilityLabel={title()}
        accessibilityDescription={description()}
        class="items-center justify-center"
        onOpen={() => {
          // Also blurs any previously focused background input on Windows, so Escape reaches the dialog.
          (props.initialFocusRef?.() ?? closeButton)?.focus();
        }}
        onDismiss={close}
        onBackdropPress={() => {
          if (props.closeOnBackdropPress ?? true) close();
        }}
      >
        <View class={cn("w-full max-w-lg max-h-full gap-4 rounded-lg border border-border bg-background p-6 shadow-lg", props.class)}>
          {/* The ✕ comes first in the focus order, before the content, and sits over its top right corner. */}
          <If when={props.showCloseButton ?? true}>
            <View class="absolute right-3 top-3 z-10">
              <Button
                testID={props.testID === undefined ? undefined : `${props.testID}-close`}
                variant="ghost"
                size="icon-sm"
                disabled={!dismissible()}
                accessibilityLabel={uiStrings().close}
                ref={(node) => {
                  closeButton = node;
                }}
                onPress={close}
              >
                <Icon name="x" class="text-muted-foreground" />
              </Button>
            </View>
          </If>
          {props.children}
        </View>
      </ModalLayer>
    </DialogContext.Provider>
  );
}

export function DialogHeader(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-2 pr-8", props.class)}>{props.children}</View>;
}

/** The dialog's title; it also names the dialog for screen readers. */
export function DialogTitle(props: { children: string }) {
  const dialog = DialogContext();
  effect(() => dialog.setTitle(props.children));
  return (
    <Text role="header" accessibilityLevel={2} class="text-lg font-semibold leading-snug text-foreground">
      {props.children}
    </Text>
  );
}

export function DialogDescription(props: { children: string }) {
  const dialog = DialogContext();
  effect(() => dialog.setDescription(props.children));
  return <Text class="text-sm text-muted-foreground">{props.children}</Text>;
}

/** The actions, at the end: the cancel first, the commit last. */
export function DialogFooter(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("flex-row items-center justify-end gap-2", props.class)}>{props.children}</View>;
}

/** A dialog's body text: `text-sm`, muted. */
export function DialogBody(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("gap-3", props.class)}>{() => renderContent(props.children, "text-sm text-muted-foreground")}</View>;
}

/**
 * shadcn/ui's AlertDialog as `nsh/base` gives it: the platform's own alert (a sheet on the Mac, a task dialog on
 * Windows), asked and answered in one call. Resolves with the pressed action's id.
 */
/** The options of `showAlertDialog`: its title, description and actions. */
export type AlertDialogOptions = BaseAlertDialogOptions;

export function showAlertDialog(options: AlertDialogOptions) {
  return BaseAlertDialog.show(options);
}
