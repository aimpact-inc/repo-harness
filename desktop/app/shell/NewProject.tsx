import { type Accessor } from "nsh";
import type { OperatorStore } from "../api/client";
import { NewProjectDialog } from "./NewProjectDialog";
import { createOpenRepository, OpenRepositoryDialog } from "./OpenRepository";

/** Creates a project with its PM and opens the conversation with it. */
export function NewProject(props: {
  readonly store: OperatorStore;
  readonly host: Accessor<{ readonly origin: string } | null>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const flow = createOpenRepository(props.store, props.host);
  return (
    <>
      <NewProjectDialog open={props.open} onOpenChange={props.onOpenChange} host={props.host} create={flow.create}
        onCreated={(id) => {
          props.store.setCode(null);
          props.store.openProjectPm(id);
        }} />
      <OpenRepositoryDialog flow={flow} />
    </>
  );
}
