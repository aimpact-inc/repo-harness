# UX behavior and validation

Use this guidance when creating or changing user-visible behavior. The current
Work Intent controls scope: internal optimization preserves the active contract;
an authorized redesign or rebuild replaces it. Do not create a second product
authority or a mandatory design document.

## Sources and verification

- The Whiteboard holds unsettled direction and the actual owner decision. The
  Feature Tree holds settled user behavior; the Issue Brief bounds the current
  implementation and acceptance work. A project without a tree uses its actual
  existing product contract and Issue Brief.
- Trace the real UI entrypoint, state or request path, existing components and
  authoritative datum. Use the existing component/authority or explain why
  current intent requires replacement. Do not infer product rules from old code.
- If genuine taste or product tradeoffs need the owner's choice, use
  `rh docs show design-options`. Capture the decision in the Whiteboard or Issue
  Brief. A PRD or design brief is optional discussion material when requested;
  it does not own a parallel behavior contract or block implementation.
- Use the relevant existing Feature Tree scenarios, or concrete observable
  outcomes in the Issue Brief for Greenfield. Carry existing IDs into evidence
  when available. Check negative or failure paths when the user result can differ.
- A real conflict about material product direction goes to the owner. Continue
  independent work; a missing artifact or label does not block authorized work.

Instruction and payload are never interchangeable. For example, in “add XXX to
memory”, “add to memory” is the requested action and `XXX` is the payload. Storing
the carrier sentence changes the behavior. Ask only when the actual requested
payload cannot be determined.

## Product boundaries

- Do not change gameplay, workflow, scoring, permissions, persistence meaning,
  or other product rules unless the user or product authority explicitly changes
  them.
- Do not create a component when an existing component owns the same UI
  responsibility. Do not copy domain logic when an existing function or module
  owns it. Extend or replace the existing authority as the current intent requires.
- Do not keep old and new semantics alive through dual reads/writes, aliases,
  shadow parsers, heuristic translation, or best-effort compatibility.
- When an authoritative value is missing, malformed, unauthenticated, or
  unavailable, surface the failure. Do not synthesize product meaning from local
  regexes, defaults, or a second parser. Show honest partial state when it is useful.
- Runtime runner degradation is allowed only on the same task contract and must
  be visible. It is not permission to change the feature's semantics.
- Do not silently catch an error to make the UI look successful. If a trace is
  intentionally suppressed, preserve the original message and next action.

## Visual controls

- Let the interface speak (用 UI 说话). A control shows its icon, name and state.
- Omit help sentences under row, section and dialog titles. Omit page
  introductions, disclaimers and explanations of the on and off states.
- Add a confirmation step only if the user asks for it.
- Hide IDs, paths, versions, revisions, hashes and raw error codes that the
  user cannot act on. Omit the “Technical details” disclosure.
- Use grouping, alternating light and dark areas, icons and avatars to show meaning.
- Cover the text on each screen. Redesign controls that need a sentence to explain them.

## UX Writing And Diagnostics

Apply these rules when the feature exposes copy, status, diagnostics, help, or
machine-readable output:

- Report effective runtime values, not merely stored values. Resolve layered
  config exactly as the runtime does and annotate the source at the granularity
  of the claim.
- A diagnostic may show a verified partial state only when it labels that state
  as partial and still reports the load failure. Otherwise abort. Never replace
  failed authority with blank defaults that manufacture a second error.
- Show actionable deltas in health/diagnostic views; leave exhaustive state to
  the dedicated inspect surface.
- Keep JSON, TSV, porcelain stdout, and similar machine output undecorated.
  Human notices belong on stderr or the human-format path. Test required absence
  as well as required presence.
- Errors answer: what happened, where it happened, and what the user can do now.
  Validation errors should name rejected fields and allowed fields when those
  lists are relevant.
- Paths, IDs, and URLs that users must copy from diagnostics remain fully
  available. A visual UI may truncate them only when it offers reliable reveal
  and copy behavior.
- Keep one canonical home per changing fact. Link from other docs or surfaces;
  do not restate the same field list, precedence chain, or supported-value set.
- After behavior changes, sweep `--help`, centralized strings, docs/README,
  bundled skills, plugin/MCP descriptions, and status notes for stale meaning.
- Claims such as “recommended”, “faster”, or “better” require evidence.

These writing rules are adapted from FogMoe's
[`ux-writing` skill](https://github.com/FogMoe/agents/blob/main/skills/ux-writing/SKILL.md).
That source is guidance for UX copy and docs.

## Evidence

Verify the observable result, actual non-goals and real failure cases that
matter. Use scenario IDs already in the Feature Tree when they exist; the Issue
Brief supplies the acceptance scope for a new outcome. Report actual results and
limitations. The PM records settled behavior and links immutable evidence in
the Feature Tree; do not maintain a separate Guard Card, mandatory checklist,
or parallel BDD authority.
