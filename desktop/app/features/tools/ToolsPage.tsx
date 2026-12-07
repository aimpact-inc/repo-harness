import { Clipboard, computed, openUrl, Scroll, signal, Text, View, type JSX } from "nsh";
import { SKILL_TIERS } from "@rh/core/skill-surface/plugin-manifest";
import {
  EXTERNAL_TOOLING_DOC_URL,
  TOOL_CATALOG,
  toolStatus,
  type ToolCatalogEntry,
  type ToolKind,
} from "@rh/core/tools/catalog";
import { operatorLocale, t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
  Separator,
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../ui";

const TOOLING_REPORT_COMMAND = "rh run check-agent-tooling";
const ALL_KINDS: readonly ToolKind[] = ["local_tool", "skill", "cli", "resource"];
type KindFilter = "all" | ToolKind;

/** A label and its value on one row: a record field. */
export function KeyValue(props: { readonly label: string; readonly value: string; readonly mono?: boolean }) {
  return (
    <View class="flex-row items-baseline justify-between gap-4">
      <Text class="text-sm text-muted-foreground">{props.label}</Text>
      <Text class="text-sm text-strong shrink" style={props.mono ? { fontFamily: FONT_MONO } : undefined}>
        {props.value}
      </Text>
    </View>
  );
}

/** A shell command on a `muted` line, `$`-prompted in the mono face, with a button that copies it. */
export function CommandLine(props: { readonly command: string; readonly class?: string }) {
  const status = signal<"idle" | "copied" | "failed">("idle");
  const settle = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), 1800);
  };
  const copy = () => {
    void Clipboard.writeText(props.command).then(
      (res) => settle(res === "failed" ? "failed" : "copied"),
      () => settle("failed"),
    );
  };
  return (
    <Card variant="muted" size="xs" class={`flex-row items-center justify-between gap-2 py-1 pl-3 pr-1 ${props.class ?? ""}`}>
      <Text class="text-xs text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
        $
      </Text>
      <Text class="min-w-0 flex-1 text-xs text-foreground" style={{ fontFamily: FONT_MONO }}>
        {props.command}
      </Text>
      <Button variant="ghost" size="sm" onPress={copy}>
        <Icon name={status() === "copied" ? "check" : "copy"} />
        {status() === "copied" ? t("copy.copied") : status() === "failed" ? t("copy.failed") : t("copy.idle")}
      </Button>
    </Card>
  );
}

/** A link out of the app: opens `href` in the browser; the trailing icon says it leaves the app. */
export function ExternalLink(props: { readonly href: string; readonly label: string; readonly testID?: string }) {
  return (
    <Button
      testID={props.testID}
      variant="link"
      accessibilityLabel={props.label}
      class="h-auto self-start px-0"
      onPress={() => {
        void openUrl(props.href).catch(() => {});
      }}
    >
      {props.label}
      <Icon name="external-link" class="size-3" />
    </Button>
  );
}

function EmptyTier() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="wrench" class="text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{t("tools.skills.emptyTier")}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/** A catalog group's card: its title, the count beside it, then its rows. */
function GroupCard(props: { readonly kind: ToolKind; readonly count: number; readonly children?: JSX.Element }) {
  return (
    <Card size="sm">
      <CardHeader class="flex-row items-center justify-between gap-3">
        <CardTitle>{t(`tools.group.${props.kind}`)}</CardTitle>
        <Badge variant="secondary">{String(props.count)}</Badge>
      </CardHeader>
      <If when={props.count > 0} else={<EmptyTier />}>
        {props.children}
      </If>
    </Card>
  );
}

export interface ToolGroupProps {
  readonly kind: ToolKind;
  readonly onOpen: (id: string) => void;
}

export function ToolGroup(props: ToolGroupProps) {
  const entries = computed(() =>
    TOOL_CATALOG.tools.filter((entry) => entry.kind === props.kind),
  );
  return (
    <GroupCard kind={props.kind} count={entries().length}>
      <ItemGroup>
        <Each of={entries()} key={(tool) => tool.id}>
          {(tool) => (
            <Item size="sm" onPress={() => props.onOpen(tool().id)}>
              <ItemContent class="gap-0.5">
                <ItemTitle>{tool().name}</ItemTitle>
                <Text class="text-xs text-muted-foreground">{t(`tools.category.${tool().category}`)}</Text>
              </ItemContent>
              <ItemActions>
                <Text class="text-xs text-muted-foreground">
                  {tool().license ?? t("tools.licenseUnknown")}
                </Text>
              </ItemActions>
            </Item>
          )}
        </Each>
      </ItemGroup>
    </GroupCard>
  );
}

export interface ToolsPageProps {
  readonly toolId: string | null;
  readonly onOpen: (id: string) => void;
  readonly onClose: () => void;
}

export function ToolsPage(props: ToolsPageProps) {
  const query = signal("");
  const kindFilter = signal<KindFilter>("all");

  const selected = computed(() =>
    props.toolId === null
      ? null
      : (TOOL_CATALOG.tools.find((entry) => entry.id === props.toolId) ?? null),
  );

  const visibleKinds = computed(() =>
    kindFilter() === "all" ? ALL_KINDS : [kindFilter() as ToolKind],
  );

  const matchingTools = (kind: ToolKind): readonly ToolCatalogEntry[] => {
    const q = query().trim().toLowerCase();
    return TOOL_CATALOG.tools.filter((entry) => {
      if (entry.kind !== kind) return false;
      if (!q) return true;
      const summary = entry.summary[operatorLocale()].toLowerCase();
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        entry.category.toLowerCase().includes(q) ||
        entry.tags.some((tag) => tag.toLowerCase().includes(q)) ||
        summary.includes(q)
      );
    });
  };

  const renderRows = (entries: readonly ToolCatalogEntry[]) => (
    <ItemGroup>
      <Each of={entries} key={(tool) => tool.id}>
        {(tool) => (
          <Item size="sm" testID={`tool-row-${tool().id}`} onPress={() => props.onOpen(tool().id)}>
            <ItemContent class="gap-0.5">
              <ItemTitle>{tool().name}</ItemTitle>
              <Text class="text-xs text-muted-foreground">{t(`tools.category.${tool().category}`)}</Text>
            </ItemContent>
            <ItemActions>
              <View class="flex-row items-center gap-1.5">
                <Icon name="minus" class="size-3.5 text-muted-foreground" />
                <Text class="text-sm text-foreground">{t(`tools.status.${toolStatus(tool())}`)}</Text>
              </View>
              <Badge variant="secondary">{tool().license ?? t("tools.licenseUnknown")}</Badge>
            </ItemActions>
          </Item>
        )}
      </Each>
    </ItemGroup>
  );

  return (
    <Scroll testID="tools-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="gap-4">
        <View class="gap-1">
          <Text class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {t("nav.tools")}
          </Text>
          <Text class="text-sm text-muted-foreground">{t("tools.boundary")}</Text>
        </View>
        <Separator />
      </View>

      <View class="gap-2">
        <Text class="text-xs text-muted-foreground">{t("tools.local.statusNote")}</Text>
        <CommandLine command={TOOLING_REPORT_COMMAND} class="max-w-md" />
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-3">
        <Tabs value={kindFilter()} onValueChange={(id) => kindFilter.set(id as KindFilter)}>
          <TabsList>
            <TabsTrigger value="all">
              {t("filter.allRepositories").replace(/repositories|仓库/i, "").trim() || "All"}
            </TabsTrigger>
            <Each of={ALL_KINDS} key={(kind) => kind}>
              {(kind) => <TabsTrigger value={kind()}>{t(`tools.group.${kind()}`)}</TabsTrigger>}
            </Each>
          </TabsList>
        </Tabs>
        <Input
          testID="tools-search"
          value={query()}
          placeholder={t("tools.column.name")}
          accessibilityLabel={t("tools.column.name")}
          onChange={(e) => query.set(e.value)}
          class="w-64"
        />
      </View>

      <Each of={visibleKinds()} key={(kind) => kind}>
        {(kind) => {
          const entries = () => matchingTools(kind());
          return (
            <GroupCard kind={kind()} count={entries().length}>
              <If when={kind() === "skill"} else={renderRows(entries())}>
                <View class="gap-3">
                  {SKILL_TIERS.map((tier) => {
                    const tierEntries = () => entries().filter((item) => item.tier === tier);
                    return (
                      <View class="gap-1.5">
                        <Text class="px-2 text-sm font-semibold text-strong">{t(`skills.tier.${tier}`)}</Text>
                        <If
                          when={tierEntries().length > 0}
                          else={
                            <Text class="px-2 py-1 text-xs text-muted-foreground">
                              {t("tools.skills.emptyTier")}
                            </Text>
                          }
                        >
                          {renderRows(tierEntries())}
                        </If>
                      </View>
                    );
                  })}
                </View>
              </If>
            </GroupCard>
          );
        }}
      </Each>

      <Sheet
        testID="drawer"
        open={selected() !== null}
        accessibilityLabel={selected()?.name ?? ""}
        onOpenChange={(open) => {
          if (!open) props.onClose();
        }}
        class="w-130 max-w-full gap-0"
      >
        <SheetHeader>
          <SheetTitle>{selected()?.name ?? ""}</SheetTitle>
          <If when={selected()}>
            {(tool) => <SheetDescription>{t(`tools.group.${tool().kind}`)}</SheetDescription>}
          </If>
        </SheetHeader>
        <Separator />
        <Scroll class="flex-1" contentClass="gap-4 p-4">
          <If when={selected()}>
            {(tool) => (
              <View class="gap-4">
                <Text class="text-sm text-foreground">{tool().summary[operatorLocale()]}</Text>
                <View class="gap-2">
                  <KeyValue label={t("tools.column.category")} value={t(`tools.category.${tool().category}`)} />
                  <KeyValue label={t("tools.column.license")} value={tool().license ?? t("tools.licenseUnknown")} />
                  <KeyValue label={t("tools.column.status")} value={t(`tools.status.${toolStatus(tool())}`)} />
                  <KeyValue label={t("tools.author")} value={tool().author} />
                  <KeyValue label={t("tools.tags")} value={tool().tags.join(" · ") || t("tools.tags.none")} />
                  <KeyValue label={t("tools.profiles")} value={tool().owner ?? t("tools.profiles.none")} />
                </View>
                <Text class="text-xs text-muted-foreground">
                  {toolStatus(tool()) === "unknown"
                    ? t("tools.reason.unknown")
                    : tool().kind === "resource"
                      ? t("tools.reason.resource")
                      : t("tools.reason.noDetector")}
                </Text>
                <View class="gap-2 pt-1">
                  <ExternalLink href={tool().url} label={t("tools.link.upstream")} />
                  <If when={tool().docs_anchor}>
                    {(anchor) => (
                      <ExternalLink href={`${EXTERNAL_TOOLING_DOC_URL}${anchor()}`} label={t("tools.link.docs")} />
                    )}
                  </If>
                </View>
              </View>
            )}
          </If>
        </Scroll>
      </Sheet>
    </Scroll>
  );
}
