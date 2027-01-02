import { effect, signal, Text, View, type JSX } from "nsh";
import type {
  ArchctxRefusalV1,
  ArchitectureImpactV1,
  ArchitectureLayerDirectionReason,
  ArchitectureMapV1,
  ArchitecturePullRequestImpactV1,
} from "@rh/core/operator/architecture-map";
import { CodeText } from "../../components/CodeText";
import { ExternalLink } from "../../components/ExternalLink";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  Select,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  type SelectOption,
} from "../../ui";
import { ArchitectureLayers } from "./ArchitectureLayers";
import { ArchitecturePlan, planMarks } from "./ArchitecturePlan";
import { atCommit, counted, Gap, Note } from "./ArchitectureMapParts";
import { ArchitectureModules } from "./ArchitectureModules";
import { ArchitectureStewardPanel, createArchitectureSteward } from "./ArchitectureStewardPanel";
import { createArchitectureWorktree } from "./ArchitectureWorktreeSection";
import { ArchitectureSequence } from "./ArchitectureSequence";
import { ArchitectureTopology } from "./ArchitectureTopology";
import {
  ARCHITECTURE_MAP_PENDING_RETRY_MS,
  fetchArchitectureMap,
  type ArchitectureMapRead,
  type ArchitectureMapReader,
} from "./architecture-api";
import {
  archctxCode,
  firstImpactPullRequest,
  MAP_LAYERS,
  modulesLayerView,
  truncatedParts,
  violationItems,
  violationsComplete,
  type MapLayerId,
} from "./architecture-map-layers";
import type { EntryPlan } from "./architecture-plan";
import { graphKey } from "./architecture-worktree";

/** The base maps of the map view. The module drawer shows the sequence of its module. */
const MAP_BASES = ["modules", "layers", "sequence", "topology"] as const;
export type ArchitectureBaseMap = (typeof MAP_BASES)[number];

export interface ArchitectureMapSummary {
  readonly commit: string;
  /** `graphKey` of the map: the selections belong to it. */
  readonly graph: string;
  readonly collectedAt: string;
  readonly headRef: string | null;
  readonly archctxVersion: string;
  readonly modules: number;
  readonly flows: number;
}

export type ArchitectureSelections = Partial<
  Record<ArchitectureBaseMap | "history", { readonly scope: string; readonly id: string | null }>
>;

export type ArchitectureSelect = {
  readonly view: ArchitectureBaseMap | "history";
  readonly scope: string;
  readonly id: string | null;
};

function layerAvailable(map: ArchitectureMapV1, layer: MapLayerId): boolean {
  return layer === "violations"
    ? Object.values(map.layers.violations).some((part) => part.state === "ok")
    : map.layers[layer].state === "ok";
}

function layerCount(
  map: ArchitectureMapV1,
  layer: MapLayerId,
  pullRequest: number | null,
): string | null {
  if (!layerAvailable(map, layer)) return null;
  const { changes, pull_requests: pullRequests, tests, decisions } = map.layers;
  const modules = (id: MapLayerId) =>
    [...modulesLayerView(map, id, pullRequest).marks.values()].filter(
      (mark) => mark.tone !== "muted",
    ).length;
  if (layer === "changes") {
    return changes.state === "ok"
      ? t("architecture.layer.count.changes", {
          modules: counted(modules("changes"), "module", changes.truncated.nodes),
          commits: counted(changes.commits.length, "commit"),
        })
      : null;
  }
  if (layer === "violations") {
    const items = violationItems(map);
    if (violationsComplete(map)) return String(items);
    return items === 0 ? null : `≥${items}`;
  }
  if (layer === "pull_requests") {
    const impact =
      pullRequests.state === "ok"
        ? pullRequests.pull_requests.find((item) => item.number === pullRequest)?.impact
        : undefined;
    if (pullRequest === null) return null;
    return impact?.state === "ok"
      ? t("architecture.layer.count.pull_requests", {
          number: pullRequest,
          modules: counted(modules("pull_requests"), "module", impact.truncated.nodes),
        })
      : `#${pullRequest}`;
  }
  if (layer === "tests") {
    return tests.state === "ok"
      ? `${tests.capabilities.length} / ${map.nodes.filter((node) => node.kind === "capability").length}`
      : null;
  }
  return counted(decisions.items.length, "decision");
}

function LayerBar(props: {
  readonly map: ArchitectureMapV1;
  /** Null while the map shows an entry of the direction board. */
  readonly layer: MapLayerId | null;
  readonly pullRequest: number | null;
  readonly onLayer: (layer: MapLayerId) => void;
}) {
  return (
    <View class="flex-row flex-wrap items-center gap-1.5" accessibilityLabel={t("architecture.layers")}>
      <Each of={MAP_LAYERS} key={(item) => item}>
        {(item) => {
          const countText = () => layerCount(props.map, item(), props.pullRequest);
          const label = () => t(`architecture.layer.${item()}` as OperatorMessageKey);
          return (
            <Button
              testID={`arch-layer-${item()}`}
              size="sm"
              variant={props.layer === item() ? "secondary" : "ghost"}
              onPress={() => props.onLayer(item())}
            >
              {countText() !== null ? `${label()} · ${countText()}` : label()}
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function ImpactNotes(props: {
  readonly part: string;
  readonly impact: ArchitectureImpactV1;
  readonly flowSteps: boolean;
}) {
  const steps = () => props.impact.flow_steps;
  const truncated = () => truncatedParts(props.impact.truncated);

  return (
    <View class="gap-1.5">
      <If when={props.flowSteps}>
        <If
          when={steps().status === "known"}
          else={
            <Gap part={`${props.part}.flow_steps`} reason={steps().reason_codes.join(" ")}>
              {t("architecture.layer.flow_steps.unknown", {
                reasons: steps().reason_codes.join(", "),
              })}
            </Gap>
          }
        >
          <Text class="text-sm text-foreground">
            {t("architecture.layer.flow_steps.known", {
              count: steps().items?.length ?? 0,
            })}
          </Text>
        </If>
      </If>

      <If when={props.flowSteps && (steps().items?.length ?? 0) > 0}>
        <Card variant="muted" size="xs" class="gap-0.5">
          <Each of={steps().items ?? []} key={(i) => `${i.flow}:${i.outcome ?? ""}:${i.step}`}>
            {(item) => (
              <Text class="font-mono text-xs text-foreground">
                {item().flow} · {item().step}
                {item().reason_codes.length > 0 ? ` · ${item().reason_codes.join(", ")}` : ""}
              </Text>
            )}
          </Each>
        </Card>
      </If>

      <If when={truncated().length > 0}>
        <Note part={`${props.part}.truncated`} reason={truncated().join(" ")}>
          {[
            t("architecture.layer.truncated", {
              parts: truncated()
                .map((item) => t(`architecture.layer.truncated.part.${item}` as OperatorMessageKey))
                .join(", "),
            }),
            ...(truncated().includes("paths") ? [t("architecture.layer.truncated.paths")] : []),
          ].join(" ")}
        </Note>
      </If>
    </View>
  );
}

function ChangesLayerSummary(props: {
  readonly map: ArchitectureMapV1;
  readonly view: ArchitectureBaseMap;
}) {
  const changes = props.map.layers.changes;
  if (changes.state === "unavailable") {
    return (
      <Gap part="changes" reason={changes.reason}>
        {changes.reason === "archctx_error"
          ? t("architecture.layer.changes.archctx_error", { code: archctxCode(changes) })
          : t(`architecture.layer.changes.${changes.reason}` as OperatorMessageKey)}
      </Gap>
    );
  }
  const count = (kind: "nodes" | "relations" | "flows", change: "added" | "removed" | "changed") =>
    changes.model.filter((item) => item.kind === kind && item.change === change).length;

  return (
    <View testID="arch-layer-summary-changes" class="gap-1.5">
      <Text class="text-sm text-foreground">
        {t("architecture.layer.changes.summary", {
          commits: counted(changes.commits.length, "commit"),
          files: counted(changes.paths.length, "file", changes.truncated.paths),
          unowned: `${changes.truncated.paths ? "≥" : ""}${changes.unowned_paths.length}`,
        })}{" "}
        {new Date(changes.since).toLocaleString()} ·{" "}
        <Text class="font-mono">{changes.base.slice(0, 12)}</Text>
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("architecture.layer.changes.model", {
          nodesAdded: count("nodes", "added"),
          nodesRemoved: count("nodes", "removed"),
          nodesChanged: count("nodes", "changed"),
          relationsAdded: count("relations", "added"),
          relationsRemoved: count("relations", "removed"),
          relationsChanged: count("relations", "changed"),
          flowsAdded: count("flows", "added"),
          flowsRemoved: count("flows", "removed"),
          flowsChanged: count("flows", "changed"),
        })}
      </Text>
      <ImpactNotes part="changes" impact={changes} flowSteps={props.view === "sequence"} />
    </View>
  );
}

function ViolationPartGap(props: {
  readonly part: "debt" | "flows" | "anchors" | "dependencies" | "layer_direction";
  readonly missing: { readonly reason: ArchitectureLayerDirectionReason } | ArchctxRefusalV1;
}) {
  const partLabel = t(`architecture.layer.violations.${props.part}.label` as OperatorMessageKey);
  const reason =
    props.missing.reason === "archctx_error"
      ? t("architecture.layer.reason.archctx_error", { code: archctxCode(props.missing) })
      : t(`architecture.layer.reason.${props.missing.reason}` as OperatorMessageKey);
  return (
    <Gap part={`violations.${props.part}`} reason={props.missing.reason}>
      {t("architecture.layer.violations.gap", { part: partLabel, reason })}
    </Gap>
  );
}

function ViolationsLayerSummary(props: { readonly map: ArchitectureMapV1 }) {
  const { debt, flows, anchors, dependencies, layer_direction: layerDirection } = props.map.layers.violations;
  const unowned = debt.state === "ok" ? debt.items.filter((item) => item.nodes.length === 0) : [];

  return (
    <View testID="arch-layer-summary-violations" class="gap-1.5">
      <Text class="text-xs font-semibold text-strong">
        {atCommit(t("architecture.layer.violations"), props.map)}
      </Text>
      {debt.state === "ok" ? (
        <Text class="text-sm text-foreground">
          {t("architecture.layer.violations.debt", { count: debt.items.length })}
        </Text>
      ) : (
        <ViolationPartGap part="debt" missing={debt} />
      )}
      <If when={unowned.length > 0}>
        <Card variant="muted" size="xs" class="gap-0.5">
          <Text class="text-xs font-semibold text-strong">
            {t("architecture.layer.unowned", { count: unowned.length })}
          </Text>
          <Each
            of={unowned.flatMap((item) => item.paths.map((p) => ({ kind: item.kind, path: p })))}
            key={(row) => `${row.kind}:${row.path}`}
          >
            {(row) => (
              <Text class="font-mono text-xs text-muted-foreground">
                {row().path} · {t(`architecture.layer.debt.${row().kind}` as OperatorMessageKey)}
              </Text>
            )}
          </Each>
        </Card>
      </If>
      {flows.state === "ok" ? (
        <Text class="text-sm text-foreground">
          {t("architecture.layer.violations.flows", {
            proven: flows.proven,
            selectors: flows.selectors,
            unprovable: flows.unprovable.length,
          })}
        </Text>
      ) : (
        <ViolationPartGap part="flows" missing={flows} />
      )}
      {anchors.state === "ok" ? (
        <Text class="text-sm text-foreground">
          {t("architecture.layer.violations.anchors", {
            findings: anchors.nodes.reduce((sum, item) => sum + item.findings.length, 0),
            citations: anchors.citations,
          })}
        </Text>
      ) : (
        <ViolationPartGap part="anchors" missing={anchors} />
      )}
      {dependencies.state === "ok" ? (
        <Text class="text-sm text-foreground">
          {t("architecture.layer.violations.dependencies", { count: dependencies.edges.length })}
        </Text>
      ) : (
        <ViolationPartGap part="dependencies" missing={dependencies} />
      )}
      {layerDirection.state === "ok" ? (
        <Text class="text-sm text-foreground">
          {t("architecture.layer.violations.layer_direction", {
            count: layerDirection.edges.length,
            imports: layerDirection.edges.reduce((sum, edge) => sum + edge.imports, 0),
            checked: layerDirection.imports,
          })}
        </Text>
      ) : layerDirection.reason === "model_layers_undeclared" ||
        layerDirection.reason === "layer_direction_undeclared" ? (
        <Note part="violations.layer_direction" reason={layerDirection.reason}>
          {t("architecture.layer.violations.gap", {
            part: t("architecture.layer.violations.layer_direction.label"),
            reason: t(`architecture.layer.reason.${layerDirection.reason}` as OperatorMessageKey),
          })}
        </Note>
      ) : (
        <ViolationPartGap part="layer_direction" missing={layerDirection} />
      )}
    </View>
  );
}

function pullRequestImpactSummaryText(
  impact: Extract<ArchitecturePullRequestImpactV1["impact"], { readonly state: "ok" }>,
): string {
  return t("architecture.layer.pull_requests.impact", {
    files: counted(impact.paths.length, "file", impact.truncated.paths),
    nodes: counted(impact.nodes.length, "node", impact.truncated.nodes),
    unowned: `${impact.truncated.paths ? "≥" : ""}${impact.unowned_paths.length}`,
  });
}

function pullRequestImpactGapText(
  impact: Extract<ArchitecturePullRequestImpactV1["impact"], { readonly state: "unavailable" }>,
): string {
  return impact.reason === "archctx_error"
    ? t("architecture.layer.pull_requests.pr.archctx_error", { code: archctxCode(impact) })
    : t(`architecture.layer.pull_requests.pr.${impact.reason}` as OperatorMessageKey);
}

/** Background map revalidation interval once the first snapshot has arrived. */
const ARCHITECTURE_MAP_REFRESH_INTERVAL_MS = 5_000;

/** A plain function, not a component: a component body runs one time, so its choice would keep the first layer. */
function layerSummary(props: {
  readonly map: ArchitectureMapV1;
  readonly view: ArchitectureBaseMap;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly onPullRequest: (number: number) => void;
  readonly onOpenDoc?: (path: string) => void;
}) {
  if (props.layer === "changes") {
    return <ChangesLayerSummary map={props.map} view={props.view} />;
  }
  if (props.layer === "violations") {
    return <ViolationsLayerSummary map={props.map} />;
  }
  if (props.layer === "tests") {
    const { tests } = props.map.layers;
    if (tests.state === "unavailable") {
      return (
        <Gap part="tests" reason={tests.reason}>
          {t(`architecture.layer.tests.${tests.reason}` as OperatorMessageKey)}
        </Gap>
      );
    }
    const capabilities = props.map.nodes.filter((node) => node.kind === "capability").length;
    return (
      <View testID="arch-layer-summary-tests" class="gap-1.5">
        <Text class="text-sm text-foreground">
          {t("architecture.layer.tests.summary", {
            run: tests.run.id,
            failed: tests.capabilities.filter((item) => item.failed > 0).length,
            covered: tests.capabilities.length,
            capabilities,
          })}{" "}
          {new Date(tests.run.created_at).toLocaleString()} ·{" "}
          <Text class="font-mono">{tests.run.head_sha.slice(0, 12)}</Text>
        </Text>
        <If when={tests.results !== "ok"}>
          <Gap part="results" reason={tests.results}>
            {t(`architecture.layer.tests.results.${tests.results}` as OperatorMessageKey)}
          </Gap>
        </If>
      </View>
    );
  }
  if (props.layer === "pull_requests") {
    const pullRequests = props.map.layers.pull_requests;
    if (pullRequests.state === "unavailable") {
      return (
        <Gap part="pull_requests" reason={pullRequests.reason}>
          {t(`architecture.layer.pull_requests.${pullRequests.reason}` as OperatorMessageKey)}
        </Gap>
      );
    }
    const chosen = pullRequests.pull_requests.find((item) => item.number === props.pullRequest) ?? null;
    const options: SelectOption[] = pullRequests.pull_requests.map((item) => ({
      value: String(item.number),
      title: `#${item.number} ${item.title}`,
    }));
    return (
      <View testID="arch-layer-summary-pull-requests" class="gap-2">
        <Text class="text-sm text-foreground">
          {t("architecture.layer.pull_requests.summary", { count: pullRequests.pull_requests.length })}{" "}
          {new Date(pullRequests.observed_at).toLocaleString()}
        </Text>
        <If when={options.length > 0}>
          <Select
            testID="arch-pr-picker"
            accessibilityLabel={t("architecture.layer.pull_requests.pick")}
            placeholder={t("architecture.layer.pull_requests.none")}
            items={options}
            value={chosen ? String(chosen.number) : null}
            onValueChange={(val) => {
              const num = Number(val);
              if (Number.isInteger(num) && num > 0) props.onPullRequest(num);
            }}
          />
        </If>
        <If when={chosen}>
          {(pr) => (
            <View class="gap-1.5">
              <ExternalLink href={pr().url} label={`#${pr().number} ${pr().title}`} />
              <If when={pr().head_sha !== null}>
                <Text class="font-mono text-xs text-muted-foreground">
                  {pr().head_sha!.slice(0, 12)}
                </Text>
              </If>
              <If when={pr().impact.state === "ok"}>
                <Text class="text-sm text-foreground">
                  {pullRequestImpactSummaryText(
                    pr().impact as Extract<
                      ArchitecturePullRequestImpactV1["impact"],
                      { readonly state: "ok" }
                    >,
                  )}
                </Text>
              </If>
              <If when={pr().impact.state === "ok"}>
                <ImpactNotes
                  part="pull_request"
                  impact={pr().impact as ArchitectureImpactV1}
                  flowSteps={props.view === "sequence"}
                />
              </If>
              <If when={pr().impact.state === "unavailable"}>
                <Gap part="pull_request">
                  {pullRequestImpactGapText(
                    pr().impact as Extract<
                      ArchitecturePullRequestImpactV1["impact"],
                      { readonly state: "unavailable" }
                    >,
                  )}
                </Gap>
              </If>
            </View>
          )}
        </If>
      </View>
    );
  }
  const { decisions } = props.map.layers;
  const unapplied = decisions.items.filter((item) => item.applies_to.length === 0);
  return (
    <View testID="arch-layer-summary-decisions" class="gap-1.5">
      <Text class="text-sm text-foreground">
        {t("architecture.layer.decisions.summary", {
          count: counted(decisions.items.length, "decision"),
          applied: decisions.items.length - unapplied.length,
        })}
      </Text>
      <If when={unapplied.length > 0}>
        <Card variant="muted" size="xs" class="gap-0.5">
          <Text class="text-xs font-semibold text-strong">
            {t("architecture.layer.decisions.unapplied", { count: unapplied.length })}
          </Text>
          <Each of={unapplied} key={(item) => item.id}>
            {(item) => (
              <If
                when={props.onOpenDoc}
                else={
                  <Text class="font-mono text-xs text-muted-foreground">
                    {item().title} · {item().path}
                  </Text>
                }
              >
                {(openDoc) => (
                  <Button
                    testID={`arch-decision-open-${item().id}`}
                    size="xs"
                    variant="ghost"
                    class="justify-start px-1.5 h-auto py-0.5 font-mono"
                    onPress={() => openDoc()(item().path)}
                  >
                    {item().title} · {item().path}
                  </Button>
                )}
              </If>
            )}
          </Each>
        </Card>
      </If>
    </View>
  );
}

function MapUnavailable(props: {
  readonly read: Exclude<ArchitectureMapRead, { readonly state: "ok" }>;
  readonly kept: boolean;
  readonly onBrowse?: () => void;
}) {
  const code = () => (props.read.reason === "archctx_error" ? archctxCode(props.read) : undefined);
  const pending = () => props.read.reason === "architecture_map_pending";

  return (
    <Alert testID={`arch-map-unavailable-${props.read.reason}`} variant={pending() ? "default" : "destructive"}>
      <AlertTitle>
        {t(
          `architecture.map.unavailable.${props.read.reason}` as OperatorMessageKey,
          code() === undefined ? undefined : { code: code()! },
        )}
      </AlertTitle>
      <If when={props.kept}>
        <AlertDescription>{t("architecture.map.kept")}</AlertDescription>
      </If>
      <AlertDescription>
        <CodeText class="text-sm text-muted-foreground">
          {t(`architecture.map.unavailable.${props.read.reason}.next` as OperatorMessageKey)}
        </CodeText>
      </AlertDescription>
      <If when={props.kept ? undefined : props.onBrowse}>
        {(browse) => (
          <View class="flex-row pt-1">
            <Button testID="arch-map-browse-modules" size="sm" variant="outline" onPress={() => browse()()}>
              {t("architecture.map.browse")}
            </Button>
          </View>
        )}
      </If>
    </Alert>
  );
}

function MapGaps(props: { readonly map: ArchitectureMapV1 }) {
  return (
    <View class="gap-1.5">
      <If when={props.map.sizes.state === "unavailable"}>
        <Gap part="sizes" reason={(props.map.sizes as { readonly reason: string }).reason}>
          {t(
            `architecture.map.sizes.${(props.map.sizes as { readonly reason: string }).reason}` as OperatorMessageKey,
          )}
        </Gap>
      </If>
      <If when={props.map.dependencies.state === "unavailable"}>
        <Gap
          part="dependencies"
          reason={(props.map.dependencies as { readonly reason: string }).reason}
        >
          {t(
            `architecture.map.dependencies.${(props.map.dependencies as { readonly reason: string }).reason}` as OperatorMessageKey,
          )}
        </Gap>
      </If>
    </View>
  );
}

export function ArchitectureMap(props: {
  readonly repositoryId: string;
  readonly origin: string | null;
  /** Shows the sequence base map of this module's flows (the module drawer) in place of the map view. */
  readonly capability?: string;
  readonly read?: ArchitectureMapReader;
  readonly initialMap?: ArchitectureMapV1 | null;
  readonly initialLayer?: MapLayerId;
  readonly refreshGeneration: number;
  readonly selections: ArchitectureSelections;
  readonly select: (action: ArchitectureSelect) => void;
  readonly onModule: (id: string) => void;
  readonly onOpenDoc?: (path: string) => void;
  /** Opens the module list without a map. The module index is read without the map. */
  readonly onBrowse?: () => void;
  readonly onSummary: (summary: ArchitectureMapSummary | null) => void;
  /** More of the decision layer, under its summary while the layer is on. */
  readonly decisions?: () => JSX.Element;
  /** An entry of the direction board to show on the module map, until a layer or another base map is chosen. */
  readonly plan?: EntryPlan | null;
  readonly onPlanEnd?: () => void;
  readonly onBoard?: () => void;
  readonly onAskPm?: import("./ArchitectureStewardPanel").ArchitectureStewardProps["onAskPm"];
}) {
  const base = signal<ArchitectureBaseMap>("modules");
  const activeView = (): ArchitectureBaseMap => 
    props.capability !== undefined ? "sequence" : props.plan ? "modules" : base();
  const readFn = () => props.read ?? fetchArchitectureMap;

  const result = signal<{ readonly repositoryId: string; readonly read: ArchitectureMapRead } | null>(
    props.initialMap ? { repositoryId: props.repositoryId, read: { state: "ok", map: props.initialMap } } : null,
  );
  const shown = signal<{ readonly repositoryId: string; readonly map: ArchitectureMapV1 } | null>(
    props.initialMap ? { repositoryId: props.repositoryId, map: props.initialMap } : null,
  );

  const layer = signal<MapLayerId>(props.initialLayer ?? "changes");
  const picked = signal<number | null>(null);
  const flow = signal<string | null>(null);
  // The pull request to compare with the entry. No choice is made for the reader: the board names no pull request.
  const compared = signal<{ readonly entry: string; readonly number: number } | null>(null);
  const planPullRequest = () => (compared()?.entry === props.plan?.id ? compared()?.number ?? null : null);
  const showLayer = (next: MapLayerId) => {
    props.onPlanEnd?.();
    layer.set(next);
  };
  const showBase = (next: ArchitectureBaseMap) => {
    props.onPlanEnd?.();
    base.set(next);
  };

  let source: string | null = null;
  effect(() => {
    // A return to a repository or a server waits for its new answer. A refresh keeps the map on screen.
    const nextSource = JSON.stringify([props.origin, props.repositoryId]);
    if (source !== null && source !== nextSource) {
      result.set(null);
      shown.set(null);
    }
    source = nextSource;
    if (props.initialMap) {
      result.set({ repositoryId: props.repositoryId, read: { state: "ok", map: props.initialMap } });
      shown.set({ repositoryId: props.repositoryId, map: props.initialMap });
      return;
    }
    const repoId = props.repositoryId;
    const origin = props.origin;
    const gen = props.refreshGeneration;
    if (!origin) return;
    void gen;

    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const loadOnce = async () => {
      const next = await readFn()(origin, repoId, ac.signal);
      if (ac.signal.aborted) return;
      if (next.state === "ok") {
        const curShown = shown();
        if (
          curShown?.repositoryId === repoId
          && JSON.stringify(curShown.map) === JSON.stringify({ ...next.map, collected_at: curShown.map.collected_at })
        ) {
          // An equal map draws nothing again; only the end of a failed read is news.
          if (result()?.read.state !== "ok") result.set({ repositoryId: repoId, read: next });
        } else {
          shown.set({ repositoryId: repoId, map: next.map });
          result.set({ repositoryId: repoId, read: next });
        }
      } else {
        result.set({ repositoryId: repoId, read: next });
      }
      if (next.state === "unavailable" && next.reason === "architecture_map_pending") {
        timer = setTimeout(() => void loadOnce(), ARCHITECTURE_MAP_PENDING_RETRY_MS);
      } else {
        timer = setTimeout(() => void loadOnce(), ARCHITECTURE_MAP_REFRESH_INTERVAL_MS);
      }
    };

    void loadOnce();
    return () => {
      ac.abort();
      if (timer !== null) clearTimeout(timer);
    };
  });

  const activeMap = () => {
    const curShown = shown();
    return curShown?.repositoryId === props.repositoryId ? curShown.map : null;
  };

  effect(() => {
    const m = activeMap();
    props.onSummary(
      m === null
        ? null
        : {
            commit: m.commit,
            graph: graphKey(m),
            collectedAt: m.collected_at,
            headRef: m.head_ref,
            archctxVersion: m.archctx_version,
            modules: m.nodes.filter((node) => node.kind === "capability").length,
            flows: m.flows.length,
          },
    );
    return () => props.onSummary(null);
  });

  const pullRequest = () => {
    const m = activeMap();
    if (!m) return null;
    const p = picked();
    const listed =
      m.layers.pull_requests.state === "ok"
      && m.layers.pull_requests.pull_requests.some((item) => item.number === p);
    return listed ? p : firstImpactPullRequest(m);
  };

  const currentRead = () => {
    const cur = result();
    return cur?.repositoryId === props.repositoryId ? cur.read : null;
  };
  const refreshed = () => currentRead()?.state === "ok";

  return (
    <View testID="arch-map-view" class="flex-1 flex-col gap-3 min-h-0">
      <If when={currentRead() === null}>
        <View class="flex-row items-center gap-2 p-3">
          <Spinner label={t("architecture.map.loading")} />
        </View>
      </If>

      <If when={currentRead() && currentRead()!.state === "unavailable"}>
        <MapUnavailable
          read={currentRead() as Exclude<ArchitectureMapRead, { readonly state: "ok" }>}
          kept={activeMap() !== null}
          onBrowse={props.onBrowse}
        />
      </If>

      <If when={activeMap()}>
        {(m) => {
          // The module drawer shows the flows of its module only.
          const flowsMap = () =>
            props.capability === undefined
              ? m()
              : { ...m(), flows: m().flows.filter((entry) => entry.capability === props.capability) };
          // Each base map draws its own elements: an element that moves between branches loses its text on the next change.
          const side = () => (
            <View class="gap-2">
              <MapGaps map={m()} />
              {layerSummary({
                map: m(),
                view: activeView(),
                layer: layer(),
                pullRequest: pullRequest(),
                onPullRequest: (num) => picked.set(num),
                onOpenDoc: props.onOpenDoc,
              })}
              <If when={layer() === "decisions" ? props.decisions : undefined}>
                {(decisions) => decisions()()}
              </If>
            </View>
          );
          const contract = createArchitectureSteward({
            get repositoryId() { return props.repositoryId; },
            get origin() { return props.origin; },
            get refreshGeneration() { return props.refreshGeneration; },
            get onAskPm() { return props.onAskPm; },
            onFocusFinding: (focus) => {
              if (focus?.primaryNodeId) {
                const targetView = focus.visualLens === "layers" ? "layers" : "modules";
                props.select({ view: targetView, scope: "", id: focus.primaryNodeId });
              }
            },
            onSwitchLayer: showLayer,
            onSwitchBase: showBase,
            onOpenModuleSequence: (moduleId) => props.onModule(moduleId),
          });
          const worktree = createArchitectureWorktree({
            get map() { return m(); },
            get refreshed() { return refreshed(); },
            get selectedId() {
              const view = activeView();
              return view === "modules" || view === "layers" ? props.selections[view]?.id ?? null : null;
            },
            onShowLane: (id) => {
              showBase("layers");
              props.select({ view: "layers", scope: "", id });
            },
          });
          const steward = () => <ArchitectureStewardPanel steward={contract} worktree={worktree} />;

          return (
            <View class="flex-1 flex-col gap-3 min-h-0">
              <View testID="arch-toolbar" class="flex-row flex-wrap items-center gap-3">
                <If when={props.capability === undefined}>
                  <Tabs value={activeView()} onValueChange={(next) => showBase(next as ArchitectureBaseMap)}>
                    <TabsList testID="arch-base-tabs" accessibilityLabel={t("architecture.base")}>
                      <Each of={MAP_BASES} key={(item) => item}>
                        {(item) => (
                          <TabsTrigger testID={`arch-base-${item()}`} value={item()}>
                            {t(`architecture.base.${item()}` as OperatorMessageKey)}
                          </TabsTrigger>
                        )}
                      </Each>
                    </TabsList>
                  </Tabs>
                </If>
                <If when={activeView() !== "layers"}>
                  <LayerBar
                    map={m()}
                    layer={props.plan ? null : layer()}
                    pullRequest={pullRequest()}
                    onLayer={showLayer}
                  />
                </If>
              </View>

              <If when={activeView() === "modules"}>
                <ArchitectureModules
                  map={m()}
                  layer={layer()}
                  pullRequest={pullRequest()}
                  refreshed={refreshed()}
                  selectedId={props.selections.modules?.id ?? null}
                  onSelect={(id) => props.select({ view: "modules", scope: "", id })}
                  plan={props.plan ? planMarks(m(), props.plan, planPullRequest()) : null}
                  lead={() => (
                    <If when={props.plan} else={steward()}>
                      {(plan) => (
                        <ArchitecturePlan
                          map={m()}
                          plan={plan()}
                          pullRequest={planPullRequest()}
                          onPullRequest={(number) => compared.set({ entry: plan().id, number })}
                          onBoard={() => props.onBoard?.()}
                          onEnd={() => props.onPlanEnd?.()}
                        />
                      )}
                    </If>
                  )}
                  side={() => <If when={!props.plan}>{side()}</If>}
                  onModule={props.onModule}
                  onOpenDoc={props.onOpenDoc}
                />
              </If>

              <If when={activeView() === "layers"}>
                <ArchitectureLayers
                  map={m()}
                  refreshed={refreshed()}
                  selectedId={props.selections.layers?.id ?? null}
                  onSelect={(id) => props.select({ view: "layers", scope: "", id })}
                  lead={steward}
                />
              </If>

              <If when={activeView() === "sequence"}>
                <ArchitectureSequence
                  map={flowsMap()}
                  layer={layer()}
                  pullRequest={pullRequest()}
                  flowId={flow()}
                  onFlow={(id) => {
                    flow.set(id);
                    props.select({ view: "sequence", scope: "", id: null });
                  }}
                  selection={props.selections.sequence ?? null}
                  onSelect={(flowId, id) => props.select({ view: "sequence", scope: flowId, id })}
                  lead={props.capability === undefined ? steward : undefined}
                  side={side}
                  onModule={props.onModule}
                />
              </If>

              <If when={activeView() === "topology"}>
                <ArchitectureTopology
                  map={m()}
                  layer={layer()}
                  pullRequest={pullRequest()}
                  selectedId={props.selections.topology?.id ?? null}
                  onSelect={(id) => props.select({ view: "topology", scope: "", id })}
                  lead={steward}
                  side={side}
                  onModule={props.onModule}
                />
              </If>
            </View>
          );
        }}
      </If>
    </View>
  );
}
