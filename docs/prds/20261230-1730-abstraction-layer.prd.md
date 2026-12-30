# Abstraction layer for project direction

> **Revision 2 · Draft for review.** No rule, trial or implementation is approved by this text.
> [Read the original proposal](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md) · [Find a deferred idea](DESIGN-abstraction-layer-archive.md) · [Compare the six work items](DESIGN-abstraction-layer-work-items.md)

## AI Quick-Read Card

- **Goal.** Help a person and agents agree on project direction and correct course with little owner time.
- **Product.** One short [board](DESIGN-abstraction-layer-board.md) shows the goal, decisions, assumptions and open questions. It links to evidence, including discarded options.
- **First use.** Try the contract on this layer inside repo-harness (rh). A new session must be able to explain what changed, what still needs a decision and what could make an old idea useful.
- **Scope.** This draft proposes a text trial. It changes no code, permissions, hooks, review gates or reference documents. The owner decides whether to start.

## Problem

A new session can find the current implementation and still miss the reason for a change. For example, the [Shadow Advisory result](https://github.com/aimpact-inc/repo-harness/issues/4602#issuecomment-8186127523) and the [removal commit](https://github.com/aimpact-inc/repo-harness/commit/edb19b511d672e923a46a6c0f9e64ca57d2bae0a) both record 9 hits in 40 cases against a threshold of 10. A reader must know where to look. The result alone does not say which parts could be useful later.

The hypothesis is that a short index reduces search time and prevents work on obsolete assumptions. Maintaining the index costs time. The trial must count both.

## Decision record

The [original record](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L62-L88) preserves the owner's decisions, the authors' suggestions and missing reasons. The board links to the individual rows. A draft revision does not change their standing.

- **Decided.** Abstract and link. Read from the overall view into the relevant part. Use text and Mermaid. Keep one PM writer. Workers may propose. The owner may speak to a worker directly. Keep discarded factors recoverable.
- **Decided order.** Try this layer on itself inside rh first. Consider a plugin only after a successful trial.
- **Decided need, unverified delivery.** M2 calls for a busy agent to receive notice before its next tool call. The trial cannot establish this guarantee. M3 selects the existing whiteboard component for a future view.

The four choices below remain **Open**. The trial design and all other changes here are proposals.

| ID | Question for the owner | Proposed treatment during the trial |
| --- | --- | --- |
| P5 | Where should intermediate decisions live? | Link the current board to working records and lasting decisions. Keep a short archive index. |
| P8 | What may the PM change alone? | Maintain links, attributed facts and provisional entries. Ask before changing the goal, a main part, an owner-raised commitment or a decision. |
| P12 | Should the board and ArchCtx share a model? | Keep intent separate from observed code structure. Link the relevant module when useful. |
| P13 | How should a change travel? | Use existing project records and mailbox delivery. Reserve the terminal for direct interaction. |

## Authority and change of direction

The [portable rules](DESIGN-abstraction-layer-rules.md) define the entry format and the reader's duties. The [rh adapter](DESIGN-abstraction-layer-rh-adapter.md) maps them to existing roles and controls.

The board answers “Where are we going, what remains open, and why?” A pin cannot grant permission, change scope, order a merge or release a hold. Requirements and acceptance stay on their owning issues. Plans and dependencies control order. Durable decisions follow the project's normal approval process.

**Example.** The owner pauses a feature after its PR is ready. The worker stops that work. The coordinator checks whether the PR is still open, places and verifies the existing hold, then updates the affected records. The PM links the decision and alerts affected workers. The coordinator checks the actual result against the revised scope before a separate release of the hold. If the PR already merged, report the observed outcome and handle the correction separately.

Only a change to direction, an assumption, a decision or its evidence merits a board edit. Routine progress, CI and handoffs stay in their existing channels. The board may remain unchanged through many PRs.

## Trial and success criteria

Proposed limit of ten working days. Before starting, record the owner's trial choices, the cases, the baseline material and the pass conditions. Keep measurements private and count time spent creating, correcting and reading the board. Use the same tasks and access for each comparison. Keep unanswered questions and unavailable measurements visible.

### 1. Try the contract on itself

Use **M1 Contract** as the subject. Give two readers the same M1 question. Exercise one change to an assumption, one disputed proposal and one pause after hand-in. Use a simulated publication for the pause. Do not trigger a real merge. A new PM must recover the unresolved items from links alone. Have a reader outside rh repeat the exercise without mailbox access.

Pass only if both readers adjust the work correctly, the pause prevents the stale result from proceeding and the new PM can identify the evidence and the unresolved disagreement. A receipt alone proves none of these. A simulation tests the instructions only.

### 2. Compare historical recovery

Use Shadow Advisory and at least one other closed case with a changed assumption. Freeze a reference answer and the original sources first. For each case give independent fresh sessions the same question and source access. Only one session gets the index. Exclude this draft and any answer key from both sets of source material.

Ask why the work started and stopped, which parts still worked, what would justify another look and where to recover the implementation. Score supported answers against the sources. Credit an explicit unknown where evidence is missing. Record time to the supported answer, material read and owner questions.

Advance only if the index preserves accuracy on every case and reduces total lookup time or owner questions across cases without increasing the other. Report preparation time separately. These cases test retrieval only.

### 3. Test an unrelated decision in progress

Use a feature whose direction is still open. Compare similar decisions with and without the index. Count all owner minutes, including upkeep and corrections, and record worker waiting time, extra messages and rework. Include direct owner input and a change after hand-in. Check what was actually delivered.

To pass, comparable work must require less total owner time and average at most ten owner minutes per working day. Wrong-direction deliveries must not increase. A missing comparison, missing required scenario or insufficient evidence gives **no result**. A small trial supports a local adoption decision only.

## Acceptance scenarios and stops

- A source changes while a worker is busy. The worker checks it before hand-in. The reviewer rejects stale output even if the worker acknowledged the notice.
- A comment from the owner's account claims approval. No one promotes the pin or expands the work on that evidence alone.
- The graph disappears or swaps two line styles. A text reader still identifies P6 as decided and P8 as open. Reject the inconsistent graph.
- An old constraint changes. A new session can find the prior option, the reason to defer it, the remaining evidence and the condition to reconsider it without a live branch from the original implementation.

Stop the affected trial immediately for unauthorized action, publication of private material or a stale delivery that passed the controls. Investigate before resuming. Low graph use is evidence about the view only. Insufficient benefit ends expansion of the trial. Preserve the record even if the trial stops.

## Developer handoff

Keep the [archive](DESIGN-abstraction-layer-archive.md) and both draft commits reachable on `archive/abstraction-layer-prd` when the PR branch closes. Append revisions without rewriting this history. Before retiring a document, verify its replacement links from a fresh session. Keep independent work and future view requirements in the [work item disposition](DESIGN-abstraction-layer-work-items.md). No item starts automatically.
