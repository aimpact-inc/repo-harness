import { Diagram, type Connection, type DiagramNode } from "dev-ui";
import { computed, Scroll, signal, Text, View } from "nsh";
import { FEATURE_STATES, findFeature, sumStates, type FeatureNeedNode, type FeatureState, type FoundFeature } from "@rh/core/operator/feature-tree-view";
import { CodeText } from "../../components/CodeText";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Button,
  Card,
  cn,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../ui";
import { linesOf } from "../direction/board-measure";
import type { FeatureTreeRead } from "./feature-tree-api";
import { cancelledIn, cancelledOf, GOAL_BOX, keptPath, layoutTree, toggleOf, type PlacedTree, type TreeNode } from "./tree-layout";

const STATE_TEXT: Readonly<Record<FeatureState, string>> = {
  shipped: "text-success-text",
  waiting: "text-info-text",
  doing: "text-warning-text",
  planned: "text-muted-foreground",
  unknown: "text-muted-foreground",
  cancelled: "text-muted-foreground",
};
const stateName = (state: FeatureState) => t(`features.state.${state}` as OperatorMessageKey);

interface StatePart {
  readonly state: FeatureState;
  readonly text: string;
}
/** The state of a lowest feature, or how many features below a box are in each state. A cancelled one is not part of the product. */
export function stateParts(node: TreeNode): readonly StatePart[] {
  if (node.cancelled !== null) return [{ state: "cancelled", text: stateName("cancelled") }];
  if ("state" in node && node.state !== null) return [{ state: node.state, text: node.released === true && node.state !== "shipped" ? t("features.released-iteration", { state: stateName(node.state) }) : stateName(node.state) }];
  const sums = sumStates(node.features);
  return FEATURE_STATES.filter((state) => state !== "cancelled" && sums[state] > 0).map((state) => ({ state, text: `${stateName(state)} ${sums[state]}` }));
}

/** Room between the text of a box and its control. */
const PADDING = 32;
const headText = (node: TreeNode) => stateParts(node).map((part) => part.text).join("  ");
/** The box is as high as its text needs. The small line has 12 px where the title has 14. */
const heightOf = (goal: string) => (node: TreeNode | null, width: number) =>
  node === null
    ? 14 + 16 + linesOf(goal, width) * 20
    : 14 + linesOf(headText(node), (width - PADDING) * (14 / 12)) * 16 + Math.min(2, linesOf(node.name, width - PADDING / 2)) * 20;

type Box =
  | { readonly kind: "goal" }
  | { readonly kind: "node"; readonly node: TreeNode; readonly open: boolean; readonly steps: readonly number[]; readonly controlLeft: boolean }
  | { readonly kind: "toggle"; readonly open: boolean; readonly icon: "chevron-left" | "chevron-right" }
  | { readonly kind: "cancelled" };
interface TreeBox extends DiagramNode {
  readonly box: Box;
}

function BoxView(props: { readonly own: TreeBox; readonly quoted: boolean; readonly selected: boolean }) {
  const node = () => (props.own.box.kind === "node" ? props.own.box : null);
  const gone = () => {
    const own = node()?.node;
    return own !== undefined && own.cancelled !== null;
  };
  const open = () => "open" in props.own.box && props.own.box.open;
  return (
    <If
      when={props.own.box.kind === "toggle" ? props.own.box : null}
      else={
        <If
          when={props.own.box.kind === "cancelled"}
          else={
            <View
              class={cn(
                "flex-1 justify-center rounded-md px-3",
                (node()?.node.features.length ?? 0) > 0 ? "bg-recessed" : "bg-card",
                props.quoted || props.selected || open() || node() === null ? "border-2 border-primary" : "border border-border",
                props.quoted && "bg-rh-accent-tint",
                gone() && !props.quoted && "border-dashed",
                node()?.controlLeft && "pl-6",
              )}
            >
              <If when={node()} else={<Text class="text-xs text-muted-foreground">{t("direction.goal")}</Text>}>
                {(own) => (
                  <View class="flex-row flex-wrap gap-x-2">
                    <Each of={stateParts(own().node)} key={(part) => part.state}>
                      {(part) => <Text class={cn("text-xs", STATE_TEXT[part().state])}>{part().text}</Text>}
                    </Each>
                    <If when={own().steps.length > 0}>
                      <Text class="text-xs text-foreground">{t("features.journey.step", { steps: own().steps.join(", ") })}</Text>
                    </If>
                  </View>
                )}
              </If>
              <Text class={cn("text-sm", node() !== null && "font-medium line-clamp-2", gone() ? "text-muted-foreground line-through" : "text-strong")}>
                {props.own.title}
              </Text>
            </View>
          }
        >
          <View class="flex-1 justify-center px-3">
            <Text class="text-xs text-muted-foreground">{props.own.title}</Text>
          </View>
        </If>
      }
    >
      {(own) => (
        <View class={cn("flex-1 items-center justify-center rounded-full border", own().open ? "border-primary bg-primary" : "border-border bg-card")}>
          <Icon name={own().icon} size={14} class={own().open ? "text-primary-foreground" : "text-foreground"} />
        </View>
      )}
    </If>
  );
}

const EMPTY: Readonly<Record<string, "missing" | "invalid">> = { tree_missing: "missing", tree_invalid: "invalid" };

function Unavailable(props: { readonly reason: string }) {
  const kind = () => EMPTY[props.reason];
  const body = () => {
    const own = kind();
    if (own) return t(`features.${own}.body` as OperatorMessageKey);
    return t(props.reason.startsWith("github_") ? "direction.unavailable.github" : "direction.unavailable.body");
  };
  return (
    <View testID="features-unavailable" class="flex-1">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><Icon name="network" class="size-5 text-muted-foreground" /></EmptyMedia>
          <EmptyTitle>{t(`features.${kind() ?? "unavailable"}.title` as OperatorMessageKey)}</EmptyTitle>
          <EmptyDescription><CodeText class="text-center text-sm text-muted-foreground">{body()}</CodeText></EmptyDescription>
        </EmptyHeader>
      </Empty>
    </View>
  );
}

interface TreeProps {
  readonly needs: readonly FeatureNeedNode[];
  readonly repositoryId: string;
  /** The goal of the product stands on the whiteboard. Null without one. */
  readonly goal: string | null;
  /** The features and the goal box that the next message to the PM points at. */
  readonly quoted: readonly string[];
  readonly onQuote?: (id: string) => void;
}

function Tree(props: TreeProps) {
  const path = signal<readonly string[]>([]);
  const levels = signal<1 | 2>(1);
  const cancelled = signal<ReadonlySet<string>>(new Set());
  const room = signal(0);
  const selected = signal<{ repositoryId: string; id: string } | null>(null);
  const specification = signal(false);
  const selection = () => selected()?.repositoryId === props.repositoryId ? selected()?.id ?? null : null;
  const inspected = () => {
    const id = selection();
    return id === null || id === GOAL_BOX ? null : findFeature(props.needs, id);
  };
  const inspectedFeature = () => {
    const node = inspected()?.node;
    return node && "state" in node ? node : null;
  };
  const select = (id: string) => {
    if (id !== GOAL_BOX && findFeature(props.needs, id) === null) return;
    specification.set(false);
    selected.set({ repositoryId: props.repositoryId, id });
  };
  const jump = (id: string) => {
    const found = findFeature(props.needs, id);
    if (!found) return;
    const above = found.above.map(node => node.id);
    path.set(above);
    select(id);
  };
  const goal = () => props.goal ?? t("features.product");
  const open = computed(() => keptPath(props.needs, path()));
  const placed = computed((): PlacedTree | null =>
    room() === 0 ? null : layoutTree(props.needs, { path: open(), levels: levels(), cancelled: cancelled() }, { width: room(), height: heightOf(goal()) }));
  /** The journey of the open need, while the first levels are in view. */
  const journey = () => (open().length === 0 || open().length > 2 ? [] : (props.needs.find((need) => need.id === open()[0])?.journey ?? []));
  const nameOf = (id: string) => findFeature(props.needs, id)!.node.name;

  const boxes = computed((): TreeBox[] => {
    const now = placed();
    if (now === null) return [];
    const out: TreeBox[] = [];
    const add = (id: string, title: string, box: Box, accessibilityLabel = title) => {
      const rect = now.boxes.get(id);
      if (rect) out.push({ id, title, accessibilityLabel, box, ...rect });
    };
    add(GOAL_BOX, goal(), { kind: "goal" }, `${t("direction.goal")}: ${goal()}`);
    for (const [id, node] of now.nodes) {
      const isOpen = open().includes(id);
      const outward = now.sides.get(id) === "right";
      const steps = journey().flatMap((step, index) => (step.features.some((each) => findFeature([node], each) !== null) ? [index + 1] : []));
      add(id, node.name, { kind: "node", node, open: isOpen, steps, controlLeft: !outward && node.features.length > 0 }, `${node.name}, ${headText(node)}`);
      add(toggleOf(id), t(isOpen ? "features.close" : "features.open", { name: node.name }), { kind: "toggle", open: isOpen, icon: outward !== isOpen ? "chevron-right" : "chevron-left" });
    }
    // The box of the parent can have left the view with its column.
    for (const id of new Set([...now.nodes.keys(), ...open()])) {
      const parent = findFeature(props.needs, id)!.node;
      const text = t(cancelled().has(id) ? "features.cancelled.hide" : "features.cancelled.show", { count: cancelledIn(parent).length });
      add(cancelledOf(id), text, { kind: "cancelled" }, `${parent.name}: ${text}`);
    }
    return out;
  });
  const edges = computed(() => (placed()?.edges ?? []).map((edge): Connection => ({ ...edge, arrows: "none", active: open().includes(edge.to) })));

  const press = (id: string) => {
    if (id.startsWith("open:")) {
      const own = id.slice("open:".length);
      const above = findFeature(props.needs, own)!.above.map((node) => node.id);
      path.set(open().includes(own) ? above : [...above, own]);
    } else if (id.startsWith("cancelled:")) {
      const own = id.slice("cancelled:".length);
      const next = new Set(cancelled());
      if (!next.delete(own)) next.add(own);
      cancelled.set(next);
    } else select(id);
  };
  return (
    <View class="min-h-0 flex-1 gap-2">
      <If when={open().length > 0}>
        <View testID="features-path" accessibilityLabel={t("features.path")} class="flex-row flex-wrap items-center">
          <Button testID="features-path-top" size="sm" variant="link" class="px-1" onPress={() => path.set([])}>{t("direction.goal")}</Button>
          <Each of={[...open()]} key={(id) => id}>
            {(id, index) => (
              <View class="flex-row items-center">
                <Icon name="chevron-right" size={14} class="text-muted-foreground" />
                <If
                  when={index() < open().length - 1}
                  else={<Text class="px-1 text-sm font-medium text-strong">{nameOf(id())}</Text>}
                >
                  <Button testID={`features-path-${id()}`} size="sm" variant="link" class="px-1" onPress={() => path.set(open().slice(0, index() + 1))}>
                    {nameOf(id())}
                  </Button>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={journey().length > 0}>
        <Scroll testID="features-journey" class="max-h-32 shrink-0" contentClass="gap-1">
          <Text class="text-xs text-muted-foreground">{t("features.journey")}</Text>
          <Each of={[...journey()]} key={step => step.id}>{(step, index) =>
            <View class="flex-row flex-wrap items-center gap-1">
              <Text class="text-xs text-muted-foreground">{`${index() + 1}. ${step().step}`}</Text>
              <Each of={[...step().features]} key={id => id}>{id =>
                <Button testID={`features-journey-jump-${step().id}-${id()}`} size="sm" variant="link" onPress={() => jump(id())}>
                  {findFeature(props.needs, id())?.node.name ?? id()}
                </Button>
              }</Each>
            </View>
          }</Each>
        </Scroll>
      </If>
      <View
        testID="features-canvas-region"
        accessibilityLabel={t("features.canvas")}
        class="relative min-h-64 flex-1 overflow-hidden rounded-md border border-border"
        onLayout={({ bounds }) => room.set(Math.floor(bounds.size.width))}
      >
        <Diagram
          testID="features-canvas"
          nodes={boxes()}
          edges={edges()}
          onSelect={press}
          fitKey={JSON.stringify([open(), levels(), [...cancelled()], room()])}
          wheel="pan"
          labels={{ zoomIn: t("architecture.map.zoomIn"), zoomOut: t("architecture.map.zoomOut"), fit: t("architecture.map.fitLabel") }}
          renderNode={(own) => <BoxView own={own()} quoted={props.quoted.includes(own().id)} selected={selection() === own().id} />}
        />
        <View class="absolute left-2 top-2">
          <If when={open().length === 0}>
            <Tabs value={String(levels())} onValueChange={(next) => levels.set(next === "2" ? 2 : 1)}>
              <TabsList testID="features-levels" accessibilityLabel={t("features.levels")}>
                <TabsTrigger testID="features-levels-1" value="1">{t("features.levels.1")}</TabsTrigger>
                <TabsTrigger testID="features-levels-2" value="2">{t("features.levels.2")}</TabsTrigger>
              </TabsList>
            </Tabs>
          </If>
        </View>
      </View>
      <If when={selection() === GOAL_BOX || inspected() !== null}>
        <Card testID="features-inspector" size="xs" class="gap-2">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="min-w-0 flex-1 text-sm font-medium text-strong">{selection() === GOAL_BOX ? goal() : inspected()?.node.name ?? ""}</Text>
            <If when={props.onQuote !== undefined && (selection() !== GOAL_BOX || props.goal !== null)}>
              <Button testID="features-inspector-quote" size="sm" variant="outline" onPress={() => {
                const id = selection();
                if (id !== null && (id === GOAL_BOX || inspected() !== null)) props.onQuote?.(id);
              }}>{props.quoted.includes(selection() ?? "") ? t("pm.quote.remove", {id: inspected()?.node.name ?? goal()}) : t("features.inspector.quote")}</Button>
            </If>
            <If when={inspected() !== null}>
              <Button testID="features-inspector-spec" size="sm" variant="ghost" onPress={() => specification.set(!specification())}>
                {t(specification() ? "features.inspector.hide" : "features.inspector.spec")}
              </Button>
            </If>
            <Button testID="features-inspector-close" size="icon-sm" variant="ghost" accessibilityLabel={t("features.inspector.close")} onPress={() => selected.set(null)}><Icon name="x" class="text-muted-foreground" /></Button>
          </View>
          <If when={inspected()}>{own => <View class="gap-1">
            <FeatureOverview found={own()} />
            <If when={!specification()}>
              <If when={own().node.cancelled}>{why => <Text class="text-sm text-foreground">{why().reason}</Text>}</If>
              <If when={inspectedFeature()}>{feature =>
                <View class="gap-1">
                  <Each of={[...feature().scenarios]} key={scenario => scenario.id}>{scenario => <Text class="text-xs text-foreground">{scenario().name}</Text>}</Each>
                  <If when={feature().excludes.length > 0}><Text class="text-xs text-muted-foreground">{`${t("features.excludes")}: ${feature().excludes.join("; ")}`}</Text></If>
                </View>
              }</If>
            </If>
            <If when={specification()}><FeatureSpecification found={own()} testID="features-inspector-detail" overview={false} /></If>
          </View>}</If>
        </Card>
      </If>
    </View>
  );
}

/** What the product does for its users and how far each part is. Selecting a box inspects it; quoting is a separate action. */
export function FeatureTreeView(props: Omit<TreeProps, "needs" | "repositoryId"> & { readonly tree: FeatureTreeRead | null }) {
  const needs = () => (props.tree?.state === "ok" ? props.tree.value.needs : null);
  const reason = () => (props.tree?.state === "unavailable" ? props.tree.reason : null);
  const loading = () => props.tree === null || reason() === "direction_pending";
  return (
    <View testID="features-view" class="min-h-0 flex-1">
      <If when={needs()} else={
        <If when={!loading()} else={<Spinner label={t("features.loading")} />}>
          <Unavailable reason={reason() ?? ""} />
        </If>
      }>
        {(own) => <Each of={[props.tree?.state === "ok" ? props.tree.value.repository_id : ""]} key={id => id}>{id =>
          <Tree needs={own()} repositoryId={id()} goal={props.goal} quoted={props.quoted} onQuote={props.onQuote} />
        }</Each>}
      </If>
    </View>
  );
}

/** The totals of the product, for the row above the tree. */
export function FeatureTotals(props: { readonly tree: FeatureTreeRead | null }) {
  const sums = () => (props.tree?.state === "ok" ? sumStates(props.tree.value.needs) : null);
  return (
    <If when={sums()}>
      {(own) => (
        <View testID="features-totals" class="flex-row flex-wrap gap-x-3">
          <Each of={FEATURE_STATES.filter((state) => own()[state] > 0)} key={(state) => state}>
            {(state) => <Text class={cn("text-sm", STATE_TEXT[state()])}>{`${stateName(state())} ${own()[state()]}`}</Text>}
          </Each>
        </View>
      )}
    </If>
  );
}

/** A feature that the owner points at: what counts as done, and what is not included. */
export function FeatureQuote(props: { readonly id: string; readonly tree: FeatureTreeRead | null; readonly open: boolean; readonly onRemove: () => void }) {
  const found = () => (props.tree?.state === "ok" ? findFeature(props.tree.value.needs, props.id) : null);
  return (
    <Card testID={`pm-quote-${props.id}`} size="xs" class="gap-1.5 border-primary">
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-sm font-medium text-strong">{found()?.node.name ?? props.id}</Text>
        <Button testID={`pm-unquote-${props.id}`} size="icon-sm" variant="ghost" accessibilityLabel={t("pm.quote.remove", { id: found()?.node.name ?? props.id })} onPress={props.onRemove}>
          <Icon name="x" class="text-muted-foreground" />
        </Button>
      </View>
      <If when={props.open ? found() : null}>
        {(own) => (
          <FeatureSpecification found={own()} testID="features-detail" overview={true} />
        )}
      </If>
    </Card>
  );
}


function FeatureOverview(props: { readonly found: FoundFeature }) {
  const own = () => props.found;
  const feature = () => {
    const node = own().node;
    return "state" in node ? node : null;
  };
  return <View class="gap-1">
            <If when={own().above.length > 0}>
              <Text class="text-xs text-muted-foreground">{own().above.map((node) => node.name).join(" › ")}</Text>
            </If>
            <View class="flex-row flex-wrap gap-x-2">
              <Each of={stateParts(own().node)} key={(part) => part.state}>
                {(part) => <Text class={cn("text-xs", STATE_TEXT[part().state])}>{part().text}</Text>}
              </Each>
            </View>
            <If when={feature()?.story}>{story => <Text class="text-sm text-foreground">{story()}</Text>}</If>

  </View>;
}

function FeatureSpecification(props: { readonly found: FoundFeature; readonly testID: string; readonly overview: boolean }) {
  const own = () => props.found;
  const feature = () => {
    const node = own().node;
    return "state" in node ? node : null;
  };
  return (
          <Scroll testID={props.testID} class="max-h-72" contentClass="gap-2">
            <If when={props.overview}><FeatureOverview found={own()} /></If>
            <If when={own().node.cancelled}>
              {(why) => (
                <View class="gap-0.5">
                  <Text class="text-sm text-foreground">
                    {[why().reason, ...(why().removed_by === null ? [] : [t("features.removed-by", { pr: String(why().removed_by) })]), ...(why().look_again === null ? [] : [t("features.again", { text: why().look_again! })])].join(" ")}
                  </Text>
                  <If when={why().disposition}>{value => <Text class="text-xs text-muted-foreground">{t("features.disposition", {value:value()})}</Text>}</If>
                  <If when={why().source}>{value => <Text class="text-xs text-muted-foreground">{t("features.source", {value:value()})}</Text>}</If>
                </View>
              )}
            </If>
            <Each of={[...(own().node.replaces)]} key={ref => ref.id}>
              {ref => <Text class="text-xs text-muted-foreground">{t("features.replaces", {id:ref().id, at:ref().at})}</Text>}
            </Each>
            <If when={(feature()?.scenarios.length ?? 0) > 0}>
              <Text class="text-xs font-semibold text-strong">{t("features.done")}</Text>
            </If>
            <Each of={[...(feature()?.scenarios ?? [])]} key={(scenario) => scenario.id}>
              {(scenario) => (
                <View class="gap-0.5">
                  <Text class="text-sm font-medium text-strong">{scenario().name}</Text>
                  <Each of={["given", "when", "then"] as const} key={(part) => part}>
                    {(part) => <Text class="text-xs text-foreground">{`${t(`features.${part()}` as OperatorMessageKey)} ${scenario()[part()]}`}</Text>}
                  </Each>
                </View>
              )}
            </Each>
            <Each of={[...(feature()?.evidence ?? [])]} key={ref => JSON.stringify(ref)}>
              {ref => <View class="gap-0.5">
                <Text class="text-xs text-muted-foreground">{t("features.evidence.ref", {scenario:ref().scenario, kind:ref().kind, revision:t(ref().definition_matches ? "features.evidence.match" : "features.evidence.historical")})}</Text>
                <Text class="text-xs text-muted-foreground">{t("features.evidence.tree", {value:ref().tree_commit})}</Text>
                <Text class="text-xs text-muted-foreground">{t("features.evidence.tested", {value:ref().tested_commit})}</Text>
                <Text class="text-xs text-muted-foreground">{t("features.evidence.record", {value:ref().record_commit + ":" + ref().record_path})}</Text>
              </View>}
            </Each>
            <If when={(feature()?.excludes.length ?? 0) > 0}>
              <Text class="text-xs text-muted-foreground">{`${t("features.excludes")}: ${feature()!.excludes.join("; ")}`}</Text>
            </If>
          </Scroll>
  );
}
