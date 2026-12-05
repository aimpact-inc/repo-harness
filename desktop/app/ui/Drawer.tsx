import { Scroll, Text, token, View, type JSX } from "nsh";
import { Button, Dialog } from "nsh/base";
import { FONT_DISPLAY } from "../theme/fonts";
import { Icon } from "./Icon";

export interface RhDrawerProps {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose: () => void;
  readonly children?: JSX.Element;
  readonly footer?: JSX.Element;
  readonly width?: number;
}

export function RhDrawer(props: RhDrawerProps) {
  const width = () => props.width ?? 520;
  return (
    <Dialog
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      accessibilityLabel={props.title}
      animation="fade"
      backdropClass="bg-contrast/35 items-end justify-center p-0"
      class="h-full bg-card border-l border-border shadow-lg flex-col"
      style={{ width: width(), maxWidth: "92%" }}
    >
      <View class="px-5 py-4 border-b border-border flex-row items-start justify-between gap-3">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text
            class="text-[16px] font-semibold text-strong"
            style={{ fontFamily: FONT_DISPLAY }}
          >
            {props.title}
          </Text>
          <If when={props.subtitle}>
            {(sub) => (
              <Text class="text-[12px] text-muted-foreground">{sub()}</Text>
            )}
          </If>
        </View>
        <Button
          testID="drawer-close"
          accessibilityLabel="Close drawer"
          onPress={props.onClose}
          class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
        >
          <Icon name="x" size={15} color={token("muted-foreground")} />
        </Button>
      </View>

      <Scroll class="flex-1" contentClass="p-5 gap-4">
        {props.children}
      </Scroll>

      <If when={props.footer}>
        {(foot) => (
          <View class="px-5 py-3.5 border-t border-border bg-recessed flex-row items-center justify-end gap-2">
            {foot()}
          </View>
        )}
      </If>
    </Dialog>
  );
}
