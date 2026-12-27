import { Text } from "nsh";
import { CollapsibleTrigger } from "nsh-design/native";

export interface SidebarGroupTriggerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly children: string;
}

/**
 * The heading of a group that closes, as a full sidebar row. The kit's `heading` trigger is as wide as its words, so a
 * long name runs out of the sidebar; here it ends in an ellipsis before the chevron.
 */
export function SidebarGroupTrigger(props: SidebarGroupTriggerProps) {
  return (
    <CollapsibleTrigger
      testID={props.testID}
      class="h-8 min-w-0 flex-1 self-stretch rounded-md px-2 hover:bg-sidebar-accent"
      look="heading"
      open={props.open}
      accessibilityLabel={props.accessibilityLabel ?? props.children}
      onOpenChange={(event) => props.onOpenChange(event.open)}
    >
      <Text class="min-w-0 shrink line-clamp-1 text-xs font-medium text-muted-foreground">{props.children}</Text>
    </CollapsibleTrigger>
  );
}
