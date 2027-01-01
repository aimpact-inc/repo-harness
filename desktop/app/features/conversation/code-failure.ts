import { t, type OperatorMessageKey } from "../../i18n";
import { showAlertDialog } from "../../ui";
import type { ConversationRefusal } from "./conversation-api";

/** Says that an action on a shell was not confirmed, and what to do. */
export function showCodeFailure(title: OperatorMessageKey, refusal: ConversationRefusal | null): void {
  void showAlertDialog({
    title: t(title), description: t(refusal?.code === "audit_unavailable" ? "code.failed.audit" : "code.failed.body"),
    actions: [{ id: "ok", label: "OK", role: "default" }],
  }).catch(() => {});
}
