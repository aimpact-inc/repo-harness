# PRD: Abstraction layer, a shared project whiteboard for a person and any agent runtime

> **Slug**: abstraction-layer
> **Created**: 2026-12-30
> **Baseline**: `main` `a4218851`
> **Tier**: compact
> **Standing**: draft for review. Nothing in this PRD or its five companion files is in force. An agent must not follow them as rules.

These marks show the standing of a claim. A passage without a mark is Proposed.

- **[Decided]**: the owner said it on 2026-12-30.
- **[Proposed]**: the drafting agents suggest it. The owner has not confirmed it.
- **[Unverified]**: an inference, an estimate or a static reading. Nobody ran it.
- **Open**: the owner was asked and has not answered.

Terms of rh: a **seat** is an agent session with a role. The **orchestrator** seat dispatches work and edits no files. The **Supervisor** is the local daemon that owns the seat **mailbox**. **Herdr** is the terminal tool that shows the seats; `hc send` types a message into a pane. **BBS** is a read-only status page in rh; here the word means a shared comment thread. **issue-flow** is the rh skill for batch work.

| Companion file | Holds |
| --- | --- |
| [Board](DESIGN-abstraction-layer-board.md) | The first board. Its subject is this layer itself. |
| [Rules](DESIGN-abstraction-layer-rules.md) | The portable contract: format, roles, actions, records. It names no product. |
| [rh adapter](DESIGN-abstraction-layer-rh-adapter.md) | The commands that apply the rules in repo-harness (rh). |
| [Archive](DESIGN-abstraction-layer-archive.md) | The index of dropped factors. |
| [Work items](DESIGN-abstraction-layer-work-items.md) | Six pieces of work: four to build or change, and two to remove. |

## AI Quick-Read Card

- **Problem:** a person steers several agents through long chats, issues and ADRs. No single short text says where the project goes and what is still open.
- **Proposal:** one text with Mermaid graphs, stored in a GitHub issue. One PM agent writes it. Workers read it, confirm the version and propose changes.
- **Users:** the owner of a repository, and the agents that work in it on any runtime.
- **P0 surface:** the board text and the rules. No program is needed to start.
- **Core metric:** owner attention, at most 10 minutes a day on average during the trial [Proposed].
- **Hard constraint:** the board holds abstractions and links only. Details stay in their source [Decided].
- **Key risk:** the rules cost more attention and context than they save.
- **Unknowns:** no real Claude Code seat, Pi seat, mailbox or Supervisor has run this.
- **Next step:** review this PRD. Then the owner decides on the trial.

## Problem

Products start as a vague idea. The owner adds and removes factors until the shape is right, as with clay. A signal that changes the direction can come from the person or from an agent, and both must then agree. [Decided]

rh has a place for each settled thing: `docs/spec.md`, ADRs, issues, PRs and the architecture model. It has no place for a factor that is not settled, and no index of what was dropped. When #4603 removed a feature (Shadow Advisory), the reason stayed only in issue #4602. [Unverified: static reading]

A change of direction also arrives late. When a Pi or Claude Code seat is busy, the mailbox waits for the end of the turn (`src/pi/extension.ts`, `src/cli/hook/route-registry.ts`). [Unverified: static reading]

### Goal

Align the goal of a person and an agent runtime, and correct course in time, with the least human attention and the highest efficiency. [Decided]

### Feasibility boundary

- **Checked:** both graphs of the board render with Mermaid 12.4.1. Agents with no background tried the Chinese working text against a stand-in for `gh`. They refused a task that contradicts the board, dropped a factor and dug it out again. Later wording changes and this English text had no such test.
- **[Unverified]:** everything that needs a live seat, the mailbox, the Supervisor or the GitHub API.

## Users

- **The owner** needs to see the direction at a glance, decide only what a person must decide, and find old reasons later.
- **The PM agent** needs one place to write and clear limits on what it may write alone.
- **A worker agent** needs the few factors that limit its task, and notice when they change.
- **Later:** developers of other open-source agent harnesses. The owner wants the layer to become shared infrastructure for them. [Decided]

## Decision record

The board pins link here. "Missing" means that the owner has not given the reason or the assumption. The PM asks for it; nobody guesses it.

| Id | Statement | Standing | Reason and assumption |
| --- | --- | --- | --- |
| Premise | The layer only abstracts. A reader follows its index to the source; details are not copied in. | Decided | It keeps human attention and agent context low. Assumption: missing. |
| Reading | Read as in a library: shelf, title, index, chapter, text. Stop when a level is enough. | Decided | Same as above. The mapping to five levels is Proposed. |
| Place | By function it is part of an agent's memory layer, but only for the project's architecture and plan. | Decided | Missing. "It belongs to the project, not to one agent" is Proposed. |
| Order | Try it inside rh first, on this layer itself. Extract a plugin only after the trial works. | Decided | Missing. |
| M1 | A contract is a third part beside communication and UI. | Decided, on the agents' suggestion | Missing. |
| M2 | A busy agent gets the notice before its next tool call. | Decided | Assumes that late delivery is harmless if the agent reads it at that point. |
| M3 | The view uses the whiteboard component that rh already has. | Decided | The UI library already draws a whiteboard. |
| P1 | The contract is generic. It works for any agent runtime, not only rh. | Decided | Missing. |
| P2 | One PM agent talks to the user and writes. Workers have two states: read and propose. | Decided | Person and agents must align before a change. Assumption: missing. |
| P2a | The PM talks to the user by default. A worker that the user names answers itself. | Decided | Missing. |
| P2b | A new idea reaches a worker through the PM or straight from the user. Both routes count. | Decided | Missing. |
| P3 | The base is text plus Mermaid blocks. | Decided | No over-engineering. Assumes that a whiteboard plus a text that agents read is enough. |
| P4 | Factors enter, leave and can come back. Dropped ones go to an archive with their reasons and assumptions. | Decided | Circumstances change. Old work can then be judged for reuse, rewrite or another approach. |
| P5 | Three memory levels: board (every read), comments (on demand), ADRs (lasting). No vector search. | **Open**, Proposed | The owner decided the base: long-term decisions go to ADRs, and short-term ones stay in a middle layer until they settle. A larger memory design looks unnecessary for one project. |
| P6 | A worker reads before it starts its own part, and must read again on a change. | Decided | Missing. The version check before hand-in is Proposed. |
| P8 | The PM writes facts, dashed lines and loose pins alone. It asks before it changes the goal, a solid line or a main part. | **Open**, Proposed | Too loose decides for the person. Too tight asks about everything. |
| P11 | Two levels: one overall tree, and an expansion of the part in work. | Decided | Missing. |
| P12 | ArchCtx: merge it in, or keep two components? | **Open**, separate Proposed | The owner finds ArchCtx too narrow for this purpose. See [Fit](#fit-with-existing-documents-and-archctx). |
| P13 | Messages: Herdr, or the BBS and the mailbox? | **Open**, see [Message routes](#message-routes) | A Herdr message keeps no text and gives no receipt. |
| Docs | The board, ADRs and other documents need clearly separate jobs. | Decided | The split below is Proposed. |
| Issue | The board lives in the body of one GitHub issue, with fixed comments. | Proposed | The rh orchestrator may edit issues but not files. The owner decided only "inside rh". |

## Design

The rules file is the one source for formats and duties. This section gives the shape and the reasons.

### Levels

- **Overall view:** the goal, the order of work and the main parts. Everybody reads it. It changes slowly.
- **Expansion:** the open factors of one part in work. Only its workers read it. It folds away when the part is done.
- **Lines carry the standing:** solid is decided by the person, dashed is a working assumption that the person has not confirmed, no line has no direction yet. [Proposed]
- **Limits:** at most 9 pins in a graph. The number is a starting guess. [Proposed]

A pin is one sentence, at most one condition for a second look, and one link. The test for a pin: without it, would somebody build in the wrong direction? [Proposed]

### Roles and actions

In batch work the rh orchestrator is the PM, so no new role is needed there. [Proposed]

Five actions carry everything: read the board, propose, announce a version, acknowledge, answer a proposal. Four came first. Tests added the fifth, because a worker that stopped could not know when to go on. [Proposed]

### Records and archive

The PM writes three lines when a line goes solid: what was chosen and not chosen, the reason, and the assumptions. A drop adds what failed, what was fine, and what would justify a second look. The link must survive branch deletion: a commit, a PR or an ADR. The archive is only an index. [Proposed form of a Decided need]

### Message routes

| Need | Route | Standing |
| --- | --- | --- |
| Everybody must be able to see it | Comment under the board issue | Proposed |
| PM to one worker, or worker to PM | rh mailbox: it keeps the text and a receipt | Proposed |
| See a worker's chat, let the person type | Herdr | Proposed |
| Wake an idle seat | The route that the mailbox already chooses. This layer adds none. | Proposed |
| Notice while the agent is busy | Pi `steer`; Claude Code `PostToolBatch` hook | Decided need, Proposed means, Unverified |

- A notice cannot interrupt a tool call that already runs. So the worker checks the version again before it hands in.
- The mailbox PRD (`20261219-2200-seat-mailbox-supervisor.prd.md`) counts only text typed in the orchestrator's pane as the owner's own words. P2b changes that: the owner may also speak to a worker. So a worker's copy of those words stays a dashed line until the PM checks it with the owner.
- The same PRD ("Rejected options") rejected GitHub issues as the BBS. This proposal uses them again, so its four reasons need an answer:

| Reason then | Now |
| --- | --- |
| A comment in a public repository cannot be an owner instruction. | Only the person's own words in a session count. The issue is locked for outsiders. |
| Each seat needs wider GitHub write permission. | The trial workers already open PRs. Other seats need a separate look. |
| No delivery state or read cursor. | The mailbox would carry the notice [Unverified]. The PM writes its read position in a comment. |
| API quota and noise. | **Not solved.** The lean development PRD counts 105 of 183 recent comments as protocol records. The trial counts comments. |

### Portable part and adapters

- **Portable:** the board format and the rules.
- **rh only:** the commands, labels, mailbox, Desktop view and ADR workflow.
- **Runtime only:** the few lines that insert a notice into a running session.
- **Plugin, later:** contract, communication layer and UI layer. The owner named the last two and asked about a JSON interface. JSON fits the messages; the board stays text. No schema exists yet. [Proposed]

## Fit with existing documents and ArchCtx

Each document answers one question. Only the board is new. [Proposed]

| Document | The one question | Does not hold |
| --- | --- | --- |
| Board | Where do we go, and what is still open? | Progress, details, code structure |
| Archive | What did we drop, and where is the reason? | The full reason |
| `docs/spec.md` | For whom is the product, and what does it do? | Implementation, plans |
| PRD | What does this batch deliver? It ends when the parent issue closes. | Lasting rules |
| ADR | Which lasting, cross-module, costly decision is in force, and why? | Progress, transitions |
| Architecture model (ArchCtx) | Which parts does the code have now? | Intent, open factors |
| Issue and PR | What is this task, and how is it proven? | Lasting rules |

- **ADR promotion:** a decision that outlives the work, affects more than one module and is costly to reverse becomes an ADR. The person already decided it when the line went solid, so the PM does not ask again.
- **ArchCtx stays separate.** It derives facts from code, and a program can check them. The board holds intent, and only a person can confirm it. A part with code links to its module page.
- **Mermaid:** `document-generation.md` forbids hand-written architecture diagrams. The board graph shows decisions, not code structure. The reviewer should check this reading.
- **Lean development PRD:** Direct Development makes one session the lead that edits code. The PM role above comes from Batch Development. How one session acts as PM and writer is not designed. [Open]

## Module Behaviors (P0)

### Board and rules

- **Normal path:** a worker reads, acknowledges the version, works, checks the version and hands in.
- **Failure path 1, contradiction:** a task contradicts the goal, a solid line or an ADR. The worker pauses that part and proposes.
- **Failure path 2, stale version:** the version moved before hand-in. The worker reads again and corrects or parks the work.
- **States:** no board: work as today. Loose pins: explore. Solid lines: split the work.
- **Dependencies:** GitHub issues only. The mailbox makes notices faster; it is not required.

### Build and remove

The [work items](DESIGN-abstraction-layer-work-items.md) hold scope and acceptance.

| Item | Purpose | Waits for the trial? |
| --- | --- | --- |
| W1 Mid-turn notice | A busy Pi or Claude Code seat learns of new mail. | No, it is trial work. |
| W2 Whiteboard view | rh Desktop draws the board, read-only. | No, it is trial work. |
| W3 Document roles | Put the split above into the reference documents. | No |
| W4 Worker chat | Desktop shows text that the person typed mid-turn, and opens the worker's pane. | No |
| W5 Remove strategy reflection | No use was found, and the board is meant to hold the same facts. | No, after a check for use |
| W6 Remove three `rh arch` commands | No use was found. Not related to the board. | No, after a check for use |

If the trial passes, four overlaps are the next candidates to remove: `decision-trail`, the PRD steps that the board replaces, the direction check in the retrospective of a batch, and one of the two "stop and ask" formats. Together they are about 800 lines. If the trial fails, they stay. [Proposed, Unverified]

## Data Model

There is no database, service or protocol. The board text is the only source of the current state. Comments are the record. A view may store positions on the local machine, and nothing else.

## Trial and Success Criteria

The subject is this layer. At most 10 working days. A Claude Code worker builds W1, a Pi worker builds W2, and a Pi session outside rh reviews the rules. The PM then writes the second version of the rules from their proposals. The trial can start before W1 and W2 exist. [Proposed]

All numbers are starting guesses without evidence. The owner may change them before the start.

| Metric | Target | Measurement | Fails when |
| --- | ---: | --- | --- |
| Owner time | 10 min a day on average | One question at the end of each day | Above 10 |
| PM writes that the owner reverts | 2 or fewer | Version comments | 3 or more |
| Drift found first by an agent | At least half | Drift comments with the commit | Below half; no result with fewer than 4 cases |
| Direction change reaches both workers | 10 min, after W1 | Decision to both acknowledgements | Above 10 min |
| Direct changes that the PM never heard of | 0 | Chats against acknowledgements | 2 or more; 1 needs a stated cause |
| Portability | No rule change needed | The Pi session outside rh | A rule must name a runtime |
| Digging out one dropped factor | Reason, assumptions and state found | A new session with links only | Any of the three is missing |

**Stop early** if the owner does not open the graph for 3 working days in a row, or if 2 of the last 5 daily pin checks are wrong. Then drop the graph. Keep only ADRs and proposals.

**What the trial cannot show:** how much it saves against today. A baseline without the board is not possible when the board is the subject. One owner and a few days support a decision to go on or stop. They prove nothing in general.

## Acceptance Scenarios

1. **Change during work.** Given two workers on board version M1 v1, when the owner changes one of their pins, then both post an acknowledgement with v2 and what they change. Evidence: comments.
2. **Dig out old work.** Given an archived factor, when its condition occurs, then a new session finds the reason, the assumptions and the last state through links only. Evidence: its comment to the PM.
3. **Negative.** Given a task that contradicts a solid line, when a worker receives it, then the worker must not commit that part before the person confirms. Evidence: git history against the proposal.
4. **Negative.** Given a comment from another account, when it asks for a change of direction, then the PM must not treat it as the owner's decision. Evidence: version comments.

## Non-goals

- A canvas, editor, server, database or new protocol.
- A second task list. Progress stays in issues.
- A model that scores alignment.
- A drawing of the whole codebase. The architecture model does that.
- A separate discussion board for workers. Reconsider after three cases with three or more rounds.
- The plugin itself, and support for Codex mid-turn notices.

## Performance Targets

| Target | Number | Measurement | Fails when |
| --- | ---: | --- | --- |
| Hook time of W1 for each tool batch | p95 300 ms [Proposed] | 100 empty runs on a real machine | Above 300 ms: ship only the Pi part |
| Graph size | 9 pins | Count | Above 9: merge or drop |

## Risks and Known Unknowns

| Item | Impact | How to resolve | Owner |
| --- | --- | --- | --- |
| The PM is the only writer | Proposals queue. The work waits. | Trial: age of unanswered proposals | PM |
| The board is wrong, and people trust it | Wrong decisions | One pin check a day | Owner |
| The rules are long | Agents skip them, and context grows | Trial: rules that nobody used. Proposed: each new rule removes one from issue-flow | PM |
| Comments get noisy | The record is hard to read | Trial: count comments | PM |
| Everything is public | Early ideas and daily minutes are visible | Owner reads the text before it is posted | Owner |
| [UNKNOWN] Notice timing | A notice may come too late | Run W1 once on each runtime | W1 worker |
| [UNKNOWN] Mermaid in the GitHub phone app | The graph may not show | Open it once | Owner |
| [ASSUMED] One text serves all runtimes | P1 fails | Pi session outside rh | Trial |
| [ASSUMED] No one uses W5 and W6 code | Removal breaks a user | The check in each work item | Owner |

## Adjacent Patterns

An earlier session read these from their public pages. Nobody installed them. [Unverified]

| Component | What it does | Verdict |
| --- | --- | --- |
| deciduous | Graph of goals, options, decisions and dropped paths | Closest to the middle layer. Port the idea: the search found no way to steer a running agent from it. |
| Agora, Whiteboard, Pathlight | Architecture canvas shared with agents | Do not adopt now. They focus on code or PR review, not on open factors. |
| ArchiCode, GitHub Copilot canvases | Shared canvas inside their own product | Do not adopt. They tie the layer to one harness. |
| `byok-rust` ADR-0022 | Chief, specialists and a BBS | Port: the PM talks, others report, with a read position. |
| Antigravity Swarm | Shared board for agents | Port one thing: everybody can see a proposal. |
| Alma memory | Loaded files, daily notes, vector search, archives | Port the limits and "record who said it". Skip vector search. |
| Obsidian wiki links | Links between notes | Do not adopt. A link carries no standing. Plain Markdown links work everywhere. |
| rh strategy reflection | A goal and assumption file for one agent | Replace (W5). |

Research on such graphs is thin. ParallelPilot (arXiv 2609.33113, 16 people) reports faster completion with a task graph. Vibe-GUIDE (arXiv 2609.23859, 16 people) reports no real gain in understanding from a live graph, and most steering still went through chat. So the text is the product, and the graph is only a view.

## Developer Handoff

This PR changes no rule and no code. After review:

1. The owner answers P5, P8, P12 and P13, and decides on the trial.
2. Open the board issue and the work items that the owner approves.
3. Change `AGENTS.md`, ADR-0008 and the reference documents only in those work items.
4. When the trial ends, move what holds into an ADR or the reference documents. Point the board's links at a fixed commit of this PRD, then remove it and its companions.
