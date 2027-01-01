---
name: repo-harness
description: Route explicit repo-harness commands and active harness work. Exclude ordinary questions, quoted reports, and general product work.
when_to_use: "repo-harness"
---

# repo-harness

Use [Evidence-Driven Development](docs/reference-configs/agentic-development-flow.md) as the single engineering SOP. In an adopted repository, `rh docs show agentic-development-flow` loads the same guide. Resolve the user's intended outcome, current authorization and actual callable host tools. Direct Development is the default; parallel writers coordinate through the project PM and BBS.

When coordinating as a PM, use [the shared role boundary](references/pm-boundary.md). The project PM executor is not a grant of new tools. Coding agents own source edits, tests and repairs; an assigned coding worker or direct Code session has its own scope. Retired standalone PM CLI/MCP and Bot dispatch adapters do not start new work.

Load specialist guidance only when needed:
- Setup or repair: `repo-harness-setup`; use `rh status --json` for actual harness state.
- Product intent and acceptance: `repo-harness-product`, `repo-harness-feature-tree` and the relevant whiteboard entries.
- Architecture boundaries: `repo-harness-architecture`; read the relevant ADR and owning code.
- Worker brief, native Herdr and BBS: `rh docs show herdr-notify`; load the `herdr` skill before pane control and select explicit task-owned targets.
- Verification and review: `repo-harness-test` and `repo-harness-check`; share exact evidence, not repeated checks or fabricated PASS.
- Provider issue triage/reproduction/draft fix only: `rh docs show issue-pipeline`.
- Resume under the existing issue/PR/claim; for unknown responses use [Bot control](references/bot-control.md). Inspect the same request and receipts, never resend an uncertain write.

Keep main publication, deletion, credentials/permissions and release/production in their distinct authorization boundaries. Reclaim task sessions and worktrees only by actual readback. Night Shift is not delivered. For host setup, load `repo-harness-setup` and inspect the registered project and actual configured runtime.
