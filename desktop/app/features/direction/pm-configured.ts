import { OperatorHost } from "repo-harness-native";
import { decodePmConfigurationView, pmConfigurationPath } from "@rh/core/operator/pm-configuration";

/** Whether the project has its own PM. A read only: no discovery, and a PM that cannot be verified counts as none. */
export async function configuredPm(repositoryId: string): Promise<boolean> {
  // A local-only setup read also works before GitHub login.
  for (const fields of [{}, { local_only: true }]) {
    try {
      const response = await OperatorHost.postWrite(`${pmConfigurationPath(repositoryId)}/read`, JSON.stringify(fields));
      if (response.status === 200) return decodePmConfigurationView(JSON.parse(response.body), repositoryId).pm !== null;
    } catch { /* The next read, or none. */ }
  }
  return false;
}
