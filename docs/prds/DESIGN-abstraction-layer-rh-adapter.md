# Applying the proposed board in repo-harness

> **Draft for review. No command or trial is authorized here.** See the [proposal](20261230-1730-abstraction-layer.prd.md) and [portable rules](DESIGN-abstraction-layer-rules.md).

## Choose the existing working mode

| Mode | Board writer | Coordination |
| --- | --- | --- |
| Direct | The project's PM. The lead of a Direct task is the PM only if the board names it. | A lead that is not the PM proposes board changes in the board issue. Its task needs no other coordination comments. |
| Collaborative | The project's PM, who can also be the lead. | Writers propose board changes in the board issue and raise other changes through their existing channel. Preserve file ownership. |
| Batch | The project's PM, who can also be the orchestrator. | Workers propose board changes in the board issue. Use existing claims, issue records, holds and mailbox delivery. |

Use the [current development flow](../reference-configs/agentic-development-flow.md#daily-flow). The board does not change the mode. A solo reader can compare versions at start and hand-in without a Supervisor.

## Propose a board change

The shared thread (BBS) is the comment section of the board issue. The existing `BBS` status page in rh is a different, read-only view and takes no proposals. The worker posts one comment and then wakes the PM with its link:

```sh
rh mail send --repository-id <repository_id> --role orchestrator --purpose report --body '<comment URL>' --message-id <id>
```

The PM decides, updates the board if needed and answers in a new comment that links to the proposal, because issue comments have no reply threads. A comment under the owner's account does not show the owner's approval. A worker without a mailbox posts the comment, and the PM finds it in the comment backlog. A worker that cannot write to GitHub sends the text to the PM through its existing report route, and the PM posts it unchanged with the worker's name.

## Change an active task

1. A worker stops the affected work and alerts the coordinator immediately if a PR could proceed. Check the live issue, PR and head. The coordinator uses the [existing hold protocol](../../assets/skills/repo-harness-issue-flow/references/board.md#comment-protocol) on the affected thread. Verify the hold before relying on it. If the outcome is unknown, report that uncertainty and reconcile it. A board edit cannot recall a merge.
2. Apply the [owner instruction rules](../reference-configs/herdr-notify.md#issue-flow-topology). An owner's local instruction can settle a choice once. A worker report is evidence to check. A GitHub comment, including one under the owner's account, cannot grant permission. Preserve the existing owner-only, scope and review requirements. The board adds no approval step of its own.
3. Record the decision on the owning issue. Update the scope, acceptance, plan, dependencies and relevant PRs as needed. Use the existing [decision and scope formats](../../assets/skills/repo-harness-issue-flow/references/templates.md#decision). Obtain the durable link before editing its pin.
4. Update the affected sections and notify the relevant assignments after readback. Include the board version and any assumptions relied on in the existing handoff or PR description. No separate public read receipt is required.
5. Before release of a hold, check the current head, actual deliverable and governing records again. Keep a hold while the change is unresolved. Follow the existing release and merge rules.

## Publish a short index

For a shared trial, use the body of one designated GitHub issue. Record its URL in the trial brief. The proposed labels are `whiteboard` and `status:deferred`. The latter excludes standalone automatic intake. Issue locking limits commenters. It does not make the text private.

- Use public-safe summaries and approved public links only. Keep private conversations, local paths, personal measurements and unreleased plans out of GitHub. If no safe source can be linked, leave the material private and pause that publication.
- Use stable links to actual decision records, proposals and the archive. Keep the draft warning out of a live board only after approval. Do not resolve records by comment position or a search for a bare pin ID.
- Read the latest body and retain that exact starting text. Edit the affected entries, increment changed section versions and derive the view. Verify links and compare node IDs, labels, parents and line styles per section.
- Read the remote body again before writing. If it changed, stop and reconcile. This check is not an atomic lock. Keep one writer. After writing, read the body back and verify the intended revision before notifying anyone. On an interrupted write, inspect the current source and body before retrying.
- Post the change report as a comment, with the old and new text of each changed entry. An overwritten issue body has no stable link to its earlier text, so the report is the link target for the previous version. The owner can follow the live issue body without asking.
- Name the current PM in the first lines of the issue body. A handover changes that line and gets its own report.
- If the PM needs a comment backlog, page through new comments by ID and retain the last handled ID. Re-read mutable linked records by their own IDs. A new-comment cursor cannot detect edits. On handoff, recheck unresolved links and any source change awaiting projection.

## Delivery and recovery

Use [ADR-0008](../adr/ADR-0008-seat-mailbox-supervisor.md#delivery-state-and-recovery) and the [worker](../../assets/skills/repo-harness-issue-flow/references/worker.md) and [orchestrator](../../assets/skills/repo-harness-issue-flow/references/orchestrator.md) instructions. Address the actual assignment, including a qualifier if present. Choose a message ID before sending. Send pointers. Reconcile uncertain sends without replaying the action.

`rh mail ack` records receipt. The receiving orchestrator uses `rh mail processed` after verified handling. Neither proves the code changed. A worker with no mailbox checks the sources at both checkpoints. Do not claim real-time delivery in that case.

For parked work, link an existing reachable commit or PR and specify the exact SHA. Preserve unpublished work in its authorized location. Do not open a disposable PR or publish private work for archiving. If no durable reference exists, report the gap before cleanup.
