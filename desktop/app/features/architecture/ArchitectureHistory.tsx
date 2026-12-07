import { effect, Scroll, signal, Text, View } from "nsh";
import type {
  ArchitectureHistory as HistoryPage,
  HistoryEdge,
  HistoryMilestone,
  HistoryNode,
} from "archctx-contracts";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { CommandLine, ExternalLink, RhBadge, RhButton, RhCard, RhSpinner } from "../../legacy-ui";
import type { ArchitectureSelect, ArchitectureSelections } from "./ArchitectureMap";
import { InspectorSectionHeading } from "./ArchitectureMapParts";
import {
  ArchitectureSceneCanvas,
  type SceneBoxVisual,
  type SceneLegendEntry,
} from "./ArchitectureSceneCanvas";
import {
  fetchArchitecture,
  isAnsweredArchitectureRead,
  type ArchitectureConditionalReader,
} from "./architecture-api";
import { layoutArchitectureMap, type MapLayoutInput } from "./architecture-map-layout";
import type { SceneBox } from "./architecture-scene";

const HISTORY_PAGE = 25;

export type ValidMilestone = Extract<HistoryMilestone, { error?: never }>;
type MilestoneDelta = ValidMilestone["delta"];
export type HistoryDiff = "added" | "removed" | "renamed" | "inside";
export type HistoryEdgeDiff = "added" | "removed";

export type HistoryReader = ArchitectureConditionalReader;

export interface HistorySummary {
  readonly head: string;
  readonly read: number;
  readonly total: number;
}

export interface HistoryShape {
  readonly input: MapLayoutInput;
  readonly nodes: ReadonlyMap<string, HistoryDiff>;
  readonly renamed: ReadonlyMap<string, { readonly from: string; readonly to: string }>;
  readonly edges: ReadonlyMap<string, HistoryEdgeDiff>;
  readonly capabilities: ReadonlyMap<string, HistoryNode>;
}

const domainId = (domain: string) => `domain:${domain}`;
const edgeId = (edge: HistoryEdge) => `${edge.source}->${edge.target}`;
const short = (rev: string) => rev.slice(0, 7);

function insideCapabilities(delta: MilestoneDelta): ReadonlySet<string> {
  const own = new Set(
    [...delta.added, ...delta.removed, ...delta.renamed].flatMap((item) =>
      item.kind === "capability" ? [item.id] : [],
    ),
  );
  return new Set(
    [...delta.added, ...delta.removed, ...delta.renamed].flatMap((item) =>
      item.kind !== "capability" && item.capability !== null && !own.has(item.capability)
        ? [item.capability]
        : [],
    ),
  );
}

export function historyShape(
  milestones: readonly HistoryMilestone[],
  milestone: ValidMilestone,
): HistoryShape {
  const { delta } = milestone;
  const base = milestones.find((item) => item.rev === delta.baseRev);
  const baseNodes = new Map((base?.nodes ?? []).map((node) => [node.id, node]));
  const removed = delta.removed.flatMap((item) =>
    item.kind === "capability" && baseNodes.has(item.id) ? [baseNodes.get(item.id)!] : [],
  );
  const capabilities: readonly HistoryNode[] = [...milestone.nodes, ...removed];
  const domains = [
    ...new Set(capabilities.flatMap((node) => (node.domain === null ? [] : [node.domain]))),
  ];

  const nodes = new Map<string, HistoryDiff>();
  for (const item of delta.added) if (item.kind === "capability") nodes.set(item.id, "added");
  for (const item of delta.removed) if (item.kind === "capability") nodes.set(item.id, "removed");
  for (const item of delta.renamed) if (item.kind === "capability") nodes.set(item.id, "renamed");
  for (const id of insideCapabilities(delta)) nodes.set(id, "inside");

  const drawn = new Set(capabilities.map((node) => node.id));
  const removedEdges = delta.edgesChanged.removed.filter(
    (edge) => drawn.has(edge.source) && drawn.has(edge.target),
  );
  return {
    input: {
      nodes: [
        ...domains.map((domain) => ({ id: domainId(domain), kind: "domain", name: domain, parent: null })),
        ...capabilities.map((node) => ({
          id: node.id,
          kind: "capability",
          name: node.name,
          parent: node.domain === null ? null : domainId(node.domain),
        })),
      ],
      relations: [...milestone.edges, ...removedEdges].map((edge) => ({
        id: edgeId(edge),
        kind: "relation",
        source: edge.source,
        target: edge.target,
      })),
    },
    nodes,
    renamed: new Map(
      delta.renamed
        .filter((item) => item.kind === "capability")
        .map((item) => [item.id, { from: item.from, to: item.to }]),
    ),
    edges: new Map<string, HistoryEdgeDiff>([
      ...delta.edgesChanged.added.map((edge) => [edgeId(edge), "added"] as const),
      ...removedEdges.map((edge) => [edgeId(edge), "removed"] as const),
    ]),
    capabilities: new Map(capabilities.map((node) => [node.id, node])),
  };
}

export function skippedMilestones(
  milestones: readonly HistoryMilestone[],
  milestone: ValidMilestone,
): number | null {
  const { baseRev } = milestone.delta;
  if (baseRev === null) return 0;
  const base = milestones.findIndex((item) => item.rev === baseRev);
  return base === -1 ? null : milestones.indexOf(milestone) - base - 1;
}

export function historyLayoutInput(
  shape: HistoryShape,
  edges: ReadonlyMap<string, HistoryEdgeDiff>,
): MapLayoutInput {
  return {
    nodes: shape.input.nodes,
    relations: shape.input.relations.map((relation) => ({
      ...relation,
      kind: edges.get(relation.id) ?? "relation",
    })),
  };
}

export function nodeRelations(
  milestone: ValidMilestone,
  id: string,
): readonly { readonly edge: HistoryEdge; readonly diff: HistoryEdgeDiff }[] {
  const { delta } = milestone;
  if (delta.baseRev === null) return [];
  const touches = (edge: HistoryEdge) => edge.source === id || edge.target === id;
  return [
    ...delta.edgesChanged.added.filter(touches).map((edge) => ({ edge, diff: "added" as const })),
    ...delta.edgesChanged.removed.filter(touches).map((edge) => ({ edge, diff: "removed" as const })),
  ];
}

export interface Timeline {
  readonly head: string;
  readonly total: number;
  readonly start: number;
  readonly milestones: readonly HistoryMilestone[];
}

interface HistoryState {
  readonly path: string;
  readonly timeline: Timeline | null;
  readonly error: string | null;
  readonly more: { readonly loading: boolean; readonly error: string | null };
}

const errorCode = (error: unknown) =>
  error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/u.test(error.message) ? error.message : "unavailable";

interface Marks {
  readonly nodes: ReadonlyMap<string, HistoryDiff>;
  readonly edges: ReadonlyMap<string, HistoryEdgeDiff>;
  readonly touched: ReadonlySet<string>;
}

function marksOf(milestone: ValidMilestone, shape: HistoryShape): Marks {
  if (milestone.delta.baseRev === null) {
    return { nodes: new Map(), edges: new Map(), touched: new Set() };
  }
  const touched = new Set(shape.nodes.keys());
  for (const relation of shape.input.relations) {
    if (shape.edges.has(relation.id)) {
      touched.add(relation.source);
      touched.add(relation.target);
    }
  }
  return { nodes: shape.nodes, edges: shape.edges, touched };
}

const PICK_ORDER: readonly HistoryDiff[] = ["removed", "added", "renamed", "inside"];

function firstCapability(marks: Marks, shape: HistoryShape): string | null {
  for (const diff of PICK_ORDER) {
    for (const [id, mark] of marks.nodes) {
      if (mark === diff && shape.capabilities.has(id)) return id;
    }
  }
  return shape.capabilities.keys().next().value ?? null;
}

function captionOf(milestone: ValidMilestone, skipped: number | null): string {
  const { baseRev } = milestone.delta;
  if (baseRev === null) return t("architecture.history.caption.first", { rev: short(milestone.rev) });
  const revs = { base: short(baseRev), rev: short(milestone.rev) };
  if (skipped === null) return t("architectureHistory.caption.unread", revs);
  return skipped > 0
    ? t("architectureHistory.caption.skipped", { ...revs, count: skipped })
    : `${revs.base} → ${revs.rev}`;
}

function historyLegend(): SceneLegendEntry[] {
  return [
    ...(["added", "removed", "renamed", "inside"] as const).map((diff) => ({
      key: diff,
      swatch: diff,
      text: t(`architecture.history.diff.${diff}` as OperatorMessageKey),
    })),
    { key: "edge-added", swatch: "success", text: t("architecture.history.edge.added") },
    { key: "edge-removed", swatch: "error", text: t("architecture.history.edge.removed") },
  ];
}

const MARK_SYMBOL: Readonly<Record<HistoryDiff, "+" | "−" | "~" | "•">> = {
  added: "+",
  removed: "−",
  renamed: "~",
  inside: "•",
};

function whatChanged(
  id: string,
  milestone: ValidMilestone,
  marks: Marks,
  shape: HistoryShape,
): string {
  const { baseRev } = milestone.delta;
  if (baseRev === null) return t("architectureHistory.what.first");
  const diff = marks.nodes.get(id);
  if (diff === "renamed") return t("architectureHistory.what.renamed", shape.renamed.get(id)!);
  if (diff === "removed") return t("architectureHistory.what.removed", { rev: short(baseRev) });
  return diff === undefined
    ? t("architectureHistory.what.same")
    : t(`architectureHistory.what.${diff}` as OperatorMessageKey);
}

function MilestoneMap(props: {
  readonly milestone: ValidMilestone;
  readonly shape: HistoryShape;
  readonly marks: Marks;
  readonly skipped: number | null;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
}) {
  const focus = signal(false);
  const highlight = () => props.milestone.delta.baseRev !== null;
  const quiet = () => highlight() && focus();
  const layout = () => layoutArchitectureMap(historyLayoutInput(props.shape, props.marks.edges));
  const nodes = () => new Map(props.shape.input.nodes.map((node) => [node.id, node]));
  const members = () => {
    const count = new Map<string, number>();
    for (const node of props.shape.input.nodes) {
      if (node.parent !== null) count.set(node.parent, (count.get(node.parent) ?? 0) + 1);
    }
    return count;
  };

  const boxView = (box: SceneBox): SceneBoxVisual => {
    const node = nodes().get(box.id)!;
    if (box.kind === "frame") {
      return {
        role: "history-group",
        selection: null,
        title: `${node.name} · ${members().get(node.id) ?? 0}`,
      };
    }
    const diff = props.marks.nodes.get(node.id) ?? null;
    return {
      role: "history-node",
      selection: node.id,
      title: node.name,
      diffMark: diff ? MARK_SYMBOL[diff] : null,
      renamedFrom: diff === "renamed" ? props.shape.renamed.get(node.id)!.from : null,
      tone:
        diff === "added"
          ? "success"
          : diff === "removed"
            ? "error"
            : diff === "renamed"
              ? "change"
              : diff === "inside"
                ? "info"
                : null,
      dimmed: quiet() && !props.marks.touched.has(node.id),
    };
  };

  return (
    <View testID="arch-history-stage" class="flex-1 flex-col gap-2 min-h-0">
      <View class="flex-row items-center justify-between gap-2 rounded border border-hairline bg-recessed px-3 py-1.5">
        <Text class="text-[12px] text-muted-foreground">
          {captionOf(props.milestone, props.skipped)}
        </Text>
        <RhButton
          testID="arch-history-focus"
          size="sm"
          variant={quiet() ? "secondary" : "outline"}
          disabled={!highlight()}
          label={t("architecture.history.focus")}
          onPress={() => focus.update((v) => !v)}
        />
      </View>
      <ArchitectureSceneCanvas
        sceneKey={`history:${props.milestone.rev}`}
        label={t("architecture.history.map")}
        scene={layout().scene}
        view={boxView}
        selected={props.selected}
        onSelect={props.onSelect}
        legend={historyLegend()}
      />
    </View>
  );
}

function MilestoneChips(props: {
  readonly milestone: HistoryMilestone;
  readonly skipped: number | null;
}) {
  if (props.milestone.error) {
    return <RhBadge tone="danger" mono label={props.milestone.error.code} />;
  }
  const { delta } = props.milestone;
  if (delta.baseRev === null) {
    return <RhBadge tone="neutral" label={t("architecture.history.chip.first")} />;
  }
  const relations = delta.edgesChanged.added.length + delta.edgesChanged.removed.length;
  const inside = insideCapabilities(delta).size;
  return (
    <View class="flex-row flex-wrap gap-1">
      <If when={delta.added.length > 0}>
        <RhBadge tone="ok" mono label={`+${delta.added.length}`} />
      </If>
      <If when={delta.removed.length > 0}>
        <RhBadge tone="danger" mono label={`−${delta.removed.length}`} />
      </If>
      <If when={delta.renamed.length > 0}>
        <RhBadge tone="warning" mono label={`~${delta.renamed.length}`} />
      </If>
      <If when={inside > 0}>
        <RhBadge tone="info" mono label={`•${inside}`} />
      </If>
      <If when={relations > 0}>
        <RhBadge
          tone="neutral"
          label={t("architecture.history.chip.relations", {
            added: delta.edgesChanged.added.length,
            removed: delta.edgesChanged.removed.length,
          })}
        />
      </If>
      <If when={props.skipped !== null && props.skipped > 0}>
        <RhBadge
          tone="warning"
          label={t("architecture.history.chip.gap", {
            count: props.skipped!,
            rev: short(delta.baseRev),
          })}
        />
      </If>
    </View>
  );
}

function HistoryInspector(props: {
  readonly milestone: HistoryMilestone;
  readonly shape: HistoryShape | null;
  readonly marks: Marks | null;
  readonly skipped: number | null;
  readonly selected: string | null;
  readonly github: string | null;
}) {
  if (props.milestone.error) {
    return (
      <RhCard class="w-80 shrink-0 p-3">
        <View class="gap-1 rounded border border-border bg-danger-tint p-3">
          <Text class="text-[13px] font-semibold text-danger-text">
            {t("architecture.history.error")} {props.milestone.error.code}
          </Text>
          <If when={props.milestone.error.path}>
            <Text class="text-[11px] text-foreground" style={{ fontFamily: FONT_MONO }}>
              {props.milestone.error.path ?? ""}
            </Text>
          </If>
        </View>
      </RhCard>
    );
  }

  const valid = props.milestone as ValidMilestone;
  const { baseRev } = valid.delta;
  const node = props.selected === null ? null : props.shape!.capabilities.get(props.selected) ?? null;
  const relations = node === null ? [] : nodeRelations(valid, node.id);
  const endpoint = (id: string) => props.shape!.capabilities.get(id)?.name ?? id;

  return (
    <RhCard class="w-80 shrink-0 p-3">
      <Scroll testID="arch-history-inspector" class="flex-1" contentClass="gap-2.5">
        <If when={node}>
          {(cap) => (
            <View class="gap-2">
              <Text class="text-[11px] font-semibold text-brand-text">{cap().domain ?? "—"}</Text>
              <Text class="text-[15px] font-semibold text-strong">{cap().name}</Text>
              <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                {cap().id}
              </Text>
              <InspectorSectionHeading title={t("architectureHistory.milestone")} />
              <Text class="text-[13px] text-foreground">
                {whatChanged(cap().id, valid, props.marks!, props.shape!)}
              </Text>
              <InspectorSectionHeading title={t("architectureHistory.relations")} />
              <If
                when={relations.length > 0}
                else={<Text class="text-[12px] text-muted-foreground">{t("architectureHistory.none")}</Text>}
              >
                <View class="gap-1">
                  <Each of={relations} key={(r) => `${r.diff}:${edgeId(r.edge)}`}>
                    {(row) => (
                      <View class="flex-row items-center gap-1.5">
                        <RhBadge
                          tone={row().diff === "added" ? "ok" : "danger"}
                          mono
                          label={row().diff === "added" ? "+" : "−"}
                        />
                        <Text class="text-[13px] text-foreground">
                          {endpoint(row().edge.source)} → {endpoint(row().edge.target)}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          )}
        </If>

        <InspectorSectionHeading title={t("architecture.history.base")} />
        <If
          when={baseRev}
          else={<Text class="text-[12px] text-muted-foreground">{t("architecture.history.first")}</Text>}
        >
          {(rev) => (
            <View class="gap-1">
              <If
                when={props.github}
                else={
                  <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                    {short(rev())}
                  </Text>
                }
              >
                {(repo) => (
                  <ExternalLink
                    href={`https://github.com/${repo()}/commit/${rev()}`}
                    label={short(rev())}
                  />
                )}
              </If>
              <If when={props.skipped !== null && props.skipped > 0}>
                <Text class="text-[11px] text-muted-foreground">
                  {t("architectureHistory.base.skipped", { count: props.skipped! })}
                </Text>
              </If>
            </View>
          )}
        </If>
      </Scroll>
    </RhCard>
  );
}

export function ArchitectureHistory(props: {
  readonly origin: string | null;
  readonly path: string;
  readonly github: string | null;
  readonly read?: HistoryReader;
  readonly initialTimeline?: Timeline | null;
  readonly refreshGeneration: number;
  readonly selection: ArchitectureSelections["history"] | null;
  readonly select: (action: ArchitectureSelect) => void;
  readonly onSummary: (summary: HistorySummary | null) => void;
}) {
  const initialState: HistoryState = {
    path: props.path,
    timeline: props.initialTimeline ?? null,
    error: null,
    more: { loading: false, error: null },
  };
  const state = signal<HistoryState>(initialState);
  const picked = signal<string | null>(null);
  const etagRef = signal<{ path: string; etag: string } | null>(null);
  const manualRetry = signal(0);

  const readFn = () => props.read ?? fetchArchitecture;

  effect(() => {
    if (props.initialTimeline) {
      state.set({
        path: props.path,
        timeline: props.initialTimeline,
        error: null,
        more: { loading: false, error: null },
      });
      return;
    }
    const origin = props.origin;
    const p = props.path;
    const gen = props.refreshGeneration;
    const retryCount = manualRetry();
    if (!origin) return;
    void gen;
    void retryCount;

    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const run = async () => {
      const fail = (code: string) => {
        if (etagRef()?.path !== p) etagRef.set(null);
        state.update((cur) =>
          cur.path === p ? { ...cur, error: code } : { ...initialState, path: p, error: code },
        );
      };
      try {
        const curEtag = etagRef();
        const probe = await readFn()(
          origin,
          `${p}?offset=0&limit=1`,
          curEtag?.path === p ? curEtag.etag : null,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (probe === null) {
          state.update((cur) => (cur.error === null ? cur : { ...cur, error: null }));
          return;
        }
        if ("state" in probe) {
          fail(probe.reason);
          if (!isAnsweredArchitectureRead(probe)) {
            timer = setTimeout(() => void run(), 4000);
          }
          return;
        }
        const first = probe.body as HistoryPage;
        const start = Math.max(0, first.total - HISTORY_PAGE);
        let page = first;
        if (first.total > 1) {
          const newest = (await readFn()(
            origin,
            `${p}?offset=${start}&limit=${HISTORY_PAGE}&ref=${first.head}`,
            null,
            ac.signal,
          ))!;
          if (ac.signal.aborted) return;
          if ("state" in newest) {
            fail(newest.reason);
            return;
          }
          page = newest.body as HistoryPage;
        }
        etagRef.set(probe.etag === null ? null : { path: p, etag: probe.etag });
        state.set({
          path: p,
          timeline: {
            head: first.head,
            total: first.total,
            start,
            milestones: page.milestones,
          },
          error: null,
          more: { loading: false, error: null },
        });
      } catch (err) {
        if (ac.signal.aborted) return;
        fail(errorCode(err));
        timer = setTimeout(() => void run(), 4000);
      }
    };

    void run();
    return () => {
      ac.abort();
      if (timer !== null) clearTimeout(timer);
    };
  });

  const shown = () => (state().path === props.path ? state() : initialState);
  const timeline = () => shown().timeline;
  const milestones = () => timeline()?.milestones ?? [];
  const reversedMilestones = () => [...milestones()].reverse();

  const currentMilestone = () => {
    const list = milestones();
    return list.find((item) => item.rev === picked()) ?? list.at(-1) ?? null;
  };
  const validMilestone = () => {
    const m = currentMilestone();
    return m === null || m.error ? null : m;
  };
  const shape = () => {
    const v = validMilestone();
    return v === null ? null : historyShape(milestones(), v);
  };
  const marks = () => {
    const v = validMilestone();
    const s = shape();
    return v === null || s === null ? null : marksOf(v, s);
  };
  const skipped = () => {
    const v = validMilestone();
    return v === null ? 0 : skippedMilestones(milestones(), v);
  };
  const chosenSelection = () => {
    const v = validMilestone();
    return v !== null && props.selection?.scope === v.rev ? props.selection : null;
  };
  const selectedCap = () => {
    const s = shape();
    const mk = marks();
    if (s === null || mk === null) return null;
    const chosen = chosenSelection();
    if (chosen === null) return firstCapability(mk, s);
    return chosen.id !== null && s.capabilities.has(chosen.id) ? chosen.id : null;
  };

  effect(() => {
    const tl = timeline();
    props.onSummary(
      tl === null
        ? null
        : { head: tl.head, read: tl.milestones.length, total: tl.total },
    );
    return () => props.onSummary(null);
  });

  const loadMore = () => {
    const tl = timeline();
    const origin = props.origin;
    if (!tl || !origin || shown().more.loading || tl.start === 0) return;
    const offset = Math.max(0, tl.start - HISTORY_PAGE);
    const same = (cur: HistoryState) =>
      cur.path === props.path
      && cur.timeline?.head === tl.head
      && cur.timeline.start === tl.start;
    const moreFailed = (code: string) =>
      state.update((cur) => (same(cur) ? { ...cur, more: { loading: false, error: code } } : cur));

    state.update((cur) => (same(cur) ? { ...cur, more: { loading: true, error: null } } : cur));
    void readFn()(
      origin,
      `${props.path}?offset=${offset}&limit=${tl.start - offset}&ref=${tl.head}`,
      null,
      new AbortController().signal,
    ).then(
      (res) => {
        if (res !== null && "state" in res) {
          moreFailed(res.reason);
          return;
        }
        const page = res!.body as HistoryPage;
        state.update((cur) =>
          same(cur)
            ? {
                ...cur,
                timeline: {
                  ...tl,
                  start: offset,
                  milestones: [...page.milestones, ...tl.milestones],
                },
                more: { loading: false, error: null },
              }
            : cur,
        );
      },
      (err: unknown) => moreFailed(errorCode(err)),
    );
  };

  return (
    <View testID="arch-history" class="flex-1 flex-col gap-3 min-h-0">
      <If
        when={timeline()}
        else={
          <If
            when={shown().error === "history_shallow_repository"}
            else={
              <If
                when={shown().error !== null}
                else={
                  <View class="flex-row items-center gap-2 p-4">
                    <RhSpinner label={t("architecture.history.loading")} />
                  </View>
                }
              >
                <RhCard class="p-3 border-border bg-danger-tint">
                  <Text class="text-[13px] text-danger-text">
                    {t("architecture.failed", { code: shown().error! })}
                  </Text>
                </RhCard>
              </If>
            }
          >
            <RhCard testID="arch-history-shallow" class="p-4 gap-2">
              <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                history-shallow-repository
              </Text>
              <Text class="text-[14px] text-foreground">{t("architecture.history.shallow")}</Text>
              <CommandLine command="git fetch --unshallow" />
            </RhCard>
          </If>
        }
      >
        {(tl) => (
          <View class="flex-1 flex-col gap-3 min-h-0">
            <If when={shown().error !== null}>
              <View class="flex-row items-center justify-between gap-2 rounded border border-border bg-danger-tint px-3 py-2">
                <Text class="text-[13px] text-danger-text">
                  {t("architecture.refreshFailed", { code: shown().error! })}
                </Text>
                <RhButton
                  size="sm"
                  variant="outline"
                  label={t("architecture.history.retry")}
                  onPress={() => manualRetry.update((n) => n + 1)}
                />
              </View>
            </If>

            <If
              when={currentMilestone()}
              else={
                <Text class="text-[14px] text-muted-foreground">{t("architecture.history.empty")}</Text>
              }
            >
              {(milestone) => (
                <View class="flex-1 flex-row gap-3 min-h-0">
                  {/* Left Timeline Rail */}
                  <RhCard class="w-72 shrink-0 p-2.5">
                    <Scroll testID="arch-history-timeline" class="flex-1" contentClass="gap-2">
                      <If when={tl().total === 0}>
                        <Text class="text-[12px] text-muted-foreground">
                          {t("architecture.history.empty")}
                        </Text>
                      </If>
                      <Each of={reversedMilestones()} key={(m) => m.rev}>
                        {(item) => {
                          const isSelected = () => item().rev === milestone().rev;
                          const itemSkipped = () =>
                            item().error ? 0 : skippedMilestones(milestones(), item() as ValidMilestone);
                          return (
                            <RhButton
                              testID={`arch-milestone-${item().rev}`}
                              variant={isSelected() ? "secondary" : "ghost"}
                              class="w-full items-start justify-start py-2 px-2.5"
                              onPress={() => {
                                picked.set(item().rev);
                                props.select({ view: "history", scope: "", id: null });
                              }}
                            >
                              <View class="w-full gap-1 items-start">
                                <View class="w-full flex-row items-center justify-between gap-2">
                                  <Text class="text-[11px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                                    {short(item().rev)}
                                  </Text>
                                  <Text class="text-[11px] text-muted-foreground">
                                    {item().date.slice(5, 10)}
                                  </Text>
                                </View>
                                <Text class="text-[13px] text-foreground truncate w-full text-left">
                                  {item().subject}
                                </Text>
                                <MilestoneChips milestone={item()} skipped={itemSkipped()} />
                              </View>
                            </RhButton>
                          );
                        }}
                      </Each>
                      <If when={tl().start > 0}>
                        <RhButton
                          testID="arch-history-load-more"
                          size="sm"
                          variant="outline"
                          disabled={shown().more.loading}
                          label={t("architectureHistory.more", {
                            count: Math.min(HISTORY_PAGE, tl().start),
                            head: short(tl().head),
                          })}
                          onPress={loadMore}
                        />
                      </If>
                      <If when={shown().more.error !== null}>
                        <Text class="text-[11px] text-danger-text">
                          {t("architecture.history.moreFailed", { code: shown().more.error! })}
                        </Text>
                      </If>
                    </Scroll>
                  </RhCard>

                  {/* Center Milestone Canvas or Error */}
                  <If
                    when={!milestone().error}
                    else={
                      <RhCard class="flex-1 p-4 gap-2">
                        <Text class="text-[14px] font-medium text-strong">
                          {t("architectureHistory.caption.error", { rev: short(milestone().rev) })}
                        </Text>
                        <Text class="text-[13px] text-danger-text" style={{ fontFamily: FONT_MONO }}>
                          {(milestone() as Extract<HistoryMilestone, { error: unknown }>).error?.code ?? ""}
                        </Text>
                      </RhCard>
                    }
                  >
                    <MilestoneMap
                      milestone={milestone() as ValidMilestone}
                      shape={shape()!}
                      marks={marks()!}
                      skipped={skipped()}
                      selected={selectedCap()}
                      onSelect={(id) =>
                        props.select({ view: "history", scope: validMilestone()?.rev ?? "", id })
                      }
                    />
                  </If>

                  {/* Right Inspector */}
                  <HistoryInspector
                    milestone={milestone()}
                    shape={shape()}
                    marks={marks()}
                    skipped={skipped()}
                    selected={selectedCap()}
                    github={props.github}
                  />
                </View>
              )}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
