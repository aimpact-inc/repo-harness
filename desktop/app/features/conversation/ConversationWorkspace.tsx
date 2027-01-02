import { cleanup, type Accessor } from "nsh";
import type { CodeSelection } from "../../api/client";
import { CodeArea, type CodeLayouts } from "./CodeArea";
import { createConversation, type ConversationController, type OpenThread } from "./conversation-state";

export interface WorkerRead extends OpenThread {
  readonly repositoryId: string;
}
export interface ProjectReader {
  readonly repositoryId: string;
  readonly chat: ConversationController;
}

/** One explicit repository read owner for both the selected Worker and Code. Views borrow it. */
export function ConversationWorkspace(props: {
  readonly repositoryId: string;
  readonly worker: Accessor<WorkerRead | null>;
  readonly code: CodeSelection | null;
  readonly layouts: CodeLayouts;
  readonly writable: boolean;
  readonly onReader: (reader: ProjectReader, active: boolean) => void;
}) {
  const repositoryId = props.repositoryId;
  const worker = () => {
    const current = props.worker();
    return current?.repositoryId === repositoryId ? current : null;
  };
  const chat = createConversation(() => repositoryId, {
    current: () => worker()?.current() ?? null,
    pick: next => worker()?.pick(next),
  });
  const reader = { repositoryId, chat };
  props.onReader(reader, true);
  cleanup(() => props.onReader(reader, false));

  // Anchor a generic Code-mode action to the observed worker when one is selected. Do not
  // re-resolve a later read to a different process under the same action.
  let incoming: CodeSelection | null = null;
  let anchored: CodeSelection | null = null;
  let pendingSeat: string | null = null;
  const selection = () => {
    const next = props.code;
    const selected = worker()?.current();
    if (next !== incoming) {
      incoming = next;
      pendingSeat = null;
      anchored = next?.repositoryId === repositoryId ? next : null;
      if (anchored?.binding === null && !anchored.seatRef && selected) {
        if (selected.thread_id !== null) {
          anchored = { ...anchored, binding: selected.binding };
        } else {
          // The user selected this seat before its first read arrived. Never choose the
          // first unrelated dock pane while that exact selection is still pending.
          pendingSeat = selected.seat_ref;
          anchored = { ...anchored, seatRef: pendingSeat };
        }
      }
    }
    // The first successful Worker observation pins the actual binding once. A later
    // process at the same seat must not become the target of this Code action.
    if (pendingSeat !== null && anchored && selected?.thread_id != null && selected.seat_ref === pendingSeat) {
      anchored = { repositoryId, binding: selected.binding };
      pendingSeat = null;
    }
    return anchored;
  };
  return (
    <If when={selection()}>
      {current => <CodeArea layouts={props.layouts} chat={chat} selection={current()} writable={props.writable} />}
    </If>
  );
}
