import { cleanup, effect, signal, Storage, Text, untracked, View, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { PM_DEFAULT_BRAIN_PATH, decodePmDefaultBrainDiscovery, decodePmDefaultBrainResult, type PmDefaultBrainDiscovery } from "@rh/core/operator/pm-default-brain";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import type { OperatorStore } from "../../api/client";
import { toolsLocation } from "../../api/location";
import { postDecodedWrite } from "../../api/write-result";
import { t } from "../../i18n";
import { NewProjectDialog } from "../../shell/NewProjectDialog";
import { createOpenRepository, OpenRepositoryDialog } from "../../shell/OpenRepository";
import { Button, Icon } from "../../ui";
import { PmBrainPicker, sameBrain, standingBrain, type PmBrain } from "./PmBrainPicker";
import { createPmTeam, PmTeam } from "./PmTeam";
import { agentName, PmWelcome } from "./PmWelcome";
import { seatChoices } from "./pm-team";

const DEFERRED = "repo-harness:pm-onboarding-deferred";
const DEFINITIVE_REFUSALS = new Set(["invalid_request", "owner_required", "revision_conflict", "brain_unavailable", "brain_discovery_unavailable", "config_invalid", "write_unavailable"]);
type Host = { readonly origin: string };
interface Pending { readonly id: string; readonly revision: string; readonly brain: PmBrain }

/** The second question of the first use. It passes with one press. */
function TeamStep(props: { readonly origin: string; readonly choices: readonly PmBrainChoice[]; readonly onTeamless: (teamless: boolean) => void; readonly onDone: () => void }) {
  const team = createPmTeam(() => props.origin, () => props.choices);
  effect(() => { const teamless = team.teamless(); untracked(() => props.onTeamless(teamless)); });
  const go = () => void team.save().then((saved) => { if (saved) props.onDone(); });
  return (
    <View testID="pm-onboard-seats" class="w-full max-w-xl items-center gap-6">
      <PmTeam team={team} />
      <If when={team.unsure()}>
        <Text role="alert" class="text-center text-sm text-warning-text">{t("pm.onboard.unsure")}</Text>
      </If>
      <View class="flex-row flex-wrap items-center justify-center gap-2">
        <If when={team.unsure()} else={<If when={team.ranges() !== null && team.routes().length > 0}>
          <Button testID="pm-onboard-seats-save" size="lg" loading={team.form.save().kind === "saving"} disabled={team.blocked() || team.locked()} onPress={go}>{t("pm.onboard.next")}</Button>
        </If>}>
          <Button testID="pm-onboard-seats-retry" size="lg" onPress={team.retry}>{t("pm.onboard.retry")}</Button>
        </If>
        <If when={team.changed() || team.routes().length === 0 || team.unsure()}>
          <Button testID="pm-onboard-seats-skip" size="lg" variant="ghost" disabled={team.saving()} onPress={props.onDone}>{t("pm.onboard.skipSeats")}</Button>
        </If>
      </View>
    </View>
  );
}

/**
 * The first use of this computer: who is the PM, who writes and who checks, then the first project. What it shows comes
 * from the facts, not from a saved step: no project yet, and whether a PM was chosen. With a project it never shows.
 */
export function PmOnboarding(props: {
  readonly store: OperatorStore;
  readonly host: Accessor<Host | null>;
  /** The questions own the screen: the page under them waits. */
  readonly onShown?: (shown: boolean) => void;
  readonly onReady: (id: string) => void;
}) {
  const deferred = signal<boolean | null>(null);
  const known = signal<PmDefaultBrainDiscovery | null>(null);
  /** The agents of this computer, after a look at them. */
  const found = signal<PmDefaultBrainDiscovery | null>(null);
  const picked = signal<PmBrainChoice | null>(null);
  const busy = signal(false), saving = signal(false), failed = signal(false);
  const team = signal(false), teamless = signal(false), newProject = signal(false);
  const welcomed = signal(false);
  const pending = signal<Pending | null>(null);
  let live = true, sequence = 0;
  cleanup(() => { live = false; sequence++; });
  void Storage.getItem(DEFERRED).catch(() => null).then((value) => { if (live) deferred.set(value === "yes"); });

  const workspace = () => props.store.location().workspace;
  const registered = () => {
    const seen = props.store.registryObservation(), host = props.host();
    return seen && host && seen.hostEpoch === host ? seen.repositories : null;
  };
  /** A registered folder that is away for now is not a first use. */
  const firstUse = () => registered()?.length === 0 && props.store.staleRegistrations() === 0;
  const read = async (host: Host, discover: boolean) => {
    const reply = await OperatorHost.postWrite(`${PM_DEFAULT_BRAIN_PATH}/read`, JSON.stringify(discover ? { discover_brains: true } : {}));
    if (reply.status !== 200) throw new Error("pm_default_brain_unavailable");
    if (props.host() !== host) throw new Error("host_changed");
    return decodePmDefaultBrainDiscovery(JSON.parse(reply.body));
  };
  /** Runs one read or write. A later one, or another host, takes its place. */
  const run = async (work: (host: Host, current: () => boolean) => Promise<void>) => {
    const host = props.host();
    if (!host) return;
    const attempt = ++sequence;
    const current = () => live && sequence === attempt && props.host() === host;
    busy.set(true);
    failed.set(false);
    try { await work(host, current); }
    catch { if (current()) failed.set(true); }
    finally { if (live && sequence === attempt) { busy.set(false); saving.set(false); } }
  };
  const look = () => run(async (host, current) => {
    const value = await read(host, true);
    if (!current()) return;
    known.set(value);
    found.set(value);
  });
  let loaded: Host | null = null;
  effect(() => {
    const host = props.host();
    if (!host || deferred() !== false || !firstUse() || loaded === host) return;
    loaded = host;
    untracked(() => {
      for (const reset of [known, found, picked, pending]) reset.set(null);
      for (const off of [team, teamless, newProject, welcomed]) off.set(false);
      void run(async (own, current) => {
        const value = await read(own, false);
        if (!current()) return;
        known.set(value);
        if (value.brain === null) void look();
      });
    });
  });

  const visible = () => {
    const at = workspace();
    return deferred() === false && firstUse() && props.store.code() === null && (at === "home" || at === "pm" || at === "chat" || at === "board")
      && (known() !== null || failed());
  };
  effect(() => { const shown = visible(); untracked(() => props.onShown?.(shown)); });
  const step = (): "brain" | "team" | "project" => known()?.brain === null || known() === null ? "brain" : team() ? "team" : "project";
  const nobody = () => step() === "brain" && !busy() && !failed() && found()?.choices.length === 0;
  // Somebody who comes back from Environment may have installed an agent.
  let left = false;
  effect(() => {
    const shown = visible();
    untracked(() => {
      if (!shown) left = nobody();
      else if (left) { left = false; void look(); }
    });
  });

  /** An unconfirmed write keeps its own answer until the next read settles it. */
  const answer = (): PmBrain | null => pending()?.brain ?? standingBrain(found()?.choices ?? [], picked());
  const apply = (brain: PmBrain) => run(async (host, current) => {
    saving.set(true);
    const before = pending();
    // The backend checks the choice again. Only an unresolved previous write needs a new read of what is stored.
    const stored = before ? await read(host, false) : known()!;
    if (!current()) return;
    if (stored.brain !== null) {
      // A PM that is stored by now is never replaced here.
      known.set(stored);
      team.set(before !== null && sameBrain(stored.brain, before.brain));
      pending.set(null);
      return;
    }
    if (before && before.revision !== stored.revision) { pending.set(null); failed.set(true); return; }
    const request = before ?? { id: OperatorHost.randomUuid(), revision: stored.revision, brain: { harness: brain.harness, model: brain.model } };
    pending.set(request);
    const reply = await postDecodedWrite(`${PM_DEFAULT_BRAIN_PATH}/apply`, { expected_revision: request.revision, brain: request.brain }, decodePmDefaultBrainResult, request.id);
    if (!current()) return;
    if (reply.state === "ok" && sameBrain(reply.value.brain, request.brain)) {
      pending.set(null);
      known.set({ ...stored, brain: reply.value.brain, revision: reply.value.revision });
      team.set(true);
      return;
    }
    if (reply.state === "refused" && DEFINITIVE_REFUSALS.has(reply.error.code)) pending.set(null);
    failed.set(true);
  });
  const retry = () => {
    const held = pending();
    if (held) void apply(held.brain);
    else void look();
  };
  const skip = () => {
    deferred.set(true);
    void Storage.setItem(DEFERRED, "yes").catch(() => {});
  };
  const ready = (id: string) => { if (live) { welcomed.set(true); props.onReady(id); } };
  const folder = createOpenRepository(props.store, props.host, ready);

  const title = () => {
    switch (step()) {
      case "team": return t(teamless() ? "pm.onboard.joinTitle" : "pm.onboard.teamTitle");
      case "project": return t("pm.onboard.firstTitle");
      default: return t(nobody() ? "pm.onboard.nobodyTitle" : "pm.onboard.brainTitle");
    }
  };
  const subtitle = () => step() === "team" ? null : step() === "project" ? t("pm.onboard.projectBody")
    : nobody() ? t("pm.onboard.nobodyBody") : found() === null && !failed() ? t("pm.onboard.looking") : t("pm.onboard.brainBody");

  return <>
    <If when={welcomed() && workspace() === "pm" && props.store.code() === null}>
      <View class="px-4 pt-2 flex-row items-center gap-2">
        <Text class="flex-1 text-xs text-muted-foreground">{t("pm.onboard.connectorsOptional")}</Text>
        <Button testID="pm-onboard-connectors" size="sm" variant="outline" onPress={() => props.store.navigate(toolsLocation("connectors"))}>{t("tools.tab.connectors")}</Button>
        <Button size="sm" variant="ghost" onPress={() => welcomed.set(false)}>{t("pm.onboard.later")}</Button>
      </View>
    </If>
    <If when={visible()}>
      <PmWelcome testID="pm-onboarding" title={title()} subtitle={subtitle()}
        aside={<Button testID="pm-onboard-defer" size="sm" variant="ghost" disabled={saving()} onPress={skip}>{t("pm.onboard.later")}</Button>}>
        <If when={step() === "brain"}>
          <If when={!nobody() && (found() !== null || !failed())}>
            <PmBrainPicker choices={found()?.choices ?? null} value={answer()} disabled={busy() || pending() !== null} onChange={picked.set} />
          </If>
          <View class="items-center gap-3">
            <If when={!failed() && answer() !== null}>
              <Button testID="pm-onboard-brain-use" size="lg" loading={saving()} disabled={busy()} onPress={() => void apply(answer()!)}>{t("pm.onboard.useBrain", { name: agentName(answer()!.harness) })}</Button>
            </If>
            <If when={nobody()}>
              <Button testID="pm-onboard-environment" size="lg" onPress={() => props.store.navigate({ workspace: "environment", module: null, item: null })}>{t("pm.onboard.toEnvironment")}</Button>
              <Button testID="pm-onboard-look-again" size="sm" variant="ghost" onPress={() => void look()}>{t("pm.onboard.retry")}</Button>
            </If>
            <If when={failed()}>
              <Text role="alert" class="text-center text-sm text-warning-text">{t(pending() !== null ? "pm.onboard.unsure" : "pm.onboard.unread")}</Text>
              <Button testID="pm-onboard-retry" size="lg" loading={busy()} disabled={busy()} onPress={retry}>{t("pm.onboard.retry")}</Button>
            </If>
          </View>
        </If>
        <If when={step() === "team"}>
          <TeamStep origin={props.host()!.origin} choices={seatChoices(found())} onTeamless={teamless.set} onDone={() => team.set(false)} />
        </If>
        <If when={step() === "project"}>
          <View class="flex-row flex-wrap items-center justify-center gap-2">
            <Button testID="pm-onboard-open-folder" size="lg" onPress={() => void folder.pick()}><Icon name="folder-open" />{t("openRepository.title")}</Button>
            <Button testID="pm-onboard-create-project" size="lg" variant="outline" onPress={() => newProject.set(true)}><Icon name="plus" />{t("newProject.title")}</Button>
          </View>
        </If>
      </PmWelcome>
    </If>
    <NewProjectDialog open={newProject()} onOpenChange={newProject.set} host={props.host} create={folder.create} setup={false} onCreated={ready} />
    <OpenRepositoryDialog flow={folder} />
  </>;
}
