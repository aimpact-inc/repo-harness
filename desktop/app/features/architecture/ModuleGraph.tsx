import { computed, signal, Text, View } from "nsh";
import { CAPABILITY_ID } from "../../api/location";
import { isGroupNode, type GraphNode, type ModuleGraph as ModuleGraphV1 } from "@rh/core/architecture/module-view";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Separator } from "../../ui";
import { ArchitectureDiagram, type SceneBoxVisual } from "./ArchitectureDiagram";
import type { SceneBox } from "./architecture-scene";
import { layoutModuleGraph } from "./module-graph-layout";

/** The least and the most height of the canvas on the page. */
const HEIGHT = [384, 560] as const;

function nodeName(node: GraphNode): string {
  return isGroupNode(node) ? t("architecture.graph.more", { count: node.count }) : node.name;
}

export function ModuleGraph(props: {
  readonly graph: ModuleGraphV1;
  readonly onSelect: (capabilityId: string) => void;
}) {
  const expanded = signal<readonly string[]>([]);
  const layout = computed(() => layoutModuleGraph(props.graph));
  const names = () => new Map(props.graph.nodes.map((node) => [node.id, nodeName(node)]));
  const toggleGroup = (groupId: string) => {
    expanded.update((current) =>
      current.includes(groupId) ? current.filter((item) => item !== groupId) : [...current, groupId],
    );
  };
  const opens = (node: GraphNode) =>
    isGroupNode(node) || ((node.role === "caller" || node.role === "callee") && CAPABILITY_ID.test(node.id));
  const boxView = (box: SceneBox): SceneBoxVisual => {
    const node = layout().nodes.get(box.id)!;
    return {
      role: node.role === "child" ? "member" : node.role === "center" ? "group" : "card",
      selectable: opens(node),
      title: nodeName(node),
      detail: layout().kinds.get(node.id)?.join(", ") ?? null,
      tone: isGroupNode(node) ? "change" : null,
    };
  };
  const press = (id: string | null) => {
    const node = id === null ? undefined : layout().nodes.get(id);
    if (node === undefined || !opens(node)) return;
    if (isGroupNode(node)) toggleGroup(node.id);
    else props.onSelect(node.id);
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
    <Card testID="module-graph" size="sm" class="gap-3">
      <View class="flex-row justify-between">
        <Text class="text-xs font-semibold text-muted-foreground">{t("architecture.graph.callers")}</Text>
        <Text class="text-xs font-semibold text-muted-foreground">{t("architecture.graph.module")}</Text>
        <Text class="text-xs font-semibold text-muted-foreground">{t("architecture.graph.callees")}</Text>
      </View>
      <Separator />

      <View testID="module-graph-canvas" style={{ height: Math.min(HEIGHT[1], Math.max(HEIGHT[0], layout().scene.extent.height)) }}>
        <ArchitectureDiagram
          sceneKey={`module:${props.graph.center}`}
          label={t("architecture.graph.relations")}
          scene={layout().scene}
          view={boxView}
          selected={props.graph.center}
          onSelect={press}
          legend={[]}
        />
      </View>

      {/* Keyboard / screen-reader / deterministic quick links for callers, callees & groups */}
      <If when={navNodes().length > 0 || groupNodes().length > 0}>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={navNodes()} key={(n) => n.id}>
            {(n) => (
              <Button
                testID={`module-graph-nav-${n().id}`}
                size="sm"
                variant="outline"
                onPress={() => props.onSelect(n().id)}
              >
                {t("architecture.graph.open", { name: n().name })}
              </Button>
            )}
          </Each>
          <Each of={groupNodes()} key={(g) => g.id}>
            {(g) => (
              <Button
                testID={`module-graph-group-${g().id}`}
                size="sm"
                variant={expanded().includes(g().id) ? "secondary" : "ghost"}
                onPress={() => toggleGroup(g().id)}
              >
                {t(`architecture.graph.group.${g().role}` as OperatorMessageKey, { count: g().count })}
              </Button>
            )}
          </Each>
        </View>
      </If>

      <Each of={openGroups()} key={(g) => g.id}>
        {(group) => (
          <Card variant="muted" size="xs" class="gap-1.5">
            <Text class="text-sm font-semibold text-strong">
              {t(`architecture.graph.group.${group().role}` as OperatorMessageKey, { count: group().count })}
            </Text>
            <Each of={group().members} key={(m) => m.id}>
              {(member) => (
                <View class="flex-row items-center gap-2">
                  <If
                    when={CAPABILITY_ID.test(member().id)}
                    else={<Text class="text-sm text-foreground">{member().name}</Text>}
                  >
                    <Button size="sm" variant="ghost" onPress={() => props.onSelect(member().id)}>
                      {member().name}
                    </Button>
                  </If>
                  <Text class="font-mono text-xs text-muted-foreground">
                    {member().id}
                  </Text>
                </View>
              )}
            </Each>
          </Card>
        )}
      </Each>

      <If when={props.graph.edges.length > 0}>
        <Separator />
        <View class="gap-1" accessibilityLabel={t("architecture.graph.relations")}>
          <Each of={props.graph.edges} key={(e, idx) => `${e.source}->${e.target}-${idx}`}>
            {(edge) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-sm font-medium text-strong">
                  {names().get(edge().source) ?? edge().source} → {names().get(edge().target) ?? edge().target}
                </Text>
                <Text class="text-xs text-muted-foreground">{edge().intent}</Text>
                <Badge variant="secondary">{edge().relation_kind}</Badge>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Card>
  );
}
