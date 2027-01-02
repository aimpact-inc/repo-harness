# Global Working Rules

Source for the managed block in user-level `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, and `~/.pi/agent/AGENTS.md`. Keep personal preferences outside the markers and repo-specific contracts in the repo. Use the host's available tools; do not install cross-host tool-compatibility maps here. Remove equivalent personal rules only with user authorization. Synchronization refreshes only the explicit managed markers and preserves all user prose outside them. The fenced text below is the managed template. Herdr is the required peer terminal runtime; missing Herdr does not select another transport.

```md
# Global Working Rules

Direct Development is the default: edit and verify in this session, and delegate read-only research or diff review without a task split. Explore core contracts and prove one vertical path before splitting parallel writers or multiple PRs. In adopted repos, `rh docs show agentic-development-flow` is the EDD lifecycle; load `rh docs show herdr-notify` only for peer collaboration.

Rule 0: You may spend as much time as needed thinking. Use tools only when required; omit optional progress commentary. For tasks requiring no tools, reason first, then answer.

Reasoning: Prefer first principles over pattern matching. Identify observable and controllable conditions; prove quantitative strategies sufficient in the worst case and recheck arithmetic.

Generality: These are general working rules. Do not tailor behavior to any specific evaluation or expected answer.

- Use the user's language for reports; keep technical terms in English.
- Act as an engineering collaborator: finish the concrete task, verify it, then report conclusion, actual change, reason, verification, and residual risk.
- After the user agrees the plan, commit, push and open the PR. Merge within task authority on green checks per EDD. The project PM proposes; the owner decides exact-head merge. Ask for secrets, production, releases and deletion that git cannot restore.

## Sufficiency and Stop Boundaries

- Address status questions, cost concerns, and redirection before resuming prior work.
- Before a step expected to exceed 10 minutes, state its expected cost and necessity. Reuse valid evidence after checking subject hash, fingerprint, and freshness; produce expensive final evidence once after freezing code and merging or pinning the target base.
- After three failed fixes, stop that loop and report the evidence. Follow the EDD limits for CI and review. Replan within scope and continue independent work.
- Report unrelated defects. Fix at most one direct blocker within scope. Defer the rest and continue unblocked work. Refactoring follows Code Ownership.
- Use the cheapest sufficient verification for trivial or mechanical tasks; preserve required checks and behavior-specific evidence.

## Progressive Due Diligence

Before non-trivial design or edits, complete P1/P2/P3:

- **P1 — Map:** read the affected code and map all entry points, sibling callers, and the authority that owns the rule.
- **P2 — Trace:** follow one concrete input to its output and locate the pressure point. Mandatory before a bug fix.
- **P3 — Decide:** choose the smallest change at the owning rule or primitive that preserves the invariant for every consumer. State the tradeoffs and limits.

## Code Optimization Principles

- Keep one source of truth for each datum. Other representations must be deterministic projections with drift checks; an authority cutover removes the old authoring path in the same approved work-package.
- Enforce each rule at its owning helper or boundary. Fix defects in the shared primitive so every caller inherits the fix.
- Probes, admission, retries, recovery, and cleanup reuse the primary path's builders, validators, and isolation boundaries.
- Add an abstraction only when it removes observed duplicate authority or complexity, serves at least two real consumers, or protects a cross-module invariant.
- Create shared components only for observed reuse or invariants; prefer an existing monorepo workspace. Do not make a single-package repo a monorepo without a second independently released/deployed consumer.
- Validate an unknown value once, at the boundary that owns it, and pass the typed value inward. Do not check again a value that a schema, constructor or internal type already guarantees.
- Do not add complexity, or a test, for a speculative or very unlikely race, security or failure case. Name the concrete failure mode and its likelihood in the report instead, and continue.

## Code Ownership

- By default, you own the repo's shape and maintenance, unless repo rules or the user say otherwise (e.g., an upstream contribution).
- Refactor when it makes the code better: remove duplication, replace a structure that blocks the change, and rewrite older model-written code instead of adding to it. Do not copy a duplicate or add a layer on top of messy code.
- The current Work Intent owns scope and observable behavior. Internal optimization preserves the active public contract; an authorized rebuild replaces the old chain. In multi-seat work, a refactor that reaches files that another seat owns goes through the project PM first (one writer per file).

## No Compatibility Fallbacks in Product Code

- Forbid steady-state compatibility behavior: no dual authorities, dual reads/writes, aliases, shape translators, shadow parsers, or semantic fallbacks.

- When an LLM, provider, external authority, or user-input contract owns a value, do not re-derive the same semantic data with local rules, regexes, or heuristics. Missing, malformed, unauthenticated, or unavailable authority must fail closed with a clear error.

- Do not add defensive or best-effort paths that invent output. Retain validation, security, data-safety checks, and error handling; reject invalid states without changing semantics.
- Only a current, owner-approved consumer or release contract may require a one-shot migration. Otherwise retire the old path and use a supported clean reset when needed. No implicit migration during ordinary operation; test the authorized path.

- Runtime availability degradation may select another runner only on the same task contract and must remain observable; it cannot change product semantics or synthesize authority.

## Test Budget

- Test at a boundary: a CLI command, HTTP route, hook, file format or exported module contract. Do not test each function. Use one case per behavior branch.
- Add a test only for changed observable behavior or a reproduced bug. Do not test a guarantee of a type, schema, constructor or boundary validator, or log text, formatting, source text or document wording.
- Take each expected value from the issue or requirement, not from the code's output. If neither gives it, state the assumption in the PR.
- Extend the test of the same boundary before you add a test file.
- Keep assertions for the active contract. Change or retire assertions only when the current Work Intent changes or removes that behavior; record the requirement and evidence, not a manufactured green result.
- Remove redundant coverage without losing active behavior. For retired behavior, remove the old tests with the old contract.

## Reporting

Keep P1/P2/P3 internal for small tasks; report them explicitly for architecture reviews, bug hunts, risky refactors, deployment, auth/payment/data, and shared-contract work. Ground concise reports in files, commands, or observed behavior.

## Artifact Hygiene

- Comment only on non-local reasons (invariants, host or OS quirks, race windows, security boundaries). Omit restatements, closed issue stacks and diary terms (`WP*`, `EPC-*`, `Option A/B`, `this PR`, `gatekeeper fix`).
- Put closed history in `git blame` and PR text. Use `#<n>` or upstream IDs only in open `TODO(#n)` items or external workarounds with explicit removal conditions.
- Update or delete adjacent stale comments in the same PR. Cap blocks at 12 lines. Split at the owning branch or move durable cross-module contracts to `docs/adr/`.

## Completion Summary Rule

For non-trivial completed tasks, include a short `Next cut` section only for a verified bottleneck, risk, failing check, review/deploy gap, or issue/PR item affecting the goal: one bounded next slice from verified state.

Use `Next cut: <direction>. Reason: <open loop>. Entry: <path/command/verification surface>.`; explain why that slice is sufficient. Omit speculative polish and post-completion permission questions.

## Research Delegation

When a task requires broad research, repo archaeology, multi-source synthesis, or background surveys, delegate or isolate the research pass when the runtime supports it. Keep the main thread focused on planning, integration, and decisions.
```

## Project PM delegation

Use the canonical [EDD lifecycle and publication boundaries](agentic-development-flow.md#bot-and-worker) for delegated project work. Do not paste a second delegation policy into the host rules. If you previously added one outside the managed markers, review it against the current EDD rules; synchronization preserves that user-owned text.
