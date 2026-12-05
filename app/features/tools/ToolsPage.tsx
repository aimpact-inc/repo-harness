import { computed, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { SKILL_TIERS } from "../../contracts/src/core/skill-surface/plugin-manifest";
import {
  EXTERNAL_TOOLING_DOC_URL,
  TOOL_CATALOG,
  toolStatus,
  type ToolCatalogEntry,
  type ToolKind,
} from "../../contracts/src/core/tools/catalog";
import { operatorLocale, t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhCard,
  RhDrawer,
  RhEmptyState,
  RhInput,
  RhKeyValue,
  RhSectionHeader,
  RhStatusDot,
  RhTabs,
} from "../../ui";

const TOOLING_REPORT_COMMAND = "rh run check-agent-tooling";
const ALL_KINDS: readonly ToolKind[] = ["local_tool", "skill", "cli", "resource"];
type KindFilter = "all" | ToolKind;

export interface ToolGroupProps {
  readonly kind: ToolKind;
  readonly onOpen: (id: string) => void;
}

export function ToolGroup(props: ToolGroupProps) {
  const entries = computed(() =>
    TOOL_CATALOG.tools.filter((entry) => entry.kind === props.kind),
  );
  return (
    <RhCard class="gap-3">
      <RhSectionHeader
        title={t(`tools.group.${props.kind}`)}
        right={<RhBadge tone="neutral" mono label={String(entries().length)} />}
      />
      <If
        when={entries().length > 0}
        else={<RhEmptyState icon="tools" title={t("tools.skills.emptyTier")} />}
      >
        <View class="gap-1">
          <Each of={entries()} key={(tool) => tool.id}>
            {(tool) => (
              <Button
                onPress={() => props.onOpen(tool().id)}
                class="flex-row items-center justify-between gap-4 px-3 py-2 hover:bg-fill-hover rounded-sm"
              >
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[14px] font-medium text-strong">{tool().name}</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {t(`tools.category.${tool().category}`)}
                  </Text>
                </View>
                <Text class="text-[12px] text-muted-foreground shrink-0">
                  {tool().license ?? t("tools.licenseUnknown")}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </RhCard>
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
    <View class="gap-1">
      <Each of={entries} key={(tool) => tool.id}>
        {(tool) => (
          <Button
            testID={`tool-row-${tool().id}`}
            onPress={() => props.onOpen(tool().id)}
            class="flex-row items-center justify-between gap-4 px-3 py-2.5 hover:bg-fill-hover rounded-sm"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-[14px] font-medium text-strong">{tool().name}</Text>
              <Text class="text-[11px] text-muted-foreground">
                {t(`tools.category.${tool().category}`)}
              </Text>
            </View>
            <View class="flex-row items-center gap-3 shrink-0">
              <View class="flex-row items-center gap-1.5">
                <RhStatusDot tone="unknown" />
                <Text class="text-[13px] text-foreground">
                  {t(`tools.status.${toolStatus(tool())}`)}
                </Text>
              </View>
              <RhBadge
                tone="neutral"
                label={tool().license ?? t("tools.licenseUnknown")}
              />
            </View>
          </Button>
        )}
      </Each>
    </View>
  );

  return (
    <Scroll testID="tools-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="gap-1 border-b border-hairline pb-4">
        <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.tools")}
        </Text>
        <Text class="text-[14px] text-muted-foreground">{t("tools.boundary")}</Text>
      </View>

      <View class="gap-2">
        <Text class="text-[12px] text-muted-foreground">{t("tools.local.statusNote")}</Text>
        <CommandLine command={TOOLING_REPORT_COMMAND} class="max-w-md" />
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-3">
        <RhTabs
          items={[
            { id: "all", label: t("filter.allRepositories").replace(/repositories|仓库/i, "").trim() || "All" },
            { id: "local_tool", label: t("tools.group.local_tool") },
            { id: "skill", label: t("tools.group.skill") },
            { id: "cli", label: t("tools.group.cli") },
            { id: "resource", label: t("tools.group.resource") },
          ]}
          selected={kindFilter()}
          onSelect={(id) => kindFilter.set(id)}
        />
        <RhInput
          testID="tools-search"
          value={query()}
          placeholder={t("tools.column.name")}
          accessibilityLabel={t("tools.column.name")}
          onChangeText={(text) => query.set(text)}
          class="w-64"
        />
      </View>

      <Each of={visibleKinds()} key={(kind) => kind}>
        {(kind) => {
          const entries = () => matchingTools(kind());
          return (
            <RhCard class="gap-3">
              <RhSectionHeader
                title={t(`tools.group.${kind()}`)}
                right={<RhBadge tone="neutral" mono label={String(entries().length)} />}
              />
              <If
                when={entries().length > 0}
                else={<RhEmptyState icon="tools" title={t("tools.skills.emptyTier")} />}
              >
                <If
                  when={kind() === "skill"}
                  else={renderRows(entries())}
                >
                  <View class="gap-3">
                    {SKILL_TIERS.map((tier) => {
                      const tierEntries = () => entries().filter((item) => item.tier === tier);
                      return (
                        <View class="gap-1.5">
                          <Text class="px-2 text-[13px] font-semibold text-strong">
                            {t(`skills.tier.${tier}`)}
                          </Text>
                          <If
                            when={tierEntries().length > 0}
                            else={
                              <Text class="px-2 py-1 text-[12px] text-muted-foreground">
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
              </If>
            </RhCard>
          );
        }}
      </Each>

      <RhDrawer
        open={selected() !== null}
        title={selected()?.name ?? ""}
        subtitle={selected() ? t(`tools.group.${selected()!.kind}`) : undefined}
        onClose={props.onClose}
      >
        <If when={selected()}>
          {(tool) => (
            <View class="gap-4">
              <Text class="text-[14px] text-foreground">{tool().summary[operatorLocale()]}</Text>
              <View class="gap-1">
                <RhKeyValue label={t("tools.column.category")} value={t(`tools.category.${tool().category}`)} />
                <RhKeyValue label={t("tools.column.license")} value={tool().license ?? t("tools.licenseUnknown")} />
                <RhKeyValue label={t("tools.column.status")} value={t(`tools.status.${toolStatus(tool())}`)} />
                <RhKeyValue label={t("tools.author")} value={tool().author} />
                <RhKeyValue label={t("tools.tags")} value={tool().tags.join(" · ") || t("tools.tags.none")} />
                <RhKeyValue label={t("tools.profiles")} value={tool().owner ?? t("tools.profiles.none")} />
              </View>
              <Text class="text-[12px] text-muted-foreground">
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
                    <ExternalLink
                      href={`${EXTERNAL_TOOLING_DOC_URL}${anchor()}`}
                      label={t("tools.link.docs")}
                    />
                  )}
                </If>
              </View>
            </View>
          )}
        </If>
      </RhDrawer>
    </Scroll>
  );
}
