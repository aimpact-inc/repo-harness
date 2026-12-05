import { Canvas, Path2D, signal, Text, View } from "nsh";
import { CAPABILITY_ID } from "../../api/location";
import { isGroupNode, type GraphNode, type ModuleGraph as ModuleGraphV1 } from "../../contracts/src/core/architecture/module-view";
import { t, type OperatorMessageKey } from "../../i18n";
import { architectureCanvasPalette } from "../../theme/architecture-palette";
import { FONT_MONO, FONT_SANS } from "../../theme/fonts";
import { RhBadge, RhButton, RhCard } from "../../ui";

const NODE_W = 200;
const NODE_H = 40;
const ROW = 52;
const CENTER_X = 260;
const CENTER_W = 240;
const HEADER = 44;
const INSET = 24;
const SIDE_X = 580;
const WIDTH = SIDE_X + NODE_W;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly column: 0 | 1 | 2;
  readonly center: boolean;
}

type Point = readonly [number, number];

function short(name: string): string {
  return name.length > 26 ? `${name.slice(0, 25)}…` : name;
}

function layoutGraph(graph: ModuleGraphV1): { boxes: Map<string, Box>; height: number } {
  const side = (role: "caller" | "callee") => graph.nodes.filter((node) => node.role === role);
  const callers = side("caller");
  const callees = side("callee");
  const children = graph.nodes.filter((node) => node.role === "child");
  const centerH = HEADER + children.length * ROW + (children.length ? 4 : 0);
  const height = Math.max(callers.length * ROW, callees.length * ROW, centerH) + 8;
  const boxes = new Map<string, Box>();
  const column = (nodes: readonly GraphNode[], x: number, index: 0 | 2) => {
    const top = (height - nodes.length * ROW) / 2 + 6;
    nodes.forEach((node, row) => {
      boxes.set(node.id, { x, y: top + row * ROW, w: NODE_W, h: NODE_H, column: index, center: false });
    });
  };
  column(callers, 0, 0);
  column(callees, SIDE_X, 2);
  const centerY = (height - centerH) / 2;
  boxes.set(graph.center, { x: CENTER_X, y: centerY, w: CENTER_W, h: centerH, column: 1, center: true });
  children.forEach((node, row) => {
    boxes.set(node.id, {
      x: CENTER_X + INSET,
      y: centerY + HEADER + row * ROW,
      w: CENTER_W - INSET - 12,
      h: NODE_H,
      column: 1,
      center: false,
    });
  });
  return { boxes, height };
}

function anchorY(box: Box): number {
  return box.center ? box.y + HEADER / 2 : box.y + box.h / 2;
}

function edgePoints(source: Box, target: Box): Point[] {
  if (source.column < target.column) {
    return [[source.x + source.w, anchorY(source)], [target.x, anchorY(target)]];
  }
  if (source.column > target.column) {
    return [[source.x, anchorY(source)], [target.x + target.w, anchorY(target)]];
  }
  const rail = CENTER_X + 12;
  const end = (box: Box): Point => (box.center ? [rail, box.y + HEADER - 6] : [box.x, anchorY(box)]);
  const [sx, sy] = end(source);
  const [tx, ty] = end(target);
  return [[sx, sy], [rail, sy], [rail, ty], [tx, ty]];
}

function bezierPath(points: readonly Point[]): string {
  if (points.length === 2) {
    const [[sx, sy], [tx, ty]] = points as [Point, Point];
    const bend = (tx - sx) / 2;
    return `M${sx} ${sy} C${sx + bend} ${sy} ${tx - bend} ${ty} ${tx} ${ty}`;
  }
  return points.map(([x, y], index) => `${index ? "L" : "M"}${x} ${y}`).join(" ");
}

function nodeName(node: GraphNode): string {
  return isGroupNode(node) ? t("architecture.graph.more", { count: node.count }) : node.name;
}

export function ModuleGraph(props: {
  readonly graph: ModuleGraphV1;
  readonly onSelect: (capabilityId: string) => void;
}) {
  const expanded = signal<readonly string[]>([]);
  const canvasSize = signal<{ width: number; height: number }>({ width: WIDTH, height: 240 });
  const layout = () => layoutGraph(props.graph);
  const names = () => new Map(props.graph.nodes.map((node) => [node.id, nodeName(node)]));
  const toggleGroup = (groupId: string) => {
    expanded.update((current) =>
      current.includes(groupId) ? current.filter((item) => item !== groupId) : [...current, groupId],
    );
  };
  const openGroups = () =>
    props.graph.nodes.filter(isGroupNode).filter((node) => expanded().includes(node.id));
  const navNodes = () =>
    props.graph.nodes.filter(
      (node): node is Exclude<GraphNode, { kind: "group" }> =>
        !isGroupNode(node)
        && (node.role === "caller" || node.role === "callee")
        && CAPABILITY_ID.test(node.id),
    );
  const groupNodes = () => props.graph.nodes.filter(isGroupNode);

  return (
    <RhCard testID="module-graph" class="p-4 gap-3">
      <View class="flex-row justify-between border-b border-hairline pb-2">
        <Text class="text-[11px] font-semibold text-muted-foreground">{t("architecture.graph.callers")}</Text>
        <Text class="text-[11px] font-semibold text-muted-foreground">{t("architecture.graph.module")}</Text>
        <Text class="text-[11px] font-semibold text-muted-foreground">{t("architecture.graph.callees")}</Text>
      </View>

      <Canvas
        testID="module-graph-canvas"
        class="w-full"
        style={{ height: Math.max(120, Math.round(layout().height)) }}
        onLayout={(e) => {
          if (e.bounds.size.width > 0 && e.bounds.size.height > 0) {
            canvasSize.set({ width: e.bounds.size.width, height: e.bounds.size.height });
          }
        }}
        onPressUp={(e) => {
          const current = layout();
          const sz = canvasSize();
          const scale = Math.min(sz.width / WIDTH, sz.height / Math.max(1, current.height));
          if (scale <= 0) return;
          const wx = e.position.x / scale;
          const wy = e.position.y / scale;
          for (let i = props.graph.nodes.length - 1; i >= 0; i--) {
            const node = props.graph.nodes[i]!;
            const box = current.boxes.get(node.id);
            if (!box) continue;
            if (wx >= box.x && wx <= box.x + box.w && wy >= box.y && wy <= box.y + box.h) {
              if (isGroupNode(node)) {
                toggleGroup(node.id);
                return;
              }
              if ((node.role === "caller" || node.role === "callee") && CAPABILITY_ID.test(node.id)) {
                props.onSelect(node.id);
                return;
              }
            }
          }
        }}
        draw={(cx, size) => {
          const pal = architectureCanvasPalette();
          const current = layout();
          const scale = Math.min(size.width / WIDTH, size.height / Math.max(1, current.height));
          cx.clearRect(0, 0, size.width, size.height);
          cx.save();
          cx.scale(scale, scale);

          // Draw edges first
          for (const edge of props.graph.edges) {
            const source = current.boxes.get(edge.source);
            const target = current.boxes.get(edge.target);
            if (!source || !target) continue;
            const pts = edgePoints(source, target);
            const directed = edge.direction === "directed";
            cx.save();
            cx.strokeStyle = pal.line;
            cx.lineWidth = 1.5;
            if (!directed) cx.setLineDash([5, 4]);
            cx.stroke(new Path2D(bezierPath(pts)));
            cx.setLineDash([]);
            if (directed) {
              const tip = pts[pts.length - 1]!;
              const prev = pts[pts.length - 2]!;
              const ang = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
              cx.translate(tip[0], tip[1]);
              cx.rotate(ang);
              cx.fillStyle = pal.line;
              cx.beginPath();
              cx.moveTo(0, 0);
              cx.lineTo(-7, -3.5);
              cx.lineTo(-7, 3.5);
              cx.closePath();
              cx.fill();
            } else {
              const [mx, my] = pts.length === 2
                ? [(pts[0]![0] + pts[1]![0]) / 2, (pts[0]![1] + pts[1]![1]) / 2]
                : [pts[1]![0] + 4, (pts[1]![1] + pts[2]![1]) / 2];
              cx.fillStyle = pal.muted;
              cx.font = `10px ${FONT_MONO}`;
              cx.textAlign = "center";
              cx.fillText(edge.relation_kind, mx, my - 4);
            }
            cx.restore();
          }

          // Draw nodes
          for (const node of props.graph.nodes) {
            const box = current.boxes.get(node.id);
            if (!box) continue;
            const label = nodeName(node);
            const group = isGroupNode(node);
            const isCenter = !group && node.role === "center";
            cx.save();
            cx.fillStyle = isCenter ? pal.recessed : group ? pal.accentTint : pal.card;
            cx.strokeStyle = isCenter ? pal.accent : group ? pal.accent : pal.border;
            cx.lineWidth = isCenter ? 1.5 : 1;
            cx.beginPath();
            cx.roundRect(box.x, box.y, box.w, box.h, 8);
            cx.fill();
            cx.stroke();

            cx.fillStyle = group ? pal.accent : pal.strong;
            cx.font = `${isCenter || group ? "600 " : ""}12px ${FONT_SANS}`;
            cx.textBaseline = "middle";
            if (group) {
              cx.textAlign = "center";
              cx.fillText(label, box.x + box.w / 2, box.y + box.h / 2);
            } else {
              cx.textAlign = "left";
              const ty = box.center ? box.y + HEADER / 2 : box.y + box.h / 2;
              cx.fillText(short(label), box.x + 12, ty);
            }
            cx.restore();
          }
          cx.restore();
        }}
      />

      {/* Keyboard / screen-reader / deterministic quick links for callers, callees & groups */}
      <If when={navNodes().length > 0 || groupNodes().length > 0}>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={navNodes()} key={(n) => n.id}>
            {(n) => (
              <RhButton
                testID={`module-graph-nav-${n().id}`}
                size="sm"
                variant="outline"
                label={t("architecture.graph.open", { name: n().name })}
                onPress={() => props.onSelect(n().id)}
              />
            )}
          </Each>
          <Each of={groupNodes()} key={(g) => g.id}>
            {(g) => (
              <RhButton
                testID={`module-graph-group-${g().id}`}
                size="sm"
                variant={expanded().includes(g().id) ? "secondary" : "ghost"}
                label={t(`architecture.graph.group.${g().role}` as OperatorMessageKey, { count: g().count })}
                onPress={() => toggleGroup(g().id)}
              />
            )}
          </Each>
        </View>
      </If>

      <Each of={openGroups()} key={(g) => g.id}>
        {(group) => (
          <View class="gap-1.5 rounded border border-hairline bg-recessed p-2.5">
            <Text class="text-[13px] font-semibold text-strong">
              {t(`architecture.graph.group.${group().role}` as OperatorMessageKey, { count: group().count })}
            </Text>
            <Each of={group().members} key={(m) => m.id}>
              {(member) => (
                <View class="flex-row items-center gap-2">
                  <If
                    when={CAPABILITY_ID.test(member().id)}
                    else={<Text class="text-[13px] text-foreground">{member().name}</Text>}
                  >
                    <RhButton
                      size="sm"
                      variant="ghost"
                      label={member().name}
                      onPress={() => props.onSelect(member().id)}
                    />
                  </If>
                  <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                    {member().id}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>

      <If when={props.graph.edges.length > 0}>
        <View class="gap-1 border-t border-hairline pt-2" accessibilityLabel={t("architecture.graph.relations")}>
          <Each of={props.graph.edges} key={(e, idx) => `${e.source}->${e.target}-${idx}`}>
            {(edge) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-[13px] font-medium text-strong">
                  {names().get(edge().source) ?? edge().source} → {names().get(edge().target) ?? edge().target}
                </Text>
                <Text class="text-[12px] text-muted-foreground">{edge().intent}</Text>
                <RhBadge tone="neutral" mono label={edge().relation_kind} />
              </View>
            )}
          </Each>
        </View>
      </If>
    </RhCard>
  );
}
