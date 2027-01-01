/** A direction board in the format of the whiteboard rules, with every standing. The text is made up. */
export const BOARD_TEXT = `# Project direction

PM: Session "Lead" · Checked: 2026-12-30T00:00Z · Last report: https://example.com/report

**Goal** Let one person steer many agents with little attention. [Source](https://example.com/goal)

**Order** The view first, then the plugin.

## Open & Disputed v2

- P9 [Open] · [Second board](https://example.com/p9): Does a large project need two? One full board would settle it.
- P7 waits for a measurement. See [the thread](https://example.com/thread).

## Overall v3

- **M1** [Decided · Owner] G · [Contract](https://example.com/m1): Define how people write, read and challenge the board.
- **M2** [Decided · Owner] G · [Communication](https://example.com/m2): A busy agent reads its mail after the current tools.
- **M3** [Decided · Owner] G · [View](https://example.com/m3): Show the board for reading only.
- **P1** [Decided · PM] G · [Portability](https://example.com/p1): Keep the contract usable across runtimes.
- **P13** [Decided · Owner] M2 · [Delivery route](https://example.com/p13): The mailbox queues notices.
  Lands in \`capability.core.operator\`; meets \`capability.core.board\`.
- **P14** [Assumed] M2 · [Manual trial](https://example.com/p14): The contract can be tested without live push.
  Meets \`capability.core.board\`, \`capability.gone\`.
- **P7** [Open] M2 · [Retry limit](https://example.com/p7): How often a notice is sent again.

\`\`\`mermaid
flowchart TD
  G(["Goal"])
  G --> M1["M1 Contract"]
  G --> M2["M2 Communication"]
  G --> M3["M3 View"]
  G --> P1["P1 Portability"]
  M2 --> P13["P13 Delivery route"]
  M2 -.-> P14["P14 Manual trial"]
  P7["P7 Retry limit"]
  P9["P9 Second board"]
\`\`\`

## Expansion: M1 Contract v2

- **P2** [Decided · Owner] M1 · [One writer](https://example.com/p2): Only the PM writes.
  Workers read and ask the PM.
- **P8** [Decided · Owner] P2 · [PM discretion](https://example.com/p8): The PM may change the board without asking, then reports.
- **P4** [Decided · Owner] M1 · [Recovery](https://example.com/p4): Keep dropped factors and their reasons.

\`\`\`mermaid
flowchart LR
  M1(["Contract"])
  M1 --> P2["P2 One writer"]
  P2 --> P8["P8 PM discretion"]
  M1 --> P4["P4 Recovery"]
\`\`\`

## Earlier options

- **P5** Vector search: one project does not need it. Look again if a search fails. [History](https://example.com/history)
`;

/** The same board with work in P8, a choice of the owner that the PM replaced, and an open entry that says what settles it. */
export const STEERED_TEXT = [
  ["## Open & Disputed v2", "**Now** P8\n\n## Open & Disputed v2"],
  ["One full board would settle it.", "Settled when: one board is full."],
  ["- **P8** [Decided · Owner]", "- **P8** [Decided · PM]"],
  ["then reports.", "then reports; replaces the owner's choice: Ask first."],
].reduce((text, [from, to]) => text.replace(from!, to!), BOARD_TEXT);

/** The same board with the work and the replaced choice in M2, on the other side of the goal than the deep branch of M1. */
export const AWAY_TEXT = [
  ["## Open & Disputed v2", "**Now** P14\n\n## Open & Disputed v2"],
  ["- **P13** [Decided · Owner]", "- **P13** [Decided · PM]"],
  ["queues notices.", "queues notices; replaces the owner's choice: Send at once."],
].reduce((text, [from, to]) => text.replace(from!, to!), BOARD_TEXT);
