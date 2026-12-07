import { cleanup, Text, View, type JSX, type ViewRef } from "nsh";
import { Button } from "./button";
import { Icon } from "./icon";
import { ModalLayer } from "./modal";
import { trackOverlay } from "./overlay";
import { cn, uiStrings } from "./utils";

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "right" | "left" | "bottom" | "top";
  /** What screen readers call it: its title. */
  accessibilityLabel: string;
  testID?: string;
  /** Width (`w-80` on the sides by default). */
  class?: string;
  /** A `SheetHeader`, the body, a `SheetFooter`. */
  children?: JSX.Element;
}

/** Where the panel sits in the layer, and the border on its inner edge. */
const SIDES = {
  right: { layer: "flex-row justify-end", panel: "h-full w-80 border-l" },
  left: { layer: "flex-row justify-start", panel: "h-full w-80 border-r" },
  bottom: { layer: "justify-end", panel: "w-full border-t" },
  top: { layer: "justify-start", panel: "w-full border-b" },
} as const;

/**
 * shadcn/ui's Sheet: a `background` panel at an edge, `shadow-lg`, a ✕ at the top right, on the kit's `ModalLayer` (its
 * backdrop is hidden from screen readers, which `nsh/base`'s `Sheet` backdrop is not). Its ✕ takes the focus as it
 * opens; Escape and a press on the backdrop close it.
 */
export function Sheet(props: SheetProps) {
  trackOverlay(() => props.open);
  const side = () => SIDES[props.side ?? "right"];
  const close = () => props.onOpenChange(false);
  let closeButton: ViewRef | undefined;
  cleanup(() => {
    closeButton = undefined;
  });
  return (
    <ModalLayer
      testID={props.testID}
      open={props.open}
      closeOnEscape
      accessibilityLabel={props.accessibilityLabel}
      class={side().layer}
      onOpen={() => closeButton?.focus()}
      onDismiss={close}
      onBackdropPress={close}
    >
      <View class={cn("gap-4 border-border bg-background shadow-lg", side().panel, props.class)}>
        {/* The ✕ comes first in the focus order, before the content, and sits over its top right corner. */}
        <View class="absolute right-3 top-3 z-10">
          <Button
            testID={props.testID === undefined ? undefined : `${props.testID}-close`}
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={uiStrings().close}
            ref={(node) => {
              closeButton = node;
            }}
            onPress={close}
          >
            <Icon name="x" class="text-muted-foreground" />
          </Button>
        </View>
        {props.children}
      </View>
    </ModalLayer>
  );
}

export function SheetHeader(props: { children?: JSX.Element }) {
  return <View class="gap-1.5 p-4 pr-12">{props.children}</View>;
}

export function SheetTitle(props: { children: string }) {
  return (
    <Text role="header" accessibilityLevel={2} class="text-base font-semibold text-foreground">
      {props.children}
    </Text>
  );
}

export function SheetDescription(props: { children: string }) {
  return <Text class="text-sm text-muted-foreground">{props.children}</Text>;
}

/** The body between header and footer, filling the panel. */
export function SheetContent(props: { class?: string; children?: JSX.Element }) {
  return <View class={cn("flex-1 gap-3 px-4", props.class)}>{props.children}</View>;
}

export function SheetFooter(props: { children?: JSX.Element }) {
  return <View class="gap-2 p-4">{props.children}</View>;
}
