import { batch, cleanup, computed, signal, Text, View } from "nsh";
import { Button, Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DockArea, DockTabLabel, DropdownMenu, DropdownMenuItem, Icon, Tooltip, type DockAreaLayout, type DockAreaRef, type DockNode } from "../../ui";
import { WorkerTerminal } from "repo-harness-native";
import type { ConversationHost, OperatorConversationV1 } from "@rh/core/operator/conversation";
import type { CodeSelection } from "../../api/client";
import { t } from "../../i18n";
import type { ConversationController } from "./conversation-state";
import { PaneMark } from "../../components/PaneMark";
import { showCodeFailure } from "./code-failure";
import { endShell } from "./conversation-api";
import { HOST_NAME } from "./thread-list";
import { adopt, arrange, chosenTab, CodeDock, CodeShell, createDockCommands, frontOf, groups, type DockCommands, type OpenedShell } from "./code-dock";

// Layout is local to the workspace. Retain only thread IDs and the selection that the store
// already holds, never a grant or terminal address.
export type CodeLayouts = Map<string, {
  roster: string;
  layout: DockAreaLayout;
  /** The terminal that had the keyboard. */
  front: string | null;
  /** The jump this layout already answered. */
  selection: CodeSelection;
  /** The new shell this layout already showed. */
  opened: OpenedShell | null;
}>;

/** A terminal that Code can show: an agent, or a shell without one. */
interface Pane {
  readonly thread_id: string;
  readonly binding: string;
  readonly seat_ref: string | null;
  readonly issue: number | null;
  readonly host: ConversationHost | null;
  readonly finished?: true;
}

interface Props {
  readonly layouts: CodeLayouts;
  readonly chat: ConversationController;
  readonly selection: CodeSelection;
  readonly writable: boolean;
}

function views(page: OperatorConversationV1): Pane[] {
  const agents = [...page.workers, ...(page.orchestrator ? [page.orchestrator] : [])].filter(thread =>
    thread.seat_ref !== null && !(thread.availability.state === "unavailable" && thread.availability.reason === "session_unbound"));
  return [...agents, ...page.shells.map(shell => ({ ...shell, seat_ref: null, issue: null, host: null }))];
}

function requested(threads: readonly Pane[], selection: CodeSelection) {
  return threads.find(thread => selection.seatRef ? thread.seat_ref === selection.seatRef : thread.binding === selection.binding);
}

/** What a pane can do, at the end of its tab bar: the actions of its context menu, the zoom also as a button. */
function PaneTools(props: { readonly id: string; readonly controls: DockCommands; readonly zoomed: boolean }) {
  const actions = () => props.controls.actions(props.id);
  const zoom = () => actions().find(action => action.id === "zoom" && !action.disabled);
  return (
    <If when={props.controls.multiple}>
      <View class="ml-auto flex-row items-center gap-0.5 px-1">
        <If when={zoom()}>
          {action => <Tooltip content={action().label} placement="bottom">
            <Button testID={"code-zoom-" + props.id} variant="ghost" size="icon-xs" accessibilityLabel={action().label}
              onPress={() => void props.controls.invoke(props.id, "zoom")}>
              <Icon name={props.zoomed ? "minimize-2" : "maximize-2"} class="text-muted-foreground" />
            </Button>
          </Tooltip>}
        </If>
        <DropdownMenu align="end" trigger={
          <Button testID={"code-actions-" + props.id} variant="ghost" size="icon-xs" hasPopup accessibilityLabel={t("code.actions")}>
            <Icon name="ellipsis" class="text-muted-foreground" />
          </Button>
        }>
          <Each of={actions()} key={action => action.id}>
            {action => <DropdownMenuItem disabled={action().disabled}
              onSelect={() => void props.controls.invoke(props.id, action().id)}>{action().label}</DropdownMenuItem>}
          </Each>
        </DropdownMenu>
      </View>
    </If>
  );
}

function Dock(props: Props & { readonly threads: readonly Pane[] }) {
  const ids = props.threads.map(thread => thread.thread_id);
  const roster = JSON.stringify(ids);
  const project = props.selection.repositoryId;
  const saved = props.layouts.get(project);
  // A new roster or binding builds the panes again. Only a new jump moves the keyboard then.
  const selection = props.selection;
  const wanted = saved?.selection === selection ? undefined : requested(props.threads, selection)?.thread_id;
  const shell = CodeShell()?.() ?? null;
  const opened = shell !== null && saved?.opened !== shell && shell.repositoryId === project && ids.includes(shell.threadId) ? shell.threadId : null;
  const front = wanted ?? opened ?? (saved?.front && ids.includes(saved.front) ? saved.front : null);
  if (wanted) ids.unshift(...ids.splice(ids.indexOf(wanted), 1));
  const kept = wanted || !saved ? null : adopt(saved.layout, JSON.parse(saved.roster) as string[], ids, saved.front, front);
  const initial = kept ?? arrange(ids, "columns", front);
  const layout = signal(initial);
  const touched = signal<string | null>(front);
  const save = () => props.layouts.set(project, { roster, selection, layout: layout(), front: touched(), opened: opened ? shell : saved?.opened ?? null });
  const apply = (next: DockAreaLayout) => { layout.set(next); save(); };
  const touch = (id: string | null) => { touched.set(id); save(); };
  const active = signal<ReadonlySet<string>>(new Set());
  const find = (id: string) => props.threads.find(thread => thread.thread_id === id);
  const name = (id: string) => {
    const thread = find(id);
    if (!thread) return t("code.gone");
    if (thread.host === null) return t("code.shell", { number: props.threads.filter(pane => pane.host === null).indexOf(thread) + 1 });
    return id === props.chat.conversation()?.orchestrator?.thread_id
      ? t("code.orchestrator")
      : thread.issue === null ? t("conversation.worker.noIssue") : "#" + thread.issue;
  };
  const label = (id: string) => {
    const thread = find(id);
    return thread?.host ? name(id) + " · " + HOST_NAME[thread.host] : name(id);
  };
  const channel = CodeDock();
  const zoomed = signal<string | null>(null);
  // DockArea does not report a closed pane as inactive.
  const open = (id: string) => groups(layout().center).some(group => group.includes(id));
  const shown = (id: string) => open(id) && active().has(id) && (zoomed() === null || zoomed() === id);
  const focused = () => {
    const last = touched();
    return last !== null && shown(last) ? last : ids.find(shown) ?? null;
  };
  // Panes show and hide one event at a time. A pane that was asked for and is not up yet keeps the
  // keyboard to itself, so that no other pane takes it in between.
  const keyboard = () => touched() ?? focused();
  // Each request is a new number, so a press on the pane that had the keyboard last brings it back.
  const request = signal(1);
  const focus = (id: string) => batch(() => { touch(id); request.update(n => n + 1); });
  let dock: DockAreaRef;
  const endTarget=signal<{readonly id:string;readonly binding:string;readonly finished:boolean}|null>(null);
  let terminating=false, dockLive=true;
  const uncertain = new Map<string,OperatorConversationV1|null>();
  const confirmEnd=async()=>{
    const target=endTarget();
    if(!target||terminating||!dockLive)return;
    const current=props.chat.conversation();
    if(!props.writable||props.chat.stale()||current?.repository_id!==project||!current.shells.some(shell=>shell.thread_id===target.id&&shell.binding===target.binding)){
      endTarget.set(null);return;
    }
    terminating=true;endTarget.set(null);
    try{
      const result=await endShell({repository_id:project,binding:target.binding});
      if(result.state==="unknown")uncertain.set(target.binding,props.chat.conversation());
      else uncertain.delete(target.binding);
      if(dockLive&&result.state!=="done")showCodeFailure(result.state==="unknown"?"code.endShell.unknown":"code.endShell.failed",result.state==="refused"?result.refusal:null);
      // The existing conversation feed removes a terminal only after a real read.
    }finally{terminating=false;}
  };
  const controls = createDockCommands({
    ids, project, layout, apply, zoomed, dock: () => dock, writable: () => props.writable,
    visible: shown, focused, focus,
    tab: id => ({ id, name: name(id), label: label(id), host: find(id)?.host ?? null }),
    end: id => {
      const pane = find(id);
      return pane?.host === null && props.writable
        ? () => {
          if(terminating||endTarget()!==null)return;
          if(props.chat.stale()||(uncertain.has(pane.binding)&&uncertain.get(pane.binding)===props.chat.conversation())){
            showCodeFailure("code.endShell.unknown",null);return;
          }
          endTarget.set({id,binding:pane.binding,finished:pane.finished===true});
        }
        : null;
    },
    panelForSeat: seat => props.threads.find(thread => thread.seat_ref === seat)?.thread_id,
  });
  channel?.set(controls);
  cleanup(() => {
    dockLive=false;
    controls.dispose();
    channel?.update(current => current === controls ? null : current);
  });
  return (
    <View testID="code-dock" class="flex-1 min-h-0">
      <Dialog testID="code-end-terminal-confirm" open={endTarget()!==null} onOpenChange={open=>{if(!open)endTarget.set(null);}}>
        <DialogHeader>
          <DialogTitle>{t("code.endShell")}</DialogTitle>
          <DialogDescription>{t(endTarget()?.finished ? "code.endShell.dismiss" : "code.endShell.confirm")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button testID="code-end-terminal-cancel" size="sm" variant="outline" onPress={()=>endTarget.set(null)}>{t("code.endShell.cancel")}</Button>
          <Button testID="code-end-terminal-accept" size="sm" variant="destructive" onPress={()=>void confirmEnd()}>{t("code.endShell")}</Button>
        </DialogFooter>
      </Dialog>
      <DockArea
        ref={ref => { dock = ref; }}
        onZoomChange={event => zoomed.set(event.panel)}
        class="flex-1 min-h-0"
        layout={layout()}
        compact={false}
        single={controls.mode() === "tabs"}
        onLayoutChange={event => {
          const chosen = chosenTab(layout().center, event.layout.center);
          const before = ids.filter(open);
          const last = touched();
          apply(event.layout);
          // A tab dropped over the pane with the keyboard takes its place.
          const over = last === null ? null : frontOf(event.layout.center, last);
          if (chosen) focus(chosen);
          else if (over !== null && over !== last) focus(over);
          else if (before.some(id => !open(id))) batch(() => {
            if (last !== null && !open(last)) touch(null);
            request.update(n => n + 1);
          });
        }}
        onPanelActiveChange={event => active.update(previous => {
          const next = new Set(previous);
          if (event.active) next.add(event.panel);
          else next.delete(event.panel);
          return next;
        })}
        handleAccessibilityLabel={t("code.resize")}
        renderTab={tab => (
          <DockTabLabel testID={"code-pane-" + tab.panel} label={name(tab.panel)} active={tab.active}
            focused={tab.active && focused() === tab.panel}
            onReselect={() => focus(tab.panel)}
            onContextMenu={event => controls.menu(tab.panel, event.pagePosition)}>
            <If when={find(tab.panel)}>
              {thread => <PaneMark host={thread().host} />}
            </If>
          </DockTabLabel>
        )}
        renderToolbar={tab => <PaneTools id={tab.panel} controls={controls} zoomed={tab.zoomed} />}
        renderPanel={panel => (
          <If when={controls.visible(panel.id) ? find(panel.id) : null}>
            {(thread) => <View testID={"code-panel-" + thread().thread_id} class="flex-1 min-h-0 p-2"
              onFocusIn={() => touch(panel.id)}>
              <WorkerTerminal
                repositoryId={props.selection.repositoryId}
                threadId={thread().thread_id}
                binding={thread().binding}
                paneActions={controls.actions(panel.id)}
                onPaneAction={event => void controls.invoke(panel.id, event.id)}
                interactive={props.writable && !thread().finished}
                focusRequest={keyboard() === panel.id ? request() : 0}
                connecting={t("code.checking")}
                watching={thread().finished ? t("code.completedTool") : label(panel.id)}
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
  const missing = () => !!(props.selection.binding || props.selection.seatRef) && !requested(threads(), props.selection);
  const available = () => threads().length > 0 && !missing();
  // Never reuse a panel instance across a binding change, even for the same issue.
  const key = () => JSON.stringify([props.selection, props.writable, threads().map(t => [t.binding, t.finished === true])]);
  return (
    <View testID="code-area" class="flex-1 min-h-0">
      <If when={available()} else={
        <View class="flex-1 items-center justify-center gap-3">
          <Text class="text-sm text-muted-foreground">{t(props.chat.problem() ? `conversation.problem.${props.chat.problem()!.state}` :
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
