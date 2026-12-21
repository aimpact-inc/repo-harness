import { Text, View, type JSX } from "nsh";
import { Command as BaseCommand, type CommandEntry, type CommandItem } from "nsh/base";
import { Icon } from "nsh-design";

export type { CommandItem };

export interface CommandProps {
  /** The query matches an item's `label` and `keywords`. `checked` marks the item in effect. */
  items: readonly CommandItem[];
  /** The placeholder and the screen reader name of the search field. */
  search: string;
  /** What screen readers call the list. */
  accessibilityLabel: string;
  /** The words shown when no item matches. */
  empty: string;
  /** The item that is highlighted and scrolled into view when the list opens. */
  initialItem?: string | null;
  testID?: string;
  /** Escape with an empty query. */
  onCancel?: () => void;
  onSelect: (id: string) => void;
  /** The row's content: made once for each item, so read a value that changes in a closure. */
  renderItem: (entry: CommandEntry) => JSX.Element;
}

/** shadcn/ui's Command on `nsh/base`'s: a search field over a list that scrolls, for use in a popover or a dialog. */
export function Command(props: CommandProps) {
  return (
    <BaseCommand
      testID={props.testID}
      ref={(command) => {
        const id = props.initialItem;
        if (command && id) command.highlight(id);
      }}
      items={[...props.items]}
      placeholder={props.search}
      searchAccessibilityLabel={props.search}
      accessibilityLabel={props.accessibilityLabel}
      autoFocus
      onCancel={() => props.onCancel?.()}
      onSelect={(e) => props.onSelect(e.id)}
      searchPrefix={<Icon name="search" class="text-muted-foreground" />}
      searchBarClass="flex-row items-center gap-2 border-b border-border px-2"
      searchClass="h-9 flex-1 text-sm text-foreground placeholder:text-placeholder"
      listClass="mt-1 max-h-88"
      itemClass="flex-row items-center gap-2 rounded-md px-2 py-2 hover:bg-accent/30 focus:bg-accent/50"
      empty={<Text class="px-2 py-4 text-sm text-muted-foreground">{props.empty}</Text>}
      renderItem={(entry) => (
        <View class="flex-1 flex-row items-center gap-2">
          {props.renderItem(entry)}
          <View class="w-4 items-center">
            <If when={entry.checked}>
              <Icon name="check" class="text-foreground" />
            </If>
          </View>
        </View>
      )}
    />
  );
}
