import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  RULES_LEDGER_ITEM,
  rulesCandidateLocation,
  type WorkspaceLocation,
} from "../../api/location";
import { ageWords } from "../../api/reads";
import type { RuleThemeV1 } from "../../contracts/src/core/ci/rule-candidates";
import type { RulesSnapshotV1 } from "../../contracts/src/core/operator/rules";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhSpinner,
  RhStatusDot,
  RhTabs,
} from "../../ui";
import {
  GovernancePill,
  ProgressLabel,
  RulesCandidateDrawer,
} from "./RulesCandidateDrawer";
import { fetchRulesSnapshot, type RulesRead } from "./rules-api";

export type RulesSegment = "candidates" | "ledger";

const SEGMENT_LOCATION: Readonly<Record<RulesSegment, WorkspaceLocation>> = {
  candidates: { workspace: "rules", module: null, item: null },
  ledger: { workspace: "rules", module: null, item: RULES_LEDGER_ITEM },
};

const WAITING_REASONS = new Set([
  "rules_pending",
  "registry_unavailable",
  "repository_not_found",
]);

function RulesFailureCard(props: {
  readonly read: Exclude<RulesRead, { readonly state: "ok" }>;
}) {
  return (
    <RhCard class="gap-2">
      <View class="flex-row items-center gap-2">
        <RhStatusDot
          tone={
            props.read.state === "unavailable" && WAITING_REASONS.has(props.read.reason)
              ? "warning"
              : "danger"
          }
        />
        <Text class="text-[14px] text-foreground">
          {props.read.state === "unavailable"
            ? t(`rules.reason.${props.read.reason}`)
            : t("rules.refused.unknown", {
                code: props.read.code,
                message: props.read.message,
              })}
        </Text>
      </View>
    </RhCard>
  );
}

export interface RulesPageProps {
  readonly repositoryId: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly segment: RulesSegment;
  readonly candidateId: string | null;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly initialRead?: RulesRead;
}

export function RulesPage(props: RulesPageProps) {
  const latestRead = signal<{
    readonly repoId: string;
    readonly read: RulesRead;
  } | null>(
    props.repositoryId && props.initialRead
      ? { repoId: props.repositoryId, read: props.initialRead }
      : null,
  );
  const kept = signal<{
    readonly repoId: string;
    readonly snapshot: RulesSnapshotV1;
  } | null>(
    props.repositoryId && props.initialRead?.state === "ok"
      ? { repoId: props.repositoryId, snapshot: props.initialRead.snapshot }
      : null,
  );
  const evidenceOpen = signal(false);

  effect(() => {
    const rid = props.repositoryId;
    const o = props.origin;
    const _tick = props.refreshTick;
    if (props.initialRead) return;
    if (!rid || !o) {
      latestRead.set(null);
      return;
    }
    const ctrl = new AbortController();
    void fetchRulesSnapshot(o, rid, ctrl.signal).then((res) => {
      if (ctrl.signal.aborted) return;
      latestRead.set({ repoId: rid, read: res });
      if (res.state === "ok") {
        kept.set({ repoId: rid, snapshot: res.snapshot });
      }
    });
    return () => ctrl.abort();
  });

  const currentRead = computed<RulesRead | null>(() => {
    if (props.initialRead) return props.initialRead;
    const cur = latestRead();
    return cur && cur.repoId === props.repositoryId ? cur.read : null;
  });

  const activeSnapshot = computed<RulesSnapshotV1 | null>(() => {
    const r = currentRead();
    if (r?.state === "ok") return r.snapshot;
    const k = kept();
    return r !== null && k?.repoId === props.repositoryId ? k.snapshot : null;
  });

  const failureBanner = computed<Exclude<RulesRead, { readonly state: "ok" }> | null>(() => {
    const r = currentRead();
    return r && r.state !== "ok" ? r : null;
  });

  const now = () => Date.now();

  return (
    <Scroll testID="rules-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="border-b border-hairline pb-4 gap-1">
        <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.rules")}
        </Text>
        <Text class="text-[14px] text-muted-foreground">{t("rules.boundary")}</Text>
      </View>

      <If
        when={props.repositoryId}
        else={<RhEmptyState icon="rules" title={t("repository.select")} />}
      >
        <If
          when={currentRead()}
          else={<RhSpinner label={t("rules.loading")} />}
        >
          <If
            when={activeSnapshot()}
            else={
              <If when={failureBanner()}>
                {(f) => <RulesFailureCard read={f()} />}
              </If>
            }
          >
            {(snap) => {
              const ledger = () => snap().status.ledger;
              const themes = () => snap().status.themes;
              const invalid = () => ledger().field_errors.length > 0;
              const candidates = () => themes().filter((th) => th.actions.length > 0);

              return (
                <View class="gap-4">
                  <Text
                    class="text-[12px] text-muted-foreground"
                    style={{ fontFamily: FONT_MONO }}
                  >
                    {t("rules.source", {
                      path: ledger().path,
                      head: ledger().head.slice(0, 7),
                      age: ageWords(snap().collected_at, now()),
                    })}
                  </Text>

                  <If when={failureBanner()}>
                    {(f) => <RulesFailureCard read={f()} />}
                  </If>

                  <RhTabs<RulesSegment>
                    items={[
                      {
                        id: "candidates",
                        label: invalid()
                          ? t("rules.segment.candidates")
                          : `${t("rules.segment.candidates")} (${candidates().length})`,
                      },
                      {
                        id: "ledger",
                        label: invalid()
                          ? t("rules.segment.ledger")
                          : `${t("rules.segment.ledger")} (${themes().length})`,
                      },
                    ]}
                    selected={props.segment}
                    onSelect={(seg) => props.onOpen(SEGMENT_LOCATION[seg])}
                  />

                  <If when={ledger().field_errors.length > 0}>
                    <RhErrorBanner
                      title={t("rules.ledger.invalid.title")}
                      detail={t("rules.ledger.invalid.body", {
                        count: ledger().field_errors.length,
                      })}
                    />
                  </If>
                  <If
                    when={
                      ledger().field_errors.length === 0 &&
                      ledger().evidence_errors.length > 0
                    }
                  >
                    <View class="gap-2">
                      <RhErrorBanner
                        tone="warning"
                        title={t("rules.ledger.evidence.title")}
                        detail={t("rules.ledger.evidence.body", {
                          count: ledger().evidence_errors.length,
                        })}
                      />
                      <RhButton
                        size="sm"
                        variant="ghost"
                        class="self-start px-0 h-6"
                        label={`${evidenceOpen() ? "▾" : "▸"} ${t("rules.ledger.evidence.show", {
                          count: ledger().evidence_errors.length,
                        })}`}
                        onPress={() => evidenceOpen.set(!evidenceOpen())}
                      />
                      <If when={evidenceOpen()}>
                        <View class="pl-3 gap-1">
                          <Each of={ledger().evidence_errors} key={(e) => e.theme}>
                            {(err) => (
                              <Text
                                class="text-[12px] text-muted-foreground"
                                style={{ fontFamily: FONT_MONO }}
                              >
                                {`${err().theme} · ${t("rules.ledger.error.trigger", {
                                  trigger: err().trigger,
                                })}`}
                              </Text>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>
                  <If
                    when={
                      ledger().field_errors.length === 0 &&
                      ledger().evidence_errors.length === 0 &&
                      ledger().dirty
                    }
                  >
                    <RhErrorBanner
                      tone="warning"
                      title={t("rules.ledger.dirty.title")}
                      detail={t("rules.ledger.dirty.body")}
                    />
                  </If>

                  <If
                    when={props.segment === "ledger"}
                    else={
                      <If when={!invalid()}>
                        <If
                          when={candidates().length > 0}
                          else={
                            <View class="gap-2">
                              <RhEmptyState
                                icon="rules"
                                title={t("rules.empty.title")}
                                body={t("rules.empty.body")}
                              />
                              <RhButton
                                size="sm"
                                variant="ghost"
                                class="self-center"
                                label={t("rules.empty.link")}
                                onPress={() => props.onOpen(SEGMENT_LOCATION.ledger)}
                              />
                            </View>
                          }
                        >
                          <View class="gap-2">
                            <Each of={candidates()} key={(th) => th.key}>
                              {(theme) => (
                                <Button
                                  testID={`rules-candidate-${theme().key}`}
                                  onPress={() =>
                                    props.onOpen(
                                      rulesCandidateLocation(theme().actions[0]!.candidate_id),
                                    )
                                  }
                                  class="rounded-lg border border-border bg-card p-3.5 hover:border-primary gap-2"
                                >
                                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                                    <View class="flex-1 min-w-0">
                                      <Text
                                        class="text-[14px] font-medium text-strong"
                                        style={{ fontFamily: FONT_MONO }}
                                      >
                                        {theme().key}
                                      </Text>
                                      <Text class="text-[12px] text-muted-foreground">
                                        {theme().name ?? theme().theme}
                                      </Text>
                                    </View>
                                    <View class="flex-row items-center gap-2 shrink-0">
                                      <RhBadge
                                        tone="neutral"
                                        mono
                                        label={t("rules.seen", { count: theme().seen })}
                                      />
                                      <GovernancePill governance={theme().governance} />
                                    </View>
                                  </View>
                                  <View class="flex-row flex-wrap items-center gap-3">
                                    <Each of={theme().actions} key={(a) => a.candidate_id}>
                                      {(action) => (
                                        <View class="flex-row items-center gap-1.5">
                                          <Text class="text-[13px] text-foreground">
                                            {t(`rules.action.${action().kind}`)}
                                          </Text>
                                          <ProgressLabel task={action().task} />
                                        </View>
                                      )}
                                    </Each>
                                  </View>
                                </Button>
                              )}
                            </Each>
                          </View>
                        </If>
                      </If>
                    }
                  >
                    <If
                      when={invalid()}
                      else={
                        <View class="gap-2">
                          <Each of={themes()} key={(th: RuleThemeV1) => th.key}>
                            {(theme) => (
                              <RhCard class="p-3.5 gap-1.5">
                                <View class="flex-row flex-wrap items-center justify-between gap-2">
                                  <View class="flex-1 min-w-0">
                                    <Text
                                      class="text-[14px] font-medium text-strong"
                                      style={{ fontFamily: FONT_MONO }}
                                    >
                                      {theme().key}
                                    </Text>
                                    <Text class="text-[12px] text-muted-foreground">
                                      {theme().name ?? theme().theme}
                                    </Text>
                                  </View>
                                  <GovernancePill governance={theme().governance} />
                                </View>
                                <View class="flex-row flex-wrap items-center gap-3">
                                  <Text class="text-[12px] text-muted-foreground">
                                    {t("rules.seen", { count: theme().seen })}
                                  </Text>
                                  <Text
                                    class="text-[13px] text-foreground"
                                    style={{ fontFamily: FONT_MONO }}
                                  >
                                    {theme().enforced_by}
                                  </Text>
                                  <Text class="text-[12px] text-muted-foreground">
                                    {theme().promoted ?? "—"}
                                  </Text>
                                  <Text
                                    class="text-[12px] text-muted-foreground"
                                    style={{ fontFamily: FONT_MONO }}
                                  >
                                    {theme().lines.map((l) => `L${l}`).join(", ")}
                                  </Text>
                                </View>
                              </RhCard>
                            )}
                          </Each>
                        </View>
                      }
                    >
                      <View class="gap-2">
                        <Each of={ledger().field_errors} key={(e) => `${e.line}:${e.field}`}>
                          {(err) => (
                            <RhCard class="p-3.5 gap-1">
                              <View class="flex-row items-center gap-2">
                                <RhStatusDot tone="danger" />
                                <Text
                                  class="text-[14px] font-medium text-strong"
                                  style={{ fontFamily: FONT_MONO }}
                                >
                                  {t("rules.ledger.error.line", { line: err().line })}
                                </Text>
                                <If when={err().theme !== ""}>
                                  <Text
                                    class="text-[12px] text-muted-foreground"
                                    style={{ fontFamily: FONT_MONO }}
                                  >
                                    {err().theme}
                                  </Text>
                                </If>
                              </View>
                              <Text
                                class="text-[13px] text-foreground"
                                style={{ fontFamily: FONT_MONO }}
                              >
                                {`${err().field}: ${err().value}`}
                              </Text>
                              <Text class="text-[12px] text-muted-foreground">
                                {t("rules.ledger.error.fix", { fix: err().fix })}
                              </Text>
                            </RhCard>
                          )}
                        </Each>
                      </View>
                    </If>
                  </If>

                  <RulesCandidateDrawer
                    snapshot={snap()}
                    candidateId={props.candidateId}
                    onSelect={(id) => props.onOpen(rulesCandidateLocation(id))}
                    onClose={() => props.onOpen(SEGMENT_LOCATION.candidates)}
                  />
                </View>
              );
            }}
          </If>
        </If>
      </If>
    </Scroll>
  );
}
