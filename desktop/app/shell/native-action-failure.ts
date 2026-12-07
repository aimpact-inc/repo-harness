import type { NativeActionResult } from "repo-harness-native";
import { showAlertDialog } from "../ui";

/** Shows why a native action failed, with its next step; a success or a user cancel shows nothing. */
export function showNativeActionFailure(title: string, result: NativeActionResult): void {
  if (result.ok || result.cancelled) return;
  const description = [result.nextAction, result.detail].filter(Boolean).join("\n\n");
  void showAlertDialog({
    title: `${title}${result.code ? ` (${result.code})` : ""}`,
    description: description || "Action failed.",
    actions: [{ id: "ok", label: "OK", role: "default" }],
  }).catch(() => {});
}
