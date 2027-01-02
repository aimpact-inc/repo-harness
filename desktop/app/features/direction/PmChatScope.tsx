import { effect, signal, type Accessor, type JSX } from "nsh";
import { createPmChat, pmChatPorts, type PmChat, type PmChatPorts } from "./pm-chat-api";

export interface ProjectPmConversation {
  readonly chat: PmChat;
  readonly repositoryId:string;
  readonly origin:string;
  readonly revision: Accessor<number>;
}

interface ScopeProps {
  readonly origin: string;
  readonly repositoryId: string;
  readonly ports?: (origin: string, repositoryId: string) => PmChatPorts;
  readonly render: (conversation: ProjectPmConversation) => JSX.Element;
}

function ProjectPmOwner(props: ScopeProps & { readonly scopeKey: string }) {
  const revision = signal(0);
  const chat = createPmChat(props.scopeKey, (props.ports ?? pmChatPorts)(props.origin, props.repositoryId), () => revision.update(n => n + 1), props.repositoryId, props.origin);
  effect(() => chat.start());
  const repositoryId=props.repositoryId, origin=props.origin;
  return props.render({ chat, revision, repositoryId, origin });
}

/** The selected project owns one logical PM read loop; views are consumers, never Session owners. */
export function ProjectPmScope(props: ScopeProps) {
  const scope = () => ({ origin: props.origin, repositoryId: props.repositoryId });
  const key = (value: ReturnType<typeof scope>) => JSON.stringify([value.origin, value.repositoryId]);
  return (
    <Each of={[scope()]} key={key}>
      {(own) => <ProjectPmOwner scopeKey={key(own())} origin={own().origin} repositoryId={own().repositoryId} ports={props.ports} render={props.render} />}
    </Each>
  );
}
