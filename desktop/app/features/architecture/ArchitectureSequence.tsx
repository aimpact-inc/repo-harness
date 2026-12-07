import { Scroll, Text, View, type JSX } from "nsh";
import {
  flowSelectorKey,
  flowSteps,
  type ArchitectureFlowEvidenceV1,
  type ArchitectureMapFlowStepV1,
  type ArchitectureMapFlowV1,
  type ArchitectureMapV1,
} from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { ExternalLink } from "../../components/ExternalLink";
import { Badge, Button, Card, Icon, Item, ItemContent, ItemTitle } from "../../ui";
import {
  DetailRow,
  FixCommand,
  Gap,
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
import { archctxCode, mapLayerView, type MapLayerId } from "./architecture-map-layers";
import { runtimePlacement, type RuntimePlacement } from "./architecture-runtime";
import type { SceneBox, SceneRoute } from "./architecture-scene";
import {
  fragmentTag,
  layoutSequence,
  type MessageTone,
  type SequenceLayout,
} from "./architecture-sequence-layout";

type RequiredFlow = Extract<ArchitectureMapFlowV1, { applicability: "required" }>;

const stepKey = (flowId: string, outcome: string | null, step: string) =>
  `${flowId}\0${outcome ?? ""}\0${step}`;

function reachedSteps(
  map: ArchitectureMapV1,
  layer: MapLayerId,
  pullRequest: number | null,
): ReadonlySet<string> {
  const { changes, pull_requests: pullRequests } = map.layers;
  const impact =
    layer === "changes"
      ? changes.state === "ok"
        ? changes
        : null
      : layer === "pull_requests" && pullRequests.state === "ok"
        ? pullRequests.pull_requests.find((entry) => entry.number === pullRequest)?.impact ?? null
        : null;
  if (impact === null || impact.state === "unavailable") return new Set();
  return new Set(
    (impact.flow_steps.items ?? []).map((item) => stepKey(item.flow, item.outcome, item.step)),
  );
}

function proofsMap(map: ArchitectureMapV1): ReadonlyMap<string, string> | null {
  const { flows } = map.layers.violations;
  return flows.state === "ok"
    ? new Map(flows.evidence.map((entry) => [flowSelectorKey(entry), entry.status]))
    : null;
}

function messageTone(
  layer: MapLayerId,
  reached: ReadonlySet<string>,
  proven: ReadonlyMap<string, string> | null,
  flowId: string,
  outcome: string | null,
  step: ArchitectureMapFlowStepV1,
): MessageTone | null {
  if (reached.has(stepKey(flowId, outcome, step.id))) return "change";
  const status = proven?.get(flowSelectorKey(step.evidence));
  return layer === "violations" && status !== undefined && status !== "proven" ? "danger" : null;
}

function litFlows(
  map: ArchitectureMapV1,
  layer: MapLayerId,
  reached: ReadonlySet<string>,
  proven: ReadonlyMap<string, string> | null,
): ReadonlySet<string> {
  return new Set(
    map.flows
      .filter((flow) =>
        flowSteps(flow).some(
          ({ outcome, step }) => messageTone(layer, reached, proven, flow.id, outcome, step) !== null,
        ),
      )
      .map((flow) => flow.id),
  );
}

function firstFlow(
  map: ArchitectureMapV1,
  layer: MapLayerId,
  reached: ReadonlySet<string>,
  proven: ReadonlyMap<string, string> | null,
): string | null {
  const required = map.flows.filter((flow): flow is RequiredFlow => flow.applicability === "required");
  const lit = litFlows(map, layer, reached, proven);
  return (required.find((flow) => lit.has(flow.id)) ?? required[0] ?? map.flows[0])?.id ?? null;
}

function placementText(placement: RuntimePlacement, names: ReadonlyMap<string, string>): string {
  return placement.kind === "process"
    ? names.get(placement.process) ?? placement.process
    : placement.kind === "external"
      ? t("architecture.sequence.external")
      : t(`architecture.runtime.${placement.reason}` as OperatorMessageKey);
}

function boxTitle(placement: RuntimePlacement, names: ReadonlyMap<string, string>): string {
  return placement.kind === "unknown"
    ? t("architecture.sequence.unknown")
    : placementText(placement, names);
}

function flowLayout(
  map: ArchitectureMapV1,
  flow: RequiredFlow,
  layer: MapLayerId,
  pullRequest: number | null,
): SequenceLayout {
  const reached = reachedSteps(map, layer, pullRequest);
  const proven = proofsMap(map);
  const names = new Map(map.nodes.map((node) => [node.id, node.name]));
  return layoutSequence(
    flow,
    runtimePlacement(map),
    {
      tone: (outcome, step) => messageTone(layer, reached, proven, flow.id, outcome, step),
      status: (step) => {
        const status = proven?.get(flowSelectorKey(step.evidence));
        return status === undefined || status === "proven" ? null : status;
      },
    },
    {
      process: (placement) => boxTitle(placement, names),
      participant: (participant) => names.get(participant.node)!,
    },
  );
}

function shownFlow(
  map: ArchitectureMapV1,
  layer: MapLayerId,
  reached: ReadonlySet<string>,
  proven: ReadonlyMap<string, string> | null,
  picked: string | null,
): ArchitectureMapFlowV1 {
  const flowId =
    picked !== null && map.flows.some((flow) => flow.id === picked)
      ? picked
      : firstFlow(map, layer, reached, proven)!;
  return map.flows.find((entry) => entry.id === flowId)!;
}

function sequenceLegend(): SceneLegendEntry[] {
  return [
    { key: "process", swatch: "box", text: t("architecture.sequence.legend.process") },
    { key: "external", swatch: "external", text: t("architecture.sequence.legend.external") },
    { key: "success", swatch: "success", text: t("architecture.sequence.legend.success") },
    { key: "error", swatch: "error", text: t("architecture.sequence.legend.error") },
  ];
}

function EvidenceBlock(props: { readonly evidence: ArchitectureFlowEvidenceV1 | undefined }) {
  return (
    <If
      when={props.evidence}
      else={
        <Gap part="evidence" reason="selector_undeclared">
          {t("architecture.sequence.evidence.undeclared")}
        </Gap>
      }
    >
      {(ev) => (
        <Card variant="muted" size="xs" class="gap-1 p-2">
          <Text class="font-mono text-xs text-foreground">
            {ev().source_path ?? t("architecture.sequence.evidence.withheld")} · {ev().source_symbol}
          </Text>
          <Text class="font-mono text-xs text-foreground">
            → {ev().sink_path ?? t("architecture.sequence.evidence.withheld")} · {ev().sink_symbol}
          </Text>
        </Card>
      )}
    </If>
  );
}

function StepDetails(props: {
  readonly map: ArchitectureMapV1;
  readonly flow: RequiredFlow;
  readonly outcome: string | null;
  readonly step: ArchitectureMapFlowStepV1;
}) {
  const names = () => new Map(props.map.nodes.map((node) => [node.id, node.name]));
  const participants = () => new Map(props.flow.participants.map((p) => [p.id, p.node]));
  const fromId = () => participants().get(props.step.from)!;
  const toId = () => participants().get(props.step.to)!;
  const key = () => flowSelectorKey(props.step.evidence);
  const evidence = () => props.map.flow_evidence.find((entry) => flowSelectorKey(entry) === key());
  const flowsLayer = () => props.map.layers.violations.flows;
  const proof = () => {
    const f = flowsLayer();
    return f.state === "ok" ? f.evidence.find((entry) => flowSelectorKey(entry) === key()) ?? null : null;
  };
  const status = () => proof()?.status ?? null;
  const imports = () => (props.map.dependencies.state === "ok" ? props.map.dependencies.edges : []);
  const between = () =>
    props.map.relations.filter(
      (relation) =>
        (relation.source === fromId() && relation.target === toId())
        || (relation.source === toId() && relation.target === fromId()),
    );
  const reaches = (items: readonly { flow: string; outcome: string | null; step: string }[] | null) =>
    (items ?? []).some(
      (item) =>
        item.flow === props.flow.id
        && item.outcome === props.outcome
        && item.step === props.step.id,
    );
  const today = () => {
    const ch = props.map.layers.changes;
    return ch.state === "ok" && reaches(ch.flow_steps.items);
  };
  const prs = () => {
    const pr = props.map.layers.pull_requests;
    return pr.state === "ok"
      ? pr.pull_requests.filter((item) => item.impact.state === "ok" && reaches(item.impact.flow_steps.items))
      : [];
  };
  const sizeText = (nodeId: string) => {
    if (props.map.sizes.state !== "ok") return null;
    const value = nodeSize(props.map, nodeId);
    return value === null
      ? t("architecture.map.noSize")
      : t("architecture.map.sizeValue", { lines: value.lines, files: value.files });
  };
  const flowsProofUnavailableText = () => {
    const f = flowsLayer();
    if (f.state === "ok") return "";
    return f.reason === "archctx_error"
      ? t("architecture.layer.reason.archctx_error", { code: archctxCode(f) })
      : t(`architecture.layer.reason.${f.reason}` as OperatorMessageKey);
  };

  return (
    <View testID="arch-step-details" class="gap-2">
      <Text class="text-xs font-semibold text-brand-text">{t("architecture.sequence.selected")}</Text>
      <Text class="text-base font-semibold text-strong">
        {names().get(fromId()) ?? fromId()} → {names().get(toId()) ?? toId()}
      </Text>
      <Text class="text-sm text-foreground">{props.step.label}</Text>
      <Text class="font-mono text-xs text-muted-foreground">
        {props.flow.id} · {props.outcome ?? t("architecture.sequence.main")} · {props.step.id}
      </Text>

      <Card variant="muted" size="xs" class="gap-1 p-2.5">
        <DetailRow
          label={t("architecture.sequence.from")}
          value={[names().get(fromId()) ?? fromId(), sizeText(fromId())].filter(Boolean).join(" · ")}
        />
        <DetailRow
          label={t("architecture.sequence.to")}
          value={[names().get(toId()) ?? toId(), sizeText(toId())].filter(Boolean).join(" · ")}
        />
      </Card>

      <InspectorSectionHeading title={t("architecture.sequence.evidence")} />
      <EvidenceBlock evidence={evidence()} />

      <InspectorSectionHeading title={t("architecture.sequence.proof")} />
      <If
        when={flowsLayer().state === "ok"}
        else={<Gap part="proof">{flowsProofUnavailableText()}</Gap>}
      >
        <Text class="text-sm text-foreground">
          {status() === null
            ? t("architecture.sequence.proof.missing")
            : t(
                status() === "proven"
                  ? "architecture.sequence.proof.proven"
                  : "architecture.sequence.proof.unproven",
                { status: status()! },
              )}
        </Text>
      </If>

      <If when={proof() && proof()!.call_sites.length > 0}>
        <Card variant="muted" size="xs" class="gap-0.5 p-2">
          <Each of={proof()?.call_sites ?? []} key={(s) => `${s.path}:${s.line ?? ""}`}>
            {(site) => (
              <Text class="font-mono text-xs text-foreground">
                {site().line === null ? site().path : `${site().path}:${site().line}`}
              </Text>
            )}
          </Each>
        </Card>
      </If>
      <If when={status() !== "proven"}>
        <FixCommand part="flows" />
      </If>

      <InspectorSectionHeading title={t("architecture.inspector.pullRequests")} />
      <If when={today()}>
        <Text class="text-sm text-foreground">{t("architecture.sequence.today")}</Text>
      </If>
      <If
        when={prs().length > 0}
        else={
          <Text class="text-xs text-muted-foreground">
            {props.map.layers.pull_requests.state === "unavailable"
              ? t(
                  `architecture.layer.pull_requests.${props.map.layers.pull_requests.reason}` as OperatorMessageKey,
                )
              : t("architecture.inspector.none")}
          </Text>
        }
      >
        <View class="gap-1">
          <Each of={prs()} key={(pr) => String(pr.number)}>
            {(pr) => <ExternalLink href={pr().url} label={`#${pr().number} ${pr().title}`} />}
          </Each>
        </View>
      </If>

      <InspectorSectionHeading title={t("architecture.sequence.relations", { count: between().length })} />
      <If
        when={between().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={between()} key={(r) => r.id}>
            {(relation) => {
              const count = () =>
                imports().find(
                  (edge) => edge.source === relation().source && edge.target === relation().target,
                )?.imports;
              return (
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Badge variant="secondary">{relation().kind}</Badge>
                  <Text class="text-sm text-foreground">
                    {names().get(relation().source) ?? relation().source} →{" "}
                    {names().get(relation().target) ?? relation().target}
                  </Text>
                  <If when={count() !== undefined}>
                    <Text class="font-mono text-xs text-muted-foreground tabular-nums">
                      · {t("architecture.map.imports", { count: count()! })}
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

const LAYER_NOTES: Partial<
  Record<MapLayerId, "imports_on_module_map" | "tests_by_capability" | "decisions_by_node">
> = {
  violations: "imports_on_module_map",
  tests: "tests_by_capability",
  decisions: "decisions_by_node",
};

export function SequenceLensTools(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly flowId: string | null;
}) {
  if (props.map.flows.length === 0) return null;
  const reached = () => reachedSteps(props.map, props.layer, props.pullRequest);
  const proven = () => proofsMap(props.map);
  const coverage = () => {
    const declared = new Set(props.map.flow_evidence.map((entry) => flowSelectorKey(entry)));
    const steps = props.map.flows.flatMap((entry) => flowSteps(entry));
    return {
      flows: props.map.flows.length,
      steps: steps.length,
      evidenced: steps.filter(({ step }) => declared.has(flowSelectorKey(step.evidence))).length,
    };
  };
  const flow = () => shownFlow(props.map, props.layer, reached(), proven(), props.flowId);

  return (
    <View class="flex-row items-center gap-2">
      <Text class="text-xs text-muted-foreground">
        {t("architecture.sequence.summary", coverage())}
      </Text>
      <Button
        testID="arch-sequence-export"
        size="sm"
        variant="outline"
        disabled={flow().applicability !== "required"}
        onPress={() => {
          const current = flow();
          if (current.applicability !== "required") return;
          const layout = flowLayout(props.map, current, props.layer, props.pullRequest);
          saveSceneSvg(`${current.id}.svg`, layout.scene, layout.lines);
        }}
      >
        {t("architecture.sequence.export")}
      </Button>
    </View>
  );
}

export function ArchitectureSequence(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly flowId: string | null;
  readonly onFlow: (flowId: string) => void;
  readonly selection: { readonly scope: string; readonly id: string | null } | null;
  readonly onSelect: (flowId: string, id: string | null) => void;
  readonly side?: JSX.Element;
  readonly onModule: (id: string) => void;
}) {
  if (props.map.flows.length === 0) {
    return (
      <View testID="arch-view-sequence" class="flex-1 flex-row gap-3 min-h-0">
        <View class="flex-1 p-4">
          <Note part="sequence.flows" reason="flows_undeclared">
            {t("architecture.sequence.none")}
          </Note>
        </View>
        <Card size="xs" class="w-80 shrink-0">
          <Scroll class="flex-1" contentClass="gap-2.5">
            {props.side}
          </Scroll>
        </Card>
      </View>
    );
  }

  const reached = () => reachedSteps(props.map, props.layer, props.pullRequest);
  const proven = () => proofsMap(props.map);
  const lit = () => litFlows(props.map, props.layer, reached(), proven());
  const flow = () => shownFlow(props.map, props.layer, reached(), proven(), props.flowId);
  const layout = () => {
    const f = flow();
    return f.applicability === "required"
      ? flowLayout(props.map, f, props.layer, props.pullRequest)
      : null;
  };
  const selected = () => {
    const f = flow();
    return props.selection?.scope === f.id ? props.selection.id : null;
  };
  const layerView = () => mapLayerView(props.map, props.layer, props.pullRequest);

  const boxView = (box: SceneBox): SceneBoxVisual => {
    const curLayout = layout()!;
    const names = new Map(props.map.nodes.map((node) => [node.id, node.name]));
    const part = curLayout.parts.get(box.id)!;
    if (part.kind === "participant") {
      const node = props.map.nodes.find((entry) => entry.id === part.participant.node);
      const name = node?.name ?? part.participant.node;
      return {
        role: "header",
        selection: box.id,
        title: name,
        mark: layerView().marks.get(part.participant.node) ?? null,
        dimmed: layerView().available && !layerView().lit.has(part.participant.node),
      };
    }
    if (part.kind === "process") {
      return {
        role: "process",
        selection: null,
        title: boxTitle(part.placement, names),
      };
    }
    if (part.kind === "fragment") {
      return {
        role: "fragment",
        selection: null,
        title: `${fragmentTag(part.index)} ${part.outcome.label}`,
        tone: part.outcome.kind,
        dashed: true,
      };
    }
    if (part.kind === "terminal") {
      return {
        role: "terminal",
        selection: null,
        title: part.outcome.terminal.label,
        tone: part.outcome.kind,
      };
    }
    return { role: "lifeline", selection: null, title: "" };
  };

  const emphasis = () => {
    const sel = selected();
    const curLayout = layout();
    if (sel === null || !curLayout) return null;
    return curLayout.parts.get(sel)?.kind === "participant"
      ? `lifeline:${sel.slice("participant:".length)}`
      : null;
  };

  const noteKey = () => LAYER_NOTES[props.layer];

  const selectedMessage = () => {
    const sel = selected();
    const curLayout = layout();
    return sel !== null && curLayout ? curLayout.messages.get(sel) ?? null : null;
  };

  const selectedParticipantNode = () => {
    const sel = selected();
    const curLayout = layout();
    if (!sel || !curLayout) return null;
    const part = curLayout.parts.get(sel);
    return part?.kind === "participant" ? part.participant.node : null;
  };

  const namesMap = () => new Map(props.map.nodes.map((entry) => [entry.id, entry.name]));

  return (
    <View testID="arch-view-sequence" class="flex-1 flex-row gap-3 min-h-0">
      <If
        when={flow().applicability === "required"}
        else={
          <View class="flex-1 p-4">
            <Note part="sequence.not_applicable" reason="flow_not_applicable">
              {t("architecture.flow.notApplicable", {
                rationale: (flow() as { readonly rationale: string }).rationale,
              })}
            </Note>
          </View>
        }
      >
        <ArchitectureSceneCanvas
          sceneKey={`seq:${props.map.commit}:${flow().id}`}
          label={t("architecture.sequence.label")}
          scene={layout()!.scene}
          view={boxView}
          selected={selected()}
          emphasis={emphasis()}
          routeSelection={(route: SceneRoute) => route.id}
          onSelect={(id) => props.onSelect(flow().id, id)}
          legend={sequenceLegend()}
        />
      </If>

      <Card size="xs" class="w-80 shrink-0">
        <Scroll testID="arch-inspector" class="flex-1" contentClass="gap-2.5">
          <InspectorSectionHeading title={t("architecture.sequence.flows")} />
          <View class="gap-1">
            <Each of={props.map.flows} key={(entry) => entry.id}>
              {(entry, idx) => (
                <Item
                  testID={`arch-flow-${entry().id}`}
                  size="sm"
                  selected={entry().id === flow().id}
                  class="px-2 py-1.5"
                  onPress={() => props.onFlow(entry().id)}
                >
                  <ItemContent>
                    <ItemTitle>{`${idx() + 1}. ${entry().name}`}</ItemTitle>
                  </ItemContent>
                  <If when={lit().has(entry().id)}>
                    <Icon name="circle-dot" class="size-3" accessibilityLabel={t("architecture.layer.pull_requests")} />
                  </If>
                </Item>
              )}
            </Each>
          </View>
          {props.side}
          <If when={noteKey()}>
            {(nk) => (
              <Note part={`sequence.${props.layer}`} reason={nk()}>
                {t(`architecture.sequence.note.${nk()}` as OperatorMessageKey)}
              </Note>
            )}
          </If>
          <If when={flow().applicability === "required"}>
            <If
              when={selectedMessage()}
              else={
                <If
                  when={selectedParticipantNode()}
                  else={<Text class="text-xs text-muted-foreground">{t("architecture.sequence.pick")}</Text>}
                >
                  {(nodeId) => (
                    <NodeDetails
                      map={props.map}
                      layer={props.layer}
                      pullRequest={props.pullRequest}
                      nodeId={nodeId()}
                      onModule={props.onModule}
                    >
                      <Text class="text-sm text-foreground">
                        {t("architecture.sequence.runsIn", {
                          place: placementText(runtimePlacement(props.map)(nodeId()), namesMap()),
                        })}
                      </Text>
                    </NodeDetails>
                  )}
                </If>
              }
            >
              {(msg) => (
                <StepDetails
                  map={props.map}
                  flow={flow() as RequiredFlow}
                  outcome={msg().outcome}
                  step={msg().step}
                />
              )}
            </If>
          </If>
        </Scroll>
      </Card>
    </View>
  );
}
