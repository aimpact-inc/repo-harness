import { Clipboard, openUrl, signal, Text, View, type JSX } from "nsh";
import {
  ARCHITECTURE_VIOLATION_READS,
  architectureViolationCommand,
  flowSelectorKey,
  flowSteps,
  type ArchitectureImpactV1,
  type ArchitectureMapV1,
  type ArchitectureViolationsLayerV1,
} from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, Badge, Button, Card, Icon } from "../../ui";
import { impactLines, impactTargets, type MapLayerId } from "./architecture-map-layers";

/** Zoom of the first view: a 13 px title shows at 11 px. */
const MAP_READABLE_ZOOM = 0.85;
/** 24 px on each side of the content; 120 px at the bottom keeps the legend and zoom controls off it. */
const VIEW_MARGIN = 24;
const VIEW_BOTTOM = 120;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SceneViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

/** Bounding box of every box in a layout. */
export function contentBox(boxes: readonly Rect[]): Rect {
  if (boxes.length === 0) return { x: 0, y: 0, width: 1, height: 1 };
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.max(...boxes.map((box) => box.x + box.width)) - left),
    height: Math.max(1, Math.max(...boxes.map((box) => box.y + box.height)) - top),
  };
}

/**
 * First viewport of a base map: content that fits at a readable zoom is centred (at most 100%),
 * otherwise opens at `MAP_READABLE_ZOOM` aligned to top-left with `VIEW_MARGIN`.
 */
export function firstViewport(
  content: Rect,
  canvas: { readonly width: number; readonly height: number },
): SceneViewport {
  const fit = Math.min(
    (canvas.width - 2 * VIEW_MARGIN) / Math.max(1, content.width),
    (canvas.height - VIEW_MARGIN - VIEW_BOTTOM) / Math.max(1, content.height),
  );
  if (!(canvas.width > 0) || !(canvas.height > 0) || fit < MAP_READABLE_ZOOM) {
    return {
      x: VIEW_MARGIN - content.x * MAP_READABLE_ZOOM,
      y: VIEW_MARGIN - content.y * MAP_READABLE_ZOOM,
      zoom: MAP_READABLE_ZOOM,
    };
  }
  const zoom = Math.min(fit, 1);
  return {
    x: (canvas.width - content.width * zoom) / 2 - content.x * zoom,
    y: VIEW_MARGIN + (canvas.height - VIEW_MARGIN - VIEW_BOTTOM - content.height * zoom) / 2 - content.y * zoom,
    zoom,
  };
}

export type CountUnit = "file" | "commit" | "node" | "relation" | "decision" | "module";

export function counted(count: number, unit: CountUnit, atLeast = false): string {
  const key = (count === 1
    ? `architecture.unit.${unit}One`
    : `architecture.unit.${unit}`) as OperatorMessageKey;
  return `${atLeast ? "≥" : ""}${t(key, { count })}`;
}

export function Gap(props: {
  readonly part?: string;
  readonly reason?: string;
  readonly code?: string;
  readonly children: string;
}) {
  return (
    <Alert testID={props.part ? `arch-gap-${props.part}` : undefined} variant="destructive">
      <AlertDescription>{props.children}</AlertDescription>
    </Alert>
  );
}

export function Note(props: {
  readonly part?: string;
  readonly reason?: string;
  readonly children: JSX.Element | string;
}) {
  return (
    <Card testID={props.part ? `arch-note-${props.part}` : undefined} variant="muted" size="xs">
      {typeof props.children === "string" ? (
        <Text class="text-xs text-muted-foreground">{props.children}</Text>
      ) : (
        props.children
      )}
    </Card>
  );
}

export type ViolationPart = keyof ArchitectureViolationsLayerV1;

/** A pull request (or any page) opened in the browser, drawn as the kit's link button. */
export function PullRequestLink(props: { readonly href: string; readonly label: string }) {
  return (
    <Button
      variant="link"
      size="xs"
      class="self-start px-0"
      accessibilityLabel={props.label}
      onPress={() => {
        void openUrl(props.href).catch(() => {});
      }}
    >
      {props.label}
      <Icon name="external-link" class="size-3" />
    </Button>
  );
}

/** The CLI read that reports a violation part, with a button that copies it. */
export function FixCommand(props: { readonly part: ViolationPart }) {
  const command = () => architectureViolationCommand(props.part);
  const status = signal<"idle" | "copied" | "failed">("idle");
  const settle = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), 1800);
  };
  return (
    <Card variant="muted" size="xs" class="flex-row items-center justify-between gap-2">
      <View class="flex-row items-baseline gap-2 flex-1 min-w-0">
        <Text class="font-mono text-xs text-muted-foreground">$</Text>
        <Text class="font-mono text-xs text-strong flex-1 min-w-0">{command()}</Text>
      </View>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => {
          void Clipboard.writeText(command())
            .then((res) => settle(res === "failed" ? "failed" : "copied"))
            .catch(() => settle("failed"));
        }}
      >
        <Icon name={status() === "copied" ? "check" : "copy"} />
        {status() === "copied"
          ? t("copy.copied")
          : status() === "failed"
            ? t("copy.failed")
            : t("architecture.inspector.command")}
      </Button>
    </Card>
  );
}

export function nodeSize(
  map: ArchitectureMapV1,
  nodeId: string,
): { readonly files: number; readonly lines: number } | null {
  return map.sizes.state === "ok"
    ? map.sizes.nodes.find((entry) => entry.id === nodeId) ?? null
    : null;
}

export interface Fact {
  readonly key: string;
  readonly text: string;
  readonly paths?: readonly string[];
  readonly part?: ViolationPart;
}

export function violationSource(part: ViolationPart): string {
  return ARCHITECTURE_VIOLATION_READS[part].filter((arg) => !arg.startsWith("--")).join(" ");
}

export function violationFacts(
  map: ArchitectureMapV1,
  nodeIds: ReadonlySet<string>,
  names: ReadonlyMap<string, string>,
): Fact[] {
  const { debt, flows, anchors, dependencies, layer_direction: layerDirection } = map.layers.violations;
  const facts: Fact[] = [];
  if (debt.state === "ok") {
    debt.items.forEach((item, index) => {
      if (!item.nodes.some((id) => nodeIds.has(id))) return;
      const label = t(`architecture.layer.debt.${item.kind}` as OperatorMessageKey);
      const head = item.severity ? `[${item.severity}] ${label}` : label;
      const text = item.message ? `${head} — ${item.message}` : head;
      facts.push({ key: `debt-${index}`, text, paths: item.paths, part: "debt" });
    });
  }
  if (flows.state === "ok") {
    for (const entry of flows.unprovable.filter((item) => nodeIds.has(item.id))) {
      facts.push({
        key: `flows-${entry.id}`,
        text: t("architecture.layer.node.flows", { count: entry.diagnostics }),
        part: "flows",
      });
    }
    const proofs = new Map(flows.evidence.map((entry) => [flowSelectorKey(entry), entry.status]));
    for (const flow of map.flows.filter((item) => nodeIds.has(item.capability))) {
      flowSteps(flow).forEach(({ outcome, step }, index) => {
        const status = proofs.get(flowSelectorKey(step.evidence));
        if (status === undefined || status === "proven") return;
        facts.push({
          key: `flow-step-${flow.id}-${outcome ?? ""}-${step.id}`,
          part: "flows",
          text: t("architecture.layer.node.flow_step", {
            flow: flow.name,
            step: index + 1,
            label: step.label,
            status,
          }),
        });
      });
    }
  }
  if (anchors.state === "ok") {
    for (const entry of anchors.nodes.filter((item) => nodeIds.has(item.id))) {
      entry.findings.forEach((finding, index) => {
        facts.push({
          key: `anchors-${entry.id}-${index}`,
          part: "anchors",
          text: t("architecture.layer.node.anchor", {
            origin: t(`architecture.layer.anchor.${finding.origin}` as OperatorMessageKey),
            citation: finding.citation,
            kind: finding.kind,
          }),
          paths:
            finding.path === null
              ? undefined
              : [finding.line === null ? finding.path : `${finding.path}:${finding.line}`],
        });
      });
    }
  }
  if (dependencies.state === "ok") {
    for (const edge of dependencies.edges.filter((item) => nodeIds.has(item.source))) {
      facts.push({
        key: `undeclared-${edge.source}-${edge.target}`,
        text: t("architecture.layer.node.undeclared", {
          name: names.get(edge.target) ?? edge.target,
          count: edge.imports,
        }),
        part: "dependencies",
      });
    }
  }
  if (layerDirection.state === "ok") {
    for (const edge of layerDirection.edges.filter((item) => nodeIds.has(item.source))) {
      facts.push({
        key: `layer-${edge.source}-${edge.target}`,
        part: "layer_direction",
        text: t("architecture.layer.node.layer_direction", {
          name: names.get(edge.target) ?? edge.target,
          count: edge.imports,
          from: edge.source_layer,
          to: edge.target_layer,
        }),
      });
    }
  }
  return facts;
}

export function FactList(props: {
  readonly facts: readonly Fact[];
  readonly layer?: string;
  readonly source?: boolean;
}) {
  return (
    <View testID={props.layer ? `arch-facts-${props.layer}` : undefined} class="gap-1.5">
      <Each of={props.facts} key={(fact) => fact.key}>
        {(fact) => (
          <Card variant="muted" size="xs" class="gap-0.5">
            <Text class="text-sm text-foreground">{fact().text}</Text>
            <If when={(fact().paths?.length ?? 0) > 0}>
              <View class="gap-0.5 pl-2">
                <Each of={fact().paths ?? []} key={(p) => p}>
                  {(p) => (
                    <Text class="font-mono text-xs text-muted-foreground">{p()}</Text>
                  )}
                </Each>
              </View>
            </If>
            <If when={props.source && fact().part !== undefined}>
              <Text class="font-mono text-xs text-muted-foreground">{violationSource(fact().part!)}</Text>
            </If>
          </Card>
        )}
      </Each>
    </View>
  );
}

export function InspectorSectionHeading(props: { readonly title: string }) {
  return <Text class="text-sm font-semibold text-strong pt-2">{props.title}</Text>;
}

export function LayerFacts(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly nodeId: string;
  readonly names: ReadonlyMap<string, string>;
}) {
  if (props.layer === "violations") return null;

  const facts = (): Fact[] => {
    const out: Fact[] = [];
    const { changes, pull_requests: pullRequests, tests, decisions } = props.map.layers;
    const impactFacts = (impact: ArchitectureImpactV1, text: (files: number) => string) => {
      const entry = impact.nodes.find((item) => item.id === props.nodeId);
      if (entry) {
        out.push({
          key: "impact",
          text: text(entry.files),
          paths: impact.paths
            .filter((item) => item.owners.includes(props.nodeId))
            .map((item) => item.path),
        });
      }
      const targets = impactTargets(impact, props.nodeId);
      if (targets.length > 0) {
        out.push({
          key: "dependent",
          text: t("architecture.layer.node.dependent", {
            names: targets.map((id) => props.names.get(id) ?? id).join(", "),
          }),
        });
      }
    };

    if (props.layer === "changes" && changes.state === "ok") {
      const lines = impactLines(changes, props.nodeId);
      impactFacts(
        changes,
        (files) =>
          t("architecture.layer.node.changes", {
            files: counted(files, "file"),
            added: lines.added,
            deleted: lines.deleted,
          })
          + (lines.unknown > 0
            ? ` ${t("architecture.layer.node.lines_unknown", { count: lines.unknown })}`
            : ""),
      );
    }
    const impact =
      pullRequests.state === "ok"
        ? pullRequests.pull_requests.find((item) => item.number === props.pullRequest)?.impact
        : undefined;
    if (props.layer === "pull_requests" && impact?.state === "ok") {
      impactFacts(impact, (files) =>
        t("architecture.layer.node.pull_request", {
          files: counted(files, "file"),
          number: props.pullRequest!,
        }),
      );
    }
    if (props.layer === "tests" && tests.state === "ok") {
      const entry = tests.capabilities.find((item) => item.id === props.nodeId);
      if (entry) {
        out.push({
          key: "tests",
          text: t("architecture.layer.node.tests", {
            files: entry.files,
            passed: entry.passed,
            failed: entry.failed,
            skipped: entry.skipped,
            noResult: entry.no_result,
          }),
        });
      }
    }
    if (props.layer === "decisions") {
      for (const item of decisions.items.filter((entry) => entry.applies_to.includes(props.nodeId))) {
        out.push({
          key: `decision-${item.id}`,
          text:
            item.status === null
              ? item.title
              : t("architecture.layer.node.decision", { title: item.title, status: item.status }),
          paths: [item.path],
        });
      }
    }
    return out;
  };

  return (
    <View class="gap-1.5">
      <InspectorSectionHeading
        title={t(`architecture.layer.${props.layer}` as OperatorMessageKey)}
      />
      <If
        when={facts().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.layer.node.none")}</Text>}
      >
        <FactList facts={facts()} layer={props.layer} />
      </If>
    </View>
  );
}

function RelatedPullRequests(props: {
  readonly map: ArchitectureMapV1;
  readonly nodeId: string;
}) {
  const pullRequests = () => props.map.layers.pull_requests;
  const related = () => {
    const prLayer = pullRequests();
    if (prLayer.state !== "ok") return [];
    return prLayer.pull_requests.flatMap((pr) => {
      if (pr.impact.state !== "ok") return [];
      const files = pr.impact.nodes.find((entry) => entry.id === props.nodeId)?.files;
      if (files !== undefined) {
        return [{ pr, text: t("architecture.inspector.pr.changes", { files: counted(files, "file") }) }];
      }
      return impactTargets(pr.impact, props.nodeId).length > 0
        ? [{ pr, text: t("architecture.inspector.pr.depends") }]
        : [];
    });
  };

  return (
    <If
      when={pullRequests().state === "ok"}
      else={
        <Text class="text-xs text-muted-foreground">
          {t(
            `architecture.layer.pull_requests.${(pullRequests() as { readonly reason: string }).reason}` as OperatorMessageKey,
          )}
        </Text>
      }
    >
      <If
        when={related().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.inspector.none")}</Text>}
      >
        <View class="gap-1.5">
          <Each of={related()} key={(item) => String(item.pr.number)}>
            {(item) => (
              <View class="gap-0.5">
                <PullRequestLink href={item().pr.url} label={`#${item().pr.number} ${item().pr.title}`} />
                <Text class="text-xs text-muted-foreground">{item().text}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

export function Violations(props: {
  readonly facts: readonly Fact[];
  readonly source?: boolean;
}) {
  const parts = () => [...new Set(props.facts.flatMap((fact) => (fact.part ? [fact.part] : [])))];
  return (
    <View class="gap-2">
      <If
        when={props.facts.length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.inspector.none")}</Text>}
      >
        <FactList facts={props.facts} layer="violations" source={props.source} />
      </If>
      <Each of={parts()} key={(part) => part}>
        {(part) => <FixCommand part={part()} />}
      </Each>
    </View>
  );
}

export function NodeRelations(props: {
  readonly map: ArchitectureMapV1;
  readonly nodeId: string;
  readonly names: ReadonlyMap<string, string>;
}) {
  const imports = () => (props.map.dependencies.state === "ok" ? props.map.dependencies.edges : []);
  const rows = (direction: "out" | "in") =>
    props.map.relations
      .filter((relation) => (direction === "out" ? relation.source : relation.target) === props.nodeId)
      .map((relation) => {
        const other = direction === "out" ? relation.target : relation.source;
        const count = imports().find(
          (edge) => edge.source === relation.source && edge.target === relation.target,
        )?.imports;
        return {
          id: relation.id,
          kind: relation.kind,
          otherName: props.names.get(other) ?? other,
          count,
        };
      });

  const outgoing = () => rows("out");
  const incoming = () => rows("in");

  return (
    <View class="gap-2">
      <InspectorSectionHeading title={t("architecture.map.outgoing", { count: outgoing().length })} />
      <If
        when={outgoing().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={outgoing()} key={(row) => row.id}>
            {(row) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Badge variant="secondary">{row().kind}</Badge>
                <Text class="text-sm text-foreground">{row().otherName}</Text>
                <If when={row().count !== undefined}>
                  <Text class="font-mono text-xs text-muted-foreground tabular-nums">
                    · {t("architecture.map.imports", { count: row().count! })}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      <InspectorSectionHeading title={t("architecture.map.incoming", { count: incoming().length })} />
      <If
        when={incoming().length > 0}
        else={<Text class="text-xs text-muted-foreground">{t("architecture.none")}</Text>}
      >
        <View class="gap-1">
          <Each of={incoming()} key={(row) => row.id}>
            {(row) => (
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Badge variant="secondary">{row().kind}</Badge>
                <Text class="text-sm text-foreground">{row().otherName}</Text>
                <If when={row().count !== undefined}>
                  <Text class="font-mono text-xs text-muted-foreground tabular-nums">
                    · {t("architecture.map.imports", { count: row().count! })}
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

export function NodeDetails(props: {
  readonly map: ArchitectureMapV1;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly nodeId: string;
  readonly onModule: (id: string) => void;
  readonly children?: JSX.Element;
}) {
  const names = () => new Map(props.map.nodes.map((node) => [node.id, node.name]));
  const node = () => props.map.nodes.find((entry) => entry.id === props.nodeId) ?? null;

  return (
    <If when={node()}>
      {(item) => {
        const size = () => nodeSize(props.map, item().id);
        const facts = () => violationFacts(props.map, new Set([item().id]), names());
        return (
          <View testID="arch-node-details" class="gap-2.5">
            <Text class="text-base font-semibold text-strong">{item().name}</Text>
            <Text class="font-mono text-xs text-muted-foreground">{item().id}</Text>
            <If when={item().summary.length > 0}>
              <Text class="text-sm text-foreground">{item().summary}</Text>
            </If>
            <Card variant="muted" size="xs" class="gap-1">
              <DetailRow label={t("architecture.map.kind")} value={item().kind} />
              <DetailRow
                label={t("architecture.map.layer")}
                value={item().layer ?? t("architecture.none")}
              />
              <DetailRow label={t("architecture.map.status")} value={item().status} />
              <If when={props.map.sizes.state === "ok"}>
                <DetailRow
                  label={t("architecture.map.size")}
                  value={
                    size() === null
                      ? t("architecture.map.noSize")
                      : t("architecture.map.sizeValue", {
                          lines: size()!.lines,
                          files: size()!.files,
                        })
                  }
                />
              </If>
            </Card>
            <If when={item().kind === "capability"}>
              <Button
                testID="arch-open-module"
                size="sm"
                variant="outline"
                class="self-start"
                onPress={() => props.onModule(item().id)}
              >
                {t("architecture.map.open")}
              </Button>
            </If>
            {props.children}
            <LayerFacts
              map={props.map}
              layer={props.layer}
              pullRequest={props.pullRequest}
              nodeId={item().id}
              names={names()}
            />
            <InspectorSectionHeading title={t("architecture.inspector.pullRequests")} />
            <RelatedPullRequests map={props.map} nodeId={item().id} />
            <InspectorSectionHeading title={t("architecture.layer.violations")} />
            <Violations facts={facts()} />
            <NodeRelations map={props.map} nodeId={item().id} names={names()} />
          </View>
        );
      }}
    </If>
  );
}

export function DetailRow(props: { readonly label: string; readonly value: string }) {
  return (
    <View class="flex-row items-center justify-between gap-2">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="text-sm text-strong tabular-nums">{props.value}</Text>
    </View>
  );
}
