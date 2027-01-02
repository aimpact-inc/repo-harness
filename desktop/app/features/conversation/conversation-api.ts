import { OperatorHost } from "repo-harness-native";
import type { RepositoryOnboardingToolAction } from "@rh/core/operator/repository-onboarding";
import { MAILBOX_FEEDBACK_MAX_BYTES } from "@rh/core/board/mailbox";
import { decodeOperatorConversation, type OperatorConversationV1 } from "@rh/core/operator/conversation";
import { t } from "../../i18n";

/** The page has its own words for a code. The text of the service names parts that the owner does not know. */
export interface ConversationRefusal {
  readonly code: string;
}

export type ConversationRead =
  | { readonly state: "ok"; readonly conversation: OperatorConversationV1 }
  /** The grant is gone. Only the user can ask for a new one. */
  | { readonly state: "ended"; readonly refusal: ConversationRefusal | null }
  | { readonly state: "refused"; readonly refusal: ConversationRefusal }
  | { readonly state: "unreachable" }
  | { readonly state: "unreadable" };

export type ConversationActionResult =
  | { readonly state: "done" }
  /** The service proved that nothing happened. `access_ended`: because the grant is gone. */
  | { readonly state: "refused"; readonly refusal: ConversationRefusal; readonly access_ended: boolean }
  /** The action may have run. Nothing sends it again. */
  | { readonly state: "unknown" };

/** The thread that the user saw when they pressed the button. */
export interface ConversationTarget {
  readonly repository_id: string;
  readonly binding: string;
}

interface Reply {
  readonly status: number;
  readonly value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function post(route: "read" | "feedback" | "focus" | "close" | "shell-open" | "shell-end", body: object): Promise<Reply> {
  try {
    const reply = await OperatorHost.postWrite(`/api/v1/conversation/${route}`, JSON.stringify(body));
    let value: unknown;
    try {
      value = JSON.parse(reply.body);
    } catch {
      value = undefined;
    }
    return { status: reply.status, value };
  } catch {
    return { status: 0, value: undefined };
  }
}

function refusalOf(value: unknown): ConversationRefusal | null {
  const error = isRecord(value) ? value.error : undefined;
  return isRecord(error) && typeof error.code === "string" ? { code: error.code } : null;
}

/** The native bridge answers this before it opens a connection, so the request never left the app. */
const NOT_CONNECTED = "server_unavailable";
const BRIDGE_FAILED = "write_request_failed";

/** The write run answers these 503 codes before `execute` runs, so nothing was submitted. */
const PRE_EXECUTION_503 = new Set(["busy", "audit_unavailable"]);

const accessEnded = (status: number) => status === 401 || status === 403;

const lanes = new Map<string, Promise<unknown>>();

/**
 * Reads and closes of one repository run in order. A close that overtakes a read would leave a lease that the late read
 * opened; a read that overtakes a close would lose its new lease.
 */
function inOrder(repositoryId: string, run: () => Promise<Reply>): Promise<Reply> {
  const reply = (lanes.get(repositoryId) ?? Promise.resolve()).then(run);
  lanes.set(repositoryId, reply);
  return reply;
}

export type ConversationReadMode = "open" | "refresh";

/** How many times each repository's conversation was opened. A close by an earlier opener must not end a later one. */
const opened = new Map<string, number>();

export async function readConversation(repositoryId: string, mode: ConversationReadMode): Promise<ConversationRead> {
  if (mode === "open") opened.set(repositoryId, (opened.get(repositoryId) ?? 0) + 1);
  const { status, value } = await inOrder(repositoryId, () => post("read", { repository_id: repositoryId, mode }));
  if (status === 200) {
    try {
      const conversation = decodeOperatorConversation(value);
      return conversation.repository_id === repositoryId
        ? { state: "ok", conversation }
        : { state: "unreadable" };
    } catch {
      return { state: "unreadable" };
    }
  }
  const refusal = refusalOf(value);
  if (accessEnded(status)) return { state: "ended", refusal };
  if (refusal === null || refusal.code === NOT_CONNECTED || refusal.code === BRIDGE_FAILED) {
    return { state: "unreachable" };
  }
  return { state: "refused", refusal };
}

/** Ends the lease of one repository in the operator service. */
export async function closeConversation(repositoryId: string): Promise<void> {
  await inOrder(repositoryId, () => post("close", { repository_id: repositoryId }));
}

/**
 * Opens one repository's conversation for a single use and ends the access after it. Only a user action may call this.
 * When something opened the conversation again in the meantime, the access belongs to that opener and stays.
 */
export async function useConversation<T>(repositoryId: string, use: (read: ConversationRead) => T | Promise<T>): Promise<T> {
  const read = readConversation(repositoryId, "open");
  const mine = opened.get(repositoryId);
  try {
    return await use(await read);
  } finally {
    if (opened.get(repositoryId) === mine) void closeConversation(repositoryId);
  }
}

async function act(route: "feedback" | "focus" | "shell-end", body: object, done: string): Promise<ConversationActionResult> {
  const { status, value } = await post(route, body);
  if (status === 200 && isRecord(value) && Object.keys(value).length === 1 && value.status === done) {
    return { state: "done" };
  }
  const refusal = refusalOf(value);
  const nothingRan =
    refusal !== null &&
    (refusal.code === NOT_CONNECTED ||
      (status >= 400 && status < 500 && refusal.code !== "reconcile_required") ||
      (status === 503 && PRE_EXECUTION_503.has(refusal.code)));
  return nothingRan ? { state: "refused", refusal, access_ended: accessEnded(status) } : { state: "unknown" };
}

/** Opens a login shell in the checkout of the repository. Null: no shell is known to be open. */
export async function openShell(repositoryId: string, toolAction?: RepositoryOnboardingToolAction): Promise<{ readonly threadId: string | null; readonly refusal: ConversationRefusal | null }> {
  const { status, value } = await post("shell-open", { repository_id: repositoryId, request_id: OperatorHost.randomUuid(), ...(toolAction?{tool_action:toolAction}:{}) });
  const threadId = status === 200 && isRecord(value) && value.status === "opened" && typeof value.thread_id === "string" ? value.thread_id : null;
  return { threadId, refusal: threadId === null ? refusalOf(value) : null };
}

/** Ends the shell and every program in it. */
export function endShell(target: ConversationTarget): Promise<ConversationActionResult> {
  return act("shell-end", { ...target, request_id: OperatorHost.randomUuid() }, "ended");
}

/** One press, one request id, one request. */
export function sendFeedback(target: ConversationTarget, body: string): Promise<ConversationActionResult> {
  return act("feedback", { ...target, request_id: OperatorHost.randomUuid(), body }, "sent");
}

export function focusPane(target: ConversationTarget): Promise<ConversationActionResult> {
  return act("focus", { ...target, request_id: OperatorHost.randomUuid() }, "focused");
}

/**
 * Opens the orchestrator's Herdr window. The focus call needs a binding, and only a conversation read gives one.
 * Returns why the window did not open, or null.
 */
export function openOrchestrator(repositoryId: string, repository: string): Promise<string | null> {
  return useConversation(repositoryId, async (read) => {
    if (read.state !== "ok") return t("home.open.failed", { repository });
    const { orchestrator } = read.conversation;
    if (orchestrator === null) return t("home.open.none", { repository });
    const result = await focusPane({ repository_id: repositoryId, binding: orchestrator.binding });
    if (result.state === "done") return null;
    return result.state === "refused" ? t("home.open.failed", { repository }) : t("home.open.unknown");
  });
}

export type FeedbackProblem = "blank" | "nul" | "too_long";

export function feedbackProblem(text: string): FeedbackProblem | null {
  if (text.trim() === "") return "blank";
  if (text.includes("\0")) return "nul";
  return new TextEncoder().encode(text).length > MAILBOX_FEEDBACK_MAX_BYTES ? "too_long" : null;
}
