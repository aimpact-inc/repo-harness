# Functional Block Agent Context

Keep this file focused on the local contract for this primary functional block.

<!-- BEGIN CAPABILITY CONTEXT -->
## Capability Context

- Capability ID: `workflow-engine-contract-assets`
- Domain: `workflow-engine`
- Name: `contract-assets`
- Primary prefix: `.archcontext`
- Architecture module: `docs/architecture/modules/workflow-engine/contract-assets.md`

## Positioning

Owns the package workflow contract, repo opt-in marker, templates, capability nodes, and the standalone resolver helper file.

## Source Map

- Primary prefix: `.archcontext` (entrypoint)
- Architecture module: `docs/architecture/modules/workflow-engine/contract-assets.md` (design-source)

## Refresh Hints

- `bun test tests/workflow-contract.test.ts tests/unit/gitignore-plan.test.ts`
- `bun scripts/capability-resolver.ts validate --format text`
- `bun run check:helpers`
<!-- END CAPABILITY CONTEXT -->

<!-- BEGIN ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.contract-assets" rendererVersion="archcontext.agent-context-renderer/v2" outputDigest="sha256:a7d8cca05c3fca8b4d46689c15293a24f17325a162c675a5cef077c0e30fbab4" -->
# Agent Context: Contract Assets

- id: `capability.workflow-engine.contract-assets`
- kind: `capability`
- summary: Owns the package workflow contract, repo opt-in marker, templates, capability nodes, and the standalone resolver helper file.
- source.include: `assets/workflow-contract.v1.json`, `assets/released-managed-values.v1.json`, `.archcontext/model/nodes/**`, `scripts/capability-resolver.ts`, `scripts/contract-worktree.sh`, `scripts/merge-gate.ts`, `scripts/ship-worktrees.sh`, `assets/templates/**`, `docs/reference-configs/**`, `assets/AGENTS.md`, `assets/CLAUDE.md`, `.archcontext/**`, `docs/adr/**`, `src/core/capabilities/**`, `assets/project-structures/**`, `assets/plan-map.json`, `assets/versions.json`, `scripts/workflow-contract.ts`, `scripts/check-context-files.sh`, `scripts/sync-reference-configs.ts`, `scripts/contract-worktree-runtime.ts`, `scripts/check-deploy-sql-order.sh`
- source.exclude: `docs/reference-configs/external-tooling.md`, `docs/reference-configs/install-profiles.md`, `docs/architecture/**`, `docs/researches/**`, `.ai/harness/**`, `docs/design/**`
- extensions.lspProfile: `typescript-lsp`
- extensions.verification: `bun run test:files tests/released-managed-values.test.ts --timeout 60000 --max-concurrency 1`, `bun test tests/workflow-contract.test.ts tests/unit/gitignore-plan.test.ts`, `bun scripts/capability-resolver.ts validate --format text`, `bun run check:helpers`
- extensions digest: sha256:9f5e29fb158c5a0264cfcddd7b4a7d5f419e0ad4da366c4ab32cdc53d339c693
<!-- END ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.contract-assets" -->
