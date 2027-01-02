import { getJson } from "../../api/client";
import { decodeArchitectureContractDriftView, type ArchitectureContractDriftViewV1 } from "@rh/core/operator/architecture-steward";

export type ArchitectureDriftRead =
  | { readonly state: "ok"; readonly drift: ArchitectureContractDriftViewV1 }
  | { readonly state: "unavailable"; readonly reason: string };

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
    const drift = decodeArchitectureContractDriftView(res.data);
    return drift.repository_id === repositoryId ? { state: "ok", drift } : { state: "unavailable", reason: "identity" };
  } catch {
    return { state: "unavailable", reason: "invalid" };
  }
}
