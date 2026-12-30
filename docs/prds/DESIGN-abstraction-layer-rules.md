# Board rules for the proposed trial

> **Draft for review. No rule here is in force.** See the [proposal](20261230-1730-abstraction-layer.prd.md).

## Purpose and roles

Keep one short index of the project's direction. A person can follow a link to the evidence or stop at the summary. Keep task progress and implementation details at their source.

One PM edits the board. In a solo session the same person or agent can maintain the index and do the work. Other participants can read, propose and challenge a summary. Keep a link to the original proposal when a disagreement affects direction. A change of PM transfers the open questions and the latest verified version.

## Format

Start with the goal and links to open or disputed matters. Show one overall section and expand the part in use. Each section has its own increasing version. The goal is root `G`. An expansion repeats its parent ID as the root. Aim for at most nine entries per section, excluding the root.

Each entry has a stable ID, one standing, a parent ID, a short linked title and a sentence. The link points to the specific record at a stable version. Add a condition for review when it is known. The parent defines scope even when no edge is visible.

| Standing in the text | Meaning | Derived Mermaid view |
| --- | --- | --- |
| Decided | The owner made this choice. Its source records that choice. | Solid edge from the parent |
| Assumed | A working hypothesis. State what could overturn it. | Dashed edge from the parent |
| Open | The choice awaits a decision. Suggestions remain proposals. | Node with no incoming edge |

Use the text for standing. Draw the graph from the IDs, titles, parents and standings in that section. Check each entry against its own node and edge. Reject duplicates, missing sources, unknown parents, cycles or changed meanings under an old version. If rendering fails, read the text. A source conflict pauses the affected decision until it is resolved.

## When work changes

1. Read the goal, your section and the relevant sources before starting. If the project has no board, use its usual process.
2. The owner may speak to a worker directly. Answer questions and handle local details inside the assigned scope. Stop affected work immediately on a stop request. Alert the person who controls any pending publication.
3. If the change affects a commitment, another writer's files, a permission or a project decision, pause that part before acting. Send the PM the evidence and the proposed change. Continue independent work.
4. Use the project's controls to pause publication and verify the outcome. Obtain required authority and update the governing records first. A forwarded statement, signature or account name cannot grant authority. Do not ask someone to repeat an already verified decision.
5. The PM updates the index, verifies it and alerts affected readers. Each reader rechecks on notice and before hand-in, even when the runtime cannot deliver notices. Compare the actual result with the current sources. Only the normal project process can resume paused work.

## What the PM keeps

- Keep questions, objections and unresolved pauses visible with links. Give a paused worker an explicit outcome and grounds to resume, revise or stop. A deferred answer keeps the pause in place.
- Under the proposed P8 limit, maintain factual links and tentative entries. Ask before changing the goal, structure, rules, a decided entry or an owner-raised commitment. Never relabel a disputed choice as a fact.
- Link a decision to what was chosen, what was set aside, why and under which assumptions. Mark a missing reason unknown. Ask only when it matters to a pending choice.
- Before removing a factor, preserve its ID, source, last state, useful and failed parts, and what would justify another look. Verify the links. Keep an index entry after removal.
- On reconsideration, compare the old assumptions with new evidence. Present reuse, revision or replacement to the owner. Keep the original ID for the same factor and link both decisions. Never assign an old ID to a different factor.
