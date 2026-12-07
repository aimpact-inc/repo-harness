import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { ageWords, fetchTestsSnapshot, type TestsRead } from "../../api/reads";
import {
  testRunCommand,
  type TestCaseV1,
  type TestFileResultV1,
} from "@rh/core/ci/test-report";
import type { TestsSnapshotV1 } from "@rh/core/operator/tests";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardHeader,
  CardTitle,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Separator,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark, type StatusTone } from "../../components/StatusMark";

type FileRollup =
  | { readonly kind: "passed"; readonly passed: number; readonly skipped: number; readonly duration_ms: number }
  | { readonly kind: "failed"; readonly passed: number; readonly skipped: number; readonly duration_ms: number; readonly failed: readonly TestCaseV1[] }
  | { readonly kind: "skipped"; readonly count: number; readonly duration_ms: number }
  | { readonly kind: "none" };

const ROLLUP_TONE: Readonly<Record<FileRollup["kind"], StatusTone>> = {
  passed: "success",
  failed: "destructive",
  skipped: "warning",
  none: "muted",
};

const STATUS_FILTERS = ["all", "failed", "passed", "skipped", "none"] as const;

const WAITING_REASONS = new Set([
  "tests_pending",
  "registry_unavailable",
  "repository_not_found",
  "default_branch_unknown",
  "no_daily_run",
  "artifacts_missing",
  "artifacts_expired",
]);

interface FileRow {
  readonly file: string;
  readonly capabilities: readonly string[];
  readonly command: string;
  readonly rollup: FileRollup;
}

function fileRollup(file: string, results: ReadonlyMap<string, TestFileResultV1>): FileRollup {
  const entry = results.get(file);
  if (!entry || entry.cases.length === 0) return { kind: "none" };
  const failed = entry.cases.filter((c) => c.result === "failed");
  const skipped = entry.cases.filter((c) => c.result === "skipped").length;
  if (failed.length > 0) {
    return {
      kind: "failed",
      passed: entry.cases.length - failed.length - skipped,
      skipped,
      duration_ms: entry.duration_ms,
      failed,
    };
  }
  return skipped === entry.cases.length
    ? { kind: "skipped", count: skipped, duration_ms: entry.duration_ms }
    : { kind: "passed", passed: entry.cases.length - skipped, skipped, duration_ms: entry.duration_ms };
}

function directoryOf(file: string): string {
  const rest = file.replace(/^tests\//u, "");
  const slash = rest.indexOf("/");
  return slash === -1 ? "tests" : `tests/${rest.slice(0, slash)}`;
}

function buildFileRows(snapshot: TestsSnapshotV1): readonly FileRow[] {
  const projection = snapshot.projection.state === "ok" ? snapshot.projection.files : [];
  const results = snapshot.results.state === "ok" ? snapshot.results.files : [];
  const map = new Map<string, TestFileResultV1>(results.map((row) => [row.file, row]));
  const rows = new Map<string, FileRow>();
  for (const entry of projection) {
    rows.set(entry.file, {
      file: entry.file,
      capabilities: entry.capabilities.map((link) => link.id),
      command: entry.command,
      rollup: fileRollup(entry.file, map),
    });
  }
  for (const entry of results) {
    if (!rows.has(entry.file)) {
      rows.set(entry.file, {
        file: entry.file,
        capabilities: [],
        command: testRunCommand(entry.file),
        rollup: fileRollup(entry.file, map),
      });
    }
  }
  return [...rows.values()].sort((a, b) => a.file.localeCompare(b.file));
}

export interface TestsPageProps {
  readonly repositoryId: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialRead?: TestsRead;
}

type StatusFilter = (typeof STATUS_FILTERS)[number];

export function TestsPage(props: TestsPageProps) {
  const loader = createSnapshotLoader((_sig) =>
    fetchTestsSnapshot(props.origin!, props.repositoryId!, _sig),
  );
  const filter = signal<StatusFilter>("all");
  const expandedFailures = signal<ReadonlySet<string>>(new Set());

  effect(() => {
    const repoId = props.repositoryId;
    const o = props.origin;
    const tick = props.refreshTick;
    if (props.initialRead) return;
    if (o && repoId) {
      void loader.load(`${o}:${repoId}:${tick}`);
    } else {
      loader.reset();
    }
  });

  const read = computed<TestsRead | null>(() => props.initialRead ?? loader.data());
  const okSnapshot = computed<TestsSnapshotV1 | null>(() => {
    const r = read();
    return r?.state === "ok" ? r.snapshot : null;
  });
  const unavailableReason = computed(() => {
    const r = read();
    return r?.state === "unavailable" ? r.reason : null;
  });
  const allRows = computed(() => {
    const snap = okSnapshot();
    return snap ? buildFileRows(snap) : [];
  });
  const counts = computed(() => {
    const res = { passed: 0, failed: 0, skipped: 0, noResult: 0 };
    for (const row of allRows()) {
      if (row.rollup.kind === "passed") res.passed += 1;
      else if (row.rollup.kind === "failed") res.failed += 1;
      else if (row.rollup.kind === "skipped") res.skipped += 1;
      else res.noResult += 1;
    }
    return res;
  });
  const visibleRows = computed(() =>
    filter() === "all" ? allRows() : allRows().filter((row) => row.rollup.kind === filter()),
  );
  const grouped = computed(() => {
    const map = new Map<string, FileRow[]>();
    for (const row of visibleRows()) {
      const dir = directoryOf(row.file);
      const list = map.get(dir) ?? [];
      list.push(row);
      map.set(dir, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  });
  const now = () => Date.now();

  const toggleExpanded = (file: string) => {
    const next = new Set(expandedFailures());
    if (next.has(file)) next.delete(file);
    else next.add(file);
    expandedFailures.set(next);
  };


  const repairIssues = () => {
    const repairs = okSnapshot()?.repairs;
    return repairs?.state === "ok" ? repairs.issues : [];
  };
  const filterLabel = (id: StatusFilter) =>
    id === "all"
      ? `All (${allRows().length})`
      : id === "none"
        ? t("tests.count.noResult", { count: counts().noResult })
        : t(`tests.count.${id}`, { count: counts()[id] });

  return (
    <Scroll testID="tests-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="gap-1">
        <Text role="header" class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.tests")}
        </Text>
        <Text class="text-sm text-muted-foreground">{t("tests.boundary")}</Text>
        <Separator class="mt-3" />
      </View>

      <If
        when={props.repositoryId}
        else={
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon name="flask-conical" class="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{t("repository.select")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        }
      >
        <If
          when={read()}
          else={<Spinner label={t("tests.loading")} />}
        >
          <If when={unavailableReason()}>
            {(reason) => (
              <Card size="sm">
                <View class="flex-row items-center gap-2">
                  <StatusMark tone={WAITING_REASONS.has(reason()) ? "warning" : "destructive"} />
                  <Text class="text-sm text-foreground">
                    {t(`tests.reason.${reason()}`)}
                  </Text>
                </View>
              </Card>
            )}
          </If>

          <If when={okSnapshot()}>
            {(snapshot) => (
              <View class="gap-4">
                <Card size="sm" class="gap-2.5">
                  <View class="flex-row flex-wrap items-center gap-2.5">
                    <Text role="header" class="text-base font-semibold text-strong">
                      {t("tests.run.heading")}
                    </Text>
                    <Badge variant="secondary">{`#${snapshot().run.id}`}</Badge>
                    <Badge variant="secondary">{snapshot().run.head_sha.slice(0, 7)}</Badge>
                    <Badge variant="secondary">{snapshot().run.channel}</Badge>
                    <If when={snapshot().run.conclusion && snapshot().run.conclusion !== "success"}>
                      <Badge variant="warning">{snapshot().run.conclusion!}</Badge>
                    </If>
                    <Text class="text-xs text-muted-foreground">
                      {t("status.observedAgo", { age: ageWords(snapshot().collected_at, now()) })}
                    </Text>
                  </View>

                  <View class="flex-row flex-wrap items-center gap-4 pt-1">
                    <View class="flex-row items-center gap-1.5">
                      <StatusMark tone="success" />
                      <Text class="text-sm text-foreground">
                        {t("tests.count.passed", { count: counts().passed })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <StatusMark tone="destructive" />
                      <Text class="text-sm text-foreground">
                        {t("tests.count.failed", { count: counts().failed })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <StatusMark tone="warning" />
                      <Text class="text-sm text-foreground">
                        {t("tests.count.skipped", { count: counts().skipped })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <StatusMark tone="muted" />
                      <Text class="text-sm text-foreground">
                        {t("tests.count.noResult", { count: counts().noResult })}
                      </Text>
                    </View>
                  </View>
                </Card>

                <If when={repairIssues().length > 0}>
                  <Card size="sm" class="gap-2">
                    <CardHeader>
                      <CardTitle>{t("tests.repairs.heading")}</CardTitle>
                      <CardAction>
                        <Badge variant="warning">{String(repairIssues().length)}</Badge>
                      </CardAction>
                    </CardHeader>
                    <View class="gap-1">
                      <Each of={repairIssues()} key={(issue) => issue.url}>
                        {(issue) => (
                          <ExternalLink href={issue().url} label={`#${issue().number} ${issue().title}`} />
                        )}
                      </Each>
                    </View>
                  </Card>
                </If>

                <Tabs
                  value={filter()}
                  onValueChange={(next) => {
                    const chosen = STATUS_FILTERS.find((id) => id === next);
                    if (chosen) filter.set(chosen);
                  }}
                >
                  <TabsList>
                    <Each of={STATUS_FILTERS} key={(id) => id}>
                      {(id) => <TabsTrigger value={id()}>{filterLabel(id())}</TabsTrigger>}
                    </Each>
                  </TabsList>
                </Tabs>

                <Each of={grouped()} key={([dir]) => dir}>
                  {(group) => (
                    <Card size="sm" class="gap-3">
                      <CardHeader>
                        <CardTitle>{group()[0]}</CardTitle>
                        <CardAction>
                          <Badge variant="secondary">{String(group()[1].length)}</Badge>
                        </CardAction>
                      </CardHeader>
                      <View class="gap-1">
                        <Each of={group()[1]} key={(row) => row.file}>
                          {(row) => (
                            <View class="py-2.5 gap-2">
                              <View class="flex-row flex-wrap items-center justify-between gap-2">
                                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                                  <StatusMark tone={ROLLUP_TONE[row().rollup.kind]} />
                                  <Text class="font-mono text-sm font-medium text-strong">
                                    {row().file}
                                  </Text>
                                </View>
                                <View class="flex-row items-center gap-2 shrink-0">
                                  <If when={row().rollup.kind !== "none"}>
                                    <Text class="font-mono text-xs text-muted-foreground">
                                      {row().rollup.kind !== "none"
                                        ? `${(row().rollup as { duration_ms: number }).duration_ms} ms`
                                        : ""}
                                    </Text>
                                  </If>
                                  <If when={row().rollup.kind === "failed"}>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      expanded={expandedFailures().has(row().file)}
                                      onPress={() => toggleExpanded(row().file)}
                                    >
                                      <Icon name={expandedFailures().has(row().file) ? "chevron-down" : "chevron-right"} />
                                      {expandedFailures().has(row().file) ? "Hide details" : "Details"}
                                    </Button>
                                  </If>
                                </View>
                              </View>

                              <If when={row().capabilities.length > 0}>
                                <View class="flex-row flex-wrap gap-1.5 pl-5">
                                  <Each of={row().capabilities} key={(cap) => cap}>
                                    {(cap) => <Badge variant="outline">{cap()}</Badge>}
                                  </Each>
                                </View>
                              </If>

                              <If when={row().rollup.kind === "failed" && expandedFailures().has(row().file)}>
                                <Card variant="muted" size="xs" class="ml-5 gap-1.5">
                                  <Each
                                    of={
                                      row().rollup.kind === "failed"
                                        ? (row().rollup as Extract<FileRollup, { kind: "failed" }>).failed
                                        : []
                                    }
                                    key={(c) => `${c.suite ?? ""}>${c.name}`}
                                  >
                                    {(tc) => (
                                      <Text class="font-mono text-sm text-danger-text">
                                        {tc().suite ? `${tc().suite} > ${tc().name}` : tc().name}
                                      </Text>
                                    )}
                                  </Each>
                                </Card>
                              </If>

                              <View class="pl-5">
                                <CommandLine command={row().command} />
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </Card>
                  )}
                </Each>
              </View>
            )}
          </If>
        </If>
      </If>
    </Scroll>
  );
}
