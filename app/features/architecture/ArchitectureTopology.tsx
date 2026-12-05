import { Scroll, Text, View, type JSX } from "nsh";
import type { ArchitectureMapNodeV1, ArchitectureMapV1 } from "../../contracts/src/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { RhBadge, RhButton, RhCard } from "../../ui";
import {
  DetailRow,
  InspectorSectionHeading,
  NodeDetails,
  Note,
  nodeSize,
} from "./ArchitectureMapParts";
import {
  ArchitectureSceneCanvas,
  type SceneBoxVisual,
  type SceneLegendEntry,
} from "./ArchitectureSceneCanvas";
import { saveSceneSvg } from "./architecture-api";
import { mapLayerView, type MapLayerId } from "./architecture-map-layers";
import { runtimePlacement } from "./architecture-runtime";
import type { SceneBox } from "./architecture-scene";
import {
  layoutTopology,
  memberId,
  processNamespace,
  TOPOLOGY_BASES,
  TOPOLOGY_KINDS,
  type TopologyBase,
  type TopologyBox,
  type TopologyLayout,
} from "./architecture-topology-layout";

const mountPath = (value: string | null) => value ?? t("architecture.topology.masked");

function mountRow(mount: ArchitectureMapNodeV1): string {
  const { order, source, target, mode } = mount.mount!;
  return t("architecture.topology.mountRow", {
    order,
    source: mountPath(source),
    target: mountPath(target),
    mode,
  });
}

function boxDetail(box: TopologyBox): string {
  if (box.members.length > 0) {
    return t(
      box.members[0]!.kind === "mount"
        ? "architecture.topology.mounts"
        : "architecture.topology.deployed",
      { count: box.members.length },
    );
  }
  return box.node.kind === "namespace" ? box.node.namespace!.type : box.node.kind;
}

const memberText = (member: ArchitectureMapNodeV1) =>
  member.kind === "mount" ? mountRow(member) : member.name;

type Row = { readonly box: TopologyBox; readonly member: ArchitectureMapNodeV1 | null };
const rowsOf = (layout: TopologyLayout) =>
  new Map<string, Row>(
    layout.boxes.flatMap((box) => [
      [box.node.id, { box, member: null }] as const,
      ...box.members.map((member) => [memberId(box.node.id, member.id), { box, member }] as const),
    ]),
  );

function sceneLines(layout: TopologyLayout): (box: SceneBox) => readonly string[] {
  const rows = rowsOf(layout);
  return (box) => {
    const { box: owner, member } = rows.get(box.id)!;
    return member === null ? [owner.node.name, boxDetail(owner)] : [memberText(member)];
  };
}

function topologyLegend(base: TopologyBase): SceneLegendEntry[] {
  if (base === "process") {
    return [
      { key: "code", swatch: "line", text: t("architecture.map.legend.code") },
      { key: "runtime", swatch: "dashed", text: t("architecture.topology.legend.runtime") },
      { key: "external", swatch: "external", text: t("architecture.map.legend.external") },
    ];
  }
  const tones = base === "namespace" ? (["writer", "reader", "point"] as const) : (["point"] as const);
  return tones.map((tone) => ({
    key: tone,
    swatch: tone,
    text: t(`architecture.topology.legend.${tone}` as OperatorMessageKey),
  }));
}

const segmentLayout = (map: ArchitectureMapV1, base: TopologyBase, legacy: boolean) =>
  layoutTopology(map, runtimePlacement(map), base, legacy);

export function TopologyLensTools(props: {
  readonly map: ArchitectureMapV1;
  readonly base: TopologyBase;
  readonly onBase: (base: TopologyBase) => void;
  readonly legacy: boolean;
  readonly onLegacy: (legacy: boolean) => void;
}) {
  const full = () => segmentLayout(props.map, props.base, true);
  const deprecatedCount = () =>
    full()
      .boxes.flatMap((box) => [box.node, ...box.members])
      .filter((node) => node.status === "deprecated").length;

  return (
    <View class="flex-row flex-wrap items-center gap-2">
      <View class="flex-row items-center gap-1" accessibilityLabel={t("architecture.topology.base")}>
        <Each of={TOPOLOGY_BASES} key={(item) => item}>
          {(item) => (
            <RhButton
              testID={`arch-topology-base-${item()}`}
              size="sm"
              variant={item() === props.base ? "secondary" : "ghost"}
              label={t(`architecture.topology.base.${item()}` as OperatorMessageKey)}
              onPress={() => props.onBase(item())}
            />
          )}
        </Each>
      </View>
      <RhButton
        testID="arch-topology-legacy"
        size="sm"
        variant={props.legacy ? "secondary" : "outline"}
        disabled={deprecatedCount() === 0}
        label={`${t("architecture.topology.legacy")} (${deprecatedCount()})`}
        onPress={() => props.onLegacy(!props.legacy)}
      />
      <RhButton
        testID="arch-topology-export"
        size="sm"
        variant="outline"
        disabled={full().boxes.length === 0}
        label={t("architecture.topology.export")}
        onPress={() => {
          const cur = segmentLayout(props.map, props.base, props.legacy);
          saveSceneSvg(
            `topology-${props.base}-${props.map.commit.slice(0, 7)}.svg`,
            cur.scene,
            sceneLines(cur),
          );
        }}
      />
    </View>
  );
}

const SEGMENT_EMPTY = {
  process: { part: "topology.processes", reason: "process_undeclared" },
  namespace: { part: "topology.namespaces", reason: "namespace_undeclared" },
  mount: { part: "topology.mounts", reason: "mount_undeclared" },
} as const;

export function ArchitectureTopology(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly base: TopologyBase;
  readonly legacy: boolean;
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly side?: JSX.Element;
  readonly onModule: (id: string) => void;
}) {
  const placement = () => runtimePlacement(props.map);
  const layout = () => layoutTopology(props.map, placement(), props.base, props.legacy);
  const view = () => mapLayerView(props.map, props.layer, props.pullRequest);
  const declared = () =>
    props.map.nodes.some(
      (node) => node.kind === "process" || node.kind === "namespace" || node.kind === "mount",
    );

  const empty = () => {
    if (!declared()) {
      return { part: "topology.empty", reason: "topology_undeclared", text: t("architecture.topology.none") };
    }
    if (!layout().boxes.some((box) => box.node.kind !== "external-system")) {
      return {
        ...SEGMENT_EMPTY[props.base],
        text: t(`architecture.topology.none.${props.base}` as OperatorMessageKey),
      };
    }
    return null;
  };

  if (empty() !== null) {
    const gap = empty()!;
    return (
      <View testID="arch-view-topology" class="flex-1 flex-row gap-3 min-h-0">
        <View class="flex-1 p-4">
          <Note part={gap.part} reason={gap.reason}>
            {gap.text}
          </Note>
        </View>
        <RhCard class="w-80 shrink-0 p-3">
          <Scroll class="flex-1" contentClass="gap-2.5">
            {props.side}
          </Scroll>
        </RhCard>
      </View>
    );
  }

  const names = () => new Map(props.map.nodes.map((node) => [node.id, node.name]));
  const relationsMap = () => new Map(props.map.relations.map((relation) => [relation.id, relation]));
  const boxesMap = () => new Map(layout().boxes.map((box) => [box.node.id, box]));
  const rows = () => rowsOf(layout());

  const litSet = () => {
    const curLayout = layout();
    const curBoxes = boxesMap();
    const parents = new Map(curLayout.scene.boxes.map((box) => [box.id, box.parent]));
    const holder = new Map(
      curLayout.boxes.flatMap((box) => box.members.map((member) => [member.id, box.node.id] as const)),
    );
    const placeFn = placement();
    const home = (id: string): string | null => {
      if (curBoxes.has(id)) return id;
      if (holder.has(id)) return holder.get(id)!;
      const where = placeFn(id);
      if (where.kind !== "process") return null;
      return curBoxes.has(where.process) ? where.process : processNamespace(props.map, where.process);
    };
    const result = new Set<string>();
    for (const id of view().lit) {
      for (let cursor = home(id); cursor !== null && !result.has(cursor); cursor = parents.get(cursor) ?? null) {
        result.add(cursor);
      }
    }
    return result;
  };

  const boxView = (sceneBox: SceneBox): SceneBoxVisual => {
    const { box, member } = rows().get(sceneBox.id)!;
    const v = view();
    if (member !== null) {
      return {
        role: "topology-member",
        selection: member.id,
        title: memberText(member),
        mark: v.marks.get(member.id) ?? null,
        dimmed: v.available && !v.lit.has(member.id),
        deprecated: member.status === "deprecated",
      };
    }
    const role =
      layout().base !== "namespace"
        ? "topology-box"
        : box.node.kind === "namespace"
          ? "topology-namespace"
          : "topology-mount";
    return {
      role,
      selection: box.node.id,
      title: box.node.name,
      subtitle:
        layout().base === "namespace" && box.node.kind === "namespace" && !box.group
          ? t("architecture.topology.noMount")
          : boxDetail(box),
      mark: v.marks.get(box.node.id) ?? null,
      tone: box.tone,
      dimmed: v.available && !litSet().has(box.node.id),
      deprecated: box.node.status === "deprecated",
    };
  };

  const drawn = () =>
    new Set(layout().boxes.flatMap((box) => [box.node.id, ...box.members.map((member) => member.id)]));
  const hiddenMarks = () =>
    props.base === "process"
      ? [...view().marks.keys()].filter((id) => !drawn().has(id) && placement()(id).kind === "unknown")
      : [];

  const selected = () =>
    props.selectedId === null ? null : props.map.nodes.find((node) => node.id === props.selectedId) ?? null;
  const selectedBox = () => (props.selectedId === null ? null : boxesMap().get(props.selectedId) ?? null);
  const selectedWriters = () => {
    const sel = selected();
    return sel ? props.map.relations.filter((r) => r.kind === "writes" && r.target === sel.id) : [];
  };

  return (
    <View testID="arch-view-topology" class="flex-1 flex-col gap-2 min-h-0">
      <If when={props.layer === "violations"}>
        <Note part="topology.violations" reason="imports_on_module_map">
          {t("architecture.sequence.note.imports_on_module_map")}
        </Note>
      </If>
      <If when={hiddenMarks().length > 0}>
        <Note part="topology.unplaced_marks" reason="deployment_undeclared">
          {t("architecture.topology.hidden", { count: hiddenMarks().length })}
        </Note>
      </If>
      <If when={layout().unplaced.length > 0}>
        <Note part="topology.unplaced" reason="deployment_undeclared">
          <View class="gap-1">
            <Text class="text-[13px] font-medium text-strong">
              {t("architecture.topology.unplaced", { count: layout().unplaced.length })}
            </Text>
            <Each of={layout().unplaced} key={(id) => id}>
              {(id) => {
                const rel = () => relationsMap().get(id())!;
                return (
                  <View class="flex-row items-center gap-1.5">
                    <RhBadge tone="neutral" mono label={rel().kind} />
                    <Text class="text-[13px] text-foreground">
                      {names().get(rel().source) ?? rel().source} → {names().get(rel().target) ?? rel().target}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </Note>
      </If>

      <View class="flex-1 flex-row gap-3 min-h-0">
        <ArchitectureSceneCanvas
          sceneKey={`topo:${props.map.commit}:${props.base}:${props.legacy}`}
          label={t("architecture.topology.label")}
          scene={layout().scene}
          view={boxView}
          selected={props.selectedId}
          onSelect={props.onSelect}
          legend={topologyLegend(layout().base)}
        />
        <RhCard class="w-80 shrink-0 p-3">
          <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
            {props.side}
            <If
              when={selected()}
              else={<Text class="text-[12px] text-muted-foreground">{t("architecture.map.pick")}</Text>}
            >
              {(sel) => {
                const runsIn = sel().kind === "process" ? processNamespace(props.map, sel().id) : null;
                const where = TOPOLOGY_KINDS.has(sel().kind) ? null : placement()(sel().id);
                const mounter =
                  sel().kind === "mount"
                    ? props.map.relations.find((r) => r.kind === "mounts" && r.target === sel().id)?.source ?? null
                    : null;
                return (
                  <NodeDetails
                    map={props.map}
                    layer={props.layer}
                    pullRequest={props.pullRequest}
                    nodeId={sel().id}
                    onModule={props.onModule}
                  >
                    <If when={runsIn !== null}>
                      <Text class="text-[13px] text-foreground">
                        {t("architecture.topology.in", { name: names().get(runsIn!) ?? runsIn! })}
                      </Text>
                    </If>
                    <If when={where?.kind === "process"}>
                      <Text class="text-[13px] text-foreground">
                        {t("architecture.sequence.runsIn", {
                          place:
                            names().get((where as { readonly process: string }).process)
                            ?? (where as { readonly process: string }).process,
                        })}
                      </Text>
                    </If>
                    <If when={sel().kind === "namespace"}>
                      <View class="rounded border border-hairline bg-recessed p-2">
                        <DetailRow label={t("architecture.topology.type")} value={sel().namespace!.type} />
                      </View>
                    </If>
                    <If when={sel().kind === "mount"}>
                      <View class="gap-1 rounded border border-hairline bg-recessed p-2">
                        <DetailRow
                          label={t("architecture.topology.order")}
                          value={String(sel().mount!.order)}
                        />
                        <DetailRow
                          label={t("architecture.topology.path")}
                          value={`${mountPath(sel().mount!.source)} → ${mountPath(sel().mount!.target)}`}
                        />
                        <DetailRow label={t("architecture.topology.mode")} value={sel().mount!.mode} />
                        <If when={mounter !== null}>
                          <DetailRow
                            label={t("architecture.topology.mounter")}
                            value={names().get(mounter!) ?? mounter!}
                          />
                        </If>
                      </View>
                    </If>
                    <If when={sel().kind === "namespace" || sel().kind === "mount"}>
                      <View class="gap-1">
                        <InspectorSectionHeading title={t("architecture.topology.writers")} />
                        <If
                          when={selectedWriters().length > 0}
                          else={
                            <Text class="text-[12px] text-muted-foreground">
                              {t("architecture.topology.noWriter")}
                            </Text>
                          }
                        >
                          <Each of={selectedWriters()} key={(w) => w.id}>
                            {(rel) => (
                              <Text class="text-[13px] text-foreground">
                                {names().get(rel().source) ?? rel().source}
                              </Text>
                            )}
                          </Each>
                        </If>
                      </View>
                    </If>
                    <If when={sel().kind === "process" && selectedBox() && selectedBox()!.members.length > 0}>
                      <View class="gap-1">
                        <InspectorSectionHeading
                          title={t("architecture.topology.deployed", {
                            count: selectedBox()!.members.length,
                          })}
                        />
                        <Each of={selectedBox()?.members ?? []} key={(m) => m.id}>
                          {(member) => {
                            const s = () => nodeSize(props.map, member().id);
                            return (
                              <Text class="text-[13px] text-foreground">
                                {member().name}
                                {s()
                                  ? ` · ${t("architecture.map.sizeValue", { lines: s()!.lines, files: s()!.files })}`
                                  : ""}
                              </Text>
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                  </NodeDetails>
                );
              }}
            </If>
          </Scroll>
        </RhCard>
      </View>
    </View>
  );
}
