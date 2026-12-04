import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { WorkspaceLocation } from "../../api/location";
import { ageWords } from "../../api/reads";
import type { DocsFileV1, DocsTreeV1 } from "../../contracts/src/core/operator/docs";
import { t, type OperatorMessageKey } from "../../i18n";
import { resolvedColorScheme } from "../../theme/theme";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  RhBadge,
  RhCard,
  RhEmptyState,
  RhSpinner,
  RhStatusDot,
} from "../../ui";
import {
  directoryTree,
  fetchDocsFile,
  fetchDocsTree,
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
  readonly initialFile?: DocsRead<DocsFileV1>;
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
    <RhCard testID="docs-refusal" class="p-4 gap-2">
      <View class="flex-row items-start gap-2.5">
        <RhStatusDot tone={isWaiting() ? "warning" : "danger"} />
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-[13px] text-foreground">
            {t(`docs.reason.${props.read.reason}` as OperatorMessageKey)}
          </Text>
          <If when={props.read.reason === "github_remote_missing" && props.read.detail}>
            {() => {
              const detail = (
                props.read as Extract<DocsRead<unknown>, { readonly reason: "github_remote_missing" }>
              ).detail!;
              return (
                <View class="gap-1">
                  <Text class="text-[12px] text-muted-foreground">
                    {t("docs.remote.expected", { github: detail.github })}
                  </Text>
                  <If
                    when={detail.remote_repositories.length > 0}
                    else={<Text class="text-[12px] text-muted-foreground">{t("docs.remote.none")}</Text>}
                  >
                    <Each of={detail.remote_repositories} key={(r) => r}>
                      {(repo) => (
                        <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {repo()}
                        </Text>
                      )}
                    </Each>
                  </If>
                </View>
              );
            }}
          </If>
          <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
            {props.read.reason}
          </Text>
        </View>
      </View>
    </RhCard>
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
  const dirIndent = () => 8 + props.depth * 14;
  const fileIndent = () => 20 + props.depth * 14;

  return (
    <View class="gap-0.5">
      <Each of={dirs()} key={(d) => d.path}>
        {(child) => {
          const isOpen = () =>
            props.toggled[child().path] ??
            (props.selected?.startsWith(`${child().path}/`) ?? false);
          return (
            <View>
              <Button
                testID={`docs-dir-${child().path}`}
                onPress={() => props.onToggle(child().path, !isOpen())}
                class="flex-row items-center justify-between gap-2 rounded-md py-1.5 pr-2 hover:bg-fill-hover"
                style={{ paddingLeft: dirIndent() }}
              >
                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                  <Text
                    class="text-[11px] text-muted-foreground shrink-0"
                    style={{ fontFamily: FONT_MONO }}
                  >
                    {isOpen() ? "▾" : "▸"}
                  </Text>
                  <Text class="text-[13px] font-medium text-strong truncate">
                    {child().name}
                  </Text>
                </View>
                <Text
                  class="text-[11px] text-muted-foreground shrink-0 tabular-nums"
                  style={{ fontFamily: FONT_MONO }}
                >
                  {String(child().count)}
                </Text>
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
              onPress={() => props.onOpen({ workspace: "docs", module: null, item: path() })}
              class={`rounded-md py-1.5 pr-2 ${
                active() ? "bg-accent text-strong" : "hover:bg-fill-hover text-foreground"
              }`}
              style={{ paddingLeft: fileIndent() }}
            >
              <Text
                class={`text-[13px] truncate ${
                  active() ? "font-medium text-strong" : "text-foreground"
                }`}
              >
                {fileName(path())}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function SourceLines(props: { readonly file: DocsFileV1 }) {
  return (
    <RhCard testID="docs-source" class="w-full p-3 bg-recessed gap-0.5">
      <Each of={props.file.lines} key={(line) => String(line.number)}>
        {(line) => (
          <View class="w-full flex-row items-start gap-3">
            <Text
              class="w-10 text-right text-[12px] text-muted-foreground shrink-0 tabular-nums"
              style={{ fontFamily: FONT_MONO }}
            >
              {String(line().number)}
            </Text>
            <View class="flex-1 min-w-0">
              <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                {line().text.replace(/\r?\n$/u, "")}
              </Text>
            </View>
          </View>
        )}
      </Each>
    </RhCard>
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
    readonly read: DocsRead<DocsFileV1>;
  } | null>(
    props.repositoryId && props.path && props.initialFile
      ? { key: `${props.repositoryId}:${props.path}`, read: props.initialFile }
      : null,
  );
  const toggled = signal<Readonly<Record<string, boolean>>>({});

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
    void fetchDocsTree(o, rid, ctrl.signal).then((read) => {
      if (!ctrl.signal.aborted) treeState.set({ repoId: rid, read });
    });
    return () => ctrl.abort();
  });

  const activeTree = computed<DocsRead<DocsTreeV1> | null>(() => {
    if (props.initialTree) return props.initialTree;
    const cur = treeState();
    return cur && cur.repoId === props.repositoryId ? cur.read : null;
  });

  const treeCommit = computed(() => {
    const tr = activeTree();
    return tr?.state === "ok" ? tr.value.commit : "";
  });

  effect(() => {
    const rid = props.repositoryId;
    const path = props.path;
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

  const activeFile = computed<DocsRead<DocsFileV1> | null>(() => {
    if (props.initialFile) return props.initialFile;
    const rid = props.repositoryId;
    const p = props.path;
    if (!rid || !p) return null;
    const cur = fileState();
    return cur && cur.key === `${rid}:${p}` ? cur.read : null;
  });

  const now = () => Date.now();

  return (
    <View testID="docs-page" class="flex-1 bg-background flex-col">
      <View class="px-6 pt-5 pb-3 border-b border-hairline">
        <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.docs")}
        </Text>
      </View>

      <If
        when={props.repositoryId}
        else={
          <View class="p-6">
            <RhEmptyState icon="docs" title={t("repository.select")} />
          </View>
        }
      >
        <If
          when={activeTree()}
          else={
            <View class="p-6 flex-row items-center gap-2">
              <RhSpinner />
              <Text class="text-[13px] text-muted-foreground">{t("docs.loading")}</Text>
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
                return (
                  <View class="flex-1 flex-row min-h-0">
                    <Scroll
                      class="w-72 border-r border-hairline bg-card shrink-0"
                      contentClass="p-3 gap-2"
                    >
                      <View class="pb-2 border-b border-hairline gap-0.5">
                        <View class="flex-row items-baseline justify-between gap-2">
                          <Text
                            class="text-[13px] font-semibold text-strong"
                            style={{ fontFamily: FONT_MONO }}
                          >
                            docs/
                          </Text>
                          <Text
                            class="text-[11px] text-muted-foreground tabular-nums"
                            style={{ fontFamily: FONT_MONO }}
                          >
                            {t("docs.tree.count", { count: tree().files.length })}
                          </Text>
                        </View>
                        <Text
                          class="text-[11px] text-muted-foreground truncate"
                          style={{ fontFamily: FONT_MONO }}
                        >
                          {`${refName(tree().ref)} @ ${tree().commit.slice(0, 7)}`}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground">
                          {t("docs.tree.read", { age: ageWords(tree().collected_at, now()) })}
                        </Text>
                      </View>

                      <If
                        when={tree().files.length > 0}
                        else={
                          <Text class="py-2 text-[13px] text-muted-foreground">
                            {t("docs.tree.empty")}
                          </Text>
                        }
                      >
                        <DirectoryRows
                          directory={rootDir()}
                          depth={0}
                          selected={props.path}
                          toggled={toggled()}
                          onToggle={(dirPath, isOpen) =>
                            toggled.set({ ...toggled(), [dirPath]: isOpen })
                          }
                          onOpen={props.onOpen}
                        />
                      </If>
                    </Scroll>

                    <Scroll class="flex-1" contentClass="w-full p-6 gap-4 max-w-4xl">
                      <If
                        when={props.path}
                        else={
                          <RhEmptyState icon="docs" title={t("docs.choose")} />
                        }
                      >
                        {(selectedPath) => (
                          <If
                            when={activeFile()}
                            else={
                              <View class="flex-row items-center gap-2">
                                <RhSpinner />
                                <Text class="text-[13px] text-muted-foreground">
                                  {t("docs.file.loading")}
                                </Text>
                              </View>
                            }
                          >
                            {(fileRead) => (
                              <If
                                when={fileRead().state === "ok"}
                                else={
                                  <View class="gap-3">
                                    <Text
                                      class="text-[14px] font-semibold text-strong"
                                      style={{ fontFamily: FONT_MONO }}
                                    >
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
                                        DocsRead<DocsFileV1>,
                                        { readonly state: "ok" }
                                      >
                                    ).value;
                                  return (
                                    <View class="w-full gap-4">
                                      <View class="pb-3 border-b border-hairline gap-1.5">
                                        <Text
                                          class="text-[14px] font-semibold text-strong"
                                          style={{ fontFamily: FONT_MONO }}
                                        >
                                          {file().path}
                                        </Text>
                                        <View class="flex-row flex-wrap items-center gap-2">
                                          <Text
                                            class="text-[12px] text-muted-foreground"
                                            style={{ fontFamily: FONT_MONO }}
                                          >
                                            {`${refName(file().ref)} @ ${file().commit.slice(0, 7)}`}
                                          </Text>
                                          <Text class="text-[12px] text-muted-foreground">·</Text>
                                          <Text
                                            class="text-[12px] text-muted-foreground"
                                            style={{ fontFamily: FONT_MONO }}
                                          >
                                            {file().committed_at.slice(0, 10)}
                                          </Text>
                                          <Text class="text-[12px] text-muted-foreground">·</Text>
                                          <Text
                                            class="text-[12px] text-muted-foreground"
                                            style={{ fontFamily: FONT_MONO }}
                                          >
                                            {t("docs.lines", { count: file().lines.length })}
                                          </Text>
                                          <If when={file().worktree_differs}>
                                            <RhBadge tone="warning" label={t("docs.dirty")} />
                                          </If>
                                        </View>
                                      </View>

                                      <If
                                        when={MARKDOWN.test(file().path)}
                                        else={<SourceLines file={file()} />}
                                      >
                                        <DocsMarkdown
                                          text={file().text}
                                          path={file().path}
                                          origin={props.origin}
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
