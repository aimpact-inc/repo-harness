# repo-harness

RH provides only state, tools and facts. State shows where the project stands and where it is going. Tools perform requested operations. Facts report what the sources show, including failures and unknowns. Reduce the attention users must spend to keep up. Users and agents decide what to do. RH is neither an agent nor a runtime.

## Workflow
- Multi-agent work follows `repo-harness-issue-flow` (`assets/skills/repo-harness-issue-flow/SKILL.md`): roles, claims, handoff, dispatch, acceptance and merge. [Auto-pilot](assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode). Create task worktrees only at `/tmp/<repo>-wt-<slug>` (Windows `os.tmpdir()`).
- `docs/architecture/archimap.html` is the single architecture entry. See `docs/architecture/modules/`. Change boundaries only through `repo-harness-architecture`. Do not hand-write other architecture docs.
- I1 forbids user credential leaks. I2 forbids unauthorized file deletion or overwrite. The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets, changes that read, move or expose them, deletion that git cannot restore, npm releases and production deployments. Hooks, network access, sandbox settings, branch protection, `publication.acceptance_merge` and the `Required / CI` definition are not owner items. Seats decide by rule or jointly. Product code fails closed only on I1/I2 paths. A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it. Use one Actions run, one target, a fixed artifact and `environment: production`. Before the first run, configure the owner as the sole required reviewer and disable administrator bypass. Only the owner approves via GitHub Mobile. Seats and cloud sessions cannot reject deployments or edit environment rules.
- Life-cycle rules. Merge to main with no per-PR ask when the owner asks or rule (2) or (3) applies; a red `Required / CI` blocks it. `publication.acceptance_merge` `off` on the PR base stops rule merges. Verified local stop/no-merge wins.
  - (1) [Review depth](assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts), [rounds](assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds), [findings](assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings). Owner approval covers merges outside (2) and (3).
  - (2) Owner-approved batches require review or a Low accept-seat skip, green `Required / CI`, all review-bot comments answered, and PR rollback (default `git revert` of the squash commit).
  - (3) Accept `archctx/projection` by merging on green CI.
  - (4) Verify and log owner instructions per `herdr-notify.md`.
  - (5) Dispatch in approved plan order. Log changes on the parent.
  - (6) GitHub auto-deletes merged heads only.
  - (7) For PR scope growth, required review skips or I1/I2/I3 residuals, first post `Joint decision (orchestrator + gatekeeper)` with a reason, then `rh board cosign`. High-tier cross-model review stays.
  - (8) The orchestrator weighs and logs stop/no comments. I1/I2 stops go to the owner.
- Use GitHub via `gh`, `git` or its API only. Never simulate browser clicks on it. Changes to Claude Code tool grants, hooks or confirmation bypass require approval of the exact change.
- [Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk) sets independent review. Changing implementation and test assertions together does not raise the tier.

## RH responsibility
- Claude Code, Codex and Antigravity own runtime security. Do not police model turns, infer intent from text, parse arbitrary shell commands or add a second sandbox. Do not require proof of equivalent runtime defenses.
- Name the RH action and its contract before adding a check or blocking review. Protect RH's own file operations, credentials and publications. Keep ordinary paths, IDs and links readable. Do not treat a local view as a public post.
- Count review rounds per objective across replacement PRs. After three, stop and record the risk. Resume only on a recorded change of scope or design. Never convert a stop to a PASS. See [review rules](assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds).

## Code Optimization Principles
- One source per rule. Fail closed on invalid input. Keep producer errors; never show a failed read as zero or empty. No steady-state shims, dual authorities, aliases or shadow parsers.
- Keep `src/core/` pure.

## Testing
- Run `bun run check:type`, `check:state-boundaries`, `check:cli-manifest` and `bun run test:files <affected tests> --timeout 60000 --max-concurrency 1`.
- Extend boundary tests. Never weaken assertions to pass. Run each offered repair step until its check passes.

## Writing
- Use ASD-STE100. Lead with evidence and mechanism.

## UI
- Let layout explain. Omit needless text.

## Codex
- `~/.codex/hooks.json` invokes `repo-harness-hook`. Helpers use `rh run`.
- Use `~/.codex/skills` at runtime. `~/.agents/skills` is staging/cache only.
