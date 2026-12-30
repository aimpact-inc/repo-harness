import {
  decodeDirectionSnapshot,
  directionRoutePath,
  type DirectionSnapshotV1,
} from "@rh/core/operator/direction";
import { getJson } from "../../api/client";

export type DirectionRead =
  | { readonly state: "ok"; readonly value: DirectionSnapshotV1 }
  | { readonly state: "unavailable"; readonly reason: string };

export type DirectionReader = (origin: string, repositoryId: string, signal: AbortSignal) => Promise<DirectionRead>;

export const fetchDirection: DirectionReader = async (origin, repositoryId, signal) => {
  const answer = await getJson(origin, directionRoutePath(repositoryId), decodeDirectionSnapshot, signal);
  return answer.ok ? { state: "ok", value: answer.data } : { state: "unavailable", reason: answer.code };
};
