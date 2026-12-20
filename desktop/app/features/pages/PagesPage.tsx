import {
  computed,
  effect,
  Scroll,
  signal,
  Text,
  View,
  type Accessor,
} from "nsh";
import { CodeBlock } from "dev-ui";
import type { ArtifactVersion } from "dev-ui/extended";
import type { OperatorPagesV1, OperatorPageEntryV1 } from "@rh/core/operator/pages-read";
import type { WorkspaceLocation } from "../../api/location";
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

function PageVersionBody(props: {
  readonly storageKey: string;
  readonly content: Accessor<Readonly<Record<string, string>>>;
  readonly error: Accessor<string | null>;
  readonly version: number;
}) {
  const html = () => props.content()[props.storageKey];
  return (
    <View testID={`page-version-${props.version}`} class="gap-2">
      <Text class="text-xs text-muted-foreground">{t("pages.sourceNote")}</Text>
      <If
        when={html()}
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
  const listState = signal<PagesRead<OperatorPagesV1> | null>(null);
  const listLoading = signal(false);
  const contentByKey = signal<Readonly<Record<string, string>>>({});
  const versionError = signal<string | null>(null);
  const versionChoice = signal<{ readonly name: string; readonly index: number } | null>(null);
  const readPages = props.readPages ?? fetchPages;
  const readPageVersion = props.readPageVersion ?? fetchPageVersion;

  effect(() => {
    const origin = props.origin;
    const repositoryId = props.repositoryId;
    const tick = props.refreshTick;
    void tick;
    if (origin === null || repositoryId === null) {
      listLoading.set(false);
      listState.set(null);
      return;
    }
    const controller = new AbortController();
    listLoading.set(true);
    void readPages(origin, repositoryId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      listLoading.set(false);
      listState.set(result);
    });
    return () => {
      controller.abort();
    };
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
    const choice = versionChoice();
    if (choice !== null && choice.name === entry.name && choice.index >= 0 && choice.index < entry.versions.length) {
      return choice.index;
    }
    return entry.versions.length - 1;
  });

  effect(() => {
    const origin = props.origin;
    const repositoryId = props.repositoryId;
    const entry = selectedEntry();
    const index = versionIndex();
    if (origin === null || repositoryId === null || entry === null) {
      versionError.set(null);
      return;
    }
    const version = entry.versions[index];
    if (version === undefined) return;
    const key = `${repositoryId}:${entry.name}:${version.version}`;
    if (contentByKey()[key] !== undefined) {
      versionError.set(null);
      return;
    }
    const controller = new AbortController();
    versionError.set(null);
    void readPageVersion(origin, repositoryId, entry.name, version.version, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.state === "ok") {
        contentByKey.update((current) => ({ ...current, [key]: result.value.html }));
      } else {
        versionError.set(result.reason);
      }
    });
    return () => {
      controller.abort();
    };
  });

  const artifactVersions = computed<readonly ArtifactVersion[]>(() => {
    const entry = selectedEntry();
    const repositoryId = props.repositoryId;
    if (entry === null || repositoryId === null) return [];
    return entry.versions.map((version) => {
      const storageKey = `${repositoryId}:${entry.name}:${version.version}`;
      return {
        id: String(version.version),
        label: t("pages.version", { version: version.version }),
        detail: t("pages.versionDetail", { size: version.size_bytes }),
        summary: version.path,
        content: (
          <PageVersionBody
            storageKey={storageKey}
            content={contentByKey}
            error={versionError}
            version={version.version}
          />
        ),
      };
    });
  });

  const artifactView = computed<ArtifactCardViewState>(() => ({
    versions: artifactVersions(),
    index: versionIndex(),
    onChange: (index: number) => {
      const entry = selectedEntry();
      if (entry !== null && index >= 0 && index < entry.versions.length) {
        versionChoice.set({ name: entry.name, index });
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
