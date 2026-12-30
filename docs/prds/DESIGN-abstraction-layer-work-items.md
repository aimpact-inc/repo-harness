# Work outside the proposed text trial

> **Draft for review.** This is a disposition of [the original work items](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md). It assigns no work. The [trial](20261230-1730-abstraction-layer.prd.md#trial-and-success-criteria) requires no new code.

## W1 · Busy-session notification

**Independent investigation.** [The original idea](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L9-L19) could reduce wasted work even without a board. The owner made [M2](20261230-1730-abstraction-layer.prd.md#owner-clarifications-2026-12-30) precise: the agent finishes its current batch of tool calls and then reads its mailbox. Never interrupt a running call. Check at the batch boundary, because a two-second timer can miss it.

Before scheduling implementation, name the event that marks the batch boundary on each runtime. A long call delays the notice until it ends, and that is accepted. Show an end-to-end trace for each runtime. Report missed deadlines separately from receipt and handling.

- Keep mid-turn notification deduplication separate from the normal inbox cursor. A hint must never acknowledge a message or consume the normal recovery path. The [inbox](../../src/cli/hook/mailbox-format.ts) shows metadata. The recipient reads the body from the mailbox. Report three facts separately: the agent saw that mail exists, the agent read the body, and the agent changed its work. The first one alone does not meet M2.
- Exercise an ignored hint followed by a normal wake, a handled message with no redundant wake, and a failed hint with the message still recoverable. Preserve the Supervisor's existing assignment, receipt and execution-slot rules.
- For Pi, measure steering during an active turn and after it ends. For Claude Code, test [PostToolBatch](https://code.claude.com/docs/en/hooks#posttoolbatch) with ordinary and large tool results. Skip unbound sessions before starting the full hook runtime. Check subagents separately. Compare with the hook disabled. Report p95 for at least 100 samples per case against the proposed 300 ms budget.
- For Codex, find a documented event at the batch boundary first. The original proposal found none. Without one, the notice waits for the end of the turn.
- [Antigravity](https://antigravity.google/docs/hooks/) defines `PreInvocation` before each model invocation. Verify delivery during a real turn before claiming support.

## W2 · Desktop view

**Defer until the text has demonstrated value.** Keep the [existing component choice](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L74) and [read-only design](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L21-L28). Revisit when readers struggle to see relationships or navigate to sources.

Use the local Operator read path. Specify repository selection and permission boundaries before implementation. No GitHub credentials belong in the view. Check per-entry status, parent, title and HTTPS source. Test a swapped edge, ambiguous board selection and unavailable rendering. Keep the text usable without the graph.

## W3 · Document responsibilities

**Separate corrections from adoption.** [Original scope](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L30-L36). Resolve stale document references and clarify the diagram rule in the owning guidance separately. Use the example as a decision view for review only. Adopt board responsibilities in formal guidance only after the trial and the usual review.

## W4 · Worker conversation and focus

**Independent Desktop proposal.** [Original scope](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L38-L44). Check actual host records before attributing text to the owner. Verify the current assignment, session and terminal before opening a worker pane. Keep feedback limited to the orchestrator. Test a closed or reassigned pane and an entry of unknown origin.

The [archive](DESIGN-abstraction-layer-archive.md#outside-the-trial) preserves the two unrelated removal proposals and their reconsideration conditions.
