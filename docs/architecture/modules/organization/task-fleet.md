# organization/task-fleet 架構文檔

## 3. P3: Retained fleet observations

- The fleet command group registers explicit primary checkouts by their derived repository id and previews, prunes or removes repository registry rows. It scans no directory and changes no provider issue, PR, claim or lease state.
- Registry rows live in the account-level `registered-repos.json`. The registry effects own their lock, normalization and exact expected revision checks; a rejected path or removed row leaves repository directories untouched.
- Global fleet offers and acquire, Engineer steer APIs and WorkEnvelope issuance are retired. `rh board` (capability `organization.board`) is the one board read model (#1507).
- A provider issue or PR owns current task identity, claim, status and dependency. A local board, Sprint row or lease record is a bounded observation. It cannot grant admission, transfer a claim or complete an issue.
- Worktree safety keeps exact worktree identity and merge-proof checks. Dirty, locked, marked or unknown worktrees stay protected. `ship-worktrees` journals operation progress, not task authority.
- The Task Inbox, its stored task messages, the `rh fleet message` and `rh fleet inbox` subcommands, the operator task message route and the Desktop inbox and follow-up sections are removed (#4359). Historical user files remain untouched; no reader or writer remains.
- Shared neutral source directories reuse implementations. They do not create another task state store.
- The publication feedback store is outside the fleet registry path.
