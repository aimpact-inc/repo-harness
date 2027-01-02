import { FileSyntaxError, parseJsonText } from "../../core/evidence/file-syntax";
import { renderJsonObjectUpdate } from "../../core/evidence/json-object-update";
import { sha256Prefixed } from "../../core/evidence/sha256";
import { existsSync, lstatSync, readFileSync } from "fs";
import { join, relative, resolve, sep } from "path";
import type { AdoptionMode } from "../../core/adoption/modes";
import type { AdoptionOperation, AdoptionWarning, WriteFileOperation } from "../../core/adoption/operations";
import { makeOperationId } from "../../core/adoption/operations";
import { gitignoreManagedBlockOperation, ignoreBlockProof } from "./gitignore-plan";
import { projectIgnoreBlock, upsertManagedBlock } from "../../core/adoption/managed-block";
import { minimumHarnessVersionOf } from "../../core/adoption/minimum-harness-version";
import { planLegacyLeftovers } from "../upgrade/legacy-inventory";
import { runGit } from "../git/run-git";
import { pruneUnknownPolicyKeys } from "../../core/workflow/policy-schema";
import { withoutRepositorySelectingGitEnv } from "../git/runner";
import { decode } from "../host-config/gate/host-paths";

/** First release with both global blocks. */
const GLOBAL_WORKFLOW_VERSION = "0.45.0";
const ASSET_ROOT = join(import.meta.dir, "..", "..", "..", "assets");

type JsonObject = Record<string, unknown>;

export interface StandardPlanOptions {
  readonly repoRoot: string;
  readonly mode: AdoptionMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly requireGlobalWorkflow?: boolean;
}

function safePath(repoRoot: string, path: string): string {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
    throw new Error(`unsafe adoption path: ${path}`);
  }
  const root = resolve(repoRoot);
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (!rel || rel.startsWith(`..${sep}`) || rel === "..") throw new Error(`adoption path escapes repo root: ${path}`);
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`symlink is not allowed in adoption path: ${path}`);
    }
  }
  return target;
}

function fileBytes(repoRoot: string, path: string): Buffer | undefined {
  const target = safePath(repoRoot, path);
  if (!existsSync(target)) return undefined;
  if (!lstatSync(target).isFile()) throw new Error(`adoption file target is not a regular file: ${path}`);
  return readFileSync(target);
}

function fileContent(repoRoot: string, path: string): string | undefined {
  return fileBytes(repoRoot, path)?.toString("utf8");
}

/** The sha256 of the file's bytes, as the apply and the host-config gate compare them (#2903). */
function fileHash(repoRoot: string, path: string): string {
  return sha256Prefixed(readFileSync(safePath(repoRoot, path)));
}

function writeOperation(
  repoRoot: string,
  path: string,
  content: string,
  reason: string,
  opts: { readonly ifMissing?: boolean; readonly mode?: number; readonly risk?: "low" | "medium" | "high"; readonly existing?: string } = {},
): WriteFileOperation {
  // A caller that derived `content` from the file passes the text that it read, so apply checks those bytes.
  const existing = opts.existing ?? fileContent(repoRoot, path);
  return {
    id: makeOperationId("writeFile", path, opts.ifMissing ? "ifMissing" : "replace"),
    kind: "writeFile",
    path,
    content,
    ifMissing: opts.ifMissing,
    mode: opts.mode,
    reason,
    risk: opts.risk ?? "low",
    status: existing === undefined ? "planned" : opts.ifMissing || existing === content ? "skipped" : "planned",
    expectedAbsent: existing === undefined,
    expectedContentHash: existing === undefined ? undefined : fileHash(repoRoot, path),
  };
}

function jsonFile(repoRoot: string, path: string): JsonObject | undefined {
  const raw = fileContent(repoRoot, path);
  if (raw === undefined) return undefined;
  try {
    const value = parseJsonText(raw, path);
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("not an object");
    return value as JsonObject;
  } catch (error) {
    throw new Error(`invalid JSON in ${path}: ${error instanceof FileSyntaxError ? error.detail : error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The target repo's capability authority selector, read from the merged policy.
 * Anything other than the explicit `archcontext` opt-in stays on the registry
 * default so downstream scaffolding is unaffected.
 */
function capabilitySourceOf(policy: JsonObject): "registry" | "archcontext" {
  const context = policy.context;
  const value = context && typeof context === "object" && !Array.isArray(context)
    ? (context as JsonObject).capability_source
    : undefined;
  return value === "archcontext" ? "archcontext" : "registry";
}

function deepMergeDefaults(defaults: JsonObject, current: JsonObject | undefined): JsonObject {
  const result: JsonObject = { ...defaults };
  if (!current) return result;
  for (const [key, value] of Object.entries(current)) {
    const defaultValue = defaults[key];
    result[key] = isObject(defaultValue) && isObject(value) ? deepMergeDefaults(defaultValue, value) : value;
  }
  return result;
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && !Array.isArray(value) && typeof value === "object";
}

function jsonContent(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export const DOCUMENTATION_LANGUAGES = ["en", "zh-CN", "follow-user"] as const;

export type DocumentationLanguage = (typeof DOCUMENTATION_LANGUAGES)[number];

/**
 * Human-facing document language is one repo-level datum. It is authored by
 * `REPO_HARNESS_DOCUMENTATION_LANGUAGE` at init and stored in
 * `.ai/harness/policy.json#documentation.language`; both the incoming env value
 * and an already-stored value are rejected fail-closed rather than silently
 * falling back to the default, because a silent default would make a typo look
 * like a deliberate English choice.
 */
export function requireDocumentationLanguage(value: unknown): DocumentationLanguage {
  if (typeof value === "string" && (DOCUMENTATION_LANGUAGES as readonly string[]).includes(value)) {
    return value as DocumentationLanguage;
  }
  throw new Error(
    `invalid documentation language ${JSON.stringify(value)}: REPO_HARNESS_DOCUMENTATION_LANGUAGE and .ai/harness/policy.json#documentation.language accept only ${DOCUMENTATION_LANGUAGES.join(" | ")}`,
  );
}

const REMOTE_HEAD_PREFIX = "refs/remotes/origin/";

/** No git ref names a default branch, so `init` cannot author `review_base`. */
export class ReviewBaseUnresolvedError extends Error {
  readonly code = "review_base_unresolved";

  constructor(repoRoot: string) {
    super(
      `cannot set .ai/harness/policy.json#worktree_strategy.review_base: ${repoRoot} has no refs/remotes/origin/HEAD and no current branch (detached HEAD or not a git repository). Check out a branch or run \`git remote set-head origin --auto\`, then run rh init again. Use --mode minimal for a non-git scaffold.`,
    );
    this.name = "ReviewBaseUnresolvedError";
  }
}

function symbolicRef(repoRoot: string, env: NodeJS.ProcessEnv | undefined, args: readonly string[]): string | null {
  // `-C` does not win over GIT_DIR, and the runner re-merges process.env unless inheritance is off.
  const read = runGit(["-C", repoRoot, "symbolic-ref", "--quiet", ...args], { env: withoutRepositorySelectingGitEnv({ ...process.env, ...env }), inheritEnv: false });
  if (read.ok) return read.stdout.trim();
  // Exit 1 is the one answer that means "not a symbolic ref". Any other failure must not select a lower authority.
  if (read.status === 1 && !read.timedOut) return null;
  throw new ReviewBaseUnresolvedError(repoRoot);
}

/** An unborn HEAD still names its branch. The git refs are the authority, read once when the policy is created. */
function defaultBranchOf(repoRoot: string, env: NodeJS.ProcessEnv | undefined): string {
  const remoteHead = symbolicRef(repoRoot, env, ["refs/remotes/origin/HEAD"]);
  if (remoteHead?.startsWith(REMOTE_HEAD_PREFIX)) return remoteHead.slice(REMOTE_HEAD_PREFIX.length);
  const currentBranch = symbolicRef(repoRoot, env, ["--short", "HEAD"]);
  if (currentBranch) return currentBranch;
  throw new ReviewBaseUnresolvedError(repoRoot);
}

const BRANCH_KEYS = ["base_branch", "review_base", "merge_back"] as const;

/**
 * Only a new policy reads git, once, so its three keys cannot differ. An existing policy
 * supplies its own values here so that each key keeps its position in the merged bytes, and a
 * missing key stays missing.
 */
function branchKeysFor(opts: StandardPlanOptions, policyCurrent: JsonObject | undefined): JsonObject {
  if (policyCurrent !== undefined) {
    const strategy = isObject(policyCurrent.worktree_strategy) ? policyCurrent.worktree_strategy : {};
    return Object.fromEntries(BRANCH_KEYS.filter((key) => key in strategy).map((key) => [key, strategy[key]]));
  }
  if (opts.mode === "minimal") return {};
  const branch = defaultBranchOf(opts.repoRoot, opts.env);
  return { base_branch: branch, review_base: branch, merge_back: { target: branch } };
}

/**
 * A new policy holds only the keys that need a repository value.
 */
export function defaultPolicy(documentationLanguage: string, branchKeys: JsonObject = {}): JsonObject {
  return {
    context: { capability_source: "registry" },
    ...(Object.keys(branchKeys).length > 0 ? { worktree_strategy: branchKeys } : {}),
    documentation: { language: requireDocumentationLanguage(documentationLanguage) },
    internal_pr_authors: [],
  };
}

// These old writer outputs have no current reader. The inventory proves exact
// generated bytes plus HEAD/index/worktree identity; no former schema alone
// authorizes deletion.
const RETIRED_AI_SEEDS = new Set([
  ".ai/context/context-map.json",
  ".ai/context/capability-source-map.json",
  ".ai/harness/brain-manifest.json",
]);

function historicalRetirement(repoRoot: string, autoRetire: boolean): { operations: AdoptionOperation[]; warnings: AdoptionWarning[] } {
  const plan = planLegacyLeftovers({ scope: "project", skipRootContext: true, cwd: repoRoot, home: repoRoot, packageRoot: join(ASSET_ROOT, ".."), installOwnership: () => () => null });
  const warnings: AdoptionWarning[] = [];
  const operations: AdoptionOperation[] = [];
  for (const item of plan.items) {
    const path = relative(resolve(repoRoot), item.path).split(sep).join("/");
    if (item.action === "report") {
      if (item.reason === "Current bytes do not match the declared retired generated asset.") {
        warnings.push({ code: "known-generated-fingerprint-mismatch", message: `Preserving ${path}: current bytes do not match the declared retired generated asset`, risk: "medium" });
      }
      else if (!item.advisory) warnings.push({ code: "historical-content-review", message: RETIRED_AI_SEEDS.has(path)
        ? `Preserving ${path}: obsolete output is unproved or customized; no current reader needs it.`
        : `Preserving ${path}: ownership is not established for the 0.46 cutover; PM review required`, risk: "medium" });
      continue;
    }
    if (item.action !== "remove") continue;
    const committedSeed = RETIRED_AI_SEEDS.has(path) && item.proof === "generated-shape";
    const exactHarnessFile = path.startsWith(".ai/harness/") && item.proof === "historical-fingerprint";
    // Exact historical seeds only; user-facing docs remain for PM curation.
    // Generated seeds also require the current committed index proof at apply.
    if (autoRetire && (exactHarnessFile || committedSeed) && item.surface === "file"
      && item.ownership === "owned-clean" && item.expectedContentHash !== undefined) {
      const mode = lstatSync(safePath(repoRoot, path)).mode & 0o777;
      if ((mode & 0o111) === 0) {
        operations.push(
          { id: makeOperationId("gitUntrack", path), kind: "gitUntrack", path,
            expectedContentHash: item.expectedContentHash, ...(committedSeed ? { requiresCommittedProof: true as const } : {}), reason: "Retire the exact old generated harness file from the index", risk: "low", status: "planned" },
          { id: makeOperationId("remove", path), kind: "remove", path,
            expectedContentHash: item.expectedContentHash, expectedMode: mode, reason: "Retire the exact old generated harness file", risk: "low", status: "planned" },
        );
        continue;
      }
    }
    warnings.push({ code: "historical-content-review", message: `Preserving ${path}: historical generation evidence does not authorize 0.46 cutover removal; PM review required`, risk: "medium" });
  }
  return { operations, warnings };
}

export function planProjectIgnore(repoRoot: string, onlyExistingBlock = false) {
  // One read gives the text, the UTF-8 check and the expected hash.
  const bytes = fileBytes(repoRoot, ".gitignore");
  const existing = bytes?.toString("utf8");
  const operation = gitignoreManagedBlockOperation("planned");
  const update = onlyExistingBlock && projectIgnoreBlock(existing ?? "").kind === "none"
    ? { ok: true, changed: false } : upsertManagedBlock(existing ?? "", operation, ignoreBlockProof(operation));
  // Apply writes UTF-8 text only. Refuse here too, so the preview gives the same answer.
  if (update.ok && update.changed && bytes !== undefined) decode(bytes, ".gitignore");
  const warnings: AdoptionWarning[] = update.editedBlock ? [{
    code: "replace-edited-block",
    message: `would replace edited ${operation.marker} in .gitignore after a whole-file copy`,
    risk: "medium",
  }] : [];
  return { operation: {
    ...operation,
    status: update.ok && !update.changed ? "skipped" as const : "planned" as const,
    expectedAbsent: bytes === undefined,
    expectedContentHash: bytes === undefined ? undefined : sha256Prefixed(bytes),
  }, warnings, update };
}

export function planStandardAdoption(opts: StandardPlanOptions): { operations: AdoptionOperation[]; warnings: AdoptionWarning[] } {
  const operations: AdoptionOperation[] = [];
  const documentationLanguage = requireDocumentationLanguage(opts.env?.REPO_HARNESS_DOCUMENTATION_LANGUAGE ?? "en");
  const policyCurrent = jsonFile(opts.repoRoot, ".ai/harness/policy.json");
  const merged = deepMergeDefaults(defaultPolicy(documentationLanguage, branchKeysFor(opts, policyCurrent)), policyCurrent);
  requireDocumentationLanguage(isObject(merged.documentation) ? merged.documentation.language : undefined);
  // The schema lists every key that a reader uses. Any other key leaves, so a
  // retired key needs no retirement rule; a schema key keeps its value.
  const { policy, removed: unknownKeys } = pruneUnknownPolicyKeys(merged);
  const minimum = minimumHarnessVersionOf(policy);
  if (opts.requireGlobalWorkflow && (minimum === null || Bun.semver.order(minimum, GLOBAL_WORKFLOW_VERSION) < 0)) {
    policy.minimum_harness_version = GLOBAL_WORKFLOW_VERSION;
  }
  const policyRaw = fileContent(opts.repoRoot, ".ai/harness/policy.json");
  const policyText = policyRaw === undefined ? jsonContent(policy) : renderJsonObjectUpdate(policyRaw, policy);

  operations.push(writeOperation(opts.repoRoot, ".ai/harness/policy.json", policyText, "Merge harness policy defaults and remove policy keys that no reader uses", { risk: "medium" }));

  const { operation, warnings: gitignoreWarnings } = planProjectIgnore(opts.repoRoot);
  operations.push(operation);

  const unknownKeyWarnings: AdoptionWarning[] = unknownKeys.length > 0
    ? [{ code: "unknown-policy-keys", message: `Removed policy keys that no reader uses: ${unknownKeys.join(", ")}`, risk: "medium" }]
    : [];
  if (opts.mode === "minimal") {
    return { operations, warnings: [...gitignoreWarnings, ...historicalRetirement(opts.repoRoot, false).warnings, ...unknownKeyWarnings] };
  }

  // Seeding an empty registry into an archcontext-authority repo would
  // reinstate the retired second authority, so the capability_source selector
  // gates the seed. Registry-mode repos (the scaffold default) are unchanged.
  if (capabilitySourceOf(policy) === "registry") {
    operations.push(writeOperation(opts.repoRoot, ".ai/context/capabilities.json", jsonContent(jsonFile(opts.repoRoot, ".ai/context/capabilities.json") ?? { version: 1, capabilities: [] }), "Install canonical empty capability registry when absent", { ifMissing: true }));
  }
  const retirement = historicalRetirement(opts.repoRoot, opts.mode === "standard");
  operations.push(...retirement.operations);

  const warnings: AdoptionWarning[] = [
    ...gitignoreWarnings,
    ...retirement.warnings,
    ...unknownKeyWarnings,
    ...(opts.mode === "self-host"
      ? [{ code: "self-host-review", message: "Self-host adoption requires an explicit hook/runtime review and is intentionally not applied by the public command.", risk: "high" } as const]
      : []),
  ];
  if (opts.mode === "self-host") {
    operations.push({
      id: makeOperationId("runCheck", "self-host-adoption-boundary-review"),
      kind: "runCheck",
      command: "manual:self-host-hook-helper-pin-review",
      reason: "Self-host adoption must fail before writes until the hook/helper runtime review is deterministic.",
      risk: "high",
      status: "planned",
    });
  }
  return { operations, warnings };
}
