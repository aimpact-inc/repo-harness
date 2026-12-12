import "../../contracts/shims/runtime-polyfills";
import * as dagre from "@dagrejs/dagre";
import { computed, signal, untracked, View, type Point } from "nsh";
import { DevText, Icon, Workflow, Whiteboard, type Connection, type StickyNote, type WorkflowNode } from "dev-ui";
import type { BoardItemV1, BoardV1 } from "@rh/core/board/board-contract";
import { t } from "../../i18n";
import { Tabs, TabsList, TabsTrigger } from "../../ui";
import { itemStage, type BoardStage } from "./board-api";

const stageStyle = {
  building: { state: "working", icon: "code-xml", color: "sky" },
  verifying: { state: "waiting", icon: "flask-conical", color: "lemon" },
  ready: { state: "completed", icon: "circle-check", color: "mint" },
  closed: { state: "queued", icon: "archive", color: "lilac" },
} as const satisfies Record<BoardStage, { state: WorkflowNode["state"]; icon: WorkflowNode["icon"]; color: StickyNote["color"] }>;

/** Only show blockers that resolve to another task in this filtered repository. */
export function taskEdges(items: readonly Pick<BoardItemV1, "number" | "blocked_by">[], repository: string): Connection[] {
  const visible = new Set(items.map(item => item.number));
  return items.flatMap(item => item.blocked_by
    .filter(b => (!b.repository || b.repository === repository) && visible.has(b.number) && b.number !== item.number)
    .map(b => ({ from: String(b.number), to: String(item.number) })));
}

function layout(ids: readonly string[], edges: readonly Connection[]) {
  const linked = new Set(edges.flatMap(edge => [edge.from, edge.to]));
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: "LR", nodesep: 40, ranksep: 88 });
  for (const id of linked) graph.setNode(id, { width: 192, height: 144 });
  for (const edge of edges) graph.setEdge(edge.from, edge.to, {});
  if (linked.size) dagre.layout(graph);
  // Independent tasks form a grid below the graph. They imply no dependency order.
  const top = linked.size ? (graph.graph().height ?? 0) + 40 : 0;
  const columns = Math.ceil(Math.sqrt((ids.length - linked.size) * 1.5));
  let index = 0;
  return ids.map(id => {
    if (linked.has(id)) {
      const node = graph.node(id);
      return { x: node.x - 96, y: node.y - 72 };
    }
    const i = index++;
    return { x: i % columns * 232, y: top + Math.floor(i / columns) * 176 };
  });
}

const mapViews = [
  { mode: "list", icon: "list", label: "board.office.layout.list" },
  { mode: "workflow", icon: "workflow", label: "board.map.workflow" },
  { mode: "whiteboard", icon: "layers", label: "board.map.whiteboard" },
] as const;
export type TaskMapMode = (typeof mapViews)[number]["mode"];

export function TaskMapTabs(props: { mode: TaskMapMode; onChange: (mode: TaskMapMode) => void }) {
  return (
    <Tabs
      value={props.mode}
      onValueChange={(value) => {
        const selected = mapViews.find((item) => item.mode === value);
        if (selected) props.onChange(selected.mode);
      }}
    >
      <TabsList accessibilityLabel={t("board.map.label")}>
        <Each of={mapViews} key={(item) => item.mode}>
          {(item) => {
            const color = () => props.mode === item().mode ? "text-foreground" : "text-muted-foreground";
            return (
              <TabsTrigger testID={"map-" + item().mode} value={item().mode} accessibilityLabel={t(item().label)}>
                <Icon name={item().icon} size={16} class={color()} />
                <DevText class={`text-sm font-medium ${color()}`}>{t(item().label)}</DevText>
              </TabsTrigger>
            );
          }}
        </Each>
      </TabsList>
    </Tabs>
  );
}

export function TaskMap(props: {
  mode: Exclude<TaskMapMode, "list">;
  board: BoardV1;
  items: readonly BoardItemV1[];
  selected: number | null;
  onOpen: (issue: number) => void;
}) {
  const subject = () => JSON.stringify([props.board.repository, props.board.parent.repository, props.board.parent.number]);
  const positions = signal<{ subject: string; byId: Record<string, Point> }>({ subject: "", byId: {} });
  const saved = (): Record<string, Point> => positions().subject === subject() ? positions().byId : {};
  const edges = computed(() => taskEdges(props.items, props.board.repository));
  const ids = () => props.items.map(item => String(item.number));
  const graphKey = computed(() => JSON.stringify([subject(), ids(), edges()]));
  // Board polling also updates titles and statuses. Only a changed graph needs a new layout.
  const places = computed(() => {
    graphKey();
    return untracked(() => layout(ids(), edges()));
  });
  const nodes = computed(() => props.items.map((item, index) => {
    const id = String(item.number);
    const stage = itemStage(props.board, item);
    return {
      id,
      title: item.title,
      caption: `#${id} · ${t(`board.stage.${stage}`)}`,
      stage,
      ...places()[index]!,
    };
  }));
  const labels = () => ({ zoomIn: t("board.map.zoomIn"), zoomOut: t("board.map.zoomOut"), fit: t("board.map.fit") });
  const selected = () => props.selected === null ? undefined : String(props.selected);
  function open(id: string) {
    const item = props.items.find(candidate => String(candidate.number) === id);
    if (item) props.onOpen(item.number);
  }
  return (
    <View class="h-96 overflow-hidden rounded-lg border border-border">
      <If when={props.mode === "workflow"} else={
        <Whiteboard testID="task-notes" labels={labels()} selected={selected()} onSelect={open}
          fitKey={graphKey()} nodes={nodes().map(node => ({ ...node, color: stageStyle[node.stage].color, ...saved()[node.id] }))} edges={edges()}
          onMove={(id, point) => positions.set({ subject: subject(), byId: { ...saved(), [id]: point } })} />
      }>
        <Workflow testID="task-flow" labels={labels()} selected={selected()} onSelect={open}
          fitKey={graphKey()} edges={edges()} nodes={nodes().map(node => {
            const { state, icon } = stageStyle[node.stage];
            return { ...node, state, icon };
          })} />
      </If>
    </View>
  );
}
