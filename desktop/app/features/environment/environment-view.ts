import type { EnvironmentChatRecheckState, EnvironmentChatViewV1 } from "@rh/core/operator/environment-chat";
import {
  ROUTING_CLASSES,
  getSeatConfig,
  workerSeatIds,
  type RoleSeatId,
  type SeatConfigV1,
  type SeatsSettingsV1,
} from "@rh/core/board/seats-settings";
import type { SetupCheck, SetupHost, SetupHostFacts, SetupSnapshotV2 } from "@rh/core/setup/types";
import type { StatusTone } from "../../components/StatusMark";
import { t } from "../../i18n";
import type { BotAccessState } from "../bots/bots-api";
import { skillAbnormal } from "../setup/setup-api";
import type { WorkerFamily } from "../home/home-view";

/** The settings areas that open from a row of the overview. */
export type EnvironmentDetail = "seats" | "skills" | "hooks" | "mcp" | "notify" | "repository";

/** One line of the overview. A null `tone` has no state to show. */
export interface EnvironmentRow {
  readonly id: string;
  readonly tone: StatusTone | null;
  readonly label: string;
  readonly value: string;
  readonly detail: EnvironmentDetail;
}

/** The setup checks that an agent works on now: its turn or the recheck after it still runs. */
export function handedChecks(view: EnvironmentChatViewV1 | null): ReadonlySet<string> {
  const out = new Set<string>();
  for (const turn of view?.turns ?? []) {
    if (turn.action_id !== null && (turn.state === "running" || turn.recheck?.state === "running")) {
      out.add(turn.action_id);
    }
  }
  return out;
}

/**
 * The checks whose recheck passed after the shown snapshot was collected. A later snapshot is newer than the recheck,
 * so a check that it still lists is open again.
 */
export function createFixedChecks(): (
  rechecks: ReadonlyMap<string, EnvironmentChatRecheckState>,
  collectedAt: string | null,
) => ReadonlySet<string> {
  const passedIn = new Map<string, string | null>();
  return (rechecks, collectedAt) => {
    const out = new Set<string>();
    for (const [id, state] of rechecks) {
      if (state !== "passed") {
        passedIn.delete(id);
        continue;
      }
      if (!passedIn.has(id)) passedIn.set(id, collectedAt);
      if (passedIn.get(id) === collectedAt) out.add(id);
    }
    return out;
  };
}

/** A warning is a reminder; a failed check or one that needs an agent is something to fix. */
export const isReminder = (check: SetupCheck): boolean => check.status === "warn";

/** The page's one sentence. */
export function environmentHeadline(input: {
  readonly checks: readonly SetupCheck[] | null;
  readonly pending: boolean;
  readonly fixed: ReadonlySet<string>;
  readonly handed: ReadonlySet<string>;
}): string {
  if (input.checks === null) return t(input.pending ? "console.env.reading" : "console.env.unread");
  const open = input.checks.filter((check) => !input.fixed.has(check.id));
  const fix = open.filter((check) => !isReminder(check));
  if (fix.length === 0) {
    return open.length === 0 ? t("console.env.clear") : t("console.env.clearReminders", { count: open.length });
  }
  const handed = fix.filter((check) => input.handed.has(check.id)).length;
  return handed === 0
    ? t("console.env.toFix", { fix: fix.length })
    : t("console.env.summary", { fix: fix.length, handed });
}

export const HOST_FAMILY: Readonly<Record<SetupHost, WorkerFamily>> = {
  claude: "claude",
  codex: "codex",
  pi: "pi",
  antigravity: "agy",
};

export type EnvironmentHostState = "ok" | "attention" | "unused" | "missing" | "unknown";

/** `installed`: the runtime probe found the command. The setup check also calls a host that nobody set up not detected. */
export function hostState(facts: SetupHostFacts, installed = false): EnvironmentHostState {
  if (!facts.reported) return "unknown";
  if (facts.detected === false) return installed ? "unused" : "missing";
  const check = facts.host === "pi" ? facts.package_check : facts.adapter_check;
  if (check === null || check === "na") return "unknown";
  return check === "ok" ? "ok" : "attention";
}

type SeatRoute = Pick<SeatConfigV1, "runtime" | "model" | "effort">;

function seatRoute(seat: SeatRoute | null): string {
  if (seat === null) return t("console.env.seat.none");
  return [
    t(`seats.runtime.${seat.runtime}`),
    seat.model ?? t("seats.model.hostDefault"),
    ...(seat.effort === null ? [] : [seat.effort]),
  ].join(" · ");
}

/** The orchestrator and the gatekeeper with their temporary change, and the number of worker seats. */
export function seatRows(
  settings: SeatsSettingsV1,
  overrides: Readonly<Partial<Record<RoleSeatId, SeatRoute>>>,
): readonly EnvironmentRow[] {
  const seat = (id: RoleSeatId) => overrides[id] ?? getSeatConfig(settings.config, id);
  const workers = workerSeatIds(settings.config).length;
  const empty = ROUTING_CLASSES.filter((task) => settings.config.routing[task].length === 0);
  const row = (id: string, label: string, value: string): EnvironmentRow => ({
    id, tone: null, label, value, detail: "seats",
  });
  return [
    row("orchestrator", t("console.env.seat.orchestrator"), seatRoute(seat("orchestrator"))),
    row(
      "worker",
      t("console.env.seat.worker"),
      workers === 0
        ? t("console.env.seat.none")
        : empty.length === 0
          ? t("console.env.seat.workers", { count: workers })
          : t("console.env.seat.workersMissing", {
              count: workers,
              tiers: empty.map((task) => t(`seats.routing.${task}`)).join(", "),
            }),
    ),
    row("gatekeeper", t("console.env.seat.gatekeeper"), seatRoute(seat("gatekeeper"))),
  ];
}

function skillsRow(setup: SetupSnapshotV2 | null): EnvironmentRow {
  const row = (tone: StatusTone, value: string): EnvironmentRow => ({
    id: "skills", tone, label: t("console.env.skills"), value, detail: "skills",
  });
  if (setup === null || setup.skills.length === 0) return row("muted", t("console.env.notRead"));
  const abnormal = setup.skills.filter(skillAbnormal).length;
  return abnormal === 0
    ? row("success", t("console.env.skills.ok", { count: setup.skills.length }))
    : row("warning", t("console.env.skills.differ", { count: abnormal }));
}

function hooksRow(setup: SetupSnapshotV2 | null): EnvironmentRow {
  const row = (tone: StatusTone, value: string): EnvironmentRow => ({
    id: "hooks", tone, label: t("console.env.hooks"), value, detail: "hooks",
  });
  const hosts = setup?.hosts ?? [];
  const named = (state: EnvironmentHostState) =>
    hosts.filter((facts) => hostState(facts) === state).map((facts) => t(`setup.host.${facts.host}`));
  const attention = named("attention");
  if (attention.length > 0) {
    return row("warning", t("console.env.hooks.attention", { hosts: attention.join(t("console.env.listJoin")) }));
  }
  const ok = named("ok").length;
  return ok === 0 ? row("muted", t("console.env.notRead")) : row("success", t("console.env.hooks.ok", { count: ok }));
}

function accessRows(access: BotAccessState): readonly EnvironmentRow[] {
  const mcp = (tone: StatusTone, value: string): EnvironmentRow => ({
    id: "mcp", tone, label: t("console.env.mcp"), value, detail: "mcp",
  });
  const notify = (tone: StatusTone, value: string): EnvironmentRow => ({
    id: "notify", tone, label: t("console.env.notify"), value, detail: "notify",
  });
  if (access.kind !== "ready") {
    return [mcp("muted", t("console.env.notRead")), notify("muted", t("console.env.notRead"))];
  }
  const { mcp: doctor, notify: relay } = access.snapshot;
  return [
    doctor.state !== "ok"
      ? mcp("warning", t("console.env.unreadable"))
      : doctor.doctor.registered_repo_count === 0
        ? mcp("muted", t("console.env.mcp.off"))
        : mcp("success", t("console.env.mcp.ok", { count: doctor.doctor.registered_repo_count })),
    relay.state === "ok"
      ? notify("success", t("console.env.notify.ok"))
      : relay.reason === "relay_stopped"
        ? notify("warning", t("console.env.notify.paused"))
        : relay.reason === "notify_session_missing"
          ? notify("muted", t("console.env.notify.off"))
          : relay.reason === "notify_status_pending"
            ? notify("muted", t("console.env.notRead"))
            : notify("warning", t("console.env.unreadable")),
  ];
}

/** Skills, hooks, MCP and notifications, one line each. A value that no read gave says so. */
export function extraRows(setup: SetupSnapshotV2 | null, access: BotAccessState): readonly EnvironmentRow[] {
  return [skillsRow(setup), hooksRow(setup), ...accessRows(access)];
}
