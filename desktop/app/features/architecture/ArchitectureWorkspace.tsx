import { effect, Scroll, signal, Text, View, type JSX } from "nsh";
import type { Json } from "archctx-contracts";
import type {
  ModuleDetailV1,
  ModuleIndexV1,
  ModuleState,
} from "@rh/core/architecture/module-view";
import {
  ARCHITECTURE_CAPABILITY_ID,
  ARCHITECTURE_REFACTOR_STATUS_ORDER,
  decodeArchitectureModuleDetail,
  decodeArchitectureModuleIndex,
  decodeArchitectureRefactorDecisions,
  type ArchitectureRefactorDecisionsV1,
} from "@rh/core/operator/architecture";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { CommandLine } from "../../components/CommandLine";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardTitle,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
  Icon,
  Item,
  ItemContent,
  ItemTitle,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
} from "../../ui";
import {
  ArchitectureHistory,
  type HistoryReader,
  type HistorySummary,
  type Timeline,
} from "./ArchitectureHistory";
import {
  ArchitectureDocsActionBar,
  type ArchitectureDocsRunDispatcher,
} from "./ArchitectureDocsActionBar";
import type { ArchitectureDocsStatusReader } from "./architecture-docs-api";
import type { ArchitectureDocsStatusV1 } from "@rh/core/operator/architecture-docs-action";
import {
  ArchitectureMap,
  type ArchitectureSelect,
  type ArchitectureSelections,
  type ArchitectureMapSummary,
} from "./ArchitectureMap";
import { InspectorSectionHeading } from "./ArchitectureMapParts";
import { ModuleGraph } from "./ModuleGraph";
import {
  fetchArchitecture,
  historyArchitecturePath,
  isAnsweredArchitectureRead,
  refactorArchitecturePath,
  repositoryArchitecturePath,
  type ArchitectureConditionalReader,
  type ArchitectureMapReader,
} from "./architecture-api";
import type { MapLayerId } from "./architecture-map-layers";
import type { EntryPlan } from "./architecture-plan";
import type { DirectionReader } from "../direction/direction-api";
import { DirectionView } from "../direction/DirectionView";

export type ArchitectureView = "map" | "direction" | "history";

const ARCHITECTURE_VIEWS: readonly ArchitectureView[] = ["map", "direction", "history"];

interface ReadState<T> {
  readonly path: string | null;
  readonly value: T | null;
  readonly error: string | null;
}

function useArchitectureRead<T>(
  origin: () => string | null,
  path: () => string | null,
  decode: (value: unknown) => T,
  generation: () => number,
  initialValue?: () => T | null | undefined,
  reader?: ArchitectureConditionalReader,
): () => ReadState<T> {
  const readFn = reader ?? fetchArchitecture;
  const state = signal<ReadState<T>>({ path: null, value: null, error: null });
  const shownEtag = signal<{ path: string; etag: string } | null>(null);

  effect(() => {
    const preset = initialValue?.();
    const p = path();
    if (preset !== undefined && preset !== null) {
      state.set({ path: p, value: preset, error: null });
      return;
    }
    const baseOrigin = origin();
    const gen = generation();
    void gen;
    if (!baseOrigin || !p) return;

    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const run = async () => {
      const fail = (code: string) => {
        if (shownEtag()?.path !== p) shownEtag.set(null);
        state.update((current) => ({
          path: p,
          value: current.path === p ? current.value : null,
          error: code,
        }));
      };
      try {
        const curEtag = shownEtag();
        const res = await readFn(
          baseOrigin,
          p,
          curEtag?.path === p ? curEtag.etag : null,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (res === null) {
          state.update((current) =>
            current.error === null ? current : { ...current, error: null },
          );
          return;
        }
        if ("state" in res) {
          fail(res.reason);
          if (!isAnsweredArchitectureRead(res)) {
            timer = setTimeout(() => void run(), 4000);
          }
          return;
        }
        const value = decode(res.body);
        shownEtag.set(res.etag === null ? null : { path: p, etag: res.etag });
        state.set({ path: p, value, error: null });
      } catch (error) {
        if (ac.signal.aborted) return;
        const msg =
          error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/u.test(error.message)
            ? error.message
            : "unavailable";
        fail(msg);
        timer = setTimeout(() => void run(), 4000);
      }
    };

    void run();
    return () => {
      ac.abort();
      if (timer !== null) clearTimeout(timer);
    };
  });

  return () => {
    const cur = state();
    const p = path();
    return cur.path === p ? cur : { path: p, value: null, error: null };
  };
}

function ReadStatusBanner(props: {
  readonly read: ReadState<unknown>;
  readonly loadingKey: OperatorMessageKey;
}) {
  // A component body runs once: the branches are bindings so the banner follows the read.
  return (
    <If
      when={props.read.error}
      else={
        <If when={props.read.value === null}>
          <View class="p-3">
            <Spinner label={t(props.loadingKey)} />
          </View>
        </If>
      }
    >
      <Alert testID="arch-read-error" variant="destructive">
        <AlertTitle>
          {t(props.read.value === null ? "architecture.failed" : "architecture.refreshFailed")}
        </AlertTitle>
      </Alert>
    </If>
  );
}

function EmptyState(props: { readonly title: string; readonly body?: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="square-kanban" class="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <If when={props.body}>{(body) => <EmptyDescription>{body()}</EmptyDescription>}</If>
      </EmptyHeader>
    </Empty>
  );
}

const STATE_KINDS = ["model_valid", "generated_summary", "section3"] as const;
const STATE_BADGE: Readonly<Record<string, BadgeVariant>> = {
  invalid: "destructive",
  stale: "warning",
  pending: "warning",
};

/**
 * The states that ask for work, in words. A good state needs no mark. `unknown` gets none: the Operator does not run
 * the summary check, so the value is `unknown` for every module.
 */
function openStates(state: ModuleState): { readonly kind: string; readonly variant: BadgeVariant; readonly text: string }[] {
  return STATE_KINDS.flatMap((kind) => {
    const variant = STATE_BADGE[state[kind]];
    if (variant === undefined) return [];
    const text = `${t(`architecture.state.${kind}` as OperatorMessageKey)}: ${t(`architecture.value.${state[kind]}` as OperatorMessageKey)}`;
    return [{ kind, variant, text }];
  });
}

function ModuleStates(props: { readonly state: ModuleState }) {
  return (
    <If when={openStates(props.state).length > 0}>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Each of={openStates(props.state)} key={(item) => item.kind}>
          {(item) => <Badge variant={item().variant}>{item().text}</Badge>}
        </Each>
      </View>
    </If>
  );
}

function ModuleList(props: {
  readonly index: ModuleIndexV1;
  /** The open module; `null` in list mode. */
  readonly current: string | null;
  readonly onModule: (id: string) => void;
}) {
  const domainEntries = () => {
    const map = new Map<string, ModuleIndexV1["modules"][number][]>();
    for (const module of props.index.modules) {
      map.set(module.domain, [...(map.get(module.domain) ?? []), module]);
    }
    return [...map.entries()];
  };

  return (
    <If
      when={domainEntries().length > 0}
      else={<EmptyState title={t("architecture.empty")} />}
    >
      <View class="flex-1 min-h-0 gap-3">
        <View class="flex-row items-center justify-between gap-2 px-2.25">
          <Text class="text-sm font-semibold text-strong">
            {t("architecture.list.modules", { count: props.index.modules.length })}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("architecture.list.components")}</Text>
        </View>
        {/* The inset keeps the focus ring of a row inside the clip; the margin puts the row back on the page edge. */}
        <Scroll testID="arch-module-list" class="-mx-1 flex-1" contentClass="gap-4 px-1 pb-4">
          <Each of={domainEntries()} key={([domain]) => domain}>
            {(entry) => (
              <View class="gap-1">
                <Text role="header" class="px-2.25 text-xs text-muted-foreground">{entry()[0]}</Text>
                <View>
                  <Each of={entry()[1]} key={(m) => m.id}>
                    {(mod) => (
                      <Item
                        testID={`arch-open-module-${mod().id}`}
                        size="sm"
                        selected={mod().id === props.current}
                        class="items-baseline gap-2 px-2 py-1"
                        accessibilityLabel={[
                          mod().name,
                          ...(mod().status === "active" ? [] : [mod().status]),
                          t("architecture.components", { count: mod().components }),
                          ...openStates(mod().state).map((item) => item.text),
                        ].join(", ")}
                        onPress={() => props.onModule(mod().id)}
                      >
                        <ItemContent>
                          <ItemTitle wrap>{mod().name}</ItemTitle>
                          <If when={mod().status !== "active"}>
                            <Text class="text-xs text-muted-foreground">{mod().status}</Text>
                          </If>
                          <ModuleStates state={mod().state} />
                        </ItemContent>
                        <Text class="text-xs text-muted-foreground tabular-nums">{String(mod().components)}</Text>
                      </Item>
                    )}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}

function field(value: Json, key: string): string | null {
  const item =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, Json>)[key]
      : undefined;
  return typeof item === "string" ? item : null;
}

function FlowLineRow(props: { readonly value: Json; readonly outcome: boolean }) {
  const label = () => field(props.value, "label") ?? field(props.value, "id") ?? JSON.stringify(props.value);
  const lead = () =>
    props.outcome
      ? field(props.value, "kind")
      : field(props.value, "from") && field(props.value, "to")
        ? `${field(props.value, "from")} → ${field(props.value, "to")}`
        : null;
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <If when={lead()}>
        {(badge) => <Badge variant="secondary">{badge()}</Badge>}
      </If>
      <Text class="text-sm text-foreground">{label()}</Text>
    </View>
  );
}

function ModulePage(props: {
  readonly detail: ModuleDetailV1;
  readonly onModule: (id: string) => void;
  readonly onOpenDoc?: (path: string) => void;
  /** The sequence base map of the module's flows. */
  readonly sequence: JSX.Element;
}) {
  const mod = () => props.detail.module;
  const none = t("architecture.none");

  return (
    <Scroll testID="arch-module-page" class="flex-1" contentClass="gap-4 pb-6">
      <Card size="sm" class="gap-2">
        <Text class="font-mono text-xs text-muted-foreground">
          {mod().status} · {mod().id}
        </Text>
        <Text class="text-lg font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {mod().name}
        </Text>
        <Text class="text-sm text-foreground">{mod().summary}</Text>
        <ModuleStates state={props.detail.state} />
      </Card>

      <ModuleGraph graph={props.detail.graph} onSelect={props.onModule} />

      <View class="min-h-96">{props.sequence}</View>

      <Card size="sm" class="gap-2">
        <CardTitle>{t("architecture.facts")}</CardTitle>
        <InspectorSectionHeading title={t("architecture.responsibilities")} />
        <If
          when={mod().responsibilities.length > 0}
          else={<Text class="text-xs text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each of={mod().responsibilities} key={(r, idx) => `${idx}:${r}`}>
              {(item) => <Text class="text-sm text-foreground">• {item()}</Text>}
            </Each>
          </View>
        </If>

        <InspectorSectionHeading title={t("architecture.entrypoints")} />
        <If
          when={(mod().entrypoints?.length ?? 0) > 0}
          else={<Text class="text-xs text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each
              of={(mod().entrypoints ?? []).flatMap((entry) =>
                entry.symbols.map((symbol) => ({ entry, symbol })),
              )}
              key={({ entry, symbol }) => `${entry.id}:${symbol.name}`}
            >
              {(row) => (
                <Text class="text-sm text-foreground">
                  <Text class="font-mono">{row().entry.path}</Text> {row().symbol.name}
                  {row().symbol.sinks.map((s) => ` → ${s.path} ${s.symbol}`).join("")}
                </Text>
              )}
            </Each>
          </View>
        </If>

        <InspectorSectionHeading title={t("architecture.verification")} />
        <If
          when={mod().verification.length > 0}
          else={<Text class="text-xs text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each of={mod().verification} key={(c) => c}>
              {(command) => <CommandLine command={command()} />}
            </Each>
          </View>
        </If>
      </Card>

      <Card size="sm" class="gap-2">
        <CardTitle>{t("architecture.flows")}</CardTitle>
        <If
          when={props.detail.flows.length > 0}
          else={<Text class="text-xs text-muted-foreground">{none}</Text>}
        >
          <Each of={props.detail.flows} key={(f) => f.id}>
            {(flow) => (
              <Card variant="muted" size="xs" class="gap-1.5">
                <Text class="text-sm font-medium text-strong">
                  {flow().name}{" "}
                  <Text class="font-mono text-xs text-muted-foreground">{flow().id}</Text>
                </Text>
                <If
                  when={flow().applicability === "required"}
                  else={
                    <Text class="text-xs text-muted-foreground">
                      {t("architecture.flow.notApplicable", {
                        rationale: (flow() as { readonly rationale: string }).rationale,
                      })}
                    </Text>
                  }
                >
                  <View class="gap-1">
                    <Text class="text-xs font-semibold text-muted-foreground">
                      {t("architecture.flow.steps")}
                    </Text>
                    <Each
                      of={(flow() as { readonly steps: readonly Json[] }).steps}
                      key={(_, idx) => `s-${idx}`}
                    >
                      {(step) => <FlowLineRow value={step()} outcome={false} />}
                    </Each>
                    <Text class="text-xs font-semibold text-muted-foreground pt-1">
                      {t("architecture.flow.outcomes")}
                    </Text>
                    <Each
                      of={(flow() as { readonly outcomes: readonly Json[] }).outcomes}
                      key={(_, idx) => `o-${idx}`}
                    >
                      {(out) => <FlowLineRow value={out()} outcome />}
                    </Each>
                  </View>
                </If>
              </Card>
            )}
          </Each>
        </If>
      </Card>

      <Card size="sm" class="gap-2">
        <CardTitle>{t("architecture.section3")}</CardTitle>
        <If
          when={props.detail.section3 !== null}
          else={<Text class="text-xs text-muted-foreground">{t("architecture.section3.pending")}</Text>}
        >
          <Card variant="muted" size="xs">
            <Text class="font-mono text-sm text-foreground">{props.detail.section3 ?? ""}</Text>
          </Card>
        </If>
      </Card>

      <Card size="sm" class="gap-2">
        <CardTitle>{t("architecture.docs")}</CardTitle>
        <If
          when={props.detail.linked_docs.length > 0}
          else={<Text class="text-xs text-muted-foreground">{t("architecture.docs.none")}</Text>}
        >
          <View class="gap-1.5">
            <Each of={props.detail.linked_docs} key={(d) => d.path}>
              {(doc) => (
                <View class="flex-row flex-wrap items-center gap-2">
                  <If
                    when={props.onOpenDoc}
                    else={<Text class="font-mono text-sm text-foreground">{doc().path}</Text>}
                  >
                    {(openDoc) => (
                      <Button
                        testID={`arch-linked-doc-${doc().path}`}
                        size="xs"
                        variant="ghost"
                        class="px-1.5 h-auto py-0.5 font-mono"
                        onPress={() => openDoc()(doc().path)}
                      >
                        {doc().path}
                      </Button>
                    )}
                  </If>
                  <Badge variant="secondary">{doc().kind}</Badge>
                  <Badge variant="secondary">{doc().status ?? t("architecture.value.unknown")}</Badge>
                </View>
              )}
            </Each>
          </View>
        </If>
      </Card>
    </Scroll>
  );
}

const REFACTOR_RECOMMENDATIONS_COMMAND = "rh arch refactor recommendations";
const REFACTOR_ACTIVE_STATUSES = new Set<string>(["accepted", "acknowledged", "deferred"]);
const REFACTOR_STATUS_BADGE: Readonly<
  Record<(typeof ARCHITECTURE_REFACTOR_STATUS_ORDER)[number], BadgeVariant>
> = {
  accepted: "warning",
  acknowledged: "warning",
  deferred: "secondary",
  resolved: "success",
  rejected: "secondary",
  waived: "secondary",
};

function RefactorDecisionsView(props: {
  readonly value: ArchitectureRefactorDecisionsV1;
  readonly onModule: (id: string) => void;
}) {
  const activeCount = () =>
    props.value.counts.accepted + props.value.counts.acknowledged + props.value.counts.deferred;
  const usedStatuses = () =>
    ARCHITECTURE_REFACTOR_STATUS_ORDER.filter((status) => props.value.counts[status] > 0);
  const showRecommendationsHint = () =>
    !props.value.adopted || props.value.decisions.length === 0 || activeCount() > 0;

  return (
    <View testID="arch-refactor-view" class="gap-3">
      <If when={usedStatuses().length > 0}>
        <View class="flex-row flex-wrap gap-2">
          <Each of={usedStatuses()} key={(s) => s}>
            {(status) => (
              <Badge variant={REFACTOR_STATUS_BADGE[status()]}>
                {`${t(`architecture.refactor.status.${status()}` as OperatorMessageKey)}: ${props.value.counts[status()]}`}
              </Badge>
            )}
          </Each>
        </View>
      </If>

      <If when={showRecommendationsHint()}>
        <CommandLine
          command={REFACTOR_RECOMMENDATIONS_COMMAND}
          copyLabel={t("architecture.refactor.recommendationsCommand")}
        />
      </If>

      <If
        when={props.value.adopted}
        else={<EmptyState title={t("architecture.refactor.unadopted")} />}
      >
        <If
          when={props.value.decisions.length > 0}
          else={<EmptyState title={t("architecture.refactor.empty")} />}
        >
          <View class="gap-2.5">
            <Each of={props.value.decisions} key={(d) => d.recommendation_id}>
              {(item) => {
                const metrics = () => (item().metrics ? Object.entries(item().metrics!) : []);
                return (
                  <Card testID={`arch-refactor-${item().recommendation_id}`} size="sm" class="gap-2">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Badge variant={REFACTOR_STATUS_BADGE[item().status]}>
                        {t(`architecture.refactor.status.${item().status}` as OperatorMessageKey)}
                      </Badge>
                      <Badge variant="secondary">{item().kind ?? item().category}</Badge>
                      <Text class="text-sm font-medium text-strong">{item().subject}</Text>
                      <Text class="font-mono text-xs text-muted-foreground">{item().recommendation_id}</Text>
                    </View>
                    <If when={item().affected_node_ids.length > 0}>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={item().affected_node_ids} key={(n) => n}>
                          {(nodeId) => (
                            <If
                              when={ARCHITECTURE_CAPABILITY_ID.test(nodeId())}
                              else={<Text class="font-mono text-xs text-muted-foreground">{nodeId()}</Text>}
                            >
                              <Button
                                testID={`arch-refactor-node-${nodeId()}`}
                                size="sm"
                                variant="outline"
                                onPress={() => props.onModule(nodeId())}
                              >
                                {nodeId()}
                              </Button>
                            </If>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={metrics().length > 0}>
                      <Text class="font-mono text-xs text-muted-foreground">
                        {metrics().map(([key, metric]) => `${key}=${metric ?? "null"}`).join(" · ")}
                      </Text>
                    </If>
                    <Text class="text-sm text-foreground">{item().reason}</Text>
                    <Text class="text-xs text-muted-foreground">
                      {item().decided_at} · <Text class="font-mono">{item().head_sha.slice(0, 7)}</Text>
                    </Text>
                    <If when={REFACTOR_ACTIVE_STATUSES.has(item().status)}>
                      <CommandLine
                        command={item().cli_verify_command}
                        copyLabel={t("architecture.refactor.verifyCommand")}
                      />
                    </If>
                  </Card>
                );
              }}
            </Each>
          </View>
        </If>
      </If>
    </View>
  );
}

/** The refactor decisions of the decision layer. */
function RefactorDecisionsPanel(props: {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly generation: number;
  readonly initialValue?: ArchitectureRefactorDecisionsV1 | null;
  readonly readConditional?: ArchitectureConditionalReader;
  readonly onModule: (id: string) => void;
}) {
  const read = useArchitectureRead(
    () => props.origin,
    () => refactorArchitecturePath(props.repositoryId),
    decodeArchitectureRefactorDecisions,
    () => props.generation,
    () => props.initialValue,
    props.readConditional,
  );
  return (
    <View class="gap-2">
      <InspectorSectionHeading title={t("architecture.refactor.title")} />
      <ReadStatusBanner read={read()} loadingKey="architecture.refactor.loading" />
      <If when={read().value}>
        {(val) => <RefactorDecisionsView value={val()} onModule={props.onModule} />}
      </If>
    </View>
  );
}

interface SelectionStore {
  readonly repositoryId: string;
  /** `graphKey` of the map that the selections belong to. */
  readonly graph: string | null;
  readonly selections: ArchitectureSelections;
}

export interface ArchitectureWorkspaceProps {
  readonly repositoryId: string | null;
  readonly github: string | null;
  readonly origin: string | null;
  /** The module of the module drawer; `null` shows the views. */
  readonly moduleId: string | null;
  readonly onModule: (id: string | null) => void;
  readonly onOpenDoc?: (path: string) => void;
  readonly refreshGeneration: number;
  readonly initialLayer?: MapLayerId;
  readonly initialMap?: ArchitectureMapV1 | null;
  readonly initialIndex?: ModuleIndexV1 | null;
  readonly initialDetail?: ModuleDetailV1 | null;
  readonly initialRefactor?: ArchitectureRefactorDecisionsV1 | null;
  readonly initialHistory?: Timeline | null;
  readonly readMap?: ArchitectureMapReader;
  readonly readHistory?: HistoryReader;
  readonly readDirection?: DirectionReader;
  readonly readConditional?: ArchitectureConditionalReader;
  readonly initialDocsStatus?: ArchitectureDocsStatusV1 | null;
  readonly readDocsStatus?: ArchitectureDocsStatusReader;
  readonly dispatchDocsRun?: ArchitectureDocsRunDispatcher;
}

export function ArchitectureWorkspace(props: ArchitectureWorkspaceProps) {
  if (props.repositoryId === null) {
    return (
      <View testID="arch-no-repo" class="flex-1 p-6">
        <EmptyState title={t("nav.architecture")} body={t("workspace.loading")} />
      </View>
    );
  }

  const repoId = () => props.repositoryId!;
  const view = signal<ArchitectureView>("map");
  const docsRefresh = signal(0);
  // The entry of the direction board that the map shows.
  const planned = signal<{ readonly repositoryId: string; readonly plan: EntryPlan } | null>(null);
  const plan = () => (planned()?.repositoryId === repoId() ? planned()!.plan : null);
  const effectiveGeneration = () => props.refreshGeneration + docsRefresh();
  // List mode of the module drawer: the module list without an open module.
  const browsing = signal(false);
  const drawerOpen = () => props.moduleId !== null || browsing();
  const closeDrawer = () => {
    browsing.set(false);
    if (props.moduleId !== null) props.onModule(null);
  };
  // An open module ends list mode, so a later route without a module shows the views.
  effect(() => {
    if (props.moduleId !== null) browsing.set(false);
  });
  const selectionStore = signal<SelectionStore>({
    repositoryId: repoId(),
    graph: null,
    selections: {},
  });
  const counts = signal<{
    readonly repositoryId: string;
    readonly value: Partial<Record<ArchitectureView, number>>;
  } | null>(null);
  const mapSummary = signal<ArchitectureMapSummary | null>(null);
  const historySummary = signal<HistorySummary | null>(null);

  effect(() => {
    const id = repoId();
    const cur = selectionStore();
    if (cur.repositoryId !== id) {
      selectionStore.set({ repositoryId: id, graph: null, selections: {} });
    }
  });

  const selections = () => {
    const cur = selectionStore();
    return cur.repositoryId === repoId() ? cur.selections : {};
  };

  const handleSelect = (action: ArchitectureSelect) => {
    selectionStore.update((cur) => ({
      ...cur,
      selections: {
        ...cur.selections,
        [action.view]: { scope: action.scope, id: action.id },
      },
    }));
  };

  const updateCounts = (patch: Partial<Record<ArchitectureView, number>>) => {
    const id = repoId();
    counts.update((cur) => ({
      repositoryId: id,
      value: { ...(cur?.repositoryId === id ? cur.value : {}), ...patch },
    }));
  };

  const rootPath = () => repositoryArchitecturePath(repoId());
  const modulePath = () => (props.moduleId === null ? null : `${rootPath()}/${props.moduleId}`);

  const indexRead = useArchitectureRead(
    () => props.origin,
    () => (drawerOpen() ? rootPath() : null),
    decodeArchitectureModuleIndex,
    () => props.refreshGeneration,
    () => props.initialIndex,
    props.readConditional,
  );
  const detailRead = useArchitectureRead(
    () => props.origin,
    modulePath,
    decodeArchitectureModuleDetail,
    () => props.refreshGeneration,
    () => props.initialDetail,
    props.readConditional,
  );

  const handleMapSummary = (summary: ArchitectureMapSummary | null) => {
    mapSummary.set(summary);
    if (summary !== null) {
      const id = repoId();
      selectionStore.update((cur) =>
        cur.repositoryId === id && cur.graph === summary.graph
          ? cur
          : { repositoryId: id, graph: summary.graph, selections: {} },
      );
      updateCounts({ map: summary.modules });
    }
  };

  const handleHistorySummary = (summary: HistorySummary | null) => {
    historySummary.set(summary);
    if (summary !== null) updateCounts({ history: summary.total });
  };

  const provenanceText = () => {
    if (props.moduleId !== null) {
      const commit = detailRead().value?.commit;
      return commit ? commit.slice(0, 7) : null;
    }
    if (view() === "history") {
      const hs = historySummary();
      return hs ? t("architectureHistory.header", { head: hs.head.slice(0, 7), read: hs.read, total: hs.total }) : null;
    }
    if (view() === "direction") return null;
    const ms = mapSummary();
    if (!ms) return null;
    return [
      ms.commit.slice(0, 7),
      ms.headRef ?? t("architecture.header.detached"),
      t("architecture.header.archctx", { version: ms.archctxVersion }),
      new Date(ms.collectedAt).toLocaleString(),
    ].join(" · ");
  };

  const activeCounts = () => {
    const c = counts();
    return c?.repositoryId === repoId() ? c.value : {};
  };

  const provenance = () => (
    <If when={provenanceText()}>
      {(text) => (
        <Text testID="arch-source-strip" class="flex-1 text-right font-mono text-xs text-muted-foreground line-clamp-1">
          {text()}
        </Text>
      )}
    </If>
  );

  return (
    <View testID="architecture-workspace" class="flex-1 flex-col gap-3 p-4 min-h-0">
      <If
        when={!drawerOpen()}
        else={
          <View class="flex-1 flex-col gap-3 min-h-0">
            <View class="flex-row items-center gap-3">
              <Button
                testID="arch-back-modules"
                size="sm"
                variant="outline"
                onPress={closeDrawer}
              >
                {t("architecture.back")}
              </Button>
              {provenance()}
            </View>
            <View testID="arch-module-drawer" class="flex-1 flex-row gap-3 min-h-0">
              <View class="w-64 shrink-0 flex-col gap-3 min-h-0">
                <ReadStatusBanner read={indexRead()} loadingKey="architecture.loading" />
                <If when={indexRead().value}>
                  {(val) => (
                    <ModuleList
                      index={val()}
                      current={props.moduleId}
                      onModule={(id) => props.onModule(id)}
                    />
                  )}
                </If>
              </View>
              <View class="flex-1 flex-col gap-3 min-w-0 min-h-0">
                <If
                  when={props.moduleId !== null}
                  else={
                    <If when={(indexRead().value?.modules.length ?? 0) > 0}>
                      <EmptyState title={t("architecture.list.pick")} />
                    </If>
                  }
                >
                  <ReadStatusBanner read={detailRead()} loadingKey="architecture.module.loading" />
                </If>
                <If when={props.moduleId === null ? null : detailRead().value}>
                  {(detail) => (
                    <ModulePage
                      detail={detail()}
                      onModule={(id) => props.onModule(id)}
                      onOpenDoc={props.onOpenDoc}
                      sequence={
                        <ArchitectureMap
                          repositoryId={repoId()}
                          origin={props.origin}
                          capability={detail().module.id}
                          read={props.readMap}
                          initialMap={props.initialMap}
                          refreshGeneration={props.refreshGeneration}
                          selections={selections()}
                          select={handleSelect}
                          onModule={(id) => props.onModule(id)}
                          onOpenDoc={props.onOpenDoc}
                          onSummary={handleMapSummary}
                        />
                      }
                    />
                  )}
                </If>
              </View>
            </View>
          </View>
        }
      >
        <View class="flex-1 flex-col gap-3 min-h-0">
          <View class="flex-row items-center gap-3">
            <Tabs value={view()} onValueChange={(next) => view.set(next as ArchitectureView)}>
              <TabsList testID="arch-view-tabs" variant="line" accessibilityLabel={t("architecture.views")}>
                <Each of={ARCHITECTURE_VIEWS} key={(item) => item}>
                  {(item) => {
                    const cnt = () => activeCounts()[item()];
                    const label = () => t(`architecture.view.${item()}` as OperatorMessageKey);
                    return (
                      <TabsTrigger testID={`arch-tab-${item()}`} value={item()}>
                        {cnt() !== undefined ? `${label()} (${cnt()})` : label()}
                      </TabsTrigger>
                    );
                  }}
                </Each>
              </TabsList>
            </Tabs>
            {provenance()}
            {/* The status and the run belong to one repository, so another repository gets a new bar. */}
            <Each of={[repoId()]} key={(id) => id}>
              {(id) => (
                <ArchitectureDocsActionBar
                  repositoryId={id()}
                  origin={props.origin}
                  refreshGeneration={effectiveGeneration()}
                  initialStatus={props.initialDocsStatus}
                  readStatus={props.readDocsStatus}
                  dispatchRun={props.dispatchDocsRun}
                  onOpenDoc={props.onOpenDoc}
                  onCompleted={() => docsRefresh.update((n) => n + 1)}
                />
              )}
            </Each>
          </View>

          <If when={view() === "history"}>
            <ArchitectureHistory
              origin={props.origin}
              path={historyArchitecturePath(repoId())}
              github={props.github}
              read={props.readHistory}
              initialTimeline={props.initialHistory}
              refreshGeneration={effectiveGeneration()}
              selection={selections().history ?? null}
              select={handleSelect}
              onSummary={handleHistorySummary}
            />
          </If>

          <If when={view() === "direction"}>
            <DirectionView
              origin={props.origin}
              repositoryId={repoId()}
              refreshGeneration={props.refreshGeneration}
              read={props.readDirection}
              initialEntry={plan()?.id ?? null}
              onPlan={(next) => {
                handleSelect({ view: "modules", scope: "", id: null });
                planned.set({ repositoryId: repoId(), plan: next });
                view.set("map");
              }}
            />
          </If>

          <If when={view() === "map"}>
            <ArchitectureMap
              repositoryId={repoId()}
              origin={props.origin}
              read={props.readMap}
              initialMap={props.initialMap}
              initialLayer={props.initialLayer}
              refreshGeneration={effectiveGeneration()}
              selections={selections()}
              select={handleSelect}
              onModule={(id) => props.onModule(id)}
              onOpenDoc={props.onOpenDoc}
              onBrowse={() => browsing.set(true)}
              onSummary={handleMapSummary}
              plan={plan()}
              onPlanEnd={() => planned.set(null)}
              onBoard={() => view.set("direction")}
              decisions={() => (
                <RefactorDecisionsPanel
                  origin={props.origin}
                  repositoryId={repoId()}
                  generation={props.refreshGeneration}
                  initialValue={props.initialRefactor}
                  readConditional={props.readConditional}
                  onModule={(id) => props.onModule(id)}
                />
              )}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
