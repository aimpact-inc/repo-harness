# Optional product requirements draft

Create a PRD only when the user requests one or a design exploration needs a
working artifact. A PRD is temporary intake material, never a second
authority, dispatch prerequisite or approval gate. The Whiteboard holds
unsettled direction and owner decisions; the Feature Tree holds settled
user behavior; the parent Issue Brief defines execution scope. For projects
without a tree, use the existing product contract rather than invent one.

- Read the current owner goal and actual issue scope. Identify the user outcome,
  why it matters, possible alternatives, non-goals and first evidence that
  could challenge the idea. Use experiments to settle technical questions;
  ask only for material product or preference choices that evidence cannot settle.
- Name sources, distinguish facts from unknowns, and cite actual code or
  observed behavior. Do not invent competitor capabilities, measurements or
  platform limits. Capture useful design precedents without repeating a
  research report.
- Draft concise requirements using the repository's existing format if useful,
  or `rh docs path prd.template` for an explicitly requested document. A
  frontend exploration can use `rh docs show ux-feature-guard` and an optional
  design preview; no Guard Card or mandatory DESIGN file. Use the current
  documentation language and relevant existing scenario IDs; state observable
  acceptance and actual non-goals in the Issue Brief or Feature Tree.
- Record agreed direction in the Whiteboard and current implementation scope
  in the issue; the PM moves settled behavior to its canonical tree. Do not
  rewrite active scope or declare acceptance from a draft.
- If the user requested a file, save it at the chosen path and share the link.
  After its decisions and evidence have been distilled and active consumers
  no longer need it, retire the draft. Git history keeps the reference.
