# Abstraction layer for project direction

> **Revision 5 · Draft for review.** No rule, trial or implementation is approved by this text.
> [Read the original proposal](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md) · [Revision 2](https://github.com/aimpact-inc/repo-harness/blob/b671d6c28c6e89763d63ca8cc98076cd2af2b103/docs/prds/20261230-1730-abstraction-layer.prd.md) · [Revision 3](https://github.com/aimpact-inc/repo-harness/blob/2e1f00078f393bfdcee39c00356bc1a77127a6ec/docs/prds/20261230-1730-abstraction-layer.prd.md) · [Revision 4](https://github.com/aimpact-inc/repo-harness/blob/e9b9b84b7ecf477c6f04bbf302c547db9965658c/docs/prds/20261230-1730-abstraction-layer.prd.md) · [Find a deferred idea](DESIGN-abstraction-layer-archive.md) · [Compare the six work items](DESIGN-abstraction-layer-work-items.md)

## AI Quick-Read Card

- **Goal.** Help a person and agents agree on project direction and correct course with little owner time.
- **Product.** One short [board](DESIGN-abstraction-layer-board.md) shows the goal, decisions, assumptions and open questions. It links to evidence, including discarded options.
- **Principle.** Keep accurate automation moving. The PM decides and reports. The owner watches the board and corrects course. No board change waits for the owner.
- **First use.** Try the contract on this layer inside repo-harness (rh). A new session must be able to explain what changed, what still needs a decision and what could make an old idea useful.
- **Scope.** This draft proposes a text trial. It changes no code, permissions, hooks, review gates or reference documents. The owner decides whether to start.

## Problem

A new session can find the current implementation and still miss the reason for a change. For example, the [Shadow Advisory result](https://github.com/aimpact-inc/repo-harness/issues/4602#issuecomment-8186127523) and the [removal commit](https://github.com/aimpact-inc/repo-harness/commit/edb19b511d672e923a46a6c0f9e64ca57d2bae0a) both record 9 hits in 40 cases against a threshold of 10. A reader must know where to look. The result alone does not say which parts could be useful later.

The hypothesis is that a short index reduces search time and prevents work on obsolete assumptions. Maintaining the index costs time. The trial must count both.

## Decision record

The [original record](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L62-L88) preserves the owner's decisions, the authors' suggestions and missing reasons. The board links to the individual rows. A draft revision does not change their standing.

- **Decided.** Abstract and link. Read from the overall view into the relevant part. Use text and Mermaid. Keep one PM writer for each project. Workers read the board and propose changes. The owner may speak to a worker directly, and both routes count. Keep discarded factors recoverable.
- **Decided order.** Try this layer on itself inside rh first. Consider a plugin only after a successful trial.
- **Decided need, unverified delivery.** M2 calls for a busy agent to read new mail after its current batch of tool calls. The trial does not prove this delivery. M3 selects the existing whiteboard component for a future view.

### Owner clarifications, 2026-12-30

The owner gave these after revisions 2 and 3. They are **Decided**. They add to the original rows. M2 makes the original timing precise.

| ID | Decision | Reason |
| --- | --- | --- |
| M2 | Notices queue. A busy agent finishes its current batch of tool calls, then reads its mailbox before the next model request. | A notice that interrupts a running tool call can cause worse problems. |
| P2 | Each project has one PM. Only the PM writes the board. Workers have read access. A worker who wants a change asks the PM. The PM decides and writes the result. | Missing |
| P2b | An idea counts when the owner gives it to a worker directly or through the PM. It reaches the board only through the PM. | Follows from P2 |
| P5 | Three levels hold the project's memory. The shared thread (BBS) keeps the chain from an idea to a decision. The board is the fact layer: it shows the current result. ADRs keep lasting decisions. A Decided entry on the board is a candidate for an ADR. | Lasting decisions go to ADRs, and short-term ones stay in a middle layer until they settle. |
| P8 | The PM may change the board without asking the owner. After each change the PM reports what changed and why. The owner can read the board at any time and correct it. | A gate on every change stops the automation. The product exists to need less owner attention. If the owner must decide everything, it has no purpose. |
| P12 | The board and ArchCtx stay separate. The board holds intent and decisions. ArchCtx holds observed code structure. Links connect them. | The owner agreed with the reviewers' suggestion. |
| P13 | The mailbox carries notices, and the agent reads them at the M2 point. No notice interrupts a running tool call. The terminal is for direct interaction. | Same as M2 |
| P15 | A worker posts a proposal where every participant can read it. The mailbox carries only its link to the PM. The owner accepted this route on the agents' suggestion. | Others can see the proposal and add evidence. The message wakes the PM. |

The chain in the thread is: proposal, evidence or objection, then the PM's answer and reason. Each board entry links back to its source. Entries marked Assumed or Open are not facts yet and are not ADR candidates.

Proposed test for promotion: the decision outlives the current work, affects more than one module and is costly to reverse. The project's normal ADR process still applies. After the merge, the board entry keeps only a link to the ADR.

**Reading of P8, proposed.** It covers every board entry, including the goal and earlier decisions. An entry that the PM decided says so in its source and never appears as the owner's own choice. When the PM reverses an owner decision, the report states that first and the old decision stays recoverable. P8 adds no permission outside the board. Existing owner-only actions, such as releases, credentials and deletion that Git cannot restore, keep their current rules.

### Changes in revision 5

A review of revision 4 and [one simulated run of stage 1](https://github.com/aimpact-inc/repo-harness/issues/4619#issuecomment-8218886896) found these gaps. The owner decisions above do not change. The fixes are proposals.

- The PM role belongs to the project. The lead of a Direct task is not the PM by default.
- A change report carries the full old and new text, because an overwritten issue body has no stable link to its earlier text.
- Each Decided entry names the Owner or the PM. An entry that replaces an owner decision says so in its own line.
- The PM checks the evidence at its source before it reverses an owner decision.
- "Open & Disputed" has a version, and it links the hold record and the PM's answer.

### Open questions

None of the original open questions remains. Delivery under M2 is still unverified on every runtime. [W1](DESIGN-abstraction-layer-work-items.md) must prove it.

## Authority and change of direction

The [portable rules](DESIGN-abstraction-layer-rules.md) define the entry format and the reader's duties. The [rh adapter](DESIGN-abstraction-layer-rh-adapter.md) maps them to existing roles and controls.

The board answers “Where are we going, what remains open, and why?” A pin cannot grant permission, change scope, order a merge or release a hold. Requirements and acceptance stay on their owning issues. Plans and dependencies control order. Durable decisions follow the project's normal approval process.

**Example.** The owner pauses a feature after its PR is ready. The worker stops that work. The coordinator checks whether the PR is still open, places and verifies the existing hold, then updates the affected records. The PM links the decision and alerts affected workers. The coordinator checks the actual result against the revised scope before a separate release of the hold. If the PR already merged, report the observed outcome and handle the correction separately.

Only a change to direction, an assumption, a decision or its evidence merits a board edit. Routine progress, CI and handoffs stay in their existing channels. The board may remain unchanged through many PRs.

## Trial and success criteria

Proposed limit of ten working days. The first approval covers stages 1 and 2 only. Stage 3 needs its own decision after their results. Before starting, record the owner's trial choices, the cases, the baseline material and the pass conditions. Keep measurements private and count time spent creating, correcting and reading the board. Use the same tasks and access for each comparison. Keep unanswered questions and unavailable measurements visible.

### 1. Try the contract on itself

Use **M1 Contract** as the subject. Give two readers the same M1 question. Exercise one change to an assumption, one disputed proposal and one pause after hand-in. Use a simulated publication for the pause. Do not trigger a real merge. One reader raises the disputed proposal through the P15 route, and the other adds one objection. A new PM must recover the unresolved items from links alone. Have a reader outside rh repeat the exercise without mailbox access.

Pass only if both readers adjust the work correctly, neither writes the board, the PM answers the proposal without waiting for the owner, the report lets the owner say what changed and why, the pause prevents the stale result from proceeding and the new PM can identify the evidence and the unresolved disagreement. A receipt alone proves none of these. A simulation tests the instructions only.

Add two checks:

- **One PM.** Run two Direct sessions on the project at the same time. Only the named PM writes the board. The other one proposes.
- **Recovery and correction.** While the owner is away, the PM changes one entry three times, and one of the changes reverses an owner decision. A new session then restores any one of the earlier texts from the board and the reports. The owner, with the board and the reports only, finds the reversed decision and restores it.

### 2. Compare historical recovery

Use Shadow Advisory and at least one other closed case with a changed assumption. Freeze a reference answer and the original sources first. For each case give independent fresh sessions the same question and source access. Only one session gets the index. Exclude this draft and any answer key from both sets of source material.

Ask why the work started and stopped, which parts still worked, what would justify another look and where to recover the implementation. Score supported answers against the sources. Credit an explicit unknown where evidence is missing. Record time to the supported answer, material read and owner questions.

Advance only if the index preserves accuracy on every case and reduces total lookup time or owner questions across cases without increasing the other. Report preparation time separately. These cases test retrieval only.

### 3. Test an unrelated decision in progress

Start this stage only on a separate owner decision. Use a feature whose direction is still open. Compare similar decisions with and without the index. Count all owner minutes, including reading reports, upkeep and corrections. Count the PM changes that the owner reverses, and record worker waiting time, extra messages and rework. Include direct owner input and a change after hand-in. Check what was actually delivered.

To pass, comparable work must require less total owner time and average at most ten owner minutes per working day. Wrong-direction deliveries must not increase. A missing comparison, missing required scenario or insufficient evidence gives **no result**. A small trial supports a local adoption decision only.

## Acceptance scenarios and stops

- A source changes while a worker is busy. The worker checks it before hand-in. The reviewer rejects stale output even if the worker acknowledged the notice.
- The PM changes a decided entry while the owner is away. Work continues, the report states the change and the reason, and the owner can restore the old entry from its link.
- A comment from the owner's account claims approval. No one records it as the owner's decision or expands permissions on that evidence alone.
- The graph disappears or swaps two line styles. A text reader still identifies P13 as decided and P14 as assumed. Reject the inconsistent graph.
- An old constraint changes. A new session can find the prior option, the reason to defer it, the remaining evidence and the condition to reconsider it without a live branch from the original implementation.

Stop the affected trial immediately for unauthorized action, publication of private material or a stale delivery that passed the controls. Investigate before resuming. Low graph use is evidence about the view only. Insufficient benefit ends expansion of the trial. Preserve the record even if the trial stops.

## Developer handoff

Keep the [archive](DESIGN-abstraction-layer-archive.md) and every draft commit reachable on `archive/abstraction-layer-prd` when the PR branch closes. Append revisions without rewriting this history. Before retiring a document, verify its replacement links from a fresh session. Keep independent work and future view requirements in the [work item disposition](DESIGN-abstraction-layer-work-items.md). No item starts automatically.
