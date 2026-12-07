import { Text, View, type JSX } from "nsh";
import { cn, renderContent } from "./utils";

/** shadcn/ui's Empty: a centered state with media, a title, a description and the next action. */
export function Empty(props: { testID?: string; class?: string; children?: JSX.Element }) {
  return (
    <View
      testID={props.testID}
      class={cn("min-w-0 items-center justify-center gap-6 rounded-lg border border-dashed border-border p-6", props.class)}
    >
      {props.children}
    </View>
  );
}

export function EmptyHeader(props: { children?: JSX.Element }) {
  return <View class="max-w-sm items-center gap-2">{props.children}</View>;
}

/** `icon` puts a Lucide icon in a muted 40 pt tile. */
export function EmptyMedia(props: { variant?: "default" | "icon"; children?: JSX.Element }) {
  return (
    <View
      class={cn("mb-2 items-center justify-center", props.variant === "icon" && "size-10 rounded-lg bg-muted")}
    >
      {props.children}
    </View>
  );
}

export function EmptyTitle(props: { children: string }) {
  return <Text class="text-center text-lg font-medium text-foreground">{props.children}</Text>;
}

export function EmptyDescription(props: { children?: JSX.Element }) {
  return <View class="items-center">{() => renderContent(props.children, "text-center text-sm text-muted-foreground")}</View>;
}

export function EmptyContent(props: { children?: JSX.Element }) {
  return <View class="w-full max-w-sm min-w-0 items-center gap-4">{props.children}</View>;
}
