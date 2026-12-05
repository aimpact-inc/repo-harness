import { computed, effect, signal, Text, View, Scroll } from "nsh";
import type { SelectItem } from "nsh/base";
import { OperatorHost } from "repo-harness-native";
import type {
  AntigravityAcpPermissionMode,
  AntigravityAcpStatusV1,
  AntigravityAcpToolActivityMode,
} from "../../contracts/src/core/operator/antigravity-acp";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhErrorBanner,
  RhKeyValue,
  RhSectionHeader,
  RhSelect,
  RhSpinner,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
import {
  ACP_RETRY_SAME_REQUEST,
  fetchAntigravityAcpStatus,
  sendAcpAction,
  type AcpAction,
  type AcpActionAnswer,
  type AcpReadError,
} from "./acp-api";

const PERMISSION_MODES = [
  "yolo",
  "auto_edit",
  "default",
] as const satisfies readonly AntigravityAcpPermissionMode[];

const TOOL_ACTIVITY_MODES = [
  "full",
  "compact",
  "off",
] as const satisfies readonly AntigravityAcpToolActivityMode[];

const AUTH_TONE: Readonly<Record<AntigravityAcpStatusV1["auth"]["status"], SemanticTone>> = {
  authenticated: "ok",
  unauthenticated: "warning",
  unknown: "unknown",
};

function AcpWriteFeedback(props: {
  readonly operation: AcpAction["operation"];
  readonly writeState: {
    readonly operation: AcpAction["operation"];
    readonly answer: AcpActionAnswer | null;
  } | null;
}) {
  const answer = computed(() =>
    props.writeState?.operation === props.operation ? props.writeState.answer : null,
  );
  const errorDetail = computed(() => {
    const a = answer();
    if (!a || a.state === "ok" || a.state === "reload_required") return null;
    if (a.state === "refused") {
      return { title: a.error.message, detail: a.error.next_action };
    }
    return { title: t(`acp.write.${a.state}`), detail: undefined };
  });
  const okMessage = computed(() => {
    const a = answer();
    if (!a || a.state !== "ok") return null;
    const res = a.value;
    if ("terminal" in res) return t("acp.login.opened", { terminal: res.terminal });
    if ("step" in res) {
      return res.step.status === "failed" ? { failed: res.step.detail } : res.step.detail;
    }
    return t(
      props.operation === "tool_activity" ? "acp.toolActivity.saved" : "acp.permission.saved",
    );
  });

  return (
    <View>
      <If when={errorDetail()}>
        {(err) => <RhErrorBanner title={err().title} detail={err().detail} />}
      </If>
      <If when={okMessage()}>
        {(msg) => (
          <If
            when={typeof msg() === "string"}
            else={
              <RhErrorBanner
                title={(msg() as { failed: string }).failed}
              />
            }
          >
            <Text class="text-[13px] font-medium text-success-text">{msg() as string}</Text>
          </If>
        )}
      </If>
    </View>
  );
}

export interface AntigravityAcpPageProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialStatus?: AntigravityAcpStatusV1;
}

export function AntigravityAcpPage(props: AntigravityAcpPageProps) {
  const status = signal<AntigravityAcpStatusV1 | null>(props.initialStatus ?? null);
  const readError = signal<AcpReadError | null>(null);
  const reading = signal(props.initialStatus ? false : true);
  const recheckTick = signal(0);
  const writeState = signal<{
    readonly operation: AcpAction["operation"];
    readonly answer: AcpActionAnswer | null;
  } | null>(null);
  const permDraft = signal<AntigravityAcpPermissionMode | null>(null);
  const activityDraft = signal<AntigravityAcpToolActivityMode | null>(null);

  const pendingRequestIds = new Map<string, string>();
  let activeReadCtrl: AbortController | null = null;
  let writing = false;

  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick + recheckTick();
    if (props.initialStatus && recheckTick() === 0) return;
    if (!o) {
      reading.set(false);
      return;
    }
    activeReadCtrl?.abort();
    const ctrl = new AbortController();
    activeReadCtrl = ctrl;
    reading.set(true);
    void fetchAntigravityAcpStatus(o, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        if (res.state === "ok") {
          status.set(res.status);
          readError.set(null);
        } else {
          readError.set(res.state);
        }
        reading.set(false);
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        readError.set("unreachable");
        reading.set(false);
      });
    return () => ctrl.abort();
  });

  const reloadRequired = computed(
    () => writeState()?.answer?.state === "reload_required",
  );
  const writePending = computed(() => writeState()?.answer === null);
  const locked = computed(() => writePending() || reloadRequired());

  const submit = async (action: AcpAction): Promise<boolean> => {
    if (writing || reloadRequired()) return false;
    writing = true;
    const { operation } = action;
    const savesMode = operation === "permissions" || operation === "tool_activity";
    const mapKey = `${operation}:${savesMode ? action.mode : operation}`;
    const rid = pendingRequestIds.get(mapKey) ?? OperatorHost.randomUuid();
    pendingRequestIds.set(mapKey, rid);
    writeState.set({ operation, answer: null });

    let answer: AcpActionAnswer;
    try {
      answer = await sendAcpAction(action, rid);
    } catch {
      answer = { state: "unreachable" };
    }
    writing = false;

    const keepId =
      answer.state === "unreachable" ||
      answer.state === "unreadable" ||
      (answer.state === "refused" && ACP_RETRY_SAME_REQUEST.has(answer.error.code));
    if (savesMode && answer.state === "ok") {
      for (const k of pendingRequestIds.keys()) {
        if (k.startsWith(`${operation}:`)) pendingRequestIds.delete(k);
      }
    } else if (!keepId) {
      pendingRequestIds.delete(mapKey);
    }

    writeState.set({ operation, answer });
    if (answer.state === "ok" && "status" in answer.value) {
      activeReadCtrl?.abort();
      status.set(answer.value.status);
      readError.set(null);
      recheckTick.update((n) => n + 1);
    }
    return answer.state === "ok";
  };

  return (
    <Scroll testID="antigravity-acp-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="border-b border-hairline pb-4 flex-row items-center justify-between gap-3">
        <Text
          class="text-[20px] font-semibold text-strong"
          style={{ fontFamily: FONT_DISPLAY }}
        >
          {t("nav.antigravity-acp")}
        </Text>
        <RhButton
          testID="acp-recheck"
          size="sm"
          variant="secondary"
          icon="refresh"
          busy={reading()}
          disabled={reading() || writePending()}
          label={t("acp.recheck")}
          onPress={() => recheckTick.update((n) => n + 1)}
        />
      </View>

      <If when={reloadRequired()}>
        <RhErrorBanner
          title={t("write.reload.title")}
          detail={t("write.reload.body")}
        />
      </If>

      <If when={readError()}>
        {(err) => (
          <RhErrorBanner
            title={t(`acp.read.${err()}`)}
            detail={status() ? t("acp.read.previous") : undefined}
          />
        )}
      </If>

      <If
        when={status()}
        else={
          <If
            when={reading()}
            else={
              <RhButton
                variant="secondary"
                icon="refresh"
                label={t("acp.recheck")}
                onPress={() => recheckTick.update((n) => n + 1)}
              />
            }
          >
            <RhSpinner label={t("acp.read.loading")} />
          </If>
        }
      >
        {(s) => {
          const pkg = () => s().package;
          const installing = () =>
            writePending() && writeState()?.operation === "install";
          const loggingIn = () =>
            writePending() && writeState()?.operation === "login";
          const configuredPerm = () =>
            PERMISSION_MODES.find((m) => m === s().permission_mode.configured);
          const permItems: readonly SelectItem[] = PERMISSION_MODES.map((m) => ({
            value: m,
            title:
              m === s().permission_mode.recommended
                ? t("acp.permission.recommended", { mode: m })
                : m,
          }));
          const configuredActivity = () => {
            const c = s().tool_activity.configured;
            return c !== "absent" && c !== "unreadable" && c !== "unrecognized" ? c : null;
          };
          const activityItems: readonly SelectItem[] = TOOL_ACTIVITY_MODES.map((m) => {
            const label = t(`acp.toolActivity.mode.${m}`);
            return {
              value: m,
              title:
                m === s().tool_activity.recommended
                  ? t("acp.toolActivity.recommended", { mode: label })
                  : label,
            };
          });
          const loginCommands = () => [
            ...new Set([...s().login.commands.login, ...s().login.commands.setup]),
          ];

          return (
            <View class="gap-4">
              <View class="flex-row flex-wrap gap-4">
                <RhCard class="flex-1 min-w-80 gap-3">
                  <RhSectionHeader title={t("acp.plugin.title")} />
                  <ExternalLink href={s().package_url} label={t("acp.plugin.package")} />
                  <View class="gap-1.5">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-[12px] text-muted-foreground w-32">
                        {t("acp.plugin.pi")}
                      </Text>
                      <RhStatusDot tone={s().pi.installed ? "ok" : "warning"} />
                      <Text class="text-[14px] text-foreground">
                        {s().pi.version ?? t(s().pi.installed ? "acp.installed" : "acp.missing")}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-2">
                      <Text class="text-[12px] text-muted-foreground w-32">
                        {t("acp.plugin.installedVersion")}
                      </Text>
                      <RhStatusDot tone={pkg().pin_matches ? "ok" : "warning"} />
                      <Text class="text-[14px] text-foreground">
                        {pkg().version ??
                          t(pkg().installed ? "acp.unknownVersion" : "acp.missing")}
                      </Text>
                    </View>
                    <RhKeyValue
                      label={t("acp.plugin.pinnedVersion")}
                      mono
                      value={pkg().pinned_version}
                    />
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <RhButton
                      testID="acp-install-btn"
                      size="sm"
                      variant="primary"
                      busy={installing()}
                      disabled={!s().pi.installed || locked()}
                      label={t(
                        pkg().configured || pkg().installed
                          ? "acp.plugin.repair"
                          : "acp.plugin.install",
                      )}
                      onPress={() => {
                        void submit({ operation: "install" });
                      }}
                    />
                    <If when={!s().pi.installed}>
                      <Text class="text-[12px] text-muted-foreground">
                        {t("acp.plugin.piRequired")}
                      </Text>
                    </If>
                  </View>
                  <AcpWriteFeedback operation="install" writeState={writeState()} />
                  <CommandLine command={s().login.commands.install} />
                </RhCard>

                <RhCard class="flex-1 min-w-80 gap-3">
                  <RhSectionHeader title={t("acp.login.title")} />
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot tone={AUTH_TONE[s().auth.status]} />
                    <Text class="text-[14px] font-medium text-strong">
                      {t(`acp.auth.${s().auth.status}`)}
                    </Text>
                  </View>
                  <If when={s().auth.detail}>
                    {(d) => <Text class="text-[12px] text-muted-foreground">{d()}</Text>}
                  </If>
                  <If when={s().auth.models.length > 0}>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={s().auth.models} key={(m) => m}>
                        {(m) => <RhBadge tone="neutral" mono label={m()} />}
                      </Each>
                    </View>
                  </If>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <RhButton
                      testID="acp-login-btn"
                      size="sm"
                      variant="primary"
                      icon="terminal"
                      busy={loggingIn()}
                      disabled={!s().pi.installed || !pkg().installed || locked()}
                      label={t("acp.login.trigger")}
                      onPress={() => {
                        void submit({ operation: "login" });
                      }}
                    />
                  </View>
                  <If when={!s().login.herdr_available}>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("acp.login.herdrUnavailable")}
                    </Text>
                  </If>
                  <AcpWriteFeedback operation="login" writeState={writeState()} />
                  <View class="gap-1.5">
                    <Each of={loginCommands()} key={(c) => c}>
                      {(cmd) => <CommandLine command={cmd()} />}
                    </Each>
                  </View>
                </RhCard>
              </View>

              <View class="flex-row flex-wrap gap-4">
                <RhCard class="flex-1 min-w-80 gap-3">
                  <RhSectionHeader title={t("acp.permission.title")} />
                  <View class="flex-row items-center gap-2">
                    <RhSelect
                      testID="acp-permission-select"
                      items={permItems}
                      value={permDraft() ?? configuredPerm() ?? null}
                      disabled={locked()}
                      class="w-64"
                      accessibilityLabel={t("acp.permission.title")}
                      onChange={(val) => {
                        const found = PERMISSION_MODES.find((m) => m === val) ?? null;
                        permDraft.set(found);
                      }}
                    />
                    <RhButton
                      testID="acp-permission-save"
                      size="sm"
                      variant="secondary"
                      busy={writePending() && writeState()?.operation === "permissions"}
                      disabled={
                        locked() ||
                        permDraft() === null ||
                        permDraft() === s().permission_mode.configured
                      }
                      label={t("acp.permission.save")}
                      onPress={() => {
                        const mode = permDraft();
                        if (!mode) return;
                        void submit({ operation: "permissions", mode }).then((ok) => {
                          if (ok) permDraft.set(null);
                        });
                      }}
                    />
                  </View>
                  <If when={s().permission_mode.effective !== s().permission_mode.configured}>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("acp.permission.effective", {
                        mode:
                          s().permission_mode.effective === "unknown"
                            ? t("acp.permission.unknown")
                            : s().permission_mode.effective,
                      })}
                    </Text>
                  </If>
                  <If when={s().permission_mode.configured !== s().permission_mode.recommended}>
                    <RhErrorBanner
                      tone="warning"
                      title={t(
                        s().permission_mode.configured === "unreadable"
                          ? "acp.permission.unreadable"
                          : "acp.permission.warning",
                      )}
                    />
                  </If>
                  <AcpWriteFeedback operation="permissions" writeState={writeState()} />
                </RhCard>

                <RhCard class="flex-1 min-w-80 gap-3">
                  <RhSectionHeader title={t("acp.toolActivity.title")} />
                  <View class="flex-row items-center gap-2">
                    <RhSelect
                      testID="acp-tool-activity-select"
                      items={activityItems}
                      value={activityDraft() ?? configuredActivity()}
                      disabled={locked()}
                      class="w-64"
                      accessibilityLabel={t("acp.toolActivity.title")}
                      onChange={(val) => {
                        const found = TOOL_ACTIVITY_MODES.find((m) => m === val) ?? null;
                        activityDraft.set(found);
                      }}
                    />
                    <RhButton
                      testID="acp-tool-activity-save"
                      size="sm"
                      variant="secondary"
                      busy={writePending() && writeState()?.operation === "tool_activity"}
                      disabled={locked() || activityDraft() === null}
                      label={t("acp.toolActivity.save")}
                      onPress={() => {
                        const mode = activityDraft();
                        if (!mode) return;
                        void submit({ operation: "tool_activity", mode }).then((ok) => {
                          if (ok) activityDraft.set(null);
                        });
                      }}
                    />
                  </View>
                  <If
                    when={
                      s().tool_activity.effective !== s().tool_activity.configured ||
                      (activityDraft() !== null &&
                        s().tool_activity.effective !== activityDraft())
                    }
                  >
                    <Text class="text-[12px] text-muted-foreground">
                      {t("acp.toolActivity.effective", {
                        mode: t(`acp.toolActivity.mode.${s().tool_activity.effective}`),
                      })}
                    </Text>
                  </If>
                  <If when={s().tool_activity.configured === "unreadable"}>
                    <RhErrorBanner tone="warning" title={t("acp.toolActivity.unreadable")} />
                  </If>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("acp.toolActivity.scope", {
                      command: "/antigravity-acp tool-activity <mode>",
                    })}
                  </Text>
                  <AcpWriteFeedback operation="tool_activity" writeState={writeState()} />
                </RhCard>
              </View>

              <RhCard class="gap-2.5">
                <RhSectionHeader title={t("acp.runtime.title")} />
                <View class="flex-row flex-wrap items-center gap-3">
                  <Text class="text-[14px] font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
                    {t("acp.runtime.binary")}
                  </Text>
                  <RhStatusDot tone={s().acp_runtime.installed ? "ok" : "warning"} />
                  <Text class="text-[14px] text-foreground">
                    {s().acp_runtime.version ??
                      t(s().acp_runtime.installed ? "acp.unknownVersion" : "acp.missing")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t(`acp.runtime.source.${s().acp_runtime.source}`)}
                  </Text>
                </View>
                <RhBadge tone="neutral" label={t("acp.runtime.quota")} />
              </RhCard>
            </View>
          );
        }}
      </If>
    </Scroll>
  );
}
