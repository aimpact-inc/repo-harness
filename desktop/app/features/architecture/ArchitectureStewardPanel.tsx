import { effect, signal, Text, View } from "nsh";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type {
  ArchitectureContractDriftViewV1,
  ArchitectureRepairViewV1,
  PublicArchitectureDriftFindingV1,
} from "@rh/core/operator/architecture-steward";
import { t } from "../../i18n";
import { Badge, Button, Card, type BadgeVariant } from "../../ui";
import { domainId } from "./architecture-modules-layout";
import { modulesLayerView, type MapLayerId } from "./architecture-map-layers";
import {
  ARCHITECTURE_REPAIR_POLL_MS,
  dispatchArchitectureOarRepair,
  fetchArchitectureContractDrift,
  fetchArchitectureRepairView,
} from "./architecture-steward-api";

export interface ArchitectureStewardFocus {
  readonly findingId: string;
  readonly visualLens: "topology" | "layers" | "sequence";
  readonly primaryNodeId: string | null;
  readonly focusNodeIds: readonly string[];
  readonly blastRadiusNodeIds: readonly string[];
}

interface DomainSummaryPill {
  readonly domain: string;
  readonly moduleCount: number;
  readonly violationCount: number;
  readonly firstModuleId: string;
}

function summarizeDomains(map: ArchitectureMapV1): readonly DomainSummaryPill[] {
  const marks = modulesLayerView(map, "violations").marks;
  const grouped = new Map<string, { count: number; violations: number; firstId: string }>();
  for (const node of map.nodes) {
    if (node.kind !== "capability") continue;
    const dom = domainId(node);
    const vCount = marks.get(node.id)?.count ?? 0;
    const cur = grouped.get(dom);
    if (!cur) {
      grouped.set(dom, { count: 1, violations: vCount, firstId: node.id });
    } else {
      grouped.set(dom, {
        count: cur.count + 1,
        violations: cur.violations + vCount,
        firstId: cur.firstId,
      });
    }
  }
  return [...grouped.entries()]
    .sort(([a, av], [b, bv]) => bv.violations - av.violations || a.localeCompare(b))
    .map(([domain, stats]) => ({
      domain,
      moduleCount: stats.count,
      violationCount: stats.violations,
      firstModuleId: stats.firstId,
    }));
}

const LIGHT_VARIANT: Readonly<Record<"green" | "yellow" | "red", BadgeVariant>> = {
  green: "success",
  yellow: "warning",
  red: "destructive",
};

function makeRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function ArchitectureStewardPanel(props: {
  readonly repositoryId: string;
  readonly origin: string | null;
  readonly map: ArchitectureMapV1;
  readonly refreshGeneration: number;
  readonly onFocusFinding: (focus: ArchitectureStewardFocus | null) => void;
  readonly onSwitchLayer: (layer: MapLayerId) => void;
  readonly onSwitchBase: (base: "modules" | "layers") => void;
  readonly onOpenModuleSequence: (moduleId: string) => void;
}) {
  const drift = signal<ArchitectureContractDriftViewV1 | null>(null);
  const selectedFindingId = signal<string | null>(null);
  const repairsByFinding = signal<Readonly<Record<string, ArchitectureRepairViewV1>>>({});
  const dispatchError = signal<string | null>(null);
  const localRefresh = signal(0);

  effect(() => {
    const origin = props.origin;
    const repoId = props.repositoryId;
    const gen = props.refreshGeneration + localRefresh();
    void gen;
    if (!origin) return;
    const ac = new AbortController();
    void (async () => {
      const read = await fetchArchitectureContractDrift(origin, repoId, ac.signal);
      if (ac.signal.aborted) return;
      if (read.state === "ok") {
        drift.set(read.drift);
        const curId = selectedFindingId();
        if (curId !== null) {
          const stillExists =
            read.drift.blockers.some((item) => item.id === curId)
            || read.drift.advisories.some((item) => item.id === curId);
          if (!stillExists) {
            selectedFindingId.set(null);
            props.onFocusFinding(null);
          }
        }
      }
    })();
    return () => ac.abort();
  });

  const allFindings = (): readonly PublicArchitectureDriftFindingV1[] => {
    const cur = drift();
    return cur === null ? [] : [...cur.blockers, ...cur.advisories];
  };

  const selectedFinding = (): PublicArchitectureDriftFindingV1 | null => {
    const id = selectedFindingId();
    return id === null ? null : allFindings().find((item) => item.id === id) ?? null;
  };

  const selectFinding = (finding: PublicArchitectureDriftFindingV1) => {
    if (selectedFindingId() === finding.id) {
      selectedFindingId.set(null);
      props.onFocusFinding(null);
      return;
    }
    selectedFindingId.set(finding.id);
    const primary = finding.affected_nodes[0] ?? null;
    const blast = [
      ...finding.blast_radius.upstream_callers,
      ...finding.blast_radius.downstream_targets,
    ];
    props.onFocusFinding({
      findingId: finding.id,
      visualLens: finding.visual_lens,
      primaryNodeId: primary,
      focusNodeIds: finding.affected_nodes,
      blastRadiusNodeIds: blast,
    });
    if (finding.visual_lens === "layers") {
      props.onSwitchBase("layers");
    } else if (finding.visual_lens === "sequence" && primary !== null) {
      props.onOpenModuleSequence(primary);
    } else {
      props.onSwitchBase("modules");
      props.onSwitchLayer("violations");
    }
  };

  const handleDispatchRepair = async (finding: PublicArchitectureDriftFindingV1) => {
    const origin = props.origin;
    if (!origin) return;
    dispatchError.set(null);
    const answer = await dispatchArchitectureOarRepair({
      request_id: makeRequestId(),
      repository_id: props.repositoryId,
      finding_id: finding.id,
    });
    if (!answer.ok) {
      dispatchError.set(answer.message);
      return;
    }
    const repairId = answer.data.repair_id;
    const poll = async () => {
      const read = await fetchArchitectureRepairView(origin, repairId);
      if (read.state !== "ok") return;
      repairsByFinding.update((cur) => ({ ...cur, [finding.id]: read.view }));
      if (read.view.state === "running" || read.view.verification === "pending") {
        setTimeout(() => void poll(), ARCHITECTURE_REPAIR_POLL_MS);
        return;
      }
      if (read.view.verification === "verified_green") {
        localRefresh.update((n) => n + 1);
      }
    };
    void poll();
  };

  const domains = () => summarizeDomains(props.map);
  const postureLight = (): "green" | "yellow" | "red" => {
    const cur = drift();
    if (cur !== null) return cur.light;
    const anyViolation = domains().some((d) => d.violationCount > 0);
    return anyViolation ? "yellow" : "green";
  };

  return (
    <Card testID="arch-steward-panel" size="xs" class="flex-col gap-2.5">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-2">
          <Badge variant={LIGHT_VARIANT[postureLight()]}>
            {t(`architecture.steward.light.${postureLight()}`)}
          </Badge>
          <Text class="text-sm font-semibold text-foreground">
            {t(`architecture.steward.headline.${postureLight()}`)}
          </Text>
          <If when={drift()}>
            {(cur) => (
              <Text class="font-mono text-xs text-muted-foreground">
                {t("architecture.steward.scope", {
                  files: cur().provenance.files_evaluated,
                  blockers: cur().blockers.length,
                  advisories: cur().advisories.length,
                })}
              </Text>
            )}
          </If>
        </View>

        <If when={drift() && drift()!.active_intents.length > 0}>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={drift()!.active_intents} key={(intent) => intent.id}>
              {(intent) => (
                <Badge variant="outline">
                  {intent().title}
                </Badge>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View class="flex-row flex-wrap items-center gap-1.5">
        <Text class="text-xs font-medium text-muted-foreground">
          {t("architecture.steward.domains")}
        </Text>
        <Each of={domains()} key={(d) => d.domain}>
          {(d) => (
            <Button
              testID={`arch-steward-domain-${d().domain}`}
              size="xs"
              variant={d().violationCount > 0 ? "secondary" : "ghost"}
              onPress={() => {
                props.onSwitchBase("modules");
                if (d().violationCount > 0) props.onSwitchLayer("violations");
                props.onFocusFinding({
                  findingId: `domain:${d().domain}`,
                  visualLens: "topology",
                  primaryNodeId: d().firstModuleId,
                  focusNodeIds: [d().firstModuleId],
                  blastRadiusNodeIds: [],
                });
              }}
            >
              {d().violationCount > 0
                ? `${d().domain} (${d().moduleCount}) · ${d().violationCount}!`
                : `${d().domain} (${d().moduleCount})`}
            </Button>
          )}
        </Each>
      </View>

      <If when={allFindings().length > 0}>
        <View class="flex-col gap-1.5">
          <Each of={allFindings()} key={(f) => f.id}>
            {(finding) => {
              const repair = () => repairsByFinding()[finding().id] ?? null;
              const isSelected = () => selectedFindingId() === finding().id;
              return (
                <Card
                  testID={`arch-drift-finding-${finding().id}`}
                  variant={isSelected() ? "default" : "muted"}
                  size="xs"
                  class="flex-col gap-2"
                >
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Badge variant={finding().severity === "error" || finding().severity === "critical" ? "destructive" : "warning"}>
                        {finding().kind}
                      </Badge>
                      <Text class="text-xs font-medium text-foreground">
                        {finding().human_summary}
                      </Text>
                      <If when={finding().diff_attribution.file}>
                        {(file) => (
                          <Text class="font-mono text-xs text-muted-foreground">
                            {file()}
                          </Text>
                        )}
                      </If>
                    </View>

                    <View class="flex-row items-center gap-1.5">
                      <Button
                        testID={`arch-drift-focus-${finding().id}`}
                        size="xs"
                        variant={isSelected() ? "secondary" : "outline"}
                        onPress={() => selectFinding(finding())}
                      >
                        {isSelected() ? t("architecture.steward.unfocus") : t("architecture.steward.focus")}
                      </Button>
                      <Button
                        testID={`arch-drift-repair-${finding().id}`}
                        size="xs"
                        variant="default"
                        disabled={repair()?.state === "running"}
                        onPress={() => void handleDispatchRepair(finding())}
                      >
                        {repair()?.state === "running"
                          ? t("architecture.steward.repairRunning")
                          : t("architecture.steward.askAgent")}
                      </Button>
                    </View>
                  </View>

                  <If when={repair()}>
                    {(rep) => (
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Badge
                          variant={
                            rep().verification === "verified_green"
                              ? "success"
                              : rep().verification === "still_drifting"
                                ? "warning"
                                : "outline"
                          }
                        >
                          {t(`architecture.steward.verify.${rep().verification}`)}
                        </Badge>
                        <Text class="text-xs text-muted-foreground">{rep().summary}</Text>
                      </View>
                    )}
                  </If>

                  <If when={isSelected()}>
                    <View class="flex-col gap-1 pt-1">
                      <Text class="text-xs text-foreground">
                        {`${t("architecture.steward.why")}: ${finding().agent_repair_directive.why}`}
                      </Text>
                      <Text class="text-xs text-foreground">
                        {`${t("architecture.steward.howToFix")}: ${finding().agent_repair_directive.how_to_fix}`}
                      </Text>
                      <Text class="font-mono text-xs text-muted-foreground">
                        {`${t("architecture.steward.blastRadius")}: ${
                          [...finding().blast_radius.upstream_callers, ...finding().blast_radius.downstream_targets].join(", ")
                          || t("architecture.none")
                        }`}
                      </Text>
                    </View>
                  </If>
                </Card>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={dispatchError()}>
        {(err) => (
          <Text class="text-xs text-destructive">{err()}</Text>
        )}
      </If>
    </Card>
  );
}
