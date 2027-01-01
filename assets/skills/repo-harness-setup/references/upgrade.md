# Setup Mode: Upgrade

Use when a repo already has a current harness surface but needs the latest
contract, helpers, templates, or policy. Run the shared preflight in
`../SKILL.md` first.

## Protocol

1. Confirm source repo versus installed runtime copy before changing anything.
2. Read `upgrade_plan` and `assets/workflow-contract.v1.json#migrations.upgrade.actions`.
3. Apply only manifest-owned actions through the migration engine.
4. Verify runtime manifest parity and workflow gates.

## Checkpoints

- Before applying upgrade actions, confirm the target repo and installed runtime copy are not being conflated.

## One-time retirement of control-seat settings

The project PM Bot replaces Orchestrator, Council, and Planner. On the owner's
machine, ordinary `rh update` and current seat edits leave historical control
settings untouched; they no longer select or authorize a runtime.

If the owner explicitly requests retirement of those local settings, confirm
the actual owner-machine `HOME` and inspect only the corresponding entries in
`$HOME/.repo-harness/config.json`: `seats.orchestrator`, `seats.council`,
`seats.planner`, and the same three keys under `seat_overrides`, if present.
Do not read unrelated fields or provider credentials. A repo-scoped worker
must leave this step to the owner or their locally authorized PM.

Present any still-relevant non-secret routing preference to the owner for
an explicit decision. Configure a new PM brain through current project
settings if requested; never translate a historical override into new PM
authorization. Keep the original local configuration intact until the owner
has confirmed the disposition and any replacement. Then the owner may remove
only those specifically approved keys locally and verify the current settings
still read correctly. Preserve unknown or undecided values. Never export
configuration, private backups, grants, or credentials into Git, project
documents, or shared conversations. Do not add a compatibility archive or
automatic deletion step.

## Failure Modes

- If `upgrade_plan` is empty, report no-op readiness instead of touching files.
- If the target is an installed Codex copy, verify source and installed paths separately before mutation.

## Boundaries

- Delete only `known_generated` surfaces listed by the contract.
- Preserve `_ref/`, `_ops/`, secrets, local env, custom hooks, and user-authored legacy material.
- If the target is the Codex installed copy, verify source and installed paths separately.
