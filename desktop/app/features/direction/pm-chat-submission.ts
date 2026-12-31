/** One typed intent, held only in the existing page draft while its receipt is unresolved. */
export interface PmSubmission {
  readonly requestId: string;
  readonly text: string;
  readonly quotes: readonly string[];
  readonly conflicted?: boolean;
}

/** These are the PM message route's audited pre-acceptance refusals. A general
 * transport/read/auth error, busy, audit failure or reconcile_required does
 * not prove that an earlier attempt with the same request ID was not accepted.
 */
const NOT_SENT: Readonly<Record<string, number>> = {
  turn_active: 409,
  runtime_unavailable: 503,
  runtime_not_enabled: 422,
  agents_config_unavailable: 503,
  quote_missing: 409,
  history_unreadable: 503,
  text_too_long: 422,
  direction_pending: 503,
  registry_unavailable: 503,
  repository_not_found: 404,
  github_unknown: 503,
  github_unavailable: 503,
  board_missing: 404,
  board_ambiguous: 409,
  direction_invalid: 503,
};

/** The fields of a decoded write answer needed for this classification only. */
export type PmSubmissionAnswer =
  | { readonly state: "ok"; readonly value: { readonly turn_id: string } }
  | { readonly state: "refused"; readonly status: number; readonly error: { readonly code: string } }
  | { readonly state: "unreachable" | "unreadable" | "reload_required" };

export function pmSubmissionResult(pending: PmSubmission, answer: PmSubmissionAnswer): "accepted" | "not_sent" | "unknown" | "conflict" {
  if (pending.conflicted || (answer.state === "refused" && answer.status === 409 && answer.error.code === "request_mismatch")) return "conflict";
  if (answer.state === "ok") return answer.value.turn_id === pending.requestId ? "accepted" : "unknown";
  if (answer.state === "refused" && Object.hasOwn(NOT_SENT, answer.error.code) && NOT_SENT[answer.error.code] === answer.status) return "not_sent";
  return "unknown";
}

/** An observed exact stored turn ID proves admission, not a completed work effect.
 * An absent ID is not a refusal: the view is limited to the last turns.
 */
export function pmSubmissionObserved(pending: PmSubmission, view: { readonly turns: readonly { readonly source: string; readonly turn_id: string }[] }): boolean {
  return !pending.conflicted && view.turns.some(turn => turn.source === "typed" && turn.turn_id === pending.requestId);
}
