import workflowContractAsset from "../../../assets/workflow-contract.v1.json";

/** Each caller gets its own copy, so a caller's edit cannot reach another. */
export function loadWorkflowContractAsset<T>(): T {
  return structuredClone(workflowContractAsset) as T;
}
