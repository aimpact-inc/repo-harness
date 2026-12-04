import { effect, Scroll, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import type { Json } from "archctx-contracts";
import type {
  ModuleDetailV1,
  ModuleIndexV1,
  ModuleState,
} from "../../contracts/src/core/architecture/module-view";
import type { ModuleReviewPromptV1 } from "../../contracts/src/core/review/module-review-prompt";
import {
  ARCHITECTURE_CAPABILITY_ID,
  ARCHITECTURE_REFACTOR_STATUS_ORDER,
  decodeArchitectureModuleDetail,
  decodeArchitectureModuleIndex,
  decodeArchitectureRefactorDecisions,
  decodeArchitectureReviewPrompt,
  type ArchitectureRefactorDecisionsV1,
} from "../../contracts/src/core/operator/architecture";
import type { ArchitectureMapV1 } from "../../contracts/src/core/operator/architecture-map";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  CopyButton,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhSelect,
  RhSpinner,
  type SemanticTone,
} from "../../ui";
import {
  ArchitectureHistory,
  type HistoryReader,
  type HistorySummary,
  type Timeline,
} from "./ArchitectureHistory";
import {
  ArchitectureMap,
  type ArchitectureBaseMap,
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
  reviewPromptCommand,
  type ArchitectureConditionalReader,
  type ArchitectureMapReader,
} from "./architecture-api";

export type ArchitectureView =
  | "map"
  | "layers"
  | "sequence"
  | "topology"
  | "modules"
  | "history"
  | "refactor";

const ARCHITECTURE_VIEWS: readonly ArchitectureView[] = [
  "map",
  "layers",
  "sequence",
  "topology",
  "modules",
  "history",
  "refactor",
];

const BASE_MAPS: Readonly<
  Record<Exclude<ArchitectureView, "modules" | "history" | "refactor">, ArchitectureBaseMap>
> = {
  map: "modules",
  layers: "layers",
  sequence: "sequence",
  topology: "topology",
};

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
  if (props.read.error !== null) {
    return (
      <RhCard testID="arch-read-error" class="p-3 border-border bg-danger-tint">
        <Text class="text-[12px] text-danger-text">
          {t(
            props.read.value === null ? "architecture.failed" : "architecture.refreshFailed",
            { code: props.read.error },
          )}
        </Text>
      </RhCard>
    );
  }
  if (props.read.value === null) {
    return (
      <View class="flex-row items-center gap-2 p-3">
        <RhSpinner label={t(props.loadingKey)} />
      </View>
    );
  }
  return null;
}

const STATE_TONE: Readonly<Record<string, SemanticTone>> = {
  valid: "ok",
  fresh: "ok",
  present: "ok",
  invalid: "danger",
  stale: "warning",
  pending: "warning",
  unknown: "neutral",
};

function ModuleStates(props: { readonly state: ModuleState }) {
  const kinds = ["model_valid", "generated_summary", "section3"] as const;
  return (
    <View class="flex-row flex-wrap items-center gap-1.5" accessibilityLabel={t("architecture.states")}>
      <Each of={kinds} key={(k) => k}>
        {(kind) => {
          const val = () => props.state[kind()];
          return (
            <RhBadge
              tone={STATE_TONE[val()] ?? "neutral"}
              label={`${t(`architecture.state.${kind()}` as OperatorMessageKey)}: ${t(
                `architecture.value.${val()}` as OperatorMessageKey,
              )}`}
            />
          );
        }}
      </Each>
    </View>
  );
}

function ModuleList(props: {
  readonly index: ModuleIndexV1;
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
      else={<RhEmptyState title={t("architecture.empty")} />}
    >
      <Scroll testID="arch-module-list" class="flex-1" contentClass="gap-4 pb-4">
        <Each of={domainEntries()} key={([domain]) => domain}>
          {(entry) => (
            <RhCard class="p-4 gap-3">
              <View class="flex-row items-center justify-between border-b border-hairline pb-2">
                <Text class="text-[14px] font-semibold text-strong">{entry()[0]}</Text>
                <RhBadge tone="neutral" mono label={String(entry()[1].length)} />
              </View>
              <View class="gap-2">
                <Each of={entry()[1]} key={(m) => m.id}>
                  {(mod) => (
                    <View
                      testID={`arch-module-row-${mod().id}`}
                      class="flex-row flex-wrap items-center justify-between gap-2 rounded border border-hairline bg-recessed px-3 py-2"
                    >
                      <View class="flex-row flex-wrap items-center gap-2 min-w-0">
                        <RhButton
                          testID={`arch-open-module-${mod().id}`}
                          size="sm"
                          variant="outline"
                          label={mod().name}
                          onPress={() => props.onModule(mod().id)}
                        />
                        <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {mod().id}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground">
                          {mod().status} · {t("architecture.components", { count: mod().components })}
                        </Text>
                      </View>
                      <ModuleStates state={mod().state} />
                    </View>
                  )}
                </Each>
              </View>
            </RhCard>
          )}
        </Each>
      </Scroll>
    </If>
  );
}

function ReviewPromptPanel(props: {
  readonly origin: string | null;
  readonly base: string;
  readonly generation: number;
  readonly initialPrompt?: ModuleReviewPromptV1 | null;
  readonly readConditional?: ArchitectureConditionalReader;
}) {
  const shard = signal(1);
  const showText = signal(false);

  const read = useArchitectureRead(
    () => props.origin,
    () => `${props.base}/review-prompt?shard=${shard()}`,
    decodeArchitectureReviewPrompt,
    () => props.generation,
    () => props.initialPrompt,
    props.readConditional,
  );

  return (
    <RhCard testID="arch-review-prompt" class="p-4 gap-2.5">
      <Text class="text-[14px] font-semibold text-strong">{t("architecture.prompt.title")}</Text>
      <Text class="text-[12px] text-muted-foreground">{t("architecture.prompt.boundary")}</Text>
      <ReadStatusBanner read={read()} loadingKey="architecture.prompt.loading" />
      <If when={read().value}>
        {(prompt) => {
          const cmd = () => reviewPromptCommand(prompt());
          const shardItems = (): SelectItem[] =>
            Array.from({ length: prompt().shard.count }, (_, idx) => ({
              value: String(idx + 1),
              title: t("architecture.prompt.shardOf", {
                index: idx + 1,
                count: prompt().shard.count,
              }),
            }));
          return (
            <View class="gap-2">
              <Text class="text-[11px] text-muted-foreground">
                {t("architecture.prompt.digest")}:{" "}
                <Text class="text-foreground" style={{ fontFamily: FONT_MONO }}>
                  {prompt().digest}
                </Text>
              </Text>
              <Text class="text-[12px] text-foreground">
                {t("architecture.prompt.budget")}:{" "}
                {t("architecture.prompt.budgetValue", {
                  used: prompt().budget.used_bytes,
                  cap: prompt().budget.input_cap_bytes,
                })}
              </Text>
              <Text class="text-[12px] text-muted-foreground">
                {t("architecture.prompt.omitted")}:{" "}
                {prompt().budget.omitted_sections.length
                  ? prompt().budget.omitted_sections.join(", ")
                  : t("architecture.prompt.omittedNone")}
              </Text>
              <View class="flex-row items-center gap-2">
                <Text class="text-[12px] text-muted-foreground">{t("architecture.prompt.shard")}</Text>
                <RhSelect
                  testID="arch-prompt-shard"
                  items={shardItems()}
                  value={String(prompt().shard.index)}
                  onChange={(val) => {
                    const next = Number(val);
                    if (Number.isInteger(next) && next >= 1) shard.set(next);
                  }}
                />
              </View>
              <If when={prompt().budget.incomplete}>
                <Text class="text-[11px] text-muted-foreground">
                  {t("architecture.prompt.incomplete", { count: prompt().shard.count })}
                </Text>
              </If>
              <CommandLine command={cmd()} copyLabel={t("architecture.prompt.command")} />
              <View class="flex-row items-center gap-2">
                <RhButton
                  testID="arch-prompt-toggle-text"
                  size="sm"
                  variant="ghost"
                  label={t("architecture.prompt.text", { index: prompt().shard.index })}
                  onPress={() => showText.update((v) => !v)}
                />
                <CopyButton
                  label={t("architecture.prompt.textLabel", { index: prompt().shard.index })}
                  value={prompt().prompt}
                />
              </View>
              <If when={showText()}>
                <Text
                  class="rounded border border-hairline bg-recessed p-2.5 text-[11px] text-foreground"
                  style={{ fontFamily: FONT_MONO }}
                >
                  {prompt().prompt}
                </Text>
              </If>
            </View>
          );
        }}
      </If>
    </RhCard>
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
        {(badge) => <RhBadge tone="neutral" mono label={badge()} />}
      </If>
      <Text class="text-[12px] text-foreground">{label()}</Text>
    </View>
  );
}

function ModulePage(props: {
  readonly origin: string | null;
  readonly detail: ModuleDetailV1;
  readonly base: string;
  readonly generation: number;
  readonly onModule: (id: string) => void;
  readonly initialPrompt?: ModuleReviewPromptV1 | null;
  readonly readConditional?: ArchitectureConditionalReader;
}) {
  const mod = () => props.detail.module;
  const none = t("architecture.none");

  return (
    <Scroll testID="arch-module-page" class="flex-1" contentClass="gap-4 pb-6">
      <RhCard class="p-4 gap-2">
        <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
          {mod().status} · {mod().id}
        </Text>
        <Text class="text-[18px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {mod().name}
        </Text>
        <Text class="text-[13px] text-foreground">{mod().summary}</Text>
        <ModuleStates state={props.detail.state} />
      </RhCard>

      <ModuleGraph graph={props.detail.graph} onSelect={props.onModule} />

      <RhCard class="p-4 gap-2">
        <Text class="text-[14px] font-semibold text-strong">{t("architecture.facts")}</Text>
        <InspectorSectionHeading title={t("architecture.responsibilities")} />
        <If
          when={mod().responsibilities.length > 0}
          else={<Text class="text-[12px] text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each of={mod().responsibilities} key={(r, idx) => `${idx}:${r}`}>
              {(item) => <Text class="text-[12px] text-foreground">• {item()}</Text>}
            </Each>
          </View>
        </If>

        <InspectorSectionHeading title={t("architecture.entrypoints")} />
        <If
          when={(mod().entrypoints?.length ?? 0) > 0}
          else={<Text class="text-[12px] text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each
              of={(mod().entrypoints ?? []).flatMap((entry) =>
                entry.symbols.map((symbol) => ({ entry, symbol })),
              )}
              key={({ entry, symbol }) => `${entry.id}:${symbol.name}`}
            >
              {(row) => (
                <Text class="text-[12px] text-foreground">
                  <Text style={{ fontFamily: FONT_MONO }}>{row().entry.path}</Text> {row().symbol.name}
                  {row().symbol.sinks.map((s) => ` → ${s.path} ${s.symbol}`).join("")}
                </Text>
              )}
            </Each>
          </View>
        </If>

        <InspectorSectionHeading title={t("architecture.verification")} />
        <If
          when={mod().verification.length > 0}
          else={<Text class="text-[12px] text-muted-foreground">{none}</Text>}
        >
          <View class="gap-1">
            <Each of={mod().verification} key={(c) => c}>
              {(command) => <CommandLine command={command()} />}
            </Each>
          </View>
        </If>
      </RhCard>

      <RhCard class="p-4 gap-2">
        <Text class="text-[14px] font-semibold text-strong">{t("architecture.flows")}</Text>
        <If
          when={props.detail.flows.length > 0}
          else={<Text class="text-[12px] text-muted-foreground">{none}</Text>}
        >
          <Each of={props.detail.flows} key={(f) => f.id}>
            {(flow) => (
              <View class="gap-1.5 rounded border border-hairline bg-recessed p-3">
                <Text class="text-[13px] font-semibold text-strong">
                  {flow().name}{" "}
                  <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                    {flow().id}
                  </Text>
                </Text>
                <If
                  when={flow().applicability === "required"}
                  else={
                    <Text class="text-[12px] text-muted-foreground">
                      {t("architecture.flow.notApplicable", {
                        rationale: (flow() as { readonly rationale: string }).rationale,
                      })}
                    </Text>
                  }
                >
                  <View class="gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground">
                      {t("architecture.flow.steps")}
                    </Text>
                    <Each
                      of={(flow() as { readonly steps: readonly Json[] }).steps}
                      key={(_, idx) => `s-${idx}`}
                    >
                      {(step) => <FlowLineRow value={step()} outcome={false} />}
                    </Each>
                    <Text class="text-[11px] font-semibold text-muted-foreground pt-1">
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
              </View>
            )}
          </Each>
        </If>
      </RhCard>

      <RhCard class="p-4 gap-2">
        <Text class="text-[14px] font-semibold text-strong">{t("architecture.section3")}</Text>
        <If
          when={props.detail.section3 !== null}
          else={<Text class="text-[12px] text-muted-foreground">{t("architecture.section3.pending")}</Text>}
        >
          <Text
            class="rounded border border-hairline bg-recessed p-3 text-[12px] text-foreground"
            style={{ fontFamily: FONT_MONO }}
          >
            {props.detail.section3 ?? ""}
          </Text>
        </If>
      </RhCard>

      <RhCard class="p-4 gap-2">
        <Text class="text-[14px] font-semibold text-strong">{t("architecture.docs")}</Text>
        <If
          when={props.detail.linked_docs.length > 0}
          else={<Text class="text-[12px] text-muted-foreground">{t("architecture.docs.none")}</Text>}
        >
          <View class="gap-1.5">
            <Each of={props.detail.linked_docs} key={(d) => d.path}>
              {(doc) => (
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                    {doc().path}
                  </Text>
                  <RhBadge tone="neutral" label={doc().kind} />
                  <RhBadge tone="neutral" label={doc().status ?? t("architecture.value.unknown")} />
                </View>
              )}
            </Each>
          </View>
        </If>
      </RhCard>

      <ReviewPromptPanel
        origin={props.origin}
        base={props.base}
        generation={props.generation}
        initialPrompt={props.initialPrompt}
        readConditional={props.readConditional}
      />
    </Scroll>
  );
}

const REFACTOR_RECOMMENDATIONS_COMMAND = "rh arch refactor recommendations";
const REFACTOR_ACTIVE_STATUSES = new Set<string>(["accepted", "acknowledged", "deferred"]);
const REFACTOR_STATUS_TONE: Readonly<
  Record<(typeof ARCHITECTURE_REFACTOR_STATUS_ORDER)[number], SemanticTone>
> = {
  accepted: "warning",
  acknowledged: "warning",
  deferred: "neutral",
  resolved: "ok",
  rejected: "neutral",
  waived: "neutral",
};

function RefactorDecisionsView(props: {
  readonly value: ArchitectureRefactorDecisionsV1;
  readonly onModule: (id: string) => void;
}) {
  const activeCount = () =>
    props.value.counts.accepted + props.value.counts.acknowledged + props.value.counts.deferred;
  const showRecommendationsHint = () =>
    !props.value.adopted || props.value.decisions.length === 0 || activeCount() > 0;

  return (
    <Scroll testID="arch-refactor-view" class="flex-1" contentClass="gap-3 pb-4">
      <View class="flex-row flex-wrap gap-2">
        <Each of={ARCHITECTURE_REFACTOR_STATUS_ORDER} key={(s) => s}>
          {(status) => (
            <RhBadge
              tone={REFACTOR_STATUS_TONE[status()]}
              label={`${t(`architecture.refactor.status.${status()}` as OperatorMessageKey)}: ${props.value.counts[status()]}`}
            />
          )}
        </Each>
      </View>

      <If when={showRecommendationsHint()}>
        <CommandLine
          command={REFACTOR_RECOMMENDATIONS_COMMAND}
          copyLabel={t("architecture.refactor.recommendationsCommand")}
        />
      </If>

      <If
        when={props.value.adopted}
        else={<RhEmptyState title={t("architecture.refactor.unadopted")} />}
      >
        <If
          when={props.value.decisions.length > 0}
          else={<RhEmptyState title={t("architecture.refactor.empty")} />}
        >
          <View class="gap-2.5">
            <Each of={props.value.decisions} key={(d) => d.recommendation_id}>
              {(item) => {
                const metrics = () => (item().metrics ? Object.entries(item().metrics!) : []);
                return (
                  <RhCard testID={`arch-refactor-${item().recommendation_id}`} class="p-4 gap-2">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <RhBadge
                        tone={REFACTOR_STATUS_TONE[item().status]}
                        label={t(`architecture.refactor.status.${item().status}` as OperatorMessageKey)}
                      />
                      <RhBadge tone="neutral" mono label={item().kind ?? item().category} />
                      <Text class="text-[13px] font-semibold text-strong">{item().subject}</Text>
                      <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                        {item().recommendation_id}
                      </Text>
                    </View>
                    <If when={item().affected_node_ids.length > 0}>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={item().affected_node_ids} key={(n) => n}>
                          {(nodeId) => (
                            <If
                              when={ARCHITECTURE_CAPABILITY_ID.test(nodeId())}
                              else={
                                <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                                  {nodeId()}
                                </Text>
                              }
                            >
                              <RhButton
                                size="sm"
                                variant="outline"
                                label={nodeId()}
                                onPress={() => props.onModule(nodeId())}
                              />
                            </If>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={metrics().length > 0}>
                      <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                        {metrics().map(([key, metric]) => `${key}=${metric ?? "null"}`).join(" · ")}
                      </Text>
                    </If>
                    <Text class="text-[12px] text-foreground">{item().reason}</Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {item().decided_at} ·{" "}
                      <Text style={{ fontFamily: FONT_MONO }}>{item().head_sha.slice(0, 7)}</Text>
                    </Text>
                    <If when={REFACTOR_ACTIVE_STATUSES.has(item().status)}>
                      <CommandLine
                        command={item().cli_verify_command}
                        copyLabel={t("architecture.refactor.verifyCommand")}
                      />
                    </If>
                  </RhCard>
                );
              }}
            </Each>
          </View>
        </If>
      </If>
    </Scroll>
  );
}

interface SelectionStore {
  readonly repositoryId: string;
  readonly commit: string | null;
  readonly selections: ArchitectureSelections;
}

export interface ArchitectureWorkspaceProps {
  readonly repositoryId: string | null;
  readonly github: string | null;
  readonly origin: string | null;
  readonly moduleId: string | null;
  readonly onModule: (id: string | null) => void;
  readonly refreshGeneration: number;
  readonly initialView?: ArchitectureView;
  readonly initialMap?: ArchitectureMapV1 | null;
  readonly initialIndex?: ModuleIndexV1 | null;
  readonly initialDetail?: ModuleDetailV1 | null;
  readonly initialRefactor?: ArchitectureRefactorDecisionsV1 | null;
  readonly initialHistory?: Timeline | null;
  readonly initialPrompt?: ModuleReviewPromptV1 | null;
  readonly readMap?: ArchitectureMapReader;
  readonly readHistory?: HistoryReader;
  readonly readConditional?: ArchitectureConditionalReader;
}

export function ArchitectureWorkspace(props: ArchitectureWorkspaceProps) {
  if (props.repositoryId === null) {
    return (
      <View testID="arch-no-repo" class="flex-1 p-6">
        <RhEmptyState title={t("nav.architecture")} body={t("workspace.loading")} />
      </View>
    );
  }

  const repoId = () => props.repositoryId!;
  const view = signal<ArchitectureView>(props.initialView ?? "map");
  const selectionStore = signal<SelectionStore>({
    repositoryId: repoId(),
    commit: null,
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
      selectionStore.set({ repositoryId: id, commit: null, selections: {} });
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
    () => (props.moduleId === null && view() === "modules" ? rootPath() : null),
    decodeArchitectureModuleIndex,
    () => props.refreshGeneration,
    () => props.initialIndex,
    props.readConditional,
  );
  const refactorRead = useArchitectureRead(
    () => props.origin,
    () => (props.moduleId === null && view() === "refactor" ? refactorArchitecturePath(repoId()) : null),
    decodeArchitectureRefactorDecisions,
    () => props.refreshGeneration,
    () => props.initialRefactor,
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

  effect(() => {
    const val = refactorRead().value;
    if (val !== null) updateCounts({ refactor: val.decisions.length });
  });

  const handleMapSummary = (summary: ArchitectureMapSummary | null) => {
    mapSummary.set(summary);
    if (summary !== null) {
      const id = repoId();
      selectionStore.update((cur) =>
        cur.repositoryId === id && cur.commit === summary.commit
          ? cur
          : { repositoryId: id, commit: summary.commit, selections: {} },
      );
      updateCounts({ map: summary.modules, sequence: summary.flows });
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
    const v = view();
    if (v === "history") {
      const hs = historySummary();
      return hs ? t("architectureHistory.header", { head: hs.head.slice(0, 7), read: hs.read, total: hs.total }) : null;
    }
    if (v === "modules") {
      const c = indexRead().value?.commit;
      return c ? c.slice(0, 7) : null;
    }
    if (v === "refactor") return null;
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

  return (
    <View testID="architecture-workspace" class="flex-1 flex-col gap-3 p-4 min-h-0">
      <If when={provenanceText()}>
        {(text) => (
          <View testID="arch-source-strip" class="flex-row items-center justify-between px-1">
            <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
              {text()}
            </Text>
          </View>
        )}
      </If>

      <If
        when={props.moduleId === null}
        else={
          <View class="flex-1 flex-col gap-3 min-h-0">
            <View class="flex-row items-center">
              <RhButton
                testID="arch-back-modules"
                size="sm"
                variant="outline"
                label={t("architecture.back")}
                onPress={() => props.onModule(null)}
              />
            </View>
            <ReadStatusBanner read={detailRead()} loadingKey="architecture.module.loading" />
            <If when={detailRead().value && modulePath()}>
              <ModulePage
                origin={props.origin}
                detail={detailRead().value!}
                base={modulePath()!}
                generation={props.refreshGeneration}
                onModule={(id) => props.onModule(id)}
                initialPrompt={props.initialPrompt}
                readConditional={props.readConditional}
              />
            </If>
          </View>
        }
      >
        <View class="flex-1 flex-col gap-3 min-h-0">
          {/* 7-Tab Navigation Bar */}
          <View
            testID="arch-view-tabs"
            accessibilityLabel={t("architecture.views")}
            class="flex-row flex-wrap items-center gap-1.5 border-b border-border pb-2"
          >
            <Each of={ARCHITECTURE_VIEWS} key={(item) => item}>
              {(item) => {
                const cnt = () => activeCounts()[item()];
                const label = () => t(`architecture.view.${item()}` as OperatorMessageKey);
                return (
                  <RhButton
                    testID={`arch-tab-${item()}`}
                    size="sm"
                    variant={view() === item() ? "primary" : "ghost"}
                    label={cnt() !== undefined ? `${label()} (${cnt()})` : label()}
                    onPress={() => view.set(item())}
                  />
                );
              }}
            </Each>
          </View>

          {/* Active Tab Content */}
          <If when={view() === "history"}>
            <ArchitectureHistory
              origin={props.origin}
              path={historyArchitecturePath(repoId())}
              github={props.github}
              read={props.readHistory}
              initialTimeline={props.initialHistory}
              refreshGeneration={props.refreshGeneration}
              selection={selections().history ?? null}
              select={handleSelect}
              onSummary={handleHistorySummary}
            />
          </If>

          <If when={view() === "refactor"}>
            <View class="flex-1 flex-col gap-3 min-h-0">
              <ReadStatusBanner read={refactorRead()} loadingKey="architecture.refactor.loading" />
              <If when={refactorRead().value}>
                {(val) => (
                  <RefactorDecisionsView value={val()} onModule={(id) => props.onModule(id)} />
                )}
              </If>
            </View>
          </If>

          <If when={view() === "modules"}>
            <View class="flex-1 flex-col gap-3 min-h-0">
              <ReadStatusBanner read={indexRead()} loadingKey="architecture.loading" />
              <If when={indexRead().value}>
                {(val) => <ModuleList index={val()} onModule={(id) => props.onModule(id)} />}
              </If>
            </View>
          </If>

          <If when={view() !== "history" && view() !== "refactor" && view() !== "modules"}>
            <ArchitectureMap
              repositoryId={repoId()}
              origin={props.origin}
              view={BASE_MAPS[view() as Exclude<ArchitectureView, "modules" | "history" | "refactor">]}
              read={props.readMap}
              initialMap={props.initialMap}
              refreshGeneration={props.refreshGeneration}
              selections={selections()}
              select={handleSelect}
              onModule={(id) => props.onModule(id)}
              onSummary={handleMapSummary}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
