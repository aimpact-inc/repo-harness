import { cleanup, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { automaticPmBrain, type PmBrainChoice, type PmConfigurationDiscovery } from "@rh/core/operator/pm-configuration";
import { decodeRepositoryOnboardingFacts, repositoryOnboardingFactsPath } from "@rh/core/operator/repository-onboarding";
import { getJson } from "../../api/client";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Spinner } from "../../ui";
import { PmBrainPicker, sameBrain, standingBrain } from "./PmBrainPicker";
import { agentName } from "./PmWelcome";
import { applyProjectPm, discoverProjectPm, keepAsFirstChoice, readProjectPm, type PmRequest } from "./pm-configure";

const INVALID = new Set(["config_invalid", "config_is_link", "config_binding_mismatch", "pm_identity_conflict"]);
// pmConfigurationWriteRoute maps only these domain errors to OperatorWriteRefusal.
// The audit runner durably records them as a known no-write result; a later user retry
// needs a new ID. Transport errors, busy, malformed responses, and reconcile_required
// do not establish that fact and must retain the original request ID.
const DEFINITIVE_REFUSALS = new Set([...INVALID, "owner_required", "invalid_request", "project_unverified", "revision_conflict", "write_unavailable"]);

type Shown =
  | { readonly kind: "working" }
  /** The project has a PM, and the conversation with it cannot be read. */
  | { readonly kind: "configured" }
  | { readonly kind: "choose"; readonly found: PmConfigurationDiscovery }
  | { readonly kind: "nobody" }
  | { readonly kind: "no-github" }
  | { readonly kind: "trouble"; readonly words: OperatorMessageKey };

/**
 * A project without a PM gets the one that this computer starts with, and its conversation opens. The question shows only
 * when nobody was chosen on this computer yet, or that one is gone. A PM that the project has is never replaced.
 */
export function PmConnect(props: {
  readonly origin: string;
  readonly repositoryId: string;
  readonly onConnected: () => void;
  readonly onEnvironment?: () => void;
}) {
  const shown = signal<Shown>({ kind: "working" });
  const picked = signal<PmBrainChoice | null>(null);
  const { origin, repositoryId } = props;
  let busy = false, ended = false;
  let pending: PmRequest | null = null;
  cleanup(() => { ended = true; });
  const show = (next: Shown) => { if (!ended) shown.set(next); };

  const apply = async (found: PmConfigurationDiscovery, brain: PmRequest["brain"]) => {
    show({ kind: "working" });
    // Keep the exact id and selection while a native write outcome is unresolved.
    const request = pending ??= { id: OperatorHost.randomUuid(), revision: found.settings.config_revision, brain, localOnly: found.settings.github === null };
    const answer = await applyProjectPm(repositoryId, request);
    if (ended) return;
    if (answer.state === "ok") {
      pending = null;
      if (found.default_brain === null) void keepAsFirstChoice(request.brain);
      show({ kind: "configured" });
      props.onConnected();
      return;
    }
    if (answer.state === "refused" && DEFINITIVE_REFUSALS.has(answer.error.code)) pending = null;
    show({ kind: "trouble", words: answer.state === "refused" && INVALID.has(answer.error.code) ? "pm.connect.configInvalid" : "pm.connect.recheck" });
  };
  /** True only for a project that has no GitHub remote. A failed GitHub read never makes a project local. */
  const withoutRemote = async () => {
    const facts = await getJson(origin, repositoryOnboardingFactsPath(repositoryId), decodeRepositoryOnboardingFacts);
    return facts.ok && facts.data.repository_id === repositoryId && facts.data.github === "local_only";
  };
  const look = async (localOnly: boolean): Promise<void> => {
    const own = await readProjectPm(repositoryId, localOnly);
    if (ended) return;
    if (own.state !== "ok") {
      if (own.state === "refused" && own.code === "project_unverified" && !localOnly) {
        const local = await withoutRemote();
        if (!ended) return local ? look(true) : show({ kind: "no-github" });
        return;
      }
      show({ kind: "trouble", words: own.state === "refused" && INVALID.has(own.code) ? "pm.connect.configInvalid" : "pm.connect.failed" });
      return;
    }
    if (own.value.pm !== null) {
      pending = null;
      show({ kind: "configured" });
      props.onConnected();
      return;
    }
    const read = await discoverProjectPm(repositoryId, localOnly);
    if (ended) return;
    if (read.state !== "ok") return show({ kind: "trouble", words: "pm.connect.failed" });
    const found = read.value;
    if (found.settings.pm !== null) return look(localOnly);
    if (pending !== null) {
      if (pending.revision === found.settings.config_revision && pending.localOnly === (found.settings.github === null)) return apply(found, pending.brain);
      pending = null;
      return show({ kind: "trouble", words: "pm.connect.recheck" });
    }
    const brain = automaticPmBrain(found);
    if (brain) return apply(found, brain);
    show(found.choices.length === 0 ? { kind: "nobody" } : { kind: "choose", found });
  };
  const connect = async (localOnly = pending?.localOnly === true) => {
    if (busy) return;
    busy = true;
    show({ kind: "working" });
    try { await look(localOnly); }
    catch { show({ kind: "trouble", words: "pm.connect.failed" }); }
    finally { busy = false; }
  };
  void Promise.resolve().then(() => { if (!ended) void connect(); });

  const choosing = () => { const now = shown(); return now.kind === "choose" ? now.found : null; };
  const answer = () => standingBrain(choosing()?.choices ?? [], picked());
  const words = (): OperatorMessageKey | null => {
    const now = shown();
    return now.kind === "trouble" ? now.words : now.kind === "nobody" ? "pm.onboard.nobodyTitle" : now.kind === "no-github" ? "pm.connect.noGithub"
      : now.kind === "configured" ? "pm.unread" : null;
  };
  return (
    <View testID="pm-connect-state" class="min-h-0 flex-1 items-center justify-center gap-4 px-4">
      <If when={shown().kind === "working"}><Spinner label={t("pm.connect.working")} /></If>
      <If when={choosing()}>
        {(found) => <>
          <Text role="header" class="text-center text-lg font-semibold text-strong">{t("pm.connect.choose")}</Text>
          <PmBrainPicker compact choices={found().choices} value={answer()} disabled={false} onChange={picked.set} />
          <If when={answer()}>
            {(brain) => <Button testID="pm-connect-use" onPress={() => {
              const now = choosing();
              if (now && now.choices.some((choice) => sameBrain(choice, brain()))) void apply(now, brain());
            }}>{t("pm.onboard.useBrain", { name: agentName(brain().harness) })}</Button>}
          </If>
          <If when={found().default_brain === null}><Text class="text-center text-xs text-muted-foreground">{t("pm.onboard.brainBody")}</Text></If>
        </>}
      </If>
      <If when={words()}>
        {(key) => <>
          <Text testID="pm-unread" role="alert" class="text-center text-sm text-muted-foreground">{t(key())}</Text>
          <View class="flex-row flex-wrap justify-center gap-2">
            <If when={shown().kind === "nobody" && props.onEnvironment !== undefined}>
              <Button testID="pm-connect-environment" size="sm" onPress={() => props.onEnvironment?.()}>{t("pm.onboard.toEnvironment")}</Button>
            </If>
            <Button testID="pm-connect" size="sm" variant="outline" onPress={() => void connect()}>{t("pm.onboard.retry")}</Button>
            <If when={shown().kind === "no-github"}>
              <Button testID="pm-connect-local" size="sm" variant="ghost" onPress={() => void connect(true)}>{t("pm.connect.localAction")}</Button>
            </If>
          </View>
        </>}
      </If>
    </View>
  );
}
