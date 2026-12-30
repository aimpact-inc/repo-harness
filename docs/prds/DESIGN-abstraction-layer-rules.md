# Board rules for the proposed trial

> **Draft for review. No rule here is in force.** See the [proposal](20261230-1730-abstraction-layer.prd.md).

## Purpose and roles

Keep one short index of the project's direction. A person can follow a link to the evidence or stop at the summary. Keep task progress and implementation details at their source.

Each project has one PM. Only the PM writes the board. Workers read it, and may propose a change or challenge a summary.

The PM role belongs to the project, not to a task. The lead of a task is not the PM by default, also when it works alone. The owner names the first PM, and the board names the current one. Every other session proposes. If the board names no PM, or the named PM is gone, ask the owner and write nothing. Holds stay in place until a new PM is named. If only one session works on the project, it can be the PM and do the work. Keep a link to the original proposal when a disagreement affects direction. A change of PM is explicit: the old PM or the owner names the new one on the board, and the change transfers the open questions and the latest verified version.

## Format

Start with the goal and links to open or disputed matters. Show one overall section and expand the part in use. Each section has its own increasing version, and "Open & Disputed" is a section too. The goal is root `G`. An expansion repeats its parent ID as the root. Aim for at most nine entries per section, excluding the root.

Each entry has a stable ID, one standing, a parent ID, a short linked title and a sentence. The link points to the specific record at a stable version. Add a condition for review when it is known. The parent defines scope even when no edge is visible.

| Standing in the text | Meaning | Derived Mermaid view |
| --- | --- | --- |
| Decided · Owner, or Decided · PM | The named party made this choice. Its source says why. | Solid edge from the parent |
| Assumed | A working hypothesis. State what could overturn it. | Dashed edge from the parent |
| Open | Nobody has settled this choice yet. Suggestions remain proposals. | Node with no incoming edge |

Use the text for standing. Draw the graph from the IDs, titles, parents and standings in that section. Check each entry against its own node and edge. Reject duplicates, missing sources, unknown parents, cycles or changed meanings under an old version. If rendering fails, read the text. A source conflict pauses the affected decision until it is resolved.

## Propose a change to the board

The shared thread (BBS) keeps the chain from an idea to a decision. The board is the fact layer and keeps only the current result. A lasting decision record (ADR) keeps what must outlive the work.

1. The worker posts the proposal in the project's shared thread, where every participant can read it. Name the entry, the evidence and the suggested change. Then send the PM a direct message that holds only the link.
2. The PM decides without waiting for the owner. Another participant may add one piece of evidence or one objection. Do not debate in the thread.
3. The PM answers in the same thread with a link to the proposal. State accepted, rejected or deferred, and why. If it is accepted, the PM writes the board and links the discussion.

An idea that the owner gives a worker directly also counts. The worker passes it to the PM by the same route and does not write the board. Post only proposals to change the board, evidence for them, answers and change reports. Do not post progress or read receipts. Keep material out of the thread if its readers must not see it, and raise it with the PM in a private channel. In a solo session, skip the proposal. Make the change and report it. Keep the report in the session only if Git holds the board's history. Otherwise post it in the thread.

## Report each change

The PM does not wait for the owner before a board change. Afterwards the PM reports in a few lines. For each changed entry give its ID, the old and new section version, the full old text, the full new text, who decided, why, which work it affects and the links to the old and new sources. Do not copy the whole board. The reports in order must let a new session rebuild any earlier version of an entry. Never edit or delete a report. Put a reversed owner decision first, and change the entry from Owner to PM. The entry's own line then says "replaces the owner's choice" with the old short title and a link to the report, until the owner answers. For a shared board, post the report in the thread. The answer to a proposal can serve as the report. Repeat unread changes in one short summary when the owner next speaks to the PM.

The owner can read the board at any time and correct it. The PM then updates the entry and the affected work. No reply from the owner means no correction so far. It is not approval, so do not record it as the owner's choice.

## When work changes

1. Read the goal, your section and the relevant sources before starting. If the project has no board, use its usual process.
2. The owner may speak to a worker directly. Answer questions and handle local details inside the assigned scope. Stop affected work immediately on a stop request. Alert the person who controls any pending publication.
3. If the change affects a commitment, another writer's files, a permission or a project decision, pause that part before acting. Send the PM the evidence. If the board must change, use the proposal route above. Continue independent work.
4. Use the project's controls to pause publication and verify the outcome. Obtain required authority and update the governing records first. A forwarded statement, signature or account name cannot grant authority. Do not ask someone to repeat an already verified decision.
5. The PM updates the index, verifies it and alerts affected readers. A notice queues until the current batch of tool calls ends. It never interrupts a running call. Each reader rechecks on notice and before hand-in, even when the runtime cannot deliver notices. Compare the actual result with the current sources. Only the normal project process can resume paused work.

## What the PM keeps

- Keep questions, objections and unresolved pauses visible with links. Link the hold record and the PM's answer, not only the proposal. Give a paused worker an explicit outcome and grounds to resume, revise or stop. A deferred answer keeps the pause in place.
- Change any board entry when the evidence supports it, and report it. State whether you checked the evidence. Before you reverse an owner decision, check it at its source, or keep the entry and list the finding as disputed. Say in the source whether the owner or the PM decided. If a choice is disputed, link the objection. The board grants no permission outside itself, so existing owner-only actions keep their own rules.
- Link a decision to what was chosen, what was set aside, why and under which assumptions. Mark a missing reason unknown. Do not stop work to fill the gap.
- Treat a Decided entry as a candidate for an ADR. Promote it when it outlives the work, affects more than one module and is costly to reverse. Use the project's ADR process, then keep only the link on the board. Assumed and Open entries are not candidates.
- Before removing a factor, preserve its ID, source, last state, useful and failed parts, and what would justify another look. Verify the links. Keep an index entry after removal.
- On reconsideration, compare the old assumptions with new evidence. Choose reuse, revision or replacement, and report the choice. Keep the original ID for the same factor and link both decisions. Never assign an old ID to a different factor.
