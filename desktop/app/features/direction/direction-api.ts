import {
  decodeDirectionSnapshot,
  directionChoiceRoutePath,
  directionRoutePath,
  type DirectionChoiceInput,
  type DirectionSnapshotV1,
} from "@rh/core/operator/direction";
import { decodeWhiteboardChoice } from "@rh/core/operator/pm-chat";
import { getJson } from "../../api/client";
import { postDecodedWrite } from "../../api/write-result";

export type DirectionRead =
  | { readonly state: "ok"; readonly value: DirectionSnapshotV1 }
  | { readonly state: "unavailable"; readonly reason: string };

export type DirectionReader = (origin: string, repositoryId: string, signal: AbortSignal) => Promise<DirectionRead>;

export const fetchDirection: DirectionReader = async (origin, repositoryId, signal) => {
  const answer = await getJson(origin, directionRoutePath(repositoryId), decodeDirectionSnapshot, signal);
  return answer.ok ? { state: "ok", value: answer.data } : { state: "unavailable", reason: answer.code };
};

/** False when the choice was not saved. */
export type DirectionChooser = (repositoryId: string, input: DirectionChoiceInput) => Promise<boolean>;

export const chooseDirection: DirectionChooser = async (repositoryId, input) =>
  (await postDecodedWrite(directionChoiceRoutePath(repositoryId), { ...input }, decodeWhiteboardChoice)).state === "ok";
