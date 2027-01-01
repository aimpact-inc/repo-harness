import { environmentFixedChecks } from "@rh/core/operator/environment-chat";
import { describe, expect, test } from "nsh/test";
import type { SeatsSettingsV1 } from "@rh/core/board/seats-settings";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { SetupCheck, SetupHostFacts } from "@rh/core/setup/types";
import { translate } from "../../i18n";
import { environmentHeadline, extraRows, hostState, seatRows } from "./environment-view";

const NONE: ReadonlySet<string> = new Set();
const check = (id: string, status: SetupCheck["status"]): SetupCheck => ({ id, status, title: id, detail: "", command: null });
const headline = (checks: readonly SetupCheck[] | null, more: { pending?: boolean; fixed?: ReadonlySet<string> } = {}) =>
  environmentHeadline({ checks, pending: more.pending ?? false, fixed: more.fixed ?? NONE, handed: NONE });

describe("Environment overview values", () => {
  test("the headline tells an unread machine from a clean one, and a warning is a reminder", () => {
    expect(headline(null)).toBe(translate("en", "console.env.unread"));
    expect(headline(null, { pending: true })).toBe(translate("en", "console.env.reading"));
    expect(headline([])).toBe(translate("en", "console.env.clear"));
    expect(headline([check("a", "warn")])).toBe(translate("en", "console.env.clearReminders", { count: 1 }));
    expect(headline([check("a", "fail"), check("b", "needs_agent")], { fixed: new Set(["a"]) }))
      .toBe(translate("en", "console.env.toFix", { fix: 1 }));
  });

  test("a passed recheck counts only when newer than the displayed failure", () => {
    const at=(minutes:number)=>new Date(Date.UTC(2026,11,10,10,minutes)).toISOString();
    const passed=(collected_at:string|null)=>new Map([["a",{action_id:"a",state:"passed" as const,collected_at}]]);
    expect([...environmentFixedChecks(passed(at(5)),at(0))]).toEqual(["a"]);
    expect([...environmentFixedChecks(passed(at(5)),at(10))]).toEqual([]);
    expect([...environmentFixedChecks(passed(at(15)),at(10))]).toEqual(["a"]);
    expect([...environmentFixedChecks(passed(null),at(0))]).toEqual([]);
    expect([...environmentFixedChecks(passed(at(10)),at(10))]).toEqual([]);
  });

  test("a host without a check is unknown, not ready", () => {
    const claude = (more: Partial<SetupHostFacts>) => ({
      host: "claude", reported: true, adapter_check: "ok", detected: true, adapter: null, cli_version: null, ...more,
    }) as SetupHostFacts;
    expect(hostState(claude({}))).toBe("ok");
    expect(hostState(claude({ adapter_check: "needs_agent" }))).toBe("attention");
    expect(hostState(claude({ detected: false }))).toBe("missing");
    expect(hostState(claude({ detected: false }), true)).toBe("unused");
    expect(hostState(claude({ reported: false }))).toBe("unknown");
    expect(hostState(claude({ adapter_check: null }))).toBe("unknown");
  });

  test("a seat row shows the temporary route, and the worker row counts the seats and names an empty tier", () => {
    const seat = (runtime: string, model: string | null) => ({ runtime, model, effort: "high" });
    const routing = Object.fromEntries(["deep", "normal", "fast", "frontend"].map((task) => [task, [{ seat: "worker-opus-high", priority: 1 }]]));
    const rows = (workers: object, lists: object) => seatRows({
      config: { orchestrator: seat("claude", "opus"), gatekeeper: null, workers, routing: lists },
    } as unknown as SeatsSettingsV1, { orchestrator: { runtime: "codex", model: "astra", effort: null } }).map((row) => row.value);
    const workers = { "worker-opus-high": seat("claude", "opus"), "worker-astra-high": seat("codex", "gpt-6.3-astra") };
    const none = translate("en", "console.env.seat.none");
    expect(rows(workers, routing)).toEqual(["Codex · astra", translate("en", "console.env.seat.workers", { count: 2 }), none]);
    expect(rows(workers, { ...routing, fast: [] })[1]).toBe(
      translate("en", "console.env.seat.workersMissing", { count: 2, tiers: translate("en", "seats.routing.fast") }),
    );
    expect(rows({}, { deep: [], normal: [], fast: [], frontend: [] })[1]).toBe(none);
  });

  test("a paused relay is not a missing one", () => {
    const rows = (reason: string) => extraRows(null, {
      kind: "ready", refreshFailed: false,
      snapshot: {
        notify: { state: "unavailable", reason },
      } as unknown as BotAccessSnapshotV1,
    }).filter((row) => row.id === "notify").map((row) => [row.tone, row.value]);
    expect(rows("relay_stopped")).toEqual([
      ["warning", translate("en", "console.env.notify.paused")],
    ]);
    expect(rows("notify_session_missing")).toEqual([
      ["muted", translate("en", "console.env.notify.off")],
    ]);
  });
});
