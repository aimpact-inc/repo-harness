// Improves the places that dagre gives across a chart without groups. dagre orders each layer by the middle of what an
// item joins, which leaves crossings that one move takes away, and its places leave wide empty runs. Here each item
// goes to the place in its layer with the fewest crossings, and then each layer moves to where its lines are shortest.

/** A box or the place where a line passes a layer. */
export interface Item {
  readonly layer: number;
  /** Its center, across. */
  across: number;
  /** How far it reaches to each side of its center, with half of the least gap. */
  readonly low: number;
  readonly high: number;
}

/** A line between items of two layers, one below the other. */
export interface Join {
  readonly upper: number;
  readonly lower: number;
  /** How much a sideways run of this piece costs. */
  readonly weight: number;
}

/** How often the search passes the layers down and up. */
const ROUNDS = 12;
/** How far a line may run sideways to save one crossing. */
const CROSSING = 300;
/** How many other orders the search starts from. */
const STARTS = 4;
/**
 * How many pairs of lines the search compares. The script engine cuts off a call that runs for 2 s, so a very large
 * chart keeps the order that it has when the count ends. A count gives the same places on every machine.
 */
const WORK = 400_000;

/** What it costs when something stands between two items that must be neighbours. */
const PARTED = 1000;

interface Plan {
  readonly items: readonly Item[];
  /** The items that must be neighbours in their layer. */
  readonly beside: readonly (readonly [number, number])[];
  /** The joins of each item to the layer above (0) and below (1): the other item and the join. */
  readonly near: readonly (readonly [above: Near[], below: Near[]])[];
  /** The items of each layer in their order, and the place of each item in it. */
  readonly layers: number[][];
  readonly place: number[];
  /** What is left of the work. */
  left: number;
}
interface Near { readonly other: number; readonly join: number; readonly weight: number }

/** Moves the items across. The same input always gives the same places. It returns what the crossings and the sideways runs cost. */
export function arrange(items: readonly Item[], joins: readonly Join[], beside: Plan["beside"], layerCount: number): number {
  const near = items.map((): [Near[], Near[]] => [[], []]);
  joins.forEach(({ upper, lower, weight }, join) => {
    near[upper]![1].push({ other: lower, join, weight });
    near[lower]![0].push({ other: upper, join, weight });
  });
  const layers: number[][] = Array.from({ length: layerCount }, () => []);
  items.forEach((item, index) => layers[item.layer]!.push(index));
  const place = items.map(() => 0);
  for (const layer of layers) {
    layer.sort((a, b) => items[a]!.across - items[b]!.across);
    layer.forEach((item, at) => { place[item] = at; });
  }
  const plan: Plan = { items, beside, near, layers, place, left: WORK };
  // The search ends in the best order near its start, so it also starts from other orders and keeps the best places.
  let best: readonly number[] = [];
  let least = Infinity;
  for (let start = 0; start <= STARTS && plan.left > 0; start++) {
    if (start > 0) follow(plan, (start % 2) as 0 | 1);
    sift(plan);
    inOrder(plan);
    const tangled = (tangle(plan) + PARTED * parted(plan)) * CROSSING;
    // The sideways runs only add to the cost.
    if (tangled >= least - 1e-6) continue;
    const cost = tangled + shorten(plan);
    if (cost >= least - 1e-6) continue;
    least = cost;
    best = items.map(item => item.across);
  }
  items.forEach((item, index) => { item.across = best[index]!; });
  return least;
}

/** How many items stand between two that must be neighbours, when `own` moves to another place in its layer. */
function parted({ items, beside, place }: Plan, own?: number, to = 0): number {
  const at = (item: number) => {
    if (own === undefined || items[item]!.layer !== items[own]!.layer) return place[item]!;
    if (item === own) return to;
    const from = place[own]!;
    if (from < to) return place[item]! > from && place[item]! <= to ? place[item]! - 1 : place[item]!;
    return place[item]! >= to && place[item]! < from ? place[item]! + 1 : place[item]!;
  };
  return beside.reduce((all, [a, b]) => all + Math.abs(at(a) - at(b)) - 1, 0);
}

/** The crossings between the lines of two items when `first` is before `later`. */
function crossings(plan: Plan, first: number, later: number, sides: readonly (0 | 1)[] = [0, 1]): number {
  const { near, place } = plan;
  let count = 0;
  for (const side of sides) {
    plan.left -= 1 + near[first]![side].length * near[later]![side].length;
    for (const a of near[first]![side]) {
      for (const b of near[later]![side]) count += Number(place[a.other]! > place[b.other]!);
    }
  }
  return count;
}

/**
 * How many crossings two items add when they change places: `crossings` in the new order less `crossings` in the old
 * one. This is most of the work of a large chart, so it compares each pair of lines once and reads each place once.
 */
function exchanged(plan: Plan, first: number, later: number): number {
  const { near, place } = plan;
  let count = 0;
  for (let side = 0; side < 2; side++) {
    const own = near[first]![side]!;
    const other = near[later]![side]!;
    plan.left -= 2 * (1 + own.length * other.length);
    for (let a = 0; a < own.length; a++) {
      const from = place[own[a]!.other]!;
      for (let b = 0; b < other.length; b++) {
        const to = place[other[b]!.other]!;
        if (to > from) count++;
        else if (to < from) count--;
      }
    }
  }
  return count;
}

/** Puts each item where the middle of what it joins on one side is in the order there. */
function follow({ near, layers, place }: Plan, side: 0 | 1): void {
  for (const layer of side ? [...layers].reverse() : layers) {
    const at = new Map(layer.map(item => {
      const own = near[item]![side];
      return [item, own.length ? own.reduce((all, { other }) => all + place[other]!, 0) / own.length : place[item]!];
    }));
    layer.sort((a, b) => at.get(a)! - at.get(b)!);
    layer.forEach((item, index) => { place[item] = index; });
  }
}

/** All crossings of the chart. */
const tangle = (plan: Plan) => plan.layers.reduce((all, layer) => all + layer.reduce((sum, first, at) =>
  layer.slice(at + 1).reduce((own, later) => own + crossings(plan, first, later, [1]), sum), 0), 0);

/** Takes each item to the place in its layer with the fewest crossings, until no move helps. */
function sift(plan: Plan): void {
  const { layers, place } = plan;
  for (let round = 0, moved = true; moved && round < ROUNDS; round++) {
    moved = false;
    for (const layer of round % 2 ? [...layers].reverse() : layers) {
      for (const own of [...layer]) {
        if (plan.left <= 0) return;
        const from = place[own]!;
        const apart = plan.beside.length ? parted(plan) : 0;
        let best = 0;
        let to = from;
        for (const step of [-1, 1]) {
          let change = 0;
          for (let at = from + step; at >= 0 && at < layer.length; at += step) {
            change += step < 0 ? exchanged(plan, layer[at]!, own) : exchanged(plan, own, layer[at]!);
            const all = plan.beside.length ? change + PARTED * (parted(plan, own, at) - apart) : change;
            if (all < best) [best, to] = [all, at];
          }
        }
        if (to === from) continue;
        layer.splice(from, 1);
        layer.splice(to, 0, own);
        layer.forEach((item, at) => { place[item] = at; });
        moved = true;
      }
    }
  }
}

/** Puts the items of a layer that join the same ones in the order of the input: they can change places at no cost. */
function inOrder({ beside, near, layers, place }: Plan): void {
  for (const layer of layers) {
    const alike = new Map<string, number[]>();
    for (const own of layer) {
      if (beside.some(pair => pair.includes(own))) continue;
      const key = near[own]!.map(side => side.map(({ other }) => other).sort((a, b) => a - b).join()).join(" ");
      alike.set(key, [...(alike.get(key) ?? []), own]);
    }
    for (const same of alike.values()) {
      const places = same.map(own => place[own]!);
      same.sort((a, b) => a - b).forEach((own, at) => {
        place[own] = places[at]!;
        layer[places[at]!] = own;
      });
    }
  }
}

/**
 * Gives each layer in turn the places where its lines run the least sideways, with the order and the gaps kept. It
 * returns how far they run.
 */
function shorten(plan: Plan): number {
  const { items, near, layers } = plan;
  const wide = (own: number) => items[own]!.low + items[own]!.high;
  // Where a line meets its item, from the center: spread as the ports are, a line that passes in the middle.
  const port: [upper: number, lower: number][] = near.flatMap(([, below]) => below).map(() => [0, 0]);
  near.forEach((sides, own) => sides.forEach((side, end) => {
    [...side].sort((a, b) => plan.place[a.other]! - plan.place[b.other]! || a.join - b.join)
      .forEach(({ join }, at) => { port[join]![1 - end] = wide(own) * ((at + 1) / (side.length + 1) - 0.5); });
  }));
  // Items whose wishes would overlap join in a block, and the block goes to the middle of all their wishes.
  // This runs for each layer in each round, so it changes its own lists in place.
  const settle = (layer: readonly number[], sides: readonly (0 | 1)[]) => {
    interface Block { readonly items: number[]; readonly goals: Goal[]; low: number; length: number }
    const blocks: Block[] = [];
    for (const own of layer) {
      const item = items[own]!;
      const goals: Goal[] = [];
      for (const side of sides) {
        for (const { other, join, weight } of near[own]![side]) {
          const ends = port[join]!;
          goals.push({ at: items[other]!.across + ends[side]! - ends[1 - side]! - item.low, weight });
        }
      }
      if (!goals.length) goals.push({ at: item.across - item.low, weight: 0.01 });
      let block: Block = { items: [own], goals, low: middle(goals), length: wide(own) };
      for (let before = blocks.at(-1); before && before.low + before.length > block.low; before = blocks.at(-1)) {
        blocks.pop();
        for (const goal of block.goals) {
          goal.at -= before.length;
          before.goals.push(goal);
        }
        before.items.push(...block.items);
        before.low = middle(before.goals);
        before.length += block.length;
        block = before;
      }
      blocks.push(block);
    }
    for (const block of blocks) {
      let at = block.low;
      for (const own of block.items) {
        items[own]!.across = at + items[own]!.low;
        at += wide(own);
      }
    }
  };
  const down = layers.slice(1), up = layers.slice(0, -1).reverse();
  for (const layer of down) settle(layer, [0]);
  for (const layer of up) settle(layer, [1]);
  for (let round = 0; round < ROUNDS; round++) {
    const before = items.map(item => item.across);
    for (const layer of layers) settle(layer, [0, 1]);
    for (const layer of up) settle(layer, [0, 1]);
    if (items.every((item, own) => item.across === before[own])) break;
  }
  return near.reduce((all, [, below], own) => all + below.reduce((sum, { other, join, weight }) =>
    sum + weight * Math.abs(items[own]!.across + port[join]![0] - items[other]!.across - port[join]![1]), 0), 0);
}

/** A place where an item or a block wants to be, and how much that counts. */
interface Goal { at: number; readonly weight: number }

/** Sorts the goals. It returns the place with as much weight before it as after it: the middle of the run of such places. */
function middle(goals: Goal[]): number {
  if (goals.length === 1) return goals[0]!.at;
  goals.sort((a, b) => a.at - b.at);
  let half = 0;
  for (const goal of goals) half += goal.weight / 2;
  let before = 0;
  for (let at = 0; at < goals.length; at++) {
    before += goals[at]!.weight;
    if (before > half + 1e-9) return goals[at]!.at;
    if (before > half - 1e-9) return (goals[at]!.at + (goals[at + 1] ?? goals[at]!).at) / 2;
  }
  return goals.at(-1)!.at;
}
