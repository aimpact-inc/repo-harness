import { Diagram, type Connection, type DiagramNode } from "dev-ui";
import { cleanup, computed, signal, Text, View, type JSX } from "nsh";
import { t } from "../../i18n";
import { Button, cn, popupSurface } from "../../ui";
import type { MapMarkTone } from "./architecture-map-layers";
import type { PlacedScene, Room, SceneBox, SceneRoute } from "./architecture-scene";

export interface SceneLegendEntry {
  readonly key: string;
  readonly text: string;
  readonly swatch: "box" | "line" | "dashed" | "undeclared" | "external" | "success" | "error" | "info" | "text" | "added" | "removed" | "renamed" | "inside";
  readonly sampleText?: string;
}

export interface SceneMark {
  readonly tone: MapMarkTone | "info" | "warning";
  readonly label: string;
}

/** How one box of a scene looks. `selectable` boxes take a press and sit above the routes. */
export interface SceneBoxVisual {
  readonly role: "card" | "group" | "member" | "label" | "process" | "lifeline" | "fragment" | "terminal" | "sequence-frame" | "sequence-fragment" | "sequence-terminal";
  readonly selectable?: boolean;
  readonly title: string;
  /** Explicit text lines from the shared sequence layout. */
  readonly lines?: readonly string[];
  readonly detail?: string | null;
  readonly mark?: SceneMark | null;
  /** The working tree's mark, beside the mark of the active layer. */
  readonly worktree?: SceneMark | null;
  /** The direction of a neighbour or of an undeclared import. */
  readonly glyph?: string | null;
  readonly tone?: "success" | "error" | "info" | "change" | null;
  readonly dashed?: boolean;
  readonly dimmed?: boolean;
}

interface SceneNode extends DiagramNode {
  readonly visual: SceneBoxVisual;
}

/** The least zoom of the first view, as on the direction board. A map that needs less opens from its top left corner. */
const READABLE_ZOOM = 0.72;

/** What `Diagram` keeps free around a scene that it fits: the insets and the zoom bar. */
const FRAMING: Room = { width: 48, height: 96 };
/** The room changes in steps, so that a small change of the window moves no box. */
const ROOM_STEP = 40;
/** How long the window keeps its size before the boxes move, in ms. */
const ROOM_DELAY = 200;

const MARK_CLASS: Readonly<Record<SceneMark["tone"], string>> = {
  change: "bg-rh-accent-tint text-brand-text",
  danger: "bg-danger-tint text-danger-text",
  success: "bg-success-tint text-success-text",
  muted: "bg-recessed text-muted-foreground",
  info: "bg-info-tint text-info-text",
  warning: "bg-warning-tint text-warning-text",
};

const ROUTE_TONE: Readonly<Record<string, Connection["tone"]>> = {
  undeclared: "destructive",
  removed: "destructive",
  error: "destructive",
  "message-danger": "destructive",
  "message-change": "warning",
  "worktree-error": "destructive",
  "worktree-warning": "warning",
  added: "success",
  success: "success",
};

function boxClass(visual: SceneBoxVisual, selected: boolean): string {
  if (selected) return "border-2 border-primary bg-card";
  const { role, tone } = visual;
  const fill = role === "group" || role === "process" ? "bg-recessed" : role === "terminal" ? "bg-card" : null;
  if (tone === "success") return cn("border border-success", fill ?? "bg-success-tint");
  if (tone === "error") return cn("border border-destructive", fill ?? "bg-danger-tint");
  if (tone === "info") return cn("border border-info", fill ?? "bg-info-tint");
  if (tone === "change") return cn("border border-rh-accent", fill ?? "bg-card");
  return cn("border border-border", fill ?? "bg-card");
}

function MarkChip(props: { readonly mark: SceneMark }) {
  return (
    <Text class={cn("rounded-sm px-1.5 font-mono text-xs font-semibold tabular-nums", MARK_CLASS[props.mark.tone])}>
      {props.mark.label}
    </Text>
  );
}

function SceneBoxView(props: { readonly visual: SceneBoxVisual; readonly selected: boolean }) {
  if (props.visual.role === "sequence-frame") return <View class="flex-1 rounded-sm border border-muted-foreground" />;
  if (props.visual.role === "sequence-fragment" || props.visual.role === "sequence-terminal") {
    const band = props.visual.role === "sequence-fragment";
    return (
      <View class={cn("flex-1 justify-center px-2.5", band ? "border-b border-dashed" : "rounded-sm border bg-card",
        props.visual.tone === "success" ? "border-success" : "border-destructive",
        band && (props.visual.tone === "success" ? "bg-success-tint" : "bg-danger-tint"))}>
        <Each of={(props.visual.lines ?? [props.visual.title]).map((line, index) => ({ line, index }))} key={row => String(row.index)}>
          {(row) => <Text class="text-xs font-semibold text-strong line-clamp-1">{row().line}</Text>}
        </Each>
      </View>
    );
  }
  const plain = () => props.visual.role === "label" || props.visual.role === "lifeline";
  return (
    <If
      when={!plain()}
      else={
        <If when={props.visual.role === "label"} else={<View class="flex-1 bg-inactive" />}>
          <View class="flex-1 justify-center px-1">
            <Text class="text-xs font-semibold text-muted-foreground line-clamp-1">{props.visual.title}</Text>
          </View>
        </If>
      }
    >
      <View
        class={cn(
          "flex-1",
          // A member is one line of its box.
          props.visual.role === "member" ? "justify-center rounded-sm px-2" : "gap-0.5 rounded-md px-2.5 py-1.5",
          props.visual.dashed && "border-dashed",
          props.visual.dimmed && "opacity-40",
          boxClass(props.visual, props.selected),
        )}
      >
        <View class="flex-row items-center gap-1.5">
          <Text class="flex-1 text-xs font-semibold text-strong line-clamp-1">{props.visual.title}</Text>
          <If when={props.visual.glyph}>
            {(glyph) => <Text class="text-xs font-semibold text-brand-text">{glyph()}</Text>}
          </If>
          <If when={props.visual.worktree}>{(mark) => <MarkChip mark={mark()} />}</If>
          <If when={props.visual.mark}>{(mark) => <MarkChip mark={mark()} />}</If>
        </View>
        <If when={props.visual.detail}>
          {(detail) => <Text class="font-mono text-xs text-muted-foreground line-clamp-1">{detail()}</Text>}
        </If>
      </View>
    </If>
  );
}

const SWATCH_CLASS: Readonly<Record<Exclude<SceneLegendEntry["swatch"], "text">, string>> = {
  box: "h-2.5 w-3.5 rounded-xs border border-border bg-recessed",
  line: "h-0.5 w-4 bg-muted-foreground",
  dashed: "h-0.5 w-4 border-b border-dashed border-muted-foreground",
  undeclared: "h-0.5 w-4 bg-destructive",
  external: "h-2.5 w-3.5 rounded-xs border border-dashed border-border bg-card",
  success: "h-2.5 w-3.5 rounded-xs border border-success bg-success-tint",
  error: "h-2.5 w-3.5 rounded-xs border border-destructive bg-danger-tint",
  info: "h-2.5 w-3.5 rounded-xs border border-info bg-info-tint",
  added: "size-2.5 rounded-xs bg-success",
  removed: "size-2.5 rounded-xs bg-destructive",
  renamed: "size-2.5 rounded-xs bg-warning",
  inside: "size-2.5 rounded-xs bg-info",
};

function Legend(props: { readonly entries: readonly SceneLegendEntry[] }) {
  const open = signal(false);
  return (
    <View class="absolute bottom-3 left-3 items-start gap-1.5">
      <If when={open()}>
        <View testID="arch-canvas-legend" accessibilityLabel={t("architecture.map.legend")} class={cn("max-w-sm gap-1 px-2.5 py-2", popupSurface)}>
          <Each of={props.entries} key={(entry) => entry.key}>
            {(entry) => (
              <View class="flex-row items-center gap-2">
                <If
                  when={entry().swatch === "text"}
                  else={<View class={SWATCH_CLASS[entry().swatch as Exclude<SceneLegendEntry["swatch"], "text">]} />}
                >
                  <Text class="font-mono text-xs text-muted-foreground">{entry().sampleText ?? ""}</Text>
                </If>
                <Text class="shrink text-xs text-foreground">{entry().text}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <Button testID="arch-legend-toggle" size="sm" variant="outline" expanded={open()} onPress={() => open.update((value) => !value)}>
        {t("architecture.map.legend")}
      </Button>
    </View>
  );
}

/** Draws one placed scene: the layout owns every position, this component owns how it looks. */
export function ArchitectureDiagram(props: {
  /** The view opens again when this key changes. */
  readonly sceneKey: string;
  readonly label: string;
  readonly scene: PlacedScene;
  readonly view: (box: SceneBox) => SceneBoxVisual;
  readonly selected: string | null;
  /** The box whose routes light up, when it is not the selected one. */
  readonly emphasis?: string | null;
  /** The routes that take a press. Without it, no route does. */
  readonly routeSelectable?: (route: SceneRoute) => boolean;
  readonly onSelect: (id: string | null) => void;
  readonly legend: readonly SceneLegendEntry[];
  /** Controls at the top right of the canvas. */
  readonly actions?: JSX.Element;
  /** The controls have a row above the canvas, for a scene with boxes in its top right corner. */
  readonly actionRow?: boolean;
  /** Takes the room that the canvas has for a scene, for a layout that fills it. */
  readonly onRoom?: (room: Room) => void;
}) {
  let room: Room | undefined;
  // The scene waits for its room, so that no other one shows first.
  const ready = signal(false);
  let waiting: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(waiting));
  const measured = (canvas: Room) => {
    if (!props.onRoom || !canvas.width || !canvas.height) return;
    const step = (size: number, free: number) => Math.max(ROOM_STEP, Math.floor((size - free) / ROOM_STEP) * ROOM_STEP);
    const next = { width: step(canvas.width, FRAMING.width), height: step(canvas.height, FRAMING.height) };
    clearTimeout(waiting);
    if (room?.width === next.width && room.height === next.height) return;
    const give = () => {
      room = next;
      props.onRoom?.(next);
      ready.set(true);
    };
    if (room === undefined) give();
    else waiting = setTimeout(give, ROOM_DELAY);
  };
  const nodes = computed(() =>
    props.scene.boxes.map((box): SceneNode => {
      const visual = props.view(box);
      return {
        id: box.id,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        title: visual.title,
        caption: [visual.glyph, visual.worktree?.label, visual.mark?.label, visual.detail].filter(Boolean).join(", "),
        selectable: visual.selectable === true,
        visual,
      };
    }),
  );
  const edges = computed(() => {
    const lit = props.emphasis ?? props.selected;
    const labels = new Map(props.scene.labels.map((label) => [label.route, label]));
    return props.scene.routes.map((route): Connection => {
      const active = lit !== null && (route.id === lit || route.source === lit || route.target === lit);
      const { start, end } = route.arrows;
      return {
        id: props.routeSelectable?.(route) ? route.id : undefined,
        from: route.source,
        to: route.target,
        points: route.points,
        width: route.width,
        dashed: route.dashed,
        tone: ROUTE_TONE[route.kind],
        arrows: start ? (end ? "both" : "start") : end ? "end" : "none",
        label: labels.get(route.id),
        active,
        // A selection never fades a violation of the working tree.
        dimmed: props.selected !== null && !active && !route.kind.startsWith("worktree-"),
      };
    });
  });

  return (
    <View
      testID="arch-canvas-region"
      accessibilityLabel={props.label}
      class="relative min-h-96 flex-1 overflow-hidden rounded-md border border-border"
    >
      <If when={props.actionRow && props.actions}>
        {(actions) => <View class="flex-row justify-end gap-1.5 border-b border-border p-2">{actions()}</View>}
      </If>
      <View class="flex-1" onLayout={({ bounds }) => measured(bounds.size)}>
        <If when={!props.onRoom || ready()}>
          <Diagram
            testID="arch-canvas"
            nodes={nodes()}
            edges={edges()}
            selected={props.selected ?? undefined}
            onSelect={props.onSelect}
            onSelectEdge={props.routeSelectable ? props.onSelect : undefined}
            onSurfacePress={() => props.onSelect(null)}
            // A scene of another size opens again, so it fills the canvas.
            fitKey={`${props.sceneKey}:${props.scene.extent.width}x${props.scene.extent.height}`}
            readableZoom={READABLE_ZOOM}
            wheel="pan"
            labels={{
              zoomIn: t("architecture.map.zoomIn"),
              zoomOut: t("architecture.map.zoomOut"),
              fit: t("architecture.map.fitLabel"),
            }}
            renderNode={(node, { selected }) => <SceneBoxView visual={node().visual} selected={selected()} />}
          />
        </If>
      </View>
      <If when={!props.actionRow && props.actions}>
        {(actions) => <View class="absolute top-3 right-3 flex-row gap-1.5">{actions()}</View>}
      </If>
      <If when={props.legend.length > 0}>
        <Legend entries={props.legend} />
      </If>
    </View>
  );
}
