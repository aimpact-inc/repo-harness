import { Text, View } from "nsh";

/** shadcn/ui's Kbd: a key or shortcut (`⌘K`, `Ctrl+Shift+K`), in a muted keycap. */
export function Kbd(props: { children: string; testID?: string }) {
  return (
    <View testID={props.testID} class="h-5 min-w-5 shrink-0 flex-row items-center justify-center self-start rounded-sm bg-muted px-1">
      <Text class="text-xs font-medium text-muted-foreground">{props.children}</Text>
    </View>
  );
}
