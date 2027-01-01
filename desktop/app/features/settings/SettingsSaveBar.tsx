import { Text, View, type JSX } from "nsh";
import { settingRefusalText } from "../../api/refusal-text";
import { t } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Button } from "../../ui";
import { formLocked, saveNeedsReload, type SettingsForm, type SettingsSaveState } from "./settings-api";

function SaveResult(props: {
  readonly save: SettingsSaveState;
  readonly reload: () => void;
  readonly changedElsewhere: boolean;
}) {
  const refusal = () => (props.save.kind === "refused" ? props.save.error.code : null);
  const reloadBtn = () => (
    <Button size="sm" variant="secondary" class="self-start" onPress={props.reload}>
      {t("settings.reload")}
    </Button>
  );

  return (
    <>
      <If when={props.save.kind === "reload_required"}>
        <Alert variant="destructive">
          <AlertTitle>{t("write.reload.title")}</AlertTitle>
          <AlertDescription>{t("write.reload.body")}</AlertDescription>
        </Alert>
      </If>

      <If when={refusal() === "reconcile_required"}>
        <Alert variant="warning">
          <AlertTitle>{t("settings.reconcile.title")}</AlertTitle>
          <AlertDescription>
            {t("settings.reconcile.body")}
            {reloadBtn()}
          </AlertDescription>
        </Alert>
      </If>

      <If when={refusal() !== null && refusal() !== "reconcile_required"}>
        <Alert variant="destructive">
          <AlertTitle>{t("settings.refused.title")}</AlertTitle>
          <AlertDescription>
            {refusal() === null ? "" : settingRefusalText(refusal()!)}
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
    </>
  );
}

/**
 * The foot of a settings area whose edits save together. It stays in view while the area scrolls, and it shows only
 * with an edit, the result of a save or a reason that blocks a save.
 */
export function SettingsSaveBar<S, C, D, R>(props: {
  readonly testID: string;
  readonly form: SettingsForm<S, C, D, R>;
  /** What the edits change, in words. */
  readonly summary: string;
  /** An alert that says why the edits cannot be saved. */
  readonly blocked?: JSX.Element;
  readonly isBlocked?: boolean;
}) {
  const dirty = () => props.form.request() !== null;
  return (
    <If when={dirty() || props.isBlocked || props.form.save().kind !== "idle" || props.form.changedElsewhere()}>
      <View testID={`${props.testID}-bar`} class="shrink-0 border-t border-hairline bg-background px-8 py-3">
        <View class="w-full max-w-3xl gap-3">
          <SaveResult save={props.form.save()} reload={props.form.reload} changedElsewhere={props.form.changedElsewhere()} />
          {props.blocked}
          <If when={dirty()}>
            <View class="flex-row flex-wrap items-center justify-between gap-3">
              <Text class="text-xs text-muted-foreground">{props.summary}</Text>
              <View class="flex-row items-center gap-2">
                <Button size="sm" variant="ghost" disabled={formLocked(props.form)} onPress={props.form.discard}>
                  {t("settings.discard")}
                </Button>
                <Button
                  testID={props.testID}
                  size="sm"
                  loading={props.form.save().kind === "saving"}
                  disabled={formLocked(props.form) || props.isBlocked}
                  onPress={props.form.submit}
                >
                  {props.form.save().kind === "saving" ? t("settings.saving") : t("settings.save")}
                </Button>
              </View>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
}
