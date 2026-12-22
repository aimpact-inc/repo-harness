import { readFileSync } from "fs";
import { join } from "path";
import { version as PACKAGE_VERSION } from "../../../package.json";
import { workflowMarkerGate, type WorkflowMarkerGate } from "../../core/adoption/minimum-harness-version";
import { POLICY_PATH } from "../../core/workflow/policy-schema";

/** The package version from the static package.json import: build-resolved in a bundle, module-resolved in source. */
export function runningHarnessVersion(): string {
  return PACKAGE_VERSION;
}

/** Checks the policy of an opted-in repository against the running harness. */
export function inspectWorkflowMarker(
  repoRoot: string,
  runningVersion: () => string = runningHarnessVersion,
): WorkflowMarkerGate | null {
  return workflowMarkerGate(() => readFileSync(join(repoRoot, POLICY_PATH), "utf-8"), runningVersion);
}
