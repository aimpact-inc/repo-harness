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

- `bun run test:files tests/install-agent-fleet.test.ts --timeout 60000 --max-concurrency 1`
- `bun test tests/workflow-contract.test.ts tests/scaffold-parity.test.ts`
- `bun scripts/capability-resolver.ts validate --format text`
- `bun run check:helpers`
<!-- END CAPABILITY CONTEXT -->

<!-- BEGIN ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.contract-assets" rendererVersion="archcontext.agent-context-renderer/v2" outputDigest="sha256:32f89fd9075a66aa2934dd3e761ec64f0278a803032e8107c3de42ad9ab45198" -->
# Agent Context: Contract Assets

- id: `capability.workflow-engine.contract-assets`
- kind: `capability`
- summary: Owns the package workflow contract, repo opt-in marker, templates, capability nodes, and the standalone resolver helper file.
- source.include: `agents/fleet/**`, `.codex/agents/**`, `scripts/install-agent-fleet.sh`, `assets/workflow-contract.v1.json`, `assets/released-managed-values.v1.json`, `.archcontext/model/nodes/**`, `scripts/capability-resolver.ts`, `scripts/contract-worktree.sh`, `scripts/merge-gate.ts`, `scripts/ship-worktrees.sh`, `assets/templates/**`, `docs/reference-configs/**`, `assets/AGENTS.md`, `assets/CLAUDE.md`, `.archcontext/**`, `docs/adr/**`, `src/core/capabilities/**`, `assets/project-structures/**`, `assets/plan-map.json`, `assets/versions.json`, `scripts/workflow-contract.ts`, `scripts/check-context-files.sh`, `scripts/sync-reference-configs.ts`, `scripts/contract-worktree-runtime.ts`, `scripts/summarize-failures.sh`, `scripts/check-deploy-sql-order.sh`
- source.exclude: `docs/reference-configs/external-tooling.md`, `docs/reference-configs/install-profiles.md`, `docs/reference-configs/chatgpt-coding-mcp.md`, `docs/architecture/**`, `docs/researches/**`, `.ai/harness/**`, `docs/design/**`, `references/plugins-core.md`
- extensions.lspProfile: `typescript-lsp`
- extensions.verification: `bun run test:files tests/install-agent-fleet.test.ts tests/released-managed-values.test.ts --timeout 60000 --max-concurrency 1`, `bun test tests/workflow-contract.test.ts tests/scaffold-parity.test.ts`, `bun scripts/capability-resolver.ts validate --format text`, `bun run check:helpers`
- extensions digest: sha256:7c75dcb9e05a39fa03aee9b5ff7c52f4011273bd277471604be23ac6743c1668
<!-- END ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.contract-assets" -->
