# Functional Block Agent Context

Keep this file focused on the local contract for this primary functional block.

<!-- BEGIN CAPABILITY CONTEXT -->
## Capability Context

- Capability ID: `workflow-engine-inspection-migration`
- Domain: `workflow-engine`
- Name: `inspection-migration`
- Primary prefix: `scripts/inspect-project-state.ts`

## Positioning

Inspects repository state and executes explicit initialization or migration plans.

## Source Map

- Primary prefix: `scripts/inspect-project-state.ts` (entrypoint)

## Refresh Hints

- `bun run test:files tests/cli/adoption-plan.test.ts tests/init-project.settings.runtime.test.ts tests/workflow-contract.test.ts`
- `bun src/cli/index.ts init --repo . --dry-run`
<!-- END CAPABILITY CONTEXT -->

<!-- BEGIN ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.inspection-migration" rendererVersion="archcontext.agent-context-renderer/v2" outputDigest="sha256:255df54237bfac460e70b4b26980b8b42c341709c6bd9c8a7aad9e7dc5ec9b47" -->
# Agent Context: Inspection And Migration

- id: `capability.workflow-engine.inspection-migration`
- kind: `capability`
- summary: Inspects repository state and executes explicit initialization or migration plans.
- source.include: `references/tech-stacks.md`, `scripts/inspect-project-state.ts`, `scripts/init-project.sh`, `scripts/lib/**`, `scripts/AGENTS.md`, `scripts/CLAUDE.md`
- extensions.lspProfile: `typescript-lsp`
- extensions.verification: `bun run test:files tests/cli/adoption-plan.test.ts tests/init-project.settings.runtime.test.ts tests/workflow-contract.test.ts`, `bun src/cli/index.ts init --repo . --dry-run`
- extensions digest: sha256:6bd507ca404873618e47c0d0014ab424b90a4e009786f2dc8f43b7d00cf711f7
<!-- END ARCHCONTEXT AGENT CONTEXT id="capability.workflow-engine.inspection-migration" -->
