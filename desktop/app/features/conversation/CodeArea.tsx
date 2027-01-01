import { computed, signal, Text, View } from "nsh";
import { Button, DockArea, type DockAreaLayout, type DockNode } from "../../ui";
import { WorkerTerminal } from "repo-harness-native";
import type { ConversationThreadV1, OperatorConversationV1 } from "@rh/core/operator/conversation";
import type { CodeSelection } from "../../api/client";
import { t } from "../../i18n";
import type { ConversationController } from "./conversation-state";
import { HOST_NAME } from "./thread-list";

type Arrangement = "tabs" | "columns" | "rows";

// Layout is local to the workspace. Retain only thread IDs, never a grant or terminal address.
export type CodeLayouts = Map<string, { roster: string; layout: DockAreaLayout }>;

interface Props {
  readonly layouts: CodeLayouts;
  readonly chat: ConversationController;
  readonly selection: CodeSelection;
  readonly writable: boolean;
}

function views(page: OperatorConversationV1): ConversationThreadV1[] {
  return [...page.workers, ...(page.orchestrator ? [page.orchestrator] : [])].filter(thread =>
    thread.seat_ref !== null && !(thread.availability.state === "unavailable" && thread.availability.reason === "session_unbound"));
}

function arrange(ids: string[], mode: Arrangement): DockAreaLayout {
  const tabs = (panels: string[]): DockNode => ({ type: "tabs", panels, activeIndex: 0 });
  if (ids.length < 2 || mode === "tabs") return { center: tabs(ids) };
  return { center: { type: "split", axis: mode === "rows" ? "vertical" : "horizontal",
    children: [tabs([ids[0]!]), tabs(ids.slice(1))] } };
}

// DockArea announces the panes one at a time. Derive initial focus from the
// complete tree so the order of the asynchronous attach replies cannot win.
function firstPanel(node: DockNode): string | undefined {
  if (node.type === "tabs") return node.panels[node.activeIndex ?? 0];
  for (const child of node.children) {
    const panel = firstPanel(child);
    if (panel) return panel;
  }
  return undefined;
}

function Dock(props: Props & { readonly threads: readonly ConversationThreadV1[] }) {
  const ids = props.threads.map(thread => thread.thread_id);
  const roster = JSON.stringify(ids);
  const project = props.selection.repositoryId;
  const saved = props.layouts.get(project);
  const wanted = props.threads.find(thread => thread.binding === props.selection.binding)?.thread_id;
  if (wanted) ids.unshift(...ids.splice(ids.indexOf(wanted), 1));
  const initial = !wanted && saved?.roster === roster ? saved.layout : arrange(ids, "columns");
  const layout = signal(initial);
  const apply = (next: DockAreaLayout) => {
    props.layouts.set(project, { roster, layout: next });
    layout.set(next);
  };
  const active = signal<ReadonlySet<string>>(new Set());
  const find = (id: string) => props.threads.find(thread => thread.thread_id === id);
  const label = (id: string) => {
    const thread = find(id);
    if (!thread) return t("code.gone");
    const name = id === props.chat.conversation()?.orchestrator?.thread_id
      ? t("code.orchestrator")
      : thread.issue === null ? t("conversation.worker.noIssue") : "#" + thread.issue;
    return name + " · " + HOST_NAME[thread.host];
  };
  return (
    <View testID="code-dock" class="flex-1 min-h-0 gap-2">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-xs text-muted-foreground">{t(props.writable ? "code.interactive" : "code.readOnly")}</Text>
        <Each of={["tabs", "columns", "rows"] as const} key={item => item}>
          {(item) => <Button testID={"code-" + item()} size="sm" variant="outline"
            disabled={ids.length < 2} onPress={() => apply(arrange(ids, item()))}>
            {t(`code.${item()}`)}
          </Button>}
        </Each>
      </View>
      <DockArea
        class="flex-1 min-h-0"
        layout={layout()}
        compact={false}
        onLayoutChange={event => apply(event.layout)}
        onPanelActiveChange={event => active.update(previous => {
          const next = new Set(previous);
          if (event.active) next.add(event.panel);
          else next.delete(event.panel);
          return next;
        })}
        handleAccessibilityLabel={t("code.resize")}
        renderTab={tab => <Text class={tab.active ? "text-sm font-semibold text-foreground" : "text-sm text-muted-foreground"}>
          {label(tab.panel)}
        </Text>}
        renderPanel={panel => (
          <If when={active().has(panel.id) ? find(panel.id) : null}>
            {(thread) => <View testID={"code-panel-" + thread().thread_id} class="flex-1 min-h-0">
              <WorkerTerminal
                repositoryId={props.selection.repositoryId}
                threadId={thread().thread_id}
                binding={thread().binding}
                interactive={props.writable}
                autofocus={panel.id === firstPanel(layout().center)}
                connecting={t("code.checking")}
                watching={label(panel.id)}
                ended={t("code.ended")}
              />
            </View>}
          </If>
        )}
      />
    </View>
  );
}

export function CodeArea(props: Props) {
  const threads = computed(() => {
    const page = props.chat.conversation();
    return page && page.repository_id === props.selection.repositoryId ? views(page) : [];
  });
  const missing = () => !!props.selection.binding && !threads().some(t => t.binding === props.selection.binding);
  const available = () => threads().length > 0 && !missing();
  // Never reuse a panel instance across a binding change, even for the same issue.
  const key = () => JSON.stringify([props.selection.repositoryId, props.writable, threads().map(t => t.binding)]);
  return (
    <View testID="code-area" class="flex-1 min-h-0">
      <If when={available()} else={
        <View class="flex-1 items-center justify-center gap-3">
          <Text class="text-sm text-muted-foreground">{t(props.chat.problem() ? "code.ended" :
            !props.chat.conversation() ? "code.checking" : missing() ? "code.gone" : "code.empty")}</Text>
          <If when={props.chat.problem() !== null}>
            <Button size="sm" onPress={props.chat.reconnect}>{t("code.retry")}</Button>
          </If>
        </View>
      }>
        <Each of={[key()]} key={id => id}>
          {() => <Dock {...props} threads={threads()} />}
        </Each>
      </If>
    </View>
  );
}
