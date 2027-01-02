import type { CodeSelection } from "../../api/client";
import { CodeArea, type CodeLayouts } from "./CodeArea";
import { createConversation } from "./conversation-state";

/** Code's explicit open owns the existing native observation lease; Bot owns no Code state. */
export function CodeWorkspace(props: {
  readonly selection: CodeSelection;
  readonly layouts: CodeLayouts;
  readonly writable: boolean;
}) {
  const chat = createConversation(() => props.selection.repositoryId, { current: () => null, pick: () => {} });
  return <CodeArea layouts={props.layouts} chat={chat} selection={props.selection} writable={props.writable} />;
}
