import { Canvas, Path2D, signal, Text, View, type CanvasRenderingContext2D } from "nsh";
import { t } from "../../i18n";
import { architectureCanvasPalette } from "../../theme/architecture-palette";
import { FONT_MONO, FONT_SANS } from "../../theme/fonts";
import { Button, Icon, popupSurface } from "../../ui";
import { contentBox, firstViewport, type SceneViewport } from "./ArchitectureMapParts";
import type { MapMark } from "./architecture-map-layers";
import { routePath, type Point, type PlacedScene, type SceneBox, type SceneRoute } from "./architecture-scene";

export interface SceneLegendEntry {
  readonly key: string;
  readonly text: string;
  readonly swatch: "line" | "dashed" | "undeclared" | "external" | "writer" | "reader" | "point" | "success" | "error" | "box" | "text" | "added" | "removed" | "renamed" | "inside";
  readonly sampleText?: string;
}

export interface SceneBoxSlot {
  readonly value: string | null;
  readonly active: boolean;
  readonly tone: "danger" | "info" | null;
}

export interface SceneBoxVisual {
  readonly role:
    | "domain"
    | "module"
    | "external"
    | "layer"
    | "label"
    | "header"
    | "process"
    | "lifeline"
    | "fragment"
    | "terminal"
    | "topology-box"
    | "topology-namespace"
    | "topology-mount"
    | "topology-member"
    | "history-node"
    | "history-group";
  readonly selection: string | null;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly badge?: string | null;
  readonly mark?: MapMark | null;
  readonly slots?: readonly SceneBoxSlot[];
  readonly tone?: "danger" | "change" | "info" | "ok" | "neutral" | "muted" | "writer" | "reader" | "point" | "success" | "error" | null;
  readonly directionBadge?: string | null;
  readonly undeclaredBadge?: string | null;
  readonly diffMark?: "+" | "−" | "~" | "•" | null;
  readonly renamedFrom?: string | null;
  readonly dashed?: boolean;
  readonly dimmed?: boolean;
  readonly deprecated?: boolean;
}

export interface ArchitectureSceneCanvasProps {
  readonly sceneKey: string;
  readonly label: string;
  readonly scene: PlacedScene;
  readonly view: (box: SceneBox) => SceneBoxVisual;
  readonly selected: string | null;
  readonly emphasis?: string | null;
  readonly routeSelection?: (route: SceneRoute) => string | null;
  readonly onSelect: (id: string | null) => void;
  readonly legend: readonly SceneLegendEntry[];
}

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 2;

function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

function pointToSegmentDistSq(px: number, py: number, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) {
    const ox = px - a[0];
    const oy = py - a[1];
    return ox * ox + oy * oy;
  }
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / lenSq));
  const cx = a[0] + t * dx;
  const cy = a[1] + t * dy;
  const rx = px - cx;
  const ry = py - cy;
  return rx * rx + ry * ry;
}

/** Deterministic world-coordinate hit-testing for boxes (top-most first) then routes. */
export function hitTestScene(
  scene: PlacedScene,
  visuals: ReadonlyMap<string, SceneBoxVisual>,
  routeSelection: (route: SceneRoute) => string | null,
  worldX: number,
  worldY: number,
): string | null {
  for (let i = scene.boxes.length - 1; i >= 0; i--) {
    const box = scene.boxes[i]!;
    const vis = visuals.get(box.id);
    if (!vis || vis.selection === null) continue;
    if (
      worldX >= box.x
      && worldX <= box.x + box.width
      && worldY >= box.y
      && worldY <= box.y + box.height
    ) {
      return vis.selection;
    }
  }
  for (let i = scene.routes.length - 1; i >= 0; i--) {
    const route = scene.routes[i]!;
    const sel = routeSelection(route);
    if (sel === null || route.points.length < 2) continue;
    const threshold = Math.max(8, route.width * 2);
    const threshSq = threshold * threshold;
    for (let p = 0; p < route.points.length - 1; p++) {
      if (pointToSegmentDistSq(worldX, worldY, route.points[p]!, route.points[p + 1]!) <= threshSq) {
        return sel;
      }
    }
  }
  return null;
}

function drawRoundedRect(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  cx.beginPath();
  cx.moveTo(x + radius, y);
  cx.lineTo(x + w - radius, y);
  cx.arcTo(x + w, y, x + w, y + radius, radius);
  cx.lineTo(x + w, y + h - radius);
  cx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  cx.lineTo(x + radius, y + h);
  cx.arcTo(x, y + h, x, y + h - radius, radius);
  cx.lineTo(x, y + radius);
  cx.arcTo(x, y, x + radius, y, radius);
  cx.closePath();
}

function drawArrowhead(
  cx: CanvasRenderingContext2D,
  from: Point,
  tip: Point,
  color: string,
): void {
  const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const size = 8;
  cx.save();
  cx.translate(tip[0], tip[1]);
  cx.rotate(angle);
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(0, 0);
  cx.lineTo(-size, -size * 0.48);
  cx.lineTo(-size, size * 0.48);
  cx.closePath();
  cx.fill();
  cx.restore();
}

function fitText(
  cx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (maxWidth <= 8 || text.length === 0) return "";
  if (cx.measureText(text).width <= maxWidth) return text;
  let end = text.length - 1;
  while (end > 1 && cx.measureText(`${text.slice(0, end)}…`).width > maxWidth) {
    end--;
  }
  return `${text.slice(0, Math.max(1, end))}…`;
}

function zoomAt(
  current: SceneViewport,
  anchorX: number,
  anchorY: number,
  nextZoom: number,
): SceneViewport {
  const z = clampZoom(nextZoom);
  const ratio = z / current.zoom;
  return {
    x: anchorX - (anchorX - current.x) * ratio,
    y: anchorY - (anchorY - current.y) * ratio,
    zoom: z,
  };
}

function LegendSwatch(props: { readonly swatch: SceneLegendEntry["swatch"]; readonly sample?: string }) {
  return (
    <If
      when={props.swatch === "text"}
      else={
        <If
          when={props.swatch === "added" || props.swatch === "removed" || props.swatch === "renamed" || props.swatch === "inside"}
          else={
            <View
              class={
                props.swatch === "line"
                  ? "w-4 h-0.5 bg-muted-foreground"
                  : props.swatch === "dashed"
                    ? "w-4 h-0.5 border-b border-dashed border-muted-foreground"
                    : props.swatch === "undeclared"
                      ? "w-4 h-0.5 bg-destructive"
                      : props.swatch === "external"
                        ? "w-3.5 h-2.5 rounded-xs border border-dashed border-border bg-card"
                        : props.swatch === "writer"
                          ? "w-3.5 h-2.5 rounded-xs border border-success bg-success-tint"
                          : props.swatch === "reader"
                            ? "w-3.5 h-2.5 rounded-xs border border-dashed border-border bg-card"
                            : props.swatch === "point"
                              ? "w-3.5 h-2.5 rounded-xs border border-info bg-info-tint"
                              : props.swatch === "success"
                                ? "w-3.5 h-2.5 rounded-xs border border-success bg-success-tint"
                                : props.swatch === "error"
                                  ? "w-3.5 h-2.5 rounded-xs border border-destructive bg-danger-tint"
                                  : "w-3.5 h-2.5 rounded-xs border border-border bg-recessed"
              }
            />
          }
        >
          <View
            class={
              props.swatch === "added"
                ? "w-2.5 h-2.5 rounded-xs bg-success"
                : props.swatch === "removed"
                  ? "w-2.5 h-2.5 rounded-xs bg-destructive"
                  : props.swatch === "renamed"
                    ? "w-2.5 h-2.5 rounded-xs bg-warning"
                    : "w-2.5 h-2.5 rounded-xs bg-info"
            }
          />
        </If>
      }
    >
      <Text class="font-mono text-xs text-muted-foreground">
        {props.sample ?? ""}
      </Text>
    </If>
  );
}

const noRouteSelection = () => null;

export function ArchitectureSceneCanvas(props: ArchitectureSceneCanvasProps) {
  const viewport = signal<SceneViewport>({ x: 24, y: 24, zoom: 0.85 });
  const canvasSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
  let initializedKey = "";
  let dragging = false;
  let lastPointer = { x: 0, y: 0 };
  let downPointer = { x: 0, y: 0 };

  const bounds = () => contentBox(props.scene.boxes);

  const ensureInitViewport = (w: number, h: number) => {
    if (w <= 0 || h <= 0) return;
    if (initializedKey === props.sceneKey) return;
    initializedKey = props.sceneKey;
    viewport.set(firstViewport(bounds(), { width: w, height: h }));
  };

  const fitToContent = () => {
    const size = canvasSize();
    if (size.width <= 0 || size.height <= 0) return;
    const b = bounds();
    const pad = 0.1;
    const availW = Math.max(40, size.width * (1 - pad * 2));
    const availH = Math.max(40, (size.height - 44) * (1 - pad * 2));
    const z = clampZoom(Math.min(availW / Math.max(1, b.width), availH / Math.max(1, b.height)));
    viewport.set({
      x: (size.width - b.width * z) / 2 - b.x * z,
      y: (size.height - b.height * z) / 2 - b.y * z,
      zoom: z,
    });
  };

  const visualsMap = () => {
    const map = new Map<string, SceneBoxVisual>();
    for (const box of props.scene.boxes) {
      map.set(box.id, props.view(box));
    }
    return map;
  };

  return (
    <View
      testID="arch-canvas-region"
      accessibilityLabel={props.label}
      class="relative flex-1 min-h-96 rounded-md border border-border bg-diagram-bg overflow-hidden"
    >
      <Canvas
        testID="arch-canvas"
        class="w-full h-full min-h-96"
        onLayout={(e) => {
          const w = e.bounds.size.width;
          const h = e.bounds.size.height;
          canvasSize.set({ width: w, height: h });
          ensureInitViewport(w, h);
        }}
        onPressDown={(e) => {
          dragging = true;
          lastPointer = { x: e.position.x, y: e.position.y };
          downPointer = { x: e.position.x, y: e.position.y };
        }}
        onMouseMove={(e) => {
          if (!dragging || e.pressedButton !== "left") return;
          const dx = e.position.x - lastPointer.x;
          const dy = e.position.y - lastPointer.y;
          lastPointer = { x: e.position.x, y: e.position.y };
          if (dx !== 0 || dy !== 0) {
            viewport.update((vp) => ({ ...vp, x: vp.x + dx, y: vp.y + dy }));
          }
        }}
        onPressUp={(e) => {
          const dist = Math.hypot(e.position.x - downPointer.x, e.position.y - downPointer.y);
          dragging = false;
          if (dist > 5) return;
          const vp = viewport();
          const wx = (e.position.x - vp.x) / vp.zoom;
          const wy = (e.position.y - vp.y) / vp.zoom;
          const hit = hitTestScene(
            props.scene,
            visualsMap(),
            props.routeSelection ?? noRouteSelection,
            wx,
            wy,
          );
          props.onSelect(hit);
        }}
        onWheel={(e) => {
          const scaleFactor = e.deltaMode === "lines" ? 16 : 1;
          const vp = viewport();
          if (e.modifiers.control || e.modifiers.platform) {
            const factor = Math.exp(-e.delta.y * scaleFactor * 0.0025);
            viewport.set(zoomAt(vp, e.position.x, e.position.y, vp.zoom * factor));
          } else {
            viewport.set({
              ...vp,
              x: vp.x - e.delta.x * scaleFactor,
              y: vp.y - e.delta.y * scaleFactor,
            });
          }
        }}
        onPinch={(e) => {
          if (e.phase === "move") {
            const vp = viewport();
            viewport.set(zoomAt(vp, e.position.x, e.position.y, vp.zoom * (1 + e.delta)));
          }
        }}
        draw={(cx, size) => {
          ensureInitViewport(size.width, size.height);
          const pal = architectureCanvasPalette();
          const vp = viewport();
          const visuals = visualsMap();
          const routeSel = props.routeSelection ?? noRouteSelection;
          const emphasis = props.emphasis !== undefined ? props.emphasis : props.selected;

          // 1. Background & subtle dot grid
          cx.fillStyle = pal.bg;
          cx.fillRect(0, 0, size.width, size.height);
          const gridGap = 20 * vp.zoom;
          if (gridGap >= 8) {
            cx.fillStyle = pal.dot;
            const startX = ((vp.x % gridGap) + gridGap) % gridGap;
            const startY = ((vp.y % gridGap) + gridGap) % gridGap;
            const dotR = Math.max(0.75, 1.1 * Math.min(vp.zoom, 1));
            for (let gx = startX; gx < size.width; gx += gridGap) {
              for (let gy = startY; gy < size.height; gy += gridGap) {
                cx.fillRect(gx - dotR, gy - dotR, dotR * 2, dotR * 2);
              }
            }
          }

          cx.save();
          cx.translate(vp.x, vp.y);
          cx.scale(vp.zoom, vp.zoom);

          // 2. Boxes (parent frames rendered in scene order before children)
          for (const box of props.scene.boxes) {
            const vis = visuals.get(box.id);
            if (!vis) continue;
            const isSelected = vis.selection !== null && vis.selection === props.selected;
            cx.save();
            if (vis.dimmed) cx.globalAlpha = 0.42;

            if (vis.role === "label") {
              cx.fillStyle = pal.muted;
              cx.font = `600 12px ${FONT_SANS}`;
              cx.textBaseline = "middle";
              cx.fillText(fitText(cx, vis.title, box.width - 8), box.x + 4, box.y + box.height / 2);
              cx.restore();
              continue;
            }

            if (vis.role === "lifeline") {
              cx.fillStyle = pal.line;
              cx.fillRect(box.x, box.y, Math.max(2, box.width), box.height);
              cx.restore();
              continue;
            }

            let fill = pal.card;
            let stroke = pal.border;
            let lineWidth = 1;
            let dashed = Boolean(vis.dashed);

            if (vis.role === "domain" || vis.role === "topology-box" || vis.role === "topology-namespace" || vis.role === "history-group") {
              fill = pal.recessed;
              stroke = pal.border;
            } else if (vis.role === "process") {
              fill = pal.recessed;
              stroke = pal.line;
            } else if (vis.role === "fragment") {
              fill = vis.tone === "error" ? pal.dangerTint : pal.successTint;
              stroke = vis.tone === "error" ? pal.danger : pal.success;
              dashed = true;
            } else if (vis.role === "terminal") {
              fill = pal.card;
              stroke = vis.tone === "error" ? pal.danger : pal.success;
            } else if (vis.tone === "writer") {
              fill = pal.successTint;
              stroke = pal.success;
            } else if (vis.tone === "reader") {
              fill = pal.card;
              stroke = pal.line;
              dashed = true;
            } else if (vis.tone === "point") {
              fill = pal.infoTint;
              stroke = pal.info;
            } else if (vis.tone === "danger" || vis.tone === "error") {
              stroke = pal.danger;
              if (vis.role === "history-node") fill = pal.dangerTint;
            } else if (vis.tone === "change" || vis.tone === "success") {
              stroke = vis.tone === "success" ? pal.success : pal.accent;
              if (vis.role === "history-node" && vis.tone === "success") fill = pal.successTint;
            } else if (vis.tone === "info") {
              stroke = pal.info;
              if (vis.role === "history-node") fill = pal.infoTint;
            }

            if (isSelected) {
              stroke = pal.accent;
              lineWidth = 2;
            }

            drawRoundedRect(cx, box.x, box.y, box.width, box.height, 8);
            cx.fillStyle = fill;
            cx.fill();
            cx.strokeStyle = stroke;
            cx.lineWidth = lineWidth;
            cx.setLineDash(dashed ? [5, 4] : []);
            cx.stroke();
            cx.setLineDash([]);

            // Text content per box role
            if (vis.role === "domain" || vis.role === "history-group") {
              cx.fillStyle = pal.strong;
              cx.font = `600 12px ${FONT_SANS}`;
              cx.textBaseline = "top";
              cx.fillText(fitText(cx, vis.title, box.width - 20), box.x + 10, box.y + 8);
            } else if (vis.role === "topology-box" || vis.role === "topology-namespace") {
              cx.fillStyle = pal.strong;
              cx.font = `600 12px ${FONT_SANS}`;
              cx.textBaseline = "top";
              cx.fillText(fitText(cx, vis.title, box.width - 24), box.x + 10, box.y + 8);
              if (vis.subtitle) {
                cx.fillStyle = pal.muted;
                cx.font = `11px ${FONT_MONO}`;
                cx.fillText(fitText(cx, vis.subtitle, box.width - 24), box.x + 10, box.y + 24);
              }
            } else if (vis.role === "process" || vis.role === "fragment" || vis.role === "terminal") {
              cx.fillStyle = vis.role === "fragment" && vis.tone === "error" ? pal.dangerText : pal.strong;
              cx.font = `600 11px ${FONT_SANS}`;
              cx.textBaseline = "top";
              cx.fillText(fitText(cx, vis.title, box.width - 16), box.x + 8, box.y + 7);
            } else {
              // Compact / standard card layout
              const titleX = box.x + (vis.diffMark ? 22 : 10);
              const titleMaxW = box.width - (vis.diffMark ? 32 : 20);
              if (vis.diffMark) {
                cx.fillStyle =
                  vis.diffMark === "+"
                    ? pal.successText
                    : vis.diffMark === "−"
                      ? pal.dangerText
                      : vis.diffMark === "~"
                        ? pal.warningText
                        : pal.infoText;
                cx.font = `700 13px ${FONT_MONO}`;
                cx.textBaseline = "top";
                cx.fillText(vis.diffMark, box.x + 8, box.y + 9);
              }
              cx.fillStyle = pal.strong;
              cx.font = `600 12px ${FONT_SANS}`;
              cx.textBaseline = "top";
              const titleLabel = [vis.title, vis.directionBadge, vis.undeclaredBadge].filter(Boolean).join(" ");
              cx.fillText(fitText(cx, titleLabel, titleMaxW), titleX, box.y + 9);

              if (vis.renamedFrom) {
                cx.fillStyle = pal.muted;
                cx.font = `11px ${FONT_SANS}`;
                cx.fillText(fitText(cx, `← ${vis.renamedFrom}`, titleMaxW), titleX, box.y + 26);
              } else if (vis.subtitle) {
                cx.fillStyle = pal.muted;
                cx.font = `11px ${FONT_MONO}`;
                cx.fillText(fitText(cx, vis.subtitle, titleMaxW), titleX, box.y + 26);
              }

              if (vis.mark) {
                cx.fillStyle =
                  vis.mark.tone === "danger"
                    ? pal.dangerText
                    : vis.mark.tone === "change"
                      ? pal.accent
                      : pal.muted;
                cx.font = `600 10px ${FONT_MONO}`;
                const mw = cx.measureText(vis.mark.label).width;
                cx.fillText(vis.mark.label, box.x + box.width - mw - 8, box.y + 10);
              }

              if (vis.slots && vis.slots.length > 0 && box.height >= 44) {
                const slotY = box.y + box.height - 17;
                let slotX = box.x + 10;
                const slotW = Math.max(18, (box.width - 20) / vis.slots.length);
                cx.font = `600 10px ${FONT_MONO}`;
                for (const slot of vis.slots) {
                  if (slot.value) {
                    cx.fillStyle =
                      slot.active && slot.tone === "danger"
                        ? pal.dangerText
                        : slot.active && slot.tone === "info"
                          ? pal.infoText
                          : slot.active
                            ? pal.strong
                            : pal.muted;
                    cx.fillText(slot.value, slotX, slotY);
                  }
                  slotX += slotW;
                }
              }
            }
            cx.restore();
          }

          // 3. Routes
          for (const route of props.scene.routes) {
            if (route.points.length < 2) continue;
            const sel = routeSel(route);
            const chosen = sel !== null && sel === props.selected;
            const touches =
              chosen || (emphasis !== null && (route.source === emphasis || route.target === emphasis));
            const routeColor =
              chosen || touches
                ? pal.accent
                : route.kind === "undeclared" || route.kind === "removed" || route.kind === "error"
                  ? pal.danger
                  : route.kind === "added" || route.kind === "success"
                    ? pal.success
                    : pal.line;

            cx.save();
            if (props.selected !== null && !chosen && !touches) cx.globalAlpha = 0.35;
            cx.strokeStyle = routeColor;
            cx.lineWidth = chosen || touches ? Math.max(2, route.width) : route.width;
            cx.setLineDash(route.dashed ? [6, 4] : []);
            cx.stroke(new Path2D(routePath(route.points)));
            cx.setLineDash([]);
            if (route.arrows.end) {
              drawArrowhead(cx, route.points[route.points.length - 2]!, route.points[route.points.length - 1]!, routeColor);
            }
            if (route.arrows.start) {
              drawArrowhead(cx, route.points[1]!, route.points[0]!, routeColor);
            }
            cx.restore();
          }

          // 4. Route labels
          for (const label of props.scene.labels) {
            drawRoundedRect(cx, label.x, label.y, label.width, label.height, 4);
            cx.fillStyle = pal.card;
            cx.fill();
            cx.strokeStyle = pal.hairline;
            cx.lineWidth = 1;
            cx.stroke();
            cx.fillStyle = pal.foreground;
            cx.font = `500 11px ${FONT_MONO}`;
            cx.textBaseline = "top";
            cx.fillText(label.text, label.x + 5, label.y + 3);
          }

          cx.restore();
        }}
      />

      {/* Bottom-left Legend */}
      <If when={props.legend.length > 0}>
        <View
          testID="arch-canvas-legend"
          accessibilityLabel={t("architecture.map.legend")}
          class={`absolute bottom-3 left-3 px-2.5 py-2 gap-1 ${popupSurface}`}
        >
          <Each of={props.legend} key={(entry) => entry.key}>
            {(entry) => (
              <View class="flex-row items-center gap-2">
                <LegendSwatch swatch={entry().swatch} sample={entry().sampleText} />
                <If when={entry().text.length > 0}>
                  <Text class="text-xs text-foreground">{entry().text}</Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Bottom-right Zoom Controls */}
      <View
        testID="arch-canvas-zoom"
        accessibilityLabel={t("architecture.map.zoom")}
        class={`absolute bottom-3 right-3 flex-row items-center gap-1 p-1 ${popupSurface}`}
      >
        <Button
          testID="arch-zoom-out"
          size="icon-sm"
          variant="ghost"
          accessibilityLabel={t("architecture.map.zoomOut")}
          onPress={() => {
            const s = canvasSize();
            viewport.update((vp) => zoomAt(vp, s.width / 2, s.height / 2, vp.zoom / 1.25));
          }}
        >
          <Icon name="minus" />
        </Button>
        <Button
          testID="arch-zoom-reset"
          size="sm"
          variant="ghost"
          accessibilityLabel={t("architecture.map.zoomReset")}
          onPress={() => {
            const s = canvasSize();
            viewport.update((vp) => zoomAt(vp, s.width / 2, s.height / 2, 1));
          }}
        >
          {`${Math.round(viewport().zoom * 100)}%`}
        </Button>
        <Button
          testID="arch-zoom-in"
          size="icon-sm"
          variant="ghost"
          accessibilityLabel={t("architecture.map.zoomIn")}
          onPress={() => {
            const s = canvasSize();
            viewport.update((vp) => zoomAt(vp, s.width / 2, s.height / 2, vp.zoom * 1.25));
          }}
        >
          <Icon name="plus" />
        </Button>
        <Button
          testID="arch-zoom-fit"
          size="sm"
          variant="ghost"
          accessibilityLabel={t("architecture.map.fitLabel")}
          onPress={fitToContent}
        >
          {t("architecture.map.fit")}
        </Button>
      </View>
    </View>
  );
}
