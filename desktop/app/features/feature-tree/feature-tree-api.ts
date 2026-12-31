import { decodeFeatureTree, featureTreePath, type FeatureTreeV1 } from "@rh/core/operator/feature-tree-view";
import { effect, signal, type Accessor } from "nsh";
import { getJson } from "../../api/client";

const REFRESH_MS = 60_000;
const PENDING_RETRY_MS = 4_000;

export type FeatureTreeRead =
  | { readonly state: "ok"; readonly value: FeatureTreeV1 }
  | { readonly state: "unavailable"; readonly reason: string };
export type FeatureTreeReader = (origin: string, repositoryId: string, signal: AbortSignal) => Promise<FeatureTreeRead>;

export const fetchFeatureTree: FeatureTreeReader = async (origin, repositoryId, abort) => {
  const answer = await getJson(origin, featureTreePath(repositoryId), decodeFeatureTree, abort);
  return answer.ok ? { state: "ok", value: answer.data } : { state: "unavailable", reason: answer.code };
};

export interface FeatureTreeSource {
  /** Null while no server is known. */
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshGeneration: number;
  readonly read: FeatureTreeReader;
}

/** The feature tree of the repository in `source`, read again now and then. Null until the first answer. */
export function createFeatureTree(source: Accessor<FeatureTreeSource>): Accessor<FeatureTreeRead | null> {
  const result = signal<{ readonly key: string; readonly read: FeatureTreeRead } | null>(null);
  const keyOf = ({ origin, repositoryId }: FeatureTreeSource) => JSON.stringify([origin, repositoryId]);
  effect(() => {
    const own = source();
    const { origin } = own;
    if (origin === null) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const read = await own.read(origin, own.repositoryId, abort.signal);
      if (abort.signal.aborted) return;
      result.set({ key: keyOf(own), read });
      timer = setTimeout(() => void load(), read.state === "unavailable" && read.reason === "direction_pending" ? PENDING_RETRY_MS : REFRESH_MS);
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  });
  return () => {
    const last = result();
    return last?.key === keyOf(source()) ? last.read : null;
  };
}
