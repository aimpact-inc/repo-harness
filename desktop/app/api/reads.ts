import {
  DEV_ACTIVITY_TRUNCATED_REASON_PREFIX,
  type DevActivityAttention,
  type DevActivityItem,
  type DevActivityRepository,
  type DevActivitySnapshotV2,
  type DevActivitySourceHealth,
  type DevActivitySourceStatus,
} from "../contracts/src/core/dev-activity/types";
import { decodeNotifyStatus, type NotifyStatusV1 } from "../contracts/src/core/operator/notify-status";
import type { OperatorRepositoryV1 } from "../contracts/src/core/operator/repositories";
import {
  decodeRuntimeOverlay,
  type RuntimeOverlay,
} from "../contracts/src/core/operator/runtime-status";
import {
  decodeTaskExecutionView,
  type ExecutionStateUnavailableReason,
  type TaskExecutionViewEntry,
  type TaskExecutionViewV1,
} from "../contracts/src/core/operator/execution-state";
import {
  decodeTestsSnapshot,
  TESTS_UNAVAILABLE_REASONS,
  type TestsSnapshotV1,
  type TestsUnavailableReason,
} from "../contracts/src/core/operator/tests";
import { getJson, postWrite, type ApiWriteResult } from "./client";
import { relativeAge, t } from "../i18n";

export const REPORTING_PRESETS = ["follow", "zh-CN", "en"] as const;
export type ReportingPreset = (typeof REPORTING_PRESETS)[number];
export const DOCUMENTATION_LANGUAGES = ["en", "zh-CN", "follow-user"] as const;
export type DocumentationLanguage = (typeof DOCUMENTATION_LANGUAGES)[number];

export interface ReportingHost {
  readonly host: string;
  readonly state: string;
  readonly preset: ReportingPreset | "custom" | null;
}

export function ageWords(at: string, now: number): string {
  const age = relativeAge(at, now);
  return age ? t(age.key, { count: age.count }) : t("status.observedUnknown");
}

export function registeredLabel(
  repositories: readonly OperatorRepositoryV1[],
  id: string,
): string {
  const repo = repositories.find((row) => row.repository_id === id);
  if (!repo) return id;
  const shared =
    repositories.filter((row) => row.display_name === repo.display_name).length > 1;
  return shared ? `${repo.display_name} · ${id}` : repo.display_name;
}

export function repositoryById(
  snapshot: DevActivitySnapshotV2,
  id: string,
): DevActivityRepository | null {
  return snapshot.repositories.find((r) => r.repository_id === id) ?? null;
}

export function repositoryLabel(
  repositories: readonly DevActivityRepository[],
  id: string,
): string {
  const repository = repositories.find((row) => row.repository_id === id);
  if (!repository) return id;
  const shared =
    repositories.filter((row) => row.display_name === repository.display_name).length > 1;
  if (!shared) return repository.display_name;
  return `${repository.display_name} · ${repository.github ?? repository.repository_id}`;
}

export function attentionItem(
  snapshot: DevActivitySnapshotV2,
  row: DevActivityAttention,
): DevActivityItem | null {
  return snapshot.items.find((item) => item.id === row.subject_id) ?? null;
}

export type SourceHealthCounts = Readonly<Record<DevActivitySourceStatus, number>>;

export function sourceHealth(repositories: readonly DevActivityRepository[]): SourceHealthCounts {
  const counts: Record<DevActivitySourceStatus, number> = {
    ok: 0,
    stale: 0,
    unavailable: 0,
    not_configured: 0,
  };
  for (const repository of repositories) {
    for (const source of repository.sources) counts[source.status] += 1;
  }
  return counts;
}

export function truncatedCategories(source: DevActivitySourceHealth): readonly string[] | null {
  return source.reason?.startsWith(DEV_ACTIVITY_TRUNCATED_REASON_PREFIX)
    ? source.reason.slice(DEV_ACTIVITY_TRUNCATED_REASON_PREFIX.length).split("_")
    : null;
}

export function failedSources(
  repository: DevActivityRepository,
): readonly DevActivitySourceHealth[] {
  return repository.sources.filter(
    (source) =>
      source.kind !== "runtime" &&
      (source.status === "unavailable" || source.status === "stale") &&
      !(truncatedCategories(source)?.every((category) => category !== "open") ?? false),
  );
}

export function openPullRequests(
  items: readonly DevActivityItem[],
  repositoryId: string,
): number {
  return items.filter(
    (item) => item.repository_id === repositoryId && item.pull_request?.state === "open",
  ).length;
}

export function worktreeCount(
  items: readonly DevActivityItem[],
  repositoryId: string,
): number {
  return new Set(
    items
      .filter((item) => item.repository_id === repositoryId)
      .flatMap((item) => item.worktrees.map((tree) => tree.directory)),
  ).size;
}

export type CiRepairsReason = TestsUnavailableReason | "repairs_unavailable" | "unreachable";
export interface CiRepairIssue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
}
export type CiRepairsRead =
  | { readonly state: "ok"; readonly repository_id: string; readonly issues: readonly CiRepairIssue[] }
  | { readonly state: "unavailable"; readonly repository_id: string; readonly reason: CiRepairsReason };

function testsReason(code: string): TestsUnavailableReason | "unreachable" {
  return (TESTS_UNAVAILABLE_REASONS as readonly string[]).includes(code)
    ? (code as TestsUnavailableReason)
    : "unreachable";
}

export type TestsRead =
  | { readonly state: "ok"; readonly snapshot: TestsSnapshotV1 }
  | { readonly state: "unavailable"; readonly reason: TestsUnavailableReason | "unreachable" };

export async function fetchTestsSnapshot(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<TestsRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/tests`,
    undefined,
    signal,
  );
  if (!answer.ok) {
    return {
      state: "unavailable",
      reason: answer.status === 0 ? "unreachable" : testsReason(answer.code),
    };
  }
  try {
    return { state: "ok", snapshot: decodeTestsSnapshot(answer.data) };
  } catch {
    return { state: "unavailable", reason: "tests_invalid" };
  }
}

export async function fetchCiRepairs(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<CiRepairsRead> {
  const snap = await fetchTestsSnapshot(origin, repositoryId, signal);
  if (snap.state === "unavailable") {
    return { state: "unavailable", repository_id: repositoryId, reason: snap.reason };
  }
  const { repairs } = snap.snapshot;
  return repairs.state === "ok"
    ? { state: "ok", repository_id: repositoryId, issues: repairs.issues }
    : { state: "unavailable", repository_id: repositoryId, reason: repairs.reason };
}

export type ExecutionReason =
  | ExecutionStateUnavailableReason
  | "execution_state_invalid"
  | "unreachable";
export type ExecutionRead =
  | { readonly state: "ok"; readonly repository_id: string; readonly view: TaskExecutionViewV1 }
  | { readonly state: "unavailable"; readonly repository_id: string; readonly reason: ExecutionReason };

const EXECUTION_REASONS: Readonly<Record<string, true>> = {
  execution_state_pending: true,
  registry_unavailable: true,
  repository_not_found: true,
  execution_state_unavailable: true,
  execution_state_invalid: true,
};

export async function fetchExecution(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<ExecutionRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/execution`,
    undefined,
    signal,
  );
  if (!answer.ok) {
    return {
      state: "unavailable",
      repository_id: repositoryId,
      reason:
        answer.status === 0 || !Object.hasOwn(EXECUTION_REASONS, answer.code)
          ? "unreachable"
          : (answer.code as ExecutionReason),
    };
  }
  try {
    return { state: "ok", repository_id: repositoryId, view: decodeTaskExecutionView(answer.data) };
  } catch {
    return { state: "unavailable", repository_id: repositoryId, reason: "execution_state_invalid" };
  }
}

export type VerifiedTask = Extract<TaskExecutionViewEntry, { readonly state: "verified" }>;
export type ItemOwner =
  | { readonly state: "reading" }
  | { readonly state: "unavailable"; readonly reason: ExecutionReason }
  | { readonly state: "none" }
  | { readonly state: "verified"; readonly tasks: readonly VerifiedTask[] };

export function itemOwner(
  executions: readonly ExecutionRead[] | null,
  item: Pick<DevActivityItem, "repository_id" | "branch">,
): ItemOwner {
  const read = executions?.find((row) => row.repository_id === item.repository_id);
  if (read === undefined) return { state: "reading" };
  if (read.state === "unavailable") return { state: "unavailable", reason: read.reason };
  const tasks = read.view.tasks.filter(
    (task): task is VerifiedTask => task.state === "verified" && task.branch === item.branch,
  );
  return tasks.length > 0 ? { state: "verified", tasks } : { state: "none" };
}

export function ownerAgents(tasks: readonly VerifiedTask[]): string {
  const name = t(`setup.host.${tasks[0]!.agent}`);
  return tasks.length > 1 ? `${name} +${tasks.length - 1}` : name;
}

export async function fetchNotifyStatus(
  origin: string,
  signal?: AbortSignal,
): Promise<NotifyStatusV1> {
  const answer = await getJson<NotifyStatusV1>(
    origin,
    "/api/v1/notify/status",
    decodeNotifyStatus,
    signal,
  );
  if (!answer.ok) throw new Error(answer.code);
  return answer.data;
}

export async function fetchRuntimeOverlay(
  origin: string,
  signal?: AbortSignal,
): Promise<RuntimeOverlay> {
  const answer = await getJson<RuntimeOverlay>(
    origin,
    "/api/v1/runtime/status",
    decodeRuntimeOverlay,
    signal,
  );
  if (!answer.ok) throw new Error(answer.code);
  return answer.data;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}

export async function fetchReportingLanguage(
  origin: string,
  signal?: AbortSignal,
): Promise<readonly ReportingHost[]> {
  const answer = await getJson<readonly ReportingHost[]>(
    origin,
    "/api/v1/settings/report-language",
    (raw) => {
      const hosts = (raw as { readonly hosts?: unknown } | null)?.hosts;
      if (!Array.isArray(hosts)) throw new Error("hosts must be a list");
      return hosts.map(
        (item: { readonly host?: unknown; readonly state?: unknown; readonly preset?: unknown }) => {
          if (typeof item.host !== "string" || typeof item.state !== "string") {
            throw new Error("host entry is malformed");
          }
          if (item.preset !== null && item.preset !== "custom" && !isOneOf(REPORTING_PRESETS, item.preset)) {
            throw new Error("preset is unknown");
          }
          return { host: item.host, state: item.state, preset: item.preset };
        },
      );
    },
    signal,
  );
  if (!answer.ok) throw new Error(answer.code);
  return answer.data;
}

export async function writeReportingLanguage(
  preset: ReportingPreset,
  requestId?: string,
): Promise<ApiWriteResult<unknown>> {
  return postWrite("/api/v1/settings/report-language", { preset }, requestId);
}

export async function fetchDocumentationLanguage(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<DocumentationLanguage | null> {
  const answer = await getJson<DocumentationLanguage | null>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/documentation-language`,
    (raw) => {
      const language = (raw as { readonly language?: unknown } | null)?.language;
      if (language === null) return null;
      if (!isOneOf(DOCUMENTATION_LANGUAGES, language)) throw new Error("language is unknown");
      return language;
    },
    signal,
  );
  if (!answer.ok) throw new Error(answer.code);
  return answer.data;
}

export async function writeDocumentationLanguage(
  repositoryId: string,
  language: DocumentationLanguage,
  requestId?: string,
): Promise<ApiWriteResult<unknown>> {
  return postWrite(
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/documentation-language`,
    { language },
    requestId,
  );
}
