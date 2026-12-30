import { computed, Scroll, Text, View, type JSX } from "nsh";
import { flowSteps, type ArchitectureMapNodeV1, type ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Separator } from "../../ui";
import {
  atCommit,
  FixCommand,
  FactList,
  InspectorSectionHeading,
  NodeDetails,
  noViolations,
  nodeSize,
  violationFacts,
  counted,
} from "./ArchitectureMapParts";
import {
  ArchitectureDiagram,
  type SceneBoxVisual,
  type SceneLegendEntry,
  type SceneMark,
} from "./ArchitectureDiagram";
import { compactLines } from "./architecture-layers-layout";
import {
  archctxCode,
  capabilityOwners,
  impactPaths,
  impactTargets,
  modulesLayerView,
  type MapLayerId,
  type ModulesLayerView,
} from "./architecture-map-layers";
import {
  domainId,
  layoutModules,
  markUndeclared,
  type ModulesLayout,
} from "./architecture-modules-layout";
import type { SceneBox } from "./architecture-scene";
import { graphKey, worktreeModuleMarks } from "./architecture-worktree";

type Direction = "in" | "out";
type Neighbour = Direction | "both";

const GLYPH: Readonly<Record<Neighbour, string>> = { in: "←", out: "→", both: "⇄" };
/** Marks a module that archctx says depends on a changed module. */
const DEPENDENT = "↳";

/** The value of the active layer on each card that it marks. */
function cardMarks(map: ArchitectureMapV1, layer: MapLayerId, view: ModulesLayerView): ReadonlyMap<string, SceneMark> {
  const { tests } = map.layers;
  const results = new Map(tests.state === "ok" ? tests.capabilities.map((entry) => [entry.id, entry]) : []);
  return new Map(
    [...view.marks].map(([id, mark]): [string, SceneMark] => {
      const result = layer === "tests" ? results.get(id) : undefined;
      const label =
        result !== undefined
          ? result.failed > 0
            ? `✕ ${result.failed}`
            : mark.tone === "success"
              ? `✓ ${result.passed}`
              : `? ${result.no_result}`
          : mark.count === null
            ? DEPENDENT
            : `${mark.count}${mark.atLeast ? "+" : ""}`;
      return [id, { tone: mark.tone, label }];
    }),
  );
}

function modulesLegend(
  layout: ModulesLayout,
  marks: {
    readonly routes: boolean;
    readonly cards: boolean;
    readonly selection: boolean;
    readonly layer: boolean;
    readonly dependents: boolean;
    readonly worktree: boolean;
  },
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
    ...(marks.worktree
      ? [{ key: "worktree", swatch: "text" as const, sampleText: "+1 1?", text: t("architecture.worktree.legend") }]
      : []),
    ...(marks.layer
      ? [
          {
            key: "mark",
            swatch: "text" as const,
            sampleText: layer === "tests" ? "✓ ✕ ?" : "3",
            text: t(`architecture.modules.legend.mark.${layer}` as OperatorMessageKey),
          },
        ]
      : []),
    ...(marks.dependents
      ? [{ key: "dependent", swatch: "text" as const, sampleText: "↳", text: t("architecture.modules.legend.dependent") }]
      : []),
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
      else={<Text class="text-xs text-muted-foreground">{unavailableText()}</Text>}
    >
      <If
        when={commits().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.modules.changes.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={commits()} key={(c) => c.sha}>
            {(commit) => (
              <Text class="text-sm text-foreground">
                <Text class="font-mono">{commit().sha.slice(0, 7)}</Text> {commit().subject}
              </Text>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

/** A plain function, not a component: a component body runs one time, so it would keep the first pull request. */
function pullRequestImpact(props: {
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
      <Text class="text-xs text-muted-foreground">
        {t(`architecture.layer.pull_requests.${reason}` as OperatorMessageKey)}
      </Text>
    );
  }
  const c = chosen();
  if (!c) return <Text class="text-xs text-muted-foreground">{t("architecture.inspector.none")}</Text>;
  if (c.impact.state === "unavailable") {
    return (
      <Text class="text-xs text-muted-foreground">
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
        <Text class="text-xs text-muted-foreground">
          {t("architecture.modules.impact.none", { number: c.number })}
        </Text>
      }
    >
      <View class="gap-1">
        <Each of={prFacts()} key={(f) => f.key}>
          {(f) => <Text class="text-sm text-foreground">{f().text}</Text>}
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
  readonly onOpenDoc?: (path: string) => void;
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
      <Text class="text-xs font-semibold text-brand-text">{props.node.domain ?? ""}</Text>
      <Text class="text-base font-semibold text-strong">{props.node.name}</Text>
      <Text class="font-mono text-xs text-muted-foreground">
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

      <InspectorSectionHeading title={atCommit(t("architecture.layer.violations"), props.map)} />
      <If
        when={facts().length > 0}
        else={<Text class="text-xs text-muted-foreground">{noViolations(props.map)}</Text>}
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
      {pullRequestImpact({
        map: props.map,
        pullRequest: props.pullRequest,
        ids: ids(),
        capability: props.node.id,
      })}

      <InspectorSectionHeading title={t("architecture.layer.tests")} />
      <If
        when={props.map.layers.tests.state === "ok"}
        else={
          <Text class="text-xs text-muted-foreground">
            {t(
              `architecture.layer.tests.${(props.map.layers.tests as { readonly reason: string }).reason}` as OperatorMessageKey,
            )}
          </Text>
        }
      >
        <If
          when={testEntry()}
          else={<Text class="text-xs text-muted-foreground">{t("architecture.modules.tests.none")}</Text>}
        >
          {(entry) => (
            <Text class="text-sm text-foreground">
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
        else={<Text class="text-xs text-muted-foreground">{t("architecture.inspector.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={decisions()} key={(item) => item.id}>
            {(item) => {
              const label = () =>
                item().status === null
                  ? item().title
                  : t("architecture.layer.node.decision", { title: item().title, status: item().status! });
              return (
                <If
                  when={props.onOpenDoc}
                  else={
                    <Text class="text-sm text-foreground">
                      {label()} · <Text class="font-mono">{item().path}</Text>
                    </Text>
                  }
                >
                  {(openDoc) => (
                    <Button
                      testID={`arch-decision-open-${item().id}`}
                      size="xs"
                      variant="ghost"
                      class="justify-start px-1.5 h-auto py-1"
                      onPress={() => openDoc()(item().path)}
                    >
                      {label()} · {item().path}
                    </Button>
                  )}
                </If>
              );
            }}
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

      <Button testID="arch-open-module" size="sm" variant="outline" onPress={() => props.onModule(props.node.id)}>
        {t("architecture.map.open")}
      </Button>

      <InspectorSectionHeading
        title={t("architecture.modules.relations", { count: props.relations.length })}
      />
      <If
        when={props.relations.length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={props.relations} key={(r) => r.id}>
            {(row) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Badge variant="secondary">
                  {t(`architecture.modules.direction.${row().direction}` as OperatorMessageKey)}
                </Badge>
                <Text class="text-sm text-foreground">
                  {names().get(row().other) ?? row().other}
                  {row().holder !== row().other && row().holder !== props.node.id
                    ? ` (${names().get(row().holder) ?? row().holder})`
                    : ""}
                </Text>
                <Badge variant="secondary">{row().kind}</Badge>
                <If when={row().imports !== null}>
                  <Text class="font-mono text-xs text-muted-foreground tabular-nums">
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
  /** The marks of an entry of the direction board, in place of the layer's marks. */
  readonly plan?: ReadonlyMap<string, SceneMark> | null;
  /** False while the last map stays on screen after a failed read. */
  readonly refreshed: boolean;
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
  /** The top of the inspector, above the selection. */
  readonly lead?: () => JSX.Element;
  /** The summary of the active layer, under the selection. */
  readonly side?: () => JSX.Element;
  readonly onModule: (id: string) => void;
  readonly onOpenDoc?: (path: string) => void;
}) {
  const layout = computed(() => layoutModules(props.map));
  const view = computed((): ModulesLayerView =>
    props.plan
      ? { available: props.plan.size > 0, marks: new Map(), edges: [] }
      : modulesLayerView(props.map, props.layer, props.pullRequest),
  );
  const layerMarks = computed(() => props.plan ?? cardMarks(props.map, props.layer, view()));
  const worktreeMarks = computed(() => worktreeModuleMarks(props.map, props.refreshed));
  const marked = computed(() => markUndeclared(layout(), view().edges));
  const members = computed(() => {
    const count = new Map<string, number>();
    for (const node of layout().capabilities) count.set(node.domain!, (count.get(node.domain!) ?? 0) + 1);
    return count;
  });
  const nodes = computed(() => new Map(props.map.nodes.map((node) => [node.id, node])));
  const lines = computed(
    () => new Map(props.map.sizes.state === "ok" ? props.map.sizes.nodes.map((entry) => [entry.id, entry.lines]) : []),
  );
  const selected = () => (props.selectedId === null ? null : nodes().get(props.selectedId) ?? null);
  const relations = () => {
    const sel = selected();
    return sel === null ? [] : cardRelations(props.map, sel.id);
  };
  const neighbours = computed(() => {
    const sel = selected();
    return sel === null ? new Map<string, Neighbour>() : neighboursOf(props.map, layout(), sel.id);
  });

  const boxView = (box: SceneBox): SceneBoxVisual => {
    if (box.parent === null && box.kind === "frame") {
      const domain = box.id.slice(domainId("").length);
      return { role: "group", title: `${domain} · ${members().get(domain) ?? 0}` };
    }
    const node = nodes().get(box.id)!;
    const neighbour = neighbours().get(node.id) ?? null;
    const mark = layerMarks().get(node.id) ?? null;
    const placed = mark?.tone === "change" || mark?.tone === "info" ? mark.tone : null;
    const worktree = worktreeMarks().get(node.id) ?? null;
    // A selection lights its neighbours. Without one, the active layer and the working tree light the cards that they mark.
    const dimmed =
      props.selectedId !== null
        ? node.id !== props.selectedId && neighbour === null
        : props.plan
          ? view().available && mark === null
          : view().available && mark === null && worktree === null && node.kind === "capability";
    if (node.kind === "external-system") {
      return {
        role: "card",
        selectable: true,
        title: node.name,
        dashed: true,
        dimmed,
        // The card is as wide as its name, so a mark would hide it.
        tone: placed,
        glyph: neighbour ? GLYPH[neighbour] : null,
      };
    }
    const undeclared = marked().cards.get(node.id) ?? null;
    const size = lines().get(node.id);
    return {
      role: "card",
      selectable: true,
      title: node.name,
      detail: size === undefined ? null : t("architecture.map.lines", { lines: compactLines(size) }),
      tone: undeclared !== null || mark?.tone === "danger" ? "error" : placed,
      mark,
      worktree,
      glyph: neighbour ? GLYPH[neighbour] : undeclared ? GLYPH[undeclared] : null,
      dimmed,
    };
  };

  const marks = () => ({
    routes: marked().scene !== layout().scene,
    cards: marked().cards.size > 0,
    selection: neighbours().size > 0,
    layer: view().available && !props.plan,
    worktree: worktreeMarks().size > 0,
    dependents: [...layerMarks().values()].some((mark) => mark.label === DEPENDENT),
  });

  const emphasis = () => {
    const sel = selected();
    if (sel === null) return null;
    return sel.kind === "capability" ? domainId(sel.domain!) : sel.id;
  };

  return (
    <View testID="arch-view-modules" class="flex-1 flex-row gap-3 min-h-0">
      <ArchitectureDiagram
        sceneKey={`modules:${graphKey(props.map)}`}
        label={t("architecture.map.label")}
        scene={marked().scene}
        view={boxView}
        selected={props.selectedId}
        emphasis={emphasis()}
        onSelect={props.onSelect}
        legend={modulesLegend(layout(), marks(), props.layer)}
      />
      <Card size="xs" class="w-80 shrink-0">
        <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
          {props.lead?.()}
          <If when={selected()}>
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
                  onOpenDoc={props.onOpenDoc}
                />
              </If>
            )}
          </If>
          <If when={selected()}>
            <Separator />
          </If>
          {props.side?.()}
          <If when={selected() === null}>
            <View class="gap-1">
              <Text class="text-xs text-muted-foreground">{t("architecture.map.pick")}</Text>
              <Text class="text-xs text-muted-foreground">
                {t("architecture.map.counts", {
                  nodes: counted(props.map.nodes.length, "node"),
                  relations: counted(props.map.relations.length, "relation"),
                })}
              </Text>
            </View>
          </If>
        </Scroll>
      </Card>
    </View>
  );
}
