import { cleanup, effect, signal } from "nsh";
import { PENDING_READ_MS } from "../../api/observation";
import { createAgentsSettingsForm } from "../settings/settings-api";
import { createSeatsSettingsForm, createSeatOverridesController } from "../board/seats-api";
import { EnvironmentPage, type EnvironmentPageProps } from "./EnvironmentPage";
import { createEnvironmentChat, environmentChatPorts, environmentChatRuntimes } from "./environment-chat-api";

/** Preserve unsent settings and the repair conversation, not the hidden page.
 * The shell keys this owner to the native service origin. Only visible
 * Environment settings read; a running repair may continue to be observed. */
export function EnvironmentWorkspace(props: EnvironmentPageProps & { readonly active: boolean }) {
  const reads = signal(0);
  const sharedSaves = signal(0);
  const origin = () => props.origin;
  const active = () => props.active;
  const agents = createAgentsSettingsForm(origin, () => props.refreshTick + reads(), sharedSaves, active);
  const seats = createSeatsSettingsForm(origin, () => props.refreshTick, agents.saves, active);
  const overrides = createSeatOverridesController(origin, () => props.refreshTick, () => agents.saves() + seats.saves(), active);
  const chat = createEnvironmentChat(environmentChatPorts(origin), () => environmentChatRuntimes(agents));
  cleanup(() => chat.dispose());
  effect(() => {
    const view = agents.view();
    reads();
    if (!active() || !origin() || view.kind !== "ready" || view.settings.runtimes.reason !== "collection_pending") return;
    const timer = setTimeout(() => reads.set(reads() + 1), PENDING_READ_MS);
    return () => clearTimeout(timer);
  });
  return <If when={active()}>
    <EnvironmentPage snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason}
      refreshFailed={props.refreshFailed} repository={props.repository} staleRegistrations={props.staleRegistrations}
      origin={props.origin} refreshTick={props.refreshTick} onOpenTools={props.onOpenTools} onRepairCheck={props.onRepairCheck} repairState={props.repairState}
      agentsForm={agents} seatsForm={seats} seatOverrides={overrides} quota={props.quota} place={props.place} chat={chat} />
  </If>;
}
