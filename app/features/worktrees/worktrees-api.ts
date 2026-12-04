import { OperatorHost } from "repo-harness-native";
import {
  decodeWorktreeCleanupResult,
  selectionDigestInput,
  worktreeDigestRow,
  type WorktreeCleanupRequest,
  type WorktreeCleanupResult,
} from "../../contracts/src/core/operator/worktree-cleanup";
import {
  decodeCleanupExecutionResult,
  decodeCleanupInvestigationJob,
  decodeCleanupInvestigationStatus,
  decodeCleanupPlan,
  type AuthorizedCleanupRequest,
  type CleanupChoice,
  type CleanupExecutionResult,
  type CleanupInvestigationStatus,
  type CleanupPlan,
} from "../../contracts/src/core/operator/worktree-cleanup-plan";
import {
  decodeWorktrees,
  type WorktreeView,
  type WorktreesSnapshot,
} from "../../contracts/src/core/public-projections/worktrees";
import { isOperatorMessageKey, t } from "../../i18n";
import type { SemanticTone } from "../../ui";
import { getJson, postWrite, type ApiWriteResult } from "../../api/client";

export const JUDGMENT_TONE: Readonly<Record<WorktreeView["judgment"], SemanticTone>> = {
  green: "ok",
  yellow: "warning",
  red: "danger",
};

export interface OperatorApiErrorV1 {
  readonly code: string;
  readonly message: string;
  readonly next_action: string;
}

export type OperatorWriteFailure =
  | { readonly state: "refused"; readonly status: number; readonly error: OperatorApiErrorV1 }
  | { readonly state: "reload_required" }
  | { readonly state: "unreachable" }
  | { readonly state: "unreadable" };

export async function fetchWorktrees(
  origin: string,
  signal?: AbortSignal,
): Promise<WorktreesSnapshot> {
  const answer = await getJson<WorktreesSnapshot>(
    origin,
    "/api/v1/worktrees",
    decodeWorktrees,
    signal,
  );
  if (!answer.ok) {
    throw new Error(answer.code || "worktrees_unavailable");
  }
  return answer.data;
}

export interface SpaceTotal {
  readonly bytes: number;
  readonly measured: number;
  readonly unknown: number;
}

export function spaceTotal(worktrees: readonly WorktreeView[]): SpaceTotal {
  let bytes = 0;
  let measured = 0;
  let unknown = 0;
  for (const tree of worktrees) {
    if (tree.size_bytes === null) unknown++;
    else {
      bytes += tree.size_bytes;
      measured++;
    }
  }
  return { bytes, measured, unknown };
}

export function allWorktrees(snapshot: WorktreesSnapshot): readonly WorktreeView[] {
  return snapshot.repositories.flatMap((row) => row.worktrees).concat(snapshot.unassigned);
}

export function reclaimableSpace(snapshot: WorktreesSnapshot): SpaceTotal {
  return spaceTotal(allWorktrees(snapshot).filter((tree) => tree.judgment === "green"));
}

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit > 0 && value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

export function spaceWords(total: SpaceTotal): string {
  const parts = total.measured > 0 ? [formatBytes(total.bytes)] : [];
  if (total.unknown > 0) parts.push(t("worktrees.sizeUnknownCount", { count: total.unknown }));
  return parts.length > 0 ? parts.join(" · ") : t("worktrees.reclaimableNone");
}

/** Synchronous SHA-256 selection digest computed through Rust OperatorHost. */
export function selectionDigest(rows: readonly WorktreeView[]): string {
  return OperatorHost.sha256Hex(selectionDigestInput(rows.map(worktreeDigestRow)));
}

export function cleanupCommand(id: string, digest: string): string {
  return `rh worktrees clean --ids ${id} --expected-digest ${digest}`;
}

export type WorktreeCleanupPost = WorktreeCleanupRequest & { readonly request_id: string };
export type WorktreeCleanupWrite =
  | { readonly state: "cleaned"; readonly result: WorktreeCleanupResult }
  | OperatorWriteFailure;

function writeFailureFromResult<T>(res: ApiWriteResult<T>): OperatorWriteFailure {
  if (res.ok) return { state: "unreadable" };
  if (res.status === 0 || res.code === "network_error" || res.code === "native_write_failed") {
    return { state: "unreachable" };
  }
  if (res.code === "reload_required") {
    return { state: "reload_required" };
  }
  return {
    state: "refused",
    status: res.status,
    error: {
      code: res.code,
      message: res.message,
      next_action: res.nextAction ?? "",
    },
  };
}

export async function postWorktreeCleanup(
  body: WorktreeCleanupPost,
): Promise<WorktreeCleanupWrite> {
  try {
    const res = await postWrite<unknown>(
      "/api/v1/worktrees/cleanup",
      body as unknown as Record<string, unknown>,
      body.request_id,
    );
    if (!res.ok) return writeFailureFromResult(res);
    try {
      return { state: "cleaned", result: decodeWorktreeCleanupResult(res.data) };
    } catch {
      return { state: "unreadable" };
    }
  } catch {
    return { state: "unreachable" };
  }
}

export function refusalText(error: OperatorApiErrorV1): {
  readonly message: string;
  readonly next_action: string;
  readonly localized: boolean;
} {
  const message = `worktrees.error.${error.code}.message`;
  const action = `worktrees.error.${error.code}.action`;
  return isOperatorMessageKey(message) && isOperatorMessageKey(action)
    ? { message: t(message), next_action: t(action), localized: true }
    : { message: error.message, next_action: error.next_action, localized: false };
}

export type CleanupPlanAnswer =
  | { readonly state: "ready"; readonly plan: CleanupPlan }
  | OperatorWriteFailure;
export type CleanupExecutionAnswer =
  | { readonly state: "done"; readonly result: CleanupExecutionResult }
  | OperatorWriteFailure;
export type CleanupInvestigationAnswer =
  | { readonly state: "investigation"; readonly status: CleanupInvestigationStatus }
  | OperatorWriteFailure;
export type AuthorizedCleanupPost = AuthorizedCleanupRequest & { readonly request_id?: string };

export interface CleanupPlanPorts {
  readonly open: (ids: readonly string[]) => Promise<CleanupPlanAnswer>;
  readonly choose: (sessionId: string, choices: readonly CleanupChoice[]) => Promise<CleanupPlanAnswer>;
  readonly execute: (request: AuthorizedCleanupPost) => Promise<CleanupExecutionAnswer>;
  readonly investigate: (sessionId: string) => Promise<CleanupInvestigationAnswer>;
  readonly investigation: (sessionId: string) => Promise<CleanupInvestigationAnswer>;
}

const CLEANUP_PLAN_PATH = "/api/v1/worktrees/cleanup/plan";
const CLEANUP_EXECUTE_PATH = "/api/v1/worktrees/cleanup/execute";
const CLEANUP_INVESTIGATION_PATH = "/api/v1/worktrees/cleanup/investigation";

export function createCleanupPlanPorts(origin: string | null): CleanupPlanPorts {
  return {
    open: async (ids) => {
      try {
        const res = await postWrite<unknown>(
          CLEANUP_PLAN_PATH,
          { ids: [...ids] },
          OperatorHost.randomUuid(),
        );
        if (!res.ok) return writeFailureFromResult(res);
        try {
          return { state: "ready", plan: decodeCleanupPlan(res.data) };
        } catch {
          return { state: "unreadable" };
        }
      } catch {
        return { state: "unreachable" };
      }
    },
    choose: async (sessionId, choices) => {
      try {
        const res = await postWrite<unknown>(
          CLEANUP_PLAN_PATH,
          { session_id: sessionId, choices },
          OperatorHost.randomUuid(),
        );
        if (!res.ok) return writeFailureFromResult(res);
        try {
          return { state: "ready", plan: decodeCleanupPlan(res.data) };
        } catch {
          return { state: "unreadable" };
        }
      } catch {
        return { state: "unreachable" };
      }
    },
    execute: async (request) => {
      try {
        const reqId = request.request_id ?? OperatorHost.randomUuid();
        const res = await postWrite<unknown>(
          CLEANUP_EXECUTE_PATH,
          request as unknown as Record<string, unknown>,
          reqId,
        );
        if (!res.ok) return writeFailureFromResult(res);
        try {
          return { state: "done", result: decodeCleanupExecutionResult(res.data) };
        } catch {
          return { state: "unreadable" };
        }
      } catch {
        return { state: "unreachable" };
      }
    },
    investigate: async (sessionId) => {
      try {
        const res = await postWrite<unknown>(
          CLEANUP_INVESTIGATION_PATH,
          { session_id: sessionId },
          OperatorHost.randomUuid(),
        );
        if (!res.ok) return writeFailureFromResult(res);
        try {
          return {
            state: "investigation",
            status: { ...decodeCleanupInvestigationJob(res.data), plan: null },
          };
        } catch {
          return { state: "unreadable" };
        }
      } catch {
        return { state: "unreachable" };
      }
    },
    investigation: async (sessionId) => {
      if (!origin) return { state: "unreachable" };
      try {
        const res = await getJson<CleanupInvestigationStatus>(
          origin,
          `${CLEANUP_INVESTIGATION_PATH}/${encodeURIComponent(sessionId)}`,
          decodeCleanupInvestigationStatus,
        );
        if (res.ok) {
          return { state: "investigation", status: res.data };
        }
        if (res.status === 0 || res.code === "network_error") {
          return { state: "unreachable" };
        }
        return {
          state: "refused",
          status: res.status,
          error: {
            code: res.code,
            message: res.message,
            next_action: res.nextAction ?? "",
          },
        };
      } catch {
        return { state: "unreadable" };
      }
    },
  };
}
