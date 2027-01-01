# Project whiteboard

The whiteboard is one short text that shows where a project goes: its goal, main parts, decisions, assumptions and open choices. It keeps accurate automation moving with little owner attention. The PM decides and reports. The owner watches and corrects.

A project can work without a whiteboard. Then use its usual process.

## Three levels

| Level | Holds | Place |
| --- | --- | --- |
| BBS | The chain from an idea to a decision: proposal, evidence, objection, answer | Comments of the whiteboard issue |
| Whiteboard | The goal, and what is not settled or not yet recorded in its final place. One sentence and one link for each entry | Body of the whiteboard issue |
| ADR | Decisions that outlive the work | `docs/adr/` |

The whiteboard issue is the one open issue with the label `whiteboard`. Add the label `status:deferred`, so that automatic intake does not dispatch it. If more than one is open, rely on none of them. The PM closes the wrong one and reports it.

The whiteboard only abstracts. Tasks, scope, acceptance, order and progress stay on their issues, PRs and plans. An entry grants no permission, moves no scope and releases no hold. The architecture model holds the code structure. Link to it; do not copy it.

In a project with a [feature tree](feature-tree.md), the whiteboard leads to it: what the product does for its users ends in the tree, and the reason for a lasting choice ends in an ADR.

## Roles

Each project has one PM. Only the PM writes the whiteboard. Everybody else reads it and may propose a change.

- The PM role belongs to the project, not to a task. The `PM` field in the whiteboard names the one writer. Every other session is a worker for the whiteboard, also when it leads its own task.
- In Batch Development the orchestrator is normally the PM. In Direct Development it is the session that aligns the direction with the owner. In both, the PM coordinates and writes no code: it gives the work to a worker or a lead.
- In the Desktop app, the owner talks with the PM on the whiteboard page. The answering session holds the PM role for the changes that it makes: it names `PM chat (rh app)` in the field, and the rules below apply to it. There the PM also coordinates the work: it writes issues, and it dispatches, reviews and merges through the commands of rh. It writes no code, and it cannot release or deploy.
- If the field names nobody, or the named session has ended, the next lead or orchestrator that needs a change takes over. Do not stop to ask the owner. The owner can name another PM at any time.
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
- Everybody reads `Overall`. Only the people and agents on a part read its expansion. Remove the expansion when the part is done and keep its result in `Overall`, until the feature tree or an ADR has it.
- Keep at most nine entries in a section. Do not add an entry if nobody would go wrong without it.

| Standing | Meaning | Edge from the parent |
| --- | --- | --- |
| Decided · Owner, or Decided · PM | The named one made this choice. The source says why. | Solid |
| Assumed | A working hypothesis. The entry says what would overturn it. | Dashed |
| Open | Nobody has settled it yet. | None |

The text owns the standing. Draw the graph from the text. If they differ, the text wins and the PM corrects the graph.

### Notes

A note keeps a thought that is not yet part of the direction. The owner asks the PM for it, and the PM writes it. It stands beside the graph, in `Notes`, before `Earlier options`.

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
- A stop request from the owner takes effect immediately. Stop the affected work, and tell the coordinator if a PR could proceed. Only the existing merge hold stops a merge.
- Continue work that the proposal does not affect.
- Post only proposals, evidence, objections, answers and change reports. Progress stays on its own issue.

## Change and report

The PM may change every entry without asking the owner, including the goal and an earlier decision. The PM does not wait for a reply.

The owner can write the goal on the whiteboard page of the Desktop app. The app posts the report with the old text. Then the PM compares the entries with the new goal, and corrects or proposes what no longer fits.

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
- The old text in the report is the only way back, so never edit or delete a report. When the owner corrects an entry, restore or change it, and correct the affected work.
- Before you reverse an owner decision, open the evidence and check it yourself. If you cannot confirm it, keep the decision and put the doubt in `Open & Disputed`. Do not stop to ask.
- Keep unresolved proposals, objections and pauses in `Open & Disputed` until they have an outcome. Link the proposal, the PM's answer and the hold record.

This freedom covers the whiteboard only. Credentials, deletion that Git cannot restore, releases and production deployments keep their own owner rules.

## Drop, recover and promote

- **Drop:** post a report that also says what failed, what was still good and what would justify another look. Keep one line under `Earlier options`: ID, name, the reason, when to look again and the link to the report. Never give an old ID to a different factor.
- **Recover:** compare the old assumptions with the new evidence. Choose reuse, change or replacement, and report it. The entry returns with its old ID.
- **Promote:** a Decided entry is a candidate for an ADR. Promote it when it outlives the work, affects more than one module and is costly to reverse. Use the normal ADR process. Then keep only the link. Assumed and Open entries are not candidates.
- **Move to the feature tree:** a Decided entry about what the product does for its users goes to the tree, if the project has one. Keep the entry until the tree change is merged. Then remove it and report the link. A PM session that cannot change the repository keeps the entry and names the feature in its report.

## Public repositories

The issue and its comments are as public as the repository. Post no private conversation, local path, personal measurement or unreleased plan. If no source can be linked safely, keep the entry off the whiteboard and tell the owner in the session. Text under the owner's account is not proof of an owner decision, because agents use the same account.

## Commands

```bash
gh issue list --label whiteboard --state open --json number,url
gh issue view <n> --json body --jq .body
gh issue comment <n> --body-file <file>
gh issue edit <n> --body-file <file>
```

In repo-harness seats, wake the PM or a worker with `rh mail send` as [Herdr Dispatch](herdr-notify.md#herdr-dispatch) shows, and put only the comment URL in the body. A worker without GitHub access sends the text to the PM through its report route, and the PM posts it under the worker's name. A runtime without a mailbox relies on the checks before the start and the hand-in.
