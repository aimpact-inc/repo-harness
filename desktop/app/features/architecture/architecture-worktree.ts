// What the working-tree constraint section of the map adds to the base maps. The
// verdict and the comparison are the collector's; this module only places them.

import {
  constraintVerdict,
  type ArchitectureConstraintFindingV1,
  type ArchitectureConstraintGap,
  type ArchitectureMapFlowStepV1,
  type ArchitectureMapV1,
  type ArchitectureWorktreeConstraintsV1,
} from '@rh/core/operator/architecture-map';
import type { SceneMark } from './ArchitectureDiagram';
import { capabilityOwners } from './architecture-map-layers';
import type { LayersLayout } from './architecture-layers-layout';
import { labelAt, type PlacedScene, type SceneBox, type SceneLabel, type SceneRoute } from './architecture-scene';

/**
 * `unconfirmed`: a violation is known, but the newest read did not confirm it.
 * `stale`: the last read passed, and the map was not refreshed since.
 */
export type WorktreeState = 'verified' | 'violated' | 'unconfirmed' | 'stale' | 'unmeasured' | 'unconfigured';

const UNCONFIGURED: ReadonlySet<ArchitectureConstraintGap | 'archctx_error'> = new Set(['model_layers_undeclared', 'layer_direction_undeclared']);

/** `refreshed` is false while the last map stays on screen after a failed read. */
export function worktreeState(section: ArchitectureWorktreeConstraintsV1, refreshed: boolean): WorktreeState {
  const { measurement, findings } = section;
  const verdict = constraintVerdict(section);
  if (verdict === 'violated') {
    return refreshed && (measurement.state === 'complete' || findings.some(finding => finding.change === 'unmeasured')) ? 'violated' : 'unconfirmed';
  }
  if (verdict === 'pass') return refreshed ? 'verified' : 'stale';
  return measurement.state === 'unavailable' && UNCONFIGURED.has(measurement.reason) ? 'unconfigured' : 'unmeasured';
}

/** One file pair under one rule. It has no `change`, so a selection survives a new comparison. */
export const findingKey = (finding: ArchitectureConstraintFindingV1) =>
  JSON.stringify([finding.constraint, finding.from_path, finding.to_path, finding.source, finding.target]);

/** The scene id of the edge that holds a finding on the layer map. */
export const worktreeLaneId = (finding: Pick<ArchitectureConstraintFindingV1, 'source_layer' | 'target_layer'>) =>
  `worktree:${finding.source_layer}->${finding.target_layer}`;

const live = (section: ArchitectureWorktreeConstraintsV1) => section.findings.filter(finding => finding.change !== 'resolved');

/** `+2`: new; `2?`: not compared or not confirmed; `2`: existing. The count is in file pairs, and the first kind that occurs wins. */
function worktreeMark(findings: readonly ArchitectureConstraintFindingV1[], refreshed: boolean): SceneMark {
  const introduced = refreshed ? findings.filter(finding => finding.change === 'introduced') : [];
  const open = refreshed ? findings.filter(finding => finding.change === 'unmeasured' || finding.change === 'stale') : findings;
  const [shown, label] = introduced.length > 0 ? [introduced, `+${introduced.length}`]
    : open.length > 0 ? [open, `${open.length}?`] : [findings, String(findings.length)];
  return { tone: shown.some(finding => finding.severity === 'error') ? 'danger' : 'warning', label };
}

function grouped(findings: readonly ArchitectureConstraintFindingV1[], keys: (finding: ArchitectureConstraintFindingV1) => Iterable<string>): Map<string, ArchitectureConstraintFindingV1[]> {
  const groups = new Map<string, ArchitectureConstraintFindingV1[]>();
  for (const finding of findings) for (const key of keys(finding)) groups.set(key, [...(groups.get(key) ?? []), finding]);
  return groups;
}

/** The capabilities at the two ends of a finding: one when the import stays inside a capability. */
export function findingModules(owners: ReadonlyMap<string, string>, finding: ArchitectureConstraintFindingV1): ReadonlySet<string> {
  return new Set([finding.source, finding.target].flatMap(id => owners.get(id) ?? []));
}

/** The mark of each capability that an unresolved finding touches. */
export function worktreeModuleMarks(map: ArchitectureMapV1, refreshed: boolean): ReadonlyMap<string, SceneMark> {
  const owners = capabilityOwners(map);
  return new Map([...grouped(live(map.layers.worktree_constraints), finding => findingModules(owners, finding))]
    .map(([id, findings]) => [id, worktreeMark(findings, refreshed)] as const));
}

const WORKTREE_GUTTER = 'worktree-gutter';
const LANE_STEP = 36;
/** Space for this many edges stays free at the right of the boxes, so a new edge is in view and the zoom does not change. */
const RESERVED_LANES = 2;

/** The layer map with one edge for each layer pair that has an unresolved finding. A layer without a band gets no edge. */
export function withWorktreeLanes(layout: LayersLayout, base: PlacedScene, section: ArchitectureWorktreeConstraintsV1, refreshed: boolean): PlacedScene {
  const [first, last] = [layout.bands[0], layout.bands.at(-1)];
  if (first === undefined || last === undefined) return base;
  const bands = new Map(layout.bands.map(band => [band.layer, band]));
  const lanes = [...grouped(live(section), finding => [worktreeLaneId(finding)])]
    .flatMap(([id, findings]) => {
      const [source, target] = [bands.get(findings[0]!.source_layer), bands.get(findings[0]!.target_layer)];
      return source === undefined || target === undefined ? [] : [{ id, source, target, mark: worktreeMark(findings, refreshed) }];
    });
  const edge = first.x + first.width;
  const outer = Math.max(edge, ...layout.bands.flatMap(band => layout.lanes(band.layer)).flatMap(lane => lane.route.points.map(point => point.x)));
  const routes = lanes.map(({ id, source, target, mark }, slot): SceneRoute => {
    const x = outer + LANE_STEP * (slot + 1) - LANE_STEP / 2;
    const inset = 5 + (slot % 4) * 5;
    const [from, to] = [source.y + inset, target.y + target.height - inset];
    return {
      id, source: source.layer, target: target.layer, points: [{ x: edge, y: from }, { x, y: from }, { x, y: to }, { x: edge, y: to }],
      arrows: { start: false, end: true }, kind: mark.tone === 'danger' ? 'worktree-error' : 'worktree-warning', dashed: mark.label.endsWith('?'), width: 2.5,
    };
  });
  const labels = routes.map((route, index): SceneLabel =>
    labelAt(lanes[index]!.mark.label, { x: route.points[1]!.x, y: (route.points[1]!.y + route.points[2]!.y) / 2 }, route.id));
  const gutter: SceneBox = {
    id: WORKTREE_GUTTER, parent: null, kind: 'band', x: edge, y: first.y,
    width: outer - edge + LANE_STEP * Math.max(RESERVED_LANES, lanes.length), height: last.y + last.height - first.y,
  };
  return {
    boxes: [...base.boxes, gutter], routes: [...base.routes, ...routes], labels: [...base.labels, ...labels],
    extent: { ...base.extent, width: Math.max(base.extent.width, gutter.x + gutter.width) },
  };
}

const stepShape = (steps: readonly ArchitectureMapFlowStepV1[]) => steps.map(step => [step.id, step.from, step.to]);

/** The identity of the drawn model, without its prose. Zoom and selection stay while it is equal, also over a new commit. */
export const graphKey = (map: ArchitectureMapV1) => JSON.stringify([
  map.nodes.map(node => [node.id, node.kind, node.parent, node.layer, node.domain]),
  map.relations.map(relation => [relation.id, relation.source, relation.target, relation.kind]),
  map.flows.map(flow => flow.applicability === 'required'
    ? [flow.id, flow.participants.map(({ id, node }) => [id, node]), stepShape(flow.steps),
      flow.outcomes.map(outcome => [outcome.id, outcome.kind, outcome.terminal.participant, stepShape(outcome.steps)])]
    : [flow.id]),
  map.layer_order,
]);
