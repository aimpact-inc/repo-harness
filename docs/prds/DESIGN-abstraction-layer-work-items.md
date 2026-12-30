# Abstraction layer: work items

> **Draft for review, not in force.** Companion of the [abstraction layer PRD](20261230-1730-abstraction-layer.prd.md). No issue is open for these items.
>
> All scope here is Proposed. Code facts are static readings of `main` `1f9a7ca`; the listed files did not change up to `a4218851`, unless an item says so. Sizes are counts or estimates, not measurements of effort. The full issue text comes after this review.

Merge order: W1, W3 and W4 each change ADR-0008, so merge one before you update the next. W5 and W6 both change `src/cli/index.ts`; the same rule applies.

## W1: tell a busy session about new mail (Pi, Claude Code)

- **Goal:** a busy seat sees "new mail" after the current batch of tool calls and before the next model request. It then reads the mail itself.
- **Now:** Pi waits while `state.agentRunning` is true (`src/pi/extension.ts`). Claude Code reads the inbox only on `UserPromptSubmit` (`src/cli/hook/route-registry.ts`). `agy` appears to have it already through `PreInvocation`.
- **Do, Pi:** while the agent runs, send the notice with `deliverAs: 'steer'` and no `triggerTurn`. Check every 2 seconds, not every 250 ms.
- **Do, Claude Code:** add a `PostToolBatch` route that returns `additionalContext`. Exit at once without a mailbox key or inside a subagent.
- **Wake state:** a notice is not a wake. It claims no wake and takes no execution slot. Mail without `rh mail ack` still wakes the seat after the turn, so a lost notice must lose no mail. Both routes share one cursor, so nothing shows twice.
- **Precedent:** #4588 sent mid-turn text to Pi. #4603 removed it together with the Observer, a feature that advised running agents. The recorded reason was the Observer's hit rate, not delivery.
- **Accept:** one notice for each mail; an acknowledged mail starts no extra turn; an error or timeout stays silent with exit code 0; one live run on each runtime.
- **Stop:** measure 100 empty hook runs first. Above p95 300 ms, ship only the Pi part, because #766 removed a hook that cost about 5 seconds for each call.
- **Not included:** Codex. Its documentation does not say when the model sees such text. Interrupting a running tool call is not possible.

## W2: read-only whiteboard view in rh Desktop

- **Goal:** open the project board, enter a part, and open the source of a pin. The issue body stays the only source.
- **Now:** `desktop/app/features/board/TaskMap.tsx` draws only tasks, and positions live in memory. The `Whiteboard` component of dev-ui 0.9.0 supports dashed connections, selection and moves, so dev-ui needs no change.
- **Do:** a read route for the one open issue with the label `whiteboard`; a pure parser for the small Mermaid subset that the board uses; a tab in the Architecture page that reuses the layout of `TaskMap`. Positions stay on the local machine.
- **Portable part:** the parser knows only the board format. The route and the page are rh code.
- **Accept:** the first board shows 3 solid lines, 1 dashed line and 1 loose pin in the overall view, and 6 solid and 2 dashed lines in the expansion. An unknown line shows its line number and no graph. Two labelled issues show an error. Only `https` links open.
- **Not included:** editing on the graph, full Mermaid syntax, a graph made from the architecture model.

## W3: one question for each document, and a line for each dropped decision

- **Goal:** a reader knows which document to open, and can find why something was dropped.
- **Now:** three documents disagree on where product intent lives. `docs/decisions.md` is still listed beside `docs/adr/`. Four of eight ADRs have no `Retired Options`. PRDs have no exit rule.
- **Do:** put the table from the PRD into `document-generation.md`. Durable intent lives in `docs/spec.md`; batch intent lives in the PRD and the parent issue. A dropped decision keeps one line with four facts: name; why, with the part that failed and the part that was fine; when to look again; a link to a fixed version. The `Why` of a `decision` comment names the option not chosen and the assumption. Correct the stale statements found on the way.
- **Accept:** the documents agree; every `Retired Options` link opens; no new document type and no new check script.
- **Not included:** deleting old PRDs and research files. The owner sees that list first.

## W4: show what the person typed mid-turn, and open the worker's pane

- **Goal:** the person sees a worker's chat complete with their own mid-turn text, and reaches its Herdr pane with one press. Desktop itself types nothing.
- **Now:** Desktop lists worker chats. It drops the record type that Claude Code uses for text typed during a turn (`src/effects/operator/conversation-session.ts`). Only the orchestrator has an "open window" action.
- **Do:** first compare a real record on a current Claude Code. Then show only entries that are certainly from the person. Reuse the existing focus request for bound workers. Feedback still goes only to the orchestrator.
- **Accept:** the text shows once and in the right place; text from agents or without an origin does not show as the person's; a closed pane gives a reason and keeps the page.
- **Not included:** typing to a worker from Desktop; Codex, Pi and `agy` records.

## W5: remove strategy reflection

- **Goal:** no `rh strategy` command and no `repo-harness-strategy` skill. The board is meant to hold goals and assumptions; the removal does not depend on it, because no use was found.
- **Evidence:** the Git history of rh never held `docs/strategy/context.json`. Apart from its own skill, no hook, skill, CI job or Desktop page was found to call the command. Private repositories and the owner's machine were not checked.
- **Do:** first check on the owner's machine for use, and stop if there is any. Then delete the code, skill, documents and model nodes (about 2,100 lines), retire the skill name, and let the upgrade remove only broken links that point into the rh package. Keep the `strategy-memory` plugin and its Obsidian skills.
- **Record of the drop:** nobody was found to write the goal file. It assumed that the owner maintains one by hand and that an external program decides when to wake an agent. The good part was finding stale evidence by file fingerprint. Look again if the board often misses stale assumptions. Source: #604, #4319.

## W6: remove `rh arch slice`, `snapshot-diff` and `fitness`

- **Goal:** `rh arch verify`, `projection` and `module` stay as they are. The three others go. The board does not replace them; the inventory found no use.
- **Evidence:** #4073 added them on 2026-12-06. Apart from code, tests, the model and release notes, only one feature row in `README.md` mentions slices and fitness rules. Correct that row too. The rule file of `fitness` never existed in rh.
- **Do:** the same check for use first. Then delete about 3,600 lines of source and 1,500 lines of tests. `rh arch projection slice` is a different command and stays.
- **Record of the drop:** the idea was a short architecture index for workers and automatic architecture rules. Look again if workers call the module pages too long, or if CI must block an architecture violation. Source: #4073.
