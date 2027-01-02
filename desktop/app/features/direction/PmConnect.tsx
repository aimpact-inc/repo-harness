import { cleanup, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { automaticPmBrain, decodePmConfigurationDiscovery, decodePmConfigurationResult, pmConfigurationPath, type PmBrainChoice, type PmConfigurationDiscovery } from "@rh/core/operator/pm-configuration";
import { postDecodedWrite } from "../../api/write-result";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Card } from "../../ui";

const INVALID = new Set(["config_invalid", "config_is_link", "config_binding_mismatch", "pm_identity_conflict"]);
// pmConfigurationWriteRoute maps only these domain errors to OperatorWriteRefusal.
// The audit runner durably records them as a known no-write result; a later user retry
// needs a new ID. Transport errors, busy, malformed responses, and reconcile_required
// do not establish that fact and must retain the original request ID.
const DEFINITIVE_REFUSALS = new Set([...INVALID, "owner_required", "invalid_request", "project_unverified", "revision_conflict", "write_unavailable"]);

export function PmConnectCard(props: { readonly repositoryId: string; readonly onConnected: () => void }) {
  const busy = signal(false), found = signal<PmConfigurationDiscovery | null>(null);
  const status = signal<OperatorMessageKey | null>(null);
  let ended = false;
  const pending = signal<{ readonly id: string; readonly revision: string; readonly brain: PmBrainChoice; readonly localOnly: boolean } | null>(null);
  cleanup(() => { ended = true; });
  const path = pmConfigurationPath(props.repositoryId);
  const apply = async (discovery: PmConfigurationDiscovery, brain: PmBrainChoice) => {
    if (ended) return;
    busy.set(true);
    found.set(null);
    status.set(null);
    try {
      // Keep the exact id and selection while a native write outcome is unresolved.
      const request = pending() ?? { id: OperatorHost.randomUuid(), revision: discovery.settings.config_revision, brain, localOnly: discovery.settings.github === null };
      pending.set(request);
      const result = await postDecodedWrite(`${path}/apply`, {
        expected_revision: request.revision,
        ...(request.localOnly ? { local_only: true } : {}),
        brains: [{ harness: request.brain.harness, model: request.brain.model }],
      }, raw => {
        const result = decodePmConfigurationResult(raw, props.repositoryId);
        if ((result.github === null) !== request.localOnly) throw new Error("PM configuration scope changed");
        return result;
      }, request.id);
      if (ended) return;
      if (result.state === "ok") {
        pending.set(null);
        status.set("pm.connect.configured");
        props.onConnected();
      } else {
        if (result.state === "refused" && DEFINITIVE_REFUSALS.has(result.error.code)) pending.set(null);
        // For uncertain results, the next click reads the current revision first, then uses the same audit ID.
        status.set(result.state === "refused" && INVALID.has(result.error.code) ? "pm.connect.configInvalid" : "pm.connect.recheck");
      }
    } finally { if (!ended) busy.set(false); }
  };
  const connect = async (localOnly = false) => {
    if (busy() || (pending() !== null && pending()!.localOnly !== localOnly)) return;
    busy.set(true);
    status.set(null);
    found.set(null);
    try {
      const reply = await OperatorHost.postWrite(`${path}/read`, JSON.stringify({ discover_brains: true, ...(localOnly ? { local_only: true } : {}) }));
      if (ended) return;
      const raw = JSON.parse(reply.body);
      if (reply.status !== 200) {
        status.set(INVALID.has(raw?.error?.code) ? "pm.connect.configInvalid" : "pm.connect.failed");
        return;
      }
      const discovery = decodePmConfigurationDiscovery(raw, props.repositoryId);
      if (localOnly && discovery.settings.github !== null) throw new Error("PM local configuration scope changed");
      if (discovery.settings.pm !== null) {
        pending.set(null);
        status.set("pm.connect.configured");
        props.onConnected();
        return;
      }
      const request = pending();
      if (request !== null) {
        if (request.revision !== discovery.settings.config_revision || request.localOnly !== (discovery.settings.github === null)) {
          pending.set(null);
          status.set("pm.connect.recheck");
          return;
        }
        // Read proved PM is still absent; retrying the exact request lets the audit owner
        // return its prior answer without submitting a duplicate write.
        await apply(discovery, request.brain);
        return;
      }
      const brain = automaticPmBrain(discovery);
      if (brain) await apply(discovery, brain);
      else if (discovery.choices.length === 0) status.set("pm.connect.noBrains");
      else { found.set(discovery); status.set("pm.connect.choose"); }
    } catch { if (!ended) status.set("pm.connect.failed"); }
    finally { if (!ended) busy.set(false); }
  };
  return (
    <Card size="sm" class="gap-2">
      <Button testID="pm-connect" size="sm" disabled={busy() || pending()?.localOnly === true} onPress={() => void connect()}>{t("pm.connect.action")}</Button>
      <Button testID="pm-connect-local" size="sm" variant="outline" disabled={busy() || pending()?.localOnly === false} onPress={() => void connect(true)}>{t("pm.connect.localAction")}</Button>
      <Text class="text-xs text-muted-foreground">{t("pm.connect.localHint")}</Text>
      <If when={status()}>{(message) => <Text class="text-xs text-muted-foreground">{t(message())}</Text>}</If>
      <If when={found()}>{(discovery) => <View class="gap-1">
        <Text testID="pm-connect-scope" class="text-xs text-muted-foreground">{discovery().settings.github === null ? t("pm.scope.local") : t("pm.scope.github", {repo: discovery().settings.github!})}</Text>
        <Each of={discovery().choices} key={choice => JSON.stringify([choice.harness, choice.model])}>
          {(choice) => <Button testID={`pm-connect-brain-${choice().harness}-${choice().model}`} size="sm" variant="outline" disabled={busy()}
            onPress={() => { if (!busy()) void apply(discovery(), choice()); }}>{choice().harness}: {choice().model}</Button>}
        </Each>
      </View>}</If>
    </Card>
  );
}
