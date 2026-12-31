import { cleanup, effect, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { decodePmConfigurationView, decodePmConfigurationResult, pmConfigurationPath } from "@rh/core/operator/pm-configuration";
import { postDecodedWrite } from "../../api/write-result";
import { t } from "../../i18n";
import { Alert, AlertDescription, Badge, Button, Card, CardHeader, CardTitle, Input } from "../../ui";
import { createPmConfigurationForm, pmDraftRequest, type PmConfigurationFormState, type PmConfigurationPorts } from "./pm-configuration-form";

const nativePorts: PmConfigurationPorts = {
  async read(id) {
    const reply = await OperatorHost.postWrite(`${pmConfigurationPath(id)}/read`, "{}");
    return reply.status === 200 ? decodePmConfigurationView(JSON.parse(reply.body), id) : null;
  },
  apply: (id, request) => postDecodedWrite(`${pmConfigurationPath(id)}/apply`, { ...request }, raw => decodePmConfigurationResult(raw, id)),
};

export function PmConfigurationControl(props: { readonly origin: string | null; readonly repositoryId: string; readonly repositoryLabel: string; readonly ports?: PmConfigurationPorts }) {
  const formState = signal<PmConfigurationFormState>({ project: null, view: null, rows: [], phase: "idle" });
  const form = createPmConfigurationForm(props.ports ?? nativePorts, value => formState.set(value));
  cleanup(form.dispose);
  effect(() => { void form.load(props.origin ? props.repositoryId : null); });
  const busy = () => formState().phase === "loading" || formState().phase === "saving";
  const canEdit = () => formState().view !== null && !busy();

  return (
    <Card size="sm" testID="pm-configuration-card">
      <CardHeader class="flex-row items-center justify-between gap-3">
        <CardTitle>{t("pmConfig.title")}</CardTitle>
        <Badge variant="outline">{props.repositoryLabel}</Badge>
      </CardHeader>
      <Text class="text-sm text-muted-foreground">{t("pmConfig.description")}</Text>
      <If when={formState().view?.pm}>
        {pm => <Text class="text-xs text-muted-foreground">{t("pmConfig.identity", {id: pm().pm_id})}</Text>}
      </If>
      <If when={formState().view !== null}>
        <Each of={formState().rows} key={row => row.key}>
          {(row) => (
            <View class="gap-1">
              <Text class="text-xs text-muted-foreground">{t("pmConfig.position", {position: formState().rows.findIndex(item => item.key === row().key) + 1})}</Text>
              <View class="flex-row flex-wrap gap-2 items-center">
                <Input size="sm" class="w-32" mono autoCorrect={false} accessibilityLabel={t("pmConfig.harness")}
                  value={row().harness} placeholder={t("pmConfig.harness")} disabled={!canEdit()}
                  onChange={event => form.edit(row().key, "harness", event.value)} />
                <Input size="sm" class="flex-1 min-w-32" mono autoCorrect={false} accessibilityLabel={t("pmConfig.model")}
                  value={row().model} placeholder={t("pmConfig.model")} disabled={!canEdit()}
                  onChange={event => form.edit(row().key, "model", event.value)} />
                <Button size="sm" variant="outline" disabled={!canEdit() || formState().rows[0]?.key === row().key} onPress={() => form.move(row().key, -1)}>{t("pmConfig.up")}</Button>
                <Button size="sm" variant="outline" disabled={!canEdit() || formState().rows.at(-1)?.key === row().key} onPress={() => form.move(row().key, 1)}>{t("pmConfig.down")}</Button>
                <Button size="sm" variant="outline" disabled={!canEdit()} onPress={() => form.remove(row().key)}>{t("pmConfig.remove")}</Button>
              </View>
            </View>
          )}
        </Each>
        <If when={pmDraftRequest(formState()) === null}><Text class="text-xs text-muted-foreground">{t("pmConfig.invalid")}</Text></If>
        <View class="flex-row gap-2 items-center">
          <Button size="sm" variant="outline" disabled={!canEdit() || formState().rows.length >= 32} onPress={form.add}>{t("pmConfig.add")}</Button>
          <Button size="sm" disabled={!canEdit() || pmDraftRequest(formState()) === null} onPress={() => void form.save()}>{t("settings.save")}</Button>
        </View>
      </If>
      <Button size="sm" variant="outline" disabled={busy() || !props.origin} onPress={() => void form.load(props.repositoryId)}>{t("settings.reload")}</Button>
      <If when={formState().phase === "saved"}><Text class="text-sm text-success-text">{t("pmConfig.saved")}</Text></If>
      <If when={formState().phase === "unavailable" || formState().phase === "not_confirmed"}>
        <Alert variant="warning"><AlertDescription>{formState().phase === "unavailable" ? t("pmConfig.unavailable") : t("pmConfig.notConfirmed")}</AlertDescription></Alert>
      </If>
      <If when={busy()}><Text class="text-sm text-muted-foreground">{t(formState().phase === "saving" ? "settings.saving" : "pmConfig.loading")}</Text></If>
    </Card>
  );
}
