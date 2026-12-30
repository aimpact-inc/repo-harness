import { computed, Scroll, signal, Text, View, type JSX } from "nsh";
import type { ArchitectureMapNodeV1, ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Tabs, TabsList, TabsTrigger } from "../../ui";
import { DetailRow, InspectorSectionHeading, NodeDetails, Note, nodeSize } from "./ArchitectureMapParts";
import {
  ArchitectureDiagram,
  type SceneBoxVisual,
  type SceneLegendEntry,
} from "./ArchitectureDiagram";
import { saveSceneSvg } from "./architecture-api";
import { mapLayerView, type MapLayerId } from "./architecture-map-layers";
import { runtimePlacement } from "./architecture-runtime";
import type { Room, SceneBox } from "./architecture-scene";
import { graphKey } from "./architecture-worktree";
import {
  defaultTopologyBase,
  layoutTopology,
  memberId,
  processNamespace,
  TOPOLOGY_BASES,
  TOPOLOGY_KINDS,
  type MountTone,
  type TopologyBase,
  type TopologyBox,
  type TopologyLayout,
} from "./architecture-topology-layout";

const mountPath = (value: string | null) => value ?? t("architecture.topology.masked");

function memberText(member: ArchitectureMapNodeV1): string {
  if (member.kind !== "mount") return member.name;
  const { order, source, target, mode } = member.mount!;
  return t("architecture.topology.mountRow", { order, source: mountPath(source), target: mountPath(target), mode });
}

function boxDetail(box: TopologyBox): string {
  if (box.members.length > 0) {
    return t(
      box.members[0]!.kind === "mount" ? "architecture.topology.mounts" : "architecture.topology.deployed",
      { count: box.members.length },
    );
  }
  return box.node.kind === "namespace" ? box.node.namespace!.type : box.node.kind;
}

interface Row {
  readonly box: TopologyBox;
  /** Null for the box itself. */
  readonly member: ArchitectureMapNodeV1 | null;
}

/** What each scene box shows. A code node deployed on two processes has a row in each. */
const rowsOf = (layout: TopologyLayout) =>
  new Map<string, Row>(
    layout.boxes.flatMap((box) => [
      [box.node.id, { box, member: null }] as const,
      ...box.members.map((member) => [memberId(box.node.id, member.id), { box, member }] as const),
    ]),
  );

function sceneLines(rows: ReadonlyMap<string, Row>): (box: SceneBox) => readonly string[] {
  return (box) => {
    const row = rows.get(box.id);
    if (row === undefined) return [];
    const { box: owner, member } = row;
    return member === null ? [owner.node.name, boxDetail(owner)] : [memberText(member)];
  };
}

const MOUNT_SWATCH: Readonly<Record<MountTone, SceneLegendEntry["swatch"]>> = {
  writer: "success",
  reader: "external",
  point: "info",
};

function topologyLegend(base: TopologyBase): SceneLegendEntry[] {
  if (base === "process") {
    return [
      { key: "code", swatch: "line", text: t("architecture.map.legend.code") },
      { key: "runtime", swatch: "dashed", text: t("architecture.topology.legend.runtime") },
      { key: "external", swatch: "external", text: t("architecture.map.legend.external") },
    ];
  }
  if (base === "mount") return [];
  return (["writer", "reader", "point"] as const).map((tone) => ({
    key: tone,
    swatch: MOUNT_SWATCH[tone],
    text: t(`architecture.topology.legend.${tone}` as OperatorMessageKey),
  }));
}

function MountFacts(props: {
  readonly map: ArchitectureMapV1;
  readonly node: ArchitectureMapNodeV1;
  readonly names: ReadonlyMap<string, string>;
}) {
  const mount = () => props.node.mount!;
  const mounter = () =>
    props.map.relations.find((relation) => relation.kind === "mounts" && relation.target === props.node.id)?.source
    ?? null;
  return (
    <Card variant="muted" size="xs" class="gap-1">
      <DetailRow label={t("architecture.topology.order")} value={String(mount().order)} />
      <DetailRow
        label={t("architecture.topology.path")}
        value={`${mountPath(mount().source)} → ${mountPath(mount().target)}`}
      />
      <DetailRow label={t("architecture.topology.mode")} value={mount().mode} />
      <If when={mounter()}>
        {(id) => <DetailRow label={t("architecture.topology.mounter")} value={props.names.get(id()) ?? id()} />}
      </If>
    </Card>
  );
}

function RuntimeFacts(props: {
  readonly map: ArchitectureMapV1;
  readonly node: ArchitectureMapNodeV1;
  readonly names: ReadonlyMap<string, string>;
  /** The code nodes that the selected process runs. */
  readonly members: readonly ArchitectureMapNodeV1[];
}) {
  const place = () => {
    const { id, kind } = props.node;
    if (kind === "process") {
      const namespace = processNamespace(props.map, id);
      return namespace === null
        ? null
        : t("architecture.topology.in", { name: props.names.get(namespace) ?? namespace });
    }
    if (TOPOLOGY_KINDS.has(kind)) return null;
    const where = runtimePlacement(props.map)(id);
    return where.kind === "process"
      ? t("architecture.sequence.runsIn", { place: props.names.get(where.process) ?? where.process })
      : null;
  };
  const stored = () => props.node.kind === "namespace" || props.node.kind === "mount";
  const writers = () =>
    props.map.relations.filter((relation) => relation.kind === "writes" && relation.target === props.node.id);
  const memberLine = (member: ArchitectureMapNodeV1) => {
    const size = nodeSize(props.map, member.id);
    return size === null
      ? member.name
      : `${member.name} · ${t("architecture.map.sizeValue", { lines: size.lines, files: size.files })}`;
  };

  return (
    <View class="gap-2.5">
      <If when={place()}>{(text) => <Text class="text-sm text-foreground">{text()}</Text>}</If>
      <If when={props.node.kind === "namespace"}>
        <Card variant="muted" size="xs">
          <DetailRow label={t("architecture.topology.type")} value={props.node.namespace?.type ?? ""} />
        </Card>
      </If>
      <If when={props.node.kind === "mount"}>
        <MountFacts map={props.map} node={props.node} names={props.names} />
      </If>
      <If when={stored()}>
        <View class="gap-1">
          <InspectorSectionHeading title={t("architecture.topology.writers")} />
          <If
            when={writers().length > 0}
            else={<Text class="text-xs text-muted-foreground">{t("architecture.topology.noWriter")}</Text>}
          >
            <Each of={writers()} key={(relation) => relation.id}>
              {(relation) => (
                <Text class="text-sm text-foreground">
                  {props.names.get(relation().source) ?? relation().source}
                </Text>
              )}
            </Each>
          </If>
        </View>
      </If>
      <If when={props.members.length > 0}>
        <View class="gap-1">
          <InspectorSectionHeading title={t("architecture.topology.deployed", { count: props.members.length })} />
          <Each of={props.members} key={(member) => member.id}>
            {(member) => <Text class="text-sm text-foreground">{memberLine(member())}</Text>}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** The processes, the namespaces or the mount layers that the model declares. */
export function ArchitectureTopology(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  /** The chosen scene box, or a model node that another view chose. */
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
  /** The top of the inspector, above the selection. */
  readonly lead?: () => JSX.Element;
  readonly side?: () => JSX.Element;
  readonly onModule: (id: string) => void;
}) {
  const picked = signal<TopologyBase | null>(null);
  const legacy = signal(false);
  const room = signal<Room | undefined>(undefined);
  const base = computed(() => picked() ?? defaultTopologyBase(props.map));
  const placement = computed(() => runtimePlacement(props.map));
  const layout = computed(() => layoutTopology(props.map, placement(), base(), legacy(), room()));
  const rows = computed(() => rowsOf(layout()));
  const names = computed(() => new Map(props.map.nodes.map((node) => [node.id, node.name])));
  const view = computed(() => mapLayerView(props.map, props.layer, props.pullRequest));
  const deprecated = computed(
    () =>
      layoutTopology(props.map, placement(), base(), true)
        .boxes.flatMap((box) => [box.node, ...box.members])
        .filter((node) => node.status === "deprecated").length,
  );

  const emptyText = (): string | null => {
    if (layout().boxes.some((box) => box.node.kind !== "external-system")) return null;
    const declared = props.map.nodes.some((node) => ["process", "namespace", "mount"].includes(node.kind));
    return t(declared ? `architecture.topology.none.${base()}` : "architecture.topology.none");
  };

  /** The boxes that hold a marked node, with the namespaces around them. */
  const lit = computed(() => {
    const current = layout();
    const boxes = new Set(current.boxes.map((box) => box.node.id));
    const parents = new Map(current.scene.boxes.map((box) => [box.id, box.parent]));
    const holder = new Map(
      current.boxes.flatMap((box) => box.members.map((member) => [member.id, box.node.id] as const)),
    );
    const home = (id: string): string | null => {
      if (boxes.has(id)) return id;
      if (holder.has(id)) return holder.get(id)!;
      const where = placement()(id);
      if (where.kind !== "process") return null;
      return boxes.has(where.process) ? where.process : processNamespace(props.map, where.process);
    };
    const result = new Set<string>();
    for (const id of view().lit) {
      for (let cursor = home(id); cursor !== null && !result.has(cursor); cursor = parents.get(cursor) ?? null) {
        result.add(cursor);
      }
    }
    return result;
  });

  const boxView = (sceneBox: SceneBox): SceneBoxVisual => {
    const { marks, available, lit: litNodes } = view();
    const row = rows().get(sceneBox.id);
    // The frame of a stack.
    if (row === undefined) return { role: "fragment", title: "", dimmed: available && !lit().has(sceneBox.id) };
    const { box, member } = row;
    if (member !== null) {
      return {
        role: "member",
        selectable: true,
        title: memberText(member),
        mark: marks.get(member.id) ?? null,
        dimmed: available && !litNodes.has(member.id),
        dashed: member.status === "deprecated",
      };
    }
    const emptyFrame = base() === "namespace" && box.node.kind === "namespace" && !box.group;
    return {
      role: box.node.kind === "mount" ? "card" : "group",
      selectable: true,
      title: box.node.name,
      detail: [
        emptyFrame ? t("architecture.topology.noMount") : boxDetail(box),
        box.node.status === "deprecated" ? box.node.status : null,
      ].filter(Boolean).join(" · "),
      mark: marks.get(box.node.id) ?? null,
      tone: box.tone === "writer" ? "success" : box.tone === "point" ? "info" : null,
      dashed: box.tone === "reader" || box.node.kind === "external-system" || box.node.status === "deprecated",
      dimmed: available && !lit().has(box.node.id),
    };
  };

  const selectedScene = computed((): string | null => {
    const id = props.selectedId;
    if (id === null || rows().has(id)) return id;
    return [...rows()].find(([, row]) => row.member?.id === id)?.[0] ?? null;
  });
  const selectedRow = () => (selectedScene() === null ? null : rows().get(selectedScene()!) ?? null);
  /** A node that this segment does not draw still shows its facts. */
  const selectedNode = () => {
    const row = selectedRow();
    if (row !== null) return row.member ?? row.box.node;
    return props.map.nodes.find((node) => node.id === props.selectedId) ?? null;
  };
  const selectedMembers = () => {
    const row = selectedRow();
    return row !== null && row.member === null && row.box.node.kind === "process" ? row.box.members : [];
  };

  const hiddenMarks = () => {
    if (base() !== "process") return 0;
    const drawn = new Set(layout().boxes.flatMap((box) => [box.node.id, ...box.members.map((member) => member.id)]));
    return [...view().marks.keys()].filter((id) => !drawn.has(id) && placement()(id).kind === "unknown").length;
  };
  const unplaced = () => {
    const relations = new Map(props.map.relations.map((relation) => [relation.id, relation]));
    return layout().unplaced.map((id) => relations.get(id)!);
  };

  const tools = () => (
    <>
      <Tabs value={base()} onValueChange={(next) => picked.set(next as TopologyBase)}>
        <TabsList testID="arch-topology-bases" accessibilityLabel={t("architecture.topology.base")}>
          <Each of={TOPOLOGY_BASES} key={(item) => item}>
            {(item) => (
              <TabsTrigger testID={`arch-topology-base-${item()}`} value={item()}>
                {t(`architecture.topology.base.${item()}` as OperatorMessageKey)}
              </TabsTrigger>
            )}
          </Each>
        </TabsList>
      </Tabs>
      <If when={deprecated() > 0}>
        <Button
          testID="arch-topology-legacy"
          size="sm"
          variant={legacy() ? "secondary" : "outline"}
          selected={legacy()}
          onPress={() => legacy.update((shown) => !shown)}
        >
          {`${t("architecture.topology.legacy")} (${deprecated()})`}
        </Button>
      </If>
      <If when={emptyText() === null}>
        <Button
          testID="arch-topology-export"
          size="sm"
          variant="outline"
          onPress={() =>
            saveSceneSvg(`topology-${base()}-${props.map.commit.slice(0, 7)}.svg`, layout().scene, sceneLines(rows()))
          }
        >
          {t("architecture.topology.export")}
        </Button>
      </If>
    </>
  );

  return (
    <View testID="arch-view-topology" class="flex-1 flex-row gap-3 min-h-0">
      <If
        when={emptyText()}
        else={
          <ArchitectureDiagram
            sceneKey={`topology:${graphKey(props.map)}:${base()}:${legacy()}`}
            label={t("architecture.topology.label")}
            scene={layout().scene}
            view={boxView}
            selected={selectedScene()}
            emphasis={layout().scene.boxes.find((box) => box.id === selectedScene())?.parent ?? null}
            onSelect={props.onSelect}
            legend={topologyLegend(base())}
            actions={tools()}
            actionRow
            onRoom={(next) => room.set(next)}
          />
        }
      >
        {(text) => (
          <View class="relative min-h-96 flex-1 items-center justify-center rounded-md border border-border p-6">
            <Text testID="arch-topology-empty" class="text-sm text-muted-foreground">{text()}</Text>
            <View class="absolute top-3 right-3 flex-row gap-1.5">{tools()}</View>
          </View>
        )}
      </If>

      <Card size="xs" class="w-80 shrink-0">
        <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
          {props.lead?.()}
          {props.side?.()}
          <If when={props.layer === "violations"}>
            <Note part="topology.violations" reason="imports_on_module_map">
              {t("architecture.sequence.note.imports_on_module_map")}
            </Note>
          </If>
          <If when={hiddenMarks() > 0}>
            <Note part="topology.unplaced_marks" reason="deployment_undeclared">
              {t("architecture.topology.hidden", { count: hiddenMarks() })}
            </Note>
          </If>
          <If
            when={selectedNode()}
            else={<Text class="text-xs text-muted-foreground">{t("architecture.map.pick")}</Text>}
          >
            {(node) => (
              <NodeDetails
                map={props.map}
                layer={props.layer}
                pullRequest={props.pullRequest}
                nodeId={node().id}
                onModule={props.onModule}
              >
                <RuntimeFacts map={props.map} node={node()} names={names()} members={selectedMembers()} />
              </NodeDetails>
            )}
          </If>
          <If when={unplaced().length > 0}>
            <Note part="topology.unplaced" reason="deployment_undeclared">
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">
                  {t("architecture.topology.unplaced", { count: unplaced().length })}
                </Text>
                <Each of={unplaced()} key={(relation) => relation.id}>
                  {(relation) => (
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Badge variant="secondary">{relation().kind}</Badge>
                      <Text class="text-xs text-foreground">
                        {`${names().get(relation().source) ?? relation().source} → ${names().get(relation().target) ?? relation().target}`}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </Note>
          </If>
        </Scroll>
      </Card>
    </View>
  );
}
