import { describe, expect, test } from "nsh/test";
import { WORKER_SEAT_IDS, type SeatsSettingsV1 } from "@rh/core/board/seats-settings";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { SetupCheck, SetupHostFacts } from "@rh/core/setup/types";
import { translate } from "../../i18n";
import { createFixedChecks, environmentHeadline, extraRows, hostState, seatRows } from "./environment-view";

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

  test("a passed recheck counts only for the snapshot it corrects", () => {
    const fixed = createFixedChecks();
    const passed = new Map([["a", "passed"]] as const);
    expect([...fixed(passed, "10:00")]).toEqual(["a"]);
    expect([...fixed(passed, "10:10")]).toEqual([]);
    fixed(new Map([["a", "running"]] as const), "10:10");
    expect([...fixed(passed, "10:10")]).toEqual(["a"]);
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

  test("a seat row shows the temporary route and counts the other configured workers", () => {
    const seat = (runtime: string, model: string | null) => ({ runtime, model, effort: "high" });
    const empty = Object.fromEntries(WORKER_SEAT_IDS.map((id) => [id, null]));
    const settings = {
      config: { ...empty, orchestrator: seat("claude", "opus"), worker: seat("codex", null), "worker-opus": seat("claude", "opus"), gatekeeper: null, custom: { "worker-normal": seat("claude", "opus") } },
    } as unknown as SeatsSettingsV1;
    const values = seatRows(settings, { orchestrator: { runtime: "codex", model: "astra", effort: null } }).map((row) => row.value);
    expect(values[0]).toBe("Codex · astra");
    expect(values[1]).toBe(translate("en", "console.env.seat.more", {
      route: `Codex · ${translate("en", "seats.model.hostDefault")} · high`, count: 2,
    }));
    expect(values[2]).toBe(translate("en", "console.env.seat.none"));
  });

  test("the MCP row counts repositories, and a paused relay is not a missing one", () => {
    const rows = (count: number, reason: string) => extraRows(null, {
      kind: "ready", refreshFailed: false,
      snapshot: {
        mcp: { state: "ok", doctor: { registered_repo_count: count } }, notify: { state: "unavailable", reason },
      } as unknown as BotAccessSnapshotV1,
    }).slice(2).map((row) => [row.tone, row.value]);
    expect(rows(3, "relay_stopped")).toEqual([
      ["success", translate("en", "console.env.mcp.ok", { count: 3 })],
      ["warning", translate("en", "console.env.notify.paused")],
    ]);
    expect(rows(0, "notify_session_missing")).toEqual([
      ["muted", translate("en", "console.env.mcp.off")],
      ["muted", translate("en", "console.env.notify.off")],
    ]);
  });
});
