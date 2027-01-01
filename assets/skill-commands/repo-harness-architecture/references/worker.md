# Architecture execution

Worker reference. Use only within the assigned architecture scope.

## Protocol

1. Confirm the target repo path and architecture scope. Run every archctx command as `rh arch <command>` in the target repo. Do not run a bare archctx from PATH: a PATH copy can have another version and can print a help envelope with `"ok": true`.
   Flow and source diagnostics need built-in code facts. Run `rh arch index seed --json` to populate or refresh the code-facts index under ArchContext state without writing to the worktree.
2. Inspect the committed canonical architecture model under `.archcontext/model/` and the actual declared source, contracts and ADRs. For a coverage or registration scope, follow the coverage procedure below.
3. When the scope maps to repo code or config, resolve the capability with:
   - `rh arch resolve --paths-from - --json` (under `archcontext`) or `rh run capability-resolver match --repo <repo> --path <path> --format json` (under `registry`)
4. Update the canonical model for the changed responsibility. Do not generate or commit static architecture output in a feature PR.
5. The App projects the live graph. Do not create or refresh HTML or Markdown maps as a model prerequisite. Preserve existing documents until their unique facts have been curated and their explicit retirement is approved.
6. Verify with:
   - `rh arch debt --json --base <review-base>` (handle debt in scope)
   - `rh arch projection anchors --json` (read-only; see "Drift signals")
   - `rh arch validate --format json` (under `archcontext`) or `rh run capability-resolver validate --repo <repo> --format text` (under `registry`)
   - `bun run check:helpers` when a helper source or its standalone projection changed
   - The module reader and the review diff read the committed HEAD model, but archctx `resolve` reads the worktree model. Commit the model before a review diff.

## Retire old static architecture documents

PM curates unique current intent and evidence into canonical model or ADRs,
then the owner may approve the official ArchContext transaction. Run
`rh arch docs retire --json` for a read-only plan. Review its paths and retirement digest;
only then use `rh arch docs retire --approved --expected-retirement-digest <plan.data.retirementDigest> --json`
in the authorized worktree. Do not hand-edit generated regions, delete mixed
documents, regenerate retired output, or discard unverified human content.
The retained agent contracts and semantic baseline are not human document output.

## Drift signals

- Canonical node citations: `rh arch projection anchors --json` is an optional legacy diagnostic; consider only findings whose origin is a canonical model node. The review prompt ignores document-origin findings. A missing or stale generated document is not model drift.
- Flow selectors: `rh arch flows check --json`. It checks the flow
  selectors in seconds. Use its reported proof failures to repair the model in scope. It needs built-in code facts.
  Add `--no-sync` to check against an existing index through a private snapshot.
  It does not modify the index. It fails closed with `AC_CODE_FACTS_UNAVAILABLE`
  when the index is missing, stale or partial.

## Coverage and Agent-owned registration

An empty model, unmatched tracked package roots, or multiple
packages sharing an ancestor capability are reasons to inspect, not proof that a new
capability is required. Hooks do not observe coverage, decide responsibilities or
write nodes.

1. Read the canonical semantic model and trace the relevant entrypoints,
   dependencies, ownership and verification in source. Use `rh arch` queries when the code-facts index is seeded.
   Compare `rh run capability-resolver list --format json` and
   `rh run capability-resolver match --path <source-path> --format json`
   (or `rh arch resolve` under `archcontext`).
   Package layout is inventory evidence; it does not establish semantic boundaries.
2. Give a concrete recommendation: retain an intentional umbrella, create a justified
   capability, or refine an existing capability. Include source evidence, responsibility,
   proposed prefixes, overlap with existing nodes, contract paths and verification.
   Within already authorized architecture work, the Agent may decide and execute;
   do not ask for the same approval again. During unrelated work, keep this as advice.
3. For a new capability, author a complete `archcontext.node/v2` body with an
   `id` of `capability.<domain>.<name>`, `kind: capability`, `status: active`, `name`,
   `summary`, `responsibilities`, `source.include`, and `extensions` containing
   `contractFiles.agents`, `contractFiles.claude`, `lspProfile`, and `verification`.
   Use the current model schema and source evidence; do not copy an example's semantics.
4. Write the
   model through one ChangeSet as described in "Model ChangeSets". Do not edit
   model YAML by hand when a ChangeSet route exists.
5. Run `rh arch validate --format json` and
   `rh arch flows check --no-sync --json`. Verify source matching with
   capability-resolver. Commit the canonical model and its actual decision references. Generated files do not determine model completeness.

## Model ChangeSets

- `plan` creates, updates and deletes entities. The operations are `create_entity`,
  `update_entity_fields` and `delete_entity`. A body is the complete new YAML
  document, not a field patch.
- `expectedHash` is `missing` for a new file. For an existing file, read it with
  `rh arch hash --path <repo-relative file>`. It is not `sha256sum` of the file.
- Put dependent changes (node, relation, flow) in one ChangeSet with
  `rh arch plan --id <id> --operations-file <file>`; `-` reads the
  operations from stdin. The single-entity route
  `rh arch plan --id <id> --op <op> --path <file> --expected-hash <hash> --body-file <file>`
  also works. Input files must be repository-relative; use an ignored path such as
  `.archcontext/tmp/` and delete it before commit.
- Inspect the draft and preview, then run
  `rh arch apply --id <same-id> --approved --expected-worktree-digest <draft.base.worktreeDigest>`.
  `plan` caches the draft in the local SQLite store; plan again after any HEAD,
  worktree or model change. `--approved` records the authorized Agent decision;
  it does not grant extra scope.
- `apply` returns the applied ChangeSet inline (`status: "applied"`, base digests
  and operations). Verify the result with `git diff -- .archcontext/model/`,
  `rh arch validate --format json` and `rh arch flows check --json`, and summarize the changed model paths in
  the PR body.
- A component footprint is `source.include` on the `component.*` node, with an
  optional `source.exclude`. ArchContext validation owns the include and exclude
  shapes. repo-harness resolves path ownership only through
  `rh arch resolve --paths-from <file> --json`, where `<file>` is a path inside the
  repository or `-` for stdin. When the candidates lie on one
  `parent` chain, the deepest node owns the path, and the result reports
  `owningCapabilityId`. A capability can own paths only through globs. It then
  has no literal anchor, and lists show it by its node id.
- In a capability include, use exact paths or `dir/**`. A file-name glob such as
  `scripts/new-*.sh` widens the capability's literal anchor to `scripts`, and the
  module review diff uses that anchor. Put file-name globs on a component. When one
  node owns most of a directory, include `dir/**` and exclude the files that other
  nodes own, so that no file has two owners off one `parent` chain.
- Before a `plan` that writes a node file, read `preview.ownershipDelta`: the files
  that become owned, contested or unowned, or change owner.
- A flow step is proven only with a relation for the exact step, a source symbol that is
  unique in its file, and a direct `calls` edge from source to sink in the code-facts index.
- A relation to another capability changes the graph. Workers commit canonical model changes and actual decision references, not generated pages.
- `rh arch module list`, `rh arch module review-prompt` and Engineer contract
  revisions read the committed HEAD snapshot. Commit the model before you verify
  them. An uncommitted model change shows in `worktree_dirty_paths`. An
  uncommitted new capability returns `capability_uncommitted`.

## Adopt ArchContext in a repository

Initial adoption is an explicit canonical model ownership migration. Do the
flow in one branch and commit the result in one pull request. Do not use
static document freshness to decide whether a model exists.

1. Run `rh arch index seed --json`.
2. While `.ai/harness/policy.json#context.capability_source` is `registry`, export
   the registry:
   `rh run capability-resolver export --format archcontext-nodes-v2`.
   The output is a JSON array of complete `archcontext.node/v2` capability nodes.
   An empty registry gives an empty array. Then author the first nodes as
   "Coverage and Agent-owned registration" describes.
3. Run `rh arch init --name <product name>`. Initialization is always model-only because repo-harness owns its hook, skill and instruction surfaces.
   It writes `.archcontext/manifest.yaml`, `.archcontext/product.yaml` and one
   sample node `capability.architecture.context`. The sample node has no
   `responsibilities` or `extensions`, so repo-harness cannot read it. When
   the repository tracks decisions in `docs/adr/`, bind
   `.archcontext/manifest.yaml` `content.decisions` to `docs/adr` through
   `rh arch manifest plan --id <id> --decisions docs/adr` and `rh arch apply`
   with `--approved` and `--expected-worktree-digest` so `decisions`
   projections never stay empty.
4. Write one ChangeSet. Create one node file per exported node at
   `.archcontext/model/nodes/<id>.yaml`. JSON text is valid YAML, so the body can
   be the exported node. Delete the sample node with the hash from
   `rh arch hash --path .archcontext/model/nodes/capability.architecture.context.yaml`.
   A first apply has no baseline, so it cannot accept an unproven capability. Give
   each capability both proofs in the same ChangeSet. One proof is not sufficient:
   - P1: a child `component.*` node with `parent` set to the capability, and a
     relation between two nodes in that scope. P1 must be `proven`.
   - P2: a flow with `applicability: required` that `flows check` proves, or a flow
     with `applicability: not-applicable` and a `rationale`. P2 must be `proven` or
     `not-applicable`.

   When a capability misses one proof, the apply writes no file. It returns
   `"status": "human-action-required"`, a `humanActions` entry with
   `"reasonCode": "unprovable-required-flow"` for that capability, and
   `"majorChangeAcceptance": "declined-unprovable-proof"`. The capability's
   `proofStatusAfter` shows the missing proof as `"unprovable"`, for example
   `{"p1": "proven", "p2": "unprovable"}`. Add the missing proof and run the
   apply again.
5. Run `rh arch validate --format json` and
   `rh arch flows check --json`.
6. Set `context.capability_source` to `archcontext` in `.ai/harness/policy.json`.
   Delete `.ai/context/capabilities.json`. Update the root `CLAUDE.md` and `AGENTS.md` lines
   that name the registry file. Keep one authority. Do not keep the registry as
   a second source.
7. Run `rh arch validate --format json`. Commit.
8. Verify the committed model with `rh arch module list --json` and actual
   source ownership. No generated document baseline is required.

## Failure Modes

- Report `no-change` only after inspecting the requested scope and confirming that no responsibility changed.
- If capability resolution is ambiguous, stop at the matching paths and ask for a narrower scope.
- If diagram validation fails, fix the Mermaid Markdown source or report the validation failure; do not substitute HTML.

## Boundaries

- Does not run `rh init`.
- Does not install or refresh the full harness.
- Does not let hooks rewrite architecture prose or record architecture drift; architecture updates are explicit.
- Does not vendor `mermaid`; it remains an external authoring/review skill and never owns a product artifact.
