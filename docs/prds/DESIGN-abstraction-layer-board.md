# Project direction for the abstraction layer

> **Draft example. No instructions here are in force.** The original decision record and the owner clarifications in revision 3 supply the owner choices. P14 and the revised format are proposals.

**[Goal](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L48)** Keep a person and agents aligned and correct course with little owner attention.

**[Order](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L71)** Try the contract on itself in rh. Consider a plugin only after the trial works.

## Open & Disputed

- Owner choices · [P8 PM discretion](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L50) · [P12 ArchCtx](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L85) · [P13 Delivery route](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L52)
- Delivery gap · [M2 timing requirement](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L73) and [the proposed W1 timing](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L11-L18) differ. No live timing proof.
- No active trial. In use, link unresolved proposals and direction-related holds here.

## Overall v3

- **M1** [Decided] G · [Contract](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L72) — Define how participants write, read and challenge the board.
- **M2** [Decided] G · [Communication](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L73) — A busy agent should receive notice before its next tool call. Delivery remains unverified.
- **M3** [Decided] G · [View](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L74) — Use the existing rh whiteboard component when a view is built.
- **P1** [Decided] G · [Portability](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L75) — Keep the contract usable across runtimes.
- **P6** [Decided] G · [Read on change](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L82) — Read before your part starts and again when direction changes.
- **P12** [Open] G · [ArchCtx](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L85) — Should project intent and code structure share a model?
- **P13** [Open] M2 · [Delivery route](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L52) — P15 settles proposals. How should notice of a change reach a busy worker?
- **P14** [Assumed] M2 · [Manual trial](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L168) — The contract can be tested without live push. Revisit if a missed change invalidates a result.

```mermaid
flowchart TD
  G(["Goal"])
  G --> M1["M1 Contract"]
  G --> M2["M2 Communication"]
  G --> M3["M3 View"]
  G --> P1["P1 Portability"]
  G --> P6["P6 Read on change"]
  P12["P12 ArchCtx"]
  P13["P13 Delivery route"]
  M2 -.-> P14["P14 Manual trial"]
```

## Expansion · M1 Contract v3

- **P2** [Decided] M1 · [One writer](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L33) — Each project has one PM, and only the PM writes. Workers read and ask the PM, who discusses the change with the owner first.
- **P2a** [Decided] P2 · [Direct answers](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L77) — A worker the owner addresses answers directly.
- **P2b** [Decided] P2 · [Direct input](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L34) — An idea counts from the owner directly or through the PM. It reaches the board only through the PM.
- **P3** [Decided] M1 · [Text and Mermaid](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L79) — Keep a text board with Mermaid views.
- **P4** [Decided] M1 · [Recovery](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L80) — Keep dropped factors, reasons and assumptions available for another look.
- **P5** [Decided] P4 · [Memory levels](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L35) — The thread keeps the chain to a decision, the board keeps current facts and ADRs keep lasting decisions. A Decided entry is an ADR candidate.
- **P8** [Open] P2 · [PM discretion](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L50) — Which changes may the PM make without asking the owner?
- **P15** [Decided] P2 · [Proposal route](https://github.com/aimpact-inc/repo-harness/blob/6d6280393d14c9e5e3d1f525fd852773799f88f4/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L36) — Post the proposal where everyone can read it. The mailbox sends the PM its link. The thread keeps the chain to the decision, and the board shows the result.
- **P11** [Decided] M1 · [Two levels](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L84) — Everyone reads the overview. Readers expand the part they work on.

```mermaid
flowchart LR
  M1(["Contract"])
  M1 --> P2["P2 One writer"]
  P2 --> P2a["P2a Direct answers"]
  P2 --> P2b["P2b Direct input"]
  P2 --> P15["P15 Proposal route"]
  M1 --> P3["P3 Text and Mermaid"]
  M1 --> P4["P4 Recovery"]
  P4 --> P5["P5 Memory levels"]
  P8["P8 PM discretion"]
  M1 --> P11["P11 Two levels"]
```

## Earlier options

[Revision history and reconsideration conditions](https://github.com/aimpact-inc/repo-harness/blob/archive/abstraction-layer-prd/docs/prds/DESIGN-abstraction-layer-archive.md)

[First board](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-board.md) · [Original dropped factors](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-archive.md?plain=1#L5-L9) · [Original work proposals](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md)
