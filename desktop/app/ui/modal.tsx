import { computed, View, type JSX } from "nsh";
import { Dialog as BaseDialog } from "nsh/base";
import { cn, dialogAnimation } from "./utils";

export interface ModalLayerProps {
  open: boolean;
  testID?: string;
  role?: "dialog" | "alertdialog";
  /** Names the dialog for screen readers: its title. */
  accessibilityLabel: string;
  accessibilityDescription?: string;
  /** Escape closes it while true. */
  closeOnEscape: boolean;
  /** Escape (or the platform's back) closed it, while `closeOnEscape`: set `open` to false. */
  onDismiss: () => void;
  /** A press on the backdrop, the pointer's only. */
  onBackdropPress?: () => void;
  /** It finished appearing. */
  onOpen?: () => void;
  /** Lays the panel out in the layer: centered for a `Dialog`, at an edge for a `Sheet`. */
  class: string;
  /** The panel. */
  children?: JSX.Element;
}

/**
 * The modal layer under the kit's `Dialog` and `Sheet`: `nsh/base`'s `Dialog`, which owns the focus trap, Escape and the
 * dialog's role and name for screen readers, with its popup filling the layer and holding the backdrop and the panel.
 *
 * The backdrop is the kit's own. `nsh/base` draws its `backdropClass` part (and `Sheet`'s backdrop) as a pressable view
 * with no name, which Windows UI Automation exposes as an unnamed, keyboard-focusable Button over the whole window,
 * where Narrator's scan lands (byok-sdk#2516, Windows 150 % run). This one is hidden from screen readers and is no Tab stop, so its
 * press is the pointer's only. The layer fades in and out as one (none under reduced motion).
 */
export function ModalLayer(props: ModalLayerProps) {
  // `nsh/base`'s dialog makes its layer again each time its `open` reads anew, so it reads one that changes only when
  // the value does: an `open` derived from changing state (a detail panel's tab) keeps the sheet and its focus.
  const open = computed(() => props.open);
  return (
    <BaseDialog
      testID={props.testID}
      open={open()}
      role={props.role ?? "dialog"}
      animation={dialogAnimation()}
      closeOnEscape={props.closeOnEscape}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityDescription={props.accessibilityDescription}
      class={cn("absolute inset-0", props.class)}
      onOpen={props.onOpen}
      onCancel={() => {
        if (props.closeOnEscape) props.onDismiss();
      }}
    >
      <View
        testID={props.testID === undefined ? undefined : `${props.testID}-backdrop`}
        accessibilityElementsHidden
        focusable={false}
        class="absolute inset-0 bg-black/50"
        onPress={() => props.onBackdropPress?.()}
      />
      {props.children}
    </BaseDialog>
  );
}
