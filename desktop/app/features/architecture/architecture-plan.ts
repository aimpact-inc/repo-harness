// Where an entry of the direction board sits on the module map. The entry gives node ids; everything else here is a
// fact of the map. The board keeps no copy of the model, and an id that the model lacks stays visible as missing.
import type { ArchitectureImpactV1, ArchitectureMapNodeV1, ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { capabilityOwners } from "./architecture-map-layers";

export interface EntryPlan {
  /** The id and the title of the entry on the board. */
  readonly id: string;
  readonly title: string;
  /** The node that the entry changes; null when the entry brings a new module. */
  readonly lands: string | null;
  /** The nodes that it meets. */
  readonly meets: readonly string[];
}

export type PlanRole = "lands" | "meets" | "outside";

/** Every kind of relation from one module to another; the parts of a module count as the module. */
export interface PlanRelation {
  readonly source: string;
  readonly target: string;
  readonly kinds: readonly string[];
}

export interface PlanOnMap {
  /** The cards of the module map that the plan names, and the ones that only the pull request touches. */
  readonly roles: ReadonlyMap<string, PlanRole>;
  /** Ids that the model lacks. */
  readonly missing: readonly string[];
  /** Names of nodes that exist but have no card on the module map. */
  readonly undrawn: readonly string[];
  /** The model's relations between two different modules of the plan. */
  readonly relations: readonly PlanRelation[];
  /** Modules that the plan meets and that have no relation with the module it lands in. */
  readonly unconnected: readonly string[];
}

export interface PlanAgainstPullRequest {
  /** Names of touched modules, or of touched nodes outside every module, that the plan does not name. */
  readonly outside: readonly string[];
  /** Names of modules in the plan without a changed file; null when archctx cut its lists, so nobody can tell. */
  readonly untouched: readonly string[] | null;
  readonly unowned: number;
  /** archctx cut a list, so `outside` and `unowned` are lower bounds. */
  readonly atLeast: boolean;
}

const drawn = (node: ArchitectureMapNodeV1) => node.kind === "capability" || node.kind === "external-system";

export function planOnMap(map: ArchitectureMapV1, plan: EntryPlan, impact: ArchitectureImpactV1 | null): PlanOnMap {
  const nodes = new Map(map.nodes.map((node) => [node.id, node]));
  const owners = capabilityOwners(map);
  const lift = (id: string) => owners.get(id) ?? id;
  const roles = new Map<string, PlanRole>();
  const missing: string[] = [];
  const undrawn = new Set<string>();
  const place = (id: string, role: PlanRole) => {
    const node = nodes.get(lift(id));
    if (node === undefined) missing.push(id);
    else if (!drawn(node)) undrawn.add(node.name);
    else if (!roles.has(node.id)) roles.set(node.id, role);
  };
  if (plan.lands !== null) place(plan.lands, "lands");
  for (const id of plan.meets) place(id, "meets");

  const named = new Set([...(plan.lands === null ? [] : [plan.lands]), ...plan.meets].filter((id) => nodes.has(id)).map(lift));
  const linked = map.relations
    .map(({ kind, source, target }) => ({ kind, source: lift(source), target: lift(target) }))
    .filter(({ source, target }) => source !== target && named.has(source) && named.has(target));
  const pairs = new Map<string, { source: string; target: string; kinds: Set<string> }>();
  for (const { kind, source, target } of linked) {
    const key = `${source}\n${target}`;
    const pair = pairs.get(key) ?? { source, target, kinds: new Set<string>() };
    pairs.set(key, { ...pair, kinds: pair.kinds.add(kind) });
  }
  const name = (id: string) => nodes.get(id)!.name;
  const home = plan.lands !== null && nodes.has(plan.lands) ? lift(plan.lands) : null;
  const unconnected = home === null ? [] : [...named].filter((id) =>
    id !== home && !linked.some(({ source, target }) => (source === home && target === id) || (source === id && target === home)));

  for (const { id } of impact?.nodes ?? []) {
    const owner = nodes.get(lift(id));
    if (owner !== undefined && drawn(owner) && !roles.has(owner.id)) roles.set(owner.id, "outside");
  }
  return {
    roles,
    missing,
    undrawn: [...undrawn],
    relations: [...pairs.values()].map((pair) => ({
      source: name(pair.source), target: name(pair.target), kinds: [...pair.kinds].sort(),
    })),
    unconnected: unconnected.map(name),
  };
}

export function planAgainst(map: ArchitectureMapV1, plan: EntryPlan, impact: ArchitectureImpactV1): PlanAgainstPullRequest {
  const nodes = new Map(map.nodes.map((node) => [node.id, node]));
  const owners = capabilityOwners(map);
  const lift = (id: string) => owners.get(id) ?? id;
  const name = (id: string) => nodes.get(id)?.name ?? id;
  const named = new Set([...(plan.lands === null ? [] : [plan.lands]), ...plan.meets].map(lift));
  const touched = new Set(impact.nodes.map((entry) => lift(entry.id)));
  const atLeast = impact.truncated.paths || impact.truncated.nodes;
  return {
    outside: [...touched].filter((id) => !named.has(id)).map(name),
    untouched: atLeast ? null : [...named].filter((id) => nodes.has(id) && !touched.has(id)).map(name),
    unowned: impact.unowned_paths.length,
    atLeast,
  };
}
