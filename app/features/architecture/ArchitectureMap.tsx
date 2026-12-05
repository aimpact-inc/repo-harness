import { effect, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import type {
  ArchctxRefusalV1,
  ArchitectureImpactV1,
  ArchitectureLayerDirectionReason,
  ArchitectureMapV1,
  ArchitecturePullRequestImpactV1,
} from "../../contracts/src/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { ExternalLink, RhButton, RhCard, RhSelect, RhSpinner } from "../../ui";
import { ArchitectureLayers } from "./ArchitectureLayers";
import { counted, Gap, Note } from "./ArchitectureMapParts";
import { ArchitectureModules } from "./ArchitectureModules";
import { ArchitectureSequence, SequenceLensTools } from "./ArchitectureSequence";
import { ArchitectureTopology, TopologyLensTools } from "./ArchitectureTopology";
import {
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
  type MapLayerId,
} from "./architecture-map-layers";
import { defaultTopologyBase, type TopologyBase } from "./architecture-topology-layout";

export type ArchitectureBaseMap = "modules" | "layers" | "sequence" | "topology";

export interface ArchitectureMapSummary {
  readonly commit: string;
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
  if (layer === "violations") return String(violationItems(map));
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
  readonly layer: MapLayerId;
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
            <RhButton
              testID={`arch-layer-${item()}`}
              size="sm"
              variant={props.layer === item() ? "secondary" : "ghost"}
              label={countText() !== null ? `${label()} · ${countText()}` : label()}
              onPress={() => props.onLayer(item())}
            />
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
          <Text class="text-[13px] text-foreground">
            {t("architecture.layer.flow_steps.known", {
              count: steps().items?.length ?? 0,
            })}
          </Text>
        </If>
      </If>

      <If when={props.flowSteps && (steps().items?.length ?? 0) > 0}>
        <View class="gap-0.5 rounded bg-recessed p-2">
          <Each of={steps().items ?? []} key={(i) => `${i.flow}:${i.outcome ?? ""}:${i.step}`}>
            {(item) => (
              <Text class="text-[11px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                {item().flow} · {item().step}
                {item().reason_codes.length > 0 ? ` · ${item().reason_codes.join(", ")}` : ""}
              </Text>
            )}
          </Each>
        </View>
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
      <Text class="text-[13px] text-foreground">
        {t("architecture.layer.changes.summary", {
          commits: counted(changes.commits.length, "commit"),
          files: counted(changes.paths.length, "file", changes.truncated.paths),
          unowned: `${changes.truncated.paths ? "≥" : ""}${changes.unowned_paths.length}`,
        })}{" "}
        {new Date(changes.since).toLocaleString()} ·{" "}
        <Text style={{ fontFamily: FONT_MONO }}>{changes.base.slice(0, 12)}</Text>
      </Text>
      <Text class="text-[11px] text-muted-foreground">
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
      {debt.state === "ok" ? (
        <Text class="text-[13px] text-foreground">
          {t("architecture.layer.violations.debt", { count: debt.items.length })}
        </Text>
      ) : (
        <ViolationPartGap part="debt" missing={debt} />
      )}
      <If when={unowned.length > 0}>
        <View class="gap-0.5 rounded bg-recessed p-2">
          <Text class="text-[11px] font-semibold text-strong">
            {t("architecture.layer.unowned", { count: unowned.length })}
          </Text>
          <Each
            of={unowned.flatMap((item) => item.paths.map((p) => ({ kind: item.kind, path: p })))}
            key={(row) => `${row.kind}:${row.path}`}
          >
            {(row) => (
              <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                {row().path} · {t(`architecture.layer.debt.${row().kind}` as OperatorMessageKey)}
              </Text>
            )}
          </Each>
        </View>
      </If>
      {flows.state === "ok" ? (
        <Text class="text-[13px] text-foreground">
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
        <Text class="text-[13px] text-foreground">
          {t("architecture.layer.violations.anchors", {
            findings: anchors.nodes.reduce((sum, item) => sum + item.findings.length, 0),
            citations: anchors.citations,
          })}
        </Text>
      ) : (
        <ViolationPartGap part="anchors" missing={anchors} />
      )}
      {dependencies.state === "ok" ? (
        <Text class="text-[13px] text-foreground">
          {t("architecture.layer.violations.dependencies", { count: dependencies.edges.length })}
        </Text>
      ) : (
        <ViolationPartGap part="dependencies" missing={dependencies} />
      )}
      {layerDirection.state === "ok" ? (
        <Text class="text-[13px] text-foreground">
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

function LayerSummary(props: {
  readonly map: ArchitectureMapV1;
  readonly view: ArchitectureBaseMap;
  readonly layer: MapLayerId;
  readonly pullRequest: number | null;
  readonly onPullRequest: (number: number) => void;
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
        <Text class="text-[13px] text-foreground">
          {t("architecture.layer.tests.summary", {
            run: tests.run.id,
            failed: tests.capabilities.filter((item) => item.failed > 0).length,
            covered: tests.capabilities.length,
            capabilities,
          })}{" "}
          {new Date(tests.run.created_at).toLocaleString()} ·{" "}
          <Text style={{ fontFamily: FONT_MONO }}>{tests.run.head_sha.slice(0, 12)}</Text>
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
    const options: SelectItem[] = pullRequests.pull_requests.map((item) => ({
      value: String(item.number),
      title: `#${item.number} ${item.title}`,
    }));
    return (
      <View testID="arch-layer-summary-pull-requests" class="gap-2">
        <Text class="text-[13px] text-foreground">
          {t("architecture.layer.pull_requests.summary", { count: pullRequests.pull_requests.length })}{" "}
          {new Date(pullRequests.observed_at).toLocaleString()}
        </Text>
        <If when={options.length > 0}>
          <RhSelect
            testID="arch-pr-picker"
            accessibilityLabel={t("architecture.layer.pull_requests.pick")}
            placeholder={t("architecture.layer.pull_requests.none")}
            items={options}
            value={chosen ? String(chosen.number) : null}
            onChange={(val) => {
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
                <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                  {pr().head_sha!.slice(0, 12)}
                </Text>
              </If>
              <If when={pr().impact.state === "ok"}>
                <Text class="text-[13px] text-foreground">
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
      <Text class="text-[13px] text-foreground">
        {t("architecture.layer.decisions.summary", {
          count: counted(decisions.items.length, "decision"),
          applied: decisions.items.length - unapplied.length,
        })}
      </Text>
      <If when={unapplied.length > 0}>
        <View class="gap-0.5 rounded bg-recessed p-2">
          <Text class="text-[11px] font-semibold text-strong">
            {t("architecture.layer.decisions.unapplied", { count: unapplied.length })}
          </Text>
          <Each of={unapplied} key={(item) => item.id}>
            {(item) => (
              <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                {item().title} · {item().path}
              </Text>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function MapUnavailable(props: {
  readonly read: Exclude<ArchitectureMapRead, { readonly state: "ok" }>;
  readonly kept: boolean;
}) {
  const code = () => (props.read.reason === "archctx_error" ? archctxCode(props.read) : undefined);
  const pending = () => props.read.reason === "architecture_map_pending";

  return (
    <RhCard
      testID={`arch-map-unavailable-${props.read.reason}`}
      class={pending() ? "p-3 gap-1" : "p-3 gap-1 border-border bg-danger-tint"}
    >
      <If when={props.kept}>
        <Text class="text-[13px] font-medium text-strong">{t("architecture.map.kept")}</Text>
      </If>
      <Text class={pending() ? "text-[13px] text-foreground" : "text-[13px] text-danger-text"}>
        {t(
          `architecture.map.unavailable.${props.read.reason}` as OperatorMessageKey,
          code() === undefined ? undefined : { code: code()! },
        )}
      </Text>
      <Text class="text-[11px] text-muted-foreground">
        {t(`architecture.map.unavailable.${props.read.reason}.next` as OperatorMessageKey)}
      </Text>
    </RhCard>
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
  readonly view?: ArchitectureBaseMap;
  readonly read?: ArchitectureMapReader;
  readonly initialMap?: ArchitectureMapV1 | null;
  readonly refreshGeneration: number;
  readonly selections: ArchitectureSelections;
  readonly select: (action: ArchitectureSelect) => void;
  readonly onModule: (id: string) => void;
  readonly onSummary: (summary: ArchitectureMapSummary | null) => void;
}) {
  const activeView = () => props.view ?? "modules";
  const readFn = () => props.read ?? fetchArchitectureMap;

  const result = signal<{ readonly repositoryId: string; readonly read: ArchitectureMapRead } | null>(
    props.initialMap ? { repositoryId: props.repositoryId, read: { state: "ok", map: props.initialMap } } : null,
  );
  const shown = signal<{ readonly repositoryId: string; readonly map: ArchitectureMapV1 } | null>(
    props.initialMap ? { repositoryId: props.repositoryId, map: props.initialMap } : null,
  );

  const layer = signal<MapLayerId>("changes");
  const picked = signal<number | null>(null);
  const flow = signal<string | null>(null);
  const chosenBase = signal<TopologyBase | null>(null);
  const legacy = signal<boolean>(true);

  effect(() => {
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
          result.set({ repositoryId: repoId, read: next });
        } else {
          shown.set({ repositoryId: repoId, map: next.map });
          result.set({ repositoryId: repoId, read: next });
        }
      } else {
        result.set({ repositoryId: repoId, read: next });
      }
      if (next.state === "unavailable" && next.reason === "architecture_map_pending") {
        timer = setTimeout(() => void loadOnce(), 4000);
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

  const defaultBase = () => {
    const m = activeMap();
    return m === null || activeView() !== "topology" ? "namespace" : defaultTopologyBase(m);
  };
  const topologyBase = () => chosenBase() ?? defaultBase();
  const topologyScope = () => `${topologyBase()}:${legacy()}`;
  const topologySelected = () =>
    props.selections.topology?.scope === topologyScope() ? props.selections.topology.id : null;

  const currentRead = () => {
    const cur = result();
    return cur?.repositoryId === props.repositoryId ? cur.read : null;
  };

  return (
    <View testID="arch-map-view" class="flex-1 flex-col gap-3 min-h-0">
      <If when={currentRead() === null}>
        <View class="flex-row items-center gap-2 p-3">
          <RhSpinner label={t("architecture.map.loading")} />
        </View>
      </If>

      <If when={currentRead() && currentRead()!.state === "unavailable"}>
        <MapUnavailable
          read={currentRead() as Exclude<ArchitectureMapRead, { readonly state: "ok" }>}
          kept={activeMap() !== null}
        />
      </If>

      <If when={activeMap()}>
        {(m) => {
          const sidePanel = (
            <View class="gap-2 border-b border-hairline pb-2">
              <MapGaps map={m()} />
              <LayerSummary
                map={m()}
                view={activeView()}
                layer={layer()}
                pullRequest={pullRequest()}
                onPullRequest={(num) => picked.set(num)}
              />
            </View>
          );

          return (
            <If
              when={activeView() === "layers"}
              else={
                <View class="flex-1 flex-col gap-3 min-h-0">
                  <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-card px-3 py-2">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-[11px] font-semibold text-muted-foreground">
                        {t("architecture.layers")}
                      </Text>
                      <LayerBar
                        map={m()}
                        layer={layer()}
                        pullRequest={pullRequest()}
                        onLayer={(nextLayer) => layer.set(nextLayer)}
                      />
                    </View>
                    <If
                      when={activeView() === "sequence"}
                      else={
                        <If
                          when={activeView() === "topology"}
                          else={
                            <Text class="text-[11px] text-muted-foreground">
                              {t("architecture.lens.hint")}
                            </Text>
                          }
                        >
                          <TopologyLensTools
                            map={m()}
                            base={topologyBase()}
                            onBase={(b) => {
                              chosenBase.set(b);
                              props.select({ view: "topology", scope: "", id: null });
                            }}
                            legacy={legacy()}
                            onLegacy={(v) => {
                              legacy.set(v);
                              props.select({ view: "topology", scope: "", id: null });
                            }}
                          />
                        </If>
                      }
                    >
                      <SequenceLensTools
                        map={m()}
                        layer={layer()}
                        pullRequest={pullRequest()}
                        flowId={flow()}
                      />
                    </If>
                  </View>

                  <If when={activeView() === "modules"}>
                    <ArchitectureModules
                      map={m()}
                      layer={layer()}
                      pullRequest={pullRequest()}
                      selectedId={props.selections.modules?.id ?? null}
                      onSelect={(id) => props.select({ view: "modules", scope: "", id })}
                      side={sidePanel}
                      onModule={props.onModule}
                    />
                  </If>

                  <If when={activeView() === "sequence"}>
                    <ArchitectureSequence
                      map={m()}
                      layer={layer()}
                      pullRequest={pullRequest()}
                      flowId={flow()}
                      onFlow={(id) => {
                        flow.set(id);
                        props.select({ view: "sequence", scope: "", id: null });
                      }}
                      selection={props.selections.sequence ?? null}
                      onSelect={(flowId, id) =>
                        props.select({ view: "sequence", scope: flowId, id })
                      }
                      side={sidePanel}
                      onModule={props.onModule}
                    />
                  </If>

                  <If when={activeView() === "topology"}>
                    <ArchitectureTopology
                      map={m()}
                      layer={layer()}
                      pullRequest={pullRequest()}
                      base={topologyBase()}
                      legacy={legacy()}
                      selectedId={topologySelected()}
                      onSelect={(id) =>
                        props.select({ view: "topology", scope: topologyScope(), id })
                      }
                      side={sidePanel}
                      onModule={props.onModule}
                    />
                  </If>
                </View>
              }
            >
              <ArchitectureLayers
                map={m()}
                selectedId={props.selections.layers?.id ?? null}
                onSelect={(id) => props.select({ view: "layers", scope: "", id })}
              />
            </If>
          );
        }}
      </If>
    </View>
  );
}
