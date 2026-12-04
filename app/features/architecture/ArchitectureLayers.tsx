import { Scroll, Text, View } from "nsh";
import type { ArchitectureMapV1 } from "../../contracts/src/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { RhBadge, RhButton, RhCard } from "../../ui";
import {
  Gap,
  InspectorSectionHeading,
  Note,
} from "./ArchitectureMapParts";
import {
  ArchitectureSceneCanvas,
  type SceneBoxVisual,
  type SceneLegendEntry,
} from "./ArchitectureSceneCanvas";
import { saveSceneSvg } from "./architecture-api";
import {
  bandLabelId,
  compactLines,
  layoutLayers,
  type LayerBand,
  type LayerLane,
} from "./architecture-layers-layout";
import { archctxCode } from "./architecture-map-layers";
import type { SceneBox } from "./architecture-scene";

const SIZE_BARS = 7;
const bandLabel = (band: LayerBand) => `L${band.index} ${band.layer}`;
const memberNames = (band: LayerBand) => band.members.map((member) => member.node.name).join(" · ");

function layersLegend(map: ArchitectureMapV1): SceneLegendEntry[] {
  return [
    { key: "code", swatch: "line", text: t("architecture.map.legend.code") },
    { key: "runtime", swatch: "dashed", text: t("architecture.layers.legend.runtime") },
    ...(map.sizes.state === "ok"
      ? [{ key: "lines", swatch: "text" as const, sampleText: "1.2k", text: t("architecture.layers.legend.lines") }]
      : []),
  ];
}

function sceneLines(boxBands: ReadonlyMap<string, LayerBand>): (box: SceneBox) => readonly string[] {
  return (box) => {
    const band = boxBands.get(box.id)!;
    if (box.id !== band.layer) return [bandLabel(band)];
    return [
      band.layer,
      [...(band.lines === null ? [] : [compactLines(band.lines)]), memberNames(band)]
        .filter(Boolean)
        .join(" · "),
    ];
  };
}

function SizeBars(props: { readonly band: LayerBand }) {
  const sized = () => props.band.members.filter((member) => (member.lines ?? 0) > 0);
  const rows = () => {
    const list = sized();
    if (list.length === 0) return [];
    const shown = list.slice(0, SIZE_BARS);
    const rest = list.slice(SIZE_BARS);
    return [
      ...shown.map((member) => ({ key: member.node.id, name: member.node.name, lines: member.lines! })),
      ...(rest.length > 0
        ? [
            {
              key: "rest",
              name: t("architecture.layers.rest", { count: rest.length }),
              lines: rest.reduce((sum, member) => sum + member.lines!, 0),
            },
          ]
        : []),
    ];
  };
  const maxLines = () => Math.max(1, ...rows().map((r) => r.lines));

  return (
    <If
      when={rows().length > 0}
      else={<Text class="text-[12px] text-muted-foreground">{t("architecture.map.noSize")}</Text>}
    >
      <View class="gap-1.5">
        <Each of={rows()} key={(r) => r.key}>
          {(row) => (
            <View class="gap-0.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[12px] text-foreground truncate">{row().name}</Text>
                <Text class="text-[11px] text-muted-foreground tabular-nums" style={{ fontFamily: FONT_MONO }}>
                  {compactLines(row().lines)}
                </Text>
              </View>
              <View class="h-1.5 w-full rounded bg-recessed overflow-hidden">
                <View
                  class="h-1.5 rounded bg-rh-accent"
                  style={{ width: `${Math.round((row().lines / maxLines()) * 100)}%` }}
                />
              </View>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

function LayerDirectionGap(props: {
  readonly direction: Extract<ArchitectureMapV1["layers"]["violations"]["layer_direction"], { readonly state: "unavailable" }>;
}) {
  const reason = () =>
    props.direction.reason === "archctx_error"
      ? t("architecture.layer.reason.archctx_error", { code: archctxCode(props.direction) })
      : t(`architecture.layer.reason.${props.direction.reason}` as OperatorMessageKey);
  return (
    <Gap part="layer_direction" reason={props.direction.reason}>
      {t("architecture.layer.violations.gap", {
        part: t("architecture.layer.violations.layer_direction.label"),
        reason: reason(),
      })}
    </Gap>
  );
}

function LayerDirectionViolations(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: string;
}) {
  const direction = () => props.map.layers.violations.layer_direction;
  const pairs = () => {
    const dir = direction();
    if (dir.state !== "ok") return [];
    const grouped = new Map<string, { source: string; target: string; imports: number }>();
    for (const edge of dir.edges) {
      if (edge.source_layer !== props.layer && edge.target_layer !== props.layer) continue;
      const key = `${edge.source_layer}\n${edge.target_layer}`;
      const pair = grouped.get(key) ?? { source: edge.source_layer, target: edge.target_layer, imports: 0 };
      grouped.set(key, { ...pair, imports: pair.imports + edge.imports });
    }
    return [...grouped.values()];
  };

  const unavailableDir = () => {
    const dir = direction();
    return dir.state === "unavailable" ? dir : null;
  };

  return (
    <If
      when={unavailableDir()}
      else={
        <View class="gap-1.5">
          <If
            when={pairs().length > 0}
            else={<Text class="text-[12px] text-muted-foreground">{t("architecture.layers.violations.none")}</Text>}
          >
            <Each of={pairs()} key={(p) => `${p.source}->${p.target}`}>
              {(pair) => (
                <View class="flex-row items-center gap-2">
                  <Text class="text-[12px] text-foreground">
                    {pair().source} → {pair().target}
                  </Text>
                  <Text class="text-[11px] tabular-nums" style={{ fontFamily: FONT_MONO }}>
                    {String(pair().imports)}
                  </Text>
                  <RhBadge tone="danger" label={t("architecture.layers.violation")} />
                </View>
              )}
            </Each>
          </If>
          <Text class="text-[11px] text-muted-foreground">
            {t("architecture.layers.checked", {
              imports: direction().state === "ok" ? (direction() as { readonly imports: number }).imports : 0,
            })}
          </Text>
        </View>
      }
    >
      {(dir) => <LayerDirectionGap direction={dir()} />}
    </If>
  );
}

function LayerDetails(props: {
  readonly map: ArchitectureMapV1;
  readonly band: LayerBand;
  readonly lanes: readonly LayerLane[];
}) {
  return (
    <View testID="arch-layer-details" class="gap-2">
      <Text class="text-[11px] font-semibold text-brand-text">{`L${props.band.index}`}</Text>
      <Text class="text-[15px] font-semibold text-strong">{props.band.layer}</Text>
      <If when={props.band.files !== null}>
        <Text class="text-[12px] text-muted-foreground">
          {t("architecture.map.sizeValue", { lines: props.band.lines!, files: props.band.files! })}
        </Text>
      </If>

      <InspectorSectionHeading
        title={t("architecture.modules.relations", { count: props.lanes.length })}
      />
      <If
        when={props.lanes.length > 0}
        else={<Text class="text-[12px] text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={props.lanes} key={(lane) => lane.route.id}>
            {(lane) => {
              const direction = () => (lane().side === "right" ? "out" : "in");
              return (
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <RhBadge
                    tone={lane().dashed ? "neutral" : "info"}
                    mono
                    label={t(`architecture.modules.direction.${direction()}` as OperatorMessageKey)}
                  />
                  <Text class="text-[12px] text-foreground">
                    {direction() === "out" ? lane().target : lane().source}
                  </Text>
                  <If when={lane().protocols.length > 0}>
                    <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                      · {lane().protocols.join(" · ")}
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={props.map.sizes.state === "ok"}>
        <View class="gap-1.5">
          <InspectorSectionHeading title={t("architecture.layers.size")} />
          <SizeBars band={props.band} />
        </View>
      </If>

      <InspectorSectionHeading title={t("architecture.layer.violations.layer_direction.label")} />
      <LayerDirectionViolations map={props.map} layer={props.band.layer} />

      <InspectorSectionHeading
        title={t("architecture.layers.members", { count: props.band.members.length })}
      />
      <View class="gap-1">
        <Each of={props.band.members} key={(m) => m.node.id}>
          {(member) => (
            <Text class="text-[12px] text-foreground">
              {member().node.name} <Text class="text-muted-foreground">{member().node.kind}</Text>
            </Text>
          )}
        </Each>
      </View>
    </View>
  );
}

export function ArchitectureLayers(props: {
  readonly map: ArchitectureMapV1;
  readonly selectedId: string | null;
  readonly onSelect: (layer: string | null) => void;
}) {
  const order = () => props.map.layer_order;
  if (order().state === "unavailable") {
    const unavailable = order() as Extract<ArchitectureMapV1["layer_order"], { state: "unavailable" }>;
    return (
      <View testID="arch-view-layers" class="flex-1 p-4">
        <Gap part="layer_order" reason={unavailable.reason}>
          {t(`architecture.layers.${unavailable.reason}` as OperatorMessageKey)}
        </Gap>
      </View>
    );
  }

  const layers = () => (order() as { readonly state: "ok"; readonly layers: readonly string[] }).layers;
  const layout = () => layoutLayers(props.map, layers());
  const selectedBand = () => layout().bands.find((item) => item.layer === props.selectedId) ?? null;
  const selectedLayer = () => selectedBand()?.layer ?? null;
  const scene = () => layout().scene(selectedLayer());
  const lanes = () => layout().lanes(selectedLayer());
  const unlayered = () => props.map.nodes.filter((node) => node.layer === null).length;
  const boxBands = () =>
    new Map(
      layout().bands.flatMap((item) => [
        [bandLabelId(item.layer), item] as const,
        [item.layer, item] as const,
      ]),
    );

  const boxView = (box: SceneBox): SceneBoxVisual => {
    const item = boxBands().get(box.id)!;
    if (box.id === item.layer) {
      return {
        role: "layer",
        selection: item.layer,
        title: item.layer,
        subtitle:
          item.members.length === 0
            ? t("architecture.layers.empty")
            : [item.lines !== null ? compactLines(item.lines) : "", memberNames(item)]
                .filter(Boolean)
                .join(" · "),
      };
    }
    return {
      role: "label",
      selection: null,
      title: bandLabel(item),
    };
  };

  return (
    <View testID="arch-view-layers" class="flex-1 flex-col gap-3 min-h-0">
      <View class="flex-row items-center justify-between gap-2 rounded-md border border-hairline bg-recessed px-3 py-2">
        <Text class="text-[12px] text-muted-foreground">
          {t("architecture.layers.provenance", { version: props.map.archctx_version })}
        </Text>
        <RhButton
          testID="arch-layers-export"
          size="sm"
          variant="outline"
          label={t("architecture.layers.export")}
          onPress={() =>
            saveSceneSvg(`layers-${props.map.commit.slice(0, 7)}.svg`, scene(), sceneLines(boxBands()))
          }
        />
      </View>

      <View class="flex-1 flex-row gap-3 min-h-0">
        <ArchitectureSceneCanvas
          sceneKey={`layers:${props.map.commit}:${selectedLayer() ?? ""}`}
          label={t("architecture.layers.label")}
          scene={scene()}
          view={boxView}
          selected={selectedLayer()}
          onSelect={props.onSelect}
          legend={layersLegend(props.map)}
        />
        <RhCard class="w-80 shrink-0 p-3">
          <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
            <If when={props.map.sizes.state === "unavailable"}>
              <Gap
                part="sizes"
                reason={(props.map.sizes as { readonly reason: string }).reason}
              >
                {t(
                  `architecture.map.sizes.${(props.map.sizes as { readonly reason: string }).reason}` as OperatorMessageKey,
                )}
              </Gap>
            </If>
            <If when={unlayered() > 0}>
              <Note part="layers.unlayered" reason="node_layer_undeclared">
                {t("architecture.layers.unlayered", { count: unlayered() })}
              </Note>
            </If>
            <If
              when={selectedBand()}
              else={<Text class="text-[12px] text-muted-foreground">{t("architecture.layers.pick")}</Text>}
            >
              {(band) => <LayerDetails map={props.map} band={band()} lanes={lanes()} />}
            </If>
          </Scroll>
        </RhCard>
      </View>
    </View>
  );
}
