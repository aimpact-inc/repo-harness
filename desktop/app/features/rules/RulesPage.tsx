import { computed, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import {
  RULES_LEDGER_ITEM,
  rulesCandidateLocation,
  type WorkspaceLocation,
} from "../../api/location";
import { ageWords } from "../../api/reads";
import type { RuleThemeV1 } from "@rh/core/ci/rule-candidates";
import type { RulesSnapshotV1 } from "@rh/core/operator/rules";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Item,
  ItemContent,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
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
    <Alert
      variant={
        props.read.state === "unavailable" && WAITING_REASONS.has(props.read.reason)
          ? "warning"
          : "destructive"
      }
    >
      <AlertTitle>
        {props.read.state === "unavailable"
          ? t(`rules.reason.${props.read.reason}`)
          : t("rules.refused.unknown", {
              code: props.read.code,
              message: props.read.message,
            })}
      </AlertTitle>
    </Alert>
  );
}

function RulesEmpty(props: { readonly title: string; readonly body?: string; readonly children?: JSX.Element }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="scale" class="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <If when={props.body}>
          {(body) => <EmptyDescription>{body()}</EmptyDescription>}
        </If>
      </EmptyHeader>
      <If when={props.children}>
        <EmptyContent>{props.children}</EmptyContent>
      </If>
    </Empty>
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
      <View class="border-b border-border pb-4 gap-1">
        <Text class="text-xl font-semibold text-foreground" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.rules")}
        </Text>
        <Text class="text-sm text-muted-foreground">{t("rules.boundary")}</Text>
      </View>

      <If
        when={props.repositoryId}
        else={<RulesEmpty title={t("repository.select")} />}
      >
        <If
          when={currentRead()}
          else={<Spinner label={t("rules.loading")} />}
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
                  <Text class="font-mono text-xs text-muted-foreground">
                    {t("rules.source", {
                      path: ledger().path,
                      head: ledger().head.slice(0, 7),
                      age: ageWords(snap().collected_at, now()),
                    })}
                  </Text>

                  <If when={failureBanner()}>
                    {(f) => <RulesFailureCard read={f()} />}
                  </If>

                  <Tabs
                    value={props.segment}
                    onValueChange={(seg) => props.onOpen(SEGMENT_LOCATION[seg as RulesSegment])}
                  >
                    <TabsList accessibilityLabel={t("nav.rules")}>
                      <TabsTrigger value="candidates">
                        {invalid()
                          ? t("rules.segment.candidates")
                          : `${t("rules.segment.candidates")} (${candidates().length})`}
                      </TabsTrigger>
                      <TabsTrigger value="ledger">
                        {invalid()
                          ? t("rules.segment.ledger")
                          : `${t("rules.segment.ledger")} (${themes().length})`}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>

                  <If when={ledger().field_errors.length > 0}>
                    <Alert variant="destructive">
                      <AlertTitle>{t("rules.ledger.invalid.title")}</AlertTitle>
                      <AlertDescription>
                        {t("rules.ledger.invalid.body", { count: ledger().field_errors.length })}
                      </AlertDescription>
                    </Alert>
                  </If>
                  <If
                    when={
                      ledger().field_errors.length === 0 &&
                      ledger().evidence_errors.length > 0
                    }
                  >
                    <View class="gap-2">
                      <Alert variant="warning">
                        <AlertTitle>{t("rules.ledger.evidence.title")}</AlertTitle>
                        <AlertDescription>
                          {t("rules.ledger.evidence.body", {
                            count: ledger().evidence_errors.length,
                          })}
                        </AlertDescription>
                      </Alert>
                      <Button
                        size="xs"
                        variant="ghost"
                        class="self-start"
                        expanded={evidenceOpen()}
                        onPress={() => evidenceOpen.set(!evidenceOpen())}
                      >
                        <Icon name={evidenceOpen() ? "chevron-down" : "chevron-right"} />
                        {t("rules.ledger.evidence.show", {
                          count: ledger().evidence_errors.length,
                        })}
                      </Button>
                      <If when={evidenceOpen()}>
                        <View class="pl-3 gap-1">
                          <Each of={ledger().evidence_errors} key={(e) => e.theme}>
                            {(err) => (
                              <Text class="font-mono text-xs text-muted-foreground">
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
                    <Alert variant="warning">
                      <AlertTitle>{t("rules.ledger.dirty.title")}</AlertTitle>
                      <AlertDescription>{t("rules.ledger.dirty.body")}</AlertDescription>
                    </Alert>
                  </If>

                  <If
                    when={props.segment === "ledger"}
                    else={
                      <If when={!invalid()}>
                        <If
                          when={candidates().length > 0}
                          else={
                            <RulesEmpty title={t("rules.empty.title")} body={t("rules.empty.body")}>
                              <Button
                                size="sm"
                                variant="ghost"
                                onPress={() => props.onOpen(SEGMENT_LOCATION.ledger)}
                              >
                                {t("rules.empty.link")}
                              </Button>
                            </RulesEmpty>
                          }
                        >
                          <View class="gap-2">
                            <Each of={candidates()} key={(th) => th.key}>
                              {(theme) => (
                                <Item
                                  testID={`rules-candidate-${theme().key}`}
                                  variant="outline"
                                  accessibilityLabel={theme().key}
                                  onPress={() =>
                                    props.onOpen(
                                      rulesCandidateLocation(theme().actions[0]!.candidate_id),
                                    )
                                  }
                                >
                                  <ItemContent class="gap-2">
                                    <View class="flex-row flex-wrap items-center justify-between gap-2">
                                      <View class="flex-1 min-w-0">
                                        <Text class="font-mono text-sm font-medium text-foreground">
                                          {theme().key}
                                        </Text>
                                        <Text class="text-xs text-muted-foreground">
                                          {theme().name ?? theme().theme}
                                        </Text>
                                      </View>
                                      <View class="flex-row items-center gap-2 shrink-0">
                                        <Badge variant="secondary">
                                          {t("rules.seen", { count: theme().seen })}
                                        </Badge>
                                        <GovernancePill governance={theme().governance} />
                                      </View>
                                    </View>
                                    <View class="flex-row flex-wrap items-center gap-3">
                                      <Each of={theme().actions} key={(a) => a.candidate_id}>
                                        {(action) => (
                                          <View class="flex-row items-center gap-1.5">
                                            <Text class="text-sm text-foreground">
                                              {t(`rules.action.${action().kind}`)}
                                            </Text>
                                            <ProgressLabel task={action().task} />
                                          </View>
                                        )}
                                      </Each>
                                    </View>
                                  </ItemContent>
                                </Item>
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
                              <Card size="xs">
                                <View class="flex-row flex-wrap items-center justify-between gap-2">
                                  <View class="flex-1 min-w-0">
                                    <Text class="font-mono text-sm font-medium text-foreground">
                                      {theme().key}
                                    </Text>
                                    <Text class="text-xs text-muted-foreground">
                                      {theme().name ?? theme().theme}
                                    </Text>
                                  </View>
                                  <GovernancePill governance={theme().governance} />
                                </View>
                                <View class="flex-row flex-wrap items-center gap-3">
                                  <Text class="text-xs text-muted-foreground">
                                    {t("rules.seen", { count: theme().seen })}
                                  </Text>
                                  <Text class="font-mono text-sm text-foreground">
                                    {theme().enforced_by}
                                  </Text>
                                  <Text class="text-xs text-muted-foreground">
                                    {theme().promoted ?? "—"}
                                  </Text>
                                  <Text class="font-mono text-xs text-muted-foreground">
                                    {theme().lines.map((l) => `L${l}`).join(", ")}
                                  </Text>
                                </View>
                              </Card>
                            )}
                          </Each>
                        </View>
                      }
                    >
                      <View class="gap-2">
                        <Each of={ledger().field_errors} key={(e) => `${e.line}:${e.field}`}>
                          {(err) => (
                            <Card size="xs" class="gap-1">
                              <View class="flex-row items-center gap-2">
                                <Icon name="circle-alert" class="size-3.5 text-danger-text" />
                                <Text class="font-mono text-sm font-medium text-foreground">
                                  {t("rules.ledger.error.line", { line: err().line })}
                                </Text>
                                <If when={err().theme !== ""}>
                                  <Text class="font-mono text-xs text-muted-foreground">
                                    {err().theme}
                                  </Text>
                                </If>
                              </View>
                              <Text class="font-mono text-sm text-foreground">
                                {`${err().field}: ${err().value}`}
                              </Text>
                              <Text class="text-xs text-muted-foreground">
                                {t("rules.ledger.error.fix", { fix: err().fix })}
                              </Text>
                            </Card>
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
