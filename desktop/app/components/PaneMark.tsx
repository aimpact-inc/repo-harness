import type { ConversationHost } from "@rh/core/operator/conversation";
import { HOST_NAME } from "../features/conversation/thread-list";
import { Icon } from "../ui";
import { WorkerTile } from "./WorkerTile";

/** What runs in a terminal of Code: the tile of its agent, or a terminal icon for a shell. */
export function PaneMark(props: { readonly host: ConversationHost | null }) {
  return (
    <If when={props.host} else={<Icon name="square-terminal" class="size-4 text-muted-foreground" />}>
      {(host) => <WorkerTile size="xs" family={host()} label={HOST_NAME[host()]} />}
    </If>
  );
}
