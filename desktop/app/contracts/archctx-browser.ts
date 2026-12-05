import type * as ArchitectureDebtMod from "../../node_modules/archctx-contracts/src/architecture-debt";
import type * as DocsAnchorsMod from "../../node_modules/archctx-contracts/src/docs-anchors";
import type * as IndexSeedMod from "../../node_modules/archctx-contracts/src/index-seed";
import type * as ProjectionMod from "../../node_modules/archctx-contracts/src/projection";
import type * as ValidatorMod from "../../node_modules/archctx-contracts/src/validator";

export type * from "../../node_modules/archctx-contracts/src/architecture";
export type * from "../../node_modules/archctx-contracts/src/architecture-history";
export type * from "../../node_modules/archctx-contracts/src/architecture-debt";
export type * from "../../node_modules/archctx-contracts/src/cli-read";
export type * from "../../node_modules/archctx-contracts/src/docs-anchors";
export type * from "../../node_modules/archctx-contracts/src/external-docs";
export type * from "../../node_modules/archctx-contracts/src/index-seed";
export type * from "../../node_modules/archctx-contracts/src/review-guards";
export type * from "../../node_modules/archctx-contracts/src/ledger";
export type * from "../../node_modules/archctx-contracts/src/ref-impact";
export type * from "../../node_modules/archctx-contracts/src/refactor-v2";
export type * from "../../node_modules/archctx-contracts/src/runtime-verify";
export type * from "../../node_modules/archctx-contracts/src/changeset-receipt";
export type * from "../../node_modules/archctx-contracts/src/ownership-dependencies";
export type * from "../../node_modules/archctx-contracts/src/ports";
export type * from "../../node_modules/archctx-contracts/src/practices";
export type * from "../../node_modules/archctx-contracts/src/projection";
export type * from "../../node_modules/archctx-contracts/src/projection-recovery";
export type * from "../../node_modules/archctx-contracts/src/projection-writer";
export type * from "../../node_modules/archctx-contracts/src/projection-manifest";
export type * from "../../node_modules/archctx-contracts/src/product-version";
export type * from "../../node_modules/archctx-contracts/src/refactor";
export type * from "../../node_modules/archctx-contracts/src/runtime-topology";
export type * from "../../node_modules/archctx-contracts/src/schema-kit";
export type * from "../../node_modules/archctx-contracts/src/schema-registry";
export type * from "../../node_modules/archctx-contracts/src/state-machine";
export type * from "../../node_modules/archctx-contracts/src/validator";
export type * from "../../node_modules/archctx-contracts/src/changeset-recovery";
export type * from "../../node_modules/archctx-contracts/src/layers";
export type * from "../../node_modules/archctx-contracts/src/schema";
export type * from "../../node_modules/archctx-contracts/src/failure";
export {
  ALL_REFACTOR_DECISION_KINDS,
  PROJECTION_WRITER_DEFAULT_BRANCH,
  REFACTOR_DECISION_STATUSES,
  REF_IMPACT_BATCH_UNAVAILABLE_REASONS,
} from "./archctx-browser-values";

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
