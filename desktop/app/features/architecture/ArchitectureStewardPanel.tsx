import { cleanup, effect, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type {
  ArchitectureRepairViewV1,
  PublicArchitectureDriftFindingV1,
} from "@rh/core/operator/architecture-steward";
import { t } from "../../i18n";
import { Badge, Button, Card, type BadgeVariant } from "../../ui";
import { modulesLayerView, type MapLayerId } from "./architecture-map-layers";
import {
  ARCHITECTURE_REPAIR_POLL_MS,
  dispatchArchitectureOarRepair,
  fetchArchitectureContractDrift,
  fetchArchitectureRepairView,
  type ArchitectureDriftRead,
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
    // The map decoder gives every capability a domain.
    const dom = node.domain!;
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

/** Failed repair reads back off 2.4s, 4.8s, 9.6s, 19.2s; the fifth failure marks the row failed. */
const REPAIR_POLL_MAX_FAILED_READS = 5;

const LIGHT_VARIANT: Readonly<Record<"green" | "yellow" | "red", BadgeVariant>> = {
  green: "success",
  yellow: "warning",
  red: "destructive",
};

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
  // null while the first read runs. A failed read replaces the last packet, so a stale light never shows.
  const driftRead = signal<ArchitectureDriftRead | null>(null);
  const drift = () => {
    const read = driftRead();
    return read !== null && read.state === "ok" ? read.drift : null;
  };
  const selectedFindingId = signal<string | null>(null);
  const repairsByFinding = signal<Readonly<Record<string, ArchitectureRepairViewV1>>>({});
  const dispatchError = signal<string | null>(null);
  const localRefresh = signal(0);
  const repairPolls = new AbortController();
  const pollTimers = new Set<ReturnType<typeof setTimeout>>();
  cleanup(() => {
    repairPolls.abort();
    for (const timer of pollTimers) clearTimeout(timer);
    pollTimers.clear();
  });

  effect(() => {
    const origin = props.origin;
    const repoId = props.repositoryId;
    const gen = props.refreshGeneration + localRefresh();
    void gen;
    if (!origin) {
      driftRead.set({ state: "unavailable", reason: "no_origin" });
      return;
    }
    const ac = new AbortController();
    void (async () => {
      const read = await fetchArchitectureContractDrift(origin, repoId, ac.signal);
      if (ac.signal.aborted) return;
      driftRead.set(read);
      if (read.state === "ok") {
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
      request_id: OperatorHost.randomUuid(),
      repository_id: props.repositoryId,
      finding_id: finding.id,
    });
    if (repairPolls.signal.aborted) return;
    if (answer.state !== "ok") {
      dispatchError.set(
        answer.state === "refused" ? answer.error.message : t("architecture.map.unavailable.unreachable"),
      );
      return;
    }
    const repairId = answer.value.repair_id;
    let failedReads = 0;
    const schedule = (delayMs: number) => {
      const timer = setTimeout(() => {
        pollTimers.delete(timer);
        void poll();
      }, delayMs);
      pollTimers.add(timer);
    };
    const poll = async () => {
      const read = await fetchArchitectureRepairView(origin, repairId, repairPolls.signal);
      if (repairPolls.signal.aborted) return;
      if (read.state !== "ok") {
        failedReads += 1;
        if (failedReads < REPAIR_POLL_MAX_FAILED_READS) {
          schedule(ARCHITECTURE_REPAIR_POLL_MS * 2 ** failedReads);
          return;
        }
        repairsByFinding.update((cur) => {
          const last = cur[finding.id];
          if (last?.repair_id !== repairId) return cur;
          return { ...cur, [finding.id]: { ...last, state: "failed", verification: "unavailable" } };
        });
        dispatchError.set(
          read.state === "refused" ? read.error.message : t("architecture.map.unavailable.unreachable"),
        );
        return;
      }
      failedReads = 0;
      repairsByFinding.update((cur) => ({ ...cur, [finding.id]: read.view }));
      if (read.view.state === "running" || read.view.verification === "pending") {
        schedule(ARCHITECTURE_REPAIR_POLL_MS);
        return;
      }
      if (read.view.verification === "verified_green") {
        localRefresh.update((n) => n + 1);
      }
    };
    void poll();
  };

  const domains = () => summarizeDomains(props.map);

  return (
    <Card testID="arch-steward-panel" size="xs" class="flex-col gap-2.5">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={drift()}>
            {(cur) => (
              <View class="flex-row flex-wrap items-center gap-2">
                <Badge variant={LIGHT_VARIANT[cur().light]}>
                  {t(`architecture.steward.light.${cur().light}`)}
                </Badge>
                <Text class="text-sm font-semibold text-foreground">
                  {t(`architecture.steward.headline.${cur().light}`)}
                </Text>
                <Text class="font-mono text-xs text-muted-foreground">
                  {t("architecture.steward.scope", {
                    files: cur().provenance.files_evaluated,
                    blockers: cur().blockers.length,
                    advisories: cur().advisories.length,
                  })}
                </Text>
              </View>
            )}
          </If>
          <If when={driftRead()?.state === "unavailable"}>
            <Badge testID="arch-steward-unavailable" variant="outline">
              {t("architecture.steward.light.unavailable")}
            </Badge>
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
