import { Scroll, Text, View, type JSX } from "nsh";
import { flowSteps, type ArchitectureMapNodeV1, type ArchitectureMapV1 } from "../../contracts/src/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { RhBadge, RhButton, RhCard } from "../../ui";
import {
  FixCommand,
  FactList,
  InspectorSectionHeading,
  NodeDetails,
  nodeSize,
  violationFacts,
  counted,
} from "./ArchitectureMapParts";
import {
  ArchitectureSceneCanvas,
  type SceneBoxSlot,
  type SceneBoxVisual,
  type SceneLegendEntry,
} from "./ArchitectureSceneCanvas";
import { compactLines } from "./architecture-layers-layout";
import {
  archctxCode,
  capabilityOwners,
  impactPaths,
  impactTargets,
  modulesLayerView,
  type MapLayerId,
  type ModuleMark,
} from "./architecture-map-layers";
import {
  domainId,
  layoutModules,
  markUndeclared,
  type ModulesLayout,
  type UndeclaredEnd,
} from "./architecture-modules-layout";
import type { SceneBox } from "./architecture-scene";

type Direction = "in" | "out";
type Neighbour = Direction | "both";

const GLYPH: Readonly<Record<Neighbour, string>> = { in: "←", out: "→", both: "⇄" };
const SLOT_LAYERS: readonly MapLayerId[] = ["changes", "violations", "pull_requests", "tests", "decisions"];
type TestsEntry = Extract<ArchitectureMapV1["layers"]["tests"], { state: "ok" }>["capabilities"][number];

interface Slot extends SceneBoxSlot {
  readonly layer: MapLayerId;
}

interface ModuleSignals {
  readonly changes: ModuleMark | undefined;
  readonly violations: number;
  readonly pullRequests: readonly number[];
  readonly tests: TestsEntry | undefined;
  readonly decisions: number;
}

function moduleSignals(map: ArchitectureMapV1): ReadonlyMap<string, ModuleSignals> {
  const changes = modulesLayerView(map, "changes").marks;
  const violations = modulesLayerView(map, "violations").marks;
  const decisions = modulesLayerView(map, "decisions").marks;
  const { pull_requests: pullRequests, tests } = map.layers;
  const touching = (pullRequests.state === "ok" ? pullRequests.pull_requests : []).map((item) => ({
    number: item.number,
    marks: modulesLayerView(map, "pull_requests", item.number).marks,
  }));
  const results = new Map((tests.state === "ok" ? tests.capabilities : []).map((entry) => [entry.id, entry]));
  return new Map(
    map.nodes
      .filter((node) => node.kind === "capability")
      .map((node): [string, ModuleSignals] => [
        node.id,
        {
          changes: changes.get(node.id),
          violations: violations.get(node.id)?.count ?? 0,
          pullRequests: touching
            .filter((item) => item.marks.get(node.id)?.tone === "change")
            .map((item) => item.number),
          tests: results.get(node.id),
          decisions: decisions.get(node.id)?.count ?? 0,
        },
      ]),
  );
}

function slotsOf(signals: ModuleSignals, activeLayer: MapLayerId): Slot[] {
  const { changes, violations, pullRequests, tests, decisions } = signals;
  const commits = changes?.count ?? 0;
  const mark = changes?.atLeast ? "+" : "";
  return [
    {
      layer: "changes",
      active: activeLayer === "changes",
      tone: null,
      value: changes === undefined ? null : changes.count === null ? "↳" : commits > 0 ? `${commits}${mark}` : null,
    },
    {
      layer: "violations",
      active: activeLayer === "violations",
      tone: "danger",
      value: violations > 0 ? String(violations) : null,
    },
    {
      layer: "pull_requests",
      active: activeLayer === "pull_requests",
      tone: "info",
      value: pullRequests.length > 0 ? String(pullRequests.length) : null,
    },
    {
      layer: "tests",
      active: activeLayer === "tests",
      tone: tests !== undefined && tests.failed > 0 ? "danger" : null,
      value: tests === undefined ? null : tests.failed > 0 ? `${tests.failed}✕` : tests.no_result > 0 ? "?" : null,
    },
    {
      layer: "decisions",
      active: activeLayer === "decisions",
      tone: null,
      value: decisions > 0 ? String(decisions) : null,
    },
  ];
}

function modulesLegend(
  map: ArchitectureMapV1,
  layout: ModulesLayout,
  marks: { readonly routes: boolean; readonly cards: boolean; readonly selection: boolean },
  layer: MapLayerId,
): SceneLegendEntry[] {
  const stateRows = (kind: "neighbour" | "undeclared") =>
    (["out", "in", "both"] as const).map(
      (state): SceneLegendEntry => ({
        key: `${kind}-${state}`,
        swatch: "text",
        sampleText: GLYPH[state],
        text: t(`architecture.modules.legend.${kind}.${state}` as OperatorMessageKey),
      }),
    );

  return [
    ...(layout.edges.length > 0
      ? [{ key: "width", swatch: "text" as const, sampleText: "→", text: t("architecture.modules.legend.width") }]
      : []),
    ...(marks.routes
      ? [{ key: "undeclared", swatch: "undeclared" as const, text: t("architecture.layer.legend.undeclared") }]
      : []),
    ...(marks.selection ? stateRows("neighbour") : []),
    ...(marks.cards ? stateRows("undeclared") : []),
    ...(layout.externals.length > 0
      ? [{ key: "external", swatch: "external" as const, text: t("architecture.map.legend.external") }]
      : []),
    ...(map.sizes.state === "ok"
      ? [{ key: "lines", swatch: "text" as const, sampleText: "1.2k · 4", text: t("architecture.modules.legend.lines") }]
      : []),
    {
      key: "slots",
      swatch: "text",
      sampleText: SLOT_LAYERS.map((item) => {
        const label = t(`architecture.modules.slot.${item}` as OperatorMessageKey);
        return item === layer ? `[${label}]` : label;
      }).join(" "),
      text: "",
    },
  ];
}

interface CardRelation {
  readonly id: string;
  readonly direction: Direction;
  readonly other: string;
  readonly holder: string;
  readonly kind: string;
  readonly imports: number | null;
}

function cardRelations(map: ArchitectureMapV1, selected: string): CardRelation[] {
  const owners = capabilityOwners(map);
  const lift = (id: string) => owners.get(id) ?? id;
  const imports = new Map(
    map.dependencies.state === "ok"
      ? map.dependencies.edges.map((edge) => [`${edge.source}\n${edge.target}`, edge.imports])
      : [],
  );
  return map.relations.flatMap((relation): CardRelation[] => {
    const source = lift(relation.source);
    const target = lift(relation.target);
    const direction: Direction | null = source === selected ? "out" : target === selected ? "in" : null;
    if (direction === null) return [];
    return [
      {
        id: relation.id,
        direction,
        other: direction === "out" ? relation.target : relation.source,
        holder: direction === "out" ? target : source,
        kind: relation.kind,
        imports: source === target ? null : imports.get(`${source}\n${target}`) ?? null,
      },
    ];
  });
}

function neighboursOf(
  map: ArchitectureMapV1,
  layout: ModulesLayout,
  selected: string,
): ReadonlyMap<string, Neighbour> {
  const owners = capabilityOwners(map);
  const drawn = new Set([...layout.capabilities, ...layout.externals].map((node) => node.id));
  const lift = (id: string) => owners.get(id) ?? id;
  const result = new Map<string, Neighbour>();
  for (const relation of map.relations) {
    const source = lift(relation.source);
    const target = lift(relation.target);
    const direction: Direction | null =
      source === target ? null : source === selected ? "out" : target === selected ? "in" : null;
    const other = direction === "out" ? target : source;
    if (direction === null || !drawn.has(other)) continue;
    result.set(other, result.has(other) && result.get(other) !== direction ? "both" : direction);
  }
  return result;
}

function TodayCommits(props: { readonly map: ArchitectureMapV1; readonly ids: ReadonlySet<string> }) {
  const changes = () => props.map.layers.changes;
  const unavailableText = () => {
    const ch = changes();
    if (ch.state === "ok") return "";
    return ch.reason === "archctx_error"
      ? t("architecture.layer.changes.archctx_error", { code: archctxCode(ch) })
      : t(`architecture.layer.changes.${ch.reason}` as OperatorMessageKey);
  };
  const commits = () => {
    const ch = changes();
    return ch.state === "ok" ? ch.commits.filter((commit) => commit.nodes.some((id) => props.ids.has(id))) : [];
  };

  return (
    <If
      when={changes().state === "ok"}
      else={<Text class="text-[12px] text-muted-foreground">{unavailableText()}</Text>}
    >
      <If
        when={commits().length > 0}
        else={<Text class="text-[12px] text-muted-foreground">{t("architecture.modules.changes.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={commits()} key={(c) => c.sha}>
            {(commit) => (
              <Text class="text-[12px] text-foreground">
                <Text style={{ fontFamily: FONT_MONO }}>{commit().sha.slice(0, 7)}</Text> {commit().subject}
              </Text>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

function PullRequestImpact(props: {
  readonly map: ArchitectureMapV1;
  readonly pullRequest: number | null;
  readonly ids: ReadonlySet<string>;
  readonly capability: string;
}) {
  const pullRequests = () => props.map.layers.pull_requests;
  const chosen = () => {
    const pr = pullRequests();
    return pr.state === "ok" ? pr.pull_requests.find((item) => item.number === props.pullRequest) ?? null : null;
  };
  const prFacts = () => {
    const item = chosen();
    if (!item || item.impact.state !== "ok") return [];
    const impact = item.impact;
    const names = new Map(props.map.nodes.map((node) => [node.id, node.name]));
    const owners = capabilityOwners(props.map);
    const out: { readonly key: string; readonly text: string }[] = [];
    const files = impactPaths(impact, props.ids);
    if (files > 0) {
      out.push({
        key: "files",
        text: t("architecture.modules.impact.files", {
          files: counted(files, "file", impact.truncated.paths),
        }),
      });
    }
    const targets = [...props.ids].flatMap((id) => impactTargets(impact, id)).filter((id) => !props.ids.has(id));
    if (targets.length > 0) {
      out.push({
        key: "targets",
        text: t("architecture.layer.node.dependent", {
          names: [...new Set(targets)].map((id) => names.get(id) ?? id).join(", "),
        }),
      });
    }
    const flows = new Map(props.map.flows.map((flow) => [flow.id, flow]));
    for (const stepItem of impact.flow_steps.items ?? []) {
      const flow = flows.get(stepItem.flow);
      if (flow === undefined || flow.applicability !== "required") continue;
      const steps = flowSteps(flow);
      const index = steps.findIndex(
        (entry) => entry.outcome === stepItem.outcome && entry.step.id === stepItem.step,
      );
      const participants = new Map(flow.participants.map((p) => [p.id, p.node]));
      const step = steps[index]?.step;
      if (step !== undefined && [step.from, step.to].some((id) => props.ids.has(participants.get(id)!))) {
        out.push({
          key: `step-${stepItem.flow}-${stepItem.outcome ?? ""}-${stepItem.step}`,
          text: t("architecture.modules.impact.step", { flow: flow.name, step: index + 1 }),
        });
      }
    }
    const downstream = [
      ...new Set(
        impact.dependents
          .filter((entry) => props.ids.has(entry.touched))
          .flatMap((entry) => owners.get(entry.id) ?? []),
      ),
    ].filter((id) => id !== props.capability);
    if (downstream.length > 0) {
      out.push({
        key: "downstream",
        text: t("architecture.modules.impact.downstream", {
          count: downstream.length,
          names: downstream.map((id) => names.get(id) ?? id).join(", "),
        }),
      });
    }
    return out;
  };

  if (pullRequests().state === "unavailable") {
    const reason = (pullRequests() as { readonly reason: string }).reason;
    return (
      <Text class="text-[12px] text-muted-foreground">
        {t(`architecture.layer.pull_requests.${reason}` as OperatorMessageKey)}
      </Text>
    );
  }
  const c = chosen();
  if (!c) return <Text class="text-[12px] text-muted-foreground">{t("architecture.inspector.none")}</Text>;
  if (c.impact.state === "unavailable") {
    return (
      <Text class="text-[12px] text-muted-foreground">
        {c.impact.reason === "archctx_error"
          ? t("architecture.layer.pull_requests.pr.archctx_error", { code: archctxCode(c.impact) })
          : t(`architecture.layer.pull_requests.pr.${c.impact.reason}` as OperatorMessageKey)}
      </Text>
    );
  }
  return (
    <If
      when={prFacts().length > 0}
      else={
        <Text class="text-[12px] text-muted-foreground">
          {t("architecture.modules.impact.none", { number: c.number })}
        </Text>
      }
    >
      <View class="gap-1">
        <Each of={prFacts()} key={(f) => f.key}>
          {(f) => <Text class="text-[12px] text-foreground">{f().text}</Text>}
        </Each>
      </View>
    </If>
  );
}

function ModuleDetails(props: {
  readonly map: ArchitectureMapV1;
  readonly pullRequest: number | null;
  readonly node: ArchitectureMapNodeV1;
  readonly relations: readonly CardRelation[];
  readonly onModule: (id: string) => void;
}) {
  const names = () => new Map(props.map.nodes.map((entry) => [entry.id, entry.name]));
  const ids = () => {
    const owners = capabilityOwners(props.map);
    return new Set(props.map.nodes.flatMap((entry) => (owners.get(entry.id) === props.node.id ? [entry.id] : [])));
  };
  const size = () => nodeSize(props.map, props.node.id);
  const facts = () => violationFacts(props.map, ids(), names());
  const parts = () => [...new Set(facts().flatMap((fact) => fact.part ?? []))];
  const decisions = () => props.map.layers.decisions.items.filter((item) => item.applies_to.some((id) => ids().has(id)));
  const testEntry = () =>
    props.map.layers.tests.state === "ok"
      ? props.map.layers.tests.capabilities.find((item) => item.id === props.node.id) ?? null
      : null;

  return (
    <View testID="arch-module-details" class="gap-2">
      <Text class="text-[11px] font-semibold text-brand-text">{props.node.domain ?? ""}</Text>
      <Text class="text-[15px] font-semibold text-strong">{props.node.name}</Text>
      <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
        {props.node.id}
        {props.map.sizes.state === "ok"
          ? ` · ${
              size() === null
                ? t("architecture.map.noSize")
                : t("architecture.map.sizeValue", { lines: size()!.lines, files: size()!.files })
            }`
          : ""}
      </Text>

      <InspectorSectionHeading title={t("architecture.layer.changes")} />
      <TodayCommits map={props.map} ids={ids()} />

      <InspectorSectionHeading title={t("architecture.layer.violations")} />
      <If
        when={facts().length > 0}
        else={<Text class="text-[12px] text-muted-foreground">{t("architecture.inspector.none")}</Text>}
      >
        <FactList facts={facts()} layer="violations" source />
      </If>

      <InspectorSectionHeading
        title={
          props.pullRequest === null
            ? t("architecture.layer.pull_requests")
            : t("architecture.modules.impact.title", { number: props.pullRequest })
        }
      />
      <PullRequestImpact
        map={props.map}
        pullRequest={props.pullRequest}
        ids={ids()}
        capability={props.node.id}
      />

      <InspectorSectionHeading title={t("architecture.layer.tests")} />
      <If
        when={props.map.layers.tests.state === "ok"}
        else={
          <Text class="text-[12px] text-muted-foreground">
            {t(
              `architecture.layer.tests.${(props.map.layers.tests as { readonly reason: string }).reason}` as OperatorMessageKey,
            )}
          </Text>
        }
      >
        <If
          when={testEntry()}
          else={<Text class="text-[12px] text-muted-foreground">{t("architecture.modules.tests.none")}</Text>}
        >
          {(entry) => (
            <Text class="text-[12px] text-foreground">
              {t("architecture.layer.node.tests", {
                files: entry().files,
                passed: entry().passed,
                failed: entry().failed,
                skipped: entry().skipped,
                noResult: entry().no_result,
              })}
            </Text>
          )}
        </If>
      </If>

      <InspectorSectionHeading title={t("architecture.layer.decisions")} />
      <If
        when={decisions().length > 0}
        else={<Text class="text-[12px] text-muted-foreground">{t("architecture.inspector.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={decisions()} key={(item) => item.id}>
            {(item) => (
              <Text class="text-[12px] text-foreground">
                {item().status === null
                  ? item().title
                  : t("architecture.layer.node.decision", { title: item().title, status: item().status! })}{" "}
                · <Text style={{ fontFamily: FONT_MONO }}>{item().path}</Text>
              </Text>
            )}
          </Each>
        </View>
      </If>

      <If when={parts().length > 0}>
        <View class="gap-1.5">
          <InspectorSectionHeading title={t("architecture.modules.fix")} />
          <Each of={parts()} key={(part) => part}>
            {(part) => <FixCommand part={part()} />}
          </Each>
        </View>
      </If>

      <RhButton
        testID="arch-open-module"
        size="sm"
        variant="outline"
        label={t("architecture.map.open")}
        onPress={() => props.onModule(props.node.id)}
      />

      <InspectorSectionHeading
        title={t("architecture.modules.relations", { count: props.relations.length })}
      />
      <If
        when={props.relations.length > 0}
        else={<Text class="text-[12px] text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={props.relations} key={(r) => r.id}>
            {(row) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <RhBadge
                  tone="neutral"
                  mono
                  label={t(`architecture.modules.direction.${row().direction}` as OperatorMessageKey)}
                />
                <Text class="text-[12px] text-foreground">
                  {names().get(row().other) ?? row().other}
                  {row().holder !== row().other && row().holder !== props.node.id
                    ? ` (${names().get(row().holder) ?? row().holder})`
                    : ""}
                </Text>
                <RhBadge tone="neutral" mono label={row().kind} />
                <If when={row().imports !== null}>
                  <Text class="text-[11px] text-muted-foreground tabular-nums" style={{ fontFamily: FONT_MONO }}>
                    · {t("architecture.map.imports", { count: row().imports! })}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function ArchitectureModules(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly side?: JSX.Element;
  readonly onModule: (id: string) => void;
}) {
  const layout = () => layoutModules(props.map);
  const view = () => modulesLayerView(props.map, props.layer, props.pullRequest);
  const marked = () => markUndeclared(layout(), view().edges);
  const nodes = () => new Map(props.map.nodes.map((node) => [node.id, node]));
  const sizes = () =>
    new Map(
      props.map.sizes.state === "ok"
        ? props.map.sizes.nodes.map((entry) => [entry.id, { lines: entry.lines, files: entry.files }])
        : [],
    );
  const signals = () => moduleSignals(props.map);
  const selected = () => (props.selectedId === null ? null : nodes().get(props.selectedId) ?? null);
  const relations = () => {
    const sel = selected();
    return sel === null ? [] : cardRelations(props.map, sel.id);
  };
  const neighbours = () => {
    const sel = selected();
    return sel === null ? new Map<string, Neighbour>() : neighboursOf(props.map, layout(), sel.id);
  };

  const boxView = (box: SceneBox): SceneBoxVisual => {
    if (box.parent === null && box.kind === "frame") {
      const domain = box.id.slice(domainId("").length);
      return { role: "domain", selection: null, title: domain };
    }
    const node = nodes().get(box.id)!;
    const neighbour = neighbours().get(node.id) ?? null;
    const dimmed = props.selectedId !== null && node.id !== props.selectedId && neighbour === null;
    const mark = marked().cards.get(node.id) ?? null;
    const size = sizes().get(node.id) ?? null;
    if (node.kind === "external-system") {
      return {
        role: "external",
        selection: node.id,
        title: node.name,
        dashed: true,
        dimmed,
        directionBadge: neighbour ? GLYPH[neighbour] : null,
      };
    }
    const cardSlots = slotsOf(signals().get(node.id)!, props.layer);
    const activeAlert = cardSlots.find((s) => s.layer === props.layer && s.value !== null)?.tone ?? null;
    return {
      role: "module",
      selection: node.id,
      title: node.name,
      subtitle: size === null ? null : `${compactLines(size.lines)} · ${compactLines(size.files)}`,
      tone: activeAlert,
      slots: cardSlots,
      directionBadge: neighbour ? GLYPH[neighbour] : null,
      undeclaredBadge: mark ? GLYPH[mark] : null,
      dimmed,
      deprecated: node.status === "deprecated",
    };
  };

  const marks = () => ({
    routes: marked().scene !== layout().scene,
    cards: marked().cards.size > 0,
    selection: neighbours().size > 0,
  });

  const emphasis = () => {
    const sel = selected();
    if (sel === null) return null;
    return sel.kind === "capability" ? domainId(sel.domain!) : sel.id;
  };

  return (
    <View testID="arch-view-modules" class="flex-1 flex-row gap-3 min-h-0">
      <ArchitectureSceneCanvas
        sceneKey={`modules:${props.map.commit}`}
        label={t("architecture.map.label")}
        scene={marked().scene}
        view={boxView}
        selected={props.selectedId}
        emphasis={emphasis()}
        onSelect={props.onSelect}
        legend={modulesLegend(props.map, layout(), marks(), props.layer)}
      />
      <RhCard class="w-80 shrink-0 p-3">
        <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
          {props.side}
          <If
            when={selected()}
            else={
              <View class="gap-1">
                <Text class="text-[12px] text-muted-foreground">{t("architecture.map.pick")}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {t("architecture.map.counts", {
                    nodes: counted(props.map.nodes.length, "node"),
                    relations: counted(props.map.relations.length, "relation"),
                  })}
                </Text>
              </View>
            }
          >
            {(sel) => (
              <If
                when={sel().kind === "capability"}
                else={
                  <NodeDetails
                    map={props.map}
                    layer={props.layer}
                    pullRequest={props.pullRequest}
                    nodeId={sel().id}
                    onModule={props.onModule}
                  />
                }
              >
                <ModuleDetails
                  map={props.map}
                  pullRequest={props.pullRequest}
                  node={sel()}
                  relations={relations()}
                  onModule={props.onModule}
                />
              </If>
            )}
          </If>
        </Scroll>
      </RhCard>
    </View>
  );
}
