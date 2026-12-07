import { computed, Text, View } from "nsh";
import { ageWords } from "../../api/reads";
import type { OperatorApiErrorV1 } from "../../api/write-result";
import type {
  AgentRuntimeSettingsEntryV1,
  AgentUse,
  AgentsSettingsV1,
} from "@rh/core/board/agents-settings";
import { isOperatorMessageKey, t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { Alert, AlertDescription, AlertTitle, Button, Switch } from "../../ui";
import { RhBadge, RhButton, RhCard, RhErrorBanner, RhRadioGroup, RhSectionHeader, RhSpinner, RhStatusDot, type RhRadioOption, type SemanticTone } from "../../legacy-ui";
import {
  formLocked,
  runtimeRowOf,
  saveNeedsReload,
  setDefaultDocs,
  setEnabled,
  setUse,
  type AgentsDraft,
  type AgentsSettingsForm,
  type Row,
  type SettingsSaveState,
} from "./settings-api";

function refusalText(error: OperatorApiErrorV1): {
  readonly message: string;
  readonly next_action: string;
  readonly localized: boolean;
} {
  const message = `settings.error.${error.code}.message`;
  const action = `settings.error.${error.code}.action`;
  const knownMessage = isOperatorMessageKey(message);
  const knownAction = isOperatorMessageKey(action);
  return {
    message: knownMessage ? t(message) : error.message,
    next_action: knownAction ? t(action) : error.next_action,
    localized: knownMessage && knownAction,
  };
}

const INSTALL_TONE: Readonly<Record<AgentRuntimeSettingsEntryV1["installation"]["kind"], SemanticTone>> = {
  available: "ok",
  not_found: "unknown",
  unsupported: "neutral",
  dependency_missing: "warning",
  host_setup_required: "warning",
  probe_failed: "danger",
};

function installText(entry: AgentRuntimeSettingsEntryV1): string {
  const { installation } = entry;
  switch (installation.kind) {
    case "available": {
      const base = t(
        installation.via === "bundled"
          ? "settings.install.bundled"
          : "settings.install.executable",
      );
      return installation.version !== null ? `${base} · ${installation.version}` : base;
    }
    case "unsupported":
      return t("settings.install.unsupported", { reason: installation.reason });
    case "dependency_missing":
      return `${t("settings.install.dependency_missing")} ${installation.package}`;
    default:
      return t(`settings.install.${installation.kind}`);
  }
}

const UNSUPPORTED_REASON = {
  docs: "settings.use.docsIsolationUnverified",
  review: "settings.use.reviewUnsupported",
} as const satisfies Record<AgentUse, OperatorMessageKey>;

function UseToggle(props: {
  readonly use: AgentUse;
  readonly row: Row;
  readonly draft: AgentsDraft;
  readonly locked: boolean;
  readonly onEdit: (change: (draft: AgentsDraft) => AgentsDraft) => void;
}) {
  const on = () =>
    (props.use === "docs" ? props.draft.docs : props.draft.review).includes(props.row.id);
  const enabled = () => props.draft.enabled.includes(props.row.id);
  const unsupported = () =>
    props.row.entry !== null &&
    !(props.use === "review" ? props.row.entry.review_supported : props.row.entry.docs_supported);
  const disabled = () =>
    props.locked ||
    props.row.entry === null ||
    (!on() && (!enabled() || unsupported()));

  return (
    <RhButton
      size="sm"
      variant={on() ? "secondary" : "outline"}
      disabled={disabled()}
      selected={on()}
      label={t(`settings.use.${props.use}`)}
      onPress={() =>
        props.onEdit((current) => setUse(current, props.row.id, props.use, !on()))
      }
    />
  );
}

export function EnableSwitch(props: {
  readonly row: Row;
  readonly draft: AgentsDraft;
  readonly locked: boolean;
  readonly onEdit: (change: (draft: AgentsDraft) => AgentsDraft) => void;
}) {
  const enabled = () => props.draft.enabled.includes(props.row.id);
  const installed = () => props.row.entry?.installation.kind === "available";
  return (
    <If when={installed() || enabled()}>
      <Switch
        checked={enabled()}
        disabled={props.locked || (!enabled() && !installed())}
        accessibilityLabel={t("settings.enable", { runtime: props.row.id })}
        onChange={(on) =>
          props.onEdit((current) => setEnabled(current, props.row.id, on))
        }
      />
    </If>
  );
}

export function HostRuntimeControls(props: {
  readonly form: AgentsSettingsForm;
  readonly id: string;
}) {
  const row = computed(() => runtimeRowOf(props.form, props.id));
  const ready = computed(() => {
    const v = props.form.view();
    return v.kind === "ready" ? v.settings : null;
  });
  const docsAvailable = computed(
    () => ready()?.runtimes.entries.some((entry) => entry.docs_supported) ?? false,
  );

  return (
    <If when={row() && props.form.draft()}>
      <View class="gap-1 items-end shrink-0">
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={docsAvailable()}>
            <UseToggle
              use="docs"
              row={row()!}
              draft={props.form.draft()!}
              locked={formLocked(props.form)}
              onEdit={props.form.edit}
            />
          </If>
          <UseToggle
            use="review"
            row={row()!}
            draft={props.form.draft()!}
            locked={formLocked(props.form)}
            onEdit={props.form.edit}
          />
          <EnableSwitch
            row={row()!}
            draft={props.form.draft()!}
            locked={formLocked(props.form)}
            onEdit={props.form.edit}
          />
        </View>
      </View>
    </If>
  );
}

export function SaveResult(props: {
  readonly save: SettingsSaveState;
  readonly reload: () => void;
  readonly changedElsewhere: boolean;
}) {
  const reloadBtn = () => (
    <Button size="sm" variant="secondary" class="self-start" onPress={props.reload}>
      {t("settings.reload")}
    </Button>
  );

  const refusedDetail = computed(() => {
    if (props.save.kind !== "refused") return "";
    const text = refusalText(props.save.error);
    return `${!text.localized ? `${t("settings.serverText")} ` : ""}${text.message} ${
      text.next_action
    }`.trim();
  });

  return (
    <View>
      <If when={props.save.kind === "reload_required"}>
        <Alert variant="destructive">
          <AlertTitle>{t("write.reload.title")}</AlertTitle>
          <AlertDescription>{t("write.reload.body")}</AlertDescription>
        </Alert>
      </If>

      <If
        when={
          props.save.kind === "refused" &&
          props.save.error.code === "reconcile_required"
        }
      >
        <Alert variant="warning">
          <AlertTitle>{t("settings.reconcile.title")}</AlertTitle>
          <AlertDescription>
            {t("settings.reconcile.body")}
            {reloadBtn()}
          </AlertDescription>
        </Alert>
      </If>

      <If
        when={
          props.save.kind === "refused" &&
          props.save.error.code !== "reconcile_required"
        }
      >
        <Alert variant="destructive">
          <AlertTitle>
            {`${t("settings.refused.title")} · ${
              props.save.kind === "refused" ? props.save.error.code : ""
            }`}
          </AlertTitle>
          <AlertDescription>
            {refusedDetail()}
            <If when={saveNeedsReload(props.save)}>{reloadBtn()}</If>
          </AlertDescription>
        </Alert>
      </If>

      <If when={props.save.kind === "unreachable"}>
        <Alert variant="destructive">
          <AlertTitle>{t("settings.refused.title")}</AlertTitle>
          <AlertDescription>{t("settings.unreachable")}</AlertDescription>
        </Alert>
      </If>

      <If when={props.save.kind === "unreadable"}>
        <Alert variant="warning">
          <AlertTitle>{t("settings.refused.title")}</AlertTitle>
          <AlertDescription>
            {t("settings.unreadable")}
            {reloadBtn()}
          </AlertDescription>
        </Alert>
      </If>

      <If when={props.changedElsewhere}>
        <Alert variant="warning">
          <AlertTitle>{t("settings.changedElsewhere")}</AlertTitle>
          <AlertDescription>{reloadBtn()}</AlertDescription>
        </Alert>
      </If>

      <If when={props.save.kind === "saved"}>
        <Text class="text-sm font-medium text-success-text">
          {props.save.kind === "saved"
            ? props.save.changed === 0
              ? t("settings.savedNone")
              : t("settings.saved", { count: props.save.changed })
            : ""}
        </Text>
      </If>
    </View>
  );
}

function RuntimeGroup(props: {
  readonly title: string;
  readonly rows: readonly Row[];
  readonly draft: AgentsDraft;
  readonly locked: boolean;
  readonly docsAvailable: boolean;
  readonly onEdit: (change: (draft: AgentsDraft) => AgentsDraft) => void;
}) {
  return (
    <If when={props.rows.length > 0}>
      <View class="gap-2">
        <Text class="text-[12px] font-medium text-muted-foreground">{props.title}</Text>
        <View class="border-t border-hairline">
          <Each of={props.rows} key={(row) => row.id}>
            {(row) => (
              <View class="px-3 py-3 flex-row flex-wrap items-center justify-between gap-3 border-b border-hairline">
                <View class="flex-1 min-w-0 gap-1">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-[14px] font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
                      {row().id}
                    </Text>
                    <If when={props.docsAvailable && props.draft.default_docs === row().id}>
                      <RhBadge tone="accent" label={t("settings.default")} />
                    </If>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot
                      tone={row().entry ? INSTALL_TONE[row().entry!.installation.kind] : "neutral"}
                    />
                    <Text class="text-[12px] text-muted-foreground">
                      {row().entry ? installText(row().entry!) : t("settings.install.missing")}
                    </Text>
                  </View>
                </View>

                <View class="flex-row flex-wrap items-center gap-2 shrink-0">
                  <If when={props.docsAvailable}>
                    <UseToggle
                      use="docs"
                      row={row()}
                      draft={props.draft}
                      locked={props.locked}
                      onEdit={props.onEdit}
                    />
                  </If>
                  <UseToggle
                    use="review"
                    row={row()}
                    draft={props.draft}
                    locked={props.locked}
                    onEdit={props.onEdit}
                  />
                  <EnableSwitch
                    row={row()}
                    draft={props.draft}
                    locked={props.locked}
                    onEdit={props.onEdit}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </View>
    </If>
  );
}

export function AgentSettings(props: {
  readonly form: AgentsSettingsForm;
  readonly hostRows: readonly string[];
}) {
  const view = props.form.view;
  const draft = props.form.draft;
  const base = props.form.base;
  const now = () => Date.now();

  const readySettings = computed<AgentsSettingsV1 | null>(() => {
    const v = view();
    return v.kind === "ready" ? v.settings : null;
  });

  const unavailableReason = computed(() => {
    const v = view();
    return v.kind === "unavailable" ? v.reason : null;
  });

  const rows = computed(() => {
    const settings = readySettings();
    if (!settings) return { main: [], extra: [], missing: [] };
    const shown = new Set(
      props.hostRows.filter((id) => runtimeRowOf(props.form, id) !== null),
    );
    const entries = settings.runtimes.entries.filter((entry) => !shown.has(entry.id));
    const listed = new Set(settings.runtimes.entries.map((entry) => entry.id));
    return {
      main: entries
        .filter((entry) => entry.group === "default")
        .map((entry) => ({ id: entry.id, entry })),
      extra: entries
        .filter((entry) => entry.group !== "default")
        .map((entry) => ({ id: entry.id, entry })),
      missing: settings.config.enabled
        .filter((id) => !listed.has(id))
        .map((id) => ({ id, entry: null })),
    };
  });

  const docsAvailable = computed(
    () => readySettings()?.runtimes.entries.some((e) => e.docs_supported) ?? false,
  );
  const changedElsewhere = computed(() => {
    const s = readySettings();
    const b = base();
    return (
      s !== null &&
      b !== null &&
      props.form.request() !== null &&
      props.form.save().kind !== "saving" &&
      s.config.revision !== b.revision
    );
  });

  const defaultDocsOptions = computed<readonly RhRadioOption<string>[]>(() => {
    const s = readySettings();
    const d = draft();
    if (!s || !d) return [];
    const supported = new Set(
      s.runtimes.entries.filter((e) => e.docs_supported).map((e) => e.id),
    );
    const choices = d.docs.filter(
      (id) => supported.has(id) || id === s.config.default_docs,
    );
    return [
      { value: "", label: t("settings.defaultDocs.none") },
      ...choices.map((id) => ({ value: id, label: id })),
    ];
  });

  return (
    <View class="gap-4">
      <If when={view().kind === "loading"}>
        <RhSpinner label={t("settings.pending.title")} />
      </If>

      <If when={unavailableReason()}>
        {(reason) => (
          <RhErrorBanner
            title={t("settings.failed.title")}
            detail={t(`settings.reason.${reason()}`)}
          />
        )}
      </If>

      <If when={readySettings()}>
        {(settings) => (
          <View class="gap-4">
            <If when={settings().runtimes.entries[0]}>
              {(first) => (
                <Text class="text-[12px] text-muted-foreground">
                  {`${t(`settings.capability.stop.${first().capabilities.stop}`)} · ${t(
                    `settings.capability.steer.${first().capabilities.steer}`,
                  )} · ${t(`settings.capability.withdraw.${first().capabilities.withdraw}`)}`}
                </Text>
              )}
            </If>

            <If
              when={
                settings().runtimes.status === "unavailable" &&
                settings().runtimes.reason !== null
              }
            >
              <RhErrorBanner
                tone={
                  settings().runtimes.reason === "collection_pending" ? "info" : "danger"
                }
                title={t(
                  `settings.runtimes.unavailable.${settings().runtimes.reason!}` as OperatorMessageKey,
                )}
              />
            </If>

            <If
              when={
                settings().runtimes.status === "stale" &&
                settings().runtimes.reason !== null &&
                settings().runtimes.collected_at !== null
              }
            >
              <RhErrorBanner
                tone="warning"
                title={t("settings.runtimes.stale", {
                  age: ageWords(settings().runtimes.collected_at!, now()),
                  reason: t(
                    `settings.runtimes.reason.${settings().runtimes.reason!}` as OperatorMessageKey,
                  ),
                })}
              />
            </If>

            <If when={settings().runtimes.status !== "unavailable" && draft() !== null}>
              <View class="gap-4">
                <RuntimeGroup
                  title={t("settings.group.default")}
                  rows={rows().main}
                  draft={draft()!}
                  locked={formLocked(props.form)}
                  docsAvailable={docsAvailable()}
                  onEdit={props.form.edit}
                />
                <RuntimeGroup
                  title={t("settings.group.extra")}
                  rows={rows().extra}
                  draft={draft()!}
                  locked={formLocked(props.form)}
                  docsAvailable={docsAvailable()}
                  onEdit={props.form.edit}
                />
                <RuntimeGroup
                  title={t("settings.group.missing")}
                  rows={rows().missing}
                  draft={draft()!}
                  locked={formLocked(props.form)}
                  docsAvailable={docsAvailable()}
                  onEdit={props.form.edit}
                />

                <If when={docsAvailable()}>
                  <View class="gap-2">
                    <Text class="text-[14px] font-medium text-strong">
                      {t("settings.defaultDocs.title")}
                    </Text>
                    <If
                      when={draft()!.docs.length > 0}
                      else={
                        <Text class="text-[12px] text-muted-foreground">
                          {t("settings.defaultDocs.empty")}
                        </Text>
                      }
                    >
                      <RhRadioGroup
                        options={defaultDocsOptions()}
                        value={draft()!.default_docs ?? ""}
                        disabled={formLocked(props.form)}
                        onChange={(val) =>
                          props.form.edit((cur) =>
                            setDefaultDocs(cur, val === "" ? null : val),
                          )
                        }
                      />
                    </If>
                  </View>
                </If>

                <SaveResult
                  save={props.form.save()}
                  reload={props.form.reload}
                  changedElsewhere={changedElsewhere()}
                />

                <View class="flex-row flex-wrap items-center gap-3 border-t border-hairline pt-4">
                  <RhButton
                    testID="save-agents-settings"
                    variant="primary"
                    busy={props.form.save().kind === "saving"}
                    disabled={props.form.request() === null || formLocked(props.form)}
                    label={
                      props.form.save().kind === "saving"
                        ? t("settings.saving")
                        : t("settings.save")
                    }
                    onPress={props.form.submit}
                  />
                  <RhButton
                    variant="ghost"
                    disabled={props.form.request() === null || formLocked(props.form)}
                    label={t("settings.discard")}
                    onPress={props.form.discard}
                  />
                  <If when={props.form.request() !== null && !formLocked(props.form)}>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("settings.unsaved")}
                    </Text>
                  </If>
                </View>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
