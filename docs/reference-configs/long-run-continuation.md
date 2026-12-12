# Long-Run Continuation

Read the GitHub issue, its PR and the latest claim status when a session resumes.
Use the branch to locate the issue. Use the issue and PR to determine scope and
progress. A host controls its own wake schedule and stop conditions.

## Where the Next Unit Comes From

`rh state resolve --json` reports Effective State and can publish a state
version. Its `next_action` field is a branch-derived hint. A blocked
resolution returns exit code 1.

| Branch | `next_action` |
|---|---|
| Canonical `<type>/<digits>-<slug>`, for example `feat/1228-handoff-retirement` | `Continue GitHub issue #1228 on branch feat/1228-handoff-retirement.` |
| No issue number, no slug, extra path segments, or detached HEAD | null |

The message always names both the issue and the branch. The host reads that issue and its PR for the task scope and the exact step. If the branch is ambiguous, select an issue explicitly.

## Crash Recovery

Closeout is an exclusively owned, journalled transaction. Before a commit, push, or PR, `ship-worktrees` atomically creates a worktree-scoped claim at `<git-common-dir>/repo-harness/transactions/claims/<operation>/<worktree-hash>.lock/`. Simultaneous callers contend on that directory: exactly one becomes owner, and every loser fails closed before any closeout side effect. The owner then writes a `CloseoutJournalV1` under `<git-common-dir>/repo-harness/transactions/<operation>/<transaction-key>/`, one durable record per phase (`prepared → implementation_committed → candidate_frozen → push_started → pushed → pr_create_started → pr_observed → complete`), each via temp file + fsync + atomic rename. The git common dir keeps claims and journals outside every working tree, so they survive worktree removal and are structurally unreadable as workflow state.

The owner releases its claim only after a terminal journal status. An interrupted closeout **fails closed**: a plain rerun of `finish` or `ship` refuses while either an `in_progress` journal or an ownership claim exists and points at `recover`. Each claim and recovery-lane record carries a unique generation. A mutating recovery reads the owner generation, proves the recorded owner PID is no longer live, atomically acquires the claim's recovery lane, then reads the record again; when the generation changed, it releases the lane and refuses. It never steals from a live owner, and two recoveries never share a reclaimed lane. A SIGKILL before journal preparation therefore leaves an orphan claim rather than an invisible gap, and explicit `recover abort` is the only operation that clears it. Recovery refuses a record with no generation (a crash between the claim create and the record write, or a record from before generations) and names its path: remove it by hand only after you confirm that no ship or recovery runs. A recovery killed while it reclaims a dead lane leaves a `reclaim.<generation>` marker; the next recovery refuses and names the marker and its lane for the same manual removal. There is no auto-resume or automatic stale-claim reclamation anywhere in the protocol.

| Command | Semantics |
|---|---|
| `recover inspect` | Prints the ownership claim, recorded owner PID/liveness, and, when prepared, the journal directory, status, last phase, original HEAD, snapshot presence, plan/contract/branch/base, and every recorded phase. Read-only |
| `recover abort` | After taking recovery ownership, restores the pre-closeout state from the snapshot. Allowed **only before** the merge or push landed; refused afterwards. If the dead owner was interrupted before journal preparation, this explicitly clears the orphan claim |
| `recover reconcile` | After taking recovery ownership, completes the missing steps after an external effect landed. Never rolls back the remote: no second merge, no second push, no duplicate PR — a post-push interrupt completes only `pr_observed` |

A journal owned by another worktree never blocks this one, and a `complete` journal is neither replayed nor reported as recoverable.

When `finish` or `ship` reports a closeout ownership conflict, run `recover inspect`. If the recorded PID is live, wait for that owner or stop it deliberately; never start a parallel closeout. If it is dead, run `recover abort` before merge/push or `recover reconcile` after the external effect. A dead pre-journal claim also requires explicit `recover abort`.

## Decision Trail

This decision trail is adapted from pstack (cursor/plugins, MIT, Lauren Tan).
Record each choice in the existing evidence ledger:

```sh
rh run decision-trail record --phase build --decision "Use the ledger" --why "Keep one authority" --evidence '#812' --evidence src/core/evidence/checkpoint.ts:1 --result "Implemented"
rh run decision-trail render --format tsv --limit 20
```

`record` prints one event ID. It writes a `decision.recorded` event with producer
`decision-trail` and trust class `observed`. It binds the observation to HEAD.
It does not verify uncommitted files. `--run-id` can name the agent conversation.
Evidence must name a commit SHA, PR number, repo-relative `file:line`, or artifact
path. Paths must have no spaces. Do not put prose or secrets in evidence pointers.
Tabs and line breaks become spaces. The event writer applies its usual redaction
and blob rules. TSV cells that start with `=`, `+`, `-`, or `@` get a leading quote.

To correct a choice, record a new event with `--supersedes <event_id>`.
The target must be an accepted decision from this worktree. The raw log keeps both
events. The accepted-event fold removes the earlier row from every projection.
`render` defaults to a Markdown table. Rows run from oldest to newest.
`--since <event_id>` excludes that accepted row and all earlier rows.
An unknown or replaced cursor fails. `--limit N` keeps the latest N remaining rows.
Render output is a projection. It is not a second store.

Checkpoint publication retains the latest 20 accepted decisions by `created_at`.
Equal times keep append order. New decisions appear after the next checkpoint
publication.

## Sources

- Task identity and progress come from the GitHub issue and PR.
- `tests/effective-state.test.ts` covers branch selection.
- `tests/contract-worktree-closeout-journal.test.ts` covers recovery.
