import { computed, effect, signal, Text, View, Scroll } from "nsh";
import { OperatorHost } from "repo-harness-native";
import type {
  AntigravityAcpPermissionMode,
  AntigravityAcpStatusV1,
  AntigravityAcpToolActivityMode,
} from "@rh/core/operator/antigravity-acp";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Icon,
  Select,
  Separator,
  Spinner,
  type SelectOption,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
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

const AUTH_TONE: Readonly<Record<AntigravityAcpStatusV1["auth"]["status"], StatusTone>> = {
  authenticated: "success",
  unauthenticated: "warning",
  unknown: "muted",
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
        {(err) => (
          <Alert variant="destructive" live>
            <AlertTitle>{err().title}</AlertTitle>
            <If when={err().detail}>
              {(detail) => <AlertDescription>{detail()}</AlertDescription>}
            </If>
          </Alert>
        )}
      </If>
      <If when={okMessage()}>
        {(msg) => (
          <If
            when={typeof msg() === "string"}
            else={
              <Alert variant="destructive" live>
                <AlertTitle>{(msg() as { failed: string }).failed}</AlertTitle>
              </Alert>
            }
          >
            <Text class="text-sm font-medium text-success-text">{msg() as string}</Text>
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
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3">
          <Text
            role="header"
            class="text-xl font-semibold text-strong"
            style={{ fontFamily: FONT_DISPLAY }}
          >
            {t("nav.antigravity-acp")}
          </Text>
          <Button
            testID="acp-recheck"
            size="sm"
            variant="outline"
            loading={reading()}
            disabled={writePending()}
            onPress={() => recheckTick.update((n) => n + 1)}
          >
            <If when={!reading()}>
              <Icon name="refresh-cw" />
            </If>
            {t("acp.recheck")}
          </Button>
        </View>
        <Separator />
      </View>

      <If when={reloadRequired()}>
        <Alert variant="destructive" live>
          <AlertTitle>{t("write.reload.title")}</AlertTitle>
          <AlertDescription>{t("write.reload.body")}</AlertDescription>
        </Alert>
      </If>

      <If when={readError()}>
        {(err) => (
          <Alert variant="destructive">
            <AlertTitle>{t(`acp.read.${err()}`)}</AlertTitle>
            <If when={status()}>
              <AlertDescription>{t("acp.read.previous")}</AlertDescription>
            </If>
          </Alert>
        )}
      </If>

      <If
        when={status()}
        else={
          <If
            when={reading()}
            else={
              <Button
                variant="outline"
                class="self-start"
                onPress={() => recheckTick.update((n) => n + 1)}
              >
                <Icon name="refresh-cw" />
                {t("acp.recheck")}
              </Button>
            }
          >
            <Spinner label={t("acp.read.loading")} />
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
          const permItems: SelectOption[] = PERMISSION_MODES.map((m) => ({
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
          const activityItems: SelectOption[] = TOOL_ACTIVITY_MODES.map((m) => {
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
                <Card size="sm" class="flex-1 min-w-80 gap-3">
                  <CardHeader>
                    <CardTitle>{t("acp.plugin.title")}</CardTitle>
                  </CardHeader>
                  <ExternalLink href={s().package_url} label={t("acp.plugin.package")} />
                  <View class="gap-1.5">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-xs text-muted-foreground w-32">
                        {t("acp.plugin.pi")}
                      </Text>
                      <StatusMark tone={s().pi.installed ? "success" : "warning"} />
                      <Text class="text-sm text-foreground">
                        {s().pi.version ?? t(s().pi.installed ? "acp.installed" : "acp.missing")}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-2">
                      <Text class="text-xs text-muted-foreground w-32">
                        {t("acp.plugin.installedVersion")}
                      </Text>
                      <StatusMark tone={pkg().pin_matches ? "success" : "warning"} />
                      <Text class="text-sm text-foreground">
                        {pkg().version ??
                          t(pkg().installed ? "acp.unknownVersion" : "acp.missing")}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-2">
                      <Text class="text-xs text-muted-foreground w-32">
                        {t("acp.plugin.pinnedVersion")}
                      </Text>
                      <Text class="font-mono text-sm text-strong">{pkg().pinned_version}</Text>
                    </View>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      testID="acp-install-btn"
                      size="sm"
                      loading={installing()}
                      disabled={!s().pi.installed || locked()}
                      onPress={() => {
                        void submit({ operation: "install" });
                      }}
                    >
                      {t(
                        pkg().configured || pkg().installed
                          ? "acp.plugin.repair"
                          : "acp.plugin.install",
                      )}
                    </Button>
                    <If when={!s().pi.installed}>
                      <Text class="text-xs text-muted-foreground">
                        {t("acp.plugin.piRequired")}
                      </Text>
                    </If>
                  </View>
                  <AcpWriteFeedback operation="install" writeState={writeState()} />
                  <CommandLine command={s().login.commands.install} />
                </Card>

                <Card size="sm" class="flex-1 min-w-80 gap-3">
                  <CardHeader>
                    <CardTitle>{t("acp.login.title")}</CardTitle>
                  </CardHeader>
                  <View class="flex-row items-center gap-2">
                    <StatusMark tone={AUTH_TONE[s().auth.status]} />
                    <Text class="text-sm font-medium text-strong">
                      {t(`acp.auth.${s().auth.status}`)}
                    </Text>
                  </View>
                  <If when={s().auth.detail}>
                    {(d) => <Text class="text-xs text-muted-foreground">{d()}</Text>}
                  </If>
                  <If when={s().auth.models.length > 0}>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={s().auth.models} key={(m) => m}>
                        {(m) => <Badge variant="secondary">{m()}</Badge>}
                      </Each>
                    </View>
                  </If>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      testID="acp-login-btn"
                      size="sm"
                      loading={loggingIn()}
                      disabled={!s().pi.installed || !pkg().installed || locked()}
                      onPress={() => {
                        void submit({ operation: "login" });
                      }}
                    >
                      <If when={!loggingIn()}>
                        <Icon name="square-terminal" />
                      </If>
                      {t("acp.login.trigger")}
                    </Button>
                  </View>
                  <If when={!s().login.herdr_available}>
                    <Text class="text-xs text-muted-foreground">
                      {t("acp.login.herdrUnavailable")}
                    </Text>
                  </If>
                  <AcpWriteFeedback operation="login" writeState={writeState()} />
                  <View class="gap-1.5">
                    <Each of={loginCommands()} key={(c) => c}>
                      {(cmd) => <CommandLine command={cmd()} />}
                    </Each>
                  </View>
                </Card>
              </View>

              <View class="flex-row flex-wrap gap-4">
                <Card size="sm" class="flex-1 min-w-80 gap-3">
                  <CardHeader>
                    <CardTitle>{t("acp.permission.title")}</CardTitle>
                  </CardHeader>
                  <View class="flex-row items-center gap-2">
                    <Select
                      testID="acp-permission-select"
                      size="sm"
                      items={permItems}
                      value={permDraft() ?? configuredPerm() ?? null}
                      disabled={locked()}
                      class="w-64"
                      accessibilityLabel={t("acp.permission.title")}
                      onValueChange={(val) => {
                        const found = PERMISSION_MODES.find((m) => m === val) ?? null;
                        permDraft.set(found);
                      }}
                    />
                    <Button
                      testID="acp-permission-save"
                      size="sm"
                      variant="outline"
                      loading={writePending() && writeState()?.operation === "permissions"}
                      disabled={
                        locked() ||
                        permDraft() === null ||
                        permDraft() === s().permission_mode.configured
                      }
                      onPress={() => {
                        const mode = permDraft();
                        if (!mode) return;
                        void submit({ operation: "permissions", mode }).then((ok) => {
                          if (ok) permDraft.set(null);
                        });
                      }}
                    >
                      {t("acp.permission.save")}
                    </Button>
                  </View>
                  <If when={s().permission_mode.effective !== s().permission_mode.configured}>
                    <Text class="text-xs text-muted-foreground">
                      {t("acp.permission.effective", {
                        mode:
                          s().permission_mode.effective === "unknown"
                            ? t("acp.permission.unknown")
                            : s().permission_mode.effective,
                      })}
                    </Text>
                  </If>
                  <If when={s().permission_mode.configured !== s().permission_mode.recommended}>
                    <Alert variant="warning">
                      <AlertTitle>
                        {t(
                          s().permission_mode.configured === "unreadable"
                            ? "acp.permission.unreadable"
                            : "acp.permission.warning",
                        )}
                      </AlertTitle>
                    </Alert>
                  </If>
                  <AcpWriteFeedback operation="permissions" writeState={writeState()} />
                </Card>

                <Card size="sm" class="flex-1 min-w-80 gap-3">
                  <CardHeader>
                    <CardTitle>{t("acp.toolActivity.title")}</CardTitle>
                  </CardHeader>
                  <View class="flex-row items-center gap-2">
                    <Select
                      testID="acp-tool-activity-select"
                      size="sm"
                      items={activityItems}
                      value={activityDraft() ?? configuredActivity()}
                      disabled={locked()}
                      class="w-64"
                      accessibilityLabel={t("acp.toolActivity.title")}
                      onValueChange={(val) => {
                        const found = TOOL_ACTIVITY_MODES.find((m) => m === val) ?? null;
                        activityDraft.set(found);
                      }}
                    />
                    <Button
                      testID="acp-tool-activity-save"
                      size="sm"
                      variant="outline"
                      loading={writePending() && writeState()?.operation === "tool_activity"}
                      disabled={locked() || activityDraft() === null}
                      onPress={() => {
                        const mode = activityDraft();
                        if (!mode) return;
                        void submit({ operation: "tool_activity", mode }).then((ok) => {
                          if (ok) activityDraft.set(null);
                        });
                      }}
                    >
                      {t("acp.toolActivity.save")}
                    </Button>
                  </View>
                  <If
                    when={
                      s().tool_activity.effective !== s().tool_activity.configured ||
                      (activityDraft() !== null &&
                        s().tool_activity.effective !== activityDraft())
                    }
                  >
                    <Text class="text-xs text-muted-foreground">
                      {t("acp.toolActivity.effective", {
                        mode: t(`acp.toolActivity.mode.${s().tool_activity.effective}`),
                      })}
                    </Text>
                  </If>
                  <If when={s().tool_activity.configured === "unreadable"}>
                    <Alert variant="warning">
                      <AlertTitle>{t("acp.toolActivity.unreadable")}</AlertTitle>
                    </Alert>
                  </If>
                  <Text class="text-xs text-muted-foreground">
                    {t("acp.toolActivity.scope", {
                      command: "/antigravity-acp tool-activity <mode>",
                    })}
                  </Text>
                  <AcpWriteFeedback operation="tool_activity" writeState={writeState()} />
                </Card>
              </View>

              <Card size="sm" class="gap-2.5">
                <CardHeader>
                    <CardTitle>{t("acp.runtime.title")}</CardTitle>
                  </CardHeader>
                <View class="flex-row flex-wrap items-center gap-3">
                  <Text class="font-mono text-sm font-medium text-strong">
                    {t("acp.runtime.binary")}
                  </Text>
                  <StatusMark tone={s().acp_runtime.installed ? "success" : "warning"} />
                  <Text class="text-sm text-foreground">
                    {s().acp_runtime.version ??
                      t(s().acp_runtime.installed ? "acp.unknownVersion" : "acp.missing")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t(`acp.runtime.source.${s().acp_runtime.source}`)}
                  </Text>
                </View>
                <Badge variant="secondary">{t("acp.runtime.quota")}</Badge>
              </Card>
            </View>
          );
        }}
      </If>
    </Scroll>
  );
}
