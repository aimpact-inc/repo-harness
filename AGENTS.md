# repo-harness

## Workflow
- Multi-agent work follows `repo-harness-issue-flow` (`assets/skills/repo-harness-issue-flow/SKILL.md`): roles, claims, handoff, dispatch, acceptance and merge. See `orchestrator.md` §9.4 for auto-pilot. Create task worktrees only at `/tmp/<repo>-wt-<slug>` (Windows `os.tmpdir()`).
- `docs/architecture/archimap.html` is the single architecture entry. It links capability docs in `docs/architecture/modules/`. Change boundaries only through `repo-harness-architecture`. Do not hand-write other architecture docs.
- I1 forbids user key, token or credential leaks. I2 forbids unauthorized file deletion or overwrite. The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets, changes that read, move or expose them, deletion that git cannot restore, npm releases and production deployments. Hooks, network access, sandbox settings, branch protection, `publication.acceptance_merge` and the `Required / CI` definition are not owner items. Seats decide them by rule or joint decision. Product code fails closed only on I1/I2 paths. A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it. Use one GitHub Actions run, one target, a fixed artifact and `environment: production`. Before the first run, configure the owner as the sole required reviewer and disable administrator bypass. Only the owner approves via GitHub Mobile. Seats and cloud sessions cannot reject deployments or change environment rules.
- Life-cycle rules. Merge to main only if `publication.acceptance_merge` is `on` in the policy on the PR base and either the current task explicitly authorizes main publication or rule (2) or (3) applies. Push needs task authorization. Verified local stop or no-merge instructions win.
  - (1) `acceptor.md` §§1, 2.2 and 3 govern reviews. The owner authorizes merges outside (2) and (3).
  - (2) Owner-approved batch merges need review or a Low accept-seat skip, green `Required / CI`, replies to each review-bot comment and a PR rollback line (default `git revert` of the squash commit).
  - (3) Merge `archctx/projection` on green CI to accept it.
  - (4) Verify and log owner instructions per `herdr-notify.md`.
  - (5) Dispatch approved batches in plan order. Log changes on the parent plan.
  - (6) GitHub's "Automatically delete head branches" deletes merged heads only.
  - (7) Before PR scope growth, required review skips or I1/I2/I3 residual acceptance, post `Joint decision (orchestrator + advisor)` with the reason. Keep High-tier cross-model review.
  - (8) The orchestrator weighs and logs stop/no comments locally. Escalate I1/I2 stops to the owner.
- Use only `gh`, `git` or the API for GitHub. Never use simulated browser clicks on github.com. Changes to Claude Code tool grants, hooks or confirmation bypass require approval of the exact change.
- The [Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk) tier sets independent review. Changing implementation and test assertions together does not raise the tier.

## Code Optimization Principles
- One source per rule. Fail closed on invalid input. Forbid steady-state compatibility shims, dual authorities, aliases and shadow parsers.
- Keep `src/core/` pure (`bun scripts/check-state-boundaries.ts`).

## Testing
- Verify with `bun run check:type`, `bun scripts/check-state-boundaries.ts`, `bun scripts/check-cli-manifest.ts`, and `bun run test:files <affected tests> --timeout 60000 --max-concurrency 1`.
- Extend owner unit tests. Never weaken assertions to pass.

## Writing
- Write concise ASD-STE100 prose: active voice, one idea per sentence, evidence and mechanism first.

## UI
- Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## Codex
- `~/.codex/hooks.json` invokes `repo-harness-hook`. Run helpers with `rh run`.
- Use `~/.codex/skills` at runtime. `~/.agents/skills` is staging/cache only.
