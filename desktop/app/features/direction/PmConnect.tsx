import { cleanup, effect, signal, Text, View } from "nsh";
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

export function PmConnectCard(props: { readonly auto: boolean; readonly repositoryId: string; readonly onConnected: () => void }) {
  const busy = signal(false), found = signal<PmConfigurationDiscovery | null>(null);
  const status = signal<OperatorMessageKey | null>(null);
  let ended = false;
  let pending: { readonly id: string; readonly revision: string; readonly brain: PmBrainChoice } | null = null;
  cleanup(() => { ended = true; });
  const path = pmConfigurationPath(props.repositoryId);
  const apply = async (discovery: PmConfigurationDiscovery, brain: PmBrainChoice) => {
    if (ended) return;
    busy.set(true);
    found.set(null);
    status.set(null);
    try {
      // Keep the exact id and selection while a native write outcome is unresolved.
      const request = pending ?? { id: OperatorHost.randomUuid(), revision: discovery.settings.config_revision, brain };
      pending = request;
      const result = await postDecodedWrite(`${path}/apply`, {
        expected_revision: request.revision,
        brains: [{ harness: request.brain.harness, model: request.brain.model }],
      }, raw => decodePmConfigurationResult(raw, props.repositoryId), request.id);
      if (ended) return;
      if (result.state === "ok") {
        pending = null;
        status.set("pm.connect.configured");
        props.onConnected();
      } else {
        if (result.state === "refused" && DEFINITIVE_REFUSALS.has(result.error.code)) pending = null;
        // For uncertain results, the next click reads the current revision first, then uses the same audit ID.
        status.set(result.state === "refused" && INVALID.has(result.error.code) ? "pm.connect.configInvalid" : "pm.connect.recheck");
      }
    } finally { if (!ended) busy.set(false); }
  };
  const connect = async () => {
    if (ended || busy()) return;
    busy.set(true);
    status.set(null);
    found.set(null);
    try {
      const reply = await OperatorHost.postWrite(`${path}/read`, JSON.stringify({ discover_brains: true }));
      if (ended) return;
      const raw = JSON.parse(reply.body);
      if (reply.status !== 200) {
        status.set(INVALID.has(raw?.error?.code) ? "pm.connect.configInvalid" : "pm.connect.failed");
        return;
      }
      const discovery = decodePmConfigurationDiscovery(raw, props.repositoryId);
      if (discovery.settings.pm !== null) {
        pending = null;
        status.set("pm.connect.configured");
        props.onConnected();
        return;
      }
      if (pending !== null) {
        if (pending.revision !== discovery.settings.config_revision) {
          pending = null;
          status.set("pm.connect.recheck");
          return;
        }
        // Read proved PM is still absent; retrying the exact request lets the audit owner
        // return its prior answer without submitting a duplicate write.
        await apply(discovery, pending.brain);
        return;
      }
      const brain = automaticPmBrain(discovery);
      if (brain) await apply(discovery, brain);
      else if (discovery.choices.length === 0) status.set("pm.connect.noBrains");
      else {
        const defaults = discovery.choices.filter(choice => choice.preferred);
        found.set(defaults.length ? { ...discovery, choices: defaults } : discovery);
        status.set("pm.connect.choose");
      }
    } catch { if (!ended) status.set("pm.connect.failed"); }
    finally { if (!ended) busy.set(false); }
  };
  let started = false;
  effect(() => {
    if (props.auto && !started) {
      started = true;
      void Promise.resolve().then(connect);
    }
  });
  return (
    <Card size="sm" class="gap-2">
      <Button testID="pm-connect" size="sm" loading={busy()} disabled={busy()} onPress={() => void connect()}>{t("pm.connect.action")}</Button>
      <If when={status()}>{(message) => <Text class="text-xs text-muted-foreground">{t(message())}</Text>}</If>
      <If when={found()}>{(discovery) => <View class="gap-1">
        <Each of={discovery().choices} key={choice => JSON.stringify([choice.harness, choice.model])}>
          {(choice) => <Button testID={`pm-connect-brain-${choice().harness}-${choice().model}`} size="sm" variant="outline" disabled={busy()}
            onPress={() => { if (!busy()) void apply(discovery(), choice()); }}>{choice().harness}: {choice().model}</Button>}
        </Each>
      </View>}</If>
    </Card>
  );
}
