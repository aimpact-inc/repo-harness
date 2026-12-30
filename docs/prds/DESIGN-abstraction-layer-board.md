# Abstraction layer: first board

> **Draft for review, not in force.** Companion of the [abstraction layer PRD](20261230-1730-abstraction-layer.prd.md). An agent must not follow this file as a rule.
>
> Text for the body of the board issue. The owner has not checked it. Solid lines show what the PRD's decision record marks as Decided.

**Abstract only:** read details in the source. In this first version, the source of each pin is its row in the [decision record](20261230-1730-abstraction-layer.prd.md#decision-record).

## Overall v1

**Goal:** align the goal of a person and an agent runtime, and correct course in time, with the least human attention and the highest efficiency.

**What it is:** the project's shared memory for its architecture and plan.

**Order:** try it in repo-harness, then extract a plugin. In the long term, make it a building block for open-source agent harnesses.

```mermaid
flowchart TD
  G(["Goal"])
  G --> M1["M1 Contract"]
  G --> M2["M2 Communication"]
  G --> M3["M3 View"]
  M2 -.-> P13["P13 Messages use the mailbox"]
  P12["P12 ArchCtx: merge or keep apart"]
```

- **M1:** how to write the board, who writes, when to read. See the expansion below.
- **M2:** an agent learns of a new version, before its next tool call when it is busy. See [W1](DESIGN-abstraction-layer-work-items.md).
- **M3:** draw the board with the whiteboard component that rh has. Display only. See [W2](DESIGN-abstraction-layer-work-items.md).
- **P12:** no direction yet. The agents suggest two components joined by links.
- **P13:** not confirmed. Comments for all, mailbox between PM and worker, Herdr to watch and type. Look again if the mailbox is too slow.

## Expansion: M1 Contract v1

```mermaid
flowchart LR
  M1(["M1 Contract"])
  M1 --> P1["P1 Works on any runtime"]
  M1 --> P2["P2 All may propose, only the PM writes"]
  M1 --> P3["P3 Text plus Mermaid"]
  M1 --> P4["P4 Factors enter and leave"]
  P2 --> P6["P6 Read first, read again on change"]
  P3 --> P11["P11 Two levels"]
  P4 -.-> P5["P5 Three memory levels, then ADR"]
  P2 -.-> P8["P8 What the PM may write alone"]
```

- **P1:** the contract holds nothing that only one runtime has. Look again if a runtime needs its own wording.
- **P2:** workers read and propose; the PM talks to the person and then writes. Look again if proposals pile up.
- **P3:** agents read the text, people see the graph, and each fact stands in one place. Look again if the automatic layout makes people lose things.
- **P4:** keep adding and removing; a dropped factor can return. Look again if the graph only grows.
- **P5:** not confirmed. The board on every read, comments on demand, ADRs for good. Look again if something needed is on no level.
- **P6:** read once before your own part, and again on a change. Look again if work arrives on an old version.
- **P8:** not confirmed. The PM writes facts, dashed lines and loose pins alone, and asks before the goal, solid lines and main parts. Look again after one wrong write.
- **P11:** everybody reads the overall view; only the workers on a part read its expansion. Look again if they keep needing other expansions.

Dropped pins: the [archive](DESIGN-abstraction-layer-archive.md).
