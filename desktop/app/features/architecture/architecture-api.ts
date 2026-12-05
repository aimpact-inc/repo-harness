import { OperatorHost } from "repo-harness-native";
import { getConditionalJson } from "../../api/client";
import {
  decodeArchitectureMap,
  decodeArchitectureMapRefusal,
  type ArchitectureMapUnavailableV1,
  type ArchitectureMapV1,
} from "../../contracts/src/core/operator/architecture-map";
import type { ModuleReviewPromptV1 } from "../../contracts/src/core/review/module-review-prompt";
import { sceneSvg, type PlacedScene, type SceneBox } from "./architecture-scene";

/** The route's typed refusal. */
export interface ArchitectureRefusal {
  readonly state: "unavailable";
  readonly reason: string;
}

/** Conditional response wrapper (`null` represents 304 Not Modified). */
export type ConditionalArchitectureResult =
  | { readonly body: unknown; readonly etag: string | null }
  | ArchitectureRefusal
  | null;

export type ArchitectureConditionalReader = (
  origin: string,
  path: string,
  etag: string | null,
  signal: AbortSignal,
) => Promise<ConditionalArchitectureResult>;

export type ArchitectureMapRead =
  | { readonly state: "ok"; readonly map: ArchitectureMapV1 }
  | ArchitectureMapUnavailableV1
  | { readonly state: "unavailable"; readonly reason: "unreachable" };

export type ArchitectureMapReader = (
  origin: string,
  repositoryId: string,
  signal: AbortSignal,
) => Promise<ArchitectureMapRead>;

/**
 * Conditional read for `/api/v1/repositories/:id/architecture/*` routes.
 * Returns `null` on HTTP 304 so callers keep the current value untouched.
 */
export async function fetchArchitecture(
  origin: string,
  path: string,
  etag: string | null,
  signal: AbortSignal,
): Promise<ConditionalArchitectureResult> {
  const res = await getConditionalJson(origin, path, etag, signal);
  if (res.status === 304) return null;
  if (res.status === "unreachable") throw new Error("unavailable");
  if (res.status === "refused") {
    if (/^[a-z][a-z0-9_]{0,63}$/u.test(res.code)) {
      return { state: "unavailable", reason: res.code };
    }
    throw new Error("unavailable");
  }
  return { body: res.body, etag: res.etag };
}

export async function fetchArchitectureMap(
  origin: string,
  repositoryId: string,
  signal: AbortSignal,
): Promise<ArchitectureMapRead> {
  try {
    const response = await fetch(
      `${origin}/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/map`,
      { signal },
    );
    let body: unknown = null;
    try {
      body = (await response.json()) as unknown;
    } catch {
      body = null;
    }
    if (!response.ok) {
      return decodeArchitectureMapRefusal(body) ?? { state: "unavailable", reason: "unreachable" };
    }
    try {
      return { state: "ok", map: decodeArchitectureMap(body) };
    } catch {
      return { state: "unavailable", reason: "architecture_map_invalid" };
    }
  } catch {
    return { state: "unavailable", reason: "unreachable" };
  }
}

export function repositoryArchitecturePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/modules`;
}

export function historyArchitecturePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/history`;
}

export function refactorArchitecturePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/architecture/refactor`;
}

/** Exact CLI command the Bot runs for the selected module review prompt shard. */
export function reviewPromptCommand(
  prompt: Pick<ModuleReviewPromptV1, "capability_id" | "shard" | "mode" | "base" | "head">,
): string {
  const command = `rh arch module review-prompt ${prompt.capability_id} --shard ${prompt.shard.index}`;
  return prompt.mode === "diff" ? `${command} --base ${prompt.base} --head ${prompt.head}` : command;
}

/** Save a rendered PlacedScene SVG through the native macOS save dialog. */
export function saveSceneSvg(
  defaultName: string,
  scene: PlacedScene,
  lines: (box: SceneBox) => readonly string[],
): void {
  const svg = sceneSvg(scene, lines);
  void OperatorHost.saveSvgFile(defaultName, svg).catch(() => {});
}

export function isAnsweredArchitectureRead(
  read: { readonly state?: string } | ArchitectureRefusal | null,
): boolean {
  if (read === null) return false;
  if (!("state" in read) || read.state === "ok") return true;
  if (!("reason" in read) || typeof read.reason !== "string") return true;
  return (
    read.reason !== "unreachable"
    && read.reason !== "timeout"
    && read.reason !== "unavailable"
  );
}
