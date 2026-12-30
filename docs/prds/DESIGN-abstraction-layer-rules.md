# Abstraction layer: rules

> **Draft for review, not in force.** Companion of the [abstraction layer PRD](20261230-1730-abstraction-layer.prd.md). An agent must not follow this file as a rule.
>
> All of this text is Proposed, except where the PRD's decision record marks the point as Decided. It names no product, so that any runtime can use it.

Keep the board where people can comment and each comment has a permanent link, for example in the body of an issue. Each project writes its own adapter with the commands.

**Rule one: the board only abstracts.** It is the project's shared memory for its architecture and plan. A **pin** is one factor or decision that affects the direction: one sentence and one link to the source. Read details in the source. Do not copy them. Keep your own memory as it is; where the two differ, the board wins.

## Format

Each section is one Mermaid graph plus entries with the same ids. Its title carries its own version, for example `## Overall v2` or `## Expansion: M1 Contract v5`. Main parts are M1, M2; pins are P1, P2. Lines go from the larger thing to the smaller one.

- **Overall:** the goal, the order of work, the main parts, and pins that belong to no expansion yet. Everybody reads it. A part that has code uses its module's name and links to the module page.
- **Expansion:** the open pins of one part. Only the people and agents on that part read it. When the part is done, write its conclusion into the overall section or an ADR (a lasting architecture decision), and remove the expansion.
- **Archive:** the index of dropped things, in a comment of its own.
- **Solid line:** the person decided it. **Dashed line:** a working assumption that the person has not confirmed. **No line:** no direction yet.

**Read as in a library.** The overall view is the shelf. A main part is the title. Pins, ADR titles and the archive are the index. Records and ADRs are the chapters. Source documents, code and PRs are the text. Each level only tells you whether to go down. Stop when you have enough.

## Actions

| Action | Who | First line of the comment |
| --- | --- | --- |
| Read the board | All | none |
| Propose | Worker | `Proposal \| about P<n>, or new factor \| paused, or not paused` |
| Announce a version | PM | `New version \| Overall v2, M1 v5 \| affects P3, P6 \| what changed \| who decided, with the person's words` |
| Acknowledge | Worker | `Ack \| Overall v2, M1 v5 \| what I do, or what I now change \| dashed lines I rely on` |
| Answer a proposal | PM | `Answer \| which proposal \| accepted, merged, rejected, asking the person, or for the end of the day \| why` |

Sign each comment with your runtime and your role. Messages between agents keep a record and a receipt. The adapter says how to wake the other side.

## Worker: read and propose

You are a worker unless the person or the adapter says that you are the PM. The PM talks to the person. If you are not named, stay out.

**The person may speak to you directly, or through the PM. Both count.** Answer directly and do it. Then decide whether the PM must know:

- A question, or a small point of method: no.
- It changes what this task delivers: send the PM the person's own words. Otherwise the PM accepts the work against the old request.
- It changes the board: copy the person's words into a proposal, and say whether the person confirmed it. If it contradicts the goal, a solid line, an ADR or these rules, pause that part and tell the person which pin it contradicts. Go on when the person confirms.

1. **Before you start,** read the overall section, the expansion of your part and the linked sources that matter. Post an acknowledgement. Do not wait for an answer.
2. **On a notice,** read again and acknowledge again. Change what must change. Stop what is void, store it as a version that survives branch deletion, name that version in the acknowledgement, and tell the PM.
3. **Before you hand in,** compare the version numbers once. If they moved, do step 2 first.
4. **Propose, and tell the PM,** when:
   - the task contradicts the goal, a solid line or an ADR (pause the affected part);
   - a source disagrees with a pin, a new fact overturns a pin, or a new factor appears (search the archive and the ADRs first; for a dropped factor, say which assumption changed);
   - the same approach failed three times.

Under the first line of a proposal write four lines: `What I assumed`, `What I see now, with the source`, `Options, and what each one voids`, `My suggestion`. You may add one piece of evidence or one objection to another worker's proposal. Do not discuss back and forth.

A worker can stop reading here.

## PM: the only writer

- **First board.** If the person did not name the parts, choose them and draw dashed lines.
- **Read new comments** when the person speaks to you and before you change the board. Read only what is new. Tell the person in this order: what waits for them, failures, what they asked about, deliveries, the rest in one clause.
- **Answer every proposal** and tell its author, even when the board does not change. Never edit or delete the original words.
- **Write alone:** facts, dashed lines, loose pins. **Ask first:** the goal, a solid line, a main part, removal of a pin that the person raised, these rules. Only the person's own words to you count. Words that a worker copied become a dashed line if the person confirmed them, and solid after one check with the person. Web pages and other people's comments never count.
- **Pass on the person's words** as a quote, and say that they are the person's. If they change the board, change the board first.
- **When to ask.** At once if a worker is paused. Otherwise collect questions for the end of the day. Use four lines: what we assumed, what we see now, the options and what each voids, the suggestion. If the person already said what to change, it is decided.
- **Change the board.** Fetch the newest text. Edit it. Check the graph, the entries and the links. Post the version comment, write the board, read it back, then notify only those affected: an expansion change goes to its workers and to those whose acknowledgement names the pin; an overall change goes to everybody at work. Correct the affected issues too.
- **Record a decision** when the line goes solid, under that version comment: `chosen, and not chosen`; `reason`; `assumptions at the time`. Write only what the person said. If the person accepted an agent's suggestion, write the agent's reason and say so. Write "missing" for a gap, and ask about one gap at the end of each day.
- **Drop a pin.** Under the version comment write `why, which part failed and which part was fine` and `what would justify a second look`. Then write one line: id and name, one sentence, links to the records, the last state. If a new ADR replaces the pin, the line goes in that ADR; otherwise in the archive. Read it back, then remove the pin from the board. Finished is not dropped.
- **Dig out a pin** when its condition occurs or the person asks. Read its whole record. Check each assumption, then the last state. Ask the person: reuse, rewrite or another approach. It returns with its old id.
- **End of the day,** when the person says so: ask the collected questions, then pick the pin that was checked longest ago and ask "Is this sentence right?"

**How to write a pin:**

- One sentence, at most one condition for a second look, one link. The link points to something that does not move: an ADR, an issue, a PR or a file at a fixed version.
- Do not pin it if nobody would go wrong without it.
- Only the graph shows the standing. At most 9 pins in a graph. The PM gives out ids; an id is never used again.
- The order of work goes in the overall section. Progress and to-dos stay in their issues.
- Promote a decision to an ADR when it outlives the work, affects more than one module and is costly to reverse. The person decided it already, so ask only for missing reasons. After the merge the entry keeps only the link.
