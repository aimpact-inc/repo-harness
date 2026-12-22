import { Text, View } from "nsh";
import {
  SETUP_HOSTS,
  type SetupHookMismatch,
  type SetupHost,
  type SetupSnapshotV2,
} from "@rh/core/setup/types";
import { HostMatrixHead, HostMatrixRow } from "../../components/HostMatrix";
import { t } from "../../i18n";
import { Card } from "../../ui";
import { hostName, hostTone, Row, SectionHeading, hostSentenceText, StatusMark } from "./SetupParts";

function mismatchText(mismatch: SetupHookMismatch): string {
  const kind =
    mismatch.kind === "field-mismatch"
      ? t("setup.mismatch.field", {
          field: mismatch.field ?? t("setup.mismatch.someField"),
        })
      : t(`setup.mismatch.${mismatch.kind}`);
  return `${mismatch.event} · ${mismatch.route_id ?? t("setup.mismatch.unnamed")} · ${kind}`;
}

/** The managed hook entries on each host, the hook routes and their use. */
export function HooksSection(props: { readonly setup: SetupSnapshotV2 | null }) {
  return (
    <If when={props.setup}>
      {(setup) => {
        const routeHosts = (): readonly SetupHost[] =>
          SETUP_HOSTS.filter((host) =>
            setup().hooks.some((event) => event.routes.some((route) => route.hosts.includes(host))),
          );
        return (
          <View class="gap-4">
            <Card size="sm">
              <SectionHeading title={t("setup.hooks.managed")} />
              <View>
                <Each of={setup().hosts} key={(facts) => facts.host}>
                  {(facts) => (
                    <Row class="px-3 py-2.5 gap-1">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Text class="text-sm font-medium text-strong w-24">{hostName(facts().host)}</Text>
                        <StatusMark tone={hostTone(facts())} />
                        <Text class="text-sm text-foreground">
                          {/* The check looks for repo-harness hooks here. The CLI itself can still be installed. */}
                          {facts().detected === false ? t("console.env.hooks.none") : hostSentenceText(facts())}
                        </Text>
                      </View>
                      <Each
                        of={facts().adapter?.mismatches ?? []}
                        key={(mismatch) => `${mismatch.event}:${mismatch.route_id ?? ""}:${mismatch.kind}`}
                      >
                        {(mismatch) => (
                          <Text class="pl-4 font-mono text-xs text-muted-foreground">{mismatchText(mismatch())}</Text>
                        )}
                      </Each>
                    </Row>
                  )}
                </Each>
              </View>
            </Card>

            <Card size="sm">
              <SectionHeading
                title={t("setup.hooks.usage")}
                subtitle={
                  setup().hook_usage
                    ? t("setup.hooks.usageScope", { hours: setup().hook_usage!.window_hours })
                    : undefined
                }
              />
              <If
                when={setup().hook_usage}
                else={<Text class="text-sm text-muted-foreground">{t("setup.hooks.usageUnknown")}</Text>}
              >
                {(usage) => (
                  <View class="gap-3">
                    <If
                      when={usage().routes.length > 0}
                      else={<Text class="text-sm text-muted-foreground">{t("setup.hooks.noCalls")}</Text>}
                    >
                      <View>
                        <Each of={usage().routes} key={(row) => `${row.host}:${row.event}:${row.route_id}`}>
                          {(row) => (
                            <Row class="px-3 flex-row flex-wrap items-center justify-between gap-2 py-1">
                              <Text class="font-mono text-sm text-strong">
                                {`${row().event}.${row().route_id} · ${hostName(row().host)}`}
                              </Text>
                              <Text class="text-xs text-muted-foreground">
                                {t(row().calls === 1 ? "setup.hooks.countsOne" : "setup.hooks.counts", {
                                  calls: row().calls,
                                  blocked: row().blocked,
                                })}
                              </Text>
                            </Row>
                          )}
                        </Each>
                      </View>
                    </If>

                    <Text class="text-sm font-medium text-strong">{t("setup.hooks.denials")}</Text>
                    <If
                      when={usage().recent_denials.length > 0}
                      else={<Text class="text-sm text-muted-foreground">{t("setup.hooks.noDenials")}</Text>}
                    >
                      <View>
                        <Each of={usage().recent_denials} key={(denial) => `${denial.at}:${denial.guard}`}>
                          {(denial) => (
                            <Row class="px-3 py-1.5 gap-0.5">
                              <Text class="text-xs text-muted-foreground">
                                {`${denial().at} · ${denial().guard}`}
                              </Text>
                              <Text class="text-sm text-foreground">{denial().reason}</Text>
                            </Row>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                )}
              </If>
            </Card>

            <Card size="sm">
              <SectionHeading title={t("setup.hooks.routes")} />
              <If
                when={setup().hooks.length > 0}
                else={<Text class="text-sm text-muted-foreground">{t("setup.hooks.empty")}</Text>}
              >
                <View class="gap-3">
                  <Each of={setup().hooks} key={(event) => event.event}>
                    {(event) => (
                      <View class="gap-1.5">
                        <HostMatrixHead title={event().event} mono hosts={routeHosts()} />
                        <View>
                          <Each of={event().routes} key={(route) => route.route_id}>
                            {(route) => (
                              <HostMatrixRow
                                name={route().route_id}
                                detail={route().matcher ?? (event().event.endsWith("ToolUse") ? t("setup.hooks.allTools") : undefined)}
                                hosts={routeHosts()}
                                cell={(host) =>
                                  route().hosts.includes(host)
                                    ? { tone: "success", label: t("setup.hooks.supported") }
                                    : { tone: "muted", label: t("setup.hooks.unsupported") }
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </Card>
          </View>
        );
      }}
    </If>
  );
}
