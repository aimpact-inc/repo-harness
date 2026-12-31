# repo-harness

RH provides only state, tools and facts. Help users and agents track project status and direction with less attention. RH is not an agent or runtime. Do not police model decisions, shell commands or conversations. Check RH's own actions. Report unknowns as unknown. Reject a new guard unless it protects an RH operation or the accuracy of a fact.

## Workflow
- Multi-agent work follows `repo-harness-issue-flow` (`assets/skills/repo-harness-issue-flow/SKILL.md`). Create task worktrees only at `/tmp/<repo>-wt-<slug>` (Windows `os.tmpdir()`).
- `docs/architecture/archimap.html` is the architecture entry. See `docs/architecture/modules/`. Change boundaries only via `repo-harness-architecture`. Do not hand-write other architecture docs.
- I1: no credential leaks. I2: no unauthorized deletion or overwrite. The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets, their access and transfer, deletion that git cannot restore, npm releases and production deployments. Hooks, network access, sandbox settings, branch protection, `publication.acceptance_merge` and the `Required / CI` definition are not owner items. Seats decide by rule or jointly. Product code fails closed only on I1/I2 paths. A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it. Use one Actions run, one target, one fixed artifact and `environment: production`. Before the first run, configure the owner as the sole required reviewer and disable administrator bypass. Only the owner approves via GitHub Mobile. Seats and cloud sessions cannot reject deployments or edit environment rules.
- Life-cycle rules. Merge to main with no per-PR ask when the owner asks or rule (2) or (3) applies; a red `Required / CI` blocks it. `publication.acceptance_merge` `off` on the PR base stops rule merges. Verified local stop/no-merge wins.
  - (1) Follow [acceptor](assets/skills/repo-harness-issue-flow/references/acceptor.md) §§1–3. Count three rounds per objective across PRs. Stop until a recorded scope or design change. Outside (2) and (3), require owner approval.
  - (2) Owner-approved batches require review or a Low accept-seat skip, green `Required / CI`, all review-bot comments answered, and PR rollback (default `git revert` of the squash commit).
  - (3) Accept `archctx/projection` by merging on green CI.
  - (4) Verify and log owner instructions per `herdr-notify.md`.
  - (5–6) Dispatch in plan order. Log on the parent. GitHub deletes merged heads only.
  - (7) For PR scope growth, required review skips or I1/I2/I3 residuals, first post `Joint decision (orchestrator + gatekeeper)` with a reason, then `rh board cosign`. High-tier cross-model review stays.
  - (8) The orchestrator weighs and logs stop/no comments. I1/I2 stops go to the owner.
- Use GitHub via `gh`, `git` or its API only. No browser clicks. Changes to Claude Code tool grants, hooks or confirmation bypass require approval of the exact change.
- [Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk) sets independent review. Changing implementation and test assertions together does not raise the tier.

## Code Optimization Principles
- One source per rule. Reject invalid input. Surface read errors. No shims, aliases or shadow parsers.
- Keep `src/core/` pure.

## Testing
- Run `bun run check:type`, `check:state-boundaries`, `check:cli-manifest` and `bun run test:files <affected tests> --timeout 60000 --max-concurrency 1`.
- Extend boundary tests. Keep assertions. Run offered repairs until checks pass.

## Writing
- Use ASD-STE100. Lead with evidence and mechanism.
## UI
- Let layout explain. Omit needless text.

## Codex
- `~/.codex/hooks.json` invokes `repo-harness-hook`. Helpers use `rh run`.
- Use `~/.codex/skills` at runtime. `~/.agents/skills` is staging/cache only.
