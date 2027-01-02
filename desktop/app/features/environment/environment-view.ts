import type { EnvironmentChatViewV1 } from "@rh/core/operator/environment-chat";
import type { SetupCheck, SetupHost, SetupHostFacts, SetupSnapshotV4 } from "@rh/core/setup/types";
import type { StatusTone } from "../../components/StatusMark";
import { t } from "../../i18n";
import type { BotAccessState } from "../bots/bots-api";
import type { WorkerFamily } from "../home/home-view";

/** The areas of the page, in the groups of its list: the state of the machine, the agents, the open repository. */
export const ENVIRONMENT_AREAS = [
  ["overview", "machines"],
  ["agents", "seats", "quota", "hooks", "notify"],
  ["repository"],
] as const;

export type EnvironmentArea = (typeof ENVIRONMENT_AREAS)[number][number];

/** The state of one area in words. */
export interface AreaState {
  readonly tone: StatusTone;
  readonly value: string;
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

export function hooksState(setup: SetupSnapshotV4 | null): AreaState {
  const row = (tone: StatusTone, value: string): AreaState => ({ tone, value });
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

/** A value that no read gave says so. */
export function notifyState(access: BotAccessState): AreaState {
  if (access.kind !== "ready") return { tone: "muted", value: t("console.env.notRead") };
  const { notify } = access.snapshot;
  if (notify.state === "ok") return { tone: "success", value: t("console.env.notify.ok") };
  switch (notify.reason) {
    case "relay_stopped":
      return { tone: "warning", value: t("console.env.notify.paused") };
    case "notify_session_missing":
      return { tone: "muted", value: t("console.env.notify.off") };
    case "notify_status_pending":
      return { tone: "muted", value: t("console.env.notRead") };
    default:
      return { tone: "warning", value: t("console.env.unreadable") };
  }
}
