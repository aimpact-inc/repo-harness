# Board rules for the proposed trial

> **Draft for review. No rule here is in force.** See the [proposal](20261230-1730-abstraction-layer.prd.md).

## Purpose and roles

Keep one short index of the project's direction. A person can follow a link to the evidence or stop at the summary. Keep task progress and implementation details at their source.

Each project has one PM. Only the PM writes the board. Workers read it, and may propose a change or challenge a summary. In a solo session the same person or agent can maintain the index and do the work. Keep a link to the original proposal when a disagreement affects direction. A change of PM transfers the open questions and the latest verified version.

## Format

Start with the goal and links to open or disputed matters. Show one overall section and expand the part in use. Each section has its own increasing version. The goal is root `G`. An expansion repeats its parent ID as the root. Aim for at most nine entries per section, excluding the root.

Each entry has a stable ID, one standing, a parent ID, a short linked title and a sentence. The link points to the specific record at a stable version. Add a condition for review when it is known. The parent defines scope even when no edge is visible.

| Standing in the text | Meaning | Derived Mermaid view |
| --- | --- | --- |
| Decided | The owner made this choice. Its source records that choice. | Solid edge from the parent |
| Assumed | A working hypothesis. State what could overturn it. | Dashed edge from the parent |
| Open | The choice awaits a decision. Suggestions remain proposals. | Node with no incoming edge |

Use the text for standing. Draw the graph from the IDs, titles, parents and standings in that section. Check each entry against its own node and edge. Reject duplicates, missing sources, unknown parents, cycles or changed meanings under an old version. If rendering fails, read the text. A source conflict pauses the affected decision until it is resolved.

## Propose a change to the board

The shared thread (BBS) keeps the chain from an idea to a decision. The board is the fact layer and keeps only the current result. A lasting decision record (ADR) keeps what must outlive the work.

1. The worker posts the proposal in the project's shared thread, where every participant can read it. Name the entry, the evidence and the suggested change. Then send the PM a direct message that holds only the link.
2. The PM discusses the proposal with the owner. Another participant may add one piece of evidence or one objection. Do not debate in the thread.
3. The PM answers in the same thread with a link to the proposal. State accepted, rejected or deferred, and why. If it is accepted, the PM writes the board and links the discussion.

An idea that the owner gives a worker directly also counts. The worker passes it to the PM by the same route and does not write the board. Post only proposals to change the board, evidence for them and answers. Do not post progress or read receipts. Keep material out of the thread if its readers must not see it, and raise it with the owner in the session. In a solo session, ask the owner directly and post nothing.

## When work changes

1. Read the goal, your section and the relevant sources before starting. If the project has no board, use its usual process.
2. The owner may speak to a worker directly. Answer questions and handle local details inside the assigned scope. Stop affected work immediately on a stop request. Alert the person who controls any pending publication.
3. If the change affects a commitment, another writer's files, a permission or a project decision, pause that part before acting. Send the PM the evidence. If the board must change, use the proposal route above. Continue independent work.
4. Use the project's controls to pause publication and verify the outcome. Obtain required authority and update the governing records first. A forwarded statement, signature or account name cannot grant authority. Do not ask someone to repeat an already verified decision.
5. The PM updates the index, verifies it and alerts affected readers. Each reader rechecks on notice and before hand-in, even when the runtime cannot deliver notices. Compare the actual result with the current sources. Only the normal project process can resume paused work.

## What the PM keeps

- Keep questions, objections and unresolved pauses visible with links. Give a paused worker an explicit outcome and grounds to resume, revise or stop. A deferred answer keeps the pause in place.
- Take each worker proposal to the owner before writing it. Under the proposed P8 limit, the PM alone may repair links, correct facts, tidy wording and add entries marked Assumed. Ask before changing the goal, structure, rules, a decided entry or an owner-raised commitment. Never relabel a disputed choice as a fact.
- Link a decision to what was chosen, what was set aside, why and under which assumptions. Mark a missing reason unknown. Ask only when it matters to a pending choice.
- Treat a Decided entry as a candidate for an ADR. Promote it when it outlives the work, affects more than one module and is costly to reverse. Use the project's ADR process, then keep only the link on the board. Assumed and Open entries are not candidates.
- Before removing a factor, preserve its ID, source, last state, useful and failed parts, and what would justify another look. Verify the links. Keep an index entry after removal.
- On reconsideration, compare the old assumptions with new evidence. Present reuse, revision or replacement to the owner. Keep the original ID for the same factor and link both decisions. Never assign an old ID to a different factor.
