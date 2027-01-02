# organization/publication 架構文檔

## 3. P3: Current boundary after #773 slice C

The GitHub issue and PR own task and publication status. This capability reads
live provider facts. It does not create publication receipts, edit PR markers or
change claim ownership.

- `publication readiness` and MCP `publication_readiness` remain read-only.
- The publication receipt and lifecycle store readers are removed. Stored bytes
  stay in place. Integration evidence keeps its exact schema and digest checks.
- Provider readiness remains bound to the observed head, base, checks and reviews.
- Provider merge proof remains available to guarded worktree cleanup.
- Historical feedback records stay in the Git common directory. Retention keeps
  these files. They do not authorize work or participate in merge readiness.
- `src/effects/publication/merge-executor.ts` verifies the eligible PR head
  before merging. `src/effects/publication/app-hook-config.ts` owns App hook configuration.
- Removed commands have no alias or automatic migration. Old records remain
  historical inputs. GitHub carries new task authority.

The `flow.publication.readiness` flow replaces the retired lifecycle flow.
The publication-to-evidence-ledger journal relation is removed. The
publication-to-workflow-state relation is removed too: no publication source
imports workflow-state. `src/core/publication/publication-receipt.ts` keeps only
the canonical JSON and SHA-256 helpers that integration evidence digests use.
