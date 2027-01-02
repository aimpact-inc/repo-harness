import type { PmAttachment } from "@rh/core/board/pm-attachment";
import type { OperatorWriteFailure } from "../../api/write-result";

export interface PendingAdmission {
  readonly id: string;
  readonly text: string;
  readonly quotes: readonly string[];
  readonly preserveDraft?: true;
  readonly attachments?: readonly PmAttachment[];
}

/** Only explicit server refusals known to prove no input admission permit changing the UUID. */
export function admissionUncertain(failure: OperatorWriteFailure): boolean {
  if (failure.state !== "refused") return true;
  return !["mail_request_invalid", "pm_input_private", "pm_attachment_unavailable", "pm_project_unverified", "supervisor_unavailable_before_request", "invalid_body", "text_too_long", "runtime_not_enabled", "quote_missing"].includes(failure.error.code);
}
