import { computed, effect, Scroll, signal, Text, View } from "nsh";
import type { WorkspaceLocation } from "../../api/location";
import { ageWords } from "../../api/reads";
import type { DocsFileV2, DocsTreeV1 } from "@rh/core/operator/docs";
import { CodeText } from "../../components/CodeText";
import { t, type OperatorMessageKey } from "../../i18n";
import { resolvedColorScheme } from "../../theme/theme";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Spinner,
} from "../../ui";
import {
  adrDisplayParts,
  directoryTree,
  fetchDocsFile,
  fetchDocsTree,
  isBaselineStale,
  isPinnedIntentDocPath,
  parseIntentOverview,
  partitionIntentDocs,
  resolveActiveDocsPath,
  type DocsDirectory,
  type DocsRead,
} from "./docs-api";
import { DocsMarkdown, type MermaidRenderer } from "./DocsMarkdown";

export interface DocsPageProps {
  readonly repositoryId: string | null;
  readonly path: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly renderMermaid?: MermaidRenderer;
  readonly initialTree?: DocsRead<DocsTreeV1>;
  readonly initialFile?: DocsRead<DocsFileV2>;
}

const byName = (left: string, right: string) => left.localeCompare(right);
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const refName = (ref: string) => ref.replace(/^refs\/(?:remotes|heads)\//u, "");
const MARKDOWN = /\.(?:md|markdown)$/iu;

function DocsRefusal(props: {
  readonly read: Extract<DocsRead<unknown>, { readonly state: "unavailable" }>;
}) {
  const isWaiting = () =>
    props.read.reason === "docs_pending" || props.read.reason === "docs_busy";

  return (
    <Alert testID="docs-refusal" variant={isWaiting() ? "warning" : "destructive"}>
      <AlertDescription>
        <CodeText class="text-sm font-medium text-foreground">
          {t(`docs.reason.${props.read.reason}` as OperatorMessageKey)}
        </CodeText>
        <If when={props.read.reason === "github_remote_missing" && props.read.detail}>
          {() => {
            const detail = (
              props.read as Extract<DocsRead<unknown>, { readonly reason: "github_remote_missing" }>
            ).detail!;
            return (
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">
                  {t("docs.remote.expected", { github: detail.github })}
                </Text>
                <If
                  when={detail.remote_repositories.length > 0}
                  else={<Text class="text-xs text-muted-foreground">{t("docs.remote.none")}</Text>}
                >
                  <Each of={detail.remote_repositories} key={(r) => r}>
                    {(repo) => <Text class="font-mono text-xs text-muted-foreground">{repo()}</Text>}
                  </Each>
                </If>
              </View>
            );
          }}
        </If>
      </AlertDescription>
    </Alert>
  );
}

function DocsEmpty(props: { readonly title: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="book-open" class="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

function DirectoryRows(props: {
  readonly directory: DocsDirectory;
  readonly depth: number;
  readonly selected: string | null;
  readonly toggled: Readonly<Record<string, boolean>>;
  readonly onToggle: (path: string, open: boolean) => void;
  readonly onOpen: (next: WorkspaceLocation) => void;
}) {
  const dirs = computed(() =>
    [...props.directory.directories.values()].sort((a, b) => byName(a.name, b.name)),
  );
  const files = computed(() => [...props.directory.files].sort(byName));
  // A nested level sits one chevron width (14 pt) right of its parent's rows; the root is flush.
  const indent = () => (props.depth === 0 ? 0 : 14);

  return (
    <View class="gap-0.5" style={{ paddingLeft: indent() }}>
      <Each of={dirs()} key={(d) => d.path}>
        {(child) => {
          const isOpen = () =>
            props.toggled[child().path] ??
            (props.selected?.startsWith(`${child().path}/`) ?? false);
          return (
            <View>
              <Button
                testID={`docs-dir-${child().path}`}
                variant="ghost"
                size="sm"
                class="w-full"
                expanded={isOpen()}
                onPress={() => props.onToggle(child().path, !isOpen())}
              >
                <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                    <Icon
                      name={isOpen() ? "chevron-down" : "chevron-right"}
                      class="size-3.5 text-muted-foreground"
                    />
                    <Text class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
                      {child().name}
                    </Text>
                  </View>
                  <Text class="font-mono text-xs text-muted-foreground shrink-0 tabular-nums">
                    {String(child().count)}
                  </Text>
                </View>
              </Button>
              <If when={isOpen()}>
                <DirectoryRows
                  directory={child()}
                  depth={props.depth + 1}
                  selected={props.selected}
                  toggled={props.toggled}
                  onToggle={props.onToggle}
                  onOpen={props.onOpen}
                />
              </If>
            </View>
          );
        }}
      </Each>

      <Each of={files()} key={(p) => p}>
        {(path) => {
          const active = () => path() === props.selected;
          return (
            <Button
              testID={`docs-file-${path()}`}
              variant="ghost"
              size="sm"
              class="w-full"
              selected={active()}
              onPress={() => props.onOpen({ workspace: "docs", module: null, item: path() })}
            >
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <View class="size-3.5 shrink-0" />
                <Text
                  class={`min-w-0 shrink line-clamp-1 text-sm ${
                    active() ? "font-medium text-accent-foreground" : "text-foreground"
                  }`}
                >
                  {fileName(path())}
                </Text>
              </View>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function SourceLines(props: { readonly file: DocsFileV2 }) {
  return (
    <Card testID="docs-source" variant="muted" size="xs" class="w-full gap-0.5">
      <Each of={props.file.lines} key={(line) => String(line.number)}>
        {(line) => (
          <View class="w-full flex-row items-start gap-3">
            <Text class="w-10 text-right font-mono text-xs text-muted-foreground shrink-0 tabular-nums">
              {String(line().number)}
            </Text>
            <View class="flex-1 min-w-0">
              <Text class="font-mono text-sm text-foreground">
                {line().text.replace(/\r?\n$/u, "")}
              </Text>
            </View>
          </View>
        )}
      </Each>
    </Card>
  );
}

export function DocsPage(props: DocsPageProps) {
  const treeState = signal<{ readonly repoId: string; readonly read: DocsRead<DocsTreeV1> } | null>(
    props.repositoryId && props.initialTree
      ? { repoId: props.repositoryId, read: props.initialTree }
      : null,
  );
  const fileState = signal<{
    readonly key: string;
    readonly read: DocsRead<DocsFileV2>;
  } | null>(
    props.repositoryId && props.path && props.initialFile
      ? { key: `${props.repositoryId}:${props.path}`, read: props.initialFile }
      : null,
  );
  const toggled = signal<Readonly<Record<string, boolean>>>({});
  const archiveOpen = signal<boolean | null>(null);

  effect(() => {
    const rid = props.repositoryId;
    const o = props.origin;
    const _tick = props.refreshTick;
    if (props.initialTree) {
      if (rid) treeState.set({ repoId: rid, read: props.initialTree });
      return;
    }
    if (!rid || !o) {
      treeState.set(null);
      return;
    }
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      void fetchDocsTree(o, rid, ctrl.signal).then((read) => {
        if (ctrl.signal.aborted) return;
        treeState.set({ repoId: rid, read });
        if (read.state === "unavailable" && read.reason === "docs_pending") {
          timer = setTimeout(load, 1000);
        }
      });
    };
    load();
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  });

  const activeTree = computed<DocsRead<DocsTreeV1> | null>(() => {
    if (props.initialTree) return props.initialTree;
    const cur = treeState();
    return cur && cur.repoId === props.repositoryId ? cur.read : null;
  });

  const activeTreeValue = computed<DocsTreeV1 | null>(() => {
    const tr = activeTree();
    return tr?.state === "ok" ? tr.value : null;
  });

  const effectivePath = computed<string | null>(() =>
    resolveActiveDocsPath(activeTreeValue(), props.path),
  );

  const treeCommit = computed(() => activeTreeValue()?.commit ?? "");

  effect(() => {
    const rid = props.repositoryId;
    const path = effectivePath();
    const o = props.origin;
    const _commit = treeCommit();
    const _tick = props.refreshTick;
    if (props.initialFile) {
      if (rid && path) fileState.set({ key: `${rid}:${path}`, read: props.initialFile });
      return;
    }
    if (!rid || !path || !o) {
      fileState.set(null);
      return;
    }
    const key = `${rid}:${path}`;
    const ctrl = new AbortController();
    void fetchDocsFile(o, rid, path, ctrl.signal).then((read) => {
      if (!ctrl.signal.aborted) fileState.set({ key, read });
    });
    return () => ctrl.abort();
  });

  const activeFile = computed<DocsRead<DocsFileV2> | null>(() => {
    if (props.initialFile) return props.initialFile;
    const rid = props.repositoryId;
    const p = effectivePath();
    if (!rid || !p) return null;
    const cur = fileState();
    return cur && cur.key === `${rid}:${p}` ? cur.read : null;
  });

  const now = () => Date.now();

  return (
    <View testID="docs-page" class="flex-1 bg-background flex-col">
      <View class="px-6 pt-5 pb-3 border-b border-border">
        <Text class="text-xl font-semibold text-foreground" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.docs")}
        </Text>
      </View>

      <If
        when={props.repositoryId}
        else={
          <View class="p-6">
            <DocsEmpty title={t("repository.select")} />
          </View>
        }
      >
        <If
          when={activeTree()}
          else={
            <View class="p-6">
              <Spinner label={t("docs.loading")} />
            </View>
          }
        >
          {(treeRead) => (
            <If
              when={treeRead().state === "ok"}
              else={
                <View class="p-6">
                  <DocsRefusal
                    read={
                      treeRead() as Extract<DocsRead<unknown>, { readonly state: "unavailable" }>
                    }
                  />
                </View>
              }
            >
              {() => {
                const tree = () =>
                  (treeRead() as Extract<DocsRead<DocsTreeV1>, { readonly state: "ok" }>).value;
                const rootDir = computed(() => directoryTree(tree()));
                const intent = computed(() => partitionIntentDocs(tree()));
                const isArchiveShown = computed(() => {
                  if (!intent().hasIntentCore) return true;
                  const manual = archiveOpen();
                  if (manual !== null) return manual;
                  const sel = effectivePath();
                  return sel !== null && !isPinnedIntentDocPath(sel);
                });
                return (
                  <View class="flex-1 flex-row min-h-0">
                    <Scroll
                      class="w-72 border-r border-border bg-card shrink-0"
                      contentClass="p-3 gap-2"
                    >
                      <View class="pb-2 border-b border-border gap-0.5">
                        <View class="flex-row items-baseline justify-between gap-2">
                          <Text class="text-sm font-medium text-foreground">
                            {intent().hasIntentCore ? t("docs.intent.heading") : "docs/"}
                          </Text>
                          <Text class="font-mono text-xs text-muted-foreground tabular-nums">
                            {t("docs.tree.count", { count: tree().files.length })}
                          </Text>
                        </View>
                        <Text class="line-clamp-1 font-mono text-xs text-muted-foreground">
                          {`${refName(tree().ref)} @ ${tree().commit.slice(0, 7)}`}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {t("docs.tree.read", { age: ageWords(tree().collected_at, now()) })}
                        </Text>
                      </View>

                      <If
                        when={tree().files.length > 0}
                        else={
                          <Text class="py-2 text-sm text-muted-foreground">
                            {t("docs.tree.empty")}
                          </Text>
                        }
                      >
                        <View class="gap-2">
                          <If when={intent().hasIntentCore}>
                            <View testID="docs-intent-list" class="gap-1 pb-2 border-b border-border">
                              <If when={intent().specPath}>
                                {(specPath) => (
                                  <Button
                                    testID={`docs-intent-${specPath()}`}
                                    variant="ghost"
                                    size="sm"
                                    class="w-full"
                                    selected={effectivePath() === specPath()}
                                    onPress={() =>
                                      props.onOpen({
                                        workspace: "docs",
                                        module: null,
                                        item: specPath(),
                                      })
                                    }
                                  >
                                    <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
                                      <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                                        <Icon
                                          name="book-open"
                                          class="size-3.5 text-muted-foreground shrink-0"
                                        />
                                        <Text class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
                                          {t("docs.intent.spec")}
                                        </Text>
                                      </View>
                                      <Text class="font-mono text-xs text-muted-foreground shrink-0">
                                        spec.md
                                      </Text>
                                    </View>
                                  </Button>
                                )}
                              </If>

                              <If when={intent().archimapPath}>
                                {(mapPath) => (
                                  <Button
                                    testID={`docs-intent-${mapPath()}`}
                                    variant="ghost"
                                    size="sm"
                                    class="w-full"
                                    selected={effectivePath() === mapPath()}
                                    onPress={() =>
                                      props.onOpen({
                                        workspace: "docs",
                                        module: null,
                                        item: mapPath(),
                                      })
                                    }
                                  >
                                    <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                                      <Icon
                                        name="network"
                                        class="size-3.5 text-muted-foreground shrink-0"
                                      />
                                      <Text class="min-w-0 shrink line-clamp-1 text-sm text-foreground">
                                        {t("docs.intent.archimap")}
                                      </Text>
                                    </View>
                                  </Button>
                                )}
                              </If>

                              <If when={intent().adrPaths.length > 0}>
                                <View class="pt-1 gap-0.5">
                                  <Text class="px-2 py-0.5 text-xs font-medium text-muted-foreground">
                                    {t("docs.intent.adrs")}
                                  </Text>
                                  <Each of={intent().adrPaths} key={(p) => p}>
                                    {(adrPath) => {
                                      const parts = () => adrDisplayParts(adrPath());
                                      const active = () => effectivePath() === adrPath();
                                      return (
                                        <Button
                                          testID={`docs-intent-${adrPath()}`}
                                          variant="ghost"
                                          size="sm"
                                          class="w-full"
                                          selected={active()}
                                          onPress={() =>
                                            props.onOpen({
                                              workspace: "docs",
                                              module: null,
                                              item: adrPath(),
                                            })
                                          }
                                        >
                                          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                                            <Icon
                                              name="scale"
                                              class="size-3.5 text-muted-foreground shrink-0"
                                            />
                                            <Text class="font-mono text-xs text-muted-foreground shrink-0">
                                              {parts().code}
                                            </Text>
                                            <Text
                                              class={`min-w-0 shrink line-clamp-1 text-sm ${
                                                active()
                                                  ? "font-medium text-accent-foreground"
                                                  : "text-foreground"
                                              }`}
                                            >
                                              {parts().slug || parts().code}
                                            </Text>
                                          </View>
                                        </Button>
                                      );
                                    }}
                                  </Each>
                                </View>
                              </If>
                            </View>
                          </If>

                          <If when={intent().hasIntentCore}>
                            <Button
                              testID="docs-archive-toggle"
                              variant="ghost"
                              size="sm"
                              class="w-full"
                              expanded={isArchiveShown()}
                              onPress={() => archiveOpen.set(!isArchiveShown())}
                            >
                              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                                <Icon
                                  name={isArchiveShown() ? "chevron-down" : "chevron-right"}
                                  class="size-3.5 text-muted-foreground"
                                />
                                <Text class="text-xs font-medium text-muted-foreground">
                                  {t("docs.intent.other", { count: tree().files.length })}
                                </Text>
                              </View>
                            </Button>
                          </If>

                          <If when={isArchiveShown()}>
                            <DirectoryRows
                              directory={rootDir()}
                              depth={0}
                              selected={effectivePath()}
                              toggled={toggled()}
                              onToggle={(dirPath, isOpen) =>
                                toggled.set({ ...toggled(), [dirPath]: isOpen })
                              }
                              onOpen={props.onOpen}
                            />
                          </If>
                        </View>
                      </If>
                    </Scroll>

                    {/* Prose keeps a readable line length in the middle of a wide window; source code uses the full width. */}
                    <Scroll
                      class="flex-1"
                      contentClass={
                        MARKDOWN.test(effectivePath() ?? "") ? "w-full max-w-4xl self-center p-6 gap-4" : "w-full p-6 gap-4"
                      }
                    >
                      <If
                        when={effectivePath()}
                        else={
                          <DocsEmpty title={t("docs.choose")} />
                        }
                      >
                        {(selectedPath) => (
                          <If
                            when={activeFile()}
                            else={
                              <Spinner label={t("docs.file.loading")} />
                            }
                          >
                            {(fileRead) => (
                              <If
                                when={fileRead().state === "ok"}
                                else={
                                  <View class="gap-3">
                                    <Text class="font-mono text-base font-semibold text-foreground">
                                      {selectedPath()}
                                    </Text>
                                    <DocsRefusal
                                      read={
                                        fileRead() as Extract<
                                          DocsRead<unknown>,
                                          { readonly state: "unavailable" }
                                        >
                                      }
                                    />
                                  </View>
                                }
                              >
                                {() => {
                                  const file = () =>
                                    (
                                      fileRead() as Extract<
                                        DocsRead<DocsFileV2>,
                                        { readonly state: "ok" }
                                      >
                                    ).value;
                                  const overview = computed(() =>
                                    parseIntentOverview(file().path, file().text, file().adr),
                                  );
                                  const staleBaseline = computed(() =>
                                    isBaselineStale(
                                      overview().baselineCommit,
                                      file().commit,
                                      overview().baselineDate,
                                      file().committed_at,
                                    ),
                                  );
                                  return (
                                    <View class="w-full gap-4">
                                      <View class="pb-3 border-b border-border gap-2">
                                        <View class="flex-row flex-wrap items-center justify-between gap-2">
                                          <Text class="font-mono text-base font-semibold text-foreground">
                                            {file().path}
                                          </Text>
                                          <If when={overview().isSpec}>
                                            <View class="flex-row items-center gap-2">
                                              <Button
                                                testID="docs-jump-progress"
                                                variant="outline"
                                                size="sm"
                                                onPress={() =>
                                                  props.onOpen({
                                                    workspace: "board",
                                                    module: null,
                                                    item: null,
                                                  })
                                                }
                                              >
                                                <View class="flex-row items-center gap-1.5">
                                                  <Icon name="square-kanban" class="size-3.5" />
                                                  <Text class="text-xs">
                                                    {t("docs.intent.openProgress")}
                                                  </Text>
                                                </View>
                                              </Button>
                                              <Button
                                                testID="docs-jump-architecture"
                                                variant="outline"
                                                size="sm"
                                                onPress={() =>
                                                  props.onOpen({
                                                    workspace: "architecture",
                                                    module: null,
                                                    item: null,
                                                  })
                                                }
                                              >
                                                <View class="flex-row items-center gap-1.5">
                                                  <Icon name="network" class="size-3.5" />
                                                  <Text class="text-xs">
                                                    {t("docs.intent.openArchitecture")}
                                                  </Text>
                                                </View>
                                              </Button>
                                            </View>
                                          </If>
                                        </View>

                                        <View class="flex-row flex-wrap items-center gap-2">
                                          <Text class="font-mono text-xs text-muted-foreground">
                                            {`${refName(file().ref)} @ ${file().commit.slice(0, 7)}`}
                                          </Text>
                                          <Text class="text-xs text-muted-foreground">·</Text>
                                          <Text class="font-mono text-xs text-muted-foreground">
                                            {file().committed_at.slice(0, 10)}
                                          </Text>
                                          <Text class="text-xs text-muted-foreground">·</Text>
                                          <Text class="font-mono text-xs text-muted-foreground">
                                            {t("docs.lines", { count: file().lines.length })}
                                          </Text>
                                          <If when={overview().decidedAt}>
                                            {(date) => (
                                              <Badge variant="outline">
                                                {t("docs.intent.decidedAt", { date: date() })}
                                              </Badge>
                                            )}
                                          </If>
                                          <If when={overview().baselineCommit}>
                                            {(baseSha) => (
                                              <Badge
                                                testID="docs-provenance-badge"
                                                variant={staleBaseline() ? "warning" : "outline"}
                                              >
                                                {t("docs.intent.measuredAt", {
                                                  baseline: baseSha().slice(0, 8),
                                                  head: file().commit.slice(0, 8),
                                                })}
                                              </Badge>
                                            )}
                                          </If>
                                          <If when={file().worktree_differs}>
                                            <Badge variant="warning">{t("docs.dirty")}</Badge>
                                          </If>
                                        </View>

                                        <If when={overview().appliesTo.length > 0}>
                                          <View
                                            testID="docs-adr-applies"
                                            class="flex-row flex-wrap items-center gap-1.5 pt-0.5"
                                          >
                                            <Each of={overview().appliesTo} key={(cap) => cap}>
                                              {(cap) => (
                                                <Button
                                                  testID={`docs-adr-cap-${cap()}`}
                                                  variant="outline"
                                                  size="sm"
                                                  onPress={() =>
                                                    props.onOpen({
                                                      workspace: "architecture",
                                                      module: cap(),
                                                      item: null,
                                                    })
                                                  }
                                                >
                                                  <View class="flex-row items-center gap-1">
                                                    <Icon
                                                      name="network"
                                                      class="size-3 text-muted-foreground"
                                                    />
                                                    <Text class="font-mono text-xs">{cap()}</Text>
                                                  </View>
                                                </Button>
                                              )}
                                            </Each>
                                          </View>
                                        </If>
                                      </View>

                                      <If when={staleBaseline()}>
                                        <Alert testID="docs-baseline-stale" variant="warning">
                                          <AlertTitle>{t("docs.baseline.staleTitle")}</AlertTitle>
                                          <AlertDescription>
                                            <Text class="font-mono text-xs text-muted-foreground">
                                              {t("docs.baseline.staleBody", {
                                                baseline: (overview().baselineCommit ?? "").slice(
                                                  0,
                                                  8,
                                                ),
                                                head: file().commit.slice(0, 8),
                                              })}
                                            </Text>
                                          </AlertDescription>
                                        </Alert>
                                      </If>

                                      <If when={overview().retiredOptions.length > 0}>
                                        <Card
                                          testID="docs-retired-options"
                                          variant="muted"
                                          size="xs"
                                          class="w-full gap-2"
                                        >
                                          <Text class="text-xs font-semibold text-foreground">
                                            {t("docs.intent.retiredHeading", {
                                              count: overview().retiredOptions.length,
                                            })}
                                          </Text>
                                          <Each
                                            of={overview().retiredOptions}
                                            key={(_item, idx) => String(idx)}
                                          >
                                            {(item, idx) => (
                                              <View
                                                class={
                                                  idx() === 0
                                                    ? "gap-0.5"
                                                    : "pt-2 border-t border-border gap-0.5"
                                                }
                                              >
                                                <Text class="text-sm font-medium text-foreground">
                                                  {item().label}
                                                </Text>
                                                <If when={item().reason !== ""}>
                                                  <Text class="text-xs text-muted-foreground">
                                                    {item().reason}
                                                  </Text>
                                                </If>
                                              </View>
                                            )}
                                          </Each>
                                        </Card>
                                      </If>

                                      <If
                                        when={MARKDOWN.test(file().path)}
                                        else={<SourceLines file={file()} />}
                                      >
                                        <DocsMarkdown
                                          text={file().text}
                                          path={file().path}
                                          mode={resolvedColorScheme()}
                                          onOpen={props.onOpen}
                                          renderMermaid={props.renderMermaid}
                                        />
                                      </If>
                                    </View>
                                  );
                                }}
                              </If>
                            )}
                          </If>
                        )}
                      </If>
                    </Scroll>
                  </View>
                );
              }}
            </If>
          )}
        </If>
      </If>
    </View>
  );
}
