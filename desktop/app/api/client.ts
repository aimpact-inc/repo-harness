import { batch, signal, Storage, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { decodeBbsHome, type BbsHomeV1 } from "@rh/core/board/bbs";
import { decodeDevActivitySnapshot } from "@rh/core/dev-activity/decode";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import {
  decodeOperatorRepositories,
  type OperatorRepositoriesV1,
  type OperatorRepositoryV1,
} from "@rh/core/operator/repositories";
import {
  CONVERSATION_LOCATION,
  DEFAULT_LOCATION,
  parseWorkspaceLocation,
  type WorkspaceLocation,
} from "./location";

export const OPERATOR_RECENT_REPOSITORIES_STORAGE_KEY = "repo-harness:operator-recent-repositories";
const RECENT_LIMIT = 5;

export type ApiReadResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly nextAction: string | null;
    };

export type ApiWriteResult<T = unknown> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly nextAction: string | null;
      readonly retryAfterSeconds?: number;
    };

export type ConditionalJsonResult =
  | { readonly status: 304 }
  | { readonly status: 200; readonly body: unknown; readonly etag: string | null }
  | { readonly status: "refused"; readonly code: string; readonly httpStatus: number }
  | { readonly status: "unreachable" };

function extractRetryAfterSeconds(body: unknown): number | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const raw = (body as Record<string, unknown>).retry_after_seconds;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

export async function getConditionalJson(
  origin: string,
  path: string,
  etag: string | null,
  signalAbort?: AbortSignal,
): Promise<ConditionalJsonResult> {
  try {
    const response = await fetch(`${origin}${path}`, {
      signal: signalAbort,
      headers: etag === null ? {} : { "If-None-Match": etag },
    });
    if (response.status === 304) return { status: 304 };
    let body: unknown = null;
    try {
      body = (await response.json()) as unknown;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const topCode =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>).code
          : undefined;
      const err = extractApiError(response.status, body);
      const code =
        typeof topCode === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(topCode)
          ? topCode
          : err.code;
      return { status: "refused", code, httpStatus: response.status };
    }
    return { status: 200, body, etag: response.headers.get("etag") };
  } catch {
    return { status: "unreachable" };
  }
}

function extractApiError(
  status: number,
  body: unknown,
): { code: string; message: string; nextAction: string | null } {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const err = (body as Record<string, unknown>).error;
    if (typeof err === "object" && err !== null && !Array.isArray(err)) {
      const rec = err as Record<string, unknown>;
      return {
        code: typeof rec.code === "string" ? rec.code : `http_${status}`,
        message: typeof rec.message === "string" ? rec.message : `Request failed with HTTP ${status}`,
        nextAction: typeof rec.next_action === "string" ? rec.next_action : null,
      };
    }
  }
  return {
    code: `http_${status}`,
    message: `Request failed with HTTP ${status}`,
    nextAction: null,
  };
}

export async function getJson<T>(
  origin: string,
  path: string,
  decode?: (raw: unknown) => T,
  signalAbort?: AbortSignal,
): Promise<ApiReadResult<T>> {
  try {
    const response = await fetch(`${origin}${path}`, { signal: signalAbort });
    const raw: unknown = await response.json();
    if (!response.ok) {
      const err = extractApiError(response.status, raw);
      return { ok: false, status: response.status, ...err };
    }
    const data = decode ? decode(raw) : (raw as T);
    return { ok: true, data };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: "network_error",
      message: error instanceof Error ? error.message : String(error),
      nextAction: "Check that rh operator serve is running and retry.",
    };
  }
}

export type BbsHomeRead =
  | { readonly state: "ok"; readonly home: BbsHomeV1 }
  /** Only the service's reason code crosses. Its message can name private detail, so the page never gets it. */
  | { readonly state: "refused"; readonly code: string };

/** The private projection read accepts exactly an empty object, without a write request ID. */
export async function fetchBbsHome(): Promise<BbsHomeRead> {
  try {
    const reply = await OperatorHost.postWrite("/api/v1/home/bbs", "{}");
    const body: unknown = JSON.parse(reply.body);
    return reply.status === 200
      ? { state: "ok", home: decodeBbsHome(body) }
      : { state: "refused", code: extractApiError(reply.status, body).code };
  } catch {
    return { state: "refused", code: "home_unavailable" };
  }
}

/** Sends an authenticated write request over the native Protocol 4 bridge (`X-Repo-Harness-Write-Token` stays in Rust). */
export async function postWrite<T = unknown>(
  path: string,
  fields: Record<string, unknown>,
  requestId?: string,
): Promise<ApiWriteResult<T>> {
  const payload = {
    request_id: requestId ?? OperatorHost.randomUuid(),
    ...fields,
  };
  const reply = await OperatorHost.postWrite(path, JSON.stringify(payload));
  let parsed: unknown = null;
  try {
    parsed = reply.body ? (JSON.parse(reply.body) as unknown) : null;
  } catch {
    return {
      ok: false,
      status: reply.status,
      code: "invalid_response",
      message: "Operator server returned invalid JSON",
      nextAction: "Retry the action.",
    };
  }
  if (reply.status >= 200 && reply.status < 300) {
    return { ok: true, status: reply.status, data: parsed as T };
  }
  const err = extractApiError(reply.status, parsed);
  const retryAfterSeconds = extractRetryAfterSeconds(parsed);
  return {
    ok: false,
    status: reply.status,
    ...err,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

export interface OperatorStore {
  readonly location: Accessor<WorkspaceLocation>;
  readonly selectedRepoId: Accessor<string | null>;
  /**
   * The repository whose conversation the user opened: the selected one, while the conversation shows. A selection that
   * the registry changed, or an address, does not set it. Null: nothing may ask for a conversation grant.
   */
  readonly conversationRepoId: Accessor<string | null>;
  readonly recentRepoIds: Accessor<readonly string[]>;
  readonly repositories: Accessor<readonly OperatorRepositoryV1[]>;
  readonly staleRegistrations: Accessor<number>;
  readonly repositoriesError: Accessor<string | null>;
  readonly devActivity: Accessor<DevActivitySnapshotV2 | null>;
  readonly devActivityError: Accessor<string | null>;
  readonly refreshing: Accessor<boolean>;
  readonly refreshTick: Accessor<number>;
  readonly lastRefreshedAt: Accessor<string | null>;
  readonly navigate: (next: WorkspaceLocation) => void;
  readonly navigateFragment: (fragment: string) => void;
  /** The user's choice in the repository switch. */
  readonly selectRepo: (repoId: string) => void;
  /** For a user action only. Without a registered repository it shows the page and opens nothing. */
  readonly openConversation: (repoId: string | null) => void;
  readonly closeConversation: () => void;
  readonly refresh: (origin: string) => Promise<void>;
  /** A Dev Activity reply that the background poll read. A malformed one keeps the last good snapshot. */
  readonly applyDevActivity: (body: unknown) => void;
  readonly hydrate: () => Promise<void>;
}

export function createOperatorStore(): OperatorStore {
  const location = signal<WorkspaceLocation>(DEFAULT_LOCATION);
  const selectedRepoId = signal<string | null>(null);
  const conversationRepoId = signal<string | null>(null);
  const recentRepoIds = signal<readonly string[]>([]);
  const repositories = signal<readonly OperatorRepositoryV1[]>([]);
  const staleRegistrations = signal<number>(0);
  const repositoriesError = signal<string | null>(null);
  const devActivity = signal<DevActivitySnapshotV2 | null>(null);
  const devActivityError = signal<string | null>(null);
  const refreshing = signal<boolean>(false);
  const refreshTick = signal<number>(0);
  const lastRefreshedAt = signal<string | null>(null);

  const navigate = (next: WorkspaceLocation) => {
    batch(() => {
      if (next.workspace !== "chat") conversationRepoId.set(null);
      location.set(next);
    });
  };

  const navigateFragment = (fragment: string) => {
    navigate(parseWorkspaceLocation(fragment));
  };

  const selectRepo = (repoId: string) => {
    const updated = [repoId, ...recentRepoIds().filter((id) => id !== repoId)].slice(0, RECENT_LIMIT);
    batch(() => {
      selectedRepoId.set(repoId);
      if (location().workspace === "chat") conversationRepoId.set(repoId);
      recentRepoIds.set(updated);
    });
    void Storage.setItem(
      OPERATOR_RECENT_REPOSITORIES_STORAGE_KEY,
      JSON.stringify(updated),
    ).catch(() => {});
  };

  const openConversation = (repoId: string | null) => {
    batch(() => {
      navigate(CONVERSATION_LOCATION);
      if (repoId === null || !repositories().some((row) => row.repository_id === repoId)) return;
      if (repoId !== selectedRepoId()) selectRepo(repoId);
      conversationRepoId.set(repoId);
    });
  };

  const closeConversation = () => conversationRepoId.set(null);

  const hydrate = async () => {
    try {
      const raw = await Storage.getItem(OPERATOR_RECENT_REPOSITORIES_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          recentRepoIds.set(
            parsed.filter((id): id is string => typeof id === "string").slice(0, RECENT_LIMIT),
          );
        }
      }
    } catch {
      // Ignore storage errors.
    }
  };

  const applyDevActivity = (body: unknown) => {
    let snapshot: DevActivitySnapshotV2;
    try {
      snapshot = decodeDevActivitySnapshot(body);
    } catch {
      return;
    }
    batch(() => {
      devActivity.set(snapshot);
      devActivityError.set(null);
    });
  };

  const refresh = async (origin: string) => {
    refreshing.set(true);
    try {
      const [reposResult, activityResult] = await Promise.all([
        getJson<OperatorRepositoriesV1>(
          origin,
          "/api/v1/repositories",
          decodeOperatorRepositories,
        ),
        getJson<DevActivitySnapshotV2>(
          origin,
          "/api/v1/dev-activity",
          decodeDevActivitySnapshot,
        ),
      ]);

      batch(() => {
        if (reposResult.ok) {
          repositories.set(reposResult.data.repositories);
          staleRegistrations.set(reposResult.data.stale_registrations);
          repositoriesError.set(null);
          const currentSelected = selectedRepoId();
          if (
            currentSelected !== null &&
            !reposResult.data.repositories.some((r) => r.repository_id === currentSelected)
          ) {
            // The next selection is not the user's choice, so it opens no conversation.
            conversationRepoId.set(null);
            selectedRepoId.set(reposResult.data.repositories[0]?.repository_id ?? null);
          } else if (
            currentSelected === null &&
            reposResult.data.repositories.length > 0
          ) {
            selectedRepoId.set(reposResult.data.repositories[0]!.repository_id);
          }
        } else {
          repositoriesError.set(`${reposResult.code}: ${reposResult.message}`);
        }

        if (activityResult.ok) {
          devActivity.set(activityResult.data);
          devActivityError.set(null);
        } else {
          devActivityError.set(`${activityResult.code}: ${activityResult.message}`);
        }

        lastRefreshedAt.set(new Date().toISOString());
        refreshTick.update((n) => n + 1);
      });
    } finally {
      refreshing.set(false);
    }
  };

  return {
    location,
    selectedRepoId,
    conversationRepoId,
    recentRepoIds,
    repositories,
    staleRegistrations,
    repositoriesError,
    devActivity,
    devActivityError,
    refreshing,
    refreshTick,
    lastRefreshedAt,
    navigate,
    navigateFragment,
    selectRepo,
    openConversation,
    closeConversation,
    refresh,
    applyDevActivity,
    hydrate,
  };
}
