import {
  computed,
  resource,
  Scroll,
  signal,
  Text,
  View,
  type Accessor,
} from "nsh";
import { CodeBlock } from "dev-ui";
import type { ArtifactVersion } from "dev-ui/extended";
import type {
  OperatorPageEntryV1,
  OperatorPageVersionV1,
  OperatorPagesV1,
} from "@rh/core/operator/pages-read";
import type { WorkspaceLocation } from "../../api/location";
import { CopyButton } from "../../components/CommandLine";
import { t } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Spinner,
} from "../../ui";
import { CardView, type ArtifactCardViewState } from "../cards/CardView";
import {
  fetchPageVersion,
  fetchPages,
  type PageVersionReader,
  type PagesListReader,
  type PagesRead,
} from "./pages-api";

export interface PagesPageProps {
  readonly origin: string | null;
  readonly repositoryId: string | null;
  readonly item: string | null;
  readonly refreshTick: number;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly readPages?: PagesListReader;
  readonly readPageVersion?: PageVersionReader;
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PageVersionBody(props: {
  readonly content: Accessor<string | undefined>;
  readonly error: Accessor<string | null>;
  readonly source: Accessor<OperatorPageVersionV1["page"]["claude_artifact"]>;
  readonly version: number;
}) {
  return (
    <View testID={`page-version-${props.version}`} class="gap-2">
      <Text class="text-xs text-muted-foreground">{t("pages.sourceNote")}</Text>
      <If when={props.source()}>
        {(source) => (
          <View
            testID={`page-claude-source-${props.version}`}
            class="gap-1 rounded-md border border-border bg-muted p-2"
          >
            <View class="flex-row flex-wrap items-baseline gap-x-3 gap-y-1">
              <Text class="text-xs font-medium text-foreground">{t("pages.claudeSource.title")}</Text>
              <If when={source().version !== undefined}>
                <Text testID={`page-claude-version-${props.version}`} class="text-xs text-muted-foreground">
                  {t("pages.claudeSource.version", { version: String(source().version) })}
                </Text>
              </If>
              <If when={source().audience !== undefined}>
                <Text testID={`page-claude-audience-${props.version}`} class="text-xs text-muted-foreground">
                  {t("pages.claudeSource.audience", { audience: String(source().audience) })}
                </Text>
              </If>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <View selectable class="min-w-0 flex-1">
                <Text
                  testID={`page-claude-url-${props.version}`}
                  class="font-mono text-xs text-foreground"
                >
                  {source().url}
                </Text>
              </View>
              <CopyButton testID={`page-claude-copy-${props.version}`} value={source().url} />
            </View>
          </View>
        )}
      </If>
      <If
        when={props.content()}
        else={
          <If when={props.error()} else={<Spinner />}>
            {(reason) => (
              <Alert variant="destructive">
                <AlertTitle>{t("pages.unavailable.title")}</AlertTitle>
                <AlertDescription>{reason()}</AlertDescription>
              </Alert>
            )}
          </If>
        }
      >
        {(source) => (
          <CodeBlock
            testID={`page-source-${props.version}`}
            code={source()}
            language="html"
          />
        )}
      </If>
    </View>
  );
}

/**
 * Pages workspace: lists stored page versions from the primary checkout through
 * the operator page read route and renders the latest or selected version as
 * the one ArtifactCard schema with the installed dev-ui component.
 */
export function PagesPage(props: PagesPageProps) {
  const versionChoice = signal<{
    readonly source: string;
    readonly name: string;
    readonly version: number;
  } | null>(null);
  const versionCache = new Map<string, PagesRead<OperatorPageVersionV1>>();
  const readPages = props.readPages ?? fetchPages;
  const readPageVersion = props.readPageVersion ?? fetchPageVersion;

  const listRequest = computed(() => {
    const origin = props.origin;
    const repositoryId = props.repositoryId;
    const refreshTick = props.refreshTick;
    if (origin === null || repositoryId === null) return null;
    return {
      key: JSON.stringify([origin, repositoryId]),
      origin,
      repositoryId,
      refreshTick,
    };
  });

  const pagesRead = resource(listRequest, async (request, { signal: abort }) => {
    try {
      const read = await readPages(request.origin, request.repositoryId, abort);
      return { key: request.key, read };
    } catch (error) {
      return {
        key: request.key,
        read: { state: "unavailable" as const, reason: failureReason(error) },
      };
    }
  });

  const listState = computed<PagesRead<OperatorPagesV1> | null>(() => {
    const request = listRequest();
    const loaded = pagesRead();
    if (request === null || loaded === undefined || loaded.key !== request.key) return null;
    return loaded.read;
  });

  const listLoading = computed(() => {
    if (listRequest() === null) return false;
    if (listState() === null) return true;
    const state = pagesRead.state();
    return state === "pending" || state === "refreshing";
  });

  const pageList = computed<readonly OperatorPageEntryV1[]>(() => {
    const state = listState();
    return state !== null && state.state === "ok" ? state.value.pages : [];
  });

  const selectedEntry = computed<OperatorPageEntryV1 | null>(() => {
    const page = pageList();
    if (page.length === 0) return null;
    if (props.item === null) return page[0] ?? null;
    return page.find((entry) => entry.name === props.item) ?? null;
  });

  const versionIndex = computed(() => {
    const entry = selectedEntry();
    if (entry === null) return 0;
    const source = listRequest()?.key ?? null;
    const choice = versionChoice();
    if (choice !== null && choice.source === source && choice.name === entry.name) {
      const chosen = entry.versions.findIndex((version) => version.version === choice.version);
      if (chosen >= 0) return chosen;
    }
    return entry.versions.length - 1;
  });

  const versionRequest = computed(() => {
    const request = listRequest();
    const entry = selectedEntry();
    if (request === null || entry === null) return null;
    const version = entry.versions[versionIndex()];
    if (version === undefined) return null;
    return {
      key: JSON.stringify([request.origin, request.repositoryId, entry.name, version.version]),
      origin: request.origin,
      repositoryId: request.repositoryId,
      name: entry.name,
      version,
    };
  });

  const versionRead = resource(versionRequest, (request, { signal: abort }) => {
    const cached = versionCache.get(request.key);
    if (cached !== undefined) return { key: request.key, read: cached };
    return readPageVersion(
      request.origin,
      request.repositoryId,
      request.name,
      request.version.version,
      abort,
    ).then(
      (read) => {
        if (read.state === "ok") versionCache.set(request.key, read);
        return { key: request.key, read };
      },
      (error: unknown) => ({
        key: request.key,
        read: { state: "unavailable" as const, reason: failureReason(error) },
      }),
    );
  });

  const currentVersion = computed<PagesRead<OperatorPageVersionV1> | null>(() => {
    const request = versionRequest();
    const loaded = versionRead();
    if (request === null || loaded === undefined || loaded.key !== request.key) return null;
    return loaded.read;
  });

  const versionHtml = computed(() => {
    const read = currentVersion();
    return read !== null && read.state === "ok" ? read.value.html : undefined;
  });

  const versionError = computed(() => {
    const read = currentVersion();
    return read !== null && read.state === "unavailable" ? read.reason : null;
  });

  const versionSource = computed(() => {
    const read = currentVersion();
    return read !== null && read.state === "ok" ? read.value.page.claude_artifact : undefined;
  });

  const artifactVersions = computed<readonly ArtifactVersion[]>(() => {
    const entry = selectedEntry();
    if (entry === null) return [];
    return entry.versions.map((version) => ({
      id: String(version.version),
      label: t("pages.version", { version: version.version }),
      detail: t("pages.versionDetail", { size: version.size_bytes }),
      summary: version.path,
      content: (
        <PageVersionBody
          content={versionHtml}
          error={versionError}
          source={versionSource}
          version={version.version}
        />
      ),
    }));
  });

  const artifactView = computed<ArtifactCardViewState>(() => ({
    versions: artifactVersions(),
    index: versionIndex(),
    onChange: (index: number) => {
      const entry = selectedEntry();
      const source = listRequest()?.key ?? null;
      const version = entry?.versions[index];
      if (entry !== null && source !== null && version !== undefined) {
        versionChoice.set({ source, name: entry.name, version: version.version });
      }
    },
  }));

  const openPage = (name: string) => {
    props.onOpen({ workspace: "pages", module: null, item: name });
  };

  return (
    <View testID="pages-page" class="flex-1 min-w-0 flex-row bg-background">
      <View class="w-64 border-r border-border bg-sidebar">
        <Scroll class="flex-1 p-3">
          <View class="gap-3">
            <View class="gap-1 px-2">
              <Text role="header" class="text-lg font-semibold text-strong">{t("pages.title")}</Text>
              <Text class="text-xs text-muted-foreground">{t("pages.subtitle")}</Text>
            </View>
            <If
              when={props.repositoryId !== null}
              else={
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon name="file-text" class="size-5 text-muted-foreground" />
                    </EmptyMedia>
                    <EmptyTitle>{t("pages.empty.title")}</EmptyTitle>
                    <EmptyDescription>{t("pages.noRepository.body")}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              }
            >
              <If
                when={!listLoading() && listState()?.state === "ok"}
                else={
                  <If when={listLoading()} else={
                    <Alert variant="destructive">
                      <AlertTitle>{t("pages.unavailable.title")}</AlertTitle>
                      <AlertDescription>{t("pages.unavailable.body")}</AlertDescription>
                    </Alert>
                  }>
                    <View class="items-center py-4">
                      <Spinner label={t("pages.loading")} />
                    </View>
                  </If>
                }
              >
                <If
                  when={pageList().length > 0}
                  else={
                    <Empty>
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <Icon name="file-text" class="size-5 text-muted-foreground" />
                        </EmptyMedia>
                        <EmptyTitle>{t("pages.empty.title")}</EmptyTitle>
                        <EmptyDescription>{t("pages.empty.body")}</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  }
                >
                  <View accessibilityLabel={t("pages.listLabel")} class="gap-1">
                    <Each of={pageList()} key={(entry) => entry.name}>
                      {(entry) => {
                        const active = () => selectedEntry()?.name === entry().name;
                        return (
                          <Button
                            testID={`page-item-${entry().name}`}
                            variant={active() ? "secondary" : "ghost"}
                            onPress={() => openPage(entry().name)}
                            class="w-full flex-row items-center justify-between gap-2 px-2 py-2"
                          >
                            <Text class="flex-1 text-left text-sm font-medium text-foreground line-clamp-1">
                              {entry().card.title}
                            </Text>
                            <Text class="text-xs tabular-nums text-muted-foreground">
                              {t("pages.versionsCount", { count: entry().versions.length })}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </If>
            </If>
          </View>
        </Scroll>
      </View>

      <View class="flex-1 min-w-0">
        <Scroll class="flex-1 p-5">
          <If
            when={selectedEntry()}
            else={
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Icon name="file-text" class="size-5 text-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle>{t("pages.empty.title")}</EmptyTitle>
                  <EmptyDescription>{t("pages.subtitle")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            }
          >
            {(entry) => (
              <View class="gap-4 max-w-5xl">
                <View class="gap-1">
                  <Text role="header" class="text-xl font-semibold text-strong">{entry().card.title}</Text>
                  <Text class="text-xs text-muted-foreground">{entry().card.path}</Text>
                </View>
                <CardView card={entry().card} artifact={artifactView()} />
              </View>
            )}
          </If>
        </Scroll>
      </View>
    </View>
  );
}
