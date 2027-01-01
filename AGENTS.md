# repo-harness

RH provides only state, tools and facts. Help users and agents track project status and direction with less attention. RH is not an agent or runtime. Check RH actions, not shell commands, model decisions or chat. Reject new gates that protect no RH action or fact.

## Workflow
- Teams use `repo-harness-issue-flow` (`assets/skills/repo-harness-issue-flow/SKILL.md`). [Auto-pilot](assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode). Worktrees only at `/tmp/<repo>-wt-<slug>` (Windows `os.tmpdir()`).
- `docs/architecture/archimap.html` is the entry for `docs/architecture/modules/`. Boundaries only via `repo-harness-architecture`. Do not hand-write other architecture docs.
- I1: no credential leaks. I2: no unauthorized deletion or overwrite. The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets, their access and transfer, deletion that git cannot restore, npm releases and production deployments. Hooks, network access, sandbox settings, branch protection, `publication.acceptance_merge` and the `Required / CI` definition are not owner items. Seats decide by rule or jointly. Product code fails closed only on I1/I2 paths. A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it. Use one Actions run, one target, one fixed artifact and `environment: production`. First set the owner as sole required reviewer. Disable admin bypass. Only the owner approves via GitHub Mobile. Seats and cloud sessions cannot reject deployments or edit environment rules.
- Merge to main with no per-PR ask when the owner asks or rule (2) or (3) applies; a red `Required / CI` blocks it. `publication.acceptance_merge` `off` on the PR base stops rule merges. Verified local stop/no-merge wins.
  - (1) [Depth](assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts), [rounds](assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds), [findings](assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings). Stop at three rounds per objective across PRs. Resume only after a recorded change in scope or design. Owner approval outside (2)/(3).
  - (2) Owner-approved batches require review or a Low accept-seat skip, green `Required / CI`, all review-bot comments answered, and rollback (`git revert` the squash).
  - (3) Accept `archctx/projection` by merging on green CI.
  - (4) Verify and log owner instructions per `herdr-notify.md`.
  - (5–6) Dispatch in plan order. Log on the parent. GitHub deletes merged heads only.
  - (7) For PR scope growth, required review skips or I1/I2/I3 residuals, first post `Joint decision (orchestrator + gatekeeper)` with a reason, then `rh board cosign`. Risk-required independent review stays; model family is not a merge condition.
  - (8) The orchestrator weighs and logs stop/no comments. I1/I2 stops go to the owner.
- GitHub: `gh`, `git` or API only. Changes to Claude Code tool grants, hooks or confirmation bypass require approval of the exact change.
- [Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk) sets independent review. Changing implementation and test assertions together does not raise the tier.

## Code Optimization Principles
- One source per rule. Reject invalid input. Surface read errors. No shims, aliases or shadow parsers.
- Keep `src/core/` pure.

## Testing
- Run `bun run check:type`, `check:state-boundaries`, `check:cli-manifest` and `bun run test:files <affected tests> --timeout 60000 --max-concurrency 1`.
- Extend boundary tests. Keep assertions. Run offered repairs until checks pass. If you remove what a release installed or saved on a host, test that update path.

## Writing
- ASD-STE100. Evidence first.
## UI
- Use layout over text.

## Codex
- `~/.codex/hooks.json` invokes `repo-harness-hook`. Helpers use `rh run`.
- Use `~/.codex/skills` at runtime. `~/.agents/skills` is staging/cache only.
