import { getJson } from "../../api/client";
import {
  postDecodedWrite,
  type OperatorApiErrorV1,
  type OperatorWriteAnswer,
} from "../../api/write-result";
import {
  decodeArchitectureContractDriftView,
  decodeArchitectureRepairAccepted,
  decodeArchitectureRepairView,
  type ArchitectureContractDriftViewV1,
  type ArchitectureRepairAcceptedV1,
  type ArchitectureRepairViewV1,
} from "@rh/core/operator/architecture-steward";

const REPAIRS_PATH = "/api/v1/architecture/repairs";
export const ARCHITECTURE_REPAIR_POLL_MS = 1200;

export type ArchitectureDriftRead =
  | { readonly state: "ok"; readonly drift: ArchitectureContractDriftViewV1 }
  | { readonly state: "unavailable"; readonly reason: string };

export type ArchitectureRepairWrite = OperatorWriteAnswer<ArchitectureRepairAcceptedV1>;

export type ArchitectureRepairViewRead =
  | { readonly state: "ok"; readonly view: ArchitectureRepairViewV1 }
  | { readonly state: "refused"; readonly error: OperatorApiErrorV1 }
  | { readonly state: "unreachable" };

export async function fetchArchitectureContractDrift(
  origin: string,
  repositoryId: string,
  signal?: AbortSignal,
): Promise<ArchitectureDriftRead> {
  const res = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/drift`,
    undefined,
    signal,
  );
  if (!res.ok) {
    return { state: "unavailable", reason: res.code };
  }
  try {
    return { state: "ok", drift: decodeArchitectureContractDriftView(res.data) };
  } catch {
    return { state: "unavailable", reason: "invalid" };
  }
}

export function dispatchArchitectureOarRepair(input: {
  readonly request_id: string;
  readonly repository_id: string;
  readonly finding_id: string;
  readonly runtime?: string;
}): Promise<ArchitectureRepairWrite> {
  const body: Record<string, unknown> = {
    repository_id: input.repository_id,
    finding_id: input.finding_id,
    ...(input.runtime ? { runtime: input.runtime } : {}),
  };
  return postDecodedWrite(REPAIRS_PATH, body, decodeArchitectureRepairAccepted, input.request_id);
}

export async function fetchArchitectureRepairView(
  origin: string,
  repairId: string,
  signal?: AbortSignal,
): Promise<ArchitectureRepairViewRead> {
  const res = await getJson<unknown>(origin, `${REPAIRS_PATH}/${encodeURIComponent(repairId)}`, undefined, signal);
  if (!res.ok) {
    if (res.status === 0 || res.code === "network_error") return { state: "unreachable" };
    return {
      state: "refused",
      error: { code: res.code, message: res.message, next_action: res.nextAction ?? "" },
    };
  }
  try {
    return { state: "ok", view: decodeArchitectureRepairView(res.data) };
  } catch {
    return { state: "unreachable" };
  }
}
