import { effect, signal, type Accessor } from "nsh";
import {
  decodeQuotaReport,
  OPERATOR_QUOTA_PATH,
  type QuotaReport,
} from "../../contracts/src/core/board/quota";
import { fetchSettings, type SettingsReason } from "../settings/settings-api";

export type QuotaView =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: SettingsReason }
  | { readonly kind: "ready"; readonly report: QuotaReport };

export interface QuotaController {
  readonly view: Accessor<QuotaView>;
  readonly reading: Accessor<boolean>;
  readonly refresh: () => void;
}

export function createQuotaController(
  origin: Accessor<string | null>,
  triggerKey: Accessor<string | null>,
  initialReport?: QuotaReport,
): QuotaController {
  const view = signal<QuotaView>(
    initialReport ? { kind: "ready", report: initialReport } : { kind: "loading" },
  );
  const reading = signal(false);
  let activeCtrl: AbortController | null = null;

  const refresh = () => {
    const o = origin();
    if (!o || activeCtrl !== null) return;
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    reading.set(true);
    void fetchSettings(o, OPERATOR_QUOTA_PATH, decodeQuotaReport, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        activeCtrl = null;
        reading.set(false);
        view.set(
          res.state === "ok"
            ? { kind: "ready", report: res.settings }
            : { kind: "unavailable", reason: res.reason },
        );
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        activeCtrl = null;
        reading.set(false);
        view.set({ kind: "unavailable", reason: "unreachable" });
      });
  };

  effect(() => {
    const key = triggerKey();
    const o = origin();
    if (initialReport) return;
    if (key !== null && o !== null) {
      refresh();
    }
    return () => {
      activeCtrl?.abort();
      activeCtrl = null;
    };
  });

  return { view, reading, refresh };
}
