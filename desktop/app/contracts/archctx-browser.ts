import type * as ArchitectureDebtMod from "archctx-contracts-upstream/architecture-debt";
import type * as DocsAnchorsMod from "archctx-contracts-upstream/docs-anchors";
import type * as IndexSeedMod from "archctx-contracts-upstream/index-seed";
import type * as IntentDriftMod from "archctx-contracts-upstream/intent-drift";
import type * as ProjectionMod from "archctx-contracts-upstream/projection";
import type * as ProjectionWriterMod from "archctx-contracts-upstream/projection-writer";
import type { RefImpactBatchUnavailableReason } from "archctx-contracts-upstream/ref-impact";
import type { RefactorDecisionStatus } from "archctx-contracts-upstream/refactor-constants";
import type { ALL_REFACTOR_DECISION_KINDS as UpstreamRefactorDecisionKinds } from "archctx-contracts-upstream/refactor-v2";
import type * as ValidatorMod from "archctx-contracts-upstream/validator";

export type * from "archctx-contracts-upstream/architecture";
export type * from "archctx-contracts-upstream/architecture-history";
export type * from "archctx-contracts-upstream/architecture-debt";
export type * from "archctx-contracts-upstream/cli-read";
export type * from "archctx-contracts-upstream/docs-anchors";
export type * from "archctx-contracts-upstream/external-docs";
export type * from "archctx-contracts-upstream/index-seed";
export type * from "archctx-contracts-upstream/review-guards";
export type * from "archctx-contracts-upstream/ledger";
export type * from "archctx-contracts-upstream/ref-impact";
export type * from "archctx-contracts-upstream/refactor-v2";
export type * from "archctx-contracts-upstream/runtime-verify";
export type * from "archctx-contracts-upstream/changeset-receipt";
export type * from "archctx-contracts-upstream/ownership-dependencies";
export type * from "archctx-contracts-upstream/ports";
export type * from "archctx-contracts-upstream/practices";
export type * from "archctx-contracts-upstream/projection";
export type * from "archctx-contracts-upstream/projection-recovery";
export type * from "archctx-contracts-upstream/projection-writer";
export type * from "archctx-contracts-upstream/projection-manifest";
export type * from "archctx-contracts-upstream/product-version";
export type * from "archctx-contracts-upstream/refactor";
export type * from "archctx-contracts-upstream/runtime-topology";
export type * from "archctx-contracts-upstream/schema-kit";
export type * from "archctx-contracts-upstream/schema-registry";
export type * from "archctx-contracts-upstream/state-machine";
export type * from "archctx-contracts-upstream/validator";
export type * from "archctx-contracts-upstream/changeset-recovery";
export type * from "archctx-contracts-upstream/layers";
export type * from "archctx-contracts-upstream/schema";
export type * from "archctx-contracts-upstream/failure";
export type * from "archctx-contracts-upstream/intent-drift";

// Pure-data runtime values mirrored from archctx-contracts so the desktop QuickJS
// bundle avoids loading @sinclair/typebox schema builders at module evaluation.
export const PROJECTION_WRITER_DEFAULT_BRANCH: typeof ProjectionWriterMod.PROJECTION_WRITER_DEFAULT_BRANCH = "archctx/projection";
export const REF_IMPACT_BATCH_UNAVAILABLE_REASONS: readonly RefImpactBatchUnavailableReason[] = [
  "batch-response-bytes",
  "head-ref-unavailable",
  "base-ref-unavailable",
  "diff-limit-exceeded",
  "model-invalid",
  "path-invalid",
  "worktree-error",
] as const;
export const REFACTOR_DECISION_STATUSES: readonly RefactorDecisionStatus[] = [
  "acknowledged",
  "accepted",
  "deferred",
  "rejected",
  "resolved",
  "waived",
] as const;
export const INTENT_SEVERITIES: typeof IntentDriftMod.INTENT_SEVERITIES = ["notice", "warning", "error", "critical"] as const;
export const DRIFT_LIGHTS: typeof IntentDriftMod.DRIFT_LIGHTS = ["green", "yellow", "red"] as const;
export const DRIFT_FINDING_KINDS: typeof IntentDriftMod.DRIFT_FINDING_KINDS = [
  "intent-forbidden-runtime-import",
  "layer-direction",
  "new-cycle",
  "flow-contract-break",
  "projection-stale",
  "model-parse-failure",
] as const;
export const DRIFT_VISUAL_LENS_KINDS: typeof IntentDriftMod.DRIFT_VISUAL_LENS_KINDS = ["topology", "layers", "sequence"] as const;
export const DRIFT_COMPARISON_SCOPES: typeof IntentDriftMod.DRIFT_COMPARISON_SCOPES = [
  "base-to-worktree",
  "head-to-worktree",
  "changed-paths",
  "repository",
] as const;
export const ALL_REFACTOR_DECISION_KINDS = [
  "co-change-coupling",
  "component-cycle",
  "cycle",
  "dead-public-export",
  "direction-violation",
  "entrypoint-bypass",
  "evidence-gap",
  "file-cycle",
  "god-file",
  "low-cohesion-god-file",
  "ownership-ambiguous",
  "purity-violation",
  "residual-cycle",
  "shotgun-surgery-hotspot",
  "undeclared-dependency",
  "undeclared-footprint",
  "unowned-paths",
  "unstable-dependency",
] as unknown as typeof UpstreamRefactorDecisionKinds;

// Type-checked unreachable stubs for server-only modules pulled in transitively via `import type`
// (`src/core/architecture/projection.ts` + `projection-schemas.ts`). None execute in the desktop UI.
const serverOnly = (): never => {
  throw new Error("Server-only archctx-contracts helper is unavailable in the desktop UI");
};
export const NATIVE_CONTEXT_PROFILE = "repo-harness/v1" as const;
export const NATIVE_CONTEXT_SCHEMA_VERSION = "archcontext.native-context/v1" as const;
export interface NativeContextExportV1 {
  readonly schemaVersion: typeof NATIVE_CONTEXT_SCHEMA_VERSION;
  readonly profile: typeof NATIVE_CONTEXT_PROFILE;
  readonly snapshot: { readonly source: "ref" | "worktree"; readonly commitSha?: string };
  readonly [key: string]: unknown;
}
export const ARCHCTX_CAPABILITIES_SCHEMA_VERSION = undefined as unknown as typeof ProjectionMod.ARCHCTX_CAPABILITIES_SCHEMA_VERSION;
export const INDEX_SEED_SCHEMA_VERSION = undefined as unknown as typeof IndexSeedMod.INDEX_SEED_SCHEMA_VERSION;
export const nativeContextSchemaResolver: (schemas: {
  readonly node: Parameters<typeof ValidatorMod.validateJsonSchema>[0];
  readonly relation: Parameters<typeof ValidatorMod.validateJsonSchema>[0];
  readonly flow: Parameters<typeof ValidatorMod.validateJsonSchema>[0];
}) => ValidatorMod.JsonSchemaResolver = serverOnly;
export const jsonSchemaResolver = serverOnly as unknown as typeof ValidatorMod.jsonSchemaResolver;
export const validateJsonSchema = serverOnly as unknown as typeof ValidatorMod.validateJsonSchema;
export const projectionResultInvariantIssues = serverOnly as unknown as typeof ProjectionMod.projectionResultInvariantIssues;
export const docsAnchorsReportIssues = serverOnly as unknown as typeof DocsAnchorsMod.docsAnchorsReportIssues;
export const architectureDebtReportIssues = serverOnly as unknown as typeof ArchitectureDebtMod.architectureDebtReportIssues;
