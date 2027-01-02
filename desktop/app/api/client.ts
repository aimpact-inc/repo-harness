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
  START_LOCATION,
  PM_LOCATION,
  boardRepository,
  parseWorkspaceLocation,
  type WorkspaceLocation,
} from "./location";
import { createLastRepository, type LastRepositoryStorage } from "./last-repository";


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
      nextAction: "Reopen Repo Harness Desktop and retry.",
    };
  }
}

export type BbsHomeRead =
  | { readonly state: "ok"; readonly home: BbsHomeV1 }
  /** Only the service's reason code crosses. Its message can name private detail, so the page never gets it. */
  | { readonly state: "refused"; readonly code: string };

/** The same private projection read opts into current local Factory facts only while that view is active. */
export async function fetchBbsHome(factory = false): Promise<BbsHomeRead> {
  try {
    const reply = await OperatorHost.postWrite("/api/v1/home/bbs", factory ? '{"factory":true}' : "{}");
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

export interface CodeSelection {
  readonly seatRef?: string;
  readonly repositoryId: string;
  readonly binding: string | null;
}

export interface OperatorStore {
  readonly code: Accessor<CodeSelection | null>;
  readonly setCode: (selection: CodeSelection | null) => void;
  readonly location: Accessor<WorkspaceLocation>;
  readonly selectedRepoId: Accessor<string | null>;
  /**
   * The repository whose conversation the user opened: the selected one, while the conversation shows. A selection that
   * the registry changed, or an address, does not set it. Null: nothing may ask for a conversation grant.
   */
  readonly conversationRepoId: Accessor<string | null>;
  /** The worker thread that the user opened in that conversation. It ends with the conversation. */
  readonly openThread: Accessor<ThreadPick | null>;
  readonly pickThread: (pick: ThreadPick | null) => void;
  readonly repositories: Accessor<readonly OperatorRepositoryV1[]>;
  readonly staleRegistrations: Accessor<number>;
  readonly repositoriesError: Accessor<string | null>;
  /** Last verified registry reply of one exact host epoch; null while registry is reading or unreadable. */
  readonly registryObservation: Accessor<{readonly origin:string;readonly hostEpoch:object|undefined;readonly repositories:readonly OperatorRepositoryV1[]}|null>;
  /** The current registry attempt settled, independently of Dev Activity. */
  readonly registryRead: Accessor<boolean>;
  readonly devActivity: Accessor<DevActivitySnapshotV2 | null>;
  readonly devActivityError: Accessor<string | null>;
  readonly refreshing: Accessor<boolean>;
  readonly refreshTick: Accessor<number>;
  readonly lastRefreshedAt: Accessor<string | null>;
  readonly navigate: (next: WorkspaceLocation) => void;
  readonly navigateFragment: (fragment: string) => void;
  /** Starts loading the local preference. The first verified registry read may restore the project. */
  readonly hydrateRepository: () => Promise<void>;
  /** The user's choice in the repository switch. */
  readonly selectRepo: (repoId: string) => void;
  /** The flat Bot project row opens the persistent PM, never a Worker conversation. */
  readonly openProjectPm: (repoId: string) => void;
  /** For a user action only. Without a registered repository it shows the page and opens nothing. */
  readonly openConversation: (repoId: string | null, thread?: ThreadPick) => void;
  readonly closeConversation: () => void;
  readonly refresh: (origin: string, hostEpoch?:object) => Promise<void>;
  readonly invalidateRegistry: () => void;
  /** Reads Dev Activity in the background. A failed or malformed read keeps the last good snapshot. */
  readonly readDevActivity: (origin: string, signalAbort: AbortSignal) => Promise<void>;
}

/** A thread by its id, or by the seat that runs it while no conversation was read. */
export type ThreadPick =
  | { readonly thread_id: string; readonly seat_ref: string | null }
  | { readonly thread_id: null; readonly seat_ref: string };

export function createOperatorStore(storage: LastRepositoryStorage = Storage): OperatorStore {
  const lastRepository = createLastRepository(storage);
  const location = signal<WorkspaceLocation>(START_LOCATION);
  const selectedRepoId = signal<string | null>(null);
  const code = signal<CodeSelection | null>(null);
  const conversationRepoId = signal<string | null>(null);
  const openThread = signal<ThreadPick | null>(null);
  const repositories = signal<readonly OperatorRepositoryV1[]>([]);
  const staleRegistrations = signal<number>(0);
  const repositoriesError = signal<string | null>(null);
  const registryObservation = signal<{readonly origin:string;readonly hostEpoch:object|undefined;readonly repositories:readonly OperatorRepositoryV1[]}|null>(null);
  const registryRead = signal(false);
  let refreshGeneration = 0;
  let activeRefresh:AbortController|null=null;
  const devActivity = signal<DevActivitySnapshotV2 | null>(null);
  const devActivityError = signal<string | null>(null);
  const refreshing = signal<boolean>(false);
  const refreshTick = signal<number>(0);
  const lastRefreshedAt = signal<string | null>(null);

  const closeConversation = () =>
    batch(() => {
      code.set(null);
      conversationRepoId.set(null);
      openThread.set(null);
    });

  const applyNavigation = (next: WorkspaceLocation) => {
    lastRepository.cancel();
    batch(() => {
      code.set(null);
      if (next.workspace !== "chat") closeConversation();
      location.set(next);
    });
  };

  const selectRepo = (repoId: string) => {
    if (!repositories().some(row => row.repository_id === repoId)) return;
    void lastRepository.remember(repoId);
    batch(() => {
      code.set(null);
      selectedRepoId.set(repoId);
      if (location().workspace === "chat") conversationRepoId.set(repoId);
    });
  };

  const navigate = (next: WorkspaceLocation) => {
    batch(() => {
      applyNavigation(next);
      // Home/Progress links are also explicit selections, not just the switcher.
      const id = next.workspace === "board" ? boardRepository(next.item) : null;
      if (id !== null) selectRepo(id);
    });
  };

  const navigateFragment = (fragment: string) => {
    // An address may open a view but cannot rewrite the user's saved selection.
    applyNavigation(parseWorkspaceLocation(fragment));
  };

  const hydrateRepository = lastRepository.hydrate;

  const openProjectPm = (repoId: string) => {
    if (!repositories().some(row => row.repository_id === repoId)) return;
    batch(() => {
      navigate(PM_LOCATION);
      selectRepo(repoId);
    });
  };

  const openConversation = (repoId: string | null, thread?: ThreadPick) => {
    batch(() => {
      navigate(CONVERSATION_LOCATION);
      openThread.set(thread ?? null);
      if (repoId === null || !repositories().some((row) => row.repository_id === repoId)) return;
      selectRepo(repoId);
      conversationRepoId.set(repoId);
    });
  };

  const readDevActivity = async (origin: string, signalAbort: AbortSignal) => {
    const result = await getJson(origin, "/api/v1/dev-activity", decodeDevActivitySnapshot, signalAbort);
    if (!result.ok || signalAbort.aborted) return;
    batch(() => {
      devActivity.set(result.data);
      devActivityError.set(null);
    });
  };

  const invalidateRegistry = () => {
    ++refreshGeneration;activeRefresh?.abort();activeRefresh=null;
    batch(()=>{registryObservation.set(null);registryRead.set(false);refreshing.set(false);});
  };
  const refresh = async (origin: string, hostEpoch?:object) => {
    const generation=++refreshGeneration;
    activeRefresh?.abort();const controller=new AbortController();activeRefresh=controller;
    batch(()=>{refreshing.set(true);registryObservation.set(null);registryRead.set(false);});
    const current = () => generation===refreshGeneration && !controller.signal.aborted;
    try {
      const readRegistry = async () => {
        await lastRepository.ready();
        if (!current()) return;
        const reposResult = await getJson<OperatorRepositoriesV1>(
          origin, "/api/v1/repositories", decodeOperatorRepositories, controller.signal,
        );
        if (!current()) return;
        batch(() => {
          if (reposResult.ok) {
            const active = code();
            if (active && !reposResult.data.repositories.some(r => r.repository_id === active.repositoryId)) code.set(null);
            repositories.set(reposResult.data.repositories);
            registryObservation.set({origin,hostEpoch,repositories:reposResult.data.repositories});
            staleRegistrations.set(reposResult.data.stale_registrations);
            repositoriesError.set(null);
            const resume = lastRepository.take(reposResult.data.repositories);
            if (resume !== null) {
              closeConversation();
              selectedRepoId.set(resume);
              // Same landing as clicking the project in the sidebar. No Worker grant or session.
              location.set(PM_LOCATION);
            }
            const currentSelected = selectedRepoId();
            if (
              currentSelected !== null &&
              !reposResult.data.repositories.some((r) => r.repository_id === currentSelected)
            ) {
              // The next selection is not the user's choice, so it opens no conversation.
              closeConversation();
              if (location().workspace === "pm") location.set(DEFAULT_LOCATION);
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

          registryRead.set(true);
          lastRefreshedAt.set(new Date().toISOString());
          refreshTick.update((n) => n + 1);
        });
      };
      const readActivity = async () => {
        const activityResult = await getJson<DevActivitySnapshotV2>(
          origin, "/api/v1/dev-activity", decodeDevActivitySnapshot, controller.signal,
        );
        if (!current()) return;
        batch(() => {
          if (activityResult.ok) {
            devActivity.set(activityResult.data);
            devActivityError.set(null);
          } else {
            devActivityError.set(`${activityResult.code}: ${activityResult.message}`);
          }
        });
      };
      // A slow activity collection must not hide a completed, verified registry reply.
      await Promise.all([readRegistry(), readActivity()]);
    } finally {
      if(generation===refreshGeneration){activeRefresh=null;refreshing.set(false);}
    }
  };

  return {
    location,
    code,
    setCode: (choice) => {
      lastRepository.cancel();
      if (choice !== null && repositories().some(row => row.repository_id === choice.repositoryId)) {
        void lastRepository.remember(choice.repositoryId);
      }
      // Code-only selection does not change the conversation grant or selected Bot.
      code.set(choice);
    },
    selectedRepoId,
    conversationRepoId,
    openThread,
    pickThread: (pick) => openThread.set(pick),
    repositories,
    staleRegistrations,
    repositoriesError,
    registryObservation,
    registryRead,
    devActivity,
    devActivityError,
    refreshing,
    refreshTick,
    lastRefreshedAt,
    navigate,
    navigateFragment,
    hydrateRepository,
    selectRepo,
    openProjectPm,
    openConversation,
    closeConversation,
    refresh,
    invalidateRegistry,
    readDevActivity,
  };
}
