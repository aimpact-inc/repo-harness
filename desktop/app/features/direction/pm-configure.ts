import { OperatorHost } from "repo-harness-native";
import {
  decodePmConfigurationDiscovery, decodePmConfigurationResult, decodePmConfigurationView, pmConfigurationPath,
  type PmBrainChoice, type PmConfigurationDiscovery,
} from "@rh/core/operator/pm-configuration";
import { decodePmDefaultBrainDiscovery, decodePmDefaultBrainResult, PM_DEFAULT_BRAIN_PATH } from "@rh/core/operator/pm-default-brain";
import type { ProjectPmSettingsResult, ProjectPmSettingsView } from "@rh/core/board/pm-configuration";
import { postDecodedWrite, type OperatorWriteAnswer } from "../../api/write-result";

export type PmRead<T> = { readonly state: "ok"; readonly value: T } | { readonly state: "refused"; readonly code: string } | { readonly state: "failed" };

async function readPm<T>(repositoryId: string, fields: Record<string, true>, decode: (raw: unknown) => T): Promise<PmRead<T>> {
  try {
    const reply = await OperatorHost.postWrite(`${pmConfigurationPath(repositoryId)}/read`, JSON.stringify(fields));
    const raw = JSON.parse(reply.body);
    if (reply.status === 200) return { state: "ok", value: decode(raw) };
    return typeof raw?.error?.code === "string" ? { state: "refused", code: raw.error.code } : { state: "failed" };
  } catch {
    return { state: "failed" };
  }
}
const scope = (localOnly: boolean): Record<string, true> => localOnly ? { local_only: true } : {};

/** The project's own PM, without a look at the agents of this computer. */
export const readProjectPm = (repositoryId: string, localOnly = false): Promise<PmRead<ProjectPmSettingsView>> =>
  readPm(repositoryId, scope(localOnly), (raw) => decodePmConfigurationView(raw, repositoryId));

/** The project's own PM, the agents that can be it, and the PM that this computer starts with. */
export const discoverProjectPm = (repositoryId: string, localOnly = false): Promise<PmRead<PmConfigurationDiscovery>> =>
  readPm(repositoryId, { discover_brains: true, ...scope(localOnly) }, (raw) => decodePmConfigurationDiscovery(raw, repositoryId));

/** Whether the project has its own PM. A PM that cannot be verified counts as none. */
export async function configuredPm(repositoryId: string): Promise<boolean> {
  // A local-only read also works before GitHub login.
  for (const localOnly of [false, true]) {
    const read = await readProjectPm(repositoryId, localOnly);
    if (read.state === "ok") return read.value.pm !== null;
  }
  return false;
}

/** One write. The same id and selection go again while its result is not known. */
export interface PmRequest {
  readonly id: string;
  readonly revision: string;
  readonly brain: Pick<PmBrainChoice, "harness" | "model">;
  readonly localOnly: boolean;
}
export const applyProjectPm = (repositoryId: string, request: PmRequest): Promise<OperatorWriteAnswer<ProjectPmSettingsResult>> =>
  postDecodedWrite(`${pmConfigurationPath(repositoryId)}/apply`, {
    expected_revision: request.revision,
    ...scope(request.localOnly),
    brains: [{ harness: request.brain.harness, model: request.brain.model }],
  }, (raw) => {
    const result = decodePmConfigurationResult(raw, repositoryId);
    if ((result.github === null) !== request.localOnly) throw new Error("PM configuration scope changed");
    return result;
  }, request.id);

/** The first PM that the owner chooses is the one that other projects start with. A stored one is never replaced here. */
export async function keepAsFirstChoice(brain: PmRequest["brain"]): Promise<void> {
  try {
    const reply = await OperatorHost.postWrite(`${PM_DEFAULT_BRAIN_PATH}/read`, "{}");
    if (reply.status !== 200) return;
    const stored = decodePmDefaultBrainDiscovery(JSON.parse(reply.body));
    if (stored.brain !== null) return;
    await postDecodedWrite(`${PM_DEFAULT_BRAIN_PATH}/apply`, { expected_revision: stored.revision, brain: { harness: brain.harness, model: brain.model } }, decodePmDefaultBrainResult);
  } catch { /* The next project without a PM asks again. */ }
}
