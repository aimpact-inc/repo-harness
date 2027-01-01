import { signal, Text, View } from "nsh";
import skillManifest from "@rh/assets/skill-commands/manifest.json";
import {
  isSurfaceOwner,
  SKILL_TIERS,
  skillTierForOwner,
  type SkillTier,
} from "@rh/core/skill-surface/plugin-manifest";
import type { SetupNativeTools } from "@rh/core/setup/native-tools";
import { groupOtherSkills, type SetupHost, type SetupHostSkillRoot, type SetupSkill, type SetupSnapshotV3 } from "@rh/core/setup/types";
import { HostMatrixHead, HostMatrixRow } from "../../components/HostMatrix";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { ToolGroup } from "../../components/ToolGroup";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Card, Collapsible, CollapsibleTrigger } from "../../ui";
import { hostName, Row, SectionHeading } from "./SetupParts";
import { judgedSkillHosts, orderSkills, skillAbnormal, skillCell, type SkillCell } from "./setup-api";

const SKILL_CELL: Readonly<
  Record<SkillCell, { readonly key: OperatorMessageKey; readonly tone: StatusTone }>
> = {
  "ok link": { key: "setup.skillState.okLink", tone: "success" },
  "ok copy": { key: "setup.skillState.okCopy", tone: "success" },
  drift: { key: "setup.skillState.drift", tone: "warning" },
  missing: { key: "setup.skillState.missing", tone: "warning" },
  "stale copy": { key: "setup.skillState.staleCopy", tone: "warning" },
  "dangling link": { key: "setup.skillState.danglingLink", tone: "destructive" },
  "wrong link": { key: "setup.skillState.wrongLink", tone: "destructive" },
  "invalid path type": { key: "setup.skillState.invalidPathType", tone: "destructive" },
  "source missing": { key: "setup.skillState.sourceMissing", tone: "destructive" },
  "unowned real directory": { key: "setup.skillState.unownedRealDirectory", tone: "destructive" },
  not_supported: { key: "setup.skillState.notSupported", tone: "muted" },
  not_judged: { key: "setup.skillState.notJudged", tone: "muted" },
};

const skillOwners = new Map(skillManifest.packages.map((pkg) => [pkg.name, pkg.owner]));

/** The abnormal states of one skill in words, hosts in the same state on one line. */
function problemsOf(skill: SetupSkill, hosts: readonly SetupHost[]): readonly string[] {
  const byState = new Map<SkillCell, SetupHost[]>();
  for (const host of hosts) {
    const row = skill.hosts[host];
    if (row === null || row.ok) continue;
    const cell = skillCell(skill, host);
    byState.set(cell, [...(byState.get(cell) ?? []), host]);
  }
  return [...byState].map(
    ([cell, names]) => `${names.map(hostName).join(", ")}: ${t(SKILL_CELL[cell].key)}`,
  );
}

function tiersOf(skills: readonly SetupSkill[]) {
  const groups = new Map<SkillTier | null, SetupSkill[]>();
  for (const skill of skills) {
    const owner = skillOwners.get(skill.name);
    const tier = isSurfaceOwner(owner) ? skillTierForOwner(owner) : null;
    groups.set(tier, [...(groups.get(tier) ?? []), skill]);
  }
  return [...SKILL_TIERS, null]
    .map((tier) => ({ tier, rows: groups.get(tier) ?? [] }))
    .filter((group) => group.rows.length > 0);
}

/** One host's skill root; the names of the skills that repo-harness did not install show on demand. */
function OtherSkills(props: { readonly root: SetupHostSkillRoot }) {
  const open = signal(false);
  const names = () => props.root.other_skills ?? [];
  return (
    <Row class="px-3 py-2">
      <Collapsible
        open={open()}
        trigger={
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-medium text-strong w-24">{hostName(props.root.host)}</Text>
            <If
              when={names().length > 0}
              else={
                <Text class="text-xs text-muted-foreground">
                  {t(props.root.other_skills === null ? "setup.skills.rootMissing" : "setup.skills.noOther")}
                </Text>
              }
            >
              <CollapsibleTrigger
                testID={`other-skills-${props.root.host}`}
                open={open()}
                onOpenChange={(next) => open.set(next)}
              >
                {t("setup.skills.otherCount", { count: names().length })}
              </CollapsibleTrigger>
            </If>
          </View>
        }
      >
        <View class="flex-row flex-wrap gap-1.5 pt-2">
          <Each of={names()} key={(entry) => entry.name}>
            {(entry) => <View testID={`other-skill-${props.root.host}-${entry().name}`}><Badge variant="outline">{entry().name} · {t(entry().source === "host_directory" ? "setup.skills.hostDirectory" : "setup.skills.sourceUnknown")}</Badge></View>}
          </Each>
        </View>
      </Collapsible>
    </Row>
  );
}

function ConfiguredMcp(props:{readonly title:OperatorMessageKey;readonly rows:SetupNativeTools['codex_mcp']}) {
  return <View class="gap-1">
    <Text class="text-sm font-medium text-strong">{t(props.title)}</Text>
    <If when={props.rows !== null}>
      <If when={(props.rows?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
        <Each of={props.rows ?? []} key={entry=>entry.id}>
          {(entry)=><Row class="px-3 py-2 flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{entry().hostname ?? t("setup.nativeTools.hostnameUnknown")}</Text></Row>}
        </Each>
      </If>
    </If>
    <If when={props.rows===null}><Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text></If>
  </View>;
}

/** A standard global file observation, not a runtime probe or project effective inventory. */
export function NativePlugins(props: { readonly tools: SetupNativeTools }) {
  return (
    <Card size="sm" testID="native-tools-metadata">
      <SectionHeading title={t("setup.nativeTools.title")} subtitle={t("setup.nativeTools.note")} />
      <Text class="text-sm font-medium text-strong">{t("setup.nativeTools.claude")}</Text>
      <If when={props.tools.claude_plugins !== null}>
        <If when={(props.tools.claude_plugins?.length ?? 0) > 0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
          <Each of={props.tools.claude_plugins ?? []} key={entry => entry.id}>
            {(entry) => <Row class="px-3 py-2 flex-row justify-between gap-2">
              <Text class="text-sm">{entry().id}</Text>
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{entry().version ?? t("setup.nativeTools.versionUnknown")}</Text>
                <Text class="text-xs text-muted-foreground">{t(entry().configured_enabled === true ? "setup.nativeTools.pluginUserOn" : entry().configured_enabled === false ? "setup.nativeTools.pluginUserOff" : "setup.nativeTools.pluginUserUnknown")}</Text>
              </View>
            </Row>}
          </Each>
        </If>
      </If>
      <If when={props.tools.claude_plugins === null}><Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text></If>
      <Text class="text-sm font-medium text-strong">{t("setup.nativeTools.codexPlugins")}</Text>
      <If when={props.tools.codex_plugin_declarations!==null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
        <If when={(props.tools.codex_plugin_declarations?.length??0)>0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
          <Each of={props.tools.codex_plugin_declarations??[]} key={entry=>entry.id}>{entry=><Row class="px-3 py-2 flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{t(entry().enabled?"setup.nativeTools.pluginUserOn":"setup.nativeTools.pluginUserOff")}</Text></Row>}</Each>
        </If>
      </If>
      <Text class="text-sm font-medium text-strong">{t("setup.nativeTools.agyPlugins")}</Text>
      <If when={props.tools.antigravity_plugins!==null} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.unknown")}</Text>}>
        <If when={(props.tools.antigravity_plugins?.length??0)>0} else={<Text class="text-xs text-muted-foreground">{t("setup.nativeTools.empty")}</Text>}>
          <Each of={props.tools.antigravity_plugins??[]} key={entry=>entry.id}>{entry=><Row class="px-3 py-2 flex-row justify-between gap-2"><Text class="text-sm">{entry().id}</Text><Text class="text-xs text-muted-foreground">{entry().version??t("setup.nativeTools.versionUnknown")}</Text></Row>}</Each>
        </If>
      </If>
      <Text class="text-xs text-muted-foreground">{t("setup.nativeTools.piPluginsUnsupported")}</Text>


    </Card>
  );
}

/** Global MCP declarations, not live connection status. */
export function NativeMcp(props: { readonly tools: SetupNativeTools }) {
  return <Card size="sm" testID="native-mcp-metadata">
    <SectionHeading title={t("tools.tab.mcp")} subtitle={t("setup.nativeTools.note")} />
      <ConfiguredMcp title="setup.nativeTools.claudeMcp" rows={props.tools.claude_mcp} />
      <ConfiguredMcp title="setup.nativeTools.codex" rows={props.tools.codex_mcp} />
      <ConfiguredMcp title="setup.nativeTools.pi" rows={props.tools.pi_mcp} />
      <ConfiguredMcp title="setup.nativeTools.antigravity" rows={props.tools.antigravity_mcp} />
  </Card>;
}

/** The repo-harness skills on each host, the other skills in the host roots and the recommended skills. */
export function SkillsSection(props: { readonly setup: SetupSnapshotV3 | null }) {
  return (
    <View class="gap-4">
      <If when={props.setup}>
        {(setup) => {
          const skills = () => orderSkills(setup().skills);
          const hosts = () => judgedSkillHosts(skills());
          const abnormal = () => skills().filter(skillAbnormal).length;
          const other = () => groupOtherSkills(setup().skill_roots);
          return (
            <View class="gap-4">
              <Card size="sm">
                <SectionHeading
                  title={t("setup.skills.title")}
                  right={
                    <If when={skills().length > 0}>
                      <View class="flex-row items-center gap-1.5">
                        <StatusMark tone={abnormal() > 0 ? "warning" : "success"} />
                        <Text class="text-xs text-muted-foreground">
                          {abnormal() === 0
                            ? t("setup.skills.allOk", { count: skills().length })
                            : t("setup.skills.abnormal", { count: abnormal(), total: skills().length })}
                        </Text>
                      </View>
                    </If>
                  }
                />
                <If
                  when={skills().length > 0}
                  else={<Text class="text-sm text-muted-foreground">{t("setup.skills.empty")}</Text>}
                >
                  <View class="gap-3">
                    <Each of={tiersOf(skills())} key={(group) => group.tier ?? "unknown"}>
                      {(group) => (
                        <View class="gap-1.5">
                          <HostMatrixHead
                            title={t(
                              group().tier === null ? "setup.skills.unknownTier" : `skills.tier.${group().tier!}`,
                            )}
                            hosts={hosts()}
                          />
                          <View>
                            <Each of={group().rows} key={(skill) => skill.name}>
                              {(skill) => (
                                <HostMatrixRow
                                  testID={`skill-row-${skill().name}`}
                                  name={skill().name}
                                  detail={skill().summary ?? undefined}
                                  problems={problemsOf(skill(), hosts())}
                                  hosts={hosts()}
                                  cell={(host) => {
                                    const state = SKILL_CELL[skillCell(skill(), host)];
                                    return { tone: state.tone, label: t(state.key) };
                                  }}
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

              <Card size="sm">
                <SectionHeading title={t("setup.skills.other")} subtitle={t("setup.skills.otherNote")} />
                <If
                  when={setup().skill_roots.length > 0}
                  else={<Text class="text-sm text-muted-foreground">{t("setup.skills.otherUnknown")}</Text>}
                >
                  <View>
                    <If when={other().staged.length > 0}>
                      <Text class="text-sm font-medium text-strong">{t("setup.skills.stagedLinks")}</Text>
                      <Each of={other().staged} key={(group) => group.name}>
                        {(group) => <Row class="px-3 py-2"><View testID={`skill-staged-${group().name}`} class="flex-row justify-between gap-2">
                          <Text class="text-sm text-foreground">{group().name}</Text>
                          <Text class="text-xs text-muted-foreground">{group().hosts.map(hostName).join(", ")}</Text>
                        </View></Row>}
                      </Each>
                    </If>
                    <Each of={other().hosts} key={(root) => root.host}>
                      {(root) => <OtherSkills root={root()} />}
                    </Each>
                  </View>
                </If>
              </Card>
            </View>
          );
        }}
      </If>

      <ToolGroup kind="skill" />
    </View>
  );
}
