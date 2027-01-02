import { effect, signal, Text, View } from "nsh";
import type {
  ArchitectureContractDriftViewV1,
  PublicArchitectureDriftFindingV1,
} from "@rh/core/operator/architecture-steward";
import { t } from "../../i18n";
import { Badge, Button, Card, Separator, type BadgeVariant } from "../../ui";
import { ArchitectureWorktreeSection, type ArchitectureWorktree } from "./ArchitectureWorktreeSection";
import type { MapLayerId } from "./architecture-map-layers";
import {
  fetchArchitectureContractDrift,
  type ArchitectureDriftRead,
} from "./architecture-steward-api";

export interface ArchitectureStewardFocus {
  readonly findingId: string;
  readonly visualLens: "topology" | "layers" | "sequence";
  readonly primaryNodeId: string | null;
  readonly focusNodeIds: readonly string[];
  readonly blastRadiusNodeIds: readonly string[];
}

export const ARCHITECTURE_DRIFT_POLL_MS = 5_000;

type IntentState = ArchitectureContractDriftViewV1["light"] | "unconfigured" | "unavailable" | "readFailed";

const INTENT_VARIANT: Readonly<Record<IntentState, BadgeVariant>> = {
  green: "success",
  yellow: "warning",
  red: "destructive",
  unconfigured: "outline",
  unavailable: "outline",
  readFailed: "outline",
};

/** `light` is a result only when archctx evaluated the intent. null while the first read runs. */
function intentState(read: ArchitectureDriftRead | null): IntentState | null {
  if (read === null) return null;
  if (read.state === "unavailable") return "readFailed";
  return read.drift.measurement === "evaluated" ? read.drift.light : read.drift.measurement;
}

export interface ArchitectureStewardProps {
  readonly repositoryId: string;
  readonly origin: string | null;
  readonly refreshGeneration: number;
  readonly onAskPm?: (input: { readonly origin: string; readonly repositoryId: string; readonly findingId: string; readonly packetDigest: string }) => void;
  readonly onFocusFinding: (focus: ArchitectureStewardFocus | null) => void;
  readonly onSwitchLayer: (layer: MapLayerId) => void;
  readonly onSwitchBase: (base: "modules" | "layers") => void;
  readonly onOpenModuleSequence: (moduleId: string) => void;
}

export type ArchitectureSteward = ReturnType<typeof createArchitectureSteward>;

/** The contract check of one map view. Every base map draws its own panel on it, so the chosen finding survives a switch. */
export function createArchitectureSteward(props: ArchitectureStewardProps) {
  // null while the first read runs. A failed read replaces the last packet, so a stale light never shows.
  const driftRead = signal<ArchitectureDriftRead | null>(null);
  const drift = () => {
    const read = driftRead();
    return read !== null && read.state === "ok" ? read.drift : null;
  };
  const selectedFindingId = signal<string | null>(null);
  let lastScope: string | null = null;
  effect(() => {
    const origin = props.origin;
    const repoId = props.repositoryId;
    const gen = props.refreshGeneration;
    void gen;
    const scope = JSON.stringify([origin, repoId]);
    if (scope !== lastScope) {
      lastScope = scope;
      driftRead.set(null);
      selectedFindingId.set(null);
      props.onFocusFinding(null);
    }
    if (!origin) {
      driftRead.set({ state: "unavailable", reason: "no_origin" });
      return;
    }
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const read = await fetchArchitectureContractDrift(origin, repoId, ac.signal);
      if (ac.signal.aborted) return;
      const cur = driftRead();
      const unchanged =
        cur !== null
        && cur.state === read.state
        && (read.state === "ok"
          ? cur.state === "ok" && cur.drift.packet_digest === read.drift.packet_digest
          : cur.state === "unavailable" && cur.reason === read.reason);
      if (!unchanged) {
        driftRead.set(read);
      }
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
      timer = setTimeout(() => void poll(), ARCHITECTURE_DRIFT_POLL_MS);
    };
    void poll();
    return () => {
      ac.abort();
      if (timer !== null) clearTimeout(timer);
    };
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

  const handleAskPm = (finding: PublicArchitectureDriftFindingV1) => {
    const origin = props.origin;
    const cur = drift();
    if (!origin || !cur || cur.measurement !== "evaluated" || cur.repository_id !== props.repositoryId || !allFindings().some(item => item.id === finding.id)) return;
    props.onAskPm?.({ origin, repositoryId: props.repositoryId, findingId: finding.id, packetDigest: cur.packet_digest });
  };
  return { drift, driftRead, allFindings, selectedFindingId, selectFinding, handleAskPm, canAskPm: () => props.onAskPm !== undefined && drift()?.measurement === "evaluated" };
}

export function ArchitectureStewardPanel(props: { readonly steward: ArchitectureSteward; readonly worktree: ArchitectureWorktree }) {
  const { drift, driftRead, allFindings, selectedFindingId, selectFinding, handleAskPm, canAskPm } = props.steward;
  return (
    <View testID="arch-steward-panel" class="gap-2.5">
      <ArchitectureWorktreeSection worktree={props.worktree} />
      <Separator />
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={intentState(driftRead())}>
          {(state) => (
            <Badge testID="arch-steward-intent" variant={INTENT_VARIANT[state()]}>
              {t(`architecture.steward.intent.${state()}`)}
            </Badge>
          )}
        </If>
        <Each of={drift()?.active_intents ?? []} key={(intent) => intent.id}>
          {(intent) => <Badge variant="outline">{intent().title}</Badge>}
        </Each>
      </View>
      <If when={drift()?.measurement === "unconfigured"}>
        <Text class="text-xs text-muted-foreground">{t("architecture.steward.intent.configure")}</Text>
      </If>
      <If when={drift()?.measurement === "evaluated" ? drift() : null}>
        {(cur) => (
          <Text class="text-xs text-muted-foreground">
            {t("architecture.steward.scope", {
              files: cur().provenance.files_evaluated,
              blockers: cur().blockers.length,
              advisories: cur().advisories.length,
            })}
          </Text>
        )}
      </If>

      <If when={allFindings().length > 0}>
        <View class="flex-col gap-1.5">
          <Each of={allFindings()} key={(f) => f.id}>
            {(finding) => {
              const isSelected = () => selectedFindingId() === finding().id;
              return (
                <Card
                  testID={`arch-drift-finding-${finding().id}`}
                  variant={isSelected() ? "default" : "muted"}
                  size="xs"
                  class="flex-col gap-2"
                >
                  <Badge variant={finding().severity === "error" || finding().severity === "critical" ? "destructive" : "warning"}>
                    {finding().kind}
                  </Badge>
                  <Text class="text-xs font-medium text-foreground">{finding().human_summary}</Text>
                  <If when={finding().diff_attribution.file}>
                    {(file) => <Text class="font-mono text-xs text-muted-foreground">{file()}</Text>}
                  </If>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Button
                      testID={`arch-drift-focus-${finding().id}`}
                      size="xs"
                      variant={isSelected() ? "secondary" : "outline"}
                      onPress={() => selectFinding(finding())}
                    >
                      {isSelected() ? t("architecture.steward.unfocus") : t("architecture.steward.focus")}
                    </Button>
                    <If when={canAskPm()}>
                      <Button testID={`arch-drift-ask-pm-${finding().id}`} size="xs" variant="default" onPress={() => handleAskPm(finding())}>
                        {t("architecture.steward.askPm")}
                      </Button>
                    </If>
                  </View>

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

      <Separator />
    </View>
  );
}
