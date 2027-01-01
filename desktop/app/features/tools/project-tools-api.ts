import type { ProjectToolsV1 } from "../../../../src/core/setup/project-tools";

export interface ProjectToolsObservation {
  readonly origin: string;
  readonly data: ProjectToolsV1;
}

/** A stale observation from another operator or checkout must not appear in the selected project. */
export function selectedProjectTools(observation: ProjectToolsObservation | null, origin: string | null, repositoryId: string | null): ProjectToolsV1 | null {
  return observation && observation.origin === origin && observation.data.repository_id === repositoryId ? observation.data : null;
}
