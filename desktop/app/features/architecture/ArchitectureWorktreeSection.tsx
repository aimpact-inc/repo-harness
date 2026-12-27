import { computed, signal, Text, View } from "nsh";
import {
  architectureViolationCommand,
  constraintRecovery,
  type ArchitectureConstraintChange,
  type ArchitectureConstraintFindingV1,
  type ArchitectureMapV1,
} from "@rh/core/operator/architecture-map";
import { CommandLine } from "../../components/CommandLine";
import { t } from "../../i18n";
import { Badge, Button, Item, type BadgeVariant } from "../../ui";
import { DetailRow, InspectorSectionHeading } from "./ArchitectureMapParts";
import { archctxCode, capabilityOwners } from "./architecture-map-layers";
import { findingKey, findingModules, worktreeLaneId, worktreeState, type WorktreeState } from "./architecture-worktree";

/** The rows that show before "Show all". A selected finding always shows. */
const SHOWN_ROWS = 5;
const CHANGE_ORDER: readonly ArchitectureConstraintChange[] = ["introduced", "unmeasured", "stale", "existing", "resolved"];

const STATE_VARIANT: Readonly<Record<Exclude<WorktreeState, "violated">, BadgeVariant>> = {
  verified: "success",
  unconfirmed: "warning",
  stale: "warning",
  unmeasured: "outline",
  unconfigured: "outline",
};

export interface ArchitectureWorktreeProps {
  readonly map: ArchitectureMapV1;
  /** False while the last map stays on screen after a failed read. */
  readonly refreshed: boolean;
  /** The selected module or layer edge of the map on screen; its findings open. */
  readonly selectedId: string | null;
  readonly onShowLane: (id: string) => void;
}

export type ArchitectureWorktree = ReturnType<typeof createArchitectureWorktree>;

/** The working-tree state of one map view. Each base map draws it in its own inspector, so an open finding survives a switch. */
export function createArchitectureWorktree(props: ArchitectureWorktreeProps) {
  const section = () => props.map.layers.worktree_constraints;
  const pressed = signal<{ readonly key: string; readonly open: boolean; readonly selectedId: string | null } | null>(null);
  const showAll = signal(false);
  const owners = computed(() => capabilityOwners(props.map));
  const isSelected = (finding: ArchitectureConstraintFindingV1) =>
    finding.change !== "resolved"
    && props.selectedId !== null
    && (props.selectedId === worktreeLaneId(finding) || findingModules(owners(), finding).has(props.selectedId));
  // A press that closes a selected finding holds until the selection changes.
  const isOpen = (finding: ArchitectureConstraintFindingV1) => {
    const press = pressed();
    if (press?.key !== findingKey(finding)) return isSelected(finding);
    return press.open || (press.selectedId !== props.selectedId && isSelected(finding));
  };
  const findings = computed(() =>
    [...section().findings].sort((a, b) => CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change)));
  return {
    section,
    findings,
    rows: () => (showAll() ? findings() : findings().filter((finding, index) => index < SHOWN_ROWS || isOpen(finding))),
    isOpen,
    toggle: (finding: ArchitectureConstraintFindingV1) => {
      pressed.set({ key: findingKey(finding), open: !isOpen(finding), selectedId: props.selectedId });
    },
    showAll: () => showAll.set(true),
    state: () => worktreeState(section(), props.refreshed),
    refreshed: () => props.refreshed,
    commit: () => props.map.commit.slice(0, 7),
    nodeName: (id: string) => props.map.nodes.find((node) => node.id === id)?.name ?? id,
    onLane: (finding: ArchitectureConstraintFindingV1) => props.selectedId === worktreeLaneId(finding),
    showLane: (finding: ArchitectureConstraintFindingV1) => props.onShowLane(worktreeLaneId(finding)),
  };
}

const time = (instant: string) => new Date(instant).toLocaleString();
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function measurementText(worktree: ArchitectureWorktree): string {
  const { measurement } = worktree.section();
  if (measurement.state === "complete") return t("architecture.worktree.checked", { time: time(measurement.measured_at) });
  if (measurement.state === "incomplete") {
    return t("architecture.worktree.incomplete", { time: time(measurement.measured_at), codes: measurement.reason_codes.join(", ") });
  }
  return measurement.reason === "archctx_error"
    ? t("architecture.worktree.gap.archctx_error", { code: archctxCode(measurement) })
    : t(`architecture.worktree.gap.${measurement.reason}`);
}

/** null when no evaluation exists, so there is nothing to compare. */
function baselineText(worktree: ArchitectureWorktree): string | null {
  const { baseline, measurement } = worktree.section();
  if (baseline !== null) return t("architecture.worktree.baseline", { commit: worktree.commit(), time: time(baseline.measured_at) });
  return measurement.state === "unavailable" ? null : t("architecture.worktree.noBaseline", { commit: worktree.commit() });
}

function FindingRow(props: { readonly worktree: ArchitectureWorktree; readonly finding: ArchitectureConstraintFindingV1; readonly index: number }) {
  const open = () => props.worktree.isOpen(props.finding);
  const change = (): BadgeVariant => {
    if (props.finding.change === "introduced") return "default";
    return props.finding.change === "resolved" && props.worktree.refreshed() ? "success" : "outline";
  };
  return (
    <View class="gap-1.5">
      <Item
        testID={`arch-worktree-finding-${props.index}`}
        variant="muted"
        size="sm"
        expanded={open()}
        selected={open()}
        class="flex-wrap gap-1.5 px-2 py-1.5"
        onPress={() => props.worktree.toggle(props.finding)}
      >
        <Badge testID={`arch-worktree-change-${props.index}`} variant={change()}>
          {t(`architecture.worktree.change.${props.finding.change}`)}
        </Badge>
        <Text class="text-xs font-semibold text-strong">
          {`${props.finding.source_layer} → ${props.finding.target_layer}`}
        </Text>
        <Text class="w-full font-mono text-xs text-muted-foreground line-clamp-1">
          {`${fileName(props.finding.from_path)} → ${fileName(props.finding.to_path)}`}
        </Text>
      </Item>
      <If when={open()}>
        <View testID={`arch-worktree-detail-${props.index}`} class="gap-1.5 px-2 pb-1">
          <View class="gap-0.5">
            <Text class="text-xs text-muted-foreground">{t("architecture.worktree.from")}</Text>
            <Text class="font-mono text-xs text-foreground">{props.finding.from_path}</Text>
            <Text class="text-xs text-muted-foreground">{t("architecture.worktree.to")}</Text>
            <Text class="font-mono text-xs text-foreground">{props.finding.to_path}</Text>
            <Text class="text-xs text-muted-foreground">{t("architecture.worktree.rule")}</Text>
            <Text class="font-mono text-xs text-foreground">{props.finding.constraint}</Text>
          </View>
          <Text class="text-xs text-foreground">
            {`${props.worktree.nodeName(props.finding.source)} → ${props.worktree.nodeName(props.finding.target)}`}
          </Text>
          <DetailRow label={t("architecture.worktree.severity")} value={t(`architecture.worktree.severity.${props.finding.severity}`)} />
          <DetailRow label={t("architecture.worktree.imports")} value={String(props.finding.count)} />
          <If when={props.finding.change !== "resolved" && !props.worktree.onLane(props.finding)}>
            <Button
              testID={`arch-worktree-show-${props.index}`}
              size="xs"
              variant="outline"
              class="self-start"
              onPress={() => props.worktree.showLane(props.finding)}
            >
              {t("architecture.worktree.show")}
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}

/** What the working tree changes against the clean commit. The commit's own counts stay in the violations layer. */
export function ArchitectureWorktreeSection(props: { readonly worktree: ArchitectureWorktree }) {
  const worktree = props.worktree;
  const badge = (): BadgeVariant => {
    const state = worktree.state();
    if (state !== "violated") return STATE_VARIANT[state];
    return worktree.findings().some((finding) => finding.change !== "resolved" && finding.severity === "error") ? "destructive" : "warning";
  };
  const others = () => worktree.section().other_violations;
  return (
    <View testID="arch-worktree" class="gap-1.5">
      <InspectorSectionHeading title={t("architecture.worktree.title")} />
      <View class="flex-row">
        <Badge testID="arch-worktree-state" variant={badge()}>
          {t(`architecture.worktree.state.${worktree.state()}`)}
        </Badge>
      </View>
      <If when={!worktree.refreshed()}>
        <Text class="text-xs text-warning-text">{t("architecture.worktree.notRefreshed")}</Text>
      </If>
      <Text class="text-xs text-muted-foreground">{measurementText(worktree)}</Text>
      <If when={baselineText(worktree)}>
        {(text) => <Text class="text-xs text-muted-foreground">{text()}</Text>}
      </If>
      <If when={constraintRecovery(worktree.section())}>
        {(command) => <CommandLine command={command()} copyLabel={t("architecture.inspector.command")} />}
      </If>
      <Each of={worktree.rows()} key={(finding) => `${finding.change}\n${findingKey(finding)}`}>
        {(finding, index) => <FindingRow worktree={worktree} finding={finding()} index={index()} />}
      </Each>
      <If when={worktree.rows().length < worktree.findings().length}>
        <Button testID="arch-worktree-all" size="xs" variant="ghost" class="self-start" onPress={worktree.showAll}>
          {t("architecture.worktree.all", { count: worktree.findings().length })}
        </Button>
      </If>
      <If when={others() > 0}>
        <Text class="text-xs text-foreground">
          {t(
            worktree.refreshed() && worktree.section().measurement.state === "complete"
              ? "architecture.worktree.other"
              : "architecture.worktree.otherLastKnown",
            { count: others() },
          )}
        </Text>
        <CommandLine command={architectureViolationCommand("layer_direction")} copyLabel={t("architecture.inspector.command")} />
      </If>
    </View>
  );
}
