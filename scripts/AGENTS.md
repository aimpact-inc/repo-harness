# Functional Block Agent Context

Keep this file focused on the local contract for this primary functional block.

<!-- BEGIN CAPABILITY CONTEXT -->
## Capability Context

- Capability ID: `workflow-engine-inspection-migration`
- Domain: `workflow-engine`
- Name: `inspection-migration`
- Primary prefix: `references/migration-guide.md`
- Architecture module: `docs/architecture/modules/workflow-engine/inspection-migration.md`

## Positioning

Inspects repository state and executes explicit initialization or migration plans.

## Source Map

- Primary prefix: `references/migration-guide.md` (entrypoint)
- Architecture module: `docs/architecture/modules/workflow-engine/inspection-migration.md` (design-source)

## Refresh Hints

- `bun run test:files tests/migration-script.test.ts tests/init-project.settings.runtime.test.ts tests/workflow-contract.test.ts`
- `bun src/cli/index.ts init --repo . --dry-run`
<!-- END CAPABILITY CONTEXT -->

<!-- BEGIN ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.inspection-migration" rendererVersion="archcontext.agent-context-renderer/v2" outputDigest="sha256:46d7a892c7cd80b791a6ddcaa752788994a61299402def786c0fef70129c8fa0" -->
# Agent Context: Inspection And Migration

- id: `capability.workflow-engine.inspection-migration`
- kind: `capability`
- summary: Inspects repository state and executes explicit initialization or migration plans.
- source.include: `references/migration-guide.md`, `references/tech-stacks.md`, `scripts/inspect-project-state.ts`, `scripts/init-project.sh`, `scripts/lib/**`, `scripts/AGENTS.md`, `scripts/CLAUDE.md`
- extensions.lspProfile: `typescript-lsp`
- extensions.verification: `bun run test:files tests/migration-script.test.ts tests/init-project.settings.runtime.test.ts tests/workflow-contract.test.ts`, `bun src/cli/index.ts init --repo . --dry-run`
- extensions digest: sha256:92583c5ca14f4a93ec7d676c5f2f13ed6ce2c72ae5834f1ac63d32a9247cd8cf
<!-- END ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.inspection-migration" -->
