import { getJson } from "../../api/client";
import {
  postDecodedWrite,
  type OperatorApiErrorV1,
  type OperatorWriteAnswer,
} from "../../api/write-result";
import {
  decodeArchitectureDocsRunAccepted,
  decodeArchitectureDocsRunView,
  decodeArchitectureDocsStatus,
  type ArchitectureDocsActionKind,
  type ArchitectureDocsRunAcceptedV1,
  type ArchitectureDocsRunViewV1,
  type ArchitectureDocsStatusV1,
} from "@rh/core/operator/architecture-docs-action";

const RUNS_PATH = "/api/v1/architecture/docs-runs";
export const ARCHITECTURE_DOCS_POLL_MS = 1500;

export type ArchitectureDocsStatusRead =
  | { readonly state: "ok"; readonly status: ArchitectureDocsStatusV1 }
  | { readonly state: "unavailable"; readonly reason: string };

export type ArchitectureDocsRunWrite = OperatorWriteAnswer<ArchitectureDocsRunAcceptedV1>;

export type ArchitectureDocsRunViewRead =
  | { readonly state: "ok"; readonly view: ArchitectureDocsRunViewV1 }
  | { readonly state: "refused"; readonly error: OperatorApiErrorV1 }
  | { readonly state: "unreachable" };

export type ArchitectureDocsStatusReader = (
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
) => Promise<ArchitectureDocsStatusRead>;

export async function fetchArchitectureDocsStatus(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<ArchitectureDocsStatusRead> {
  const res = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/docs-status`,
    undefined,
    signal,
  );
  if (!res.ok) return { state: "unavailable", reason: res.code };
  try {
    return { state: "ok", status: decodeArchitectureDocsStatus(res.data) };
  } catch {
    return { state: "unavailable", reason: "invalid" };
  }
}

export function dispatchArchitectureDocsRun(input: {
  readonly request_id: string;
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
  readonly runtime?: string;
}): Promise<ArchitectureDocsRunWrite> {
  const body: Record<string, unknown> = {
    repository_id: input.repository_id,
    action: input.action,
    ...(input.runtime ? { runtime: input.runtime } : {}),
  };
  return postDecodedWrite(RUNS_PATH, body, decodeArchitectureDocsRunAccepted, input.request_id);
}

export async function fetchArchitectureDocsRunView(
  origin: string,
  runId: string,
  signal?: AbortSignal,
): Promise<ArchitectureDocsRunViewRead> {
  const res = await getJson<unknown>(origin, `${RUNS_PATH}/${encodeURIComponent(runId)}`, undefined, signal);
  if (!res.ok) {
    if (res.status === 0 || res.code === "network_error") return { state: "unreachable" };
    return {
      state: "refused",
      error: { code: res.code, message: res.message, next_action: res.nextAction ?? "" },
    };
  }
  try {
    return { state: "ok", view: decodeArchitectureDocsRunView(res.data) };
  } catch {
    return { state: "unreachable" };
  }
}
