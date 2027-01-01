# Migration Guide (current repo-harness contract)

This guide adopts or upgrades an existing repository to the current
`repo-harness` contract. The canonical public entrypoint is `rh init`.

## Current Contract Surface

- **Contract source**: `assets/workflow-contract.v1.json`.
- **Version source**: `assets/skill-version.json`.
- **Action commands**: public command skills live under `assets/skill-commands/`
  and `assets/skills/`.
- **Typed hook runtime**: host adapters call `repo-harness-hook`; the route
  registry invokes one typed handler per route.
- **User-level host adapters**: `~/.claude/settings.json` and
  `~/.codex/hooks.json`; repo-local adapter files remain user-owned inputs for
  manual review.
- **Packaged helpers**: `rh run <helper>` runs installed package helpers. No
  shell operator library is copied into repositories.
- **Durable collaboration state**: GitHub issues, sub-issues, `blockedBy`
  links, PRs, CI checks, and review records. Do not create repo-local
  `plans/`, `tasks/contracts/`, `tasks/reviews/`, `tasks/todos.md`, or
  `tasks/workstreams/` artifacts.
- **Product intent and decisions**: `docs/feature-tree.yaml` holds confirmed
  user outcomes, `docs/spec.md` summarizes product scope, and `docs/adr/`
  holds in-force architectural contracts.
- **Local surfaces**: `_ref/` and `_ops/` stay local; `rh init` does not
  vendor, rewrite, or delete them.

## Automated Adoption / Upgrade

```bash
# Preview only
rh init --repo /path/to/project --dry-run

# Apply adoption
rh init --repo /path/to/project
```

For host-level upgrades (CLI, Desktop, hooks, and skills), run `rh update`.
If `rh update` detects unsettled historical v0.46.0 ownership claims (for
example, legacy Waza or Pi-ACP ledger entries), it fails closed before any
mutation and reports the manual reconciliation steps; it does not auto-delete
or auto-migrate those claims.

## Manual Follow-up

1. Review user-level Claude/Codex adapter entries and trust updated Codex hook
   entries when prompted (`rh doctor` checks `codex-trust-state`).
2. Update any legacy callers of copied `.ai/hooks/lib/workflow-state.sh` to
   `rh run <helper>` before manually removing the old file.
3. Run `rh setup check --target both --json` for a read-only environment check.
4. Keep changed task state in GitHub issues and PRs.

## Rollback

- Run `rh config restore --repo /path/to/project` to revert the adoption
  transaction, or revert the commit in Git.
