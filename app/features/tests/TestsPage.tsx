import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { ageWords, fetchTestsSnapshot, type TestsRead } from "../../api/reads";
import {
  testRunCommand,
  type TestCaseV1,
  type TestFileResultV1,
} from "../../contracts/src/core/ci/test-report";
import type { TestsSnapshotV1 } from "../../contracts/src/core/operator/tests";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhSectionHeader,
  RhSpinner,
  RhStatusDot,
  RhTabs,
  type SemanticTone,
} from "../../ui";

type FileRollup =
  | { readonly kind: "passed"; readonly passed: number; readonly skipped: number; readonly duration_ms: number }
  | { readonly kind: "failed"; readonly passed: number; readonly skipped: number; readonly duration_ms: number; readonly failed: readonly TestCaseV1[] }
  | { readonly kind: "skipped"; readonly count: number; readonly duration_ms: number }
  | { readonly kind: "none" };

const ROLLUP_TONE: Readonly<Record<FileRollup["kind"], SemanticTone>> = {
  passed: "ok",
  failed: "danger",
  skipped: "warning",
  none: "unknown",
};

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

type StatusFilter = "all" | "failed" | "passed" | "skipped" | "none";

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

  return (
    <Scroll testID="tests-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="gap-1 border-b border-hairline pb-4">
        <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.tests")}
        </Text>
        <Text class="text-[14px] text-muted-foreground">{t("tests.boundary")}</Text>
      </View>

      <If
        when={props.repositoryId}
        else={<RhEmptyState icon="tests" title={t("repository.select")} />}
      >
        <If
          when={read()}
          else={<RhSpinner label={t("tests.loading")} />}
        >
          <If when={unavailableReason()}>
            {(reason) => (
              <RhCard class="gap-2">
                <View class="flex-row items-center gap-2">
                  <RhStatusDot tone={WAITING_REASONS.has(reason()) ? "warning" : "danger"} />
                  <Text class="text-[14px] text-foreground">
                    {t(`tests.reason.${reason()}`)}
                  </Text>
                </View>
              </RhCard>
            )}
          </If>

          <If when={okSnapshot()}>
            {(snapshot) => (
              <View class="gap-4">
                <RhCard class="gap-2.5">
                  <View class="flex-row flex-wrap items-center gap-2.5">
                    <Text class="text-[15px] font-semibold text-strong">
                      {t("tests.run.heading")}
                    </Text>
                    <RhBadge tone="neutral" mono label={`#${snapshot().run.id}`} />
                    <RhBadge tone="neutral" mono label={snapshot().run.head_sha.slice(0, 7)} />
                    <RhBadge tone="neutral" mono label={snapshot().run.channel} />
                    <If when={snapshot().run.conclusion && snapshot().run.conclusion !== "success"}>
                      <RhBadge tone="warning" mono label={snapshot().run.conclusion!} />
                    </If>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("status.observedAgo", { age: ageWords(snapshot().collected_at, now()) })}
                    </Text>
                  </View>

                  <View class="flex-row flex-wrap items-center gap-4 pt-1">
                    <View class="flex-row items-center gap-1.5">
                      <RhStatusDot tone="ok" />
                      <Text class="text-[14px] text-foreground">
                        {t("tests.count.passed", { count: counts().passed })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <RhStatusDot tone="danger" />
                      <Text class="text-[14px] text-foreground">
                        {t("tests.count.failed", { count: counts().failed })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <RhStatusDot tone="warning" />
                      <Text class="text-[14px] text-foreground">
                        {t("tests.count.skipped", { count: counts().skipped })}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <RhStatusDot tone="neutral" />
                      <Text class="text-[14px] text-foreground">
                        {t("tests.count.noResult", { count: counts().noResult })}
                      </Text>
                    </View>
                  </View>
                </RhCard>

                <If when={snapshot().repairs.state === "ok" && (snapshot().repairs as Extract<TestsSnapshotV1["repairs"], { state: "ok" }>).issues.length > 0}>
                  <RhCard class="gap-2">
                    <RhSectionHeader
                      title={t("tests.repairs.heading")}
                      right={
                        <RhBadge
                          tone="warning"
                          mono
                          label={String(
                            snapshot().repairs.state === "ok"
                              ? (snapshot().repairs as Extract<TestsSnapshotV1["repairs"], { state: "ok" }>).issues.length
                              : 0,
                          )}
                        />
                      }
                    />
                    <View class="gap-1">
                      <Each
                        of={
                          snapshot().repairs.state === "ok"
                            ? (snapshot().repairs as Extract<TestsSnapshotV1["repairs"], { state: "ok" }>).issues
                            : []
                        }
                        key={(issue) => issue.url}
                      >
                        {(issue) => (
                          <ExternalLink href={issue().url} label={`#${issue().number} ${issue().title}`} />
                        )}
                      </Each>
                    </View>
                  </RhCard>
                </If>

                <RhTabs
                  items={[
                    { id: "all", label: `All (${allRows().length})` },
                    { id: "failed", label: t("tests.count.failed", { count: counts().failed }) },
                    { id: "passed", label: t("tests.count.passed", { count: counts().passed }) },
                    { id: "skipped", label: t("tests.count.skipped", { count: counts().skipped }) },
                    { id: "none", label: t("tests.count.noResult", { count: counts().noResult }) },
                  ]}
                  selected={filter()}
                  onSelect={(next) => filter.set(next)}
                />

                <Each of={grouped()} key={([dir]) => dir}>
                  {(group) => (
                    <RhCard class="gap-3">
                      <RhSectionHeader
                        title={group()[0]}
                        right={<RhBadge tone="neutral" mono label={String(group()[1].length)} />}
                      />
                      <View class="gap-1">
                        <Each of={group()[1]} key={(row) => row.file}>
                          {(row) => (
                            <View class="py-2.5 gap-2">
                              <View class="flex-row flex-wrap items-center justify-between gap-2">
                                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                                  <RhStatusDot tone={ROLLUP_TONE[row().rollup.kind]} />
                                  <Text
                                    class="text-[14px] font-medium text-strong"
                                    style={{ fontFamily: FONT_MONO }}
                                  >
                                    {row().file}
                                  </Text>
                                </View>
                                <View class="flex-row items-center gap-2 shrink-0">
                                  <If when={row().rollup.kind !== "none"}>
                                    <Text
                                      class="text-[11px] text-muted-foreground"
                                      style={{ fontFamily: FONT_MONO }}
                                    >
                                      {row().rollup.kind !== "none"
                                        ? `${(row().rollup as { duration_ms: number }).duration_ms} ms`
                                        : ""}
                                    </Text>
                                  </If>
                                  <If when={row().rollup.kind === "failed"}>
                                    <RhButton
                                      size="sm"
                                      variant="outline"
                                      label={expandedFailures().has(row().file) ? "Hide details" : "Details"}
                                      onPress={() => toggleExpanded(row().file)}
                                    />
                                  </If>
                                </View>
                              </View>

                              <If when={row().capabilities.length > 0}>
                                <View class="flex-row flex-wrap gap-1.5 pl-4">
                                  <Each of={row().capabilities} key={(cap) => cap}>
                                    {(cap) => <RhBadge tone="neutral" mono label={cap()} />}
                                  </Each>
                                </View>
                              </If>

                              <If when={row().rollup.kind === "failed" && expandedFailures().has(row().file)}>
                                <View class="rounded-md bg-recessed p-2.5 gap-1.5 ml-4">
                                  <Each
                                    of={
                                      row().rollup.kind === "failed"
                                        ? (row().rollup as Extract<FileRollup, { kind: "failed" }>).failed
                                        : []
                                    }
                                    key={(c) => `${c.suite ?? ""}>${c.name}`}
                                  >
                                    {(tc) => (
                                      <Text
                                        class="text-[13px] text-danger-text"
                                        style={{ fontFamily: FONT_MONO }}
                                      >
                                        {tc().suite ? `${tc().suite} > ${tc().name}` : tc().name}
                                      </Text>
                                    )}
                                  </Each>
                                </View>
                              </If>

                              <View class="pl-4">
                                <CommandLine command={row().command} />
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </RhCard>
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
