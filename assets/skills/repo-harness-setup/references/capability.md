# Setup Mode: Capability Configuration

Use when the repo already has the harness and the user wants to add selected
capability boundaries without refreshing the full harness. Run the shared
preflight in `../SKILL.md` first (selected capability prefixes are the
capability-specific addition to that preflight).

## Protocol

Read `.ai/harness/policy.json#context.capability_source` first. The steps below
apply to `registry`. Under `archcontext`, edit the model through an archctx
ChangeSet in `repo-harness-architecture` instead. To move a registry repository
to ArchContext, follow "Adopt ArchContext in a repository" in that skill's
worker reference.

1. For each selected prefix, add an entry in `.ai/context/capabilities.json` with explicit `id`, `domain`, `name`, `prefixes`, `architecture_module` (`docs/architecture/modules/<domain>/<name>.md`), `contract_files` (`agents` and `claude`), `lsp_profile`, and `verification_hints`.
2. Create the local `AGENTS.md` and `CLAUDE.md` contract files for the new capability prefix when needed.
3. Verify with `rh run capability-resolver validate --repo <repo> --format text` and `rh run capability-resolver match --repo <repo> --path <path> --format json`.

## Failure Modes

- If the prefix is ambiguous or too broad, stop and require explicit narrower prefixes.
- If the change would refresh unrelated helpers, stop and keep capability work targeted.

## Boundaries

- Does not run `rh init`.
- Does not install or refresh the full harness.
- Does not create an application stack.
- Creates local `AGENTS.md` and `CLAUDE.md` contract files only for requested capabilities.
- Create a missing prefix directory only when the user explicitly wants it.
