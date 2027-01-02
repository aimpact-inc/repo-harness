# Project whiteboard

The whiteboard is one short text that shows where a project goes now: its current goal, main parts, direction, assumptions and open choices. It is not a history of past decisions or finished work. It keeps accurate automation moving with little owner attention. The PM decides and reports. The owner watches and corrects.

A project can work without a whiteboard. Then use its usual process.

## Three levels

| Level | Holds | Place |
| --- | --- | --- |
| BBS | The original proposal, evidence, objection, answer and change report | Existing comments of the whiteboard issue |
| Whiteboard | The current goal, unsettled intent and assumptions, and decisions awaiting their final canonical place. One sentence and one link for each entry | Body of the whiteboard issue |
| ADR | Decisions that outlive the work | `docs/adr/` |

The whiteboard issue is the one open issue with the label `whiteboard`. Add the label `status:deferred`, so that automatic intake does not dispatch it. If more than one is open, rely on none of them. The PM closes the wrong one and reports it.

The whiteboard only abstracts. Tasks, scope, acceptance, order and progress stay on their issues, PRs and plans. An entry grants no permission, moves no scope and releases no hold. The architecture model holds the code structure. Link to it; do not copy it.

In a project with a [feature tree](feature-tree.md), confirmed user outcomes and their acceptance belong in the tree. A lasting choice belongs in an active ADR, and current code structure belongs in the architecture model. The PM distills each result into its existing canonical place, checks the readback, then removes the settled entry from the whiteboard. Keep only an active directional reference if someone still needs it to understand the goal. Never keep a second copy of a settled decision or move it to a new history file.

## Roles

Each project has one PM. Only the PM writes the whiteboard. Everybody else reads it and may propose a change.

- The PM role belongs to the project, not to a task. The `PM` field in the whiteboard names the one writer. Every other session is a worker for the whiteboard, also when it leads its own task.
- The project PM coordinates under the [EDD SOP](agentic-development-flow.md). In Direct Development, the session that aligns direction with the owner may hold the PM role for the whiteboard; its separate coding assignment keeps its own scope. When coordinating, the PM assigns product code to a worker.
- The configured project PM executor and native host retain their own actual tools and authorization. A role, an answering session or a whiteboard field does not grant dispatch, merge, release or deployment power. Retired standalone PM CLI/MCP and Bot dispatch adapters do not start new work.
- If the field names nobody, or the named session has ended, the next authorized project lead may take over using the report and readback below. Keep the owner’s decision and open entries; an unknown active session is not proof it ended. The owner can name another PM at any time.
- To take over, post a report first, then change the field and read it back. If two sessions do this at the same time, the earlier report wins and the other session steps back. Keep every hold and every open entry.

## Format

```markdown
PM: <role and session> · Checked: <UTC time> · Last report: <comment URL>

**Goal** <a few short sentences, one on each line>

**Order** <what comes first and what follows, in one line>

**Now** M1, P2

## Open & Disputed v3
- P7 [Open] · [Title](link): <the question>. Settled when: <what would settle it>

## Overall v4
- **M1** [Decided · Owner] G · [Title](link): <one sentence>
- **P2** [Assumed] M1 · [Title](link): <one sentence>. Look again if <condition>.
<Mermaid graph of these entries>

## Expansion: M1 <title> v2
<entries and graph of the part in work>

## Notes v1
- **N1** P2: <text> When: <condition>
```

- The reader is the owner. Write in the language that the owner reads, in plain words, so that a person who did not follow the work understands each entry. The format words stay as shown.
- The goal gives the position of the product in at most eight short lines: whom it serves, for which work, to which effect, and the least that counts as success. A blank line ends it.
- `Overall` shows the product: its main parts, each with the choices and numbers that the owner may want to correct. A list of recent decisions, or entries about the whiteboard itself, does not show where the project goes.
- `Order` gives the sequence of the main work. Dates and progress stay on their issues.
- `Now` is optional. It names the entries of the graph that the current work serves, and nothing else. The Desktop view marks them. Progress stays on the issues.
- An Open entry ends with `Settled when:` and the evidence or the decision that closes it. The Desktop view shows it on the memo, and says so when it is missing.
- `Checked` is the last time that the PM compared the whiteboard with its sources. Each section has its own version, also `Open & Disputed`. A changed section gets a new version.
- An entry has a stable ID, one standing, a parent, a linked title and one sentence. Link to something that does not move: an ADR, an issue, a comment, a PR or a file at a commit. In an issue body, use full `https` links.
- An entry that changes code can name its places in the architecture model on one line under it: ``  Lands in `<node id>`; meets `<node id>`, `<node id>`.`` For a new module, write only ``  Meets `<node id>`.`` Give node ids only. The Desktop view shows these modules on the architecture map.
- When the goal has several parts, keep one entry on `G` for each part in `Overall`, and put the modules in the expansion of the part that they serve. The Desktop view opens with these parts only.
- Everybody reads `Overall`. Only the people and agents on a part read its expansion. When the part is done, distill its result and verify its canonical destination before removing the expansion or any settled entry. Keep necessary unresolved entries and links; do not accumulate finished work in `Overall`.
- Keep at most nine entries in a section. Do not add an entry if nobody would go wrong without it.

| Standing | Meaning | Edge from the parent |
| --- | --- | --- |
| Decided · Owner, or Decided · PM | The named one made this choice. The source says why. | Solid |
| Assumed | A working hypothesis. The entry says what would overturn it. | Dashed |
| Open | Nobody has settled it yet. | None |

The text owns the standing. Draw the graph from the text. If they differ, the text wins and the PM corrects the graph.

### Notes

A note keeps a thought that is not yet part of the direction. The owner asks the PM for it, and the PM writes it. It stands beside the graph, in `Notes`, before `Earlier options` if that section is needed.

- One line: a stable ID, the entry that it is pinned to, the text, and after `When:` the condition that moves it into the graph. The entry and the condition are optional. The text has at most 280 characters and the condition at most 160.
- A note is no decision and no task. Nobody acts on it or relies on it.
- The app checks two kinds of condition on GitHub: `#<n>` closed or merged, and `v<x.y.z>` released. The PM judges every other condition from evidence.
- When the condition is met, the PM moves the thought into the graph as an entry with its own standing, takes the note off and posts one report. If the thought no longer fits, the PM only takes the note off and says why. A note never becomes `[Decided · Owner]` by itself, because the owner named a thought, not a choice.
- An ID never comes back. In the Desktop app, the tool of the PM gives a new note its ID.

## Read

1. Before you start, read the goal, `Overall`, `Open & Disputed` and the expansion of your part. Follow only the links that you need.
2. Name the versions and the Assumed entries that you rely on in your handoff or PR description. Do not post a read receipt.
3. A change notice waits in the mailbox until the current batch of tool calls ends. It never interrupts a running call. Then read the changed section and correct your work.
4. Compare the versions again before you hand in, also when no notice came.

## Propose

A worker that wants a change posts one comment under the whiteboard issue, then sends the PM only its link:

```markdown
**Proposal** · <entry ID, or "new entry">
Seen: <fact, with its source>
Change: <old meaning, and the new one>
Affects: <work that would change or stop>
```

- Another participant may add one piece of evidence or one objection. Do not debate in the thread.
- An idea that the owner gives to a worker counts too. Handle it inside your scope. If it changes the whiteboard, propose it and quote the owner. A quote is evidence for the PM. It grants no permission.
- A stop request from the owner takes effect immediately. Stop the affected work, and tell the project PM if a PR could proceed. Only the existing merge hold stops a merge.
- Continue work that the proposal does not affect.
- Post only proposals, evidence, objections, answers and change reports. Progress stays on its own issue.

## Change and report

The PM may change every entry without asking the owner, including the goal and an earlier decision. The PM does not wait for a reply.

The owner can write the goal on the whiteboard page of the Desktop app. The app posts the report with the old text. Then the PM compares the entries with the new goal, and corrects or proposes what no longer fits.

The Desktop app keeps the board of each project on the machine, and the page and the PM of the app both work on that copy. A change of the owner or the PM is on the copy at once. The app sends it to the issue afterwards, with one report for each change and in their order, and tries again by itself when GitHub does not answer. A report that went out without an answer is the exception: the app looks for it and does not send it a second time. After 5 minutes it asks the owner. An unanswered whole-issue edit is different: the exact submitted body remains pending until GitHub confirms it. It is never automatically resent, even after a restart or changed remote text. The issue stays the place that everybody else reads. If the issue changed before the last read, the app attempts to combine changes to different things: the goal, the order, the work of now, one entry, one note or the free words of a section. If both changed the same thing, the text of the issue stands and the owner takes one of the two versions in the app. A text that must not be public does not go to the issue, and the app shows it to the owner.

GitHub has no conditional edit of an issue, so two computers can write at the same moment, and the later text stands. This is best-effort synchronization, not a lossless shared write protocol. A single delayed original request can still overwrite a later edit; issue edit history is the shared recovery source. Each app therefore watches its change for a day. If a text from before the change goes over it in the moment of the write, the app puts the change back under the same report. If the words from before come back later, for example because a write arrived late or somebody undid the change, the text of the issue stands and the owner chooses. The same holds when two computers write the same words at the same moment. An edit on the GitHub site has no such check: when an app writes at the same moment, the text of that edit is only in the edit history of the issue.

1. Update the governing issue, plan or ADR first if the change touches running work.
2. Read the body again. If it changed since your last read, reconcile it. Then edit it, raise the versions, read it back and check the links and the graph.
3. Answer the proposal. Say accepted, rejected or deferred, and why.
4. Post one report. It can be the same comment as the answer:

```markdown
**Whiteboard change** · <sections and new versions>
Changed: <entry ID> from "<full old text>" to "<full new text>"
Why: <reason, and the link to the evidence>
Decided by: <PM or owner>
Affects: <work, and who was told>
```

5. Send the link to the affected workers only. When the owner next speaks to the PM, give one short summary of the changes that the owner has not seen.

- Put a changed owner decision first in the report. Mark the entry too: `[Decided · PM]`, with "replaces the owner's choice: <old title>" and the link to the report. Keep these words in English: the Desktop view puts the entry on the list of what the owner has to check. Remove this mark when the owner has answered. Never present a PM decision as the owner's. No reply from the owner is not approval.
- The original text and evidence stay in the existing report and source records; never edit or delete a report. When the owner corrects an entry, restore or change it, and correct the affected work. Do not copy the discussion back into the current body just to preserve history.
- Before you reverse an owner decision, open the evidence and check it yourself. If you cannot confirm it, keep the decision and put the doubt in `Open & Disputed`. Do not stop to ask.
- Keep unresolved proposals, objections and pauses in `Open & Disputed` until they have an outcome. Link the proposal, the PM's answer and the hold record.

This freedom covers the whiteboard only. Credentials, deletion that Git cannot restore, releases and production deployments keep their own owner rules.

## Drop, recover and promote

- **Drop:** report the cancelled intent, why it no longer applies, the actual disproving evidence or changed premise, what remains valuable, and the source (issue, PR or commit). Do not claim a user need was disproven merely because its implementation was replaced. Keep one brief ID/reason/source/reconsideration line in `Earlier options` only while it matters to current direction or a genuine condition to revisit it. Otherwise the existing report or cancelled feature record suffices. Never reuse an ID for a different factor.
- **Recover:** follow the original source and compare the old assumptions with new evidence. Choose reuse, change or replacement, and report it. The same entry returns with its old ID.
- **Promote:** if a Decided entry outlives the work, affects more than one module and is costly to reverse, use the normal ADR process. Assumed and Open entries are not candidates.
- **Move to the feature tree or architecture model:** a confirmed user outcome goes to the feature tree, if the project has one; facts about current code structure go to the model through its existing writer. An unsettled hypothesis stays here.
- **Finish:** keep a settled entry until the relevant canonical amendment is merged or otherwise authoritative and read back. Then remove it and report the exact link. If the PM cannot change or verify the destination, keep the entry and name what is missing. Preserve unresolved decisions, holds, work and unknown effects regardless of age. Original discussion remains in existing comments; no permanent archive, duplicated history or automatic deletion of user material.

## Public repositories

The issue and its comments are as public as the repository. Post no private conversation, local path, personal measurement or unreleased plan. If no source can be linked safely, keep the entry off the whiteboard and tell the owner in the session. Text under the owner's account is not proof of an owner decision, because agents use the same account.

## Commands

```bash
gh issue list --label whiteboard --state open --json number,url
gh issue view <n> --json body --jq .body
gh issue comment <n> --body-file <file>
gh issue edit <n> --body-file <file>
```

In repo-harness seats, send a comment URL to the current same-project Worker with `rh mail send`, or report it to the logical project PM with `rh mail send-pm` as [Herdr Dispatch](herdr-notify.md#herdr-dispatch) shows. A worker without GitHub access sends the text to the PM through its report route, and the PM posts it under the worker's name. A runtime without a mailbox relies on the checks before the start and the hand-in.
