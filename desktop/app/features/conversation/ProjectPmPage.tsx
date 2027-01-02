import { batch, cleanup, effect, type JSX, signal, View } from "nsh";
import type { ThreadPick } from "../../api/client";
import { readPanelWidth, writePanelWidth } from "../../components/panel-width";
import { t } from "../../i18n";
import { Badge, Button, Icon, ResizablePanel, ResizablePanelGroup, Tooltip } from "../../ui";
import type { WorkerRead } from "./ConversationWorkspace";
import { ProjectThreadsPane, projectThreads, type ProjectThreadsPaneProps } from "./ProjectThreadsPane";

const WIDTH_KEY = "repo-harness:pm-threads-width";
const THREADS_WIDTH = 340;
/** Under this width the threads lie over the conversation. */
const ROOM_FOR_BOTH = 760;

export interface ProjectPmPageProps {
  /** False while Code covers the page. A same-project Code view borrows the selected Worker read. */
  readonly shown: boolean;
  readonly codeRepositoryId: string | null;
  readonly onWorkerRead: (read: WorkerRead, active: boolean) => void;
  /** The conversation with the PM. The page gives it the button of the side panel. */
  readonly conversation: (toggle: JSX.Element) => JSX.Element;
  readonly threads: Omit<ProjectThreadsPaneProps, "pick" | "onPick" | "onClose">;
}

/** The PM of one project in the middle, and the threads that work for it in a side panel. Without a thread the conversation has the whole page. */
export function ProjectPmPage(props: ProjectPmPageProps) {
  const pick = signal<ThreadPick | null>(null);
  /** The reader's own choice. Null: the panel stands while there is a thread and room for it, and an opened thread stays. */
  const choice = signal<boolean | null>(null);
  const room = signal(0);
  const width = signal(THREADS_WIDTH);
  void readPanelWidth(WIDTH_KEY, THREADS_WIDTH).then((stored) => width.set(stored));
  const wide = () => room() >= ROOM_FOR_BOTH;
  const count = () => projectThreads(props.threads).length;
  const open = () => props.shown && (choice() ?? (pick() !== null || (wide() && count() > 0)));
  // Explicit selection alone owns a Worker read. Covering the same project with Code
  // preserves it; choosing another repo or folding the panel lets the shared owner close.
  const worker: WorkerRead = { repositoryId: props.threads.repositoryId, current: pick, pick: pick.set };
  effect(() => {
    if (!props.shown && props.codeRepositoryId !== worker.repositoryId) {
      // A different Code repository releases this lease. Returning to Bot keeps the project,
      // not an obsolete binding from its previous view; the user chooses a current Worker again.
      if (pick() !== null) pick.set(null);
      props.onWorkerRead(worker, false);
      return;
    }
    props.onWorkerRead(worker, pick() !== null && (open() || !props.shown));
  });
  cleanup(() => props.onWorkerRead(worker, false));
  const close = () => batch(() => { choice.set(false); pick.set(null); });
  const toggle = () => (
    <Tooltip content={t("conversation.workers.toggle")} placement="bottom">
      <Button testID="project-threads-toggle" variant="ghost" size={!open() && count() > 0 ? "sm" : "icon-sm"}
        accessibilityLabel={t("conversation.workers.toggle")} expanded={open()} onPress={() => open() ? close() : choice.set(true)}>
        <If when={!open() && count() > 0}><Badge variant="secondary">{String(count())}</Badge></If>
        <Icon name="panel-right" class="text-muted-foreground" />
      </Button>
    </Tooltip>
  );
  const threads = () => (
    <ProjectThreadsPane {...props.threads} pick={pick} onPick={pick.set} onClose={wide() ? undefined : close} />
  );
  return (
    <View testID="project-pm-page" class="relative min-h-0 flex-1 p-4" onLayout={({ bounds }) => room.set(bounds.size.width)}>
      <ResizablePanelGroup testID="project-pm-panes" class="min-h-0 flex-1" withHandle handleTestID="project-pm-resize"
        handleAccessibilityLabel={t("conversation.resize")}>
        <ResizablePanel minSize={400} class={`min-h-0 ${wide() && open() ? "pr-4" : ""}`}>
          <View class="mx-auto min-h-0 w-full max-w-3xl flex-1 gap-3">{props.conversation(toggle())}</View>
        </ResizablePanel>
        <ResizablePanel fixed visible={wide() && open()} size={width()} minSize={300} maxSize={720} class="min-h-0 pl-4"
          onResize={({ size }) => {
            width.set(size);
            writePanelWidth(WIDTH_KEY, size);
          }}>
          <If when={wide() && open()}>{threads()}</If>
        </ResizablePanel>
      </ResizablePanelGroup>
      <If when={room() > 0 && !wide() && open()}>
        <View class="absolute inset-y-0 right-0 min-h-0 w-96 border-l border-border bg-background p-4 shadow-lg">{threads()}</View>
      </If>
    </View>
  );
}
