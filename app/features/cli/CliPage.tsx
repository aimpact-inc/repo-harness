import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { getJson } from "../../api/client";
import { createSnapshotLoader } from "../../api/observation";
import { ageWords } from "../../api/reads";
import {
  decodeCliInventory,
  type CliInventoryEntry,
  type CliInventorySnapshotV1,
} from "../../contracts/src/core/setup/cli-inventory";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhKeyValue,
  RhSpinner,
} from "../../ui";
import { ToolGroup } from "../tools/ToolsPage";

export async function fetchCliInventory(
  origin: string,
  signalAbort?: AbortSignal,
): Promise<CliInventorySnapshotV1> {
  const answer = await getJson<CliInventorySnapshotV1>(
    origin,
    "/api/v1/cli-inventory",
    decodeCliInventory,
    signalAbort,
  );
  if (!answer.ok) {
    throw new Error(answer.code || "cli_inventory_unavailable");
  }
  return answer.data;
}

function CliRow(props: { readonly entry: CliInventoryEntry }) {
  const showRemoval = signal(false);
  const now = () => Date.now();
  const github = () => props.entry.github;

  return (
    <View class="py-3.5 gap-2 border-b border-hairline">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-[15px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
          {props.entry.commands.join(", ")}
        </Text>
        <Text class="text-[12px] text-muted-foreground">
          {`${props.entry.source} · ${props.entry.package ?? t("cli.noPackage")} · ${
            props.entry.version ?? t("setup.unknown")
          }`}
        </Text>
        <If when={props.entry.deprecated}>
          <RhBadge tone="danger" label={t("cli.deprecated")} />
        </If>
        <If when={github()?.archived}>
          <RhBadge tone="danger" label={t("cli.archived")} />
        </If>
        <If when={github()?.moved}>
          <RhBadge tone="warning" label={t("cli.moved")} />
        </If>
      </View>

      <View class="gap-1">
        <RhKeyValue label={t("cli.location")} mono value={props.entry.location} />
        <RhKeyValue
          label={t("cli.size")}
          value={
            props.entry.size_bytes === null
              ? t("setup.unknown")
              : t("cli.bytes", { count: props.entry.size_bytes })
          }
        />
        <RhKeyValue
          label={t("cli.lastUsed")}
          value={
            props.entry.last_used_at === null
              ? t("cli.noUse")
              : t("cli.usedAgo", { age: ageWords(props.entry.last_used_at, now()) })
          }
        />
        <RhKeyValue
          label={t("cli.usage")}
          value={t(
            props.entry.unused === null
              ? "cli.usageUnknown"
              : props.entry.unused
                ? "cli.unused"
                : "cli.used",
          )}
        />
      </View>

      <If when={github()}>
        {(gh) => (
          <View class="flex-row flex-wrap items-center gap-2.5">
            <If
              when={gh().repo}
              else={
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class="text-[12px] text-muted-foreground">{t("cli.candidates")}</Text>
                  <Each of={gh().candidates} key={(r) => r}>
                    {(repo) => <ExternalLink href={`https://github.com/${repo()}`} label={repo()} />}
                  </Each>
                </View>
              }
            >
              {(repo) => (
                <View class="flex-row flex-wrap items-center gap-2.5">
                  <ExternalLink href={`https://github.com/${repo()}`} label={repo()} />
                  <Text class="text-[12px] text-muted-foreground">
                    {gh().stars === null
                      ? t("cli.starsUnknown")
                      : t("cli.stars", { count: gh().stars! })}
                  </Text>
                  <If when={gh().monorepo}>
                    <RhBadge tone="neutral" label={t("cli.monorepo")} />
                  </If>
                </View>
              )}
            </If>
          </View>
        )}
      </If>

      <RhButton
        size="sm"
        variant="ghost"
        class="self-start px-0 h-6"
        label={`${showRemoval() ? "▾" : "▸"} ${t("cli.uninstall")}`}
        onPress={() => showRemoval.set(!showRemoval())}
      />
      <If when={showRemoval()}>
        <If
          when={props.entry.uninstall}
          else={
            <Text class="text-[12px] text-muted-foreground">{t("cli.noUninstall")}</Text>
          }
        >
          {(uninstall) => (
            <View class="gap-2 pl-3">
              <Each of={uninstall().steps} key={(s) => s}>
                {(cmd) => <CommandLine command={cmd()} />}
              </Each>
              <If when={uninstall().config}>
                {(cfg) => (
                  <View class="gap-1">
                    <Text class="text-[12px] text-muted-foreground">{t("cli.config")}</Text>
                    <CommandLine command={cfg()} />
                  </View>
                )}
              </If>
            </View>
          )}
        </If>
      </If>
    </View>
  );
}

export interface CliPageProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialSnapshot?: CliInventorySnapshotV1;
  readonly onOpenTool: (id: string) => void;
}

export function CliPage(props: CliPageProps) {
  const loader = createSnapshotLoader((signalAbort) =>
    fetchCliInventory(props.origin!, signalAbort),
  );

  effect(() => {
    const o = props.origin;
    const tick = props.refreshTick;
    if (props.initialSnapshot) return;
    if (o) {
      void loader.load(`${o}:${tick}`);
    } else {
      loader.reset();
    }
  });

  const snapshot = computed(() => props.initialSnapshot ?? loader.data());
  const failed = computed(() => !props.initialSnapshot && loader.error() !== null);
  const hasData = computed(() => snapshot() !== null && snapshot()!.status !== "unavailable");
  const pending = computed(
    () =>
      !failed() &&
      (snapshot() === null || snapshot()!.reason === "collection_pending"),
  );
  const now = () => Date.now();

  return (
    <Scroll testID="cli-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="border-b border-hairline pb-4 gap-1">
        <Text
          class="text-[20px] font-semibold text-strong"
          style={{ fontFamily: FONT_DISPLAY }}
        >
          {t("nav.cli")}
        </Text>
        <Text class="text-[14px] text-muted-foreground">{t("cli.scope")}</Text>
      </View>

      <If
        when={hasData()}
        else={
          <If
            when={pending()}
            else={<RhEmptyState icon="cli" title={t("cli.failed")} />}
          >
            <RhSpinner label={t("cli.pending")} />
          </If>
        }
      >
        <View class="gap-4">
          <If when={failed() || snapshot()?.status === "stale"}>
            <RhErrorBanner tone="warning" title={t("cli.stale")} />
          </If>

          <If when={snapshot()?.collected_at}>
            {(at) => (
              <Text class="text-[12px] text-muted-foreground">
                {t("cli.collected", { age: ageWords(at(), now()) })}
              </Text>
            )}
          </If>

          <If
            when={(snapshot()?.entries.length ?? 0) > 0}
            else={<RhEmptyState icon="cli" title={t("cli.empty")} />}
          >
            <RhCard class="px-4 py-1 gap-0">
              <Each of={snapshot()?.entries ?? []} key={(e) => e.id}>
                {(entry) => <CliRow entry={entry()} />}
              </Each>
            </RhCard>
          </If>
        </View>
      </If>

      <ToolGroup kind="cli" onOpen={props.onOpenTool} />
    </Scroll>
  );
}
